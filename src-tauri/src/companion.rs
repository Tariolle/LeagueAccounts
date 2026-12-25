//! "Switch account" in the League client: a panel that joins the client's own
//! "Quit?" dialog and signs in to another saved account.
//!
//! It is a separate window placed under that dialog; nothing is injected into
//! Riot's processes. The client plugin replaces it (client_plugin.rs).
//! The client does not report its dialogs, so the dialog is
//! recognized on screen, by its frame, and only just after the pointer was on
//! the client's close button. Pixels are compared in memory and discarded.

use crate::refresh::{LoginMethod, Shared};
use leagueaccounts::riot_client;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};
use tauri::utils::config::Color;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use windows_sys::Win32::Foundation::{HWND, POINT, RECT};
use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows_sys::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits, ReleaseDC,
    SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, SRCCOPY,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, GetForegroundWindow, GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
    SetWindowPos, ShowWindow, HWND_TOPMOST, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_SHOWWINDOW, SW_HIDE,
};

pub const LABEL: &str = "companion";

/// Lengths in the client's own pixels at its 1280x720 size; the client scales
/// its interface with its height.
const CLIENT_HEIGHT: f64 = 720.0;
const HEIGHT: f64 = 50.0;
const MAX_MENU: f64 = 216.0;

/// While the dialog may be open or the panel is shown.
const ACTIVE_INTERVAL: Duration = Duration::from_millis(80);
const IDLE_INTERVAL: Duration = Duration::from_millis(250);
/// The dialog opens within this time of the pointer leaving the close button.
const CLOSE_CLICK: Duration = Duration::from_secs(2);
/// How often the client in front is asked who is signed in.
const PROBE_INTERVAL: Duration = Duration::from_secs(5);
/// Without a client in front for this long, the panel's web view is released.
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
    /// Height of the open account list, in client pixels.
    menu: f64,
    /// Keep showing, wherever the focus is: a login started here is running,
    /// or its failure has not been seen yet.
    pinned: bool,
    /// Counts logins, so an old result timer cannot unpin a newer one.
    login: u64,
    probing: bool,
    probed: Option<Instant>,
    view: CompanionState,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionState {
    /// Login name of the account signed in to the client, when it is known.
    username: Option<String>,
    /// The dialog is open. The list closes with it.
    open: bool,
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

    /// Close the result of a login.
    pub fn dismiss(&self) {
        let mut state = self.lock();
        state.menu = 0.0;
        state.pinned = false;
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
            state.probed = None;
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

/// The panel signs in through the Riot Client, so it is off with the login
/// method that types into another window.
pub fn enabled(shared: &Shared) -> bool {
    shared
        .settings
        .lock()
        .is_ok_and(|settings| settings.switch_on_quit && settings.login_method == LoginMethod::Riot)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Rect {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

/// Part of the screen as 0xRRGGBB pixels, top row first.
struct Capture {
    width: i32,
    height: i32,
    pixels: Vec<u32>,
}

impl Capture {
    fn at(&self, x: i32, y: i32) -> u32 {
        if (0..self.width).contains(&x) && (0..self.height).contains(&y) {
            self.pixels[(y * self.width + x) as usize]
        } else {
            0
        }
    }
}

fn channels(pixel: u32) -> [i32; 3] {
    [16, 8, 0].map(|shift| ((pixel >> shift) & 0xff) as i32)
}

/// The dialogs' flat background, #010a13.
fn is_fill(pixel: u32) -> bool {
    let [r, g, b] = channels(pixel);
    r <= 9 && (4..=18).contains(&g) && (11..=29).contains(&b)
}

/// The dialogs' frame: a gradient from #463714 down to #785a28.
fn is_frame(pixel: u32) -> bool {
    let [r, g, b] = channels(pixel);
    (52..=150).contains(&r) && (0.68..0.86).contains(&(f64::from(g) / f64::from(r))) && b * 2 < r + 12
}

/// Find the "Quit?" dialog in `image`, the middle of a client drawn at
/// `scale`: a framed panel of its size, centered, around an empty margin.
/// Larger dialogs (settings, the store) and smaller popups do not match.
fn find_dialog(image: &Capture, scale: f64) -> Option<Rect> {
    let px = |length: f64| (length * scale).round() as i32;
    let (cx, cy) = (image.width / 2, image.height / 2);
    // Walk out from inside the dialog to its frame. The rows above and below
    // the middle must agree, so a line in the artwork is not taken for it.
    let side = |direction: i32| {
        let edge = |y: i32| {
            (px(140.0)..px(215.0)).find(|step| {
                let x = cx + direction * step;
                is_frame(image.at(x, y)) && is_fill(image.at(x - direction * px(8.0), y))
            })
        };
        let first = edge(cy)?;
        [-12.0, 12.0, 24.0]
            .iter()
            .all(|offset| edge(cy + px(*offset)).is_some_and(|step| (step - first).abs() <= 1))
            .then_some(first)
    };
    let (left, right) = (side(-1)?, side(1)?);
    let slack = px(5.0).max(3);
    if (left - right).abs() > slack {
        return None;
    }
    // The margin beside the text runs unbroken from frame to frame.
    let x = cx - left + px(16.0);
    let end = |direction: i32| {
        (1..px(110.0))
            .find(|step| !is_fill(image.at(x, cy + direction * step)))
            .filter(|step| {
                *step >= px(40.0) && (0..=2).any(|more| is_frame(image.at(x, cy + direction * (step + more))))
            })
    };
    let (up, down) = (end(-1)?, end(1)?);
    if (up - down).abs() > slack {
        return None;
    }
    let border = px(2.0).max(1);
    Some(Rect {
        x: cx - left - border + 1,
        y: cy - up - border + 1,
        width: left + right + 2 * border - 1,
        height: up + down + 2 * border - 1,
    })
}

/// Where the panel goes: against the dialog, exactly as wide, as if it was its
/// lower part.
fn place(dialog: Rect, scale: f64, menu: f64) -> Rect {
    let px = |length: f64| (length * scale).round() as i32;
    Rect {
        x: dialog.x,
        y: dialog.y + dialog.height,
        width: dialog.width,
        height: px(HEIGHT + menu),
    }
}

fn on_close_button(client: Rect, scale: f64, pointer: (i32, i32)) -> bool {
    let px = |length: f64| (length * scale).round() as i32;
    let (right, top) = (client.x + client.width - pointer.0, pointer.1 - client.y);
    (0..=px(40.0)).contains(&right) && (0..=px(32.0)).contains(&top)
}

/// Copy part of the screen, or `None` when Windows refuses (a locked session).
fn capture(area: Rect) -> Option<Capture> {
    if area.width <= 0 || area.height <= 0 {
        return None;
    }
    let mut pixels = vec![0u32; area.width as usize * area.height as usize];
    // SAFETY: every handle is created, checked and released here, the bitmap is
    // deselected before GetDIBits as it requires, and the buffer holds exactly
    // `width * height` 32-bit pixels, as described by the header.
    let copied = unsafe {
        let screen = GetDC(std::ptr::null_mut());
        if screen.is_null() {
            return None;
        }
        let memory = CreateCompatibleDC(screen);
        let bitmap = CreateCompatibleBitmap(screen, area.width, area.height);
        let mut copied = false;
        if !memory.is_null() && !bitmap.is_null() {
            let previous = SelectObject(memory, bitmap);
            let drawn = BitBlt(memory, 0, 0, area.width, area.height, screen, area.x, area.y, SRCCOPY) != 0;
            SelectObject(memory, previous);
            let mut info: BITMAPINFO = std::mem::zeroed();
            info.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
            info.bmiHeader.biWidth = area.width;
            // Negative: rows from top to bottom.
            info.bmiHeader.biHeight = -area.height;
            info.bmiHeader.biPlanes = 1;
            info.bmiHeader.biBitCount = 32;
            info.bmiHeader.biCompression = BI_RGB;
            copied = drawn
                && GetDIBits(
                    screen,
                    bitmap,
                    0,
                    area.height as u32,
                    pixels.as_mut_ptr().cast(),
                    &mut info,
                    DIB_RGB_COLORS,
                ) == area.height;
        }
        if !bitmap.is_null() {
            DeleteObject(bitmap);
        }
        if !memory.is_null() {
            DeleteDC(memory);
        }
        ReleaseDC(std::ptr::null_mut(), screen);
        copied
    };
    copied.then_some(Capture { width: area.width, height: area.height, pixels })
}

/// The dialog's place on screen, when the client is showing it.
fn dialog_on_screen(client: Rect, scale: f64) -> Option<Rect> {
    let (width, height) = ((460.0 * scale) as i32, (240.0 * scale) as i32);
    let area = Rect {
        x: client.x + (client.width - width) / 2,
        y: client.y + (client.height - height) / 2,
        width,
        height,
    };
    let found = find_dialog(&capture(area)?, scale)?;
    Some(Rect { x: area.x + found.x, y: area.y + found.y, ..found })
}

/// The League client's executable, when `window` is its main window.
fn league_client(window: isize) -> Option<PathBuf> {
    let mut pid = 0;
    // SAFETY: plain query; a stale window handle leaves `pid` at 0.
    unsafe { GetWindowThreadProcessId(window as HWND, &mut pid) };
    if pid == 0 {
        return None;
    }
    riot_client::process_image(pid)
        .filter(|path| path.file_name().is_some_and(|name| name.eq_ignore_ascii_case("LeagueClientUx.exe")))
}

fn bounds(window: isize) -> Option<Rect> {
    let window = window as HWND;
    // SAFETY: plain queries; both fail for a stale handle.
    if unsafe { IsWindowVisible(window) == 0 || IsIconic(window) != 0 } {
        return None;
    }
    let mut rect = RECT { left: 0, top: 0, right: 0, bottom: 0 };
    // SAFETY: `rect` is writable and its size is the one passed.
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

fn pointer() -> Option<(i32, i32)> {
    let mut point = POINT { x: 0, y: 0 };
    // SAFETY: `point` is writable.
    (unsafe { GetCursorPos(&mut point) } != 0).then_some((point.x, point.y))
}

/// Ask the client who is signed in, off the watcher's thread: its local API
/// can take seconds to answer while it starts.
fn probe(shared: &Arc<Shared>, client: PathBuf) {
    let shared = Arc::clone(shared);
    thread::spawn(move || {
        let username = riot_client::league_username(&client);
        let mut state = shared.companion.lock();
        state.probing = false;
        state.probed = Some(Instant::now());
        state.view.username = username;
    });
}

/// The panel's window, once created.
struct Panel {
    window: isize,
    shown: bool,
    placed: Option<(Rect, f64)>,
}

impl Panel {
    fn create(app: &AppHandle) -> Option<Self> {
        let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("companion.html".into()))
            .title("League Accounts")
            .inner_size(354.0, HEIGHT)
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

    /// Show or move the panel without taking the focus from the client.
    fn show(&mut self, app: &AppHandle, rect: Rect, scale: f64) {
        if self.shown && self.placed == Some((rect, scale)) {
            return;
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
                // Without a new size, Windows would keep the title bar that an
                // undecorated window starts with.
                SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED,
            );
        }
        // One CSS pixel is one client pixel, whatever the monitor's scaling.
        if let Some(window) = app.get_webview_window(LABEL) {
            let _ = window.set_zoom(scale / window.scale_factor().unwrap_or(1.0));
        }
        self.shown = true;
        self.placed = Some((rect, scale));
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
    panel: Option<Panel>,
    /// The League client in front, or that was when the panel took the focus.
    client: Option<(isize, PathBuf)>,
    /// When a client was last in front.
    seen: Instant,
    /// The last window in front, so its process is looked up only once.
    front: (isize, Option<PathBuf>),
    /// When the pointer was last on the client's close button.
    closing: Option<Instant>,
    /// The client was covered or left while its dialog was open.
    left: Option<isize>,
    /// The dialog the panel is joined to, and the client's scale.
    dialog: Option<(Rect, f64)>,
    create_at: Instant,
    sent: CompanionState,
}

pub fn spawn(app: AppHandle, shared: Arc<Shared>) {
    thread::spawn(move || {
        let now = Instant::now();
        let mut watcher = Watcher {
            app,
            shared,
            panel: None,
            client: None,
            seen: now,
            front: (0, None),
            closing: None,
            left: None,
            dialog: None,
            create_at: now,
            sent: CompanionState::default(),
        };
        while !watcher.shared.login.is_exiting() {
            watcher.tick();
            // The pointer crosses the close button quickly, so a client in
            // front is watched closely; that reads only the pointer.
            thread::sleep(if watcher.client.is_some() { ACTIVE_INTERVAL } else { IDLE_INTERVAL });
        }
        if let Some(panel) = &mut watcher.panel {
            panel.hide();
        }
    });
}

impl Watcher {
    fn follow_focus(&mut self) {
        // SAFETY: no arguments; null while the focus moves.
        let front = unsafe { GetForegroundWindow() } as isize;
        if self.front.0 != front {
            self.front = (front, league_client(front));
        }
        if let Some(client) = &self.front.1 {
            self.client = Some((front, client.clone()));
            self.seen = Instant::now();
            // Back to a client whose dialog was open: it probably still is.
            if self.left.take() == Some(front) {
                self.closing = Some(Instant::now());
            }
        } else if front != 0 && !self.panel.as_ref().is_some_and(|panel| panel.window == front) {
            // Another window in front may leave the dialog in view, and the
            // panel with it. follow_dialog tells when it does not.
            match &self.client {
                Some((window, _)) if self.dialog.is_some() => self.left = Some(*window),
                _ => self.client = None,
            }
        }
    }

    /// Whether the dialog is open. The screen is read only when it can be.
    fn follow_dialog(&mut self) {
        let Some((frame, scale)) = self
            .client
            .as_ref()
            .and_then(|(window, _)| bounds(*window))
            .map(|frame| (frame, f64::from(frame.height) / CLIENT_HEIGHT))
        else {
            self.dialog = None;
            self.closing = None;
            return;
        };
        if pointer().is_some_and(|pointer| on_close_button(frame, scale, pointer)) {
            self.closing = Some(Instant::now());
        }
        let expected = self.closing.is_some_and(|at| at.elapsed() < CLOSE_CLICK);
        self.dialog = (expected || self.dialog.is_some())
            .then(|| dialog_on_screen(frame, scale))
            .flatten()
            .map(|dialog| (dialog, scale));
    }

    fn release(&mut self) {
        if self.panel.take().is_some() {
            if let Some(window) = self.app.get_webview_window(LABEL) {
                let _ = window.destroy();
            }
            let mut state = self.shared.companion.lock();
            state.ready = false;
            state.menu = 0.0;
        }
    }

    fn tick(&mut self) {
        let pinned = self.shared.companion.lock().pinned;
        if !pinned && (!enabled(&self.shared) || self.shared.client_plugin.is_alive()) {
            self.client = None;
            self.release();
            return;
        }
        self.follow_focus();
        // While pinned the client may close and reopen: stay in place.
        if !pinned || self.dialog.is_none() {
            self.follow_dialog();
        }
        // The web view is ready before the dialog opens, and released later.
        if self.client.is_some() && self.panel.is_none() && Instant::now() >= self.create_at {
            self.panel = Panel::create(&self.app);
            self.create_at = Instant::now() + CREATE_RETRY;
        }

        let mut start_probe = None;
        let (view, menu, ready) = {
            let mut state = self.shared.companion.lock();
            if let Some((_, client)) = &self.client {
                if !state.probing && state.probed.is_none_or(|at| at.elapsed() >= PROBE_INTERVAL) {
                    state.probing = true;
                    start_probe = Some(client.clone());
                }
            }
            state.view.open = self.dialog.is_some();
            if !state.view.open {
                state.menu = 0.0;
            }
            (state.view.clone(), state.menu, state.ready)
        };
        if let Some(client) = start_probe {
            probe(&self.shared, client);
        }
        if self.sent != view {
            let _ = self.app.emit_to(LABEL, "companion-state", view.clone());
            self.sent = view;
        }

        // A login from the main window has its own progress screen.
        let wanted = pinned
            || (!self.shared.login.is_running()
                && self.shared.manager.lock().is_ok_and(|manager| !manager.accounts.is_empty()));
        match (self.dialog.filter(|_| wanted && ready), &mut self.panel) {
            (Some((dialog, scale)), Some(panel)) => panel.show(&self.app, place(dialog, scale, menu), scale),
            (None, Some(panel)) => {
                panel.hide();
                if self.client.is_none() && !pinned && self.seen.elapsed() > RELEASE_AFTER {
                    self.release();
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A client's middle at `scale`, with a dialog of the given size.
    fn screen(scale: f64, dialog: (f64, f64)) -> Capture {
        let (width, height) = ((460.0 * scale) as i32, (240.0 * scale) as i32);
        let mut image = Capture { width, height, pixels: Vec::new() };
        let border = (2.0 * scale).round() as i32;
        let half = ((dialog.0 * scale / 2.0) as i32, (dialog.1 * scale / 2.0) as i32);
        for y in 0..height {
            for x in 0..width {
                let (dx, dy) = ((x - width / 2).abs(), (y - height / 2).abs());
                image.pixels.push(if dx > half.0 || dy > half.1 {
                    0x25_23_29
                } else if dx > half.0 - border || dy > half.1 - border {
                    if y > height / 2 { 0x78_5a_28 } else { 0x46_37_14 }
                } else if dx < half.0 / 2 && dy < 10 {
                    0xa0_9b_8c
                } else {
                    0x01_0a_13
                });
            }
        }
        image
    }

    #[test]
    fn finds_the_quit_dialog_at_every_client_size() {
        for scale in [0.8, 1.0, 1.25, 1.5, 2.0] {
            let dialog = find_dialog(&screen(scale, (354.0, 131.0)), scale).unwrap_or_else(|| panic!("{scale}"));
            assert!((f64::from(dialog.width) - 354.0 * scale).abs() <= 4.0, "{scale}: {dialog:?}");
            assert!((f64::from(dialog.height) - 131.0 * scale).abs() <= 4.0, "{scale}: {dialog:?}");
        }
    }

    #[test]
    fn ignores_other_sizes_and_plain_screens() {
        for size in [(240.0, 131.0), (450.0, 131.0), (354.0, 60.0), (354.0, 236.0)] {
            assert_eq!(find_dialog(&screen(1.0, size), 1.0), None, "{size:?}");
        }
        for color in [0x01_0a_13, 0x46_37_14, 0xff_ff_ff, 0] {
            let image = Capture { width: 460, height: 240, pixels: vec![color; 460 * 240] };
            assert_eq!(find_dialog(&image, 1.0), None);
        }
    }

    #[test]
    fn joins_the_dialog_and_grows_downward() {
        let dialog = Rect { x: 459, y: 293, width: 354, height: 131 };
        assert_eq!(place(dialog, 1.0, 0.0), Rect { x: 459, y: 424, width: 354, height: 50 });
        assert_eq!(place(dialog, 1.0, 180.0), Rect { x: 459, y: 424, width: 354, height: 230 });
    }

    #[test]
    fn only_the_corner_counts_as_the_close_button() {
        let client = Rect { x: 100, y: 50, width: 1280, height: 720 };
        assert!(on_close_button(client, 1.0, (1362, 63)));
        // The settings button next to it, and just outside the client.
        assert!(!on_close_button(client, 1.0, (1329, 63)));
        assert!(!on_close_button(client, 1.0, (1390, 63)));
        assert!(!on_close_button(client, 1.0, (1362, 100)));
    }

    #[test]
    fn a_failure_stays_until_it_is_closed() {
        let companion = Companion::default();
        companion.login_started();
        assert!(companion.lock().pinned);
        companion.dismiss();
        assert!(!companion.lock().pinned);
    }
}
