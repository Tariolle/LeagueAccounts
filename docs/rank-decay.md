# Rank decay countdown

From Diamond up, an inactive rank decays ([Riot's rules](https://support.riotgames.com/en-us/league-of-legends/gameplay/placements-promotions-series-demotions-and-decay)):

| Tier | Days banked per ranked game | Most days banked | LP lost per day once none are left |
|---|---|---|---|
| Diamond | 7 | 28 | 50 |
| Master, Grandmaster, Challenger | 1 | 14 | 75 |

One banked day runs out at the end of each day, also while the account is banned. The League client reports a separate bank for Solo/Duo and for Flex.

## Where the count comes from

Riot tells only the League client of the signed-in account how many days are left, so OP.GG can't show it. While League Accounts runs, it asks an open League client every minute and keeps the answer with that account. The card shows **Decay in 9d**, highlighted from 3 days and red once the rank is decaying. It counts down a day at a time until the client is open on that account again.

## Limits

The countdown is an estimate between readings:

- Ranked games played while League Accounts was closed, or on another PC, add days the card doesn't know about until this account next opens League here. Until then, the card shows fewer days than you really have.
- Riot's daily check runs at its own hour, and the card counts days from the last change it saw, often a game played during the day. So the count can be a day early or late.
- Only the League client reports a Flex rank. A Flex count out of days is hidden once decay would have dropped it below Diamond, worked out from the tier and LP the client last reported.
- A login saved under two regions is skipped, because the client doesn't say which one is playing.
- TFT has its own decay rules and is not shown.
