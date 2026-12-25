//! Shared state, persisted settings, rank refreshes and the auto-refresh
//! scheduler.

use crate::client_plugin::{ClientPlugin, Installed};
use crate::companion::Companion;
use crate::login_control::LoginControl;
use crate::scale::{MAX_UI_SCALE, MIN_UI_SCALE};
use crate::updater::Updater;
use crate::views::{account_view, fail, fail_with, AppError, Key};
use leagueaccounts::logging::{self, Event, Reason};
use leagueaccounts::models::{Account, RankInfo};
use leagueaccounts::rank_fetcher::RefreshMode;
use leagueaccounts::utils::sort_accounts;
use leagueaccounts::AccountManager;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

pub const MIN_INTERVAL_MINUTES: u32 = 5;
pub const MAX_INTERVAL_MINUTES: u32 = 24 * 60;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub auto_refresh: bool,
    pub interval_minutes: u32,
    pub start_minimized: bool,
    /// "riot": open the Riot Client and sign in there; "previous": Alt+Tab
    /// to the previously focused window and type (the original behavior).
    pub login_method: LoginMethod,
    /// Launch the game for the current mode after signing in.
    pub launch_game: bool,
    /// Hide the main window in the notification area after a login.
    pub hide_after_login: bool,
    /// Offer the other accounts in the League client's "Quit?" dialog.
    pub switch_on_quit: bool,
    /// The plugin that puts that offer inside the client, once installed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_plugin: Option<Installed>,
    /// Its offer was declined, so it is not made again.
    pub client_button_declined: bool,
    /// Check for new releases at launch and every few hours, and offer them;
    /// when off, GitHub is contacted only from Settings › Check now. Settings
    /// from before automatic updates stored this as "check for updates".
    #[serde(alias = "checkUpdates")]
    pub auto_update: bool,
    /// Interface size in percent, from Settings › Interface size.
    pub ui_scale: u32,
    /// Interface language code, and the record that the choice was made.
    /// Empty means "never chosen", which is what the welcome dialog keys off.
    /// It lives here as well as in the webview's storage because that storage
    /// is a cache: a rebuilt WebView2 profile loses it and the dialog would
    /// reappear on a launch that is not the first.
    #[serde(default)]
    pub ui_language: String,
    /// A release whose executable reported an older version than the release.
    /// It is never installed automatically, so it cannot update in a loop.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mislabeled_release: Option<String>,
    /// Unix ms of the last completed full refresh (manual or automatic).
    pub last_full_refresh: u64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LoginMethod {
    #[default]
    Riot,
    Previous,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            auto_refresh: true,
            interval_minutes: 30,
            start_minimized: false,
            login_method: LoginMethod::Riot,
            launch_game: true,
            hide_after_login: true,
            switch_on_quit: true,
            client_plugin: None,
            client_button_declined: false,
            auto_update: true,
            ui_scale: 100,
            ui_language: String::new(),
            mislabeled_release: None,
            last_full_refresh: 0,
        }
    }
}

impl Settings {
    pub fn load(path: Option<&PathBuf>) -> Self {
        let mut settings: Settings = path
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|json| serde_json::from_str(&json).ok())
            .unwrap_or_default();
        settings.interval_minutes = settings
            .interval_minutes
            .clamp(MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES);
        settings.ui_scale = settings.ui_scale.clamp(MIN_UI_SCALE, MAX_UI_SCALE);
        settings
    }

    pub fn save(&self, path: Option<&PathBuf>) -> std::io::Result<()> {
        let result = (|| {
            let path = path.ok_or_else(|| std::io::Error::new(
                std::io::ErrorKind::NotFound, "settings location is unavailable",
            ))?;
            let parent = path.parent().ok_or_else(|| std::io::Error::other("settings need a parent directory"))?;
            std::fs::create_dir_all(parent)?;
            let mut file = tempfile::NamedTempFile::new_in(parent)?;
            serde_json::to_writer_pretty(&mut file, self).map_err(std::io::Error::other)?;
            file.flush()?;
            file.as_file().sync_all()?;
            file.persist(path).map_err(|error| error.error)?;
            Ok(())
        })();
        if let Err(error) = &result {
            logging::record(Event::SettingsSaveFailed, Reason::from_error(error));
        }
        result
    }

    fn next_refresh_at(&self) -> Option<u64> {
        self.auto_refresh
            .then(|| self.last_full_refresh + u64::from(self.interval_minutes) * 60_000)
    }
}

