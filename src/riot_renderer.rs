//! Own the entire Riot login attempt, including startup and renderer cleanup.
#[path = "riot_process.rs"]
mod owned_process;

use super::{
    check_cancelled, running_processes, windows, LocalApi, LoginError, LoginStep, Process, Session,
};
use crate::logging::{self, Event, Reason};
use owned_process::OwnedProcess;
use serde_json::{json, Value};
use std::ffi::OsString;
use std::io;
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::AtomicBool;
use std::thread;
use std::time::{Duration, Instant};
use tungstenite::{Message, WebSocket};

fn command(path: &Path) -> Command {
    let mut command = Command::new(path);
    command
        .env_remove("ELECTRON_RUN_AS_NODE")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    command
}

fn path_arg(name: &str, path: &Path) -> OsString {
    let mut arg = OsString::from(name);
    arg.push(path);
    arg
}

/// Only the elevation category of a failed start is kept, never its text.
fn launch_error(error: &io::Error, fallback: LoginError) -> LoginError {
    const ERROR_ELEVATION_REQUIRED: i32 = 740;
    if error.raw_os_error() == Some(ERROR_ELEVATION_REQUIRED) {
        LoginError::RiotElevated
    } else {
        fallback
    }
}

/// Spawn a long-lived Riot process detached from any kill-on-close parent Job
/// Object (such as a dev runner or launcher) so terminating LeagueAccounts
/// never kills Riot Client or an active League/TFT session. Falls back to the
/// normal spawn if the parent job forbids breakaway (`ERROR_ACCESS_DENIED`).
fn spawn_detached(path: &Path, args: &[OsString]) -> io::Result<std::process::Child> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
        let mut breakaway = command(path);
        breakaway
            .args(args)
            .creation_flags(CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB);
        match breakaway.spawn() {
            Ok(child) => return Ok(child),
            Err(err) if err.kind() == io::ErrorKind::PermissionDenied => {}
            Err(err) => return Err(err),
        }
    }
    command(path).args(args).spawn()
}

fn start_service(path: &Path, headless: bool, kept: &[OsString]) -> Result<(), LoginError> {
    let mut args = Vec::with_capacity(kept.len() + usize::from(headless));
    if headless {
        args.push(OsString::from("--headless"));
    }
    args.extend(kept.iter().cloned());
    spawn_detached(path, &args)
        .map(|_| ())
        .map_err(|error| launch_error(&error, LoginError::LaunchFailed))
}

fn wait(cancel: &AtomicBool, duration: Duration) -> Result<(), LoginError> {
    let start = Instant::now();
    while start.elapsed() < duration {
        check_cancelled(cancel)?;
        thread::sleep(Duration::from_millis(50));
    }
    check_cancelled(cancel)
}

fn belongs_to_installation(path: &Path, root: &Path) -> bool {
    // Riot's install metadata uses '/', while Windows process paths use '\\'.
    // Compare path components so either separator works and sibling folders
    // cannot match merely because their names share a prefix.
    let path = PathBuf::from(path.as_os_str().to_ascii_lowercase());
    let root = PathBuf::from(root.as_os_str().to_ascii_lowercase());
    path.starts_with(root)
}

/// How long a client tree may take to exit after `taskkill /F /T`.
/// Riot's crash handler and renderer children can take a few seconds each.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(30);
/// Kill sweeps before giving up; covers the service re-launching its UI once.
const MAX_SWEEPS: u32 = 4;

/// Client processes of this installation that are still alive.
///
/// A process that is exiting has no queryable path for a moment, so a missing
/// path is treated as "already gone" and simply skipped. Failing there turned
/// every kill into a hard error: the process is in the task list, but
/// `OpenProcess` can no longer open it.
fn client_processes(root: &Path) -> Result<Vec<Process>, LoginError> {
    let mut processes = Vec::new();
    for process in running_processes().into_iter().filter(|p| {
        matches!(
            p.name.as_str(),
            "riotclientservices.exe" | "riot client.exe"
        )
    }) {
        let Some(path) = windows::process_path(process.pid) else {
            if running_processes().iter().any(|p| p.pid == process.pid) {
                return Err(LoginError::RiotCloseFailed);
            }
            continue;
        };
        if belongs_to_installation(&path, root) {
            processes.push(process);
        }
    }
    Ok(processes)
}

/// Whether a restarted client needs `arg` to work as it did. Chat proxies
/// such as Deceive start the client with their own configuration server;
/// restarting without it would show the player online.
fn kept_arg(arg: &OsString) -> bool {
    arg.to_str().is_some_and(|arg| arg.starts_with("--client-config-url="))
}

/// The running service's arguments that a restart must keep.
fn service_args(path: &Path) -> Result<Vec<OsString>, LoginError> {
    let root = path.parent().ok_or(LoginError::ClientMissing)?;
    let mut kept = Vec::new();
    for process in client_processes(root)?
        .iter()
        .filter(|p| p.name == "riotclientservices.exe")
    {
        let Some(args) = windows::process_args(process.pid) else {
            if running_processes().iter().any(|p| p.pid == process.pid) {
                return Err(LoginError::RiotCloseFailed);
            }
            continue;
        };
        for arg in args.into_iter().skip(1).filter(kept_arg) {
            if !kept.contains(&arg) {
                kept.push(arg);
            }
        }
    }
    Ok(kept)
}

