# Kuro TV · Desktop 1.5.8 — release notes

Kuro TV for Windows, built from the **published 1.5.8 web bundle**. The Android app,
the APK pipeline and the published v1.5.8 release are untouched: this is a separate
desktop shell that loads the same `assets/` from
`Kuro-tv-1.5.8-Source.zip` (SHA-256 `88aab5f6…736a3`) and provides the same
`window.KuroNative` bridge the Android WebView injects.

## Downloads

| file | what it is |
| --- | --- |
| `Kuro TV Setup 1.5.8.exe` | per-user installer, Start Menu shortcut, no admin rights |
| `Kuro TV 1.5.8.exe` | portable single file — no installation, run it from anywhere |
| `Kuro-TV-desktop-1.5.8-SHA256SUMS.txt` | checksums for both |

Verify before running:

```powershell
Get-FileHash 'Kuro TV 1.5.8.exe' -Algorithm SHA256
```

The builds are **unsigned**, so Windows SmartScreen shows *“Windows protected your PC”*
the first time: **More info → Run anyway**.

## What it does

- Home, Browse, search, Simulcasts, My Lists, title detail, franchise & watch order,
  episodes, the Watch page and its server switcher.
- Playback: built-in player for direct HLS/MP4 streams (hls.js bundled), a server
  player for third-party embeds, seek, volume, speed, quality, PiP, full screen,
  skip intro, auto-next with the Up Next card.
- Continue watching and resume positions with the same key scheme as Android, so a
  `.json` backup moves between phone and PC in both directions.
- AniList catalogue (seasonal, calendar, related, recommendations, details) and the
  anime-updates feed, opening articles in your browser.
- Themes: all twenty accents plus pure black, UI size, auto-next delay.
- Window size and position are remembered; keyboard shortcuts for everything.

## Desktop differences

- **Accounts (AniList / MAL / Discord)** and **Discord Rich Presence** need the
  Android build; the relevant screens show the app's own “available in the Android
  app” copy.
- **Offline downloads** are not part of the shared web bundle — desktop streams.
- **Phone alerts / background jobs** are Android-only; updates are shown in-app.
- Nothing is uploaded anywhere: no telemetry, no accounts required to browse.
