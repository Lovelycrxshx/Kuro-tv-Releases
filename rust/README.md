# Kuro TV · desktop (Rust)

The Windows desktop build of **Kuro TV 1.5.8**, native — no Electron, no Chromium
bundle, no second window.

The app is the *unmodified* web bundle from the 1.5.8 source archive running in a
WebView2 window, with `window.KuroNative` served by Rust instead of Android Java.
That is the whole point: the phone and desktop builds share one UI, and the
desktop one implements the same bridge methods for real.

```
rust/
├─ src/bridge/          the port of MainActivity + its helper classes
│  ├─ mod.rs            Bridge: sync/async dispatch, progress, checkpoints, settings
│  ├─ accounts.rs       KuroAccounts · LocalEmail551 · AccountOAuth · TrackerSync553
│  ├─ catalog.rs        KuroCatalog573 (AniList GraphQL, same limits)
│  ├─ net.rs            the source allow-list, miruro/kitsune decoding
│  ├─ news.rs           NewsSync/NewsParser (RSS/Atom/RDF, host allow-lists)
│  ├─ store.rs          JSON store, atomic writes, Android-compatible backups
│  ├─ protocol.rs       the `kuro://` routes (`/result`, `/__sync`, `/__boot`, …)
│  ├─ bootstrap.js      injected `window.KuroNative` shim (was `preload.js`)
│  └─ player_bootstrap.js  injected `window.KuroPlayer` shim
├─ src/player/          the in-window player page (player.html/css/js)
├─ src/shell/mod.rs     tao window + wry webview + in-window child views
├─ build.rs             icon + VERSIONINFO for the exe
└─ tests/bridge.rs      headless parity tests
```

## Version

**Kuro TV Desktop 1.0.0**, serving the **1.5.8** Android web bundle. The two
numbers are separate: the app is native Rust with its own release line, while the
UI it runs is the pinned 1.5.8 bundle (`desktop/desktop.json` holds its SHA-256).

## Build it yourself

```powershell
# Windows 10/11, Rust stable (MSVC toolchain), Node 20+, WebView2 runtime
powershell -ExecutionPolicy Bypass -File .\build-desktop.ps1
```

That one command extracts the pinned bundle, runs the bridge tests, builds the
release exe, and writes `rust/dist/Kuro-TV-1.0.0-windows-x64.zip` plus its
sha256. Nothing is uploaded anywhere.

CI (`.github/workflows/build-desktop-rust.yml`) does the same on `windows-latest`
and keeps the zip as a workflow artifact; the repository is used for sources and
assets only, not for hosting releases.

## Manual build

```powershell
cd desktop; node scripts/sync-assets.cjs; cd ..
cd rust
cargo build --release          # the exe
cargo test --no-default-features   # headless bridge suite
```

`../desktop/assets` and `src/player` are found automatically at runtime; override
with `KURO_ASSETS_DIR` / `KURO_PLAYER_DIR` if you ship them elsewhere.

`cargo fmt --check` and `cargo clippy --no-default-features` run first in CI and are
advisory for now; the tests and the release build are the blocking gates.

## What is one window

| Surface | Where it lives |
| --- | --- |
| Library, search, account, settings | the main webview, `kuro://localhost/index.html` |
| Episode player | the **same** webview, navigated to `/__player/player.html`; `history.back()` returns to the library |
| Third-party server embeds | child webview built with `build_as_child`, positioned over `#embed-host` inside the window |
| Provider sign-in (MAL / Discord / AniList) | child webview overlay, inset inside the window |

No `tao::Window` is ever created for playback. The OS browser is opened only for
deliberate "open in browser" links, and as a fallback when a provider refuses an
embedded sign-in page (some detect the embedded view and stop).

### How sign-in closes the loop

MyAnimeList uses Kuro's own redirect (`app.lovelycrxshx.kuro://oauth/mal`); Discord
uses the redirect its application actually registers
(`discord-1569077670074122250:/authorize/callback`) because Discord's hosted page
rejects anything else with *Invalid OAuth2 redirect_uri*. WebView2 cannot load
that scheme, so the sign-in view's navigation handler catches it before the
navigation fails, hands the URL to `Accounts::oauth_callback`, closes the overlay,
and posts `window.kuroAccountEvent({…})` to the page — the same event the Android
activity delivers through its intent filter.

AniList uses the implicit grant: the page opens AniList in-window, the user copies
the token, and `anilistPin` verifies and stores it.

## Differences from the Android build

- **Discord Rich Presence** needs the Discord Social SDK that ships in the APK; the
  desktop build reports `enabled: false` instead of pretending.
- **Voice search** needs Android's speech recogniser (`hasVoiceSearch154 → false`).
- **Offline downloads** are not part of the shared bundle; episodes stream with a
  saved position.
- **Owner verification** (`GitHubAdmin568`) is not ported — `configure` is local to
  this machine.
- `video-effects537.js` gates its Web Audio path on
  `location.hostname === 'kuro.local'`; the shell serves the bundle from
  `kuro.localhost` on Windows, so that one check is expected to report "unavailable"
  there. Video-frame effects are unaffected.
- Ad blocking for server embeds is the bundle's `player-ad-guard541.js`, injected
  into every embed document. Electron additionally cancelled ad-host requests at
  the network layer; wry exposes no request filter, so that is page-level only.

## Data

Everything lives in `%APPDATA%\Kuro TV\` (`KURO_DATA_DIR` overrides it): progress,
intro/outro markers, settings, theme, imports. Progress keys are the same SHA-256
scheme the phone uses, and backups are the same `kuro-local-backup-1` document, so
they move in both directions.
