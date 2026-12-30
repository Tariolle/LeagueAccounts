# Contributing

## Building from source

Use [Blood v0.0.25](https://github.com/anomalyco/blood/releases/tag/v0.0.25) on PATH. The build fetches the dependencies locked in `app/package.lock`. When upgrading Blood, update the lock, the Windows installer and CI versions, and the browser build’s UI commit together. Check the patches in `app/patches/` against the new version. You also need the Visual Studio C++ Build Tools with the Windows SDK (including `fxc.exe`), Python 3 and Git.

```powershell
./scripts/build.ps1         # builds LeagueAccounts.exe
./scripts/build.ps1 -Test   # and runs the tests
./scripts/build.ps1 -Dev    # builds LeagueAccounts-dev.exe, with made-up accounts
```

To use a local build, close the app and replace the `LeagueAccounts.exe` you
run, keeping the previous exe beside it as `LeagueAccounts.exe.bak-YYYYMMDD`.
Account data lives in `%APPDATA%\LeagueAccounts` and is untouched.

`LeagueAccounts-dev.exe` is for looking at the interface: sign-ins, ranks and updates are simulated, and it reads no account, password or Riot program. What is changed in it is forgotten when it closes.

| Place | Contents |
|---|---|
| `app/src/` | Accounts, OP.GG, ranks, Riot login, updates, the button inside the client. Tests are in `*_tests.blood`, or under the code they check |
| `app/src/view/` | The interface: `state.blood` holds what is shown and what each action does, the others draw it |
| `app/src/win/` | Everything that calls Windows |
| `app/src/tools/` | Packing files into the program, drawing screens to pictures, and the app with made-up accounts |
| `app/assets/` | Texts, pictures, fonts, and the scripts that run inside Riot's clients |
| `app/patches/` | Changes to Blood's interface package |

`scripts/blood-workspace.py` lays the app and its packages out in one work folder, because Blood refuses the C files of a downloaded interface package on Windows. It also applies `app/patches/ui.patch`: without it the whole window is drawn again for each change, which takes about a quarter of a processor core on a computer without a graphics card while the refresh countdown shows. The patch also shows a hand over what can be clicked, passes on right clicks, and draws right-to-left text (such as Arabic and Hebrew) in the right order, which the package does not do on Windows. `app/patches/pictures.patch` lets the app notice that the graphics card was reset, so that it loads its pictures again. `app/patches/motion.patch` adds timed transitions to the existing animation clock and keeps outgoing layers visible without accepting input. On Windows it blurs the page behind the drawer and dialogs. `app/patches/cleartype.patch` draws text with ClearType, as the web view of version 3 did, when it is on in Windows; text that is resampled, over a transparent window or on a screen turned upright stays grey. `app/patches/scroll.patch` scrolls by whole pixels, so that text keeps its ClearType and its brightness while it moves. The build compiles `blur.hlsl` and the text shaders with the SDK and embeds them in the renderer. When Blood or that package is updated, check whether all of this is still needed.

Version 3 was written in Rust and TypeScript; its last commit is `f9a6178`.

## Screens without Windows

`blood run la.tools.shot.main -- app/assets out main settings panel-list` draws screens with made-up accounts into `out/`, on Linux too. The scenes are listed in `app/src/tools/shot.blood`. The pictures in `docs/screenshots/` come from there.

## The button inside the client

`app/assets/client_plugin.js` is the optional plugin for the League client. The app writes it to Pengu Loader's plugins folder with a token, and serves it on `127.0.0.1` (`app/src/client_plugin.blood`): names and ranks out, the picked account in. Passwords must never go through it. `wheel.js` beside it is copied into the plugin, so it cannot import anything. With the core that the app brings, it also puts back the client's own starting screen, over which that core draws Rose's name and picture.

`app/assets/pengu/core.dll` loads that plugin. It is the signed library that Rose ships, made from Pengu Loader 1.1.6 and pinned by its SHA-256 in `app/src/pengu.blood`. Rose does not publish the source of its changes. The app copies it to `Program Files\LeagueAccounts Client Button` and registers it the way Pengu Loader does, in an elevated run of itself that does only this. When the client starts, the library reads `%LOCALAPPDATA%\Rose\config.ini`: the app sets `disabled=0` when it starts and `disabled=1` when it closes, without elevation. Never empty `loaderpath` there while the library is registered: it then tries to delete itself, and League cannot start without it. It works only with clients built on Chromium 108 (`libcef.dll`); after a client engine update, both the library and the expected version need a change. Never hide it from Riot or Vanguard.

Only one tool at a time can start in place of the client's interface. The button follows whichever does:

- Rose, or the user's own Pengu Loader (an entry that ends with `#6000`), loads the plugin from its own folder. Rose shares `config.ini` with our library, and its settings are left alone while it runs. When it closes it takes the entry away, also ours: the app then shows its panel over League's quit window until Rose runs again.
- Any other tool keeps the entry. The app writes nothing in its folder and shows that same panel. Our library stays installed, because such a tool may put our entry back when it closes, and League cannot start when that entry names a missing file.

## The accounts inside the Riot Client

With **Quick login in the Riot Client** on, `app/src/quick.blood` looks for a Riot Client on screen that waits for a login. It replaces that window with the one the app starts for every login (`app/src/riot_window.blood`) and runs `app/assets/quick_login.js` in it, which draws the list and answers which account was picked. The page gets names, ranks and random-looking ids, never the list's passwords: the one of the picked account goes into Riot's own form, as for the other logins. `wheel.js` is copied into that script too.

A Riot Client is left alone when it is hidden, runs as administrator, has a game open, or was asked for a game other than League or TFT, by its own arguments or by a shortcut (`/riot-client-lifecycle/v1/product-context`). When that window can't be opened, Riot's own comes back and is not replaced again until the client is closed or signed in.

## Translations

Every language is a file in `app/assets/lang/`. English (`en.json`) is the reference: a text
missing elsewhere is shown in English.

To add a language:

1. Copy `en.json` and translate every value. Keep the `{placeholders}` exactly as they are.
2. Add it to `Lang` and `LANGUAGES` in `app/src/words.blood`, with the Windows languages that
   should pick it.

Chinese also needs its characters in the fonts: `python app/scripts/chinese-fonts.py FOLDER`
cuts them out of the whole fonts. Run it after changing any text.

Chinese has two files: `zh` (`zh-CN`) and `zhTw` (`zh-TW`). `zh-HK`, `zh-MO` and `zh-Hant`
read Traditional.

### Terminology

Agreed wording, so the same concept reads the same everywhere:

| English | 简体中文 | 繁體中文 |
|---|---|---|
| account (credentials) | 账号 | 帳號 |
| account ID | 账号 ID | 帳號 ID |
| Riot ID | Riot ID | Riot ID |
| Riot Client | Riot客户端 | Riot客戶端 |
| region | 区服 | 伺服器 |
| rank / tier | 段位 | 階級 |
| Iron … Challenger | 黑铁 … 王者 | 鐵牌 … 菁英 |
| TFT | 云顶之弈 | 聯盟戰棋 |
| ARAM | 大乱斗 | 隨機單中 |
| Windows Credential Manager | Windows 凭据管理器 | Windows 認證管理員 |

### Localization platform

Not integrated: no Crowdin, Weblate or Transifex configuration exists. There is one file per
language, which is what those platforms work with.

Weblate is the first choice when that happens: open-source projects can be
hosted free on `libre.weblate.org`, and its translations land as ordinary Git
commits, which matches how this repository already works.

## Tests

| Command | Covers |
|---|---|
| `./scripts/build.ps1 -Test` | The app, against simulated services, files and Riot clients |
| `npm ci; npm test` | The scripts that run inside the Riot Client and the League client. Needs Node 22 and Chrome |

The browser demo is described in [docs/browser-demo.md](docs/browser-demo.md). A test tagged `generated` draws its input (`mut t: std.Tape`), and the build runs it on 2,000 inputs. When it fails, Blood prints the smallest input it found and a `blood test --replay` command for it.

GitHub also opens the built app with made-up accounts (`.github/workflows/blood.yml`). See [tests/README.md](tests/README.md) for the checks to make by hand.

## Client assets

They are bundled and pinned to patch 16.20. See [THIRD_PARTY_ASSETS.md](THIRD_PARTY_ASSETS.md) for provenance and rights.

## Releasing

1. Set the new version in `app/package.blood` and `app/src/base.blood`, and merge.
2. Push a matching tag, for example `git tag v4.0.0 && git push origin v4.0.0`.
3. The **Release** workflow builds `LeagueAccounts.exe` and creates a draft release. Write the notes and publish it; apps update only from published releases.

Every installed copy updates to whatever is published here, so keep two-factor authentication on the GitHub account. See [the automatic updates design note](docs/automatic-updates.md).