/// End every client process of this installation.
///
/// `taskkill /F /PID` ends only the named process: Riot's UX spawns renderer,
/// GPU, utility and crash-handler children, and `RiotClientServices` restarts
/// its UI. The children keep the tree alive, so `/T` is required to take the
/// whole installation down.
fn stop_client(path: &Path, cancel: &AtomicBool) -> Result<(), LoginError> {
    let root = path.parent().ok_or(LoginError::ClientMissing)?;
    stop_client_with(
        cancel,
        CLOSE_TIMEOUT,
        || client_processes(root),
        |processes| {
            // Exact processes under this Riot installation only; never game
            // processes. One call keeps the restart quick: Deceive exits when
            // no Riot Client replaces its own within 3 seconds.
            let mut taskkill = command(Path::new("taskkill.exe"));
            taskkill.args(["/F", "/T"]);
            for process in processes {
                taskkill.args(["/PID", &process.pid.to_string()]);
            }
            let _ = taskkill.status();
        },
        || {
            let _ = wait(cancel, Duration::from_millis(200));
        },
    )
}

/// Sweep the client tree until it is gone. A survivor after the first sweep is
/// killed again, because Riot's service owns the UI and can restart it.
fn stop_client_with(
    cancel: &AtomicBool,
    timeout: Duration,
    mut remaining: impl FnMut() -> Result<Vec<Process>, LoginError>,
    mut kill: impl FnMut(&[Process]),
    mut wait: impl FnMut(),
) -> Result<(), LoginError> {
    check_cancelled(cancel)?;
    let start = Instant::now();
    let mut sweeps = 0;
    loop {
        let processes = remaining()?;
        if processes.is_empty() {
            return Ok(());
        }
        // Bounded: a tree that refuses to die is reported, not hammered.
        if sweeps >= MAX_SWEEPS || start.elapsed() > timeout {
            return Err(LoginError::RiotCloseFailed);
        }
        sweeps += 1;
        kill(&processes);
        wait();
        check_cancelled(cancel)?;
    }
}

pub(super) fn debugger_url(value: &str, port: u16) -> bool {
    port != 0
        && reqwest::Url::parse(value).is_ok_and(|url| {
            url.scheme() == "ws"
                && url.host_str() == Some("127.0.0.1")
                && url.port() == Some(port)
                && url.username().is_empty()
                && url.password().is_none()
                && url.path().starts_with("/devtools/page/")
                && url.query().is_none()
                && url.fragment().is_none()
        })
}

struct Cdp {
    socket: WebSocket<TcpStream>,
    sequence: u64,
}

impl Cdp {
    fn connect(url: &str, port: u16) -> Result<Self, LoginError> {
        if !debugger_url(url, port) {
            return Err(LoginError::RendererFailed);
        }
        let stream =
            TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_secs(2))
                .map_err(|_| LoginError::RendererFailed)?;
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .map_err(|_| LoginError::RendererFailed)?;
        stream
            .set_write_timeout(Some(Duration::from_secs(2)))
            .map_err(|_| LoginError::RendererFailed)?;
        let (socket, _) =
            tungstenite::client(url, stream).map_err(|_| LoginError::RendererFailed)?;
        socket
            .get_ref()
            .set_read_timeout(Some(Duration::from_millis(200)))
            .map_err(|_| LoginError::RendererFailed)?;
        Ok(Self {
            socket,
            sequence: 0,
        })
    }

    fn eval(&mut self, expression: &str, cancel: &AtomicBool) -> Result<Value, LoginError> {
        check_cancelled(cancel)?;
        self.sequence += 1;
        // Expressions may contain credentials. Neither requests nor errors are logged.
        self.socket
            .send(Message::Text(
                json!({"id": self.sequence, "method":"Runtime.evaluate",
            "params":{"expression":expression,"returnByValue":true,"awaitPromise":true}})
                .to_string()
                .into(),
            ))
            .map_err(|_| LoginError::RendererFailed)?;
        let start = Instant::now();
        loop {
            check_cancelled(cancel)?;
            if start.elapsed() > Duration::from_secs(15) {
                return Err(LoginError::RendererFailed);
            }
            match self.socket.read() {
                Ok(Message::Text(text)) => {
                    let response: Value =
                        serde_json::from_str(&text).map_err(|_| LoginError::RendererFailed)?;
                    if response["id"].as_u64() != Some(self.sequence) {
                        continue;
                    }
                    if response.get("error").is_some()
                        || response["result"].get("exceptionDetails").is_some()
                    {
                        return Err(LoginError::RendererFailed);
                    }
                    return Ok(response["result"]["result"]["value"].clone());
                }
                Ok(Message::Close(_)) => return Err(LoginError::RendererFailed),
                Ok(_) => {}
                Err(tungstenite::Error::Io(error))
                    if matches!(
                        error.kind(),
                        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
                    ) => {}
                Err(_) => return Err(LoginError::RendererFailed),
            }
        }
    }
}

pub(super) struct Renderer {
    service: PathBuf,
    child: Option<OwnedProcess>,
    cdp: Option<Cdp>,
    normal: Option<(PathBuf, Vec<OsString>, String)>,
    restore_needed: bool,
    /// Arguments of the service this login replaced, for every later start.
    service_args: Vec<OsString>,
    // One seam for deterministic lifecycle tests without launching Riot.
    service_start: fn(&Path, bool, &[OsString]) -> Result<(), LoginError>,
}

impl Renderer {
    pub(super) fn new(service: &Path) -> Self {
        Self {
            service: service.to_owned(),
            child: None,
            cdp: None,
            normal: None,
            restore_needed: false,
            service_args: Vec::new(),
            service_start: start_service,
        }
    }

