# Verification

`./scripts/build.ps1 -Test` runs the app's tests, which are next to its code in `app/src`. They
use simulated files, passwords, web answers, processes and Riot clients: nothing is read from or
sent to a real account. `fixtures/` holds pages and scripts captured from OP.GG. One test clicks
and types at random, and `app/src/tools/cuts.blood` then lays out every screen in every language
with the real fonts, to find texts that lose their end.

`npm ci; npm test` runs the scripts that work inside Riot's own clients: the one that fills
the Riot Client's sign-in form, against an imitation of that form, and the League client's
plugin, in a page shaped like its quit dialog. `quick-login.test.mjs` does the same for the
accounts on the Riot Client's sign-in screen.

On GitHub, `.github/workflows/blood.yml` also opens the built app on Windows with made-up
accounts, and the switch panel under a stand-in for the League client's quit dialog
(`tests/picture.ps1`), and keeps a picture of each with the run.

None of this replaces the checks below with the installed clients. The endpoints used are
described in the [extracted Riot API documentation](https://github.com/KebsCS/lcu-and-riotclient-api/blob/main/riotclient/data_info.json)
and in [these observations](https://github.com/ArtemChig/LeagueSwitcher/blob/main/docs/RESEARCH.md).

## Interactive Windows checks

Use a disposable dummy account and a test window, never real credentials.

For the monitor regression, test both login methods with Riot and League
Accounts on different displays. Cover 100%, 125%, 150%, 200%, and 300% scaling,
a secondary monitor to the left/above the primary, and minimized restoration.
Include system DPI at 200% with a 100% secondary display and a system-DPI-aware
dummy form on that secondary display, not only per-monitor-aware targets.
In the previous-window method, focus the dummy form before returning to League
Accounts.

For previous-window typing, activation must finish first. Change focus:
remaining steps must stop, without reactivating the target or continuing in the
new window. Repeat during the clipboard preparation delay where practical.
Enable Windows clipboard history and verify that neither dummy credential is
added to Win+V history and that the current clipboard is cleared after successful
and aborted typing. Also repeat cold-start, account-switch, and already-signed-in
flows to verify that the lifecycle/endpoint/identity safeguards are retained.

1. Select an account, then focus Search, an add-account input, or the description
   editor. Delete must edit text without removing the account. Ctrl+C must copy
   selected text. Return focus to an account card or row and verify Ctrl+C copies
   the account ID and Ctrl+Shift+C copies the password. A fresh unmodified Delete
   press may delete the selected account; holding it must not cascade through the
   list. Modified Delete presses must not invoke account deletion.
2. Put a test login form with two text fields in the previous window. Select the
   dummy account, empty the clipboard, and press Ctrl+Shift+V. Verify the switch,
   ID, Tab, password, and Enter sequence. Repeat with a nonempty clipboard and
   with an app text field focused: the chord must not paste into that field.
3. Hold the chord longer than one second. Auto-type must report failure rather
   than injecting input with held modifiers. Release and press again; only one
   sequence should run. Verify normal Ctrl+V still works and the shortcut does
   not intercept another application or a native file dialog.
4. Verify Add New Account, Multi Add, and Friend Elo with an empty account list
   and a long list. Reduce the window height and scroll the main account list to
   verify both toolbar controls and bottom cards remain reachable.
5. With the Riot login method and a test account, try a cold start, a minimized
   client, switching accounts, and cancelling during setup or verification.
   Credentials must be submitted without keystrokes or foreground focus. CAPTCHA
   and MFA must appear in Riot Client. Rejected credentials must stop the login
   without retries; only Riot's `invalid_request` answer restarts the client and
   submits again, at most twice.
   After cancellation, failure, or success without game launch, check that a
   normal Riot window is restored; when the game launches, Riot's window must
   stay closed. In every case the temporary debugger must be gone. Verify the
   selected identity before launching the game. Logs must contain fixed categories only.
6. During a login, press Minimize, Escape or a game's tab. The login must go on in a card in
   the corner while accounts, settings and the add panel keep working. Cancel it from the
   card, and let another one finish there.
7. Over a login, the add panel and the settings, use every button of the title bar: both
   games, settings, minimize, maximize and close.

## Riot's sign-in form

The app fills the form through a debugger on a loopback port that is never zero: with
`--remote-debugging-port=0`, Chromium sets `navigator.webdriver`, and sign-ins were refused.
CAPTCHA and MFA stay in Riot's own interface. Riot's internal handlers and module names can
change at any time. See [LOGIN_LIFECYCLE.md](LOGIN_LIFECYCLE.md) for the checks to make.
