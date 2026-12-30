# Automatic updates

How League Accounts replaces itself. The user-facing behavior is in the [README](../README.md#installation); releasing is under [Releasing](../CONTRIBUTING.md#releasing).

## Why the app replaces itself

Releases are a single portable `LeagueAccounts.exe`. There is no installer, so the app downloads, checks and swaps its own executable instead. Distribution and installation stay as they are.

## Trust

The app installs any release published on this repository. Only the repository owner can publish one, so that account is what protects users: keep two-factor authentication on it.

Releases are not signed. With the key held in GitHub secrets, as a CI pipeline would need, a signature would not stop someone who controls the account, and HTTPS plus the URL and digest checks below already cover the download. Signing would add protection only with a key kept off GitHub and used locally for every release.

## Flow

1. **Check** (`app/src/updates.blood`). `latest_release` reads GitHub's `releases/latest` (published, not prerelease). While update checks are on, the first check runs at launch, then every 6 hours, or 15 minutes after a failed check. When they are off, GitHub is contacted only from Settings › Check now. A newer release is only offered: nothing is downloaded until the user chooses **Install**. The app can install it only if its `LeagueAccounts.exe` is uploaded under `https://github.com/Tariolle/LeagueAccounts/releases/download/` and GitHub reports a SHA-256 `digest` for it; otherwise the offer links to the release page.
2. **Download** (after **Install**). Over HTTPS, checked by Windows and against its certificates. The program is kept in memory while it downloads, then written to `<exe>.download` in the executable's folder: the same volume, so the swap is a rename. Its size must match the size GitHub announced.
3. **Verify.** The file on disk must match the SHA-256 digest GitHub computed when the asset was uploaded.
4. **Swap** (`app/src/self_update.blood`). The verified image replaces the running executable, with rollback on a failed rename or receipt commit. `<exe>.receipt.json` atomically records the target version, install time and `healthy: false`. An existing `<name>.old.exe` is protected until its previous receipt is healthy and at least 24 hours old; another install cannot overwrite that rollback copy sooner. Versions 3.1.0 to 3.4.1 wrote no receipt: when it is missing, the running executable's modification time stands for the install time.
5. **Restart** (`app/src/main.blood`).
   - **Restart to update:** only when the user clicks it, and refused while a login or rank refresh runs.
   - **Closing instead:** the executable was already swapped, so the next launch runs the new version. Nothing is relaunched.
   - **Hand-over:** the app starts the new executable with its original arguments (keeping `--autostart`), plus `--updated-from <pid>`. It passes `--minimized` when the window was minimized or not focused.
6. **New-process health.** The single-instance check runs before account loading, credential migration and update cleanup. The process waits for the previous pid when present, then compares its reported version with the persisted installation target on every launch, including a launch after closing the app instead of restarting. A higher target identifies a mislabeled release, which is no longer offered for install. Once the accounts are loaded and the interface shows, the app marks the matching receipt healthy. Cleanup retains `<name>.old.exe` until health is confirmed and 24 hours have elapsed; missing, corrupt or unhealthy receipts retain it. A copy retained because the receipt is missing is replaced by the next update. Downloads abandoned for over an hour are still cleaned up.

## UI

One banner at a time, for the current state. Its close button hides it for the session; Settings › Check now shows it again.

- **Offer.** "Update available" with **Install**. The check never delays the start.
- **Progress.** version, progress bar and downloaded/total size.
- **Ready.** "Update ready" with **Restart to update**; it also says the new version starts at the next launch.
- **Fallback.** A release without a usable executable or with a wrong version, and a failure (read-only folder, network, digest mismatch), link to the release page.

## Settings

`autoUpdate` (**Check for updates**), on by default, replaces `checkUpdates`. It only decides whether the app looks for releases by itself: an update is always offered, never installed without **Install**. When it is off, nothing is checked until the user clicks Check now, which offers a newer release the same way. Settings saved with `autoUpdate: false` or `checkUpdates: false` keep checks off.

## Logging

The log events carry fixed codes only, never URLs or paths:

- `update_check_failed`
- `update_downloaded`
- `update_verification_failed`, with reason `checksum`
- `update_installed`
- `update_failed`, with reason `version_mismatch` for a mislabeled release
- `update_restarted`

## Releases

- **Workflow:** `.github/workflows/release.yml` runs on a plain `vX.Y.Z` tag. It checks the tag against the version files, runs the tests, builds the exe, creates a draft release with it, and checks that GitHub's digest of the upload matches the build.
- **Versions:** only complete SemVer versions are compared, with an optional `v` prefix. Prerelease precedence is respected; build metadata does not imply a newer release. The release workflow excludes prerelease tags from the published latest-release channel.

## Testing

- **Tests.** `./scripts/build.ps1 -Test` covers release and asset selection, the digest, the swap with its refusals, cleanup and restart arguments. The parts that need a real release and a running Windows program are not automated: the download, renaming the program while it runs, and the restart.
