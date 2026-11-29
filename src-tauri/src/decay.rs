//! Rank decay: the banked days a League client reports for the account signed
//! in to it, kept with that account so its card can count them down.
//!
//! Riot reports decay only to the signed-in player's own client: OP.GG and
//! Riot's public API do not have it. So the app cannot look it up for every
//! account the way it refreshes ranks; it reads it whenever a client is open.

use crate::refresh::Shared;
use crate::views::account_view;
use leagueaccounts::models::{Account, Decay};
use leagueaccounts::riot_client::{self, DecayReading};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

/// How often an open League client is asked about decay. Each ranked game
/// banks more days, so a count read when the client opened goes stale while the
/// player keeps playing. Without a client, a check is one process listing.
const WATCH_INTERVAL: Duration = Duration::from_secs(60);

/// How old the last-read time of an unchanged reading may get before it is
/// saved again, so the card's "read on" time stays close without a save every
/// minute.
const SEEN_REFRESH_MS: u64 = 10 * 60_000;

/// How long a client must keep listing queues without a tier before the
/// account counts as unranked and its reading is cleared. A client that has
/// just started can list its queues before their tiers.
const NO_TIER_CONFIRM: Duration = Duration::from_secs(5 * 60);

/// Keep the decay of whichever account a League client is signed in to up to
/// date, whether or not that sign-in went through the app.
pub fn spawn_watcher(app: AppHandle, shared: Arc<Shared>) {
    thread::spawn(move || {
        let mut no_tier = NoTier::default();
        loop {
            thread::sleep(WATCH_INTERVAL);
            if shared.login.is_exiting() {
                break;
            }
            let Some((username, reading)) = riot_client::signed_in_decay() else {
                no_tier = NoTier::default();
                continue;
            };
            let decay = match reading {
                DecayReading::Ranked(decay) => {
                    no_tier = NoTier::default();
                    // A rank that cannot decay (below Diamond) clears an earlier reading.
                    decay.applies().then_some(decay)
                }
                DecayReading::NoTier if no_tier.confirmed(&username, Instant::now()) => None,
                DecayReading::NoTier => continue,
            };
            remember(&app, &shared, &username, decay);
        }
    });
}

/// Since when the client signed in as one account has listed its queues
/// without any tier.
#[derive(Default)]
struct NoTier(Option<(String, Instant)>);

impl NoTier {
    /// Whether answers without a tier for `username` have lasted long enough
    /// to mean the account is unranked rather than still loading.
    fn confirmed(&mut self, username: &str, now: Instant) -> bool {
        match &self.0 {
            Some((name, since)) if name.eq_ignore_ascii_case(username) => {
                now.duration_since(*since) >= NO_TIER_CONFIRM
            }
            _ => {
                self.0 = Some((username.to_owned(), now));
                false
            }
        }
    }
}

/// Store what the client reported for the account signed in as `username`.
/// Only an update is saved and sent to the interface, and nothing once the
/// app has started to exit.
fn remember(app: &AppHandle, shared: &Shared, username: &str, decay: Option<Decay>) {
    // Admitted like a refresh, so an exit or an update install waits for the save.
    let Some(_guard) = shared.login.try_start_refresh(false) else { return };
    let Ok(mut manager) = shared.manager.lock() else { return };
    let Some(index) = signed_in_account(&manager.accounts, username) else { return };
    let account = &mut manager.accounts[index];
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
/// from when the bank last changed rather than restarting every minute. A
/// ranked game played since restarts it even when the count is the same (the
/// game banked back the day the night took). Without a game, an unchanged
/// count a day later is not trusted over the card's countdown: a client left
/// open may keep answering with the count it loaded.
fn updated(stored: Option<Decay>, read: Option<Decay>) -> Option<Option<Decay>> {
    match (stored, read) {
        (Some(stored), Some(read)) if stored.same_days(&read) && !stored.games_played_before(&read) => {
            (read.seen_at.saturating_sub(stored.seen_at) >= SEEN_REFRESH_MS)
                .then_some(Some(Decay { read_at: stored.read_at, ..read }))
        }
        (None, None) => None,
        (_, read) => Some(read),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY_MS: u64 = 86_400_000;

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
        Some(Decay { read_at, seen_at, solo, flex, flex_decay_limit: None, games: Some(40) })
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
    fn unchanged_days_keep_the_countdown_start_until_a_game_is_played() {
        let stored = decay(1_000, 1_000, Some(9), None);
        let at = |now| decay(now, now, Some(9), None);
        // Read again a minute later: nothing to save.
        assert_eq!(updated(stored, at(1_000 + 60_000)), None);
        // Read again later that day: only the last-read time moves.
        let later = 1_000 + SEEN_REFRESH_MS;
        assert_eq!(updated(stored, at(later)), Some(decay(1_000, later, Some(9), None)));
        // Days later with no game, a client left open may still answer with
        // the count it loaded: the countdown keeps its start, so the card goes
        // on counting down.
        let days_later = 1_000 + 3 * DAY_MS;
        assert_eq!(updated(stored, at(days_later)), Some(decay(1_000, days_later, Some(9), None)));
        // A game banked back the night's day: same count, new start.
        let played = Some(Decay { games: Some(41), ..at(1_000 + DAY_MS).unwrap() });
        assert_eq!(updated(stored, played), Some(played));
        // A reading saved before `seen_at` and `games` existed gets them, and
        // an unknown game count is not taken as a game.
        let old = Some(Decay { seen_at: 0, games: None, ..stored.unwrap() });
        assert_eq!(updated(old, at(later)), Some(decay(1_000, later, Some(9), None)));
        assert_eq!(updated(old, at(days_later)), Some(decay(1_000, days_later, Some(9), None)));
    }

    #[test]
    fn queues_without_a_tier_clear_a_reading_only_once_they_last() {
        let start = Instant::now();
        let mut no_tier = NoTier::default();
        // A client that has just started: not unranked yet.
        assert!(!no_tier.confirmed("main", start));
        assert!(!no_tier.confirmed("MAIN", start + NO_TIER_CONFIRM / 2));
        assert!(no_tier.confirmed("main", start + NO_TIER_CONFIRM));
        // Another account signed in: it waits on its own.
        assert!(!no_tier.confirmed("smurf", start + NO_TIER_CONFIRM));
        assert!(no_tier.confirmed("smurf", start + 2 * NO_TIER_CONFIRM));
    }
}