    pub(super) fn ensure_service(&mut self, cancel: &AtomicBool) -> Result<(), LoginError> {
        check_cancelled(cancel)?;
        let root = self.service.parent().ok_or(LoginError::ClientMissing)?;
        let processes = client_processes(root)?;
        // A parseable lockfile is discovery data, not evidence of a live
        // service. Check executable ownership even when the API is starting.
        self.ensure_service_with(
            processes.iter().any(|p| p.name == "riotclientservices.exe"),
            processes.iter().any(|p| p.name == "riot client.exe"),
            cancel,
        )
    }

    fn ensure_service_with(
        &mut self,
        service_running: bool,
        renderer_running: bool,
        cancel: &AtomicBool,
    ) -> Result<(), LoginError> {
        check_cancelled(cancel)?;
        if !service_running || !renderer_running {
            // Startup can require MFA or another interactive step before the
            // lifecycle becomes signed out. Keep the normal UI available until
            // sign_in owns a temporary renderer for a confirmed login form.
            (self.service_start)(&self.service, false, &self.service_args)?;
        }
        Ok(())
    }

    /// An elevated Riot Client can be neither closed nor reopened from here.
    /// Check before closing or signing anything out, and leave it as it is.
    pub(super) fn ensure_controllable(&self) -> Result<(), LoginError> {
        let root = self.service.parent().ok_or(LoginError::ClientMissing)?;
        if client_processes(root)?
            .iter()
            .any(|process| windows::terminate_denied(process.pid))
        {
            return Err(LoginError::RiotElevated);
        }
        Ok(())
    }

    /// End the temporary debug renderer without opening a normal window yet.
    /// A later `restore` (or drop) still opens one unless `replaced_by_game`.
    pub(super) fn close_debugger(&mut self) -> Result<(), LoginError> {
        if let Some(cdp) = self.cdp.as_mut() {
            let _ = cdp.socket.send(Message::Text(
                json!({"id":0,"method":"Browser.close"}).to_string().into(),
            ));
        }
        if let Some(child) = self.child.as_ref() {
            let start = Instant::now();
            while !child.has_exited().unwrap_or(true)
                && start.elapsed() < Duration::from_secs(3)
            {
                thread::sleep(Duration::from_millis(100));
            }
        }
        self.cdp = None;
        if let Some(mut child) = self.child.take() {
            child.close().map_err(|_| LoginError::RendererFailed)?;
        }
        Ok(())
    }

    /// The launched game took over from the Riot window: reopening it would
    /// look like the Riot Client restarting for no reason.
    pub(super) fn replaced_by_game(&mut self) {
        self.restore_needed = false;
    }

    pub(super) fn restore(&mut self) -> Result<(), LoginError> {
        if !self.restore_needed {
            return Ok(());
        }
        self.close_debugger()?;
        let restored = self.normal.as_ref().is_some_and(|(path, args, endpoint)| {
            LocalApi::read().is_some_and(|api| {
                &api.base == endpoint && api.session() != Session::Unknown(Reason::AuthUnavailable)
            }) && spawn_detached(path, args).is_ok()
        });
        if !restored {
            (self.service_start)(&self.service, false, &self.service_args)?;
        }
        self.restore_needed = false;
        Ok(())
    }

    /// Bring the normal Riot window forward for a step that needs the player.
    pub(super) fn show(&mut self) -> Result<(), LoginError> {
        if self.restore_needed {
            return self.restore();
        }
        // An already signed-in client has no temporary renderer to replace;
        // starting the service again opens or raises its normal window.
        (self.service_start)(&self.service, false, &self.service_args)
    }
}

impl Drop for Renderer {
    fn drop(&mut self) {
        // Covers renderer setup, MFA, cancellation, unwinding, suspended
        // accounts and failed game launches. Successful paths restore first or are replaced by the game.
        // The login result is logged separately; this is only the cleanup.
        if let Err(error) = self.restore() {
            logging::record(Event::RiotRestoreFailed, error.reason());
        }
    }
}

pub(super) fn auth_result(value: &str) -> Result<(), LoginError> {
    let reason = match value {
        "pending" | "success" | "verification" => return Ok(()),
        "captcha_rejected" => return Err(LoginError::CaptchaRejected),
        "captcha_error" => {
            logging::record(Event::AuthFailed, Reason::AuthCaptchaError);
            return Err(LoginError::CaptchaRejected);
        }
        "captcha_expired" => {
            logging::record(Event::AuthFailed, Reason::AuthCaptchaExpired);
            return Err(LoginError::CaptchaRejected);
        }
        "rate_limited" => return Err(LoginError::RateLimited),
        "auth_failure" => Reason::AuthFailure,
        "invalid_request" => Reason::AuthInvalidRequest,
        "service_unavailable" => Reason::AuthServiceUnavailable,
        "other_error" => Reason::AuthOtherError,
        "request_timeout" => Reason::AuthRequestTimeout,
        "request_exception" => Reason::AuthRequestException,
        "form_error_before_request" => Reason::AuthFormErrorBeforeRequest,
        "login_unknown_before_request" => Reason::AuthLoginUnknownBeforeRequest,
        "form_error_after_response" => Reason::AuthFormErrorAfterResponse,
        "form_error_after_success" => Reason::AuthFormErrorAfterSuccess,
        "form_error_after_mfa" => Reason::AuthFormErrorAfterMfa,
        _ => return Err(LoginError::RendererFailed),
    };
    logging::record(Event::AuthFailed, reason);
    // Only `auth_failure` means that Riot checked the credentials.
    Err(match reason {
        Reason::AuthFailure => LoginError::AuthRejected,
        Reason::AuthInvalidRequest => LoginError::InvalidRequest,
        _ => LoginError::SignInFailed,
    })
}

