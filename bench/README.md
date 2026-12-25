# Rust and Blood compared

The app of version 3.x (Rust, Tauri and WebView2) and its rewrite in Blood, measured with [`bench.ps1`](bench.ps1): the same computer, the same 25 made-up accounts, five counted starts of each after one that isn't counted. The figures are medians. Rust is commit `fb44966`, built by [`bench-rust.yml`](../.github/workflows/bench-rust.yml).

## On a gaming laptop

Ryzen 7 7840HS, Radeon 780M and RTX 4070 Laptop, 15.3 GB of memory, Windows 11. Blood is commit `7161676`.

| | Rust | Blood |
|---|---|---|
| Size of the program | 21.7 MB | **8.3 MB** |
| Until the window appears ¹ | **0.43 s** | 0.89 s |
| Processor time to start | 3.88 s | **0.33 s** |
| Memory, window open ² | 172.0 MB | **65.5 MB** |
| Memory, window hidden ² | 169.9 MB | **65.4 MB** |
| Memory committed, window open | 352 MB | **148 MB** |
| Processes | 7 | **1** |
| Work at rest, window open ³ | 319 | **3.3** |
| Work at rest, window hidden ³ | 332 | **4.8** |
| Work at rest, countdown on screen ³ | 348 | **11.9** |

¹ The time until the interface is drawn is left out: the measurement could not tell it from what was behind the window. Before `7161676`, Blood took 2.95 s, two of them waiting for an event that never came. Most of what was left went into copying the pictures to the graphics card one by one. Commit `2db9311` copies them together: on the same laptop its window appears in 0.51 s (middle of three starts, by the times that a build made for this wrote down itself), of which 0.17 s is Windows starting the graphics card. The other figures were not measured again.\
² Private working set, all processes together.\
³ Million processor cycles per second. Windows' percentages are too coarse for this little work.

There were one to three moments of mouse or keyboard input during each series. In one of five Blood runs with the countdown, it stood still between two pictures taken 1.2 s apart, so it may sometimes show a second late. That didn't happen in the Rust runs.

## On GitHub's Windows machines

These have no graphics card, so the processor draws the interface. Both versions ran one after the other on the same machine. Blood is commit `7161676`. All ran on an EPYC 7763.

| | Rust | Blood | Rust, countdown | Blood, countdown |
|---|---|---|---|---|
| Until the window appears | 511 ms | **250 ms** | 519 ms | **275 ms** |
| Until the interface is drawn | 1049 ms | **386 ms** | 1038 ms | **391 ms** |
| Processor time to start | 2.31 s | **1.27 s** | **2.39 s** | 2.45 s |
| Memory, window open | 108.1 MB | **45.6 MB** | 111.0 MB | **46.3 MB** |
| Memory, window hidden | 101.5 MB | **45.4 MB** | 104.6 MB | **46.1 MB** |
| Work at rest, window open ³ | 27.3 | **1.3** | 27.8 | **16.5** |
| Work at rest, window hidden ³ | 28.7 | **1.7** | 29.6 | **1.7** |

## What the figures don't cover

- Signing in to an account, and the work of the League client and Riot Client.
- The Blood version draws less: no blur behind dialogs, no fades, and rows of the account wheel that aren't tilted.
- The interface library is changed by [`ui.patch`](../app/patches/ui.patch). Without the change it draws the whole window again for each frame: with the countdown on screen and no graphics card, that took 24 % of a core instead of 0.2 %.

## Measuring again

`pwsh -File bench/bench.ps1 -Exe .\LeagueAccounts.exe -Label blood -Out blood.json`, with `-Countdown` for the countdown. Leave the computer alone while it runs, about seven minutes for each series.
