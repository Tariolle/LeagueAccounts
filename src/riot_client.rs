//! Riot login through the native renderer and local session API.
//! No keyboard input is injected; game launch requires the selected account.

#[path = "riot_renderer.rs"]
mod renderer;

use crate::logging::{self, Event, Reason};
use crate::models::{Ban, DecayObservation};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// Allow cold starts and client updates without relaxing login readiness.
const LOGIN_TIMEOUT: Duration = Duration::from_secs(120);
/// Time the player has for steps Riot asks for before the game, as for
/// confirming the sign-in.
const SESSION_TIMEOUT: Duration = Duration::from_secs(300);
/// Time for the Riot Client to apply a region change.
const REGION_TIMEOUT: Duration = Duration::from_secs(10);
/// Time the client gets to accept the account's game language. A client that
/// has just been started still answers the request before its product session
/// is up, then ignores it; only once its metadata has loaded does the value
/// stick. Polling until it does costs nothing on a warm client, which accepts
/// the first request.
const LOCALE_TIMEOUT: Duration = Duration::from_secs(30);
const LOCALE_POLL: Duration = Duration::from_millis(300);
/// Launch-wait ticks (about a second each) between locale re-checks.
const LOCALE_CHECK_TICKS: u32 = 5;
const POLL: Duration = Duration::from_millis(500);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Game {
    League,
    Tft,
}

impl Game {
    fn product(self) -> &'static str {
        match self {
            Game::League => "league_of_legends",
            Game::Tft => "teamfighttactics",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoginOutcome {
    /// The selected account is confirmed signed in.
    SignedIn,
    /// Credentials were typed in explicit previous-window mode.
    Typed,
    /// This account was already signed in; nothing was typed.
    AlreadySignedIn,
}

/// How far the update that blocks a launch has progressed.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    /// Share of the update already applied, 0-100, when Riot reports it.
    pub percent: Option<f32>,
    /// Riot's estimate of the time left, when it reports one.
    pub remaining_ms: Option<u64>,
}

/// A progress sample plus the work it reports, used to tell a stalled update
/// from a running one. Bytes move during phases where the percentage does not.
#[derive(Clone, Copy, Debug, PartialEq)]
struct UpdateSnapshot {
    updating: bool,
    /// Queued/manual patches need a launch request; active jobs only need polling.
    needs_launch: bool,
    progress: UpdateProgress,
    work: u64,
}

/// Progress reported to the UI while signing in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoginStep {
    CloseLeague,
    /// Starting the client and waiting until its session is readable.
    OpenClient,
    SignOut,
    /// Finding the login form, typing the credentials and confirming them.
    SignIn,
    Verification,
    Focus,
    Type,
    LaunchGame,
    /// The game has an update to download or install before it can start.
    Updating,
    /// The attempt failed in a way that a new one usually fixes.
    Retrying,
    Done,
}

impl LoginStep {
    pub fn record(self) {
        let reason = match self {
            Self::CloseLeague => Reason::CloseLeague,
            Self::OpenClient => Reason::OpenClient,
            Self::SignOut => Reason::SignOut,
            Self::SignIn => Reason::SignIn,
            Self::Verification => Reason::AuthInteraction,
            Self::Focus => Reason::Focus,
            Self::Type => Reason::Type,
            Self::LaunchGame => Reason::LaunchGame,
            Self::Updating => Reason::Updating,
            Self::Retrying => Reason::Retrying,
            Self::Done => Reason::Done,
        };
        logging::record(Event::LoginProgress, reason);
    }