pub struct Shared {
    pub manager: Mutex<AccountManager>,
    pub settings: Mutex<Settings>,
    pub settings_path: Option<PathBuf>,
    pub clipboard_generation: AtomicU64,
    pub login: Arc<LoginControl>,
    pub updater: Updater,
    pub companion: Companion,
    pub client_plugin: ClientPlugin,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or_default()
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Schedule {
    enabled: bool,
    interval_minutes: u32,
    next_at: Option<u64>,
    last_at: Option<u64>,
    running: bool,
}

pub fn schedule(shared: &Shared) -> Schedule {
    let settings = shared.settings.lock().map(|s| s.clone()).unwrap_or_default();
    let running = shared.login.refresh_running();
    Schedule {
        enabled: settings.auto_refresh,
        interval_minutes: settings.interval_minutes,
        next_at: settings.next_refresh_at(),
        last_at: (settings.last_full_refresh > 0).then_some(settings.last_full_refresh),
        running,
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum RefreshKind {
    /// Full refresh requested from the UI.
    Manual,
    /// Explicit user request; still respects provider cooldowns.
    Force,
    /// Full refresh started by the scheduler.
    Auto,
    /// A few accounts after adding or renaming them.
    Partial,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RefreshStarted {
    total: usize,
    auto: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RefreshDone {
    error: Option<AppError>,
    exclusive: bool,
    auto: bool,
}

/// Fetch ranks on background workers and stream each result to the UI.
/// Full refreshes are exclusive; partial ones may run alongside.
/// Returns false when shutdown or another full refresh prevents admission.
pub fn start_refresh(app: AppHandle, shared: Arc<Shared>, accounts: Vec<Account>, kind: RefreshKind) -> bool {
    if accounts.is_empty() {
        return true;
    }
    let exclusive = kind != RefreshKind::Partial;
    let Some(guard) = shared.login.try_start_refresh(exclusive) else { return false };
    let jobs = match shared.manager.lock() {
        Ok(mut manager) => {
            let provider = Arc::clone(&manager.rank_fetcher);
            let jobs = accounts.into_iter().filter_map(|account| {
                manager.begin_rank_refresh(&account.key())
            }).collect::<Vec<_>>();
            (provider, jobs)
        }
        Err(_) => return false,
    };
    let (provider, accounts) = jobs;
    if exclusive {
        // Admission and exit share one lock; errors below drop the guard.
        let _ = app.emit(
            "refresh-started",
            RefreshStarted {
                total: accounts.len(),
                auto: kind == RefreshKind::Auto,
            },
        );
    }
    logging::record(
        if kind == RefreshKind::Auto {
            Event::AutoRefreshStarted
        } else {
            Event::RankRefreshStarted
        },
        Reason::None,
    );
    let keys: Vec<Key> = accounts.iter().map(|job| Key::from(&job.account)).collect();
    let _ = app.emit("rank-pending", &keys);

    thread::spawn(move || {
        let guard = guard;
        let queue = Arc::new(Mutex::new(VecDeque::from(accounts)));
        let workers: Vec<_> = (0..4)
            .map(|_| {
                let queue = Arc::clone(&queue);
                let provider = Arc::clone(&provider);
                let shared = Arc::clone(&shared);
                let app = app.clone();
                thread::spawn(move || loop {
                    if shared.login.is_exiting() { break; }
                    let job = queue.lock().ok().and_then(|mut queue| queue.pop_front());
                    let Some(job) = job else { break };
                    let info = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        provider.fetch_rank_with_mode(&job.account, match kind {
                            RefreshKind::Auto => RefreshMode::Auto,
                            RefreshKind::Force => RefreshMode::Force,
                            _ => RefreshMode::Manual,
                        })
                    }))
                    .unwrap_or_else(|_| {
                        logging::record(Event::RankWorkerPanicked, Reason::None);
                        RankInfo::error()
                    });
                    let key = job.account.key();
                    let Ok(mut manager) = shared.manager.lock() else { break };
                    if !manager.apply_rank_info(&job, &info) {
                        continue;
                    }
                    if let Some(updated) = manager.account(&key) {
                        let _ = app.emit("rank-update", account_view(updated));
                    }
                })
            })
            .collect();
        for worker in workers {
            let _ = worker.join();
        }
        // A shutdown leaves accounts unfetched, or fetched without renewal:
        // not a completed full refresh, so the next launch still owes one.
        let complete = !shared.login.is_exiting()
            && queue.lock().map(|queue| queue.is_empty()).unwrap_or(false);

        let mut error = match shared.manager.lock() {
            Ok(mut manager) => {
                sort_accounts(&mut manager.accounts);
                manager
                    .save_accounts()
                    .err()
                    .map(|error| fail_with("save_failed", error))
            }
            Err(_) => Some(fail("storage_locked")),
        };
        if error.is_none() && complete {
            logging::record(Event::RankRefreshCompleted, Reason::None);
        }
        if exclusive && complete {
            if let Ok(mut settings) = shared.settings.lock() {
                let mut candidate = settings.clone();
                candidate.last_full_refresh = now_ms();
                match candidate.save(shared.settings_path.as_ref()) {
                    Ok(()) => *settings = candidate,
                    Err(failure) if error.is_none() => error = Some(fail_with("save_failed", failure)),
                    Err(_) => {},
                }
            }
        }
        drop(guard);
        let _ = app.emit(
            "refresh-done",
            RefreshDone {
                error,
                exclusive,
                auto: kind == RefreshKind::Auto,
            },
        );
        if exclusive {
            let _ = app.emit("schedule", schedule(&shared));
        }
    });
    true
}

/// Start the background loop that triggers a full refresh whenever the
/// configured interval has elapsed since the last one.
pub fn spawn_scheduler(app: AppHandle, shared: Arc<Shared>) {
    thread::spawn(move || {
        // Give the window a moment to load before the first network burst.
        thread::sleep(Duration::from_secs(8));
        loop {
            let due = shared
                .settings
                .lock()
                .ok()
                .and_then(|settings| settings.next_refresh_at())
                .is_some_and(|next| now_ms() >= next);
            if due {
                let accounts = shared
                    .manager
                    .lock()
                    .map(|manager| manager.accounts.clone())
                    .unwrap_or_default();
                if !accounts.is_empty() {
                    start_refresh(app.clone(), Arc::clone(&shared), accounts, RefreshKind::Auto);
                }
            }
            thread::sleep(Duration::from_secs(15));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn automatic_updates_default_on_and_keep_an_earlier_opt_out() {
        let parse = |json: &str| serde_json::from_str::<Settings>(json).unwrap().auto_update;
        assert!(parse("{}"));
        assert!(!parse(r#"{"checkUpdates":false}"#));
        assert!(!parse(r#"{"autoUpdate":false}"#));
        let saved = serde_json::to_string(&Settings::default()).unwrap();
        assert!(saved.contains(r#""autoUpdate":true"#) && !saved.contains("checkUpdates"));
        assert!(!saved.contains("mislabeledRelease"));
        let skipped: Settings = serde_json::from_str(r#"{"mislabeledRelease":"3.1.0"}"#).unwrap();
        assert_eq!(skipped.mislabeled_release.as_deref(), Some("3.1.0"));
    }

    #[test]
    fn interface_size_defaults_to_100_percent_and_stays_in_range() {
        let path = std::env::temp_dir().join(format!("leagueaccounts-settings-{}.json", std::process::id()));
        for (json, expected) in [
            ("{}", 100),
            (r#"{"uiScale":125}"#, 125),
            (r#"{"uiScale":1000}"#, MAX_UI_SCALE),
            (r#"{"uiScale":0}"#, MIN_UI_SCALE),
        ] {
            std::fs::write(&path, json).unwrap();
            assert_eq!(Settings::load(Some(&path)).ui_scale, expected, "{json}");
        }
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn settings_commit_replaces_existing_file_and_preserves_it_on_failure() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("settings.json");
        let first = Settings { interval_minutes: 15, ..Settings::default() };
        first.save(Some(&path)).unwrap();
        let next = Settings { interval_minutes: 45, ..first.clone() };
        next.save(Some(&path)).unwrap();
        assert_eq!(Settings::load(Some(&path)).interval_minutes, 45);
        let bytes = std::fs::read(&path).unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let _locked = std::fs::OpenOptions::new().read(true).share_mode(1).open(&path).unwrap();
            assert!(first.save(Some(&path)).is_err());
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
        }
        assert!(next.save(None).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }
}
