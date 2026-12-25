//! Serves the League client plugin: lists the accounts, and hands the one that
//! was picked to the main window, which runs the login as if it was clicked
//! there, with its progress, its confirmations and its retries.

use crate::background;
use crate::companion;
use crate::pengu;
use crate::refresh::{Settings, Shared};
use crate::views::{fail, fail_with, AppError, CommandResult, Key};
use leagueaccounts::client_plugin::{self as plugin, Reply, Request};
use leagueaccounts::logging::{self, Event, Reason};
use leagueaccounts::pengu::Active;
use leagueaccounts::riot_client;
use leagueaccounts::utils::{app_data_dir, sort_accounts};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

/// The plugin asks for the accounts every 30 s; a page in the background can be slower.
const ALIVE: Duration = Duration::from_secs(100);

/// More than the 30 s between two questions of the plugin.
const CATCH_UP: Duration = Duration::from_secs(40);

/// Tiers without divisions.
const APEX: [&str; 3] = ["Master", "Grandmaster", "Challenger"];

/// Where the plugin was installed, and what it proves itself with.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Installed {
    plugins: PathBuf,
    token: String,
    /// Loaded by the core this app brought, not by the user's Pengu Loader.
    #[serde(default)]
    own: bool,
}

#[derive(Default)]
pub struct ClientPlugin(Mutex<State>);

#[derive(Default)]
struct State {
    seen: Option<Instant>,
    /// The plugin's texts and the tier names, in the interface language. The
    /// web interface owns the dictionaries and sends these.
    labels: HashMap<String, String>,
}

impl ClientPlugin {
    fn with<T>(&self, change: impl FnOnce(&mut State) -> T) -> T {
        change(&mut self.0.lock().unwrap_or_else(|error| error.into_inner()))
    }

    /// The open client has its own button.
    pub fn is_alive(&self) -> bool {
        self.with(|state| state.seen.is_some_and(|at| at.elapsed() < ALIVE))
    }

    pub fn set_labels(&self, labels: HashMap<String, String>) {
        self.with(|state| state.labels = labels);
    }
}

fn installed(shared: &Shared) -> Option<Installed> {
    shared.settings.lock().ok()?.client_plugin.clone()
}

pub fn spawn(app: AppHandle, shared: Arc<Shared>) {
    thread::spawn(move || {
        // The script follows the app's version. The folder may be gone.
        if let Some(Installed { plugins, token, own }) = installed(&shared) {
            if own {
                let _ = std::fs::create_dir_all(&plugins);
            }
            let _ = plugin::install(&plugins, &token, own);
        }
        resume(&shared);
        log(match status(&shared) {
            Status::Off => Event::ClientButtonOff,
            Status::On => Event::ClientButtonOn,
            Status::Broken => Event::ClientButtonBroken,
        });
        let Ok(listener) = plugin::listen() else { return };
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else {
                thread::sleep(Duration::from_millis(100));
                continue;
            };
            let (app, shared) = (app.clone(), Arc::clone(&shared));
            thread::spawn(move || {
                let token = installed(&shared).map(|installed| installed.token);
                let _ = plugin::serve(&mut stream, token.as_deref(), |request| {
                    answer(&app, &shared, token.as_deref().unwrap_or_default(), request)
                });
            });
        }
    });
}

/// Our core works only while this app runs. An open client started without it.
fn resume(shared: &Arc<Shared>) {
    let Some(loader) = own_loader(shared).filter(|_| status(shared) == Status::On) else { return };
    let was_on = pengu::is_on(&loader);
    if pengu::switch_on(&loader).is_err() {
        return log(Event::ClientButtonFailed);
    }
    let clients = riot_client::league_client_ids();
    if was_on || clients.is_empty() {
        return;
    }
    let shared = Arc::clone(shared);
    thread::spawn(move || loop {
        // Long enough for a button that is already there to be heard: this app
        // may only have been restarted.
        thread::sleep(CATCH_UP);
        if shared.client_plugin.is_alive()
            || riot_client::league_client_ids() != clients
            || own_loader(&shared).is_none_or(|loader| !pengu::is_on(&loader))
        {
            return;
        }
        if !shared.login.is_running() && riot_client::reload_league_interface() {
            return;
        }
    });
}

