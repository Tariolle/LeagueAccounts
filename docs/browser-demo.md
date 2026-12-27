# Interactive browser demo

The static demo runs the same Blood UI as the Windows application in a zero-import WebAssembly module, with synthetic accounts and simulated actions. It does not connect to Riot, OP.GG or Windows Credential Manager. Do not enter real credentials. Changes are held in memory and disappear on reload; clipboard commands are simulated.

## Publish with GitHub Pages

The **Browser demo** workflow builds the actual WASM demo from source. Pull requests build and run the regression tests without uploading or deploying a Pages artifact. Successful builds on this repository's `main` branch upload only `target/web-demo/` and deploy to GitHub Pages.

The repository owner must activate Pages once:

1. Open **Settings → Pages → Build and deployment**.
2. Select **GitHub Actions** as the source. Keep the `github-pages` environment restricted to the default branch.
3. After the workflow is on `main`, open **Actions → Browser demo → Run workflow**, select `main`, and run it (or let the next push to `main` run it).
4. Confirm the deployment and its live URL in the workflow's `github-pages` environment, or under **Settings → Pages**. The expected project-site URL is `https://tariolle.github.io/LeagueAccounts/`; use the actual deployment URL if it differs.
5. Once the live site is verified, link it from the download badge area in the [README](../README.md) with a label such as **Try the browser demo**.

This workflow does not modify repository settings, native releases or version tags.

## Build locally

The workflow pins Blood 0.0.24 (the package-lock revision `41b020de`) and WASI SDK 35.0 using checksummed official release archives. Windows developers can still use their existing mise-provisioned Blood/Clang/LLD.
On a machine with Blood, Clang and wasm-ld available, set `BLOOD_WEB_COMPILER`, `BLOOD_CC` and `BLOOD_WASM_LD` to their executable paths to override mise. Authenticate the GitHub CLI for public package downloads if necessary.

From the repository root, run:

```sh
cd app
blood pkg fetch
cd ..
python3 -m unittest discover -s tests -p test_build_web.py
python3 scripts/build-web.py --test
node --test tests/web-demo.test.mjs
python3 -m http.server 8000 --directory target/web-demo
```

Open `http://localhost:8000/`. All runtime files are relative to the page, so the same output works under the project-site path.