    pub fn code(self) -> &'static str {
        match self {
            LoginStep::CloseLeague => "closeLeague",
            LoginStep::OpenClient => "openClient",
            LoginStep::SignOut => "signOut",
            LoginStep::SignIn => "signIn",
            LoginStep::Verification => "verification",
            LoginStep::Focus => "focus",
            LoginStep::Type => "type",
            LoginStep::LaunchGame => "launchGame",
            LoginStep::Updating => "updating",
            LoginStep::Retrying => "retrying",
            LoginStep::Done => "done",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoginError {
    ClientMissing,
    LaunchFailed,
    /// The Riot Client runs, or must run, as administrator, so this app can
    /// neither start nor close it.
    RiotElevated,
    /// The Riot Client did not close before the login form could be opened.
    RiotCloseFailed,
    /// The login window or sign-in state never became observable.
    Timeout,
    /// Signing out of the current session is not available.
    SignOutFailed,
    /// The Riot session signed out before the game could be launched.
    SessionEnded,
    /// The Riot Client did not switch to the account's League region.
    RegionFailed,
    RendererFailed,
    AuthRejected,
    CaptchaRejected,
    RateLimited,
    TypingFailed,
    /// Cancelled from the UI.
    Cancelled,
    /// A League/TFT client or match is open for another account and closing
    /// it was not confirmed.
    LeagueRunning,
    /// The League/TFT client did not close.
    CloseFailed,
    /// The game client did not confirm the selected account in time.
    GameLaunchFailed,
    /// Riot or League reports a different account during launch.
    AccountMismatch,
    /// Riot reports a League suspension; the game would disconnect at once.
    Banned(Ban),
    /// The VN profile-update skip needs `hosts`, which could not be written
    /// (usually because the app is not running as administrator).
    HostsPatchFailed,
    WorkerPanicked,
}

impl LoginError {
    pub fn code(self) -> &'static str {
        match self {
            LoginError::ClientMissing => "riot_client_missing",
            LoginError::LaunchFailed => "riot_launch_failed",
            LoginError::RiotElevated => "riot_elevated",
            LoginError::RiotCloseFailed => "riot_close_failed",
            LoginError::Timeout => "riot_timeout",
            LoginError::SignOutFailed => "riot_sign_out_failed",
            LoginError::SessionEnded => "riot_session_ended",
            LoginError::RegionFailed => "riot_region_failed",
            LoginError::RendererFailed => "riot_renderer_failed",
            LoginError::AuthRejected => "riot_auth_rejected",
            LoginError::CaptchaRejected => "riot_captcha_rejected",
            LoginError::RateLimited => "riot_rate_limited",
            LoginError::TypingFailed => "autotype_failed",
            LoginError::Cancelled => "login_cancelled",
            LoginError::LeagueRunning => "league_running",
            LoginError::CloseFailed => "league_close_failed",
            LoginError::GameLaunchFailed => "game_launch_failed",
            LoginError::AccountMismatch => "game_account_mismatch",
            LoginError::Banned(_) => "account_banned",
            LoginError::HostsPatchFailed => "hosts_patch_failed",
            LoginError::WorkerPanicked => "autotype_failed",
        }
    }

    /// Whether starting over can help. Refused credentials, verification and
    /// rate limits are left out: repeating those can lock the account.
    fn passes_by_itself(self) -> bool {
        matches!(self, Self::GameLaunchFailed | Self::SessionEnded | Self::SignOutFailed)
    }

    /// Only fixed categories cross the logging boundary; never account identifiers.
    fn reason(self) -> Reason {
        match self {
            LoginError::ClientMissing => Reason::ClientMissing,
            LoginError::LaunchFailed => Reason::LaunchFailed,
            LoginError::RiotElevated => Reason::RiotElevated,
            LoginError::RiotCloseFailed => Reason::RiotCloseFailed,
            LoginError::Timeout => Reason::Timeout,
            LoginError::SignOutFailed => Reason::SignOutFailed,
            LoginError::SessionEnded => Reason::SessionEnded,
            LoginError::RegionFailed => Reason::RegionFailed,
            LoginError::RendererFailed => Reason::RendererFailed,
            LoginError::AuthRejected => Reason::AuthRejected,
            LoginError::CaptchaRejected => Reason::CaptchaRejected,
            LoginError::RateLimited => Reason::HttpRateLimited,
            LoginError::TypingFailed => Reason::TypingFailed,
            LoginError::Cancelled => Reason::Cancelled,
            LoginError::LeagueRunning => Reason::LeagueRunning,
            LoginError::CloseFailed => Reason::CloseFailed,
            LoginError::GameLaunchFailed => Reason::GameLaunchFailed,
            LoginError::AccountMismatch => Reason::AccountMismatch,
            LoginError::Banned(_) => Reason::AccountBanned,
            LoginError::HostsPatchFailed => Reason::HostsPatchFailed,
            LoginError::WorkerPanicked => Reason::WorkerPanicked,
        }
    }
}

pub fn record_login_result(result: &Result<LoginOutcome, LoginError>) {
    let (event, reason) = match result {
        Ok(outcome) => (
            Event::LoginCompleted,
            match outcome {
                LoginOutcome::SignedIn => Reason::SignedIn,
                LoginOutcome::Typed => Reason::Typed,
                LoginOutcome::AlreadySignedIn => Reason::AlreadySignedIn,
            },
        ),
        Err(error) => (
            if *error == LoginError::Cancelled {
                Event::LoginCancelled
            } else {
                Event::LoginFailed
            },
            error.reason(),
        ),
    };
    logging::record(event, reason);
}

fn program_data() -> PathBuf {
    std::env::var_os("ProgramData")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"))
}

/// Path of `RiotClientServices.exe` from Riot's install registry file.
pub fn client_path() -> Option<PathBuf> {
    let installs = program_data().join(r"Riot Games\RiotClientInstalls.json");
    let from_file = std::fs::read_to_string(installs)
        .ok()
        .and_then(|json| serde_json::from_str::<serde_json::Value>(&json).ok())
        .and_then(|value| {
            ["rc_default", "rc_live"]
                .iter()
                .find_map(|key| value[*key].as_str().map(PathBuf::from))
        })
        .filter(|path| path.exists());
    from_file.or_else(|| {
        let fallback = PathBuf::from(r"C:\Riot Games\Riot Client\RiotClientServices.exe");
        fallback.exists().then_some(fallback)
    })
}

/// Whether Riot's metadata lists the product's live patchline as installed.
pub fn game_installed(game: Game) -> bool {
    program_data()
        .join(r"Riot Games\Metadata")
        .join(format!("{}.live", game.product()))
        .exists()
}

/// Where the League client is installed, from Riot's metadata.
pub fn league_folder() -> Option<PathBuf> {
    let settings = program_data()
        .join(r"Riot Games\Metadata\league_of_legends.live\league_of_legends.live.product_settings.yaml");
    install_path(&std::fs::read_to_string(settings).ok()?).filter(|folder| folder.is_dir())
}

fn install_path(settings: &str) -> Option<PathBuf> {
    let path = settings.lines().find_map(|line| line.strip_prefix("product_install_full_path:"))?;
    let path = path.trim().trim_matches(['"', '\'']);
    (!path.is_empty()).then(|| PathBuf::from(path.replace(r"\\", r"\")))
}

/// Riot's per-product locale resource for the live patchline.
fn product_locale_path(game: Game) -> String {
    format!(
        "/riotclient/product-locales/products/{}/patchlines/live",
        game.product()
    )
}

/// Start `game` for the signed-in account and wait until its client process
/// confirms the same account. Requests go through the local API, after
/// rechecking the Riot session immediately before each launch request.
fn launch_game(
    game: Game,
    account_id: &str,
    locale: Option<&str>,
    progress: &mut dyn FnMut(LoginStep),
    on_update: &mut dyn FnMut(Option<UpdateProgress>),
    cancel: &AtomicBool,
) -> Result<(), LoginError> {
    // The patch belongs to the launch row: while it runs, the row is renamed
    // and carries its percentage instead of a second step appearing.
    let mut reported_step: Option<bool> = None;
    let mut reported_progress: Option<UpdateProgress> = None;
    let mut report = |update: Option<UpdateProgress>| {
        let updating = update.is_some();
        if reported_step != Some(updating) {
            progress(if updating {
                LoginStep::Updating
            } else {
                LoginStep::LaunchGame
            });
            reported_step = Some(updating);
        }
        if reported_progress != update {
            on_update(update);
            reported_progress = update;
        }
    };
    let mut locale_ticks: u32 = 0;
    let result = launch_game_with(
        account_id,
        cancel,
        status,
        || {
            let Some(api) = LocalApi::read().filter(|api| api.session() == Session::SignedIn)
            else {
                return Ok(Launch::Rejected);
            };
            let Some(name) = api.username() else {
                return Ok(Launch::Rejected);
            };
            check_cancelled(cancel)?;
            if !name.eq_ignore_ascii_case(account_id) {
                return Err(LoginError::AccountMismatch);
            }
            api.follow_league_region(REGION_TIMEOUT, cancel)?;
            Ok(api.launch(game))
        },
        || LocalApi::read().and_then(|api| api.update_progress(game)),
        &mut report,
        || {
            // The client rewrites the product settings from its own metadata
            // a few seconds after it starts, which can undo the locale the
            // login applied and put the region default back before the game
            // process is spawned. One attempt every few ticks, so a client
            // that is still starting never blocks the loop, and a long patch
            // does not re-read and re-write Riot's settings file every second.
            if let Some(locale) = locale {
                if locale_ticks.is_multiple_of(LOCALE_CHECK_TICKS) {
                    ensure_locale(game, locale);
                }
                locale_ticks += 1;
            }
            thread::sleep(Duration::from_secs(1));
        },
    );

    if result.is_ok() {
        if let Some(locale) = locale {
            // The launch was confirmed; record whether the client kept the
            // language the account asked for.
            if let Some(current) = LocalApi::read().and_then(|api| api.product_locale(game)) {
                if current != locale {
                    logging::record(Event::LoginProgress, Reason::LocaleRejected);
                }
            }
        }
    }
    result
}

/// Riot answers a launch request only once the game process exists, which
/// can take half a minute.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Launch {
    Accepted,
    /// No answer yet; Riot keeps launching after the request times out and
    /// answers repeated requests with "already launched".
    Pending,
    /// Riot answered 424: the product is not up to date and it patches it
    /// before a launch can be accepted.
    Updating,
    Rejected,
}

fn launch_game_with(
    account_id: &str,
    cancel: &AtomicBool,
    mut observe: impl FnMut() -> GameStatus,
    mut request: impl FnMut() -> Result<Launch, LoginError>,
    mut update: impl FnMut() -> Option<UpdateSnapshot>,
    report: &mut dyn FnMut(Option<UpdateProgress>),
    mut wait: impl FnMut(),
) -> Result<(), LoginError> {
    let mut requested = false;
    let mut blocked = false;
    let mut attempts = 0;
    let mut update_ticks = 0;
    let mut stalled = 0;
    let mut work = None;
    let mut opened = false;
    let mut lost = 0;
    let mut diagnostics = LoginDiagnostics::default();
    while attempts < ATTEMPTS {
        check_cancelled(cancel)?;
        let current = observe();
        check_cancelled(cancel)?;
        let confirmed = launch_confirmed(&current, account_id)?;
        // Keep checking after each patch and during login confirmation. Even
        // an observed game process must not hide a newly active patch.
        let snapshot = update();
        if blocked && work.is_some() && snapshot.is_some_and(|snapshot| !snapshot.updating) {
            // A late language patch must still leave the game a full startup
            // window. An unavailable API alone cannot reset that deadline, and
            // neither can a 424 whose patch never showed up as active work:
            // that would re-request every tick and never count as a stall.
            attempts = 0;
            blocked = false;
        }
        let snapshot = snapshot.filter(|snapshot| snapshot.updating);
        check_cancelled(cancel)?;
        // Only an active job (Updating/Repairing) holds back a confirmed game.
        // `OutOfDate`/`NeedsRepair` can describe the *next* launch while this
        // one runs, and no launch request is sent while the game is up, so
        // waiting on them would end a working login as a stalled patch.
        if confirmed && snapshot.is_none_or(|snapshot| snapshot.needs_launch) {
            report(None);
            return Ok(());
        }
        if current.league_running() {
            if !opened {
                // Starting the process can use up most of the attempts; its
                // own sign-in still gets a full window.
                opened = true;
                attempts = 0;
            }
            lost = 0;
        } else if opened {
            // The client closed again while starting: ask for it once more.
            requested = false;
            // Without a Riot session no request can be sent, so only a new
            // login helps. Riot may still be coming back for a moment.
            lost = if current.signed_in_user.is_none() { lost + 1 } else { 0 };
            if lost >= LOST_TICKS {
                return Err(LoginError::GameLaunchFailed);
            }
        }
        let mut reason = if current.league_running() {
            Reason::GameIdentityPending
        } else if current.signed_in_as(account_id) {
            Reason::GameProcessPending
        } else {
            Reason::AuthUnavailable
        };
        if snapshot.is_some() {
            // Resume after a patch even when Riot previously accepted a launch.
            requested = false;
            blocked = true;
        }
        if !requested
            && snapshot.is_none_or(|snapshot| snapshot.needs_launch)
            && !current.league_running()
            && current.signed_in_as(account_id)
            && if blocked {
                update_ticks % UPDATE_RETRY_TICKS == 0
            } else {
                attempts % 2 == 0
            }
        {
            match request()? {
                Launch::Accepted => {
                    requested = true;
                    blocked = snapshot.is_some();
                }
                Launch::Pending => {
                    blocked = snapshot.is_some();
                    reason = Reason::LaunchPending;
                }
                Launch::Updating => blocked = true,
                Launch::Rejected => {
                    blocked = snapshot.is_some();
                    reason = Reason::LaunchRejected;
                }
            }
        }
        if blocked {
            let progress = snapshot.map(|snapshot| snapshot.progress).unwrap_or(UpdateProgress {
                percent: None,
                remaining_ms: None,
            });
            report(Some(progress));
            if let Some(snapshot) = snapshot {
                let current_work = (snapshot.work, snapshot.progress.percent);
                if work == Some(current_work) {
                    stalled += 1;
                } else {
                    stalled = 0;
                    work = Some(current_work);
                }
            } else {
                // Blocked (Riot answered 424) with no active patch to show:
                // nothing is progressing, so it counts towards the stall limit.
                stalled += 1;
            }
            diagnostics.waiting(Reason::Updating);
            update_ticks += 1;
            if update_ticks >= UPDATE_TICKS || stalled >= UPDATE_STALL_TICKS {
                report(None);
                diagnostics.waiting(Reason::UpdateFailed);
                return Err(LoginError::GameLaunchFailed);
            }
        } else {
            report(None);
            stalled = 0;
            work = None;
            diagnostics.waiting(reason);
            attempts += 1;
        }
        wait();
    }
    check_cancelled(cancel)?;
    Err(LoginError::GameLaunchFailed)
}

/// Launch attempts that are not spent waiting for an update.
const ATTEMPTS: u32 = 40;
/// How long the Riot session may stay gone after the game client closed.
const LOST_TICKS: u32 = 6;
/// One tick per second: at most 30 minutes of patch waiting per launch.
const UPDATE_TICKS: u32 = 1_800;
/// Ticks with neither byte nor percentage progress: the patch is stuck.
const UPDATE_STALL_TICKS: u32 = 240;
/// Retry a blocked launch when the patch API has no active state to report.
const UPDATE_RETRY_TICKS: u32 = 3;

fn launch_confirmed(current: &GameStatus, account_id: &str) -> Result<bool, LoginError> {
    let different = |name: &Option<String>| {
        name.as_deref()
            .is_some_and(|name| !name.eq_ignore_ascii_case(account_id))
    };
    if different(&current.signed_in_user)
        || (current.league_running() && different(&current.game_user))
    {
        return Err(LoginError::AccountMismatch);
    }
    Ok(current.league_running() && current.signed_in_as(account_id))
}

/// Launch the requested game; TFT falls back to the League client, which
/// also hosts TFT, when the standalone TFT client cannot start.
///
/// `locale` is applied to the product before the launch request. A locale the
/// client refuses is not fatal: the game still starts in whatever language the
/// client already had.
fn start_game(
    game: Game,
    account_id: &str,
    locale: Option<&str>,
    progress: &mut dyn FnMut(LoginStep),
    on_update: &mut dyn FnMut(Option<UpdateProgress>),
    cancel: &AtomicBool,
) -> Result<(), LoginError> {
    // Region changes can rebuild product metadata. Set the account's region
    // before its language, so the first launch patches the intended locale.
    check_cancelled(cancel)?;
    if let Some(api) = LocalApi::read().filter(|api| api.session() == Session::SignedIn) {
        if api.username().is_some_and(|name| !name.eq_ignore_ascii_case(account_id)) {
            return Err(LoginError::AccountMismatch);
        }
        api.follow_league_region(REGION_TIMEOUT, cancel)?;
    }
    if let Some(locale) = locale {
        apply_locale(game, locale, cancel);
    }
    let launched = match launch_game(game, account_id, locale, progress, on_update, cancel) {
        Err(LoginError::GameLaunchFailed) if game == Game::Tft => {
            if let Some(locale) = locale {
                apply_locale(Game::League, locale, cancel);
            }
            launch_game(Game::League, account_id, locale, progress, on_update, cancel)
        }
        result => result,
    };
    // Only once the game is actually running: the Riot window is the only way
    // back if the launch failed, so it must not be hidden before that.
    if launched.is_ok() {
        windows::hide_riot_client();
    }
    launched
}

/// Set the game's language and record the outcome.
///
/// The Riot Client's local API is what the launcher reads when it starts the
/// game, and it is also what makes the client rewrite the product settings
/// file. A freshly started client answers the request before that state is up
/// and then discards it, which is how the game could start in the region's
/// default language even though the write reported success — so the locale is
/// read back and the request repeated until the client agrees or time runs out.
///
/// The file is written afterwards, for the cold start and for `zh_CN`, which it
/// lists as available even though Riot's registry does not.
///
/// Failures stay non-fatal; the user still gets the game, just not the
/// requested language.
fn apply_locale(game: Game, locale: &str, cancel: &AtomicBool) {
    let started = Instant::now();
    let mut by_api = false;
    while !by_api && started.elapsed() < LOCALE_TIMEOUT && !cancel.load(Ordering::SeqCst) {
        by_api = LocalApi::read().is_some_and(|api| {
            api.set_product_locale(game, locale)
                && api.product_locale(game).as_deref() == Some(locale)
        });
        if !by_api {
            thread::sleep(LOCALE_POLL);
        }
    }
    // Written after the request settled: the client rewrites this file from
    // its own state when it accepts a locale, and a write made before that
    // rewrite is what used to be lost.
    let by_file = crate::game_locale::settings_file(game.product())
        .is_some_and(|path| crate::game_locale::write(&path, locale));
    logging::record(
        Event::LoginProgress,
        match (by_api, by_file) {
            (true, _) => Reason::LocaleApplied,
            // Without the client's own state, a later rewrite can still undo
            // the file, so a file-only result is not "applied".
            (false, true) => Reason::LocaleRejected,
            (false, false) => Reason::LocaleUnavailable,
        },
    );
}

/// Put the locale back after the client rewrote it from its own metadata.
///
/// One attempt per call: the launch loop ticks about once a second, so a
/// client that is still starting is retried there instead of blocking here.
/// The settings file is brought in step as well — the client's own rewrite
/// drops `zh_CN` from `available_locales`, and the launcher reads that list
/// when it builds the game's `--locale=`. The write is skipped when nothing
/// changed.
fn ensure_locale(game: Game, locale: &str) -> bool {
    let Some(api) = LocalApi::read() else {
        return false;
    };
    if api.product_locale(game).as_deref() != Some(locale)
        && !(api.set_product_locale(game, locale)
            && api.product_locale(game).as_deref() == Some(locale))
    {
        return false;
    }
    if let Some(path) = crate::game_locale::settings_file(game.product()) {
        crate::game_locale::write(&path, locale);
    }
    true
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Session {
    SignedIn,
    SignedOut,
    Unknown(Reason),
}

/// The lifecycle endpoint is available before RSO initializes on a cold start.
/// Only its explicit login-strategy state permits typing; neither HTTP errors
/// nor an absent RSO authorization prove that the login form is ready.
fn session_state(response: Option<(u16, serde_json::Value)>) -> Session {
    let Some((200, body)) = response else {
        return Session::Unknown(Reason::AuthUnavailable);
    };
    if has_identity(&body) {
        return Session::SignedIn;
    }
    match body["loginState"].as_str() {
        Some("PendingLoginStrategy") => Session::SignedOut,
        Some(_) if body["actionRequired"] == true => Session::Unknown(Reason::AuthInteraction),
        Some(_) => Session::Unknown(Reason::AuthStarting),
        None => Session::Unknown(Reason::AuthUnavailable),
    }
}

fn has_identity(body: &serde_json::Value) -> bool {
    body["puuid"].as_str().is_some_and(|id| !id.is_empty())
}

/// The identity exists before Riot finishes the session: new terms, a League
/// region or a Riot ID can still need the player. Only a session waiting for
/// a product can be handed to a game; one launched earlier cannot log in.
/// The session stays in that state while and after a game runs.
fn product_context(response: Option<(u16, serde_json::Value)>) -> Result<(), Reason> {
    let Some((200, body)) = response else {
        return Err(Reason::AuthUnavailable);
    };
    let state = body["loginState"].as_str();
    // Signed out meanwhile, for example from the Riot window. The login form
    // also requires an action, so check this first.
    if state == Some("PendingLoginStrategy") && !has_identity(&body) {
        return Err(Reason::SessionEnded);
    }
    if body["actionRequired"] == true {
        return Err(Reason::SessionActionRequired);
    }
    match state {
        Some("PendingProductContext") => Ok(()),
        _ => Err(Reason::SessionPending),
    }
}

/// Wait until the signed-in session can be handed to a game, showing the
/// Riot window once if Riot needs the player first.
fn await_product_context(
    client: &mut renderer::Renderer,
    progress: &mut dyn FnMut(LoginStep),
    cancel: &AtomicBool,
) -> Result<(), LoginError> {
    await_product_context_with(
        cancel,
        SESSION_TIMEOUT,
        || {
            LocalApi::read().map_or(Err(Reason::AuthUnavailable), |api| {
                product_context(api.get("/player-session-lifecycle/v1/session"))
            })
        },
        || {
            client.show()?;
            progress(LoginStep::Verification);
            Ok(())
        },
        || thread::sleep(POLL),
    )
}

fn await_product_context_with(
    cancel: &AtomicBool,
    timeout: Duration,
    mut observe: impl FnMut() -> Result<(), Reason>,
    mut show: impl FnMut() -> Result<(), LoginError>,
    mut wait: impl FnMut(),
) -> Result<(), LoginError> {
    let started = Instant::now();
    let mut shown = false;
    let mut diagnostics = LoginDiagnostics::default();
    loop {
        check_cancelled(cancel)?;
        let reason = match observe() {
            Ok(()) => return Ok(()),
            Err(reason) => reason,
        };
        check_cancelled(cancel)?;
        if reason == Reason::SessionEnded {
            return Err(LoginError::SessionEnded);
        }
        if reason == Reason::SessionActionRequired && !shown {
            show()?;
            shown = true;
        }
        diagnostics.waiting(reason);
        if started.elapsed() >= timeout {
            return Err(LoginError::Timeout);
        }
        wait();
    }
}

#[derive(Default)]
struct LoginDiagnostics(Option<Reason>);

impl LoginDiagnostics {
    fn waiting(&mut self, reason: Reason) {
        if self.0 != Some(reason) {
            logging::record(Event::LoginWaiting, reason);
            self.0 = Some(reason);
        }
    }
}

/// The process that wrote a lockfile (`name:pid:port:password:protocol`).
fn lockfile_pid(contents: &str) -> Option<u32> {
    contents.split(':').nth(1)?.parse().ok()
}

/// Whether `executable` is one of the Riot Client's own programs.
fn is_riot_client(executable: &std::path::Path) -> bool {
    executable.file_name().and_then(|name| name.to_str()).is_some_and(|name| {
        ["RiotClientServices.exe", "Riot Client.exe"]
            .iter()
            .any(|client| name.eq_ignore_ascii_case(client))
    })
}

/// The Riot Client's local HTTPS API, described by its lockfile.
struct LocalApi {
    base: String,
    password: String,
    client: reqwest::blocking::Client,
}

impl LocalApi {
    fn read() -> Option<Self> {
        Self::from_lockfile(&Self::lockfile()?)
    }

    /// Like `read`, but `None` for a lockfile left behind by a client that is
    /// gone. Its port may belong to another program by now, so a check that
    /// repeats in the background must not keep sending it the password.
    fn read_running() -> Option<Self> {
        let contents = Self::lockfile()?;
        let executable = windows::process_path(lockfile_pid(&contents)?)?;
        is_riot_client(&executable).then(|| Self::from_lockfile(&contents))?
    }

    fn lockfile() -> Option<String> {
        let lockfile = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)?
            .join(r"Riot Games\Riot Client\Config\lockfile");
        std::fs::read_to_string(lockfile).ok()
    }

    fn from_lockfile(contents: &str) -> Option<Self> {
        // name:pid:port:password:protocol
        let parts: Vec<&str> = contents.trim().split(':').collect();
        let [_, _, port, password, _] = parts[..] else {
            return None;
        };
        let client = reqwest::blocking::Client::builder()
            // The API is bound to loopback with a self-signed certificate.
            .danger_accept_invalid_certs(true)
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()
            .ok()?;
        Some(Self {
            base: format!("https://127.0.0.1:{}", port.parse::<u16>().ok()?),
            password: password.to_owned(),
            client,
        })
    }

    fn functions(&self) -> Option<HashSet<String>> {
        let body = self
            .client
            .get(format!("{}/help", self.base))
            .basic_auth("riot", Some(&self.password))
            .send()
            .ok()?
            .text()
            .ok()?;
        let help: serde_json::Value = serde_json::from_str(&body).ok()?;
        Some(help["functions"].as_object()?.keys().cloned().collect())
    }

    fn get(&self, path: &str) -> Option<(u16, serde_json::Value)> {
        let response = self
            .client
            .get(format!("{}{path}", self.base))
            .basic_auth("riot", Some(&self.password))
            .send()
            .ok()?;
        let status = response.status().as_u16();
        let body = response.text().ok().unwrap_or_default();
        Some((status, serde_json::from_str(&body).unwrap_or_default()))
    }

    fn restart_interface(&self) -> bool {
        self.client
            .post(format!("{}/riotclient/kill-and-restart-ux", self.base))
            .basic_auth("riot", Some(&self.password))
            .send()
            .is_ok_and(|response| response.status().is_success())
    }

    fn session(&self) -> Session {
        session_state(self.get("/player-session-lifecycle/v1/session"))
    }

    /// Ask the client to launch a product.
    fn launch(&self, game: Game) -> Launch {
        let response = self
            .client
            .post(format!(
                "{}/product-launcher/v1/products/{}/patchlines/live",
                self.base,
                game.product()
            ))
            .basic_auth("riot", Some(&self.password))
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body("{}")
            .send();
        match response {
            // 423: an earlier request already launched it.
            Ok(response) if response.status().is_success() || response.status() == 423 => {
                Launch::Accepted
            }
            // 424: the product is not up to date; Riot patches it before it
            // can launch, and accepts a new request once the patch is done.
            Ok(response) if response.status().as_u16() == 424 => Launch::Updating,
            Err(error) if error.is_timeout() => Launch::Pending,
            _ => Launch::Rejected,
        }
    }

    /// How far the update that keeps `game` from launching has progressed.
    /// Riot reports a zero estimate until it knows how long the rest takes.
    fn update_progress(&self, game: Game) -> Option<UpdateSnapshot> {
        let (status, body) = self.get(&format!(
            "/patch-proxy/v2/patch-states/products/{}/patchlines/live",
            game.product()
        ))?;
        if status != 200 {
            return None;
        }
        let progress = &body["progress"];
        let percent = progress["overallProgress"]
            .as_f64()
            .map(|value| (value.clamp(0.0, 100.0) * 10.0).round() as f32 / 10.0);
        let remaining_ms = progress["totalTimeRemainingMs"]
            .as_u64()
            .filter(|ms| *ms > 0)
            .map(|ms| ms / 1000 * 1000);
        let work = ["totalBytesDone", "totalBytesWritten", "totalBytesDownloaded"]
            .iter()
            .filter_map(|key| progress[*key].as_u64())
            .sum();
        let state = body["state"].as_str();
        let needs_launch = matches!(state, Some("OutOfDate" | "NeedsRepair"));
        Some(UpdateSnapshot {
            updating: needs_launch || matches!(state, Some("Updating" | "Repairing")),
            needs_launch,
            progress: UpdateProgress {
                percent,
                remaining_ms,
            },
            work,
        })
    }

    /// Read the product locale the client will launch `game` with.
    fn product_locale(&self, game: Game) -> Option<String> {
        let (status, body) = self.get(&product_locale_path(game))?;
        (status == 200).then(|| body.as_str().map(str::to_owned)).flatten()
    }

    /// Set the product locale before launching. Riot answers 201 on success and
    /// keeps the previous value when the locale is not installable, so callers
    /// verify with [`LocalApi::product_locale`] instead of trusting the status.
    fn set_product_locale(&self, game: Game, locale: &str) -> bool {
        self.client
            .put(format!("{}{}", self.base, product_locale_path(game)))
            .basic_auth("riot", Some(&self.password))
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(serde_json::json!(locale).to_string())
            .send()
            .is_ok_and(|response| response.status().is_success())
    }

    /// The game signs in to the region the Riot Client is set to. Riot's
    /// window moves it to the account's League region after each sign-in;
    /// without that window, an account from another region would start
    /// League in the previous account's region and fail to log in. An
    /// unreadable state changes nothing.
    fn follow_league_region(
        &self,
        timeout: Duration,
        cancel: &AtomicBool,
    ) -> Result<(), LoginError> {
        const REGION_LOCALE: &str = "/riotclient/region-locale";
        let (Some(info), Some((200, current)), Some((200, regions))) = (
            self.userinfo(),
            self.get(REGION_LOCALE),
            self.get("/data-store/v1/system-settings/region_data"),
        ) else {
            return Ok(());
        };
        let Some(region) = current["region"]
            .as_str()
            .and_then(|current| league_region(&info, &regions, current))
        else {
            return Ok(());
        };
        check_cancelled(cancel)?;
        logging::record(Event::LoginWaiting, Reason::RegionChange);
        // The same request as Riot's window; the result is read back below.
        let _ = self
            .client
            .put(format!("{}{REGION_LOCALE}", self.base))
            .basic_auth("riot", Some(&self.password))
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(serde_json::json!({"region": region, "locale": current["locale"]}).to_string())
            .send();
        let started = Instant::now();
        loop {
            check_cancelled(cancel)?;
            if self
                .get(REGION_LOCALE)
                .is_some_and(|(status, body)| status == 200 && body["region"] == region)
            {
                return Ok(());
            }
            if started.elapsed() >= timeout {
                return Err(LoginError::RegionFailed);
            }
            thread::sleep(POLL);
        }
    }

    /// Riot account information of the signed-in account.
    fn userinfo(&self) -> Option<serde_json::Value> {
        let (status, body) = self.get("/rso-auth/v1/authorization/userinfo")?;
        if status != 200 {
            return None;
        }
        // `userInfo` is itself a JSON document encoded as a string.
        match &body["userInfo"] {
            serde_json::Value::String(text) => serde_json::from_str(text).ok(),
            other => Some(other.clone()),
        }
    }

    /// Username of the signed-in account, if any.
    fn username(&self) -> Option<String> {
        self.userinfo()?["username"]
            .as_str()
            .filter(|name| !name.is_empty())
            .map(str::to_owned)
    }

    /// Read the game client's own session, not the Riot launcher's session.
    fn game_username(&self) -> Option<String> {
        let (status, body) = self.get("/lol-login/v1/session")?;
        if status != 200 || body["state"] != "SUCCEEDED" {
            return None;
        }
        body["username"]
            .as_str()
            .filter(|name| !name.is_empty())
            .map(str::to_owned)
    }

    /// The signed-in player's `GameName#TagLine`, read from the game client.
    ///
    /// Accounts added in bulk often carry only a login name and a password.
    /// Once the game client has a session, its own summoner record knows the
    /// Riot ID, so the account can be filled in without asking the user.
    /// `gameName` is empty for an unnamed account, and `tagLine` is
    /// upper-cased to match how Riot displays it.
    fn riot_id(&self) -> Option<String> {
        let (status, body) = self.get("/lol-summoner/v1/current-summoner")?;
        if status != 200 {
            return None;
        }
        riot_id_from_summoner(&body)
    }

    /// Banked days before the signed-in player's ranks decay, read from the
    /// game client. `None` until the client has loaded the ranked queues.
    fn decay(&self) -> Option<DecayReading> {
        let (status, body) = self.get("/lol-ranked/v1/current-ranked-stats")?;
        if status != 200 {
            return None;
        }
        decay_from_ranked_stats(&body, now_millis())
    }

    fn sign_out(&self, cancel: &AtomicBool) -> Result<(), LoginError> {
        check_cancelled(cancel)?;
        if !self
            .functions()
            .is_some_and(|functions| functions.contains("DeletePlayerSessionLifecycleV1Session"))
        {
            return Err(LoginError::SignOutFailed);
        }
        check_cancelled(cancel)?;
        let sent = self
            .client
            .delete(format!("{}/player-session-lifecycle/v1/session", self.base))
            .basic_auth("riot", Some(&self.password))
            .send()
            .is_ok_and(|response| response.status().is_success());
        if sent {
            Ok(())
        } else {
            Err(LoginError::SignOutFailed)
        }
    }
}

/// `GameName#TAGLINE` from a `/lol-summoner/v1/current-summoner` body.
///
/// `tagLine` arrives lower-cased (`tw2`) while Riot displays it upper-cased.
/// An unnamed account reports empty strings for both, which is not an error.
fn riot_id_from_summoner(body: &serde_json::Value) -> Option<String> {
    let game_name = body["gameName"].as_str()?.trim();
    let tag_line = body["tagLine"].as_str()?.trim();
    if game_name.is_empty() || tag_line.is_empty() {
        return None;
    }
    Some(format!("{game_name}#{}", tag_line.to_uppercase()))
}

/// Tiers Riot decays for inactivity. Lower tiers have no banked days.
const DECAY_TIERS: [&str; 4] = ["DIAMOND", "MASTER", "GRANDMASTER", "CHALLENGER"];

/// What a game client's ranked stats say about decay.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DecayReading {
    Ranked(RankedDecayReading),
    /// The queues are listed but none has a tier. Either the account is
    /// unranked everywhere or the client listed its queues before their tiers,
    /// so one such answer must not erase a reading.
    NoTier,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RankedDecayReading {
    pub observation: DecayObservation,
    pub solo: QueueDecay,
    pub flex: QueueDecay,
    pub flex_decay_limit: Option<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QueueDecay {
    /// The tier can decay, but this response omitted its banked days.
    Unavailable,
    NoDecay,
    Banked(u32),
}

/// Solo/Duo and Flex banked days from a `/lol-ranked/v1/current-ranked-stats`
/// body: each queue's `warnings.daysUntilDecay`.
///
/// The field is only meaningful for a tier that decays, so any other tier, a
/// missing queue or a negative value counts as "does not decay". `None` while
/// the client is still loading: no queues yet, or a tier that decays without
/// its count while no other queue has one either. Reading that as "nothing
/// decays" would erase the previous reading.
///
/// A live client returned a count for Master Solo/Duo alongside
/// `"warnings": null` for Diamond III Flex. Accept the available count
/// and mark the other queue as unavailable so its last reading can age.
fn decay_from_ranked_stats(body: &serde_json::Value, read_at: u64) -> Option<DecayReading> {
    let queues = body["queues"].as_array().filter(|queues| !queues.is_empty())?;
    if !queues.iter().any(|queue| queue["tier"].as_str().is_some_and(|tier| !tier.is_empty())) {
        return Some(DecayReading::NoTier);
    }
    let queue = |queue_type: &str| queues.iter().find(|queue| queue["queueType"] == queue_type);
    let decays = |queue: &serde_json::Value| {
        let tier = queue["tier"].as_str().unwrap_or_default().to_ascii_uppercase();
        DECAY_TIERS.contains(&tier.as_str())
    };
    let banked_days = |queue_type: &str| {
        let Some(queue) = queue(queue_type).filter(|queue| decays(queue)) else { return QueueDecay::NoDecay };
        let Some(days) = queue["warnings"]["daysUntilDecay"].as_i64() else { return QueueDecay::Unavailable };
        u32::try_from(days).map_or(QueueDecay::NoDecay, QueueDecay::Banked)
    };
    let solo = banked_days("RANKED_SOLO_5x5");
    let flex = banked_days("RANKED_FLEX_SR");
    if matches!(
        (solo, flex),
        // Still loading: nothing has its count yet.
        (QueueDecay::Unavailable, QueueDecay::Unavailable | QueueDecay::NoDecay)
            | (QueueDecay::NoDecay, QueueDecay::Unavailable)
    ) {
        return None;
    }
    let games = ["RANKED_SOLO_5x5", "RANKED_FLEX_SR"]
        .into_iter()
        .filter_map(queue)
        .filter(|queue| queue["wins"].is_u64())
        .map(|queue| queue["wins"].as_u64().unwrap_or(0) + queue["losses"].as_u64().unwrap_or(0))
        .reduce(|solo, flex| solo + flex)
        .and_then(|games| u32::try_from(games).ok());
    let flex_decay_limit = match flex {
        QueueDecay::Banked(_) => queue("RANKED_FLEX_SR").and_then(days_until_below_diamond),
        _ => None,
    };
    Some(DecayReading::Ranked(RankedDecayReading {
        observation: DecayObservation { read_at, seen_at: read_at, games },
        solo,
        flex,
        flex_decay_limit,
    }))
}

/// How many days a ranked queue with no banked days left can lose LP before it
/// surely drops below Diamond: 50 LP a day through Diamond's 400 LP, and 75 a
/// day through an apex tier's LP first. An apex rank demoted by decay is
/// counted as landing at the top of Diamond, so the limit is never too short.
fn days_until_below_diamond(queue: &serde_json::Value) -> Option<u32> {
    const DIAMOND_LP: u32 = 400;
    let lp = u32::try_from(queue["leaguePoints"].as_u64()?).ok()?;
    let tier = queue["tier"].as_str()?.to_ascii_uppercase();
    if tier == "DIAMOND" {
        let divisions_above = match queue["division"].as_str()? {
            "IV" => 0,
            "III" => 1,
            "II" => 2,
            "I" => 3,
            _ => return None,
        };
        // The day LP would fall below Diamond IV 0 demotes the rank.
        Some((divisions_above * 100 + lp) / 50 + 1)
    } else if DECAY_TIERS.contains(&tier.as_str()) {
        Some(lp / 75 + 1 + (DIAMOND_LP - 1) / 50 + 1)
    } else {
        None
    }
}

/// The Riot Client region (a `region_data` key such as `EUW`) to switch to so
/// that League signs in to one of the account's platforms (such as `EUW1`).
/// Like Riot's window, keep a region the account plays on, otherwise take
/// the account's current platform. `None` when nothing needs to change or
/// the account has no known League platform.
fn league_region(
    info: &serde_json::Value,
    regions: &serde_json::Value,
    current: &str,
) -> Option<String> {
    let platforms: Vec<&str> = std::iter::once(&info["lol"])
        .chain(info["lol_region"].as_array().into_iter().flatten())
        .filter(|account| account["active"] != false)
        .filter_map(|account| account["cpid"].as_str())
        .collect();
    let platform = *platforms.first()?;
    let platform_of = |region: &str| regions[region]["rso_platform_id"].as_str();
    if platform_of(current).is_some_and(|current| platforms.contains(&current)) {
        return None;
    }
    // Some regions are named after their platform (KR); most are not (EUW).
    let region = if platform_of(platform).is_some() {
        platform.to_owned()
    } else {
        regions
            .as_object()?
            .iter()
            .find(|(_, data)| data["rso_platform_id"] == platform)?
            .0
            .clone()
    };
    (region != current).then_some(region)
}

/// The League suspension in Riot's userinfo `ban.restrictions`, if any.
/// Chat, ranked and reputation restrictions still allow playing.
fn league_ban(info: &serde_json::Value, now_millis: u64) -> Option<Ban> {
    let mut ban: Option<Ban> = None;
    for restriction in info["ban"]["restrictions"].as_array()? {
        if restriction["scope"] != "lol" {
            continue;
        }
        let until = match restriction["type"].as_str() {
            Some("PERMANENT_BAN") => None,
            Some("TIME_BAN") => match restriction["dat"]["expirationMillis"].as_u64() {
                Some(until) if until > now_millis => Some(until),
                _ => continue,
            },
            _ => continue,
        };
        // A permanent ban outlasts any timed one; otherwise the latest end wins.
        ban = Some(Ban {
            until: match (ban, until) {
                (Some(Ban { until: None }), _) | (_, None) => None,
                (Some(Ban { until: Some(other) }), Some(until)) => Some(other.max(until)),
                (None, until) => until,
            },
        });
    }
    ban
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

/// Account flags read from Riot's userinfo once a sign-in is confirmed.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct SignInInfo {
    pub ban: Option<Ban>,
    pub phone_verified: Option<bool>,
}

/// Whether Riot's userinfo reports a verified phone number (used for Clash).
/// `None` when the claim is missing or not a boolean.
fn phone_verified(info: &serde_json::Value) -> Option<bool> {
    info["phone_number_verified"].as_bool()
}

/// The account flags in `info`, Riot's userinfo read after `account_id` signed
/// in. The session can change in between, so an answer that names another
/// account is an error rather than that account's flags. Without a name, the
/// suspension is still reported but the phone status is not attributed.
fn sign_in_info(
    info: &serde_json::Value,
    account_id: &str,
    now_millis: u64,
) -> Result<SignInInfo, LoginError> {
    let named = match info["username"].as_str().filter(|name| !name.is_empty()) {
        Some(name) if !name.eq_ignore_ascii_case(account_id) => {
            return Err(LoginError::AccountMismatch)
        }
        name => name.is_some(),
    };
    Ok(SignInInfo {
        ban: league_ban(info, now_millis),
        phone_verified: phone_verified(info).filter(|_| named),
    })
}

/// Hand the account flags Riot reports for the signed-in account to
/// `on_account`. Riot disconnects a suspended account as soon as the game
/// starts, so stop before launching one unless `on_account` returns true. An
/// unreadable userinfo is not reported and does not block the login; one that
/// names another account ends it.
fn check_account(
    account_id: &str,
    game: Option<Game>,
    on_account: &mut dyn FnMut(SignInInfo) -> bool,
) -> Result<(), LoginError> {
    let Some(info) = LocalApi::read().and_then(|api| api.userinfo()) else {
        return Ok(());
    };
    let flags = sign_in_info(&info, account_id, now_millis())?;
    let launch_banned = on_account(flags);
    match flags.ban {
        Some(ban) if game.is_some() && !launch_banned => Err(LoginError::Banned(ban)),
        _ => Ok(()),
    }
}

/// League/TFT client processes (closing them only ends the lobby).
const CLIENT_PROCESSES: [&str; 5] = [
    "leagueclient.exe",
    "leagueclientux.exe",
    "leagueclientuxrender.exe",
    "tftclient.exe",
    "tftclient-win64-shipping.exe",
];
/// The in-match game process (closing it abandons the match).
const GAME_PROCESS: &str = "league of legends.exe";

struct Process {
    name: String,
    pid: u32,
}

fn running_processes() -> Vec<Process> {
    let mut command = std::process::Command::new("tasklist");
    command.args(["/FO", "CSV", "/NH"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let Ok(output) = command.output() else {
        return Vec::new();
    };
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let mut fields = line.split("\",\"");
            Some(Process {
                name: fields.next()?.trim_matches('"').to_ascii_lowercase(),
                pid: fields.next()?.trim_matches('"').parse().ok()?,
            })
        })
        .collect()
}

/// Whether a match is being played, so an update restart can wait for it.
pub fn in_game() -> bool {
    running_processes().iter().any(|process| process.name == GAME_PROCESS)
}

/// Whether leaving now could count as abandoning: a match, or the ready check
/// and champion select before it.
pub fn committed_to_match() -> bool {
    let processes = running_processes();
    processes.iter().any(|process| process.name == GAME_PROCESS)
        || game_client_apis(&processes)
            .unwrap_or_default()
            .iter()
            .any(|api| leads_to_match(api.get(GAMEFLOW_PHASE)))
}

/// Where the League client is: `"None"`, `"Lobby"`, `"ChampSelect"`…
const GAMEFLOW_PHASE: &str = "/lol-gameflow/v1/gameflow-phase";

fn leads_to_match(response: Option<(u16, serde_json::Value)>) -> bool {
    let Some((200, phase)) = response else { return false };
    matches!(
        phase.as_str(),
        Some("ReadyCheck" | "ChampSelect" | "GameStart" | "InProgress" | "Reconnect")
    )
}

/// The open League clients: a client that was restarted has another number.
pub fn league_client_ids() -> Vec<u32> {
    let processes = running_processes();
    let mut ids: Vec<u32> =
        processes.iter().filter(|process| process.name == "leagueclient.exe").map(|process| process.pid).collect();
    ids.sort_unstable();
    ids
}

/// Restart only the interface of the open League client, which stays signed in.
/// False when none is open, or when it is anywhere near a match.
pub fn reload_league_interface() -> bool {
    let apis = game_client_apis(&running_processes()).unwrap_or_default();
    !apis.is_empty()
        && apis.iter().all(|api| can_reload(api.get(GAMEFLOW_PHASE)))
        && apis.iter().all(LocalApi::restart_interface)
}

fn can_reload(response: Option<(u16, serde_json::Value)>) -> bool {
    matches!(response, Some((200, phase)) if matches!(phase.as_str(), Some("None" | "Lobby" | "EndOfGame")))
}

/// The local API of every running League client, or `None` as soon as one
/// of them cannot be trusted.
///
/// Each League client listens on its own port, described by the lockfile in its
/// install directory; the Riot Client's API does not answer for it. Standalone
/// TFT (`TFTClient.exe`, Unreal Engine) has no LCU lockfile.
fn game_client_apis(processes: &[Process]) -> Option<Vec<LocalApi>> {
    processes
        .iter()
        .filter(|process| process.name == "leagueclient.exe")
        .map(|process| {
            let executable = windows::process_path(process.pid)?;
            let contents = std::fs::read_to_string(executable.parent()?.join("lockfile")).ok()?;
            // Do not trust a lockfile left by a different process or installation.
            if lockfile_pid(&contents)? != process.pid {
                return None;
            }
            LocalApi::from_lockfile(&contents)
        })
        .collect()
}

fn game_username(processes: &[Process]) -> Option<String> {
    let mut username: Option<String> = None;
    for api in game_client_apis(processes)? {
        let name = api.game_username()?;
        if username
            .as_ref()
            .is_some_and(|previous| !previous.eq_ignore_ascii_case(&name))
        {
            return None;
        }
        username = Some(name);
    }
    username
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct GameStatus {
    pub client_open: bool,
    pub in_game: bool,
    /// Username signed in to the Riot Client, when the API answers.
    pub signed_in_user: Option<String>,
    /// Username independently confirmed by every running game client's API.
    pub game_user: Option<String>,
}

impl GameStatus {
    pub fn league_running(&self) -> bool {
        self.client_open || self.in_game
    }

    pub fn signed_in_as(&self, account_id: &str) -> bool {
        let matches = |name: &Option<String>| {
            name.as_deref()
                .is_some_and(|name| !name.is_empty() && name.eq_ignore_ascii_case(account_id))
        };
        matches(&self.signed_in_user) && (!self.league_running() || matches(&self.game_user))
    }
}

/// Whether a game client exists; does not perform local API requests.
pub fn game_client_running() -> bool {
    running_processes().iter().any(|process| {
        matches!(
            process.name.as_str(),
            "leagueclient.exe" | "tftclient.exe" | "tftclient-win64-shipping.exe"
        )
    })
}

/// Path of the executable running as `pid`.
pub fn process_image(pid: u32) -> Option<PathBuf> {
    windows::process_path(pid)
}

/// Login name of the account in the League client whose window belongs to `interface`
/// (`LeagueClientUx.exe`). `None` until that client has signed in.
///
/// The lockfile is next to that executable, so this needs no process listing
/// and can repeat while the client is open.
pub fn league_username(interface: &std::path::Path) -> Option<String> {
    let directory = interface.parent()?;
    let contents = std::fs::read_to_string(directory.join("lockfile")).ok()?;
    // Do not trust a lockfile left by a different process or installation.
    let owner = windows::process_path(lockfile_pid(&contents)?)?;
    if owner.parent() != Some(directory)
        || !owner.file_name().is_some_and(|name| name.eq_ignore_ascii_case("LeagueClient.exe"))
    {
        return None;
    }
    LocalApi::from_lockfile(&contents)?.game_username()
}

/// Only adopt profile metadata from a game session for this account.
pub fn signed_in_riot_id_for(account_id: &str) -> Option<String> {
    let processes = running_processes();
    let username = game_username(&processes)?;
    if !username.eq_ignore_ascii_case(account_id) { return None; }
    riot_id_from_processes(&processes)
}

/// The account signed in to the running Riot Client and whether Riot reports
/// a verified phone number for it.
///
/// `None` when the Riot Client is closed, not signed in, omits `username`, or
/// omits a boolean `phone_number_verified` claim.
pub fn signed_in_phone_verified() -> Option<(String, bool)> {
    let api = LocalApi::read_running()?;
    if api.session() != Session::SignedIn {
        return None;
    }
    let info = api.userinfo()?;
    let username = info["username"].as_str().filter(|name| !name.is_empty())?;
    let verified = phone_verified(&info)?;
    Some((username.to_owned(), verified))
}

/// The account signed in to the running game client, with the rank decay that
/// client reports for it.
///
/// Riot reports decay only to the signed-in player's own client, so this is
/// the one way to learn it. `None` when no client is open, the clients
/// disagree about who is signed in, the session changed while the stats were
/// read, or the ranked queues are still loading.
pub fn signed_in_decay() -> Option<(String, DecayReading)> {
    let processes = running_processes();
    let mut username: Option<String> = None;
    let mut reading = None;
    for api in game_client_apis(&processes)? {
        let name = api.game_username()?;
        if username.as_ref().is_some_and(|previous| !previous.eq_ignore_ascii_case(&name)) {
            return None;
        }
        if reading.is_none() {
            reading = api.decay();
            // The stats belong to `name` only if it is still signed in.
            if !api.game_username()?.eq_ignore_ascii_case(&name) {
                return None;
            }
        }
        username = Some(name);
    }
    Some((username?, reading?))
}

/// The signed-in player's `GameName#TagLine`, from the game client's own API.
///
/// `/lol-summoner/v1/current-summoner` belongs to the League client, which
/// listens on its own port described by its own lockfile. Asking the Riot
/// Client's API for it always fails, which is why this asks through the same
/// path as [`game_username`]: the League client process, its install directory,
/// and a lockfile whose PID matches that process.
fn riot_id_from_processes(processes: &[Process]) -> Option<String> {
    let mut riot_id: Option<String> = None;
    for api in game_client_apis(processes)? {
        let found = api.riot_id()?;
        // Two clients on one machine must not disagree about who is signed in.
        if riot_id
            .as_ref()
            .is_some_and(|previous| !previous.eq_ignore_ascii_case(&found))
        {
            return None;
        }
        riot_id = Some(found);
    }
    riot_id
}

pub fn status() -> GameStatus {
    let processes = running_processes();
    let signed_in_user = LocalApi::read()
        .filter(|api| api.session() == Session::SignedIn)
        .and_then(|api| api.username());
    let has_league = processes.iter().any(|process| process.name == "leagueclient.exe");
    let has_tft_standalone = processes.iter().any(|process| {
        matches!(
            process.name.as_str(),
            "tftclient.exe" | "tftclient-win64-shipping.exe"
        )
    });
    let game_user = if has_league {
        game_username(&processes)
    } else if has_tft_standalone {
        // Standalone TFT (Unreal Engine) has no LCU lockfile; its session is
        // owned by the signed-in Riot Client that launched it.
        signed_in_user.clone()
    } else {
        None
    };
    GameStatus {
        client_open: processes
            .iter()
            .any(|process| CLIENT_PROCESSES.contains(&process.name.as_str())),
        in_game: processes.iter().any(|process| process.name == GAME_PROCESS),
        signed_in_user,
        game_user,
    }
}

/// Close the League/TFT client and game: politely first, then forcefully.
fn close_league(cancel: &AtomicBool) -> Result<(), LoginError> {
    let names: Vec<&str> = CLIENT_PROCESSES
        .iter()
        .copied()
        .chain([GAME_PROCESS])
        .collect();
    let taskkill = |force: bool| {
        let mut command = std::process::Command::new("taskkill");
        if force {
            command.arg("/F");
        }
        // `/T` also ends the crash-handler and crashpad children, which are not
        // in `names` and would otherwise keep the tree alive.
        command.arg("/T");
        for name in &names {
            command.args(["/IM", name]);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        let _ = command.output();
    };
    let closed = || {
        let processes = running_processes();
        !processes
            .iter()
            .any(|process| names.contains(&process.name.as_str()))
    };
    close_league_with(cancel, taskkill, closed, || {
        thread::sleep(Duration::from_millis(500));
    })
}

fn check_cancelled(cancel: &AtomicBool) -> Result<(), LoginError> {
    if cancel.load(Ordering::SeqCst) {
        Err(LoginError::Cancelled)
    } else {
        Ok(())
    }
}

fn close_league_with(
    cancel: &AtomicBool,
    mut taskkill: impl FnMut(bool),
    mut closed: impl FnMut() -> bool,
    mut wait: impl FnMut(),
) -> Result<(), LoginError> {
    check_cancelled(cancel)?;
    taskkill(false);
    for attempt in 0..20 {
        wait();
        check_cancelled(cancel)?;
        if closed() {
            return Ok(());
        }
        if attempt == 10 {
            check_cancelled(cancel)?;
            taskkill(true);
        }
    }
    check_cancelled(cancel)?;
    if closed() {
        Ok(())
    } else {
        Err(LoginError::CloseFailed)
    }
}

/// What to do once the account is signed in.
#[derive(Clone, Copy, Debug, Default)]
pub struct LaunchOptions<'a> {
    /// Product to start after signing in; `None` leaves the client open.
    pub game: Option<Game>,
    /// Product locale to apply before the launch request.
    pub locale: Option<&'a str>,
    /// Close a League client that belongs to another account.
    pub close_running: bool,
    /// Block the VN identity-provider domains in `hosts` for this login and
    /// restore them afterwards. Riot then skips its "update your profile"
    /// flow, which otherwise hangs a VN account until its retry limit.
    pub skip_profile_update: bool,
}

/// Sign in through Riot's native form, then launch the requested game.
/// `on_account` receives the account flags Riot reports once signed in and
/// returns whether a suspended account may still launch the game.
/// Sign in and launch, starting over when an attempt fails for a reason that
/// passes by itself: Riot sometimes closes the game client and drops its own
/// session on the first launch after a start.
pub fn login(
    account_id: &str,
    password: &str,
    options: LaunchOptions<'_>,
    progress: &mut dyn FnMut(LoginStep),
    on_update: &mut dyn FnMut(Option<UpdateProgress>),
    on_account: &mut dyn FnMut(SignInInfo) -> bool,
    cancel: &AtomicBool,
) -> Result<LoginOutcome, LoginError> {
    login_with_retries(
        |retry| {
            if retry {
                progress(LoginStep::Retrying);
                on_update(None);
            }
            // A client that this login started and never confirmed is stuck.
            // Close it before trying again, but never a match.
            let close_running = options.close_running || (retry && !in_game());
            let options = LaunchOptions { close_running, ..options };
            login_once(account_id, password, options, progress, on_update, on_account, cancel)
        },
        || wait_or_cancel(RETRY_DELAY, cancel),
    )
}

const LOGIN_ATTEMPTS: u32 = 3;
const RETRY_DELAY: Duration = Duration::from_secs(3);
/// A longer attempt was held up by an update, which a new one would repeat.
const RETRY_WITHIN: Duration = Duration::from_secs(200);
/// Riot answers again within seconds of a sign-out, or not at all.
const SIGN_OUT_SILENCE: Duration = Duration::from_secs(20);

fn login_with_retries(
    mut attempt: impl FnMut(bool) -> Result<LoginOutcome, LoginError>,
    mut wait: impl FnMut() -> Result<(), LoginError>,
) -> Result<LoginOutcome, LoginError> {
    let mut attempts = 1;
    loop {
        let started = Instant::now();
        let result = attempt(attempts > 1);
        match result {
            Err(error)
                if error.passes_by_itself()
                    && attempts < LOGIN_ATTEMPTS
                    && started.elapsed() < RETRY_WITHIN =>
            {
                // Each failure is logged, also when a later attempt succeeds.
                logging::record(Event::LoginWaiting, error.reason());
                wait()?;
                attempts += 1;
            }
            result => return result,
        }
    }
}

fn wait_or_cancel(duration: Duration, cancel: &AtomicBool) -> Result<(), LoginError> {
    let started = Instant::now();
    while started.elapsed() < duration {
        check_cancelled(cancel)?;
        thread::sleep(Duration::from_millis(100));
    }
    check_cancelled(cancel)
}

fn login_once(
    account_id: &str,
    password: &str,
    options: LaunchOptions<'_>,
    progress: &mut dyn FnMut(LoginStep),
    on_update: &mut dyn FnMut(Option<UpdateProgress>),
    on_account: &mut dyn FnMut(SignInInfo) -> bool,
    cancel: &AtomicBool,
) -> Result<LoginOutcome, LoginError> {
    let LaunchOptions {
        game,
        locale,
        close_running,
        skip_profile_update,
    } = options;
    check_cancelled(cancel)?;
    // The patch must stay in place for the whole login: Riot's profile flow
    // runs during it, not before. Restored in a scope guard so an error or
    // cancellation cannot leave the machine patched.
    let _vn_patch = crate::vn_hosts::Guard::new(skip_profile_update)
        .map_err(|_| LoginError::HostsPatchFailed)?;
    let path = client_path().ok_or(LoginError::ClientMissing)?;
    let current = status();
    check_cancelled(cancel)?;
    if current.league_running() && (close_running || !current.signed_in_as(account_id)) {
        if !close_running {
            return Err(LoginError::LeagueRunning);
        }
        progress(LoginStep::CloseLeague);
        close_league(cancel)?;
    }
    // Otherwise a running game already belongs to this account.
    let game_open = current.league_running() && !close_running;
    // Keep startup verification visible; temporary renderer ownership starts
    // only after the lifecycle confirms that the client is signed out.
    let mut client = renderer::Renderer::new(&path);
    progress(LoginStep::OpenClient);
    client.ensure_service(cancel)?;
    let started = Instant::now();
    let mut sign_out_sent: Option<Instant> = None;
    let mut lost: Option<Instant> = None;
    let mut verification_shown = false;
    let mut diagnostics = LoginDiagnostics::default();
    loop {
        check_cancelled(cancel)?;
        if started.elapsed() > LOGIN_TIMEOUT {
            return Err(LoginError::Timeout);
        }
        if let Some(api) = LocalApi::read() {
            match api.session() {
                Session::SignedIn => match api.username() {
                    Some(name) if name.eq_ignore_ascii_case(account_id) => {
                        client.restore()?;
                        check_cancelled(cancel)?;
                        check_account(account_id, game, on_account)?;
                        if let Some(game) = game {
                            if !game_open {
                                await_product_context(&mut client, progress, cancel)?;
                            }
                            progress(LoginStep::LaunchGame);
                            start_game(game, account_id, locale, progress, on_update, cancel)?;
                        }
                        progress(LoginStep::Done);
                        return Ok(LoginOutcome::AlreadySignedIn);
                    }
                    Some(_) if sign_out_sent.is_none() => {
                        // Signing in needs a client this app can restart; do
                        // not sign the other account out without one.
                        client.ensure_controllable()?;
                        progress(LoginStep::SignOut);
                        api.sign_out(cancel)?;
                        sign_out_sent = Some(Instant::now());
                    }
                    Some(_)
                        if sign_out_sent
                            .is_some_and(|sent| sent.elapsed() > Duration::from_secs(15)) =>
                    {
                        return Err(LoginError::SignOutFailed)
                    }
                    _ => diagnostics.waiting(Reason::AuthIdentityPending),
                },
                Session::SignedOut => break,
                Session::Unknown(reason) => {
                    if reason == Reason::AuthInteraction && !verification_shown {
                        progress(LoginStep::Verification);
                        verification_shown = true;
                    }
                    diagnostics.waiting(reason);
                    // After signing the other account out, Riot sometimes
                    // stops answering for good; only a restart helps then.
                    if reason != Reason::AuthUnavailable {
                        lost = None;
                    } else if sign_out_sent.is_some()
                        && lost.get_or_insert_with(Instant::now).elapsed() > SIGN_OUT_SILENCE
                    {
                        return Err(LoginError::SignOutFailed);
                    }
                }
            }
        }
        thread::sleep(POLL);
    }
    renderer::sign_in(&mut client, account_id, password, progress, cancel)?;
    // Dropping `client` on a ban reopens the normal Riot window.
    check_account(account_id, game, on_account)?;
    if let Some(game) = game {
        await_product_context(&mut client, progress, cancel)?;
        // The game replaces the Riot window, so do not reopen it in between.
        // If the launch fails or is cancelled, dropping `client` reopens it.
        client.close_debugger()?;
        check_cancelled(cancel)?;
        progress(LoginStep::LaunchGame);
        start_game(game, account_id, locale, progress, on_update, cancel)?;
        client.replaced_by_game();
    } else {
        // No launch now, but the next manual start should already be in the
        // account's language, so apply it to the product the user plays.
        if let Some(locale) = locale {
            apply_locale(Game::League, locale, cancel);
        }
        client.restore()?;
        check_cancelled(cancel)?;
    }
    progress(LoginStep::Done);
    Ok(LoginOutcome::SignedIn)
}

#[cfg(windows)]
mod windows {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_TERMINATE,
    };

    /// Whether Windows refuses to let this process end `pid`, as for a process
    /// running as administrator when this one is not. An exited process is
    /// not refused.
    pub fn terminate_denied(pid: u32) -> bool {
        // SAFETY: plain terminate-right probe, closed below; nothing is ended.
        let process = unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) };
        if process.is_null() {
            // SAFETY: reads this thread's error from the call above.
            return unsafe { GetLastError() } == ERROR_ACCESS_DENIED;
        }
        // SAFETY: handle opened above.
        unsafe { CloseHandle(process) };
        false
    }

    pub fn process_path(pid: u32) -> Option<std::path::PathBuf> {
        // SAFETY: plain query handle, closed below.
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if process.is_null() {
            return None;
        }
        let mut buffer = [0u16; 1024];
        let mut length = buffer.len() as u32;
        // SAFETY: buffer and length describe a writable UTF-16 buffer.
        let ok =
            unsafe { QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut length) };
        // SAFETY: handle opened above.
        unsafe { CloseHandle(process) };
        if ok == 0 {
            return None;
        }
        let path = String::from_utf16_lossy(&buffer[..length as usize]);
        Some(std::path::PathBuf::from(path))
    }

    /// Hide the Riot Client's window, leaving it running in the tray.
    ///
    /// Riot's renderer calls `UxService.minimize()` once the launch request is
    /// accepted, which keeps a taskbar button around. The client owns a tray
    /// icon for as long as it runs, so the window is hidden instead: it leaves
    /// the taskbar entirely and comes back from that icon, the same way its
    /// own "run in background" mode behaves.
    pub fn hide_riot_client() {
        use windows_sys::Win32::Foundation::LPARAM;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            EnumWindows, GetWindowThreadProcessId, IsWindowVisible, ShowWindow, SW_HIDE,
        };

        let targets: Vec<u32> = crate::riot_client::running_processes()
            .into_iter()
            .filter(|process| process.name == "riot client.exe")
            .map(|process| process.pid)
            .collect();
        if targets.is_empty() {
            return;
        }

        struct Search<'a> {
            targets: &'a [u32],
        }
        unsafe extern "system" fn callback(window: *mut core::ffi::c_void, param: LPARAM) -> i32 {
            // SAFETY: `param` is the `&mut Search` passed to `EnumWindows`.
            let search = unsafe { &mut *(param as *mut Search) };
            let mut pid = 0u32;
            // SAFETY: plain query of the window's owning process.
            unsafe { GetWindowThreadProcessId(window, &mut pid) };
            if search.targets.contains(&pid) && unsafe { IsWindowVisible(window) } != 0 {
                // SAFETY: `window` came from the enumeration.
                unsafe { ShowWindow(window, SW_HIDE) };
            }
            1
        }