/// Record which renderer step failed. The login result is logged separately,
/// and the UI still shows one generic message for every step.
fn fail(step: Reason) -> LoginError {
    logging::record(Event::RendererStepFailed, step);
    LoginError::RendererFailed
}

/// Attribute a renderer failure from a shared helper, such as CDP evaluation.
fn at<T>(step: Reason, result: Result<T, LoginError>) -> Result<T, LoginError> {
    result.map_err(|error| match error {
        LoginError::RendererFailed => fail(step),
        error => error,
    })
}

/// `fill()` returns `true` or one of these fixed codes, never page data.
pub(super) fn fill_failure(value: &Value) -> Reason {
    match value.as_str() {
        Some("automation_detected") => Reason::RendererAutomationDetected,
        Some("form_not_ready") => Reason::RendererFormNotReady,
        Some("script_missing") => Reason::RendererScriptMissing,
        Some("binding_missing") => Reason::RendererBindingMissing,
        Some("binding_invalid") => Reason::RendererBindingInvalid,
        Some("handlers_missing") => Reason::RendererHandlersMissing,
        Some("values_not_kept") => Reason::RendererValuesNotKept,
        _ => Reason::RendererFill,
    }
}

/// Extra sign-ins after Riot answers `invalid_request`.
const MAX_RETRIES: u32 = 2;

/// Repeat only a sign-in Riot refused with `invalid_request`. Every other
/// answer, above all rejected credentials or a rate limit, is final.
/// `sign_in` receives whether it is a retry.
fn retry_invalid_request(
    cancel: &AtomicBool,
    mut sign_in: impl FnMut(bool) -> Result<(), LoginError>,
) -> Result<(), LoginError> {
    let mut retries = 0;
    loop {
        let result = sign_in(retries > 0);
        if result != Err(LoginError::InvalidRequest) || retries == MAX_RETRIES {
            return result;
        }
        check_cancelled(cancel)?;
        retries += 1;
    }
}

pub(super) fn sign_in(
    renderer: &mut Renderer,
    username: &str,
    password: &str,
    progress: &mut dyn FnMut(LoginStep),
    cancel: &AtomicBool,
) -> Result<(), LoginError> {
    if password.is_empty() {
        return Err(LoginError::AuthRejected);
    }
    check_cancelled(cancel)?;
    progress(LoginStep::SignIn);
    renderer.ensure_controllable()?;
    renderer.service_args = service_args(&renderer.service)?;
    renderer.restore_needed = true;
    retry_invalid_request(cancel, |retry| {
        if retry {
            // Riot's session stays in an error state behind a modal, so
            // submitting again in the same window is not enough.
            logging::record(Event::LoginRetried, Reason::AuthInvalidRequest);
            renderer.close_debugger()?;
            progress(LoginStep::SignIn);
        }
        sign_in_once(renderer, username, password, progress, cancel)
    })
}

