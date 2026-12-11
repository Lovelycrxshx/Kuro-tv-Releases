//! Kuro TV 1.5.8 — desktop entry point.
//!
//! One process, one window. The 1.5.8 web bundle is served from `kuro://` and
//! talks to the Rust bridge through the same `window.KuroNative` API the Android
//! WebView exposes, so accounts, lists, progress, the catalogue and the player
//! all behave as they do on the phone.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(feature = "desktop")]
    {
        if let Err(error) = kuro_tv::shell::run() {
            eprintln!("Kuro TV could not start: {error}");
            std::process::exit(1);
        }
    }
    #[cfg(not(feature = "desktop"))]
    {
        eprintln!("This build has no window (built with --no-default-features).");
        std::process::exit(1);
    }
}
