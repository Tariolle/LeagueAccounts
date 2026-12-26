# Third-party assets

## League client art



The artwork and fonts under `app/assets/` are Riot Games assets, distributed through CommunityDragon's patch **16.20** client archive. They are not covered by this repository's MIT license. Riot Games, Inc. retains all rights to these materials.

`app/assets/manifest.json` records the original URL, byte size and SHA-256 of every file they were made from. The original Magic background is bundled unchanged. Earlier originals are in the repository's history (`git archive f9a6178 ui/public`). Rank crests were cropped with `app/src/tools/art.blood`, and the fonts' letter spacing widened with `app/scripts/spaced-fonts.py`. The interface loads these files locally; it makes no runtime requests to CommunityDragon. No sound or video files are included.

The bundle contains:

- League ranked emblems and LoL/TFT miniature crests from `rcp-fe-lol-static-assets`.
- Full-size unranked art from `rcp-fe-lol-shared-components/unranked.png`, referenced by the client's `lol-regalia-emblem-element` (`--regalia-emblem-unranked`). Cards and the login view use this emblem; the header tier filter retains the native miniature crests. Its transparent canvas padding is accounted for in the layout.
- Beaufort for LoL and Spiegel fonts from `rcp-fe-lol-typekit`.
- The Magic background, navigation art and the empty-search Poro from `rcp-fe-lol-static-assets`, plus the TFT game selector from `rcp-fe-lol-parties`. Rank crests are static, including on hover.
- Dialog trim, the close-button mount and icon, and the title divider from `rcp-fe-lol-uikit`. The modal frame follows the live client's `lol-uikit-dialog-frame` construction, inspected in Customize My Identity.
- Checkbox sprites, dropdown arrows and checks, navigation highlights, action icons, and tooltip caret from `rcp-fe-lol-uikit`; radio sprites from `rcp-fe-lol-parties`; the loading spinner, mobile status icon (`images/status_mobile.png`), and utility icons from `rcp-fe-lol-static-assets`; window controls from `rcp-fe-lol-navigation`.

The control styling was checked against the live client's Collection, Profile, Settings, TFT and Runes surfaces: `lol-uikit-flat-button`, `lol-uikit-framed-dropdown`, `lol-uikit-flat-checkbox`, `lol-uikit-navigation-item`, `lol-uikit-scrollable`, and `lol-uikit-tooltip`. Fonts follow the client's typekit mapping. The app does not require the League client or Pengu Loader to render.

Account frames adapt the live client's `lol-parties` `.tft-player-card`, `.inner-border-1` and `.inner-border-2` construction, inspected through the client on 2026-10-12. These are drawn, not image borders: three square 1px rails, a translucent `#010a13` inset and the original `#c89b3c` → `#f0e6d2` hover gradient.  Grid and list cards share this frame; keyboard focus and selection use its hover state. Sidebar icon sizing compensates for the original artwork's transparent padding.

The sign-in screen plays the client's own `hextech-loading-animation` (Lottie `loader_large_v2`, 300×300, 70 frames at 30 fps), which the client embeds in `rcp-fe-lol-shared-components.js`. `app/src/view/loader.blood` draws the same shapes and timings at the rate of the screen. Framed dropdowns, the context menu, the ranked countdown and the settings layout follow the live client's `lol-uikit-framed-dropdown`, `lol-uikit-context-menu`, ranked ladder header and settings dialog, inspected on 2026-10-12.

## Starting screen

The name on the League client's starting screen (`app/assets/intro.js`) is drawn from the shapes of Cinzel Black by Natanael Gama, under the [SIL Open Font License 1.1](https://openfontlicense.org).

## CJK fonts

Chinese text needs glyphs the League typekit does not ship. Two open-source families cover it, both under the [SIL Open Font License 1.1](https://openfontlicense.org), which permits bundling and subsetting:

- **Noto Sans SC** (`noto-sans-sc-{regular,bold}.otf`) — the interface face. A sans-serif matches the weight of the Latin text at 12–13px.
- **LXGW WenKai** (霞鹜文楷, `lxgw-wenkai-medium.ttf`) — the display face, for the Beaufort-stacked headings where its handwritten strokes are legible and distinctive.

Neither is a system font: relying on the OS would change the interface per machine, and shipping a Windows font would be a licensing problem.

`python app/scripts/chinese-fonts.py FOLDER` makes both, cut down to the characters the interface can show. Run it after changing a text. The whole fonts are not kept here.

League Accounts is an independent community project, not endorsed by Riot Games. Riot Games, League of Legends and Teamfight Tactics are trademarks or registered trademarks of Riot Games, Inc.

## Pengu Loader

`app/assets/pengu/core.dll` is the library shipped by [Rose](https://github.com/Alban1911/Rose), which made it from [Pengu Loader 1.1.6](https://github.com/PenguLoader/PenguLoader/tree/v1.1.6). It is unchanged here, packed in the app and installed only when the button inside the League client is turned on. It carries a signature in the name of "Open Source Developer Alban CLIQUET"; its SHA-256 is `280c894f800d4c00ae2363ccf2f55e63456cd6de67341aa7b2709c737487679a`. Rose's repository does not include the source of its changes to this library. Pengu Loader is Copyright (c) 2024 Pengu Loader, under the MIT license in `app/assets/pengu/LICENSE`; Rose is Copyright (c) 2026 Alban and Florent, under the MIT license in `app/assets/pengu/LICENSE-ROSE`. Both are installed beside the library.
