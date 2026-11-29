//! Rank decay: the banked days a League client reports for the account signed
//! in to it, kept with that account so its card can count them down.
//!
//! Riot reports decay only to the signed-in player's own client: OP.GG and
//! Riot's public API do not have it. So the app cannot look it up for every
//! account the way it refreshes ranks; it reads it whenever a client is open.

use crate::refresh::Shared;
use crate::views::account_view;
use leagueaccounts::models::{Account, Decay};
use leagueaccounts::riot_client;
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

/// How often an open League client is asked about decay. Each ranked game
/// banks more days, so a count read when the client opened goes stale while the
/// player keeps playing. Without a client, a check is one process listing.
const WATCH_INTERVAL: Duration = Duration::from_secs(60);

/// Keep the decay of whichever account a League client is signed in to up to
/// date, whether or not that sign-in went through the app.
pub fn spawn_watcher(app: AppHandle, shared: Arc<Shared>) {
    thread::spawn(move || loop {
        thread::sleep(WATCH_INTERVAL);
        if !riot_client::game_client_running() {
            continue;
        }
        if let Some((username, decay)) = riot_client::signed_in_decay() {
            remember(&app, &shared, &username, decay);
        }
    });
}

/// Store what the client reported for the account signed in as `username`.
/// Only a change is saved and sent to the interface.
fn remember(app: &AppHandle, shared: &Shared, username: &str, decay: Decay) {
    let Ok(mut manager) = shared.manager.lock() else { return };
    let Some(index) = signed_in_account(&manager.accounts, username) else { return };
    let account = &mut manager.accounts[index];
    // A rank that cannot decay (below Diamond) clears an earlier reading.
    let decay = decay.applies().then_some(decay);
    if !changed(account.decay, decay) {
        return;
    }
    account.decay = decay;
    let view = account_view(account);
    // A failed save is logged by the manager; the next change retries it.
    let _ = manager.save_accounts();
    drop(manager);
    let _ = app.emit("account-update", view);
}

/// The saved account a client signed in as `username` belongs to. A login
/// saved under two regions is skipped: the client's answer does not say which
/// of the two is playing.
fn signed_in_account(accounts: &[Account], username: &str) -> Option<usize> {
    let mut found = accounts
        .iter()
        .enumerate()
        .filter(|(_, account)| account.account_id.eq_ignore_ascii_case(username))
        .map(|(index, _)| index);
    match (found.next(), found.next()) {
        (Some(index), None) => Some(index),
        _ => None,
    }
}

/// Whether a reading differs from what is stored. Unchanged banked days keep
/// the stored `read_at`: the countdown starts from when the bank last changed,
/// which stays close to when Riot's daily decay check runs.
fn changed(stored: Option<Decay>, read: Option<Decay>) -> bool {
    match (stored, read) {
        (Some(stored), Some(read)) => !stored.same_days(&read),
        (stored, read) => stored.is_some() != read.is_some(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account(account_id: &str, region: &str) -> Account {
        Account {
            account_id: account_id.into(),
            region: region.into(),
            ..Account::default()
        }
    }

    #[test]
    fn decay_belongs_to_the_one_account_signed_in() {
        let accounts = [account("main", "euw"), account("Smurf", "euw"), account("twice", "euw"), account("twice", "na")];
        // Riot usernames are not case-sensitive.
        assert_eq!(signed_in_account(&accounts, "smurf"), Some(1));
        assert_eq!(signed_in_account(&accounts, "MAIN"), Some(0));
        assert_eq!(signed_in_account(&accounts, "someone-else"), None);
        // The same login saved for two regions: the client does not say which.
        assert_eq!(signed_in_account(&accounts, "twice"), None);
    }

    #[test]
    fn only_a_change_in_banked_days_is_saved() {
        let decay = |read_at, solo, flex| Some(Decay { read_at, solo, flex });
        // A later reading of the same days keeps the earlier countdown start.
        assert!(!changed(decay(1, Some(9), None), decay(2, Some(9), None)));
        assert!(changed(decay(1, Some(9), None), decay(2, Some(8), None)));
        assert!(changed(decay(1, Some(9), None), decay(2, Some(9), Some(14))));
        // Reaching Diamond starts a reading; dropping below it clears one.
        assert!(changed(None, decay(2, Some(28), None)));
        assert!(changed(decay(1, Some(3), None), None));
        assert!(!changed(None, None));
    }
}
