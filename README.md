<div align="center">

<img src="assets/icon.png" width="88" alt="League Accounts icon" />

# League Accounts

**All your League of Legends & Teamfight Tactics accounts in one place.**
One-click login, live ranks and ban countdowns, with passwords kept in Windows Credential Manager.

[![Latest release](https://img.shields.io/github/v/release/Tariolle/LeagueAccounts?label=download&color=c8aa6e)](https://github.com/Tariolle/LeagueAccounts/releases/latest)
![Windows](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0ac8b9)
[![License: MIT](https://img.shields.io/badge/license-MIT-b47dff)](LICENSE)

<img src="docs/screenshots/demo.gif" alt="Filtering accounts by a friend's rank, logging in with one click, then switching to TFT ranks" width="960" />

</div>

## Features

- **One-click login** to LoL or TFT through the Riot Client.
- **LoL and TFT ranks:** “As of” is the OP.GG update time; “Checked” is when the app last fetched the profile, not a guarantee the rank is current.
- **Duo finder:** filter by [visible Solo/Duo ranks](https://support.riotgames.com/en-us/league-of-legends/gameplay/ranked-tiers-divisions-and-queues) on the same server. Enter your friend's Master LP if known. “Check in client” flags uncertain matches, including hidden MMR restrictions. KR doesn't allow Master duos.
- **Ban check:** a banned account shows the time left instead of launching.
- **Decay countdown** for Diamond and above ([how it works](docs/rank-decay.md)).
- **Passwords stay in Windows Credential Manager.**
- Launch with Windows, shortcuts, import/export, automatic updates, 6 languages.

## Installation

1. Download **`LeagueAccounts.exe`** from the [latest release](https://github.com/Tariolle/LeagueAccounts/releases/latest).
2. Put it in a folder of your own, such as `Documents\LeagueAccounts` (not `Program Files`, so it can update itself), and run it.
3. If SmartScreen says *"Windows protected your PC"*, click **More info → Run anyway**. The app isn't code-signed.

Needs Windows 10 or 11 with [WebView2](https://developer.microsoft.com/microsoft-edge/webview2/), which current Windows already has.

### Updates

New versions are offered at launch: **Install**, then **Restart to update**. Turn this off in **Settings → Updates**.

## Usage

- **Add an account** with **Add account** (`Ctrl+N`). The Riot ID (`Name#TAG`) is optional and only used for ranks. To add several, paste one per line in **Bulk add**: `username--Name#TAG--password` or `username--password`.
- **Log in** with the card's **Log in** button. You're warned before an open League client or match is closed. For 2FA or a captcha, finish in the Riot window.
- **Banned accounts** aren't launched into a game; logging in before the ban ends asks first.

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/banned.png" alt="Warning before logging in to a banned account" /><br /><sub><b>Ban check:</b> see how long a ban lasts before you log in.</sub></td>
    <td width="50%"><img src="docs/screenshots/list.png" alt="Compact list view" /><br /><sub><b>List view</b> for many accounts.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/add.png" alt="Add account panel" /><br /><sub><b>Add one account or paste many.</b></sub></td>
    <td><img src="docs/screenshots/settings.png" alt="Settings" /><br /><sub><b>Settings:</b> language, interface size, startup, refresh interval, login method, updates.</sub></td>
  </tr>
</table>

<details>
<summary><b>Keyboard shortcuts</b></summary>

| Shortcut | Action |
|---|---|
| `Ctrl+Shift+V` | Log in with the selected account |
| `Ctrl+C` | Copy the account ID (press again for the password) |
| `↑ ↓ ← →` | Move between accounts |
| `Delete` | Delete the selected account (asks first) |
| `Ctrl+F` / `Ctrl+N` / `Ctrl+,` | Search / Add account / Settings |
| `Ctrl+R` / `F5` | Refresh ranks |
| `Ctrl+1` / `Ctrl+2` | League of Legends / TFT mode |
| Double-click / Right-click | Edit / All actions |

</details>

## Privacy and security

- Passwords live in **Windows Credential Manager**, never in the app's files. Copied passwords leave the clipboard after 30 seconds.
- **Exports contain passwords in plain text.** Keep them private.
- The app only talks to OP.GG, the local Riot Client and GitHub. No telemetry.
- Data and logs are in `%APPDATA%\LeagueAccounts\`.

## Troubleshooting

| Problem | What to do |
|---|---|
| *Riot Client was not found* | Install the Riot Client, or use **Settings → Login → Type into the previous window**. |
| The Riot Client wasn't ready in time | Open it once yourself (it may be updating), then retry. |
| Shown online with [Deceive](https://github.com/molenzwiebel/Deceive) | Start Deceive first, then log in with League Accounts. |
| Ranks show **Stale**, **Unavailable** or **Rate limited** | A previous rank may still be visible. Refresh stale data, check the Riot ID and region if unavailable, or wait before retrying a rate-limited request. |
| Blank client home page with game language `zh_CN` | A Riot content gap. Switch to `zh_MY` or `zh_TW`, or use the [zh-cn-home-locale](https://github.com/pengu-lol/pengu-loader) Pengu Loader plugin. |
| Anything else | Open an [issue](https://github.com/Tariolle/LeagueAccounts/issues) with the newest file from **Log folder** (sidebar). |

Want to build or contribute? See [CONTRIBUTING.md](CONTRIBUTING.md).

## License and disclaimer

Code under the [MIT License](LICENSE). Bundled Riot Games artwork, fonts and animations keep their original rights; see [THIRD_PARTY_ASSETS.md](THIRD_PARTY_ASSETS.md).

League Accounts isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games, League of Legends and Teamfight Tactics are trademarks or registered trademarks of Riot Games, Inc. Rank data comes from OP.GG; this project is not affiliated with OP.GG. Sharing accounts may be against Riot Games' Terms of Service; you are responsible for how you use this tool.