/// This app is closing: the next client starts without the button.
pub fn pause(shared: &Shared) {
    if let Some(loader) = own_loader(shared) {
        let _ = pengu::switch_off(&loader);
    }
}

/// The folder our own core loads from.
fn own_loader(shared: &Shared) -> Option<PathBuf> {
    let installed = installed(shared).filter(|installed| installed.own)?;
    own_folder().ok().filter(|folder| installed.plugins.starts_with(folder))
}

fn answer(app: &AppHandle, shared: &Shared, token: &str, request: Request) -> Reply {
    if !shared.client_plugin.is_alive() {
        log(Event::ClientButtonLoaded);
    }
    shared.client_plugin.with(|state| state.seen = Some(Instant::now()));
    let refuse = |status, error: &str| (status, json!({ "error": error }));
    if !companion::enabled(shared) {
        return refuse(403, "off");
    }
    match request {
        Request::Accounts { current } => {
            let labels = shared.client_plugin.with(|state| state.labels.clone());
            if labels.is_empty() {
                return refuse(503, "starting");
            }
            let Ok(mut accounts) = shared.manager.lock().map(|manager| manager.accounts.clone()) else {
                return refuse(500, "failed");
            };
            sort_accounts(&mut accounts);
            let accounts: Vec<_> = accounts
                .iter()
                .filter(|account| !account.account_id.eq_ignore_ascii_case(current.trim()))
                .map(|account| {
                    let tier = labels.get(&account.tier).unwrap_or(&account.tier);
                    let division = if APEX.contains(&account.tier.as_str()) { "" } else { &account.division };
                    let rank = format!("{tier} {division}");
                    json!({
                        "id": plugin::account_ref(token, &account.region, &account.account_id),
                        "name": if account.name.is_empty() { &account.account_id } else { &account.name },
                        "rank": rank.trim(),
                        "tier": account.tier.to_ascii_lowercase(),
                    })
                })
                .collect();
            (200, json!({ "accounts": accounts, "labels": labels }))
        }
        Request::Switch { account } => {
            let key = shared.manager.lock().ok().and_then(|manager| {
                manager
                    .accounts
                    .iter()
                    .find(|entry| plugin::account_ref(token, &entry.region, &entry.account_id) == account)
                    .map(Key::from)
            });
            let Some(key) = key else { return refuse(404, "failed") };
            if shared.login.is_running() {
                return refuse(409, "busy");
            }
            // Picking an account closes the client, which must not end a match.
            if riot_client::committed_to_match() {
                return refuse(409, "inMatch");
            }
            background::show_main(app);
            match app.emit_to("main", "client-switch", key) {
                Ok(()) => (200, json!({})),
                Err(_) => refuse(500, "failed"),
            }
        }
    }
}

/// Whether the open client was reloaded, so that the change shows at once.
/// `None`: Windows' question was refused and nothing changed.
pub type Changed = Option<bool>;

/// Put the button in the client.
pub fn enable(app: &AppHandle, shared: &Shared) -> CommandResult<Changed> {
    let result = turn_on(app, shared);
    log(match result {
        Ok(Some(_)) => Event::ClientButtonOn,
        Ok(None) => Event::ClientButtonRefused,
        Err(_) => Event::ClientButtonFailed,
    });
    result
}

fn log(event: Event) {
    logging::record(event, Reason::None);
}

