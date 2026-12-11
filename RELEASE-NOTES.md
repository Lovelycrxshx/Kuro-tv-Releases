# Kuro TV 1.5.8 · desktop

**Download:** <https://github.com/Lovelycrxshx/Kuro-tv-Releases/releases/tag/v1.5.8-rust>
— unzip, keep `assets/` and `player/` next to `Kuro TV.exe`, run it. Windows 10/11.

## Rust shell (replaces the Electron shell)

The desktop app is now a single native process: **one window**, no Electron, no
separate player window, no browser tabs.

- **One window for everything.** The library, the player and every third-party
  server embed live in the same window. Opening an episode swaps the document in
  place (`history.back()` returns you to the library); embeds are child views
  positioned over the player, not pop-ups.
- **Accounts work.** MyAnimeList, Discord and AniList sign-in happens *inside the
  window*: the provider page is an inset view, the redirect is caught before the
  OS rejects it, and the token exchange runs in Rust. Email sign-up/sign-in,
  list import (MAL paging, AniList chunks), tracker sync/search, owner setup and
  disconnect are all real.
- **Settings work.** UI size, auto-next delay, Up Next scale, site view (desktop
  layout default), theme accent, AMOLED, external-link policy, cache clearing,
  diagnostics, backups — the same JSON the phone reads and writes.
- **Progress and checkpoints** use the phone's exact SHA-256 key scheme and the
  same `kuro-local-backup-1` document, so backups move in both directions
  (`checkpointsExport152` / `checkpointsMerge152`).
- **Catalogue and news** are native: AniList GraphQL with the Android limits, and
  the same RSS/Atom/RDF publisher set with the same host allow-lists.

## Known differences

- Discord Rich Presence needs the Discord Social SDK shipped in the APK; the
  desktop build reports it as unavailable instead of pretending.
- Voice search needs Android's speech recogniser (`hasVoiceSearch154 = false`).
- Offline downloads are not part of the shared web bundle; episodes stream with a
  saved position.
- Owner verification (GitHub device flow) is not ported; account setup is local to
  the machine.
- Server embeds are guarded by the bundle's own ad script
  (`player-ad-guard541.js`, re-injected per document). The Electron shell also
  blocked ad hosts at the network layer; wry has no request filter, so that second
  layer is not present.
- `video-effects537.js` only turns on its Web Audio path when the page is served
  from `kuro.local`; Windows serves the bundle as `kuro.localhost`, so that one
  effect reports itself unavailable. Video-frame effects are unaffected.

## If something looks wrong

`%APPDATA%\Kuro TV\kuro.json` holds everything the app remembers; delete it (or
use **Settings → Backups** first) to start clean. The exe needs the `assets/` and
`player/` folders beside it — that is what the zip contains.