        let mut search = Search { targets: &targets };
        // SAFETY: the callback only reads `search`, which outlives the call.
        unsafe {
            EnumWindows(Some(callback), &mut search as *mut Search as LPARAM);
        }
    }

    /// Arguments `pid` was started with, split as Windows splits them.
    pub fn process_args(pid: u32) -> Option<Vec<std::ffi::OsString>> {
        use std::mem::size_of;
        use std::os::windows::ffi::OsStringExt;
        use windows_sys::Wdk::System::Threading::{
            NtQueryInformationProcess, ProcessCommandLineInformation,
        };
        use windows_sys::Win32::Foundation::{LocalFree, UNICODE_STRING};
        use windows_sys::Win32::UI::Shell::CommandLineToArgvW;

        // SAFETY: plain query handle, closed below.
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if process.is_null() {
            return None;
        }
        let mut bytes = 0;
        // SAFETY: the empty-buffer call only reports the required size.
        unsafe {
            NtQueryInformationProcess(
                process,
                ProcessCommandLineInformation,
                std::ptr::null_mut(),
                0,
                &mut bytes,
            )
        };
        // Word-aligned for the UNICODE_STRING header that starts the buffer.
        let mut buffer = vec![0usize; (bytes as usize).div_ceil(size_of::<usize>())];
        // SAFETY: buffer and size describe a writable, word-aligned buffer.
        let status = unsafe {
            NtQueryInformationProcess(
                process,
                ProcessCommandLineInformation,
                buffer.as_mut_ptr().cast(),
                (buffer.len() * size_of::<usize>()) as u32,
                &mut bytes,
            )
        };
        // SAFETY: handle opened above.
        unsafe { CloseHandle(process) };
        if status < 0 || buffer.len() * size_of::<usize>() < size_of::<UNICODE_STRING>() {
            return None;
        }
        // SAFETY: on success the buffer starts with a UNICODE_STRING whose
        // text lies inside the same buffer.
        let mut line = unsafe {
            let text = &*buffer.as_ptr().cast::<UNICODE_STRING>();
            if text.Buffer.is_null() {
                return None;
            }
            std::slice::from_raw_parts(text.Buffer, text.Length as usize / 2).to_vec()
        };
        if line.is_empty() {
            return None;
        }
        line.push(0);
        let mut count = 0;
        // SAFETY: `line` is a terminated UTF-16 string.
        let argv = unsafe { CommandLineToArgvW(line.as_ptr(), &mut count) };
        if argv.is_null() {
            return None;
        }
        let args = (0..count as usize)
            .map(|index| {
                // SAFETY: Windows returned `count` terminated strings.
                unsafe {
                    let arg = *argv.add(index);
                    let length = (0..).take_while(|&unit| *arg.add(unit) != 0).count();
                    std::ffi::OsString::from_wide(std::slice::from_raw_parts(arg, length))
                }
            })
            .collect();
        // SAFETY: CommandLineToArgvW allocates the array with LocalAlloc.
        unsafe { LocalFree(argv.cast()) };
        Some(args)
    }
}

