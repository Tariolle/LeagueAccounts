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

/// The card subtracts one banked day for each full day since `read_at`.
const DAY_MS: u64 = 86_400_000;

/// How old the last-read time of an unchanged reading may get before it is
/// saved again, so the card's "read on" time stays close without a save every
/// minute.
const SEEN_REFRESH_MS: u64 = 10 * 60_000;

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
/// Only an update is saved and sent to the interface.
fn remember(app: &AppHandle, shared: &Shared, username: &str, decay: Decay) {
    let Ok(mut manager) = shared.manager.lock() else { return };
    let Some(index) = signed_in_account(&manager.accounts, username) else { return };
    let account = &mut manager.accounts[index];
    // A rank that cannot decay (below Diamond) clears an earlier reading.
    let decay = decay.applies().then_some(decay);
    let Some(decay) = updated(account.decay, decay) else { return };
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

/// What to store once the client reported `read`, or `None` when the stored
/// reading needs no update.
///
/// Unchanged banked days keep the stored `read_at`, so the countdown starts
/// from when the bank last changed rather than restarting every minute. That
/// is only an approximation of Riot's nightly check: a change is often a game
/// played during the day. Once a full day has passed, the card would subtract
/// a day the client still reports (a game banked it back), so the countdown
/// restarts from this reading and the card shows what the client says.
fn updated(stored: Option<Decay>, read: Option<Decay>) -> Option<Option<Decay>> {
    match (stored, read) {
        (Some(stored), Some(read)) if stored.same_days(&read) => {
            if read.seen_at.saturating_sub(stored.read_at) >= DAY_MS {
                Some(Some(read))
            } else if read.seen_at.saturating_sub(stored.seen_at) >= SEEN_REFRESH_MS {
                Some(Some(Decay { read_at: stored.read_at, ..read }))
            } else {
                None
            }
        }
        (None, None) => None,
        (_, read) => Some(read),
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

    fn decay(read_at: u64, seen_at: u64, solo: Option<u32>, flex: Option<u32>) -> Option<Decay> {
        Some(Decay { read_at, seen_at, solo, flex })
    }

    #[test]
    fn a_change_in_banked_days_restarts_the_countdown() {
        let stored = decay(1_000, 1_000, Some(9), None);
        assert_eq!(updated(stored, decay(2_000, 2_000, Some(8), None)), Some(decay(2_000, 2_000, Some(8), None)));
        assert_eq!(updated(stored, decay(2_000, 2_000, Some(9), Some(14))), Some(decay(2_000, 2_000, Some(9), Some(14))));
        // Reaching Diamond starts a reading; dropping below it clears one.
        assert_eq!(updated(None, decay(2_000, 2_000, Some(28), None)), Some(decay(2_000, 2_000, Some(28), None)));
        assert_eq!(updated(stored, None), Some(None));
        assert_eq!(updated(None, None), None);
    }

    #[test]
    fn unchanged_days_keep_the_countdown_start_for_up_to_a_day() {
        let stored = decay(1_000, 1_000, Some(9), None);
        let at = |now| decay(now, now, Some(9), None);
        // Read again a minute later: nothing to save.
        assert_eq!(updated(stored, at(1_000 + 60_000)), None);
        // Read again later that day: only the last-read time moves.
        let later = 1_000 + SEEN_REFRESH_MS;
        assert_eq!(updated(stored, at(later)), Some(decay(1_000, later, Some(9), None)));
        // A day on, the client still reports 9 (a game banked back the night's
        // day): the card must show 9, not 8, so the countdown restarts.
        let next_day = 1_000 + DAY_MS;
        assert_eq!(updated(stored, at(next_day)), Some(at(next_day)));
        // A reading saved before `seen_at` existed gets one.
        let old = decay(1_000, 0, Some(9), None);
        assert_eq!(updated(old, at(later)), Some(decay(1_000, later, Some(9), None)));
    }
}
