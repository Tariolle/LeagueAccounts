//! Rank decay: the banked days a League client reports for the account signed
//! in to it, kept with that account so its card can count them down.
//!
//! Riot reports decay only to the signed-in player's own client: OP.GG and
//! Riot's public API do not have it. So the app cannot look it up for every
//! account the way it refreshes ranks; it reads it whenever a client is open.
//!
//! The same watcher keeps the phone verification status up to date, which the
//! Riot Client reports for its signed-in account even without a League client.

use crate::refresh::Shared;
use crate::views::account_view;
use leagueaccounts::models::{Account, AccountKey, Decay, DecayObservation};
use leagueaccounts::riot_client::{self, DecayReading, QueueDecay, RankedDecayReading};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

/// How often the open clients are asked about phone verification and decay.
/// Each ranked game banks more days, so a count read when the client opened goes
/// stale while the player keeps playing.
///
/// A check first reads the Riot Client's lockfile and, when that client is
/// running, sends it up to two local requests (session, then userinfo). A slow
/// Riot Client delays the decay reading by their timeouts. Without a League
/// client, the decay reading is one process listing.
const WATCH_INTERVAL: Duration = Duration::from_secs(60);

/// How old the last-read time of an unchanged reading may get before it is
/// saved again, so the card's "read on" time stays close without a save every
/// minute.
const SEEN_REFRESH_MS: u64 = 10 * 60_000;

/// How long a client must keep listing queues without a tier before the
/// account counts as unranked and its reading is cleared. A client that has
/// just started can list its queues before their tiers.
const NO_TIER_CONFIRM: Duration = Duration::from_secs(5 * 60);

