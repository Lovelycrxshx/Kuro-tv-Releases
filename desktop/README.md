# Kuro TV · Desktop

Kuro TV **1.5.8** for **Windows, macOS and Linux**.

This folder wraps the *same* open-source web UI that ships inside `Kuro-tv-1.5.8.apk`
in an Electron shell, and injects the same `window.KuroNative` bridge the Android
WebView provides. Nothing in the Android project, the APK pipeline or the published
GitHub releases is modified — the desktop build reads the web bundle out of
`../releases/Kuro-tv-1.5.8-Source.zip`, the archive published with the v1.5.8 release.

The version is **pinned**, not "newest wins": `desktop.json` holds the app version, the
archive name and the archive's SHA-256 (plus the APK digest and `versionCode` it belongs
to). `npm run sync-assets` refuses an archive whose digest does not match, and writes
`assets/.kuro-assets.json` so a stale extraction is never reused. `npm test` checks the
pin, the archive in `releases/` and the extracted bundle are all the same 1.5.8.

```
desktop/
├── scripts/          sync-assets (pinned, digest-checked), portable Windows
│                    builder, PE resource/icon writers, ZIP reader
├── src/
│   ├── main.js       Electron main process: window, https://kuro.local, player, menus
│   ├── preload.js    window.KuroNative  →  IPC
│   ├── player-preload.js
│   ├── bridge/       native logic ported from MainActivity / KuroCatalog / NewsSync
│   ├── player/       the desktop player window (built-in player + server player)
│   └── player-*.js
├── dev/              browser-preview bridge (development only)
├── devserver.js      `npm run web` — review the UI without Electron
└── test/             `npm test` — bridge unit tests, no Electron needed
```

---

## Quick start

Requirements: **Node.js 18+** and a desktop session (the app opens a real window).
The first `npm install` downloads the Electron runtime (~90 MB).

```sh
cd desktop
npm install          # electron + electron-builder (dev only — no runtime deps)
npm start            # opens Kuro TV
```

`npm start` first extracts the web UI from
`../releases/Kuro-tv-1.5.8-Source.zip` into `desktop/assets/` (that folder is ignored by
Git — nothing is duplicated in the repository). If the archive is not in the checkout,
download it from the release first, or point at a copy:

```sh
curl -LO https://github.com/Lovelycrxshx/Kuro-tv-Releases/releases/download/v1.5.8/Kuro-tv-1.5.8-Source.zip
KURO_SOURCE_ZIP=$PWD/Kuro-tv-1.5.8-Source.zip npm run sync-assets -- --force
```

The digest is checked before anything is extracted, so a modified archive is rejected
rather than silently shipping different code.

### Review the UI in a browser

```sh
npm run web          # http://localhost:4173
```

Serves the same bundle with the same bridge implemented over HTTP, so every screen,
list and dialog can be checked without packaging anything. This is a development
convenience; streaming and the player window are only fully wired in the Electron app.

### Windows: get a real `.exe`

Two ways, same app:

A Windows executable has to be built on Windows — it needs the Electron Windows
runtime, which is a 110 MB download from GitHub that only `electron-builder` on that
machine can fetch. Two one-click files are included:

| file | what it does |
| --- | --- |
| `run-windows.cmd` | installs dependencies if needed, then `npm start` — the app runs, no build |
| `build-windows.cmd` | installs dependencies, runs `npm run dist:win`, prints the `.exe` paths |

And on **any** machine, including Linux and macOS — no Windows, no wine:

```sh
npm run portable:win     # release/Kuro-TV-1.5.8-win64-portable.zip
```

That script downloads the Windows Electron runtime once (cached in `.cache/`), verifies
the web bundle against the 1.5.8 pin, installs the app, stamps the executable with the
product name, version and the seven-size icon (`scripts/pe-resource.cjs`, a small
resource writer — rcedit and wine are not needed) and zips the folder. Unzip on Windows
and run `Kuro TV\Kuro TV.exe`. A single-file `.exe` and the NSIS installer need Windows
tooling, so those come from the CI job below.

The same build runs in CI: the **Build Kuro desktop (Windows)** workflow
(`.github/workflows/build-desktop-windows.yml`) builds on `windows-latest`, verifies the
source archive, runs `npm test`, and uploads the installer, the portable `.exe` and a
SHA-256 checksum file as actions artifacts. Re-running it with *publish release* checked
attaches them to the `v1.5.8-desktop` release.

