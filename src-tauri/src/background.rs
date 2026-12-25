//! Running out of sight: the notification area icon, and hiding the main
//! window behind it instead of leaving a taskbar button around.

use crate::companion;
use crate::refresh::Shared;
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{plugin::TauriPlugin, AppHandle, Manager, RunEvent, WindowEvent, Wry};

const TRAY_ID: &str = "main";
const OPEN: &str = "open";
const QUIT: &str = "quit";

/// "Open" and "Quit" in the interface language. The menu is native, so it
/// cannot use the web interface's dictionaries.
fn labels(language: &str) -> (&'static str, &'static str) {
    match language {
        "fr" => ("Ouvrir League Accounts", "Quitter"),
        "de" => ("League Accounts öffnen", "Beenden"),
        "es" => ("Abrir League Accounts", "Salir"),
        "pt" => ("Abrir League Accounts", "Sair"),
        "tr" => ("League Accounts'u aç", "Çıkış"),
        "zh" => ("打开 League Accounts", "退出"),
        "zhTw" => ("開啟 League Accounts", "結束"),
        _ => ("Open League Accounts", "Quit"),
    }
}

fn menu(app: &AppHandle, language: &str) -> tauri::Result<Menu<Wry>> {
    let (open, quit) = labels(language);
    Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, OPEN, open, true, None::<&str>)?,
            &MenuItem::with_id(app, QUIT, quit, true, None::<&str>)?,
        ],
    )
}

pub fn create_tray(app: &AppHandle, language: &str) -> tauri::Result<()> {
    let mut tray = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("League Accounts")
        .menu(&menu(app, language)?)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            OPEN => show_main(app),
            // Goes through the deferred exit, which waits for running work.
            QUIT => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app).map(|_| ())
}

pub fn set_tray_language(app: &AppHandle, language: &str) {
    if let (Some(tray), Ok(menu)) = (app.tray_by_id(TRAY_ID), menu(app, language)) {
        let _ = tray.set_menu(Some(menu));
    }
}

pub fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Leave the screen and the taskbar. Without a tray icon to come back from,
/// the window is only minimized.
pub fn hide_main(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else { return };
    if app.tray_by_id(TRAY_ID).is_some() {
        let _ = window.hide();
    } else {
        let _ = window.show();
        let _ = window.minimize();
    }
}

/// Closing the main window keeps the app in the notification area while the
/// switch panel is on, since that needs the app running. Otherwise it quits,
/// even if the panel's own window still exists.
pub fn plugin(shared: Arc<Shared>) -> TauriPlugin<Wry> {
    tauri::plugin::Builder::new("background")
        .on_event(move |app, event| {
            let RunEvent::WindowEvent {
                label,
                event: WindowEvent::CloseRequested { api, .. },
                ..
            } = event
            else {
                return;
            };
            if label != "main" {
                return;
            }
            api.prevent_close();
            if companion::enabled(&shared) && app.tray_by_id(TRAY_ID).is_some() {
                hide_main(app);
            } else {
                app.exit(0);
            }
        })
        .build()
}