#[cfg(not(windows))]
mod windows {
    pub fn terminate_denied(_: u32) -> bool {
        false
    }

    pub fn hide_riot_client() {}

    pub fn process_path(_: u32) -> Option<std::path::PathBuf> {
        None
    }

    pub fn process_args(_: u32) -> Option<Vec<std::ffi::OsString>> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    #[test]
    fn a_login_starts_over_only_for_failures_that_pass_by_themselves() {
        let run = |results: &[Result<LoginOutcome, LoginError>]| {
            let calls = Cell::new(0);
            let result = login_with_retries(
                |retry| {
                    let call = calls.get();
                    assert_eq!(retry, call > 0);
                    calls.set(call + 1);
                    results[call]
                },
                || Ok(()),
            );
            (result, calls.get())
        };
        let failed = Err(LoginError::GameLaunchFailed);
        let done = Ok(LoginOutcome::SignedIn);
        assert_eq!(run(&[done]), (done, 1));
        assert_eq!(run(&[failed, done]), (done, 2));
        assert_eq!(run(&[failed, Err(LoginError::SignOutFailed), done]), (done, 3));
        assert_eq!(run(&[failed, failed, failed]), (failed, 3));
        for error in [
            LoginError::AuthRejected,
            LoginError::CaptchaRejected,
            LoginError::RateLimited,
            LoginError::Cancelled,
            LoginError::AccountMismatch,
            LoginError::Banned(Ban { until: None }),
        ] {
            assert_eq!(run(&[Err(error)]), (Err(error), 1));
        }
        // Cancelling during the pause ends the login.
        let result = login_with_retries(|_| failed, || Err(LoginError::Cancelled));
        assert_eq!(result, Err(LoginError::Cancelled));
    }

