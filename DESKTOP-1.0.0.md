# Kuro TV Desktop 1.0.0 — tested surface

The desktop app is native Rust (WebView2), one window, and serves the pinned
**1.5.8** Android web bundle. This file records what was fixed from the first real
run on Windows, and the parts that are still unverified — no live source or
provider traffic is reachable from the build environment, so those paths are
covered by unit tests over recorded shapes, not by a live session.

## Fixed since the first Windows run

| Symptom | Cause | Fix |
| --- | --- | --- |
| Show and episode pages spun forever | `providers531.js` asks the native side for the adult-content classifier; the desktop bridge answered with an error, and that page code hides a title whenever the reply is not a clean record — so *every* title was rejected mid-render | `adultMetadata` is now a real AniList query (`src/bridge/catalog.rs::lookup_adult`), mirroring Android's `AdultMetadata.lookup`: aliases `a`/`m`, `id_in`/`idMal_in`, fields `id idMal isAdult …`, input limits (≤50 ids, 1…999 999 999, ≤4000 chars) and de-duplication |
| Discord "connect" only showed a notice | The account hub calls Discord's *direct link* action, not `account begin`; the desktop build treated that action as a no-op | New `Action::DiscordLink` starts the real flow and opens the sign-in page inside the window |
| Discord: "Invalid OAuth2 redirect_uri" | The default redirect was Kuro's own scheme, which the Discord application does not register | Default is now `discord-1569077670074122250:/authorize/callback` — the redirect Android's SDK flow uses — and the callback is normalised before parsing, so the token exchange completes |
| In-player search never returned | `selectSearchItem` hands the pick to the native side and waits for `window.kuroWatchSearchResult`; the desktop build dropped the call | New `Action::WatchSearchSelected` validates the item (https only, known source host, no userinfo/port, non-empty title) and answers the page |
| Show/episode data missing from some sources | No connect/receive timeout, single attempt, and one host missing from the allow-list | 12 s connect / 20 s response, 10 redirects, one retry on transport errors only, `www.animeparadise.moe` allowed |
| News feed truncated | A single malformed item aborted the whole feed; empty summaries and artwork were dropped | Malformed blocks are skipped, `<item/>` ignored, feed falls back to `content:encoded`, artwork chain now thumbnail → media:content → image enclosure → body image |

## Login

There is no Google sign-in in Kuro — not in the page, not in the APK (checked by
grep). In-app login means **Discord**, **MyAnimeList**, **AniList** (token) and the
local **email** account. All three providers run inside the window:

* MyAnimeList → `app.lovelycrxshx.kuro://oauth/mal`
* Discord → the application's registered mobile redirect (above)
* AniList → token paste, verified live against the AniList API

If a provider refuses an embedded sign-in page (some detect the embedded view and
stop), the overlay says so and the flow can finish in the system browser; the app
picks the result up when the browser returns to it. A sign-in page that cannot be
created at all also moves to the browser instead of dead-ending.

## Verified by tests (headless bridge, 37 tests)

Account begin/status/callback for each provider, redirect validation, adult-query
construction and limits, news parsing (malformed blocks, `content:encoded`, body
images, foreign links), source host/path allow-lists, watch progress/checkpoints,
settings clamping, cache accounting, diagnostics.

## Not verified

* A live session on Windows with real providers. Every provider and anime source
  is unreachable from the build environment (`SSL_ERROR_SYSCALL`), so the
  classifier, search and news fixes are proven against recorded shapes and the
  real Android code path, not against live traffic.
* Playback of third-party embeds (host-dependent, sandboxed child view).
* The Discord redirect is only correct if the Discord application keeps
  `discord-1569077670074122250:/authorize/callback` registered. If it is removed
  there, set your own redirect in **Settings → Accounts → Discord**.