fn turn_on(app: &AppHandle, shared: &Shared) -> CommandResult<Changed> {
    let before = installed(shared);
    let token = match &before {
        Some(installed) => installed.token.clone(),
        None => plugin::new_token().map_err(failed)?,
    };
    let (plugins, own) = match (pengu::active().map_err(failed)?, pengu::rose_plugins()) {
        (Active::Nothing, Some(plugins)) => (plugins, false),
        // The user's Pengu Loader or Rose stays as it is, and loads one more plugin.
        (Active::Pengu(folder), _) => (leagueaccounts::pengu::plugins_of(&folder), false),
        (Active::Other, _) => return Err(fail("plugin_conflict")),
        (Active::Nothing | Active::Own, _) if !pengu::compatible() => return Err(fail("plugin_incompatible")),
        (Active::Nothing | Active::Own, _) => {
            let folder = own_folder().map_err(failed)?;
            (leagueaccounts::pengu::write_loader_folder(&folder).map_err(failed)?, true)
        },
    };
    std::fs::create_dir_all(&plugins).map_err(failed)?;
    plugin::install(&plugins, &token, own).map_err(failed)?;
    if let Some(before) = before.filter(|before| before.plugins != plugins) {
        let _ = plugin::remove(&before.plugins);
    }
    // Saved first: from the moment it is active, the button can be removed.
    save(shared, Some(Installed { plugins: plugins.clone(), token, own }))?;
    if own {
        let done = pengu::enable(main_window(app)).map_err(failed);
        if !matches!(done, Ok(true)) && !matches!(pengu::active(), Ok(Active::Own)) {
            let _ = plugin::remove(&plugins);
            save(shared, None)?;
        }
        if !done? {
            return Ok(None);
        }
        pengu::switch_on(&own_folder().map_err(failed)?).map_err(failed)?;
    }
    Ok(Some(riot_client::reload_league_interface()))
}

/// Take everything out again.
pub fn remove(app: &AppHandle, shared: &Shared) -> CommandResult<Changed> {
    let active = pengu::active().map_err(failed)?;
    if (active == Active::Own || pengu::present()) && !pengu::disable(main_window(app)).map_err(failed)? {
        return Ok(None);
    }
    if let Some(Installed { plugins, own, .. }) = installed(shared) {
        plugin::remove(&plugins).map_err(failed)?;
        if own {
            // Where an earlier test version kept it.
            let _ = std::fs::remove_dir(&plugins);
            let folder = own_folder().map_err(failed)?;
            let _ = pengu::forget(&folder);
            leagueaccounts::pengu::remove_loader_folder(&folder);
        }
    }
    shared.client_plugin.with(|state| state.seen = None);
    save(shared, None)?;
    Ok(Some(riot_client::reload_league_interface()))
}

fn failed(error: std::io::Error) -> AppError {
    fail_with("plugin_failed", error)
}

fn own_folder() -> std::io::Result<PathBuf> {
    Ok(app_data_dir()?.join("client-button"))
}

/// Windows' question opens over this window.
fn main_window(app: &AppHandle) -> isize {
    app.get_webview_window("main").and_then(|window| window.hwnd().ok()).map_or(0, |window| window.0 as isize)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Off,
    On,
    /// Ours is active but damaged, or older than the client: League may not
    /// open, or shows an error when it does, until it is removed.
    Broken,
}

pub fn status(shared: &Shared) -> Status {
    let installed = installed(shared);
    match pengu::active() {
        // Turning it on again brings the core that follows this app.
        Ok(Active::Own) if pengu::outdated() => Status::Off,
        Ok(Active::Own) if !pengu::intact() || !pengu::compatible() => Status::Broken,
        Ok(Active::Own) if installed.as_ref().is_some_and(|installed| installed.own) => Status::On,
        Ok(Active::Pengu(_)) if installed.as_ref().is_some_and(|installed| !installed.own) => Status::On,
        // Rose turns itself on only while it runs.
        Ok(Active::Nothing) if installed.is_some_and(|installed| !installed.own) && pengu::rose_plugins().is_some() => {
            Status::On
        }
        _ => Status::Off,
    }
}

/// The offer to turn it on was declined, and is not made again.
pub fn declined(shared: &Shared) -> CommandResult<()> {
    change_settings(shared, |settings| settings.client_button_declined = true)
}

fn save(shared: &Shared, installed: Option<Installed>) -> CommandResult<()> {
    change_settings(shared, |settings| settings.client_plugin = installed)
}

fn change_settings(shared: &Shared, change: impl FnOnce(&mut Settings)) -> CommandResult<()> {
    let mut settings = shared.settings.lock().map_err(|_| fail("storage_locked"))?;
    let mut candidate = settings.clone();
    change(&mut candidate);
    candidate
        .save(shared.settings_path.as_ref())
        .map_err(|error| fail_with("save_failed", error))?;
    *settings = candidate;
    Ok(())
}