    #[test]
    fn the_interface_is_reloaded_only_away_from_a_match() {
        for phase in ["None", "Lobby", "EndOfGame"] {
            assert!(can_reload(Some((200, phase.into()))), "{phase}");
        }
        for phase in ["Matchmaking", "ReadyCheck", "ChampSelect", "InProgress", "Reconnect", "WaitingForStats"] {
            assert!(!can_reload(Some((200, phase.into()))), "{phase}");
        }
        assert!(!can_reload(Some((404, serde_json::Value::Null))));
        assert!(!can_reload(None));
    }

    #[test]
    fn reads_where_league_is_installed() {
        let settings = "product_install_full_path: \"C:/Riot Games/League of Legends\"\nproduct_install_root: \"C:/Riot Games\"\n";
        assert_eq!(install_path(settings), Some("C:/Riot Games/League of Legends".into()));
        assert_eq!(install_path("product_install_full_path: \"\"\n"), None);
        assert_eq!(install_path("other: 1"), None);
    }

    #[test]
    fn a_client_that_closes_while_starting_is_relaunched_or_given_up_on_quickly() {
        // (session survives, expected result, launch requests)
        for (session, expected, launches) in [(true, Ok(()), 2), (false, Err(LoginError::GameLaunchFailed), 1)] {
            let polls = Cell::new(0);
            let requests = Cell::new(0);
            let result = launch_game_with(
                "selected",
                &AtomicBool::new(false),
                || {
                    polls.set(polls.get() + 1);
                    let poll = polls.get();
                    let open = (3..6).contains(&poll) || requests.get() > 1;
                    GameStatus {
                        client_open: open,
                        signed_in_user: (session || poll < 6).then(|| "selected".into()),
                        game_user: (requests.get() > 1).then(|| "selected".into()),
                        ..GameStatus::default()
                    }
                },
                || {
                    requests.set(requests.get() + 1);
                    Ok(Launch::Accepted)
                },
                || None,
                &mut |_| {},
                || {},
            );
            assert_eq!(result, expected);
            assert_eq!(requests.get(), launches);
            assert!(polls.get() < 15, "{} polls", polls.get());
        }
    }

    #[test]
    fn only_phases_that_can_be_abandoned_block_a_switch_from_the_bar() {
        for phase in ["ReadyCheck", "ChampSelect", "GameStart", "InProgress", "Reconnect"] {
            assert!(leads_to_match(Some((200, serde_json::json!(phase)))), "{phase}");
        }
        for phase in ["None", "Lobby", "Matchmaking", "EndOfGame"] {
            assert!(!leads_to_match(Some((200, serde_json::json!(phase)))), "{phase}");
        }
        assert!(!leads_to_match(None));
    }

    #[test]
    fn summoner_riot_id_joins_name_and_uppercased_tag() {
        use serde_json::json;

        // The client reports the tag lower-cased; Riot displays it upper-cased.
        assert_eq!(
            riot_id_from_summoner(&json!({"gameName": "YuukiYura", "tagLine": "tw2"})).as_deref(),
            Some("YuukiYura#TW2")
        );
        assert_eq!(
            riot_id_from_summoner(&json!({"gameName": " 你妹有妲己吧 ", "tagLine": " euw "}))
                .as_deref(),
            Some("你妹有妲己吧#EUW")
        );
    }

    #[test]
    fn summoner_without_a_name_yields_nothing() {
        use serde_json::json;

        // An account that has not chosen a Riot ID reports empty strings.
        for body in [
            json!({"gameName": "", "tagLine": ""}),
            json!({"gameName": "Name", "tagLine": ""}),
            json!({"gameName": "", "tagLine": "EUW"}),
            json!({"gameName": "   ", "tagLine": "EUW"}),
            json!({}),
        ] {
            assert_eq!(riot_id_from_summoner(&body), None, "{body}");
        }
    }

    #[test]
    fn ranked_stats_report_banked_days_only_for_tiers_that_decay() {
        use serde_json::json;

        let queue = |queue_type: &str, tier: &str, division: &str, lp: u64, days: i64| {
            json!({
                "queueType": queue_type, "tier": tier, "division": division, "leaguePoints": lp,
                "wins": 30, "losses": 20, "warnings": {"daysUntilDecay": days},
            })
        };
        let ranked = |body: serde_json::Value| match decay_from_ranked_stats(&body, 1_000) {
            Some(DecayReading::Ranked(decay)) => decay,
            other => panic!("{body}: {other:?}"),
        };
        let body = json!({"queues": [
            queue("RANKED_SOLO_5x5", "DIAMOND", "II", 57, 9),
            queue("RANKED_FLEX_SR", "MASTER", "NA", 120, 0),
            queue("RANKED_TFT", "CHALLENGER", "NA", 900, 3),
        ]});
        assert_eq!(
            ranked(body),
            // TFT games do not bank League days.
            RankedDecayReading {
                observation: DecayObservation { read_at: 1_000, seen_at: 1_000, games: Some(100) },
                solo: QueueDecay::Banked(9),
                flex: QueueDecay::Banked(0),
                flex_decay_limit: Some(10),
            }
        );

        // Riot reports a number for every queue; below Diamond it means nothing.
        let body = json!({"queues": [
            queue("RANKED_SOLO_5x5", "EMERALD", "I", 50, 28),
            queue("RANKED_FLEX_SR", "", "NA", 0, 0),
        ]});
        let decay = ranked(body);
        assert_eq!((decay.solo, decay.flex, decay.flex_decay_limit), (QueueDecay::NoDecay, QueueDecay::NoDecay, None));

        // A negative count does not decay, and tiers match in any case.
        let body = json!({"queues": [queue("RANKED_SOLO_5x5", "grandmaster", "NA", 300, -1)]});
        assert_eq!(ranked(body).solo, QueueDecay::NoDecay);
        let body = json!({"queues": [queue("RANKED_SOLO_5x5", "grandmaster", "NA", 300, 14)]});
        assert_eq!(ranked(body).solo, QueueDecay::Banked(14));
    }

