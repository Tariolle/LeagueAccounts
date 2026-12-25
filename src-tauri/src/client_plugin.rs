//! Serves the League client plugin: lists the accounts, and hands the one that
//! was picked to the main window, which runs the login as if it was clicked
//! there, with its progress, its confirmations and its retries.

use crate::background;
use crate::companion;
use crate::refresh::Shared;
use crate::views::{fail, fail_with, CommandResult, Key};
use leagueaccounts::client_plugin::{self as plugin, Reply, Request};
use leagueaccounts::riot_client;
use leagueaccounts::utils::sort_accounts;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

/// The plugin says hello every 30 s; a page in the background can be slower.
const ALIVE: Duration = Duration::from_secs(100);

/// Tiers without divisions.
const APEX: [&str; 3] = ["Master", "Grandmaster", "Challenger"];

/// Where the plugin was installed, and what it proves itself with.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Installed {
    plugins: PathBuf,
    token: String,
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
        if let Some(Installed { plugins, token }) = installed(&shared) {
            let _ = plugin::install(&plugins, &token);
        }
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

fn answer(app: &AppHandle, shared: &Shared, token: &str, request: Request) -> Reply {
    shared.client_plugin.with(|state| state.seen = Some(Instant::now()));
    let refuse = |status, error: &str| (status, json!({ "error": error }));
    if !companion::enabled(shared) {
        return refuse(403, "off");
    }
    match request {
        Request::Hello => (200, json!({})),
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

/// Install into the picked folder, or `None` when nothing was picked.
pub fn install(shared: &Shared, title: String) -> CommandResult<bool> {
    let Some(picked) = rfd::FileDialog::new().set_title(title).pick_folder() else { return Ok(false) };
    let plugins = plugin::plugins_folder(&picked).ok_or_else(|| fail("plugin_folder"))?;
    let token = plugin::new_token().map_err(|error| fail_with("plugin_failed", error))?;
    plugin::install(&plugins, &token).map_err(|error| fail_with("plugin_failed", error))?;
    save(shared, Some(Installed { plugins, token }))?;
    Ok(true)
}

pub fn remove(shared: &Shared) -> CommandResult<()> {
    if let Some(Installed { plugins, .. }) = installed(shared) {
        plugin::remove(&plugins).map_err(|error| fail_with("plugin_failed", error))?;
    }
    shared.client_plugin.with(|state| state.seen = None);
    save(shared, None)
}

fn save(shared: &Shared, installed: Option<Installed>) -> CommandResult<()> {
    let mut settings = shared.settings.lock().map_err(|_| fail("storage_locked"))?;
    let mut candidate = settings.clone();
    candidate.client_plugin = installed;
    candidate
        .save(shared.settings_path.as_ref())
        .map_err(|error| fail_with("save_failed", error))?;
    *settings = candidate;
    Ok(())
}
