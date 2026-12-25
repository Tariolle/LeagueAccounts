//! The client bar: a small window docked to the League or Riot Client that
//! signs in to, or switches to, a saved account.
//!
//! It is a separate window that follows the client's from the outside; nothing
//! is injected into Riot's processes. It shows only while a client is in front
//! and on its home or sign-in screen, and its web view exists only while a
//! client is in use.

use crate::refresh::{LoginMethod, Shared};
use leagueaccounts::riot_client::{self, ClientSession};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};
use tauri::utils::config::Color;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};
use windows_sys::Win32::Foundation::{HWND, RECT};
use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindowVisible, SetWindowPos, ShowWindow,
    HWND_TOPMOST, SWP_NOACTIVATE, SWP_SHOWWINDOW, SW_HIDE,
};

pub const LABEL: &str = "companion";

/// Size at 100%, in logical pixels.
const WIDTH: f64 = 420.0;
const HEIGHT: f64 = 48.0;
const GAP: f64 = 8.0;
const MAX_MENU: f64 = 320.0;

/// While shown, often enough to follow a client being dragged.
const FOLLOW_INTERVAL: Duration = Duration::from_millis(50);
const IDLE_INTERVAL: Duration = Duration::from_millis(400);
/// How often the client in front is asked who is signed in and where it is.
const PROBE_INTERVAL: Duration = Duration::from_secs(3);
/// Windows briefly reports no foreground window while the focus moves.
const FOCUS_GRACE: Duration = Duration::from_millis(250);
/// Without a client in front for this long, the bar's web view is released.
const RELEASE_AFTER: Duration = Duration::from_secs(60);
const CREATE_RETRY: Duration = Duration::from_secs(30);
/// How long the result of a login stays up.
const RESULT_TIME: Duration = Duration::from_millis(2500);

#[derive(Default)]
pub struct Companion(Mutex<State>);

#[derive(Default)]
struct State {
    /// The interface has loaded, so showing the window does not flash.
    ready: bool,
    /// Height of the open account list, in logical pixels.
    menu: f64,
    /// Keep showing, wherever the focus is: a login started here is running,
    /// or its result has not been seen yet.
    pinned: bool,
    /// Counts logins, so an old result timer cannot unpin a newer one.
    login: u64,
    /// The client window the bar belongs to.
    target: isize,
    /// Client windows the bar was closed on, until they close or hide.
    dismissed: Vec<isize>,
    probing: bool,
    probe: Option<Probe>,
    view: CompanionState,
}

struct Probe {
    window: isize,
    at: Instant,
    session: Option<ClientSession>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionState {
    /// Login name of the account signed in to the client, when there is one.
    username: Option<String>,
    /// The account list opens above the bar rather than below it.
    up: bool,
}

impl Companion {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub fn view(&self) -> CompanionState {
        self.lock().view.clone()
    }

    pub fn set_ready(&self) {
        self.lock().ready = true;
    }

    pub fn set_menu(&self, height: f64) {
        self.lock().menu = if height.is_finite() { height.clamp(0.0, MAX_MENU) } else { 0.0 };
    }

    /// Close the bar: a finished login's result, or the bar itself until its
    /// client window is closed or hidden.
    pub fn dismiss(&self) {
        let mut state = self.lock();
        state.menu = 0.0;
        let target = state.target;
        if !std::mem::take(&mut state.pinned) && target != 0 && !state.dismissed.contains(&target) {
            state.dismissed.push(target);
        }
    }

    pub fn login_started(&self) {
        let mut state = self.lock();
        state.pinned = true;
        state.login += 1;
        state.menu = 0.0;
    }