    #[test]
    fn a_flex_rank_out_of_days_is_trusted_until_it_surely_leaves_diamond() {
        use serde_json::json;

        let limit = |tier: &str, division: &str, lp: u64| {
            days_until_below_diamond(&json!({"tier": tier, "division": division, "leaguePoints": lp}))
        };
        // 50 LP a day through Diamond: Diamond IV 0 LP leaves it the first day.
        assert_eq!(limit("DIAMOND", "IV", 0), Some(1));
        assert_eq!(limit("DIAMOND", "I", 99), Some(8));
        // 75 a day through apex LP first, then all of Diamond.
        assert_eq!(limit("MASTER", "NA", 0), Some(9));
        assert_eq!(limit("GRANDMASTER", "NA", 600), Some(17));
        assert_eq!(limit("EMERALD", "I", 50), None);
    }

    #[test]
    fn ranked_stats_from_a_live_client_count_the_one_ranked_queue() {
        use serde_json::json;

        // Shape a live League client returned (November 2026) for an account
        // ranked only in Solo/Duo. `displayDecayWarning` stays false with 3 days
        // left, so it cannot decide whether to show decay; unranked queues have
        // an empty tier and no warnings at all.
        let unranked = |queue_type: &str| json!({"queueType": queue_type, "tier": "", "division": "NA", "warnings": null});
        let body = json!({"queues": [
            {"queueType": "RANKED_SOLO_5x5", "tier": "MASTER", "division": "NA", "leaguePoints": 64,
             "wins": 112, "losses": 98, "warnings": {
                "daysUntilDecay": 3, "demotionWarning": 0, "displayDecayWarning": false,
                "timeUntilInactivityStatusChanges": -1,
            }},
            unranked("JADE_RANKED_SOLO_5x5"),
            unranked("RANKED_FLEX_SR"),
            unranked("RANKED_TFT"),
            unranked("RANKED_TFT_DOUBLE_UP"),
            unranked("RANKED_PREMADE_5x5"),
        ]});
        assert_eq!(
            decay_from_ranked_stats(&body, 7),
            Some(DecayReading::Ranked(RankedDecayReading {
                // An unranked Flex queue without a record does not hide the games played.
                observation: DecayObservation { read_at: 7, seen_at: 7, games: Some(210) },
                solo: QueueDecay::Banked(3),
                flex: QueueDecay::NoDecay,
                flex_decay_limit: None,
            }))
        );
    }

    #[test]
    fn a_diamond_flex_rank_without_a_count_does_not_hold_back_solo_duo() {
        use serde_json::json;

        // Shape a live League client returned (December 2026) for an account
        // that is Master in Solo/Duo and Diamond III in Flex: Riot sends no
        // warnings at all for the Flex rank. Treating that as "still loading"
        // discarded every reading, so the card kept counting down from an old
        // one while the client said 14 days.
        let body = json!({"queues": [
            {"queueType": "RANKED_SOLO_5x5", "tier": "MASTER", "division": "NA", "leaguePoints": 1121,
             "wins": 526, "losses": 477, "warnings": {
                "daysUntilDecay": 14, "demotionWarning": 0, "displayDecayWarning": false,
                "timeUntilInactivityStatusChanges": -1,
            }},
            {"queueType": "RANKED_FLEX_SR", "tier": "DIAMOND", "division": "III", "leaguePoints": 83,
             "wins": 101, "losses": 83, "warnings": null},
            {"queueType": "RANKED_PREMADE_5x5", "tier": "EMERALD", "division": "I", "leaguePoints": 0,
             "wins": 0, "losses": 1, "warnings": null},
        ]});
        assert_eq!(
            decay_from_ranked_stats(&body, 7),
            Some(DecayReading::Ranked(RankedDecayReading {
                observation: DecayObservation { read_at: 7, seen_at: 7, games: Some(1187) },
                solo: QueueDecay::Banked(14),
                flex: QueueDecay::Unavailable,
                flex_decay_limit: None,
            }))
        );
        // The same holds the other way round.
        let body = json!({"queues": [
            {"queueType": "RANKED_SOLO_5x5", "tier": "DIAMOND", "division": "I", "warnings": null},
            {"queueType": "RANKED_FLEX_SR", "tier": "DIAMOND", "division": "II", "leaguePoints": 40,
             "warnings": {"daysUntilDecay": 21}},
        ]});
        let Some(DecayReading::Ranked(decay)) = decay_from_ranked_stats(&body, 7) else { panic!("{body}") };
        assert_eq!((decay.solo, decay.flex), (QueueDecay::Unavailable, QueueDecay::Banked(21)));
    }

    #[test]
    fn ranked_stats_still_loading_are_not_read_as_no_decay() {
        use serde_json::json;

        for body in [json!({}), json!({"queues": []}), json!({"queues": null}), json!(null)] {
            assert_eq!(decay_from_ranked_stats(&body, 1_000), None, "{body}");
        }
        // A tier that decays without its count yet.
        let body = json!({"queues": [
            {"queueType": "RANKED_SOLO_5x5", "tier": "DIAMOND", "warnings": null},
            {"queueType": "RANKED_FLEX_SR", "tier": "DIAMOND"},
        ]});
        assert_eq!(decay_from_ranked_stats(&body, 1_000), None);
        // Queues listed before their tiers look like an unranked account, which
        // the watcher only believes once it lasts.
        let body = json!({"queues": [
            {"queueType": "RANKED_SOLO_5x5", "tier": "", "warnings": null},
            {"queueType": "RANKED_FLEX_SR", "tier": null},
        ]});
        assert_eq!(decay_from_ranked_stats(&body, 1_000), Some(DecayReading::NoTier));
    }

    #[test]
    fn lifecycle_never_treats_startup_errors_or_challenges_as_a_login_form() {
        use serde_json::json;

        for response in [
            None,
            Some((404, json!({}))),
            Some((503, json!({}))),
            Some((200, json!({}))),
        ] {
            assert_eq!(
                session_state(response),
                Session::Unknown(Reason::AuthUnavailable)
            );
        }
        for state in [
            "PendingInitialization",
            "RestoreAuthorization",
            "PendingClientConfigData",
            "FutureState",
        ] {
            assert_eq!(
                session_state(Some((200, json!({"loginState": state, "puuid": ""})))),
                Session::Unknown(Reason::AuthStarting)
            );
        }
        assert_eq!(
            session_state(Some((
                200,
                json!({
                    "loginState": "PendingAuthentication", "actionRequired": true
                })
            ))),
            Session::Unknown(Reason::AuthInteraction)
        );
        // An identity always prevents typing, even across a transitional response.
        assert_eq!(
            session_state(Some((
                200,
                json!({
                    "loginState": "PendingLoginStrategy", "puuid": "signed-in-player"
                })
            ))),
            Session::SignedIn
        );
    }

    #[test]
    fn only_a_finished_session_is_handed_to_the_game() {
        use serde_json::json;

        let signed_in = |state: &str, action: bool| {
            Some((
                200,
                json!({"loginState": state, "puuid": "player", "actionRequired": action}),
            ))
        };
        assert_eq!(
            product_context(signed_in("PendingProductContext", false)),
            Ok(())
        );
        // The identity appears during token exchange, before terms and flags.
        for state in [
            "LoginTokenExchange",
            "PendingEulaData",
            "PendingPersistentFlagsData",
            "FutureState",
        ] {
            assert_eq!(
                product_context(signed_in(state, false)),
                Err(Reason::SessionPending)
            );
        }
        for state in ["PendingEulaAcceptance", "PendingProductContext"] {
            assert_eq!(
                product_context(signed_in(state, true)),
                Err(Reason::SessionActionRequired)
            );
        }
        for response in [None, Some((503, json!({})))] {
            assert_eq!(product_context(response), Err(Reason::AuthUnavailable));
        }
        // The login form requires an action too, but nobody is signed in.
        assert_eq!(
            product_context(Some((
                200,
                json!({"loginState": "PendingLoginStrategy", "puuid": "", "actionRequired": true})
            ))),
            Err(Reason::SessionEnded)
        );
        // A transitional response that still carries the identity is not a sign-out.
        assert_eq!(
            product_context(signed_in("PendingLoginStrategy", false)),
            Err(Reason::SessionPending)
        );
    }

    #[test]
    fn a_session_waiting_for_the_player_shows_riot_once_before_the_launch() {
        let states = [
            Err(Reason::SessionPending),
            Err(Reason::SessionActionRequired),
            Err(Reason::SessionActionRequired),
            Err(Reason::SessionPending),
            Ok(()),
        ];
        let polls = Cell::new(0);
        let shown = Cell::new(0);
        let result = await_product_context_with(
            &AtomicBool::new(false),
            Duration::MAX,
            || {
                polls.set(polls.get() + 1);
                states[polls.get() - 1]
            },
            || {
                shown.set(shown.get() + 1);
                Ok(())
            },
            || {},
        );
        assert_eq!(result, Ok(()));
        assert_eq!(polls.get(), states.len());
        assert_eq!(shown.get(), 1);

        // The limit is time, however long each poll takes.
        let polls = Cell::new(0);
        let result = await_product_context_with(
            &AtomicBool::new(false),
            Duration::ZERO,
            || {
                polls.set(polls.get() + 1);
                Err(Reason::SessionPending)
            },
            || panic!("nothing needs the player"),
            || panic!("the time is up"),
        );
        assert_eq!(result, Err(LoginError::Timeout));
        assert_eq!(polls.get(), 1);

        // Signing out ends the wait at once instead of at the time limit.
        let states = [
            Err(Reason::SessionActionRequired),
            Err(Reason::SessionEnded),
        ];
        let polls = Cell::new(0);
        let result = await_product_context_with(
            &AtomicBool::new(false),
            Duration::MAX,
            || {
                polls.set(polls.get() + 1);
                states[polls.get() - 1]
            },
            || Ok(()),
            || {},
        );
        assert_eq!(result, Err(LoginError::SessionEnded));
        assert_eq!(polls.get(), states.len());

        let cancel = AtomicBool::new(false);
        let result = await_product_context_with(
            &cancel,
            Duration::MAX,
            || {
                cancel.store(true, Ordering::SeqCst);
                Err(Reason::SessionActionRequired)
            },
            || panic!("must not show Riot after cancellation"),
            || {},
        );
        assert_eq!(result, Err(LoginError::Cancelled));
    }

