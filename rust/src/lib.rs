//! Kuro TV · desktop.
//!
//! The app is the 1.5.8 Android web bundle in one native window. `bridge` is the
//! Rust replacement for `MainActivity`'s `JavascriptInterface` and its helper
//! classes; `shell` is the wry/tao window that serves the bundle over `kuro://`
//! and keeps the page's chrome and its third-party embeds in that same window.

pub mod bridge;

/// The window, the `kuro://` origin and the in-window child views. Built only with
/// the `desktop` feature so the bridge can be tested headless.
#[cfg(feature = "desktop")]
pub mod shell;

pub use bridge::Bridge;

/// Version reported to the page; matches the Android release this ports.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
