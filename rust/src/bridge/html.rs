//! Bridge injection: the desktop equivalent of `desktop/src/preload.js` and
//! `desktop/src/player-preload.js`.
//!
//! wry has no `contextBridge`; the shim is a small script injected before the
//! page runs. Every call is posted to the Rust side as
//! `{"kind","id","method","args"}` through wry's `ipc_handler`: `sync` gets its
//! answer pushed straight back, everything else is buffered for `/result/<id>`
//! and announced with the bundle's own `window.__nativeResult`.
//!
//! **Everything the page needs must be injected — the Android bundle is used
//! unmodified, so a missing method is a broken screen, not a graceful fallback.**

use super::Bridge;

/// Builds the `window.KuroNative` / `window.KuroDesktop` shim for `bridge`.
pub fn bootstrap(bridge: &Bridge) -> String {
    let version = json_string(&bridge.version);
    let accent = json_string(&bridge.accent());
    let amoled = bridge.amoled();
    let site_view = json_string(&bridge.site_view());
    let template = include_str!("bootstrap.js");
    template
        .replace("__KURO_VERSION__", &version)
        .replace("__KURO_ACCENT__", &accent)
        .replace("__KURO_AMOLED__", if amoled { "true" } else { "false" })
        .replace("__KURO_SITE_VIEW__", &site_view)
}

/// JSON string literal helper (serde_json is already a dependency).
pub fn json_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".into())
}

/// The player page's `window.KuroPlayer` shim.
#[allow(dead_code)]
pub fn player_bootstrap() -> &'static str {
    include_str!("player_bootstrap.js")
}

/// Runs after the library page finishes loading, like the Electron shell's
/// `dom-ready` + `did-finish-load` hooks.
pub const ON_DOM_READY: &str = "window.kuroSyncDesktopSite154 && window.kuroSyncDesktopSite154(true);\
window.kuroSyncDisplay155 && window.kuroSyncDisplay155();\
window.kuroRestoreStartup560 && window.kuroRestoreStartup560();\
window.__kuroLibraryReady = true;";

/// The same hook for the player document: `video-effects537.js` only enables its
/// own-origin audio path for `https://kuro.local/stream-player.html`, so the player
/// is told it is the real app and not an embed.
pub const ON_PLAYER_READY: &str = "document.documentElement && document.documentElement.setAttribute('data-kuro-shell','rust');\
window.__kuroPlayerReady = true;";