/// Restart the client and submit its login form once.
fn sign_in_once(
    renderer: &mut Renderer,
    username: &str,
    password: &str,
    progress: &mut dyn FnMut(LoginStep),
    cancel: &AtomicBool,
) -> Result<(), LoginError> {
    let service = renderer.service.clone();
    renderer.normal = None;
    stop_client(&service, cancel)?;
    (renderer.service_start)(&service, true, &renderer.service_args)?;
    let start = Instant::now();
    let api = loop {
        check_cancelled(cancel)?;
        if start.elapsed() > Duration::from_secs(45) {
            return Err(LoginError::Timeout);
        }
        if let Some(api) = LocalApi::read() {
            match api.session() {
                Session::SignedOut => break api,
                Session::SignedIn => {
                    if api
                        .username()
                        .is_some_and(|name| name.eq_ignore_ascii_case(username))
                    {
                        return Ok(());
                    }
                    return Err(LoginError::AccountMismatch);
                }
                _ => {}
            }
        }
        wait(cancel, Duration::from_millis(300))?;
    };
    let root = service.parent().ok_or(LoginError::ClientMissing)?;
    let ux = root.join("RiotClientElectron").join("Riot Client.exe");
    let local = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .ok_or_else(|| fail(Reason::RendererLockfile))?;
    let data = local.join("Riot Games").join("Riot Client");
    let lock = std::fs::read_to_string(data.join("Config").join("lockfile"))
        .map_err(|_| fail(Reason::RendererLockfile))?;
    let pid = lock
        .split(':')
        .nth(1)
        .and_then(|p| p.parse::<u32>().ok())
        .ok_or_else(|| fail(Reason::RendererLockfile))?;
    let machine = api
        .get("/riotclient/machine-id")
        .filter(|(code, _)| *code == 200)
        .and_then(|(_, v)| v.as_str().map(str::to_owned))
        .ok_or_else(|| fail(Reason::RendererClientInfo))?;
    let session = api
        .get("/product-session/v1/host-session/id")
        .filter(|(code, _)| *code == 200)
        .and_then(|(_, v)| v.as_str().map(str::to_owned))
        .ok_or_else(|| fail(Reason::RendererClientInfo))?;
    let args: Vec<OsString> = vec![
        format!(
            "--app-port={}",
            api.base
                .rsplit(':')
                .next()
                .ok_or_else(|| fail(Reason::RendererClientInfo))?
        )
        .into(),
        format!("--remoting-auth-token={}", api.password).into(),
        format!("--app-pid={pid}").into(),
        format!("--machine-id={machine}").into(),
        format!("--session-id={session}").into(),
        path_arg("--app-root=", root),
        path_arg("--user-data-root=", &data),
        path_arg("--log-dir=", &data.join("Logs").join("Riot Client UX Logs")),
        "--crashpad-environment=prod".into(),
        "--enable-hardware-acceleration".into(),
    ];
    renderer.normal = Some((ux.clone(), args.clone(), api.base.clone()));
    // Port 0 in Chromium enables its automation mode; pass a concrete port.
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|_| fail(Reason::RendererSpawn))?;
    let port = listener
        .local_addr()
        .map_err(|_| fail(Reason::RendererSpawn))?
        .port();
    drop(listener);
    check_cancelled(cancel)?;
    let mut debug_args = args;
    debug_args.extend([
        OsString::from("--allow-chrome-dev-tools"),
        OsString::from("--remote-debugging-address=127.0.0.1"),
        OsString::from(format!("--remote-debugging-port={port}")),
    ]);
    renderer.child = Some(at(
        Reason::RendererSpawn,
        OwnedProcess::spawn(&ux, &debug_args)
            .map_err(|error| launch_error(&error, LoginError::RendererFailed)),
    )?);
    let http = reqwest::blocking::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(2))
        .build()
        .map_err(|_| fail(Reason::RendererSpawn))?;
    let start = Instant::now();
    let endpoint = loop {
        check_cancelled(cancel)?;
        if start.elapsed() > Duration::from_secs(30) {
            return Err(fail(Reason::RendererTargetTimeout));
        }
        if renderer
            .child
            .as_ref()
            .is_some_and(|child| child.has_exited().unwrap_or(true))
        {
            return Err(fail(Reason::RendererExited));
        }
        let targets = http
            .get(format!("http://127.0.0.1:{port}/json/list"))
            .send()
            .ok()
            .and_then(|r| r.text().ok())
            .and_then(|text| serde_json::from_str::<Value>(&text).ok());
        if let Some(target) = targets
            .as_ref()
            .and_then(Value::as_array)
            .and_then(|targets| {
                targets
                    .iter()
                    .find(|t| t["type"] == "page" && t["title"] == "Riot Client")
            })
        {
            if let Some(url) = target["webSocketDebuggerUrl"]
                .as_str()
                .filter(|url| debugger_url(url, port))
            {
                break url.to_owned();
            }
        }
        wait(cancel, Duration::from_millis(200))?;
    };
    renderer.cdp = Some(at(Reason::RendererConnect, Cdp::connect(&endpoint, port))?);
    let cdp = renderer
        .cdp
        .as_mut()
        .ok_or_else(|| fail(Reason::RendererConnect))?;
    at(
        Reason::RendererInject,
        cdp.eval(include_str!("riot_renderer.js"), cancel),
    )?;
    let start = Instant::now();
    while at(
        Reason::RendererFormCheck,
        cdp.eval("globalThis.__leagueAccountsLogin.ready()", cancel),
    )? != true
    {
        if start.elapsed() > Duration::from_secs(30) {
            return Err(fail(Reason::RendererFormTimeout));
        }
        wait(cancel, Duration::from_millis(200))?;
    }
    // Allow the native authentication initialization to settle before filling.
    wait(cancel, Duration::from_millis(1500))?;
    let current = LocalApi::read().ok_or(LoginError::RendererFailed)?;
    if current.base != api.base || current.session() != Session::SignedOut {
        return Err(LoginError::AccountMismatch);
    }
    let mut expression = format!(
        "globalThis.__leagueAccountsLogin.fill(...{})",
        json!([username, password])
    );
    let filled = cdp.eval(&expression, cancel);
    expression.clear();
    let filled = at(Reason::RendererFill, filled)?;
    if filled != true {
        return Err(fail(fill_failure(&filled)));
    }
    if at(
        Reason::RendererSubmit,
        cdp.eval("globalThis.__leagueAccountsLogin.submit()", cancel),
    )? != true
    {
        return Err(fail(Reason::RendererSubmit));
    }
    let start = Instant::now();
    let mut verification = false;
    loop {
        check_cancelled(cancel)?;
        if start.elapsed() > Duration::from_secs(300) {
            return Err(LoginError::Timeout);
        }
        let current = LocalApi::read().ok_or_else(|| fail(Reason::RendererApiLost))?;
        if current.base != api.base {
            return Err(fail(Reason::RendererApiLost));
        }
        if current.session() == Session::SignedIn {
            if let Some(name) = current.username() {
                return if name.eq_ignore_ascii_case(username) {
                    Ok(())
                } else {
                    Err(LoginError::AccountMismatch)
                };
            }
        }
        let state = at(
            Reason::RendererStatus,
            cdp.eval("globalThis.__leagueAccountsLogin.status()", cancel),
        )?;
        let state = state.as_str().ok_or_else(|| fail(Reason::RendererStatus))?;
        at(Reason::RendererStatus, auth_result(state))?;
        let multifactor = !verification
            && current
                .get("/rso-authenticator/v1/authentication")
                .is_some_and(|(status, body)| status == 200 && body["type"] == "multifactor");
        if (state == "verification" || multifactor) && !verification {
            at(
                Reason::RendererStatus,
                cdp.eval(
                    "globalThis.__leagueAccountsLogin.showVerification()",
                    cancel,
                ),
            )?;
            progress(LoginStep::Verification);
            verification = true;
        }
        wait(cancel, Duration::from_millis(300))?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    thread_local! {
        static STARTS: RefCell<Vec<(bool, Vec<OsString>)>> = const { RefCell::new(Vec::new()) };
    }

    fn fake_start(_: &Path, headless: bool, kept: &[OsString]) -> Result<(), LoginError> {
        STARTS.with(|starts| starts.borrow_mut().push((headless, kept.to_vec())));
        Ok(())
    }

    fn fixture() -> Renderer {
        STARTS.with(|starts| starts.borrow_mut().clear());
        let mut renderer = Renderer::new(Path::new("dummy/RiotClientServices.exe"));
        renderer.service_start = fake_start;
        renderer
    }

    fn starts() -> Vec<bool> {
        STARTS.with(|starts| {
            starts
                .borrow()
                .iter()
                .map(|(headless, _)| *headless)
                .collect()
        })
    }

    #[test]
    fn every_fill_failure_code_names_its_own_step() {
        let script = include_str!("riot_renderer.js");
        for code in [
            "automation_detected",
            "form_not_ready",
            "script_missing",
            "binding_missing",
            "binding_invalid",
            "handlers_missing",
            "values_not_kept",
        ] {
            assert!(script.contains(&format!("\"{code}\"")), "{code} not in script");
            assert_ne!(fill_failure(&json!(code)), Reason::RendererFill, "{code}");
        }
        assert_eq!(fill_failure(&json!(false)), Reason::RendererFill);
        assert_eq!(fill_failure(&json!("anything else")), Reason::RendererFill);
    }

    #[test]
    fn a_restarted_client_keeps_only_a_chat_proxys_configuration_server() {
        // Deceive's launch, as Windows splits it.
        let deceive = [
            r"C:\Riot Games\Riot Client\RiotClientServices.exe",
            "--client-config-url=http://127.0.0.1:52000",
            "--launch-product=league_of_legends",
            "--launch-patchline=live",
            "--allow-direct-launch",
        ]
        .map(OsString::from);
        let kept: Vec<_> = deceive.into_iter().skip(1).filter(kept_arg).collect();
        assert_eq!(
            kept,
            ["--client-config-url=http://127.0.0.1:52000"].map(OsString::from)
        );

        // A normal window opened after the login starts with it too.
        let mut renderer = fixture();
        renderer.service_args = kept.clone();
        renderer.restore_needed = true;
        drop(renderer);
        assert_eq!(
            STARTS.with(|starts| starts.borrow().clone()),
            vec![(false, kept)]
        );
    }

    #[test]
    fn a_surviving_client_tree_is_killed_again_instead_of_timed_out() {
        // Riot's service owns the UX and restarts it, so the first sweep can
        // leave a fresh tree behind. The second sweep must take it down rather
        // than waiting for CLOSE_TIMEOUT and reporting close_failed.
        let cancel = AtomicBool::new(false);
        let alive = RefCell::new(2usize);
        let kills = RefCell::new(Vec::new());
        let result = stop_client_with(
            &cancel,
            Duration::from_secs(1),
            || {
                Ok((0..*alive.borrow())
                    .map(|pid| Process {
                        name: "riot client.exe".to_owned(),
                        pid: pid as u32 + 100,
                    })
                    .collect())
            },
            |processes| {
                kills.borrow_mut().extend(processes.iter().map(|p| p.pid));
                *alive.borrow_mut() = 0;
            },
            || {},
        );
        assert_eq!(result, Ok(()));
        assert_eq!(*kills.borrow(), vec![100, 101]);
    }

    #[test]
    fn a_tree_that_never_exits_is_reported_as_close_failed() {
        let cancel = AtomicBool::new(false);
        let sweeps = RefCell::new(0usize);
        let result = stop_client_with(
            &cancel,
            Duration::from_millis(50),
            || {
                Ok(vec![Process {
                    name: "riotclientservice.exe".to_owned(),
                    pid: 7,
                }])
            },
            |_| *sweeps.borrow_mut() += 1,
            || {},
        );
        assert_eq!(result, Err(LoginError::RiotCloseFailed));
        // Bounded: it stops sweeping instead of hammering the process forever.
        assert_eq!(*sweeps.borrow(), MAX_SWEEPS as usize);
    }

    #[test]
    #[cfg(windows)]
    fn installation_processes_match_riot_metadata_with_forward_slashes() {
        let service = Path::new("C:/Program Files/Riot Games/Riot Client/RiotClientServices.exe");
        let root = service.parent().unwrap();
        for executable in [
            r"C:\Program Files\Riot Games\Riot Client\RiotClientServices.exe",
            r"C:\Program Files\Riot Games\Riot Client\RiotClientElectron\Riot Client.exe",
            r"c:\PROGRAM FILES\Riot Games\Riot Client\RiotClientElectron\Riot Client.exe",
            "C:/Program Files/Riot Games/Riot Client/RiotClientElectron/Riot Client.exe",
        ] {
            assert!(
                belongs_to_installation(Path::new(executable), root),
                "{executable}"
            );
        }
    }

    #[test]
    #[cfg(windows)]
    fn installation_processes_exclude_other_directories_and_drives() {
        let root = Path::new(r"C:\Program Files\Riot Games\Riot Client");
        for executable in [
            r"C:\Program Files\Riot Games\Riot Client Other\RiotClientServices.exe",
            r"C:\Program Files\Riot Games\League of Legends\LeagueClient.exe",
            r"D:\Program Files\Riot Games\Riot Client\RiotClientServices.exe",
        ] {
            assert!(
                !belongs_to_installation(Path::new(executable), root),
                "{executable}"
            );
        }
    }

    #[test]
    fn stale_lockfile_does_not_suppress_starting_a_missing_service() {
        let stale = LocalApi::from_lockfile("riot:999999:12345:dummy:https");
        assert!(stale.is_some());
        let mut renderer = fixture();
        renderer.ensure_service_with(false, false, &AtomicBool::new(false)).unwrap();
        assert_eq!(starts(), vec![false]);
        drop(renderer);
        assert_eq!(starts(), vec![false]);
    }

    #[test]
    fn restored_account_without_game_launch_gets_a_normal_client_once() {
        let mut renderer = fixture();
        renderer.ensure_service_with(false, false, &AtomicBool::new(false)).unwrap();
        // The already-signed-in path finishes before any debug renderer exists.
        renderer.restore().unwrap();
        renderer.restore().unwrap();
        drop(renderer);
        assert_eq!(starts(), vec![false]);
    }

    #[test]
    fn a_step_that_needs_the_player_shows_the_normal_client_once() {
        // Already signed in: the existing client is brought forward.
        let mut renderer = fixture();
        renderer.ensure_service_with(true, true, &AtomicBool::new(false)).unwrap();
        renderer.show().unwrap();
        drop(renderer);
        assert_eq!(starts(), vec![false]);

        // After sign_in: the temporary renderer is replaced by a normal one,
        // which the game launch then leaves alone.
        let mut renderer = fixture();
        renderer.restore_needed = true;
        renderer.show().unwrap();
        renderer.close_debugger().unwrap();
        renderer.replaced_by_game();
        drop(renderer);
        assert_eq!(starts(), vec![false]);
    }

    #[test]
    fn launched_game_replaces_the_window_without_reopening_riot() {
        let mut renderer = fixture();
        // State after sign_in: the headless service runs a temporary renderer.
        renderer.restore_needed = true;
        renderer.close_debugger().unwrap();
        renderer.replaced_by_game();
        drop(renderer);
        assert!(starts().is_empty());
    }

    #[test]
    fn failed_game_launch_reopens_the_normal_client_once() {
        let mut renderer = fixture();
        renderer.restore_needed = true;
        renderer.close_debugger().unwrap();
        // The launch errors before `replaced_by_game`; the drop restores.
        drop(renderer);
        assert_eq!(starts(), vec![false]);
    }

    #[test]
    fn initial_wait_errors_leave_the_normal_client_available() {
        for error in [LoginError::Cancelled, LoginError::Timeout, LoginError::AuthRejected] {
            let result = (|| -> Result<(), LoginError> {
                let mut renderer = fixture();
                renderer.ensure_service_with(false, false, &AtomicBool::new(false))?;
                Err(error)
            })();
            assert_eq!(result, Err(error));
            assert_eq!(starts(), vec![false]);
        }
    }

    #[test]
    fn startup_unwinding_leaves_the_normal_client_available() {
        let result = std::panic::catch_unwind(|| {
            let mut renderer = fixture();
            renderer.ensure_service_with(false, false, &AtomicBool::new(false)).unwrap();
            panic!("simulated startup failure");
        });
        assert!(result.is_err());
        assert_eq!(starts(), vec![false]);
    }

    #[test]
    fn existing_normal_client_is_not_restarted() {
        let mut renderer = fixture();
        renderer.ensure_service_with(true, true, &AtomicBool::new(false)).unwrap();
        drop(renderer);
        assert!(starts().is_empty());
    }

    #[test]
    fn existing_headless_service_gets_a_renderer_without_restarting_auth() {
        let mut renderer = fixture();
        renderer.ensure_service_with(true, false, &AtomicBool::new(false)).unwrap();
        // Verification must be possible during WaitAuth, before cleanup runs.
        assert_eq!(starts(), vec![false]);
        drop(renderer);
        assert_eq!(starts(), vec![false]);
    }

    #[test]
    fn cancellation_before_startup_does_not_open_a_client() {
        let mut renderer = fixture();
        assert_eq!(
            renderer.ensure_service_with(false, false, &AtomicBool::new(true)),
            Err(LoginError::Cancelled),
        );
        drop(renderer);
        assert!(starts().is_empty());
    }

    #[test]
    fn failed_normal_start_is_reported_without_retry_on_drop() {
        fn fail_start(path: &Path, headless: bool, kept: &[OsString]) -> Result<(), LoginError> {
            fake_start(path, headless, kept)?;
            Err(LoginError::LaunchFailed)
        }
        let mut renderer = fixture();
        renderer.service_start = fail_start;
        assert_eq!(
            renderer.ensure_service_with(false, false, &AtomicBool::new(false)),
            Err(LoginError::LaunchFailed),
        );
        drop(renderer);
        assert_eq!(starts(), vec![false]);
    }

    #[test]
    fn a_client_that_requires_administrator_rights_is_reported_as_elevated() {
        assert_eq!(
            launch_error(&io::Error::from_raw_os_error(740), LoginError::LaunchFailed),
            LoginError::RiotElevated,
        );
        for error in [
            io::Error::from_raw_os_error(2),
            io::Error::from(io::ErrorKind::Unsupported),
        ] {
            assert_eq!(
                launch_error(&error, LoginError::RendererFailed),
                LoginError::RendererFailed,
            );
        }
    }

    #[test]
    fn failed_cleanup_is_logged_apart_from_the_login_result() {
        fn elevated_start(path: &Path, headless: bool, kept: &[OsString]) -> Result<(), LoginError> {
            fake_start(path, headless, kept)?;
            Err(LoginError::RiotElevated)
        }
        let log = logging::capture(|| {
            let mut renderer = fixture();
            renderer.service_start = elevated_start;
            renderer.restore_needed = true;
            drop(renderer);
        });
        assert_eq!(starts(), vec![false]);
        assert!(log.contains("ERROR event=riot_restore_failed reason=riot_elevated"));
        assert!(!log.contains("login_failed"));
    }

    #[test]
    fn debugger_endpoint_is_restricted_to_allocated_loopback_port() {
        assert!(debugger_url(
            "ws://127.0.0.1:12345/devtools/page/abc",
            12345
        ));
        for url in [
            "ws://example.com:12345/devtools/page/abc",
            "ws://127.0.0.1:23456/devtools/page/abc",
            "ws://user:secret@127.0.0.1:12345/devtools/page/abc",
            "ws://127.0.0.1:12345/devtools/browser/abc",
            "ws://127.0.0.1:12345/devtools/page/abc?token=secret",
            "http://127.0.0.1:12345/devtools/page/abc",
        ] {
            assert!(!debugger_url(url, 12345));
        }
        assert!(!debugger_url("ws://127.0.0.1:0/devtools/page/abc", 0));
    }

    #[test]
    fn rejected_or_unrecognized_authentication_stops_login() {
        for state in ["pending", "verification", "success"] {
            assert_eq!(auth_result(state), Ok(()));
        }
        for (state, error) in [
            ("captcha_rejected", LoginError::CaptchaRejected),
            ("rate_limited", LoginError::RateLimited),
            ("changed", LoginError::RendererFailed),
            ("unexpected", LoginError::RendererFailed),
        ] {
            assert_eq!(auth_result(state), Err(error));
        }
    }

    #[test]
    fn auth_diagnostics_only_log_known_categories() {
        for (state, expected) in [
            ("auth_failure", LoginError::AuthRejected),
            ("invalid_request", LoginError::InvalidRequest),
            ("service_unavailable", LoginError::SignInFailed),
            ("other_error", LoginError::SignInFailed),
            ("request_timeout", LoginError::SignInFailed),
            ("request_exception", LoginError::SignInFailed),
            ("form_error_before_request", LoginError::SignInFailed),
            ("login_unknown_before_request", LoginError::SignInFailed),
            ("captcha_error", LoginError::CaptchaRejected),
            ("captcha_expired", LoginError::CaptchaRejected),
            ("form_error_after_response", LoginError::SignInFailed),
            ("form_error_after_success", LoginError::SignInFailed),
            ("form_error_after_mfa", LoginError::SignInFailed),
        ] {
            let log = logging::capture(|| {
                assert_eq!(auth_result(state), Err(expected));
                assert_eq!(auth_result("private-data"), Err(LoginError::RendererFailed));
            });
            assert!(log.contains(&format!("event=auth_failed reason={state} ")));
            assert!(!log.contains("private-data"));
        }
    }

    #[test]
    fn only_an_invalid_request_is_retried_and_only_a_bounded_number_of_times() {
        let cancel = AtomicBool::new(false);
        // Each answer Riot gives, in order, and the attempts that consumed one.
        let run = |answers: &[Result<(), LoginError>]| {
            let mut attempts = Vec::new();
            let result = retry_invalid_request(&cancel, |retry| {
                attempts.push(retry);
                answers[attempts.len() - 1]
            });
            (result, attempts)
        };
        let invalid = Err(LoginError::InvalidRequest);
        assert_eq!(run(&[Ok(())]), (Ok(()), vec![false]));
        assert_eq!(run(&[invalid, Ok(())]), (Ok(()), vec![false, true]));
        assert_eq!(run(&[invalid; 3]), (invalid, vec![false, true, true]));
        // A final answer ends the login even after a retry.
        assert_eq!(
            run(&[invalid, Err(LoginError::AuthRejected)]),
            (Err(LoginError::AuthRejected), vec![false, true]),
        );
        for error in [
            LoginError::AuthRejected,
            LoginError::SignInFailed,
            LoginError::CaptchaRejected,
            LoginError::RateLimited,
            LoginError::RendererFailed,
            LoginError::AccountMismatch,
            LoginError::Timeout,
        ] {
            assert_eq!(run(&[Err(error)]), (Err(error), vec![false]), "{error:?}");
        }
    }

    #[test]
    fn cancelling_a_refused_sign_in_prevents_its_retry() {
        let cancel = AtomicBool::new(false);
        let mut attempts = 0;
        let result = retry_invalid_request(&cancel, |_| {
            attempts += 1;
            cancel.store(true, std::sync::atomic::Ordering::SeqCst);
            Err(LoginError::InvalidRequest)
        });
        assert_eq!(result, Err(LoginError::Cancelled));
        assert_eq!(attempts, 1);
    }

    #[test]
    fn cdp_ignores_events_and_rejects_javascript_exceptions() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let mut socket = tungstenite::accept(listener.accept().unwrap().0).unwrap();
            for index in 1..=2 {
                let request: Value =
                    serde_json::from_str(socket.read().unwrap().to_text().unwrap()).unwrap();
                assert_eq!(request["method"], "Runtime.evaluate");
                socket
                    .send(Message::Text(
                        json!({"method":"Runtime.consoleAPICalled"})
                            .to_string()
                            .into(),
                    ))
                    .unwrap();
                let result = if index == 1 {
                    json!({"result":{"value":true}})
                } else {
                    json!({"exceptionDetails":{"text":"dummy-sensitive-error"}})
                };
                socket
                    .send(Message::Text(
                        json!({"id":request["id"], "result":result})
                            .to_string()
                            .into(),
                    ))
                    .unwrap();
            }
        });
        let mut cdp =
            Cdp::connect(&format!("ws://127.0.0.1:{port}/devtools/page/test"), port).unwrap();
        let cancel = AtomicBool::new(false);
        assert_eq!(cdp.eval("true", &cancel), Ok(json!(true)));
        assert_eq!(
            cdp.eval("throw new Error()", &cancel),
            Err(LoginError::RendererFailed)
        );
        cancel.store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(cdp.eval("true", &cancel), Err(LoginError::Cancelled));
        server.join().unwrap();
    }
}