    /// A success leaves by itself; a failure stays until it is closed.
    pub fn login_finished(shared: &Arc<Shared>, outcome: LoginEnd) {
        let login = {
            let mut state = shared.companion.lock();
            state.probe = None;
            if outcome == LoginEnd::Cancelled {
                state.pinned = false;
            }
            state.login
        };
        if outcome == LoginEnd::Succeeded {
            let shared = Arc::clone(shared);
            thread::spawn(move || {
                thread::sleep(RESULT_TIME);
                let mut state = shared.companion.lock();
                if state.login == login {
                    state.pinned = false;
                }
            });
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum LoginEnd {
    Succeeded,
    Cancelled,
    Failed,
}

/// The bar signs in through the Riot Client, so it is off with the login
/// method that types into another window.
pub fn enabled(shared: &Shared) -> bool {
    shared
        .settings
        .lock()
        .is_ok_and(|settings| settings.client_bar && settings.login_method == LoginMethod::Riot)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Rect {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

/// Where the bar goes: centered below the client, above it when there is no
/// room, and over its bottom edge when it fills the screen. The open list
/// extends away from the bar without moving it, upward if it must.
fn place(client: Rect, area: Rect, bar: (i32, i32), menu: i32, gap: i32) -> (Rect, bool) {
    let (width, height) = bar;
    let area_bottom = area.y + area.height;
    let below = client.y + client.height + gap;
    let above = client.y - gap - height;
    let y = if below + height <= area_bottom {
        below.max(area.y)
    } else if above >= area.y {
        above
    } else {
        (client.y + client.height).min(area_bottom) - gap - height
    };
    let x = (client.x + (client.width - width) / 2).min(area.x + area.width - width).max(area.x);
    let up = y + height + menu > area_bottom;
    let top = if up { (y - menu).max(area.y) } else { y };
    (Rect { x, y: top, width, height: height + menu }, up)
}

#[derive(Clone)]
enum Client {
    /// The Riot Client: its sign-in screen or library.
    Riot,
    /// The League client, with the path of the process that owns its window.
    League(PathBuf),
}

fn client_of(window: isize) -> Option<Client> {
    let mut pid = 0;
    // SAFETY: plain query; a stale window handle leaves `pid` at 0.
    unsafe { GetWindowThreadProcessId(window as HWND, &mut pid) };
    if pid == 0 {
        return None;
    }
    let path = riot_client::process_image(pid)?;
    let name = path.file_name()?.to_string_lossy().to_ascii_lowercase();
    match name.as_str() {
        "leagueclientux.exe" => Some(Client::League(path)),
        "riot client.exe" => Some(Client::Riot),
        _ => None,
    }
}

/// On screen and not minimized. False once the window is closed.
fn is_open(window: isize) -> bool {
    // SAFETY: plain query; false for a stale handle.
    unsafe { IsWindowVisible(window as HWND) != 0 }
}

fn bounds(window: isize) -> Option<Rect> {
    let window = window as HWND;
    // SAFETY: plain query of a window handle.
    if unsafe { IsIconic(window) } != 0 {
        return None;
    }
    let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
    // SAFETY: `rect` is writable and its size is the one passed. The frame
    // bounds exclude the invisible resize border that GetWindowRect includes.
    let found = unsafe {
        DwmGetWindowAttribute(
            window,
            DWMWA_EXTENDED_FRAME_BOUNDS as u32,
            (&mut rect as *mut RECT).cast(),
            size_of::<RECT>() as u32,
        ) == 0
            || GetWindowRect(window, &mut rect) != 0
    };
    let rect = Rect { x: rect.left, y: rect.top, width: rect.right - rect.left, height: rect.bottom - rect.top };
    (found && rect.width > 0 && rect.height > 0).then_some(rect)
}

/// Work area and scale factor of the monitor showing the middle of `client`.
fn monitor_of(app: &AppHandle, client: Rect) -> Option<(Rect, f64)> {
    let center = (client.x + client.width / 2, client.y + client.height / 2);
    let monitors = app.available_monitors().ok()?;
    let holds = |position: &PhysicalPosition<i32>, size: &PhysicalSize<u32>| {
        (position.x..position.x + size.width as i32).contains(&center.0)
            && (position.y..position.y + size.height as i32).contains(&center.1)
    };
    let monitor = monitors
        .iter()
        .find(|monitor| holds(monitor.position(), monitor.size()))
        .or(monitors.first())?;
    let area = monitor.work_area();
    let area = Rect {
        x: area.position.x,
        y: area.position.y,
        width: area.size.width as i32,
        height: area.size.height as i32,
    };
    Some((area, monitor.scale_factor()))
}

/// Ask the client in front who is signed in, off the watcher's thread: the
/// local API can take seconds to answer while a client starts.
fn probe(shared: &Arc<Shared>, window: isize, client: Client) {
    let shared = Arc::clone(shared);
    thread::spawn(move || {
        let session = match client {
            Client::Riot => Some(riot_client::riot_session()),
            Client::League(path) => riot_client::league_session(&path),
        };
        let mut state = shared.companion.lock();
        state.probing = false;
        state.probe = Some(Probe { window, at: Instant::now(), session });
    });
}

/// The bar's window, once created.
struct Bar {
    window: isize,
    shown: bool,
    placed: Option<(Rect, u32)>,
}

impl Bar {
    fn create(app: &AppHandle) -> Option<Self> {
        let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("companion.html".into()))
            .title("League Accounts")
            .inner_size(WIDTH, HEIGHT)
            .decorations(false)
            .resizable(false)
            .shadow(false)
            .skip_taskbar(true)
            .always_on_top(true)
            .focused(false)
            .visible(false)
            .background_color(Color(1, 10, 19, 255))
            .build()
            .ok()?;
        let window = window.hwnd().ok()?.0 as isize;
        Some(Self { window, shown: false, placed: None })
    }

    /// Show or move the bar without taking the focus from the client.
    fn show(&mut self, app: &AppHandle, rect: Rect, zoom: u32) {
        if self.shown && self.placed == Some((rect, zoom)) {
            return;
        }
        if self.placed.map(|(_, zoom)| zoom) != Some(zoom) {
            if let Some(window) = app.get_webview_window(LABEL) {
                let _ = window.set_zoom(f64::from(zoom) / 100.0);
            }
        }
        // SAFETY: this process's own window; a stale handle only fails.
        unsafe {
            SetWindowPos(
                self.window as HWND,
                HWND_TOPMOST,
                rect.x,
                rect.y,
                rect.width,
                rect.height,
                SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );
        }
        self.shown = true;
        self.placed = Some((rect, zoom));
    }

    fn hide(&mut self) {
        if std::mem::take(&mut self.shown) {
            // SAFETY: as in `show`.
            unsafe { ShowWindow(self.window as HWND, SW_HIDE) };
        }
    }
}

struct Watcher {
    app: AppHandle,
    shared: Arc<Shared>,
    bar: Option<Bar>,
    /// The client in front, and when it last was.
    client: Option<(isize, Client)>,
    seen: Instant,
    /// The last window in front, so its process is looked up only once.
    front: (isize, Option<Client>),
    /// The client's frame the bar was last placed against.
    anchor: Option<(Rect, Rect, f64)>,
    create_at: Instant,
}

pub fn spawn(app: AppHandle, shared: Arc<Shared>) {
    thread::spawn(move || {
        let now = Instant::now();
        let mut watcher = Watcher {
            app,
            shared,
            bar: None,
            client: None,
            seen: now,
            front: (0, None),
            anchor: None,
            create_at: now,
        };
        while !watcher.shared.login.is_exiting() {
            watcher.tick();
            let shown = watcher.bar.as_ref().is_some_and(|bar| bar.shown);
            thread::sleep(if shown { FOLLOW_INTERVAL } else { IDLE_INTERVAL });
        }
        if let Some(bar) = &mut watcher.bar {
            bar.hide();
        }
    });
}

impl Watcher {
    /// Update which client the bar belongs to. Using the bar itself counts as
    /// still being in that client.
    fn follow_focus(&mut self) {
        // SAFETY: no arguments; null while the focus moves.
        let front = unsafe { GetForegroundWindow() } as isize;
        if self.front.0 != front {
            self.front = (front, client_of(front));
        }
        let now = Instant::now();
        if let Some(client) = &self.front.1 {
            self.client = Some((front, client.clone()));
            self.seen = now;
        } else if self.bar.as_ref().is_some_and(|bar| bar.window == front) {
            self.seen = now;
        } else if now.duration_since(self.seen) > FOCUS_GRACE {
            self.client = None;
        }
        if self.client.as_ref().is_some_and(|(window, _)| !is_open(*window)) {
            self.client = None;
        }
    }

    fn release(&mut self) {
        if self.bar.take().is_some() {
            if let Some(window) = self.app.get_webview_window(LABEL) {
                let _ = window.destroy();
            }
            let mut state = self.shared.companion.lock();
            state.ready = false;
            state.menu = 0.0;
        }
    }

    fn tick(&mut self) {
        let on = enabled(&self.shared);
        let pinned = self.shared.companion.lock().pinned;
        if !on && !pinned {
            self.release();
            return;
        }
        self.follow_focus();
        let target = self.client.as_ref().map_or(0, |(window, _)| *window);

        let mut start_probe = false;
        let (home, username, menu, ready) = {
            let mut state = self.shared.companion.lock();
            state.dismissed.retain(|window| is_open(*window));
            state.target = target;
            let current = state.probe.as_ref().filter(|probe| target != 0 && probe.window == target);
            let due = current.is_none_or(|probe| probe.at.elapsed() >= PROBE_INTERVAL);
            let session = current.and_then(|probe| probe.session.clone());
            if target != 0 && due && !state.probing {
                state.probing = true;
                start_probe = true;
            }
            let home = session.as_ref().is_some_and(|session| session.home) && !state.dismissed.contains(&target);
            let username = match session {
                Some(session) => session.username,
                // Keep the last answer on screen until the next one arrives.
                None => state.view.username.clone(),
            };
            (home, username, state.menu, state.ready)
        };
        if start_probe {
            if let Some((window, client)) = &self.client {
                probe(&self.shared, *window, client.clone());
            }
        }

        // A login from the main window has its own progress screen.
        let wanted = pinned
            || (home
                && !self.shared.login.is_running()
                && self.shared.manager.lock().is_ok_and(|manager| !manager.accounts.is_empty()));
        // While pinned the client may close and reopen: stay in place.
        if !pinned || self.anchor.is_none() {
            if let Some(frame) = (target != 0).then(|| bounds(target)).flatten() {
                if self.anchor.is_none_or(|(client, ..)| client != frame) {
                    self.anchor = monitor_of(&self.app, frame).map(|(area, scale)| (frame, area, scale));
                }
            } else {
                self.anchor = None;
            }
        }
        let Some((frame, area, scale)) = self.anchor.filter(|_| wanted) else {
            if let Some(bar) = &mut self.bar {
                bar.hide();
            }
            if self.client.is_none() && self.seen.elapsed() > RELEASE_AFTER {
                self.release();
            }
            return;
        };

        let zoom = self.shared.settings.lock().map_or(100, |settings| settings.ui_scale);
        let pixels = |length: f64| (length * scale * f64::from(zoom) / 100.0).round() as i32;
        let (rect, up) = place(frame, area, (pixels(WIDTH), pixels(HEIGHT)), pixels(menu), pixels(GAP));
        let view = CompanionState { username, up };
        let changed = {
            let mut state = self.shared.companion.lock();
            let changed = state.view != view;
            state.view = view.clone();
            changed
        };
        if changed {
            let _ = self.app.emit_to(LABEL, "companion-state", view);
        }
        if self.bar.is_none() && Instant::now() >= self.create_at {
            self.bar = Bar::create(&self.app);
            self.create_at = Instant::now() + CREATE_RETRY;
        }
        if let Some(bar) = self.bar.as_mut().filter(|_| ready) {
            bar.show(&self.app, rect, zoom);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BAR: (i32, i32) = (420, 48);

    fn rect(x: i32, y: i32, width: i32, height: i32) -> Rect {
        Rect { x, y, width, height }
    }

    #[test]
    fn docks_below_the_client_when_there_is_room() {
        let (bar, up) = place(rect(320, 100, 1280, 720), rect(0, 0, 1920, 1040), BAR, 0, 8);
        assert_eq!((bar, up), (rect(750, 828, 420, 48), false));
    }

    #[test]
    fn docks_above_a_client_at_the_bottom_and_inside_one_that_fills_the_screen() {
        let area = rect(0, 0, 1920, 1040);
        assert_eq!(place(rect(320, 320, 1280, 720), area, BAR, 0, 8).0.y, 264);
        assert_eq!(place(rect(0, 0, 1920, 1040), area, BAR, 0, 8).0.y, 984);
        // Partly off screen: still inside the work area.
        assert_eq!(place(rect(0, 20, 1920, 1080), area, BAR, 0, 8).0.y, 984);
    }

    #[test]
    fn the_open_list_never_moves_the_bar_or_leaves_the_screen() {
        let area = rect(0, 0, 1920, 1040);
        let client = rect(320, 20, 1280, 720);
        assert_eq!(place(client, area, BAR, 200, 8), (rect(750, 748, 420, 248), false));
        // No room below: the list opens upward and the bar's bottom stays put.
        let client = rect(320, 200, 1280, 720);
        let (closed, _) = place(client, area, BAR, 0, 8);
        let (open, up) = place(client, area, BAR, 200, 8);
        assert!(up);
        assert_eq!(open.y + open.height, closed.y + closed.height);
    }

    #[test]
    fn stays_on_the_monitor_of_a_client_near_its_edge() {
        let left = rect(-1920, 0, 1920, 1040);
        assert_eq!(place(rect(-2300, 100, 1024, 576), left, BAR, 0, 8).0.x, -1920);
        assert_eq!(place(rect(-300, 100, 1024, 576), left, BAR, 0, 8).0.x, -420);
    }

    #[test]
    fn closing_a_result_does_not_dismiss_the_bar_but_closing_the_bar_does() {
        let companion = Companion::default();
        companion.lock().target = 7;
        companion.login_started();
        companion.dismiss();
        assert!(!companion.lock().pinned);
        assert!(companion.lock().dismissed.is_empty());
        companion.dismiss();
        companion.dismiss();
        assert_eq!(companion.lock().dismissed, [7]);
    }
}