`build-windows.cmd` writes two files to `release\`:

- **`Kuro TV Setup 1.5.8.exe`** — installer, with Start Menu shortcut, per-user, no admin
- **`Kuro TV 1.5.8.exe`** — portable single file, no installation at all

Both are unsigned, so SmartScreen shows "Windows protected your PC" on first launch:
*More info* → *Run anyway*. Signing needs your own certificate (`CSC_LINK`).

### Build installers

```sh
npm run dist         # current platform
npm run dist:win     # NSIS installer + portable .exe  (Windows, or build-windows.cmd)
npm run dist:mac     # .dmg (x64 + arm64)
npm run dist:linux   # AppImage + .deb
```

Output lands in `desktop/release/`. Builds are **unsigned** — Windows SmartScreen and
macOS Gatekeeper will warn until you sign them with your own certificate
(`CSC_LINK` / `CSC_KEY_PASSWORD`, or `APPLE_ID` for notarisation).

### Share it as a ZIP

```sh
npm run pack-zip                 # release/Kuro-TV-desktop-<version>.zip
npm run pack-zip -- --no-assets  # sources only, assets re-extract on first start
```

The archive is written with Node's own zlib (no `zip` binary needed) and includes
`assets/`, so whoever unzips it can run `npm install && npm start` immediately, without
a copy of the Android release ZIP. Roughly 9 MB, 206 files.

Icons come from the APK's launcher icon (`res/drawable-nodpi/icon.png`), extracted to
`desktop/build/icon.png` by the same script; replace that file to rebrand the window
and installers. `npm run icons` regenerates `build/icon.ico` with the 256/128/64/48/32/
24/16 px entries Windows asks for (a pure-Node PNG resampler), and the Windows builds
stamp that icon plus the product name and version into the executable.

---

## How the desktop shell works

| Android | Desktop |
| --- | --- |
| WebView loads `https://kuro.local/index.html`, `shouldInterceptRequest` serves `assets/` | Electron intercepts the **`https`** scheme; requests to `kuro.local` are answered from `desktop/assets`, everything else is passed through untouched with `net.fetch` |
| `addJavascriptInterface(new Bridge(), "KuroNative")` | `contextBridge` exposes `window.KuroNative`; synchronous calls use `ipcRenderer.sendSync`, network calls reply through `window.__nativeResult(id, err)` exactly like `reply()` |
| `KuroNative.get(id, url)` → `responses.put(id, bytes)` → page fetches `/result/<id>` | Same contract. The main process fetches with the Android user agent, the same host allow-list, the same size caps, URL validation and the Library 11 XOR+gzip / Library 12 compaction decoders |
| `KuroCatalog573` (AniList GraphQL) | `src/bridge/catalog.js` — same queries, same limits, same validation |
| `NewsSync` + `NewsParser` (RSS/Atom/RDF + Aniplex index) | `src/bridge/news.js` — bounded fetch, same host allow-lists, cached in the app data file |
| `KuroPlayback561` (progress keys, intro/outro ranges, checkpoint export & merge) | `src/bridge/core.js` — identical SHA-256 key scheme, so a `.json` backup moves between phone and desktop |
| Media3 / ExoPlayer + WebView embeds | Player window: `<video>` + bundled hls.js for direct `.m3u8`/`.mp4` (including Library 8's Zenkai proxy), and a locked-down `<webview>` for third-party servers |
| `player-ad-guard541.js` injected at document start | Ad hosts blocked at the network layer for the embed session, plus the same guard script injected on every embed navigation; pop-ups denied |
| Library 11 challenge WebView (`verifyLibrary11`) | Opens a verification window on the same session, so the cookies are reused by the source fetcher |

Everything the page can ask for is the same bridge surface, feature-detected by the
bundle (`typeof KuroNative.x === 'function'`), so a missing method degrades to the
app's own “not available here” copy instead of breaking a screen.

---

## What works on desktop

**Fully working**

- Home, Browse, Search, Simulcasts, My Lists, title detail, episodes, Watch page
- Library fetching from every source the Android build supports (same allow-list)
- AniList catalogue: seasonal, calendar, related / watch order, recommendations, details
- Playback: built-in player for direct streams (seek, volume, speed, quality, PiP,
  full screen, skip intro), server player for third-party embeds, episode and server
  switching, auto-next with the Up Next card
- Continue watching / resume positions, intro ranges, checkpoint backup & restore
- Local `.json` export & import through native file dialogs
- Anime updates feed (Crunchyroll, Anime Corner, Anime Trending, MyAnimeList,
  TOHO store, Aniplex, KADOKAWA), opening articles in your browser
- Themes: all twenty accents + pure black, UI size, auto-next delay
- Profile art picker, diagnostics, cache clearing, settings persistence
- Window size/position memory, menus, and keyboard shortcuts

**Desktop-specific behaviour**

| Area | Detail |
| --- | --- |
| Accounts (AniList / MAL / Discord) | Not exposed, so the app shows its built-in “available in the Android app” copy. There is no OAuth redirect handler on desktop yet. |
| Discord Rich Presence | Not implemented (the Android build uses a native Discord SDK). The section stays inert. |
| Offline downloads | Android's download manager is not part of the shared bundle; desktop streams instead. |
| Phone alerts | Android notification jobs; desktop shows the feed in-app only. |
| Display DPI controls | Windows manages resolution; UI size, auto-next delay and Up Next scale still apply. |
| Encrypted DNS | “Always” appends Chromium's DoH switches for the next launch; “Smart” follows the OS resolver. |
| 18+ classification | Not available (same message as an Android build without the classifier). |

---

## Tests

```sh
npm test        # 23 checks, no Electron binary and no display needed
```

`test/bridge.test.cjs` covers the native logic (source URL allow-list, AniList query
shapes, progress keys and checkpoint merge, asset traversal, news parsing, store
recovery). `test/shell.test.cjs` loads `src/main.js` against a stub `electron` module
and drives the real IPC handlers and the `https://kuro.local` protocol handler, so a
broken bridge contract fails in CI instead of at runtime — and checks the 1.5.8 pin
(`desktop.json`, the archive in `releases/`, the extracted bundle). `test/pe.test.cjs`
parses a stamped executable back (resource tree, icon group, version strings).
`test/portable.test.cjs` runs the whole Windows build against a fabricated runtime ZIP
and asserts the shipped layout, so the cross-platform build path is tested on Linux.

---

## Data & privacy

Everything is stored in one JSON document inside the OS app-data folder:

- Windows `%APPDATA%\Kuro TV\kuro-desktop.json`
- macOS `~/Library/Application Support/Kuro TV/kuro-desktop.json`
- Linux `~/.config/Kuro TV/kuro-desktop.json`

It holds settings, the watch list / history local storage is separate (in the
`kuro.local` origin's Local Storage), progress checkpoints and the news cache. Nothing
is uploaded anywhere; the only outbound requests are the ones a screen asks for —
library pages, AniList metadata, publisher feeds, GitHub for the update check, and the
video segments of the stream you press play on. No telemetry, no analytics, no server.

Deleting that folder (or *Settings → Temporary cache*) resets the app. A local backup
exported on Android imports here and vice-versa (same `format` field and checkpoint keys).

---

## Keyboard

| Keys | Action |
| --- | --- |
| `Ctrl/⌘ 1…5` | Home · My Lists · Browse · Simulcasts · Account |
| `Ctrl/⌘ N` | Anime updates |
| `Ctrl/⌘ R`, `F5` | Reload |
| `Ctrl/⌘ F` | Focus search |
| `Ctrl/⌘ +/-/0` | Zoom |
| `F11` | Full screen |
| In the player: `Space` `←/→` `↑/↓` `F` `M` `N` `P` `S` `Esc` | Play/pause, seek 10 s, volume, full screen, mute, next/previous episode, skip intro, exit |

---

## Troubleshooting

**The window is empty.**
Run `npm run sync-assets` — `desktop/assets/` must contain `index.html`. Then
`npm start` again (or run with `--dev` for DevTools).

**A server says “This stream did not start”.**
Most third-party hosts do not send CORS headers, so the built-in player cannot pull
their segments directly. Pick the same server in the player's **Servers** list and it
loads in the server player (an embedded WebView-like frame) instead.

**A library asks for verification.**
Use **Verify Library 11** on the Watch page: complete the check in that window, close
it, then retry. Cookies from that window are reused by the source fetcher.

**Linux: “The SUID sandbox helper binary was found, but is not configured correctly”.**
Install the Electron dependencies for your distribution, or run
`sudo chown root:root node_modules/electron/dist/chrome-sandbox && sudo chmod 4755 node_modules/electron/dist/chrome-sandbox`.

**Nothing loads on a company network.**
The app talks directly to the library domains; a proxy must be configured at the OS
level. `Settings → Network` still stores the DoH preference.

---

## Notes on distribution

- GPL-3.0, like the rest of Kuro. Ship the source with any binary you distribute.
- The desktop build is **not** published by this repository's release workflow; the
  APK pipeline and the published releases are untouched. Build from source and hand
  out the installer yourself.
- Kuro is a front-end only. It does not host, upload or control any media; every
  request is made locally by your own copy of the app.
