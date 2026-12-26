# Riot login lifetime

`app/src/login_tests.blood` signs in to a simulated Riot Client: closed, open, signed in to
another account, asking for a check, refusing the password, refusing a valid sign-in
(`invalid_request`, tried three times in all), slow to close, updating, or closing while it starts. `tests/riot_renderer.test.mjs` runs the script that fills the real form.

## Interactive checks with an installed Riot Client

Use a dedicated test account. Do not print credentials, local API tokens, CDP
expressions, or renderer command lines while inspecting these cases.

1. With Riot fully stopped, retain a syntactically valid stale Riot lockfile from
   an abnormal exit. Start login. The missing service must be launched despite
   the old lockfile, and the newly written endpoint must be reread.
2. Enable Riot's saved session for the selected test account and disable
   **Launch the game after signing in**. Start from a stopped client. A normal
   Riot window must open before League Accounts reports an already-connected
   result; the service must not remain headless with no UI.
3. Require verification during initial authentication/session restoration. The
   normal Riot window must already be available and the progress view must ask
   for verification. Cancel before the temporary renderer is created; the normal
   client must remain available. After an MFA challenge, trigger a rejected or
   expired login that resets the form: report failure immediately, not after the
   five-minute timeout.
4. Close League Accounts using the title-bar close button during renderer setup
   and during CAPTCHA/MFA. Shutdown must request cancellation and wait for native
   cleanup; the temporary renderer and debugger listener must terminate before
   the app exits. Repeat the close request while cleanup is in progress.
5. Separately force-terminate League Accounts while its temporary debugger is
   active. The Windows job must remove that renderer and its descendants even
   though the app's own cleanup cannot run. A normal replacement window is guaranteed
   only by orderly cleanup, not by a forced process termination.
6. Verify that the temporary renderer and its debugger are gone before game
   launch, that no Riot window reopens while the game starts, and that a failed
   or cancelled launch reopens a normal renderer without DevTools. Identity
   verification and the warning before closing another account's game must
   still apply.
7. With forward slashes in `RiotClientInstalls.json`, sign in from both a stopped
   client and an already-open Riot window. Repeat with game launch enabled and
   disabled. With game launch disabled, exactly one normal Riot Client window
   must remain after login; with it enabled, only the game client opens. The old
   client and temporary renderer must both have exited.
8. With game launch enabled, sign in to an account from one League region (for
   example EUNE), then switch to an account from another (EUW) and back. League
   must sign in each time without "An unexpected error occurred while logging
   in", and `GET /riotclient/region-locale` must report the launched account's
   region.
9. Start with a different installed game language and select `zh_CN` for the
   account. Region selection must precede language selection and the first
   launch request. If Riot moves through `NeedsRepair`, `Repairing`, or
   `OutOfDate` between downloads, progress must stay in the updating phase.
   After a patch finishes, verify another update during login confirmation is
   reported before success, even if the game process has appeared. Confirm
   the final language remains `zh_CN`; do not substitute `zh_MY` in this check.
10. Turn on **Quick login in the Riot Client**, close League Accounts to the
   notification area, and open the Riot Client signed out. Its window is replaced
   once and lists the accounts. Pick one: the game starts, League Accounts stays
   hidden, and no process listens on the debugging port any more. Repeat with a
   wrong password (the reason shows above the list's other button and another pick
   works), with a login typed by hand (Riot's normal window comes back, signed
   in), with the window closed instead (the Riot Client ends and stays closed),
   and with League Accounts closed meanwhile (Riot's normal window comes back).
   A Riot Client that starts hidden with Windows must stay hidden.

The automated dummy-process tests are not a substitute for these installed-client
checks: Riot's native renderer and authentication UI are undocumented interfaces.