    #[test]
    fn cold_start_and_sign_out_use_the_lifecycle_without_waiting_for_rso_initialization() {
        use std::io::{BufRead, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let responses = [
            (
                r#"{"loginState":"RestoreAuthorization","puuid":""}"#,
                Session::Unknown(Reason::AuthStarting),
            ),
            (
                r#"{"loginState":"PendingLoginStrategy","puuid":""}"#,
                Session::SignedOut,
            ),
            (
                r#"{"loginState":"PendingProductContext","puuid":"player"}"#,
                Session::SignedIn,
            ),
            (
                r#"{"loginState":"PendingLoginStrategy","puuid":""}"#,
                Session::SignedOut,
            ),
        ];
        let mut exchanges: Vec<_> = responses
            .iter()
            .map(|(body, _)| ("GET /player-session-lifecycle/v1/session ", *body))
            .collect();
        exchanges.splice(
            3..3,
            [
                (
                    "GET /help ",
                    r#"{"functions":{"DeletePlayerSessionLifecycleV1Session":{}}}"#,
                ),
                ("DELETE /player-session-lifecycle/v1/session ", "{}"),
            ],
        );
        let server = thread::spawn(move || {
            for (request, body) in exchanges {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = std::io::BufReader::new(&mut stream);
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                // No legacy ready-state, authorization or RSO-session request:
                // those may remain uninitialized until the first manual login.
                assert!(line.starts_with(request));
                loop {
                    line.clear();
                    assert!(reader.read_line(&mut line).unwrap() > 0);
                    if line == "\r\n" {
                        break;
                    }
                }
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
        });
        let api = LocalApi {
            base: format!("http://{address}"),
            password: "test".into(),
            client: reqwest::blocking::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
        };
        for (index, (_, expected)) in responses.into_iter().enumerate() {
            if index == 3 {
                assert_eq!(api.sign_out(&AtomicBool::new(false)), Ok(()));
            }
            assert_eq!(api.session(), expected);
        }
        server.join().unwrap();
    }

    #[test]
    #[cfg(windows)]
    fn process_discovery_locates_the_executable_for_a_running_pid() {
        let processes = running_processes();
        let current = processes
            .iter()
            .find(|process| process.pid == std::process::id())
            .unwrap();
        let executable = std::env::current_exe().unwrap();
        assert_eq!(
            current.name,
            executable
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .to_ascii_lowercase()
        );
        assert_eq!(windows::process_path(current.pid), Some(executable));
    }

    #[test]
    #[cfg(windows)]
    fn process_arguments_are_read_as_windows_splits_them() {
        use std::ffi::OsString;
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};

        let own: Vec<OsString> = std::env::args_os().collect();
        assert_eq!(windows::process_args(std::process::id()), Some(own));
        // Deceive quotes only the value; `rem` keeps cmd waiting on stdin.
        let mut child = Command::new("cmd.exe")
            .raw_arg(r#"/d /k rem --client-config-url="http://127.0.0.1:5000""#)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000)
            .spawn()
            .unwrap();
        let args = windows::process_args(child.id());
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(
            args.unwrap()[1..],
            [
                "/d",
                "/k",
                "rem",
                "--client-config-url=http://127.0.0.1:5000"
            ]
            .map(OsString::from),
        );
    }

    #[test]
    #[cfg(windows)]
    fn only_a_refused_process_counts_as_out_of_reach() {
        assert!(!windows::terminate_denied(std::process::id()));
        // The protected System process refuses even administrators.
        assert!(windows::terminate_denied(4));
        // No process has this ID; one that exited is not refused either.
        assert!(!windows::terminate_denied(u32::MAX - 3));
    }

    #[test]
    fn only_current_league_suspensions_count_as_bans() {
        use serde_json::json;

        let restriction = |kind: &str, scope: &str, until: u64| {
            json!({
                "type": kind, "reason": "INAPPROPRIATE_TEXT", "scope": scope,
                "dat": {"expirationMillis": until, "gameData": {"productName": scope}}
            })
        };
        let info = |restrictions: Vec<serde_json::Value>| json!({"ban": {"restrictions": restrictions}});
        let now = 1_000;

        // Shape observed on a suspended account: chat limits sit beside the ban.
        let observed = info(vec![
            restriction("TEXT_CHAT_RESTRICTION", "lol", 9_000),
            restriction("REPUTATION_LIMIT", "lol", 0),
            restriction("TIME_BAN", "lol", 5_000),
            restriction("TEXT_CHAT_MUTED", "lol", 0),
        ]);
        assert_eq!(league_ban(&observed, now), Some(Ban { until: Some(5_000) }));

        assert_eq!(league_ban(&info(vec![]), now), None);
        assert_eq!(league_ban(&json!({}), now), None);
        assert_eq!(league_ban(&info(vec![restriction("TIME_BAN", "lol", 1_000)]), now), None);
        assert_eq!(league_ban(&info(vec![restriction("TIME_BAN", "valorant", 5_000)]), now), None);
        assert_eq!(
            league_ban(
                &info(vec![
                    restriction("TIME_BAN", "lol", 5_000),
                    restriction("TIME_BAN", "lol", 7_000),
                ]),
                now
            ),
            Some(Ban { until: Some(7_000) })
        );
        assert_eq!(
            league_ban(
                &info(vec![
                    restriction("PERMANENT_BAN", "lol", 0),
                    restriction("TIME_BAN", "lol", 7_000),
                ]),
                now
            ),
            Some(Ban { until: None })
        );
    }

    #[test]
    fn phone_verified_reads_only_boolean_claims() {
        use serde_json::json;

        assert_eq!(phone_verified(&json!({"phone_number_verified": true})), Some(true));
        assert_eq!(phone_verified(&json!({"phone_number_verified": false})), Some(false));
        assert_eq!(phone_verified(&json!({"phone_number_verified": "true"})), None);
        assert_eq!(phone_verified(&json!({"phone_number_verified": null})), None);
        assert_eq!(phone_verified(&json!({})), None);
    }

    #[test]
    fn a_lockfile_counts_only_while_a_riot_client_process_owns_it() {
        use std::path::Path;

        assert_eq!(lockfile_pid("Riot Client:4312:51234:secret:https"), Some(4312));
        assert_eq!(lockfile_pid("Riot Client:none:51234:secret:https"), None);
        assert_eq!(lockfile_pid(""), None);

        assert!(is_riot_client(Path::new("RiotClientServices.exe")));
        assert!(is_riot_client(Path::new("riot client.exe")));
        // Windows reused the ID for another program.
        assert!(!is_riot_client(Path::new("notepad.exe")));
        assert!(!is_riot_client(Path::new("LeagueClient.exe")));
    }

    #[test]
    fn account_flags_come_only_from_the_account_that_signed_in() {
        use serde_json::json;

        let info = |username: serde_json::Value| {
            json!({
                "username": username,
                "phone_number_verified": true,
                "ban": {"restrictions": [{"type": "PERMANENT_BAN", "scope": "lol"}]}
            })
        };
        let ban = Some(Ban { until: None });
        // Riot usernames are not case-sensitive.
        assert_eq!(
            sign_in_info(&info(json!("MainAcc")), "mainacc", 0),
            Ok(SignInInfo { ban, phone_verified: Some(true) })
        );
        // The session changed: neither flag belongs to the selected account.
        assert_eq!(
            sign_in_info(&info(json!("smurf")), "mainacc", 0),
            Err(LoginError::AccountMismatch)
        );
        for unnamed in [json!(null), json!("")] {
            assert_eq!(
                sign_in_info(&info(unnamed), "mainacc", 0),
                Ok(SignInInfo { ban, phone_verified: None })
            );
        }
    }

    #[test]
    fn the_riot_region_follows_the_accounts_league_platform() {
        use serde_json::json;

        let regions = json!({
            "EUNE": {"rso_platform_id": "EUN1"},
            "EUW": {"rso_platform_id": "EUW1"},
            "KR": {"rso_platform_id": "KR"},
            "NA": {"rso_platform_id": "NA1"},
        });
        let account = |platforms: &[&str]| {
            let entries: Vec<_> = platforms
                .iter()
                .map(|platform| json!({"cpid": platform, "pid": platform, "active": true}))
                .collect();
            json!({"lol": entries.first(), "lol_region": entries})
        };
        let switch = |platforms: &[&str], current: &str| {
            league_region(&account(platforms), &regions, current)
        };

        // Issue #33: an EUW account after an EUNE one.
        assert_eq!(switch(&["EUW1"], "EUNE").as_deref(), Some("EUW"));
        assert_eq!(switch(&["EUW1"], "EUW"), None);
        assert_eq!(switch(&["KR"], "EUW").as_deref(), Some("KR"));
        // A region the account also plays on stays selected.
        assert_eq!(switch(&["EUW1", "EUN1"], "EUNE"), None);
        assert_eq!(switch(&["EUW1", "EUN1"], "NA").as_deref(), Some("EUW"));
        // An unknown client region is replaced as well.
        assert_eq!(switch(&["NA1"], "XX").as_deref(), Some("NA"));
        let moved = json!({
            "lol": {"cpid": "EUW1", "pid": "EUN1", "active": true},
            "lol_region": [{"cpid": "EUN1", "active": false}, {"cpid": "EUW1", "active": true}],
        });
        assert_eq!(
            league_region(&moved, &regions, "EUNE").as_deref(),
            Some("EUW")
        );

        // Without a known League platform, the client is left alone.
        assert_eq!(league_region(&json!({}), &regions, "EUNE"), None);
        assert_eq!(switch(&["PBE1"], "EUNE"), None);
        assert_eq!(league_region(&account(&["EUW1"]), &json!({}), "EUNE"), None);
    }

    /// Answers each request with the next body and returns the bodies sent.
    fn serve_local_api(
        exchanges: Vec<(&'static str, String)>,
    ) -> (LocalApi, thread::JoinHandle<Vec<String>>) {
        serve_local_api_with(
            exchanges
                .into_iter()
                .map(|(request, body)| (request, 200, body))
                .collect(),
        )
    }

    /// Answers each request with the next status and body, and returns the
    /// bodies sent.
    fn serve_local_api_with(
        exchanges: Vec<(&'static str, u16, String)>,
    ) -> (LocalApi, thread::JoinHandle<Vec<String>>) {
        use std::io::{BufRead, Read, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let mut requests = Vec::new();
            for (request, status, body) in exchanges {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = std::io::BufReader::new(&mut stream);
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                assert!(line.starts_with(request), "{line}");
                let mut length = 0;
                loop {
                    let mut header = String::new();
                    assert!(reader.read_line(&mut header).unwrap() > 0);
                    if header == "\r\n" {
                        break;
                    }
                    if let Some((name, value)) = header.split_once(':') {
                        if name.eq_ignore_ascii_case("content-length") {
                            length = value.trim().parse().unwrap();
                        }
                    }
                }
                let mut sent = vec![0; length];
                reader.read_exact(&mut sent).unwrap();
                requests.push(String::from_utf8(sent).unwrap());
                write!(
                    stream,
                    "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            }
            requests
        });
        let api = LocalApi {
            base: format!("http://{address}"),
            password: "test".into(),
            client: reqwest::blocking::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
        };
        (api, server)
    }

    #[test]
    fn the_launch_waits_until_riot_reports_the_accounts_region() {
        use serde_json::json;

        let info = json!({
            "userInfo": json!({"lol": {"cpid": "EUW1", "active": true}}).to_string()
        })
        .to_string();
        let regions =
            json!({"EUNE": {"rso_platform_id": "EUN1"}, "EUW": {"rso_platform_id": "EUW1"}})
                .to_string();
        let locale = |region: &str| json!({"locale": "en_GB", "region": region}).to_string();
        let reads = |current: &str| {
            vec![
                ("GET /rso-auth/v1/authorization/userinfo ", info.clone()),
                ("GET /riotclient/region-locale ", locale(current)),
                (
                    "GET /data-store/v1/system-settings/region_data ",
                    regions.clone(),
                ),
            ]
        };

        let mut exchanges = reads("EUNE");
        exchanges.extend([
            ("PUT /riotclient/region-locale ", String::new()),
            ("GET /riotclient/region-locale ", locale("EUW")),
        ]);
        let (api, server) = serve_local_api(exchanges);
        let log = logging::capture(|| {
            assert_eq!(
                api.follow_league_region(Duration::MAX, &AtomicBool::new(false)),
                Ok(())
            );
        });
        let sent: serde_json::Value = serde_json::from_str(&server.join().unwrap()[3]).unwrap();
        assert_eq!(sent, json!({"region": "EUW", "locale": "en_GB"}));
        assert!(log.contains("INFO event=login_waiting reason=region_change"));

        // Already in the account's region: nothing is changed.
        let (api, server) = serve_local_api(reads("EUW"));
        assert_eq!(
            api.follow_league_region(Duration::MAX, &AtomicBool::new(false)),
            Ok(())
        );
        assert_eq!(server.join().unwrap().len(), 3);

        // A region that never applies stops the launch with its own error.
        let mut exchanges = reads("EUNE");
        exchanges.extend([
            ("PUT /riotclient/region-locale ", String::new()),
            ("GET /riotclient/region-locale ", locale("EUNE")),
        ]);
        let (api, server) = serve_local_api(exchanges);
        assert_eq!(
            api.follow_league_region(Duration::ZERO, &AtomicBool::new(false)),
            Err(LoginError::RegionFailed)
        );
        server.join().unwrap();
    }

    #[test]
    fn riot_identity_does_not_prove_the_open_games_identity() {
        let mut current = GameStatus {
            client_open: true,
            signed_in_user: Some("selected".into()),
            game_user: Some("previous".into()),
            ..GameStatus::default()
        };
        assert!(!current.signed_in_as("selected"));
        assert_eq!(
            launch_confirmed(&current, "selected"),
            Err(LoginError::AccountMismatch)
        );
        current.game_user = None;
        assert!(!current.signed_in_as("selected"));
        assert_eq!(launch_confirmed(&current, "selected"), Ok(false));
        current.game_user = Some("SELECTED".into());
        assert!(current.signed_in_as("selected"));
        assert_eq!(launch_confirmed(&current, "selected"), Ok(true));
        current.signed_in_user = None;
        assert_eq!(launch_confirmed(&current, "selected"), Ok(false));
        current.signed_in_user = Some("previous".into());
        assert_eq!(
            launch_confirmed(&current, "selected"),
            Err(LoginError::AccountMismatch)
        );
        current.client_open = false;
        current.in_game = true;
        current.signed_in_user = Some("selected".into());
        current.game_user = None;
        assert!(!current.signed_in_as("selected"));
    }

    #[test]
    fn launch_waits_for_the_game_account_and_stops_on_mismatch_or_cancellation() {
        for (game_user, expected) in [
            (Some("previous"), Err(LoginError::AccountMismatch)),
            (None, Err(LoginError::GameLaunchFailed)),
            (Some("selected"), Ok(())),
        ] {
            let cancel = AtomicBool::new(false);
            let polls = Cell::new(0);
            let requests = Cell::new(0);
            let result = launch_game_with(
                "selected",
                &cancel,
                || {
                    let poll = polls.get();
                    polls.set(poll + 1);
                    GameStatus {
                        client_open: poll > 0,
                        signed_in_user: Some("selected".into()),
                        game_user: if poll > 0 {
                            game_user.map(str::to_owned)
                        } else {
                            None
                        },
                        ..GameStatus::default()
                    }
                },
                || {
                    requests.set(requests.get() + 1);
                    Ok(Launch::Accepted)
                },
                || None,
                &mut |_| {},
                || {},
            );
            assert_eq!(result, expected);
            assert_eq!(requests.get(), 1);
            assert!(polls.get() > 1);
        }

        // An unanswered request is not a refusal; asking again is harmless
        // because Riot answers once the first launch has started the game.
        let polls = Cell::new(0);
        let requests = Cell::new(0);
        let log = logging::capture(|| {
            let result = launch_game_with(
                "selected",
                &AtomicBool::new(false),
                || {
                    polls.set(polls.get() + 1);
                    GameStatus {
                        client_open: polls.get() > 4,
                        signed_in_user: Some("selected".into()),
                        game_user: (polls.get() > 4).then(|| "selected".into()),
                        ..GameStatus::default()
                    }
                },
                || {
                    requests.set(requests.get() + 1);
                    Ok(if requests.get() == 1 {
                        Launch::Pending
                    } else {
                        Launch::Accepted
                    })
                },
                || None,
                &mut |_| {},
                || {},
            );
            assert_eq!(result, Ok(()));
        });
        assert_eq!(requests.get(), 2);
        assert!(log.contains("reason=launch_pending"));
        assert!(!log.contains("reason=launch_rejected"));

        let cancel = AtomicBool::new(false);
        let result = launch_game_with(
            "selected",
            &cancel,
            || {
                cancel.store(true, Ordering::SeqCst);
                GameStatus {
                    signed_in_user: Some("selected".into()),
                    ..GameStatus::default()
                }
            },
            || panic!("must not launch after cancellation"),
            || None,
            &mut |_| {},
            || {},
        );
        assert_eq!(result, Err(LoginError::Cancelled));

        let cancel = AtomicBool::new(false);
        let result = launch_game_with(
            "selected",
            &cancel,
            || GameStatus {
                client_open: true,
                signed_in_user: Some("selected".into()),
                game_user: Some("previous".into()),
                ..GameStatus::default()
            },
            || panic!("must not launch over another account"),
            || None,
            &mut |_| {},
            || {},
        );
        assert_eq!(result, Err(LoginError::AccountMismatch));
    }

    #[test]
    fn game_session_requires_successful_authentication_and_a_nonempty_username() {
        use std::io::{BufRead, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let responses = [
            (
                200,
                r#"{"state":"SUCCEEDED","username":"selected"}"#,
                Some("selected"),
            ),
            (
                200,
                r#"{"state":"IN_PROGRESS","username":"selected"}"#,
                None,
            ),
            (200, r#"{"state":"ERROR","username":"selected"}"#, None),
            (200, r#"{"state":"SUCCEEDED","username":""}"#, None),
            (200, r#"{"state":"SUCCEEDED"}"#, None),
            (503, r#"{"state":"SUCCEEDED","username":"selected"}"#, None),
        ];
        let server = thread::spawn(move || {
            for (status, body, _) in responses {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut reader = std::io::BufReader::new(&mut stream);
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                assert!(line.starts_with("GET /lol-login/v1/session "));
                loop {
                    line.clear();
                    assert!(reader.read_line(&mut line).unwrap() > 0);
                    if line == "\r\n" {
                        break;
                    }
                }
                write!(stream, "HTTP/1.1 {status} Response\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let api = LocalApi {
            base: format!("http://{address}"),
            password: "test".into(),
            client: reqwest::blocking::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
        };
        for (_, _, expected) in responses {
            assert_eq!(api.game_username().as_deref(), expected);
        }
        server.join().unwrap();
    }

    #[test]
    fn login_diagnostics_distinguish_failure_success_and_cancellation() {
        let log = logging::capture(|| {
            let mut diagnostics = LoginDiagnostics::default();
            for reason in [
                Reason::AuthUnavailable,
                Reason::AuthStarting,
                Reason::AuthInteraction,
                Reason::AuthIdentityPending,
                Reason::SessionPending,
                Reason::SessionActionRequired,
                Reason::LoginFormReady,
                Reason::GameIdentityPending,
                Reason::GameProcessPending,
                Reason::LaunchPending,
                Reason::LaunchRejected,
                Reason::RegionChange,
            ] {
                diagnostics.waiting(reason);
                diagnostics.waiting(reason);
            }
            LoginStep::SignIn.record();
            LoginStep::LaunchGame.record();
            LoginStep::Updating.record();
            record_login_result(&Err(LoginError::AccountMismatch));
            record_login_result(&Err(LoginError::GameLaunchFailed));
            record_login_result(&Err(LoginError::SignOutFailed));
            record_login_result(&Err(LoginError::SessionEnded));
            record_login_result(&Err(LoginError::RegionFailed));
            record_login_result(&Err(LoginError::RiotElevated));
            record_login_result(&Err(LoginError::RiotCloseFailed));
            record_login_result(&Err(LoginError::CloseFailed));
            record_login_result(&Err(LoginError::Cancelled));
            record_login_result(&Ok(LoginOutcome::AlreadySignedIn));
        });
        for entry in [
            "INFO event=login_waiting reason=auth_unavailable",
            "INFO event=login_waiting reason=auth_starting",
            "INFO event=login_waiting reason=auth_interaction",
            "INFO event=login_waiting reason=auth_identity_pending",
            "INFO event=login_waiting reason=session_pending",
            "INFO event=login_waiting reason=session_action_required",
            "INFO event=login_waiting reason=login_form_ready",
            "INFO event=login_waiting reason=game_identity_pending",
            "INFO event=login_waiting reason=game_process_pending",
            "INFO event=login_waiting reason=launch_pending",
            "INFO event=login_waiting reason=launch_rejected",
            "INFO event=login_waiting reason=region_change",
            "INFO event=login_progress reason=sign_in",
            "INFO event=login_progress reason=launch_game",
            "INFO event=login_progress reason=updating",
            "ERROR event=login_failed reason=account_mismatch",
            "ERROR event=login_failed reason=game_launch_failed",
            "ERROR event=login_failed reason=sign_out_failed",
            "ERROR event=login_failed reason=session_ended",
            "ERROR event=login_failed reason=region_failed",
            "ERROR event=login_failed reason=riot_elevated",
            "ERROR event=login_failed reason=riot_close_failed",
            "ERROR event=login_failed reason=close_failed",
            "INFO event=login_cancelled reason=cancelled",
            "INFO event=login_completed reason=already_signed_in",
        ] {
            assert_eq!(log.matches(entry).count(), 1, "{entry}");
        }
    }

    #[test]
    fn a_blocked_launch_is_not_a_failure_and_reports_the_patch() {
        let polls = Cell::new(0);
        let requests = Cell::new(0);
        let reported = RefCell::new(Vec::new());
        let result = launch_game_with(
            "selected",
            &AtomicBool::new(false),
            || {
                polls.set(polls.get() + 1);
                GameStatus {
                    client_open: polls.get() > 12,
                    signed_in_user: Some("selected".into()),
                    game_user: (polls.get() > 12).then(|| "selected".into()),
                    ..GameStatus::default()
                }
            },
            || {
                let count = requests.get() + 1;
                requests.set(count);
                // The first request starts the patch; Riot refuses to launch
                // until it has finished.
                Ok(if count < 4 {
                    Launch::Updating
                } else {
                    Launch::Accepted
                })
            },
            || {
                Some(UpdateSnapshot {
                    updating: polls.get() < 8,
                    needs_launch: false,
                    progress: UpdateProgress {
                        percent: Some(41.5),
                        remaining_ms: Some(90_000),
                    },
                    work: polls.get() as u64,
                })
            },
            &mut |update| reported.borrow_mut().push(update),
            || {},
        );

        assert_eq!(result, Ok(()));
        let reported = reported.into_inner();
        assert!(reported.contains(&Some(UpdateProgress {
            percent: Some(41.5),
            remaining_ms: Some(90_000),
        })));
        assert_eq!(reported.last(), Some(&None));
    }

    #[test]
    fn a_second_patch_after_a_pending_or_accepted_launch_keeps_reporting_progress() {
        for resumed in [Launch::Pending, Launch::Accepted] {
            let ticks = Cell::new(0u32);
            let reported = RefCell::new(Vec::new());
            let result = launch_game_with(
                "selected",
                &AtomicBool::new(false),
                || GameStatus {
                    client_open: ticks.get() > 80,
                    signed_in_user: Some("selected".into()),
                    game_user: (ticks.get() > 80).then(|| "selected".into()),
                    ..GameStatus::default()
                },
                || Ok(if ticks.get() == 0 { Launch::Updating } else { resumed }),
                || {
                    let tick = ticks.get();
                    (tick < 4 || (6..=80).contains(&tick)).then_some(UpdateSnapshot {
                        updating: true,
                        needs_launch: false,
                        progress: UpdateProgress {
                            percent: Some(if tick < 4 { 42.0 } else { 17.0 }),
                            remaining_ms: Some(90_000),
                        },
                        work: u64::from(tick),
                    })
                },
                &mut |update| reported.borrow_mut().push(update),
                || ticks.set(ticks.get() + 1),
            );
            assert!(
                reported.borrow().iter().flatten().any(|update| update.percent == Some(17.0)),
                "the second patch disappeared after {resumed:?}: {result:?}"
            );
            assert_eq!(result, Ok(()));
            assert_eq!(reported.borrow().last(), Some(&None));
        }
    }

    #[test]
    fn a_late_second_patch_leaves_a_full_window_for_the_game_to_start() {
        let ticks = Cell::new(0u32);
        let result = launch_game_with(
            "selected",
            &AtomicBool::new(false),
            || GameStatus {
                client_open: ticks.get() == 70,
                signed_in_user: Some("selected".into()),
                game_user: (ticks.get() == 70).then(|| "selected".into()),
                ..GameStatus::default()
            },
            || Ok(Launch::Accepted),
            || Some(UpdateSnapshot {
                updating: ticks.get() < 3 || (42..52).contains(&ticks.get()),
                needs_launch: false,
                progress: UpdateProgress { percent: Some(17.0), remaining_ms: None },
                work: u64::from(ticks.get()),
            }),
            &mut |_| {},
            || ticks.set(ticks.get() + 1),
        );
        assert_eq!(result, Ok(()), "a completed patch must leave time for game startup");
    }

    #[test]
    fn repair_and_out_of_date_transitions_keep_the_patch_visible() {
        use serde_json::json;

        let exchanges = (0..=78).map(|tick| {
            let state = match tick {
                0 => "NeedsRepair",
                1..=50 => "Repairing",
                51 => "OutOfDate",
                52..=75 => "Updating",
                _ => "UpToDate",
            };
            (
                "GET /patch-proxy/v2/patch-states/products/league_of_legends/patchlines/live ",
                json!({
                    "state": state,
                    "launchable": state == "UpToDate",
                    "progress": {"overallProgress": tick, "totalBytesDone": tick}
                }).to_string(),
            )
        }).collect();
        let (api, server) = serve_local_api(exchanges);
        let ticks = Cell::new(0u32);
        let reported = RefCell::new(Vec::new());
        let requested = RefCell::new(Vec::new());
        let result = launch_game_with(
            "selected",
            &AtomicBool::new(false),
            || GameStatus {
                client_open: ticks.get() == 78,
                signed_in_user: Some("selected".into()),
                game_user: (ticks.get() == 78).then(|| "selected".into()),
                ..GameStatus::default()
            },
            || {
                requested.borrow_mut().push(ticks.get());
                Ok(Launch::Accepted)
            },
            || api.update_progress(Game::League),
            &mut |update| reported.borrow_mut().push((ticks.get(), update)),
            || ticks.set(ticks.get() + 1),
        );
        assert_eq!(result, Ok(()), "repairing must not consume the launch timeout");
        server.join().unwrap();
        assert!(reported.borrow().iter().filter(|(tick, _)| *tick < 76).all(|(_, update)| update.is_some()));
        assert!(requested.borrow().contains(&0), "NeedsRepair must start a manual patch");
        assert!(requested.borrow().iter().all(|tick| *tick == 0 || *tick == 51 || *tick >= 76));
    }

    #[test]
    fn login_confirmation_rechecks_patching_even_after_the_game_process_appears() {
        let ticks = Cell::new(0u32);
        let reported = RefCell::new(Vec::new());
        let result = launch_game_with(
            "selected",
            &AtomicBool::new(false),
            || GameStatus {
                client_open: ticks.get() >= 6,
                signed_in_user: Some("selected".into()),
                game_user: (ticks.get() >= 6).then(|| "selected".into()),
                ..GameStatus::default()
            },
            || Ok(Launch::Accepted),
            || Some(UpdateSnapshot {
                updating: ticks.get() < 3 || (6..10).contains(&ticks.get()),
                needs_launch: false,
                progress: UpdateProgress {
                    percent: Some(if ticks.get() < 3 { 42.0 } else { 17.0 }),
                    remaining_ms: None,
                },
                work: u64::from(ticks.get()),
            }),
            &mut |update| reported.borrow_mut().push(update),
            || ticks.set(ticks.get() + 1),
        );
        assert!(reported.borrow().iter().flatten().any(|update| update.percent == Some(17.0)));
        assert_eq!(result, Ok(()));
        assert_eq!(ticks.get(), 10);
        assert_eq!(reported.borrow().last(), Some(&None));
    }

    #[test]
    fn a_confirmed_game_is_not_held_back_by_a_pending_next_patch() {
        // Riot reports OutOfDate/NeedsRepair for the *next* launch while the
        // confirmed game runs; that must not turn into a stalled-patch failure.
        let ticks = Cell::new(0u32);
        let result = launch_game_with(
            "selected",
            &AtomicBool::new(false),
            || GameStatus {
                client_open: ticks.get() >= 2,
                signed_in_user: Some("selected".into()),
                game_user: (ticks.get() >= 2).then(|| "selected".into()),
                ..GameStatus::default()
            },
            || Ok(Launch::Accepted),
            || {
                (ticks.get() >= 2).then_some(UpdateSnapshot {
                    updating: true,
                    needs_launch: true,
                    progress: UpdateProgress { percent: None, remaining_ms: None },
                    work: 0,
                })
            },
            &mut |_| {},
            || ticks.set(ticks.get() + 1),
        );
        assert_eq!(result, Ok(()));
        assert_eq!(ticks.get(), 2, "confirmed as soon as the game appeared");
    }

    #[test]
    fn percentage_progress_without_bytes_finishes_and_completed_samples_do_not_block_launch() {
        let ticks = Cell::new(0u32);
        let result = launch_game_with(
            "selected",
            &AtomicBool::new(false),
            || GameStatus {
                client_open: ticks.get() > 302,
                signed_in_user: Some("selected".into()),
                game_user: (ticks.get() > 302).then(|| "selected".into()),
                ..GameStatus::default()
            },
            || {
                assert!(ticks.get() >= 300, "do not restart the launch during patching");
                Ok(Launch::Accepted)
            },
            || Some(UpdateSnapshot {
                updating: ticks.get() < 300,
                needs_launch: false,
                progress: UpdateProgress {
                    percent: Some(if ticks.get() < 300 { ticks.get() as f32 / 4.0 } else { 100.0 }),
                    remaining_ms: None,
                },
                work: 0,
            }),
            &mut |_| {},
            || ticks.set(ticks.get() + 1),
        );
        assert_eq!(result, Ok(()));
    }

    #[test]
    fn an_unobservable_blocked_patch_reports_updating_and_has_a_hard_limit() {
        let ticks = Cell::new(0u32);
        let reported = RefCell::new(Vec::new());
        let result = launch_game_with(
            "selected",
            &AtomicBool::new(false),
            || GameStatus {
                signed_in_user: Some("selected".into()),
                ..GameStatus::default()
            },
            || Ok(Launch::Updating),
            || None,
            &mut |update| reported.borrow_mut().push(update),
            || ticks.set(ticks.get() + 1),
        );
        assert_eq!(result, Err(LoginError::GameLaunchFailed));
        // 424 with no observable patch makes no progress, so it ends at the
        // stall limit rather than spending the whole 30-minute patch budget.
        assert_eq!(ticks.get(), UPDATE_STALL_TICKS - 1);
        assert_eq!(reported.borrow().first(), Some(&Some(UpdateProgress {
            percent: None,
            remaining_ms: None,
        })));
        assert_eq!(reported.borrow().last(), Some(&None));
    }

    #[test]
    fn patch_wait_still_checks_cancellation_and_account_changes() {
        for cancelled in [false, true] {
            let cancel = AtomicBool::new(false);
            let ticks = Cell::new(0u32);
            let result = launch_game_with(
                "selected",
                &cancel,
                || GameStatus {
                    signed_in_user: Some(if ticks.get() == 0 { "selected" } else { "previous" }.into()),
                    ..GameStatus::default()
                },
                || panic!("an active patch must not be relaunched"),
                || Some(UpdateSnapshot {
                    updating: true,
                    needs_launch: false,
                    progress: UpdateProgress { percent: Some(12.0), remaining_ms: None },
                    work: u64::from(ticks.get()),
                }),
                &mut |_| {},
                || {
                    ticks.set(ticks.get() + 1);
                    cancel.store(cancelled, Ordering::SeqCst);
                },
            );
            assert_eq!(result, Err(if cancelled { LoginError::Cancelled } else { LoginError::AccountMismatch }));
        }
    }

    #[test]
    fn a_stalled_update_ends_the_login_without_spending_launch_attempts() {
        let ticks = Cell::new(0u32);
        let result = launch_game_with(
            "selected",
            &AtomicBool::new(false),
            || GameStatus {
                signed_in_user: Some("selected".into()),
                ..GameStatus::default()
            },
            || Ok(Launch::Updating),
            || {
                ticks.set(ticks.get() + 1);
                Some(UpdateSnapshot {
                    updating: true,
                    needs_launch: false,
                    progress: UpdateProgress {
                        percent: Some(12.0),
                        remaining_ms: None,
                    },
                    work: 7,
                })
            },
            &mut |_| {},
            || {},
        );

        assert_eq!(result, Err(LoginError::GameLaunchFailed));
        assert!(ticks.get() > UPDATE_STALL_TICKS);
        assert!(ticks.get() <= UPDATE_STALL_TICKS + 2);
    }

    #[test]
    fn update_progress_reads_the_percentage_and_time_left() {
        use serde_json::json;

        let body = json!({
            "launchable": false,
            "progress": {
                "overallProgress": 42.34,
                "totalTimeRemainingMs": 90_500,
                "totalBytesDone": 100,
                "totalBytesWritten": 200,
                "totalBytesDownloaded": 50
            },
            "state": "Updating"
        })
        .to_string();
        let (api, server) = serve_local_api(vec![(
            "GET /patch-proxy/v2/patch-states/products/league_of_legends/patchlines/live ",
            body,
        )]);

        assert_eq!(
            api.update_progress(Game::League),
            Some(UpdateSnapshot {
                updating: true,
                needs_launch: false,
                progress: UpdateProgress {
                    percent: Some(42.3),
                    remaining_ms: Some(90_000),
                },
                work: 350,
            })
        );
        server.join().unwrap();
    }

    #[test]
    fn a_launch_blocked_by_an_update_is_not_a_failure() {
        let (api, server) = serve_local_api_with(vec![(
            "POST /product-launcher/v1/products/league_of_legends/patchlines/live ",
            424,
            r#"{"httpStatus":424,"message":"product not up to date"}"#.to_string(),
        )]);

        assert_eq!(api.launch(Game::League), Launch::Updating);
        server.join().unwrap();
    }

    #[test]
    fn cancellation_during_endpoint_discovery_prevents_sign_out() {
        use std::io::{BufRead, Write};
        use std::sync::Arc;

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let server_cancel = Arc::clone(&cancel);
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = std::io::BufReader::new(&mut stream);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert!(line.starts_with("GET /help "));
            loop {
                line.clear();
                assert!(reader.read_line(&mut line).unwrap() > 0);
                if line == "\r\n" {
                    break;
                }
            }
            server_cancel.store(true, Ordering::SeqCst);
            let body = r#"{"functions":{"DeletePlayerSessionLifecycleV1Session":{}}}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        });
        let api = LocalApi {
            base: format!("http://{address}"),
            password: "test".into(),
            client: reqwest::blocking::Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap(),
        };
        assert_eq!(api.sign_out(&cancel), Err(LoginError::Cancelled));
        server.join().unwrap();
    }

    #[test]
    fn cancelled_close_does_not_touch_processes() {
        let cancel = AtomicBool::new(true);
        let result = close_league_with(
            &cancel,
            |_| panic!("cancelled close must not send process requests"),
            || panic!("cancelled close must not query processes"),
            || panic!("cancelled close must not wait"),
        );
        assert_eq!(result, Err(LoginError::Cancelled));
    }

    #[test]
    fn cancellation_before_escalation_prevents_forced_termination() {
        let cancel = AtomicBool::new(false);
        let checks = Cell::new(0);
        let mut requests = Vec::new();
        let result = close_league_with(
            &cancel,
            |force| requests.push(force),
            || {
                checks.set(checks.get() + 1);
                if checks.get() == 11 {
                    cancel.store(true, Ordering::SeqCst);
                }
                false
            },
            || {},
        );
        assert_eq!(result, Err(LoginError::Cancelled));
        assert_eq!(requests, vec![false]);
    }

    #[test]
    fn uncancelled_close_can_escalate_and_confirm_exit() {
        let cancel = AtomicBool::new(false);
        let forced = Cell::new(false);
        let mut requests = Vec::new();
        let result = close_league_with(
            &cancel,
            |force| {
                requests.push(force);
                forced.set(force);
            },
            || forced.get(),
            || {},
        );
        assert_eq!(result, Ok(()));
        assert_eq!(requests, vec![false, true]);
    }
}
