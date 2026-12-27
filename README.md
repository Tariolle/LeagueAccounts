<div align="center">

<img src="assets/icon.png" width="88" alt="League Accounts icon" />

# League Accounts

**All your League of Legends & Teamfight Tactics accounts in one place.**
One-click login, live ranks and ban countdowns, with passwords kept in Windows Credential Manager.

[![Latest release](https://img.shields.io/github/v/release/Tariolle/LeagueAccounts?label=download&color=c8aa6e)](https://github.com/Tariolle/LeagueAccounts/releases/latest)
![Windows](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0ac8b9)
[![License: MIT](https://img.shields.io/badge/license-MIT-b47dff)](LICENSE)

<a href="https://tariolle.github.io/LeagueAccounts/teaser.mp4"><img src="docs/teaser-poster.jpg" alt="Watch the 20-second League Accounts teaser featuring simulated accounts, search, TFT ranks and the switch panel" width="960" /></a>

**[Watch the teaser](https://tariolle.github.io/LeagueAccounts/teaser.mp4)** · **[Try the browser demo](https://tariolle.github.io/LeagueAccounts/)** · [Video file](docs/teaser.mp4)

</div>

## Features

- **One-click login** to LoL or TFT through the Riot Client, with a prompt before closing an open client or match.
- **Live ranks** for both games via OP.GG (hover a rank for its last update time).
- **Duo finder:** filter by [visible Solo/Duo ranks](https://support.riotgames.com/en-us/league-of-legends/gameplay/ranked-tiers-divisions-and-queues) on the same server (hidden MMR still applies; KR disallows Master duos).
- **Switch from the client:** quitting League offers **Switch account** right under its own dialog, while the app stays hidden in the notification area. **Settings › Button inside the client**, also proposed at launch until declined, puts it in the dialog itself through [Pengu Loader](https://pengu.lol). The app brings the Pengu Loader core of [Rose](https://github.com/Alban1911/Rose) and sets it up, after one Windows permission prompt, then reloads the open client unless a match is near. Like Rose, it is normally on only while the app runs, so a client started without the app is left alone. If the app is stopped abruptly (a crash, Task Manager, a power cut), it stays on until the app is next opened and closed. An existing Pengu Loader or Rose is kept and only gets one more plugin. With more than six accounts, the list is a wheel that turns without end. Riot does not approve client mods and [its terms](https://www.riotgames.com/en/terms-of-service) forbid unauthorized ones, so this is at your own risk. Its switch in Settings turns it off without another prompt, and so does turning off the offer to switch accounts when quitting League. **Remove** uninstalls it; do that before deleting the app.
- **Quick login in the Riot Client:** turn it on in **Settings** and League Accounts gets out of sight. Whenever the Riot Client waits for a sign-in, your accounts are on its own screen: click one, and the game starts. Nothing is installed in the Riot Client: the app closes its window and opens it again with a local debugging port, as it does for its other logins, and adds the list there. That port is open only on your PC, and only until you are signed in. Riot does not approve changes to its programs and [its terms](https://www.riotgames.com/en/terms-of-service) forbid unauthorized ones, so this is off by default and at your own risk.
- **Ban check & decay countdown:** see remaining ban time before launching, and track [Diamond+ decay](docs/rank-decay.md).
- **Extras:** bulk add (`username--Name#TAG--password` or `username--password`), launch with Windows, keyboard shortcuts, import/export, automatic updates, 8 languages.

## Browser demo

The interactive browser demo uses sample accounts and simulated actions only. It never signs into a real account. [Try it online](https://tariolle.github.io/LeagueAccounts/), or see [browser demo build and hosting instructions](docs/browser-demo.md). The [teaser project](docs/teaser/README.md) is reproducible. Do not enter real credentials.

## Installation

1. Download **`LeagueAccounts.exe`** from the [latest release](https://github.com/Tariolle/LeagueAccounts/releases/latest).
2. Place it in a user-writable folder (e.g. `Documents\LeagueAccounts`, not `Program Files`, so self-updates work) and run it.
3. If SmartScreen warns *"Windows protected your PC"*, click **More info → Run anyway** (the binary is unsigned).

Requires Windows 10 or 11 with DirectX 12. Updates are offered at launch and can be toggled in **Settings → Updates**.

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
| `Ctrl+C` / `Ctrl+Shift+C` | Copy the account ID / password |
| `↑ ↓ ← →` | Move between accounts |
| `Delete` | Delete the selected account (asks first) |
| `Ctrl+F` / `Ctrl+N` / `Ctrl+,` | Search / Add account / Settings |
| `Ctrl+R` / `F5` | Refresh ranks |
| `Ctrl+1` / `Ctrl+2` | League of Legends / TFT mode |
| Double-click / Right-click | Edit / All actions |

</details>

<details>
<summary><b>Troubleshooting</b></summary>

| Problem | What to do |
|---|---|
| *Riot Client was not found* | Install the Riot Client, or use **Settings → Login → Type into the previous window**. |
| The Riot Client wasn't ready in time | Open it once yourself (it may be updating), then retry. |
| Shown online with [Deceive](https://github.com/molenzwiebel/Deceive) | Start Deceive first, then log in with League Accounts. |
| Ranks show **Unavailable** | Check the Riot ID and region. OP.GG may also be rate-limiting. |
| Blank client home page with game language `zh_CN` | A Riot content gap. Switch to `zh_MY` or `zh_TW`, or use the [zh-cn-home-locale](https://github.com/pengu-lol/pengu-loader) Pengu Loader plugin. |
| Anything else | Open an [issue](https://github.com/Tariolle/LeagueAccounts/issues) with the newest file from **Settings → Log folder**. |

</details>

## Privacy & security

- Passwords stay in **Windows Credential Manager** (never written to app files); copied passwords clear from the clipboard after 30 seconds.
- **Exports contain plain-text passwords** — keep them private.
- Network requests go only to OP.GG, the local Riot Client, and GitHub. No telemetry. Data and logs live in `%APPDATA%\LeagueAccounts\`.

Want to build or contribute? See [CONTRIBUTING.md](CONTRIBUTING.md).

## License and disclaimer

Code under the [MIT License](LICENSE). Bundled Riot Games artwork, fonts and animations keep their original rights; see [THIRD_PARTY_ASSETS.md](THIRD_PARTY_ASSETS.md).

League Accounts isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games, League of Legends and Teamfight Tactics are trademarks or registered trademarks of Riot Games, Inc. Rank data comes from OP.GG; this project is not affiliated with OP.GG. Sharing accounts may be against Riot Games' Terms of Service; you are responsible for how you use this tool.