/// Keep the phone verification status of whichever account the Riot Client is
/// signed in to, and the decay of the one a League client is signed in to, up
/// to date, whether or not that sign-in went through the app.
pub fn spawn_watcher(app: AppHandle, shared: Arc<Shared>) {
    thread::spawn(move || {
        let mut no_tier = NoTier::default();
        loop {
            thread::sleep(WATCH_INTERVAL);
            if shared.login.is_exiting() {
                break;
            }
            if let Some((username, verified)) = riot_client::signed_in_phone_verified() {
                remember_phone(&app, &shared, &username, verified);
            }
            let Some((username, reading)) = riot_client::signed_in_decay() else {
                no_tier = NoTier::default();
                continue;
            };
            let decay = match reading {
                DecayReading::Ranked(decay) => {
                    no_tier = NoTier::default();
                    Some(decay)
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

/// Store the phone verification status the Riot Client reported for the
/// account signed in as `username`. Only an update is saved and sent to the
/// interface, and nothing once the app has started to exit.
fn remember_phone(app: &AppHandle, shared: &Shared, username: &str, verified: bool) {
    // Admitted like a refresh, so an exit or an update install waits for the save.
    let Some(_guard) = shared.login.try_start_refresh(false) else { return };
    let Ok(mut manager) = shared.manager.lock() else { return };
    let changed = set_phone_verified(&mut manager.accounts, username, verified);
    if changed.is_empty() {
        return;
    }
    let views: Vec<_> = changed.iter().filter_map(|key| manager.account(key)).map(account_view).collect();
    // A failed save is logged by the manager; the next change retries it.
    let _ = manager.save_accounts();
    drop(manager);
    for view in views {
        let _ = app.emit("account-update", view);
    }
}

/// Set the phone verification status of every saved account that signs in as
/// `username`, and return the ones it changed. Unlike decay, the phone number
/// belongs to the Riot account, so a login saved under two regions shares it.
pub fn set_phone_verified(accounts: &mut [Account], username: &str, verified: bool) -> Vec<AccountKey> {
    accounts
        .iter_mut()
        .filter(|account| account.account_id.eq_ignore_ascii_case(username))
        .filter(|account| account.phone_verified != Some(verified))
        .map(|account| {
            account.phone_verified = Some(verified);
            account.key()
        })
        .collect()
}

/// Store what the client reported for the account signed in as `username`.
/// Only an update is saved and sent to the interface, and nothing once the
/// app has started to exit.
fn remember(app: &AppHandle, shared: &Shared, username: &str, decay: Option<RankedDecayReading>) {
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
fn updated(stored: Option<Decay>, read: Option<RankedDecayReading>) -> Option<Option<Decay>> {
    let next = read.and_then(|read| {
        let solo = update_queue(
            stored.and_then(|decay| Some((decay.solo?, decay.observation))),
            read.solo,
            read.observation,
        );
        let flex = update_queue(
            stored.and_then(|decay| Some((decay.flex?, decay.flex_observation()))),
            read.flex,
            read.observation,
        );
        let observation = solo.or(flex)?.1;
        Some(Decay {
            observation,
            solo: solo.map(|(days, _)| days),
            flex: flex.map(|(days, _)| days),
            flex_decay_limit: if read.flex == QueueDecay::Unavailable {
                stored.and_then(|decay| decay.flex_decay_limit)
            } else {
                read.flex_decay_limit
            },
            flex_observation: flex.map(|(_, flex)| flex).filter(|flex| *flex != observation),
        })
    });
    (next != stored).then_some(next)
}

/// Keep counting down from the last change in banked days, or from the last
/// game if it banked back the day that elapsed. An unavailable queue keeps its
/// entire previous observation and a queue that cannot decay is cleared.
fn update_queue(
    stored: Option<(u32, DecayObservation)>,
    days: QueueDecay,
    read: DecayObservation,
) -> Option<(u32, DecayObservation)> {
    let days = match days {
        QueueDecay::Unavailable => return stored,
        QueueDecay::NoDecay => return None,
        QueueDecay::Banked(days) => days,
    };
    if let Some((previous_days, previous)) = stored {
        if days == previous_days && !previous.games_played_before(read) {
            let observation = if read.seen_at.saturating_sub(previous.seen_at) >= SEEN_REFRESH_MS {
                DecayObservation { read_at: previous.read_at, ..read }
            } else {
                previous
            };
            return Some((days, observation));
        }
    }
    Some((days, read))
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

    #[test]
    fn phone_verification_is_shared_by_every_region_of_a_login() {
        let mut accounts = [account("Twice", "euw"), account("other", "euw"), account("twice", "na")];
        let status = |accounts: &[Account]| accounts.iter().map(|account| account.phone_verified).collect::<Vec<_>>();

        let changed = set_phone_verified(&mut accounts, "twice", true);
        assert_eq!(changed, [accounts[0].key(), accounts[2].key()]);
        assert_eq!(status(&accounts), [Some(true), None, Some(true)]);
        // Nothing new to save.
        assert!(set_phone_verified(&mut accounts, "TWICE", true).is_empty());
        // Only the entry that is out of date changes.
        accounts[0].phone_verified = Some(false);
        assert_eq!(set_phone_verified(&mut accounts, "twice", false), [accounts[2].key()]);
        assert_eq!(status(&accounts), [Some(false), None, Some(false)]);
        assert!(set_phone_verified(&mut accounts, "someone-else", true).is_empty());
    }

    fn decay(read_at: u64, seen_at: u64, solo: Option<u32>, flex: Option<u32>) -> Option<Decay> {
        Some(Decay {
            observation: DecayObservation { read_at, seen_at, games: Some(40) },
            solo,
            flex,
            flex_decay_limit: None,
            flex_observation: None,
        })
    }

    fn reading(now: u64, solo: QueueDecay, flex: QueueDecay) -> RankedDecayReading {
        RankedDecayReading {
            observation: DecayObservation { read_at: now, seen_at: now, games: Some(40) },
            solo,
            flex,
            flex_decay_limit: None,
        }
    }

    #[test]
    fn a_change_in_banked_days_restarts_the_countdown() {
        use QueueDecay::{Banked, NoDecay};

        let stored = decay(1_000, 1_000, Some(9), None);
        assert_eq!(updated(stored, Some(reading(2_000, Banked(8), NoDecay))), Some(decay(2_000, 2_000, Some(8), None)));
        let both = reading(2_000, Banked(9), Banked(14));
        assert_eq!(updated(stored, Some(both)), Some(Some(Decay {
            flex_observation: Some(both.observation),
            ..decay(1_000, 1_000, Some(9), Some(14)).unwrap()
        })));
        // Reaching Diamond starts a reading; dropping below it clears one.
        assert_eq!(updated(None, Some(reading(2_000, Banked(28), NoDecay))), Some(decay(2_000, 2_000, Some(28), None)));
        assert_eq!(updated(stored, Some(reading(2_000, NoDecay, NoDecay))), Some(None));
        assert_eq!(updated(stored, None), Some(None));
        assert_eq!(updated(None, None), None);
    }

    #[test]
    fn unchanged_days_keep_the_countdown_start_until_a_game_is_played() {
        let stored = decay(1_000, 1_000, Some(9), None);
        let at = |now| Some(reading(now, QueueDecay::Banked(9), QueueDecay::NoDecay));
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
        let mut played = at(1_000 + DAY_MS).unwrap();
        played.observation.games = Some(41);
        let reset = Some(Decay { observation: played.observation, ..stored.unwrap() });
        assert_eq!(updated(stored, Some(played)), Some(reset));
        // A reading saved before `seen_at` and `games` existed gets them, and
        // an unknown game count is not taken as a game.
        let old = Some(Decay {
            observation: DecayObservation { read_at: 1_000, seen_at: 0, games: None },
            ..stored.unwrap()
        });
        assert_eq!(updated(old, at(later)), Some(decay(1_000, later, Some(9), None)));
        assert_eq!(updated(old, at(days_later)), Some(decay(1_000, days_later, Some(9), None)));
    }

    #[test]
    fn partial_readings_update_only_the_queue_with_a_count() {
        use QueueDecay::{Banked, Unavailable};

        let stored = Decay {
            flex_decay_limit: Some(5),
            ..decay(1_000, 1_000, Some(9), Some(1)).unwrap()
        };
        let now = 1_000 + DAY_MS;
        let solo = reading(now, Banked(9), Unavailable);
        let next = updated(Some(stored), Some(solo)).flatten().unwrap();
        assert_eq!(next.solo, Some(9));
        assert_eq!((next.observation.read_at, next.observation.seen_at), (1_000, now));
        assert_eq!((next.flex, next.flex_decay_limit), (Some(1), Some(5)));
        assert_eq!(next.flex_observation(), stored.observation);

        let flex = reading(now + DAY_MS, Unavailable, Banked(7));
        let next = updated(Some(next), Some(flex)).flatten().unwrap();
        assert_eq!(next.observation.read_at, 1_000);
        assert_eq!(next.observation.seen_at, now);
        assert_eq!((next.flex, next.flex_observation()), (Some(7), flex.observation));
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
