//! The native side of Kuro — a Rust port of the Android `Bridge`
//! (`MainActivity.Bridge`, `KuroPlayback561`, `KuroCatalog573`, `KuroAccounts`).
//!
//! The web bundle in `assets/` is used unmodified. It calls `window.KuroNative.*`
//! exactly as it does inside the Android WebView; the shell injects a shim that
//! forwards those calls here over the webview's IPC channel.

pub mod accounts;
pub mod catalog;
pub mod http;
pub mod net;
pub mod news;
pub mod protocol;
pub mod store;

use std::collections::HashMap;
use std::sync::Mutex;

pub mod html;

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use store::{now_ms, Store};

pub const MAX_POSITION_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;
pub const MAX_PENDING_RESULTS: usize = 64;

/// The web bundle this build serves. The desktop app has its own version now
/// (1.0.0), so the two must not be conflated in diagnostics.
pub const BUNDLE_VERSION: &str = "1.5.8";

pub struct Bridge {
    pub store: Store,
    pub accounts: accounts::Accounts,
    pub news: news::News,
    pub version: String,
    results: Mutex<HashMap<String, (String, u64)>>,
    /// The last errors the page was told about, newest last. Nothing in the
    /// bundle shows them, so the shell puts the newest one on screen instead of
    /// leaving a blank page with no explanation.
    failures: Mutex<Vec<String>>,
    pub cookie: Mutex<String>,
    pub platform: String,
}

fn sha256(value: &str) -> String {
    let digest = Sha256::digest(value.as_bytes());
    hex::encode(digest)
}

fn clamp_f64(value: f64, min: f64, max: f64) -> f64 {
    if !value.is_finite() {
        return min;
    }
    value.max(min).min(max).round()
}

impl Bridge {
    pub fn new(store: Store) -> Bridge {
        let news = news::News::new(store.clone());
        Bridge {
            accounts: accounts::Accounts::new(store.clone()),
            news,
            store,
            version: env!("CARGO_PKG_VERSION").to_string(),
            results: Mutex::new(HashMap::new()),
            failures: Mutex::new(Vec::new()),
            cookie: Mutex::new(String::new()),
            platform: platform_name().to_string(),
        }
    }

    pub fn data_dir(&self) -> std::path::PathBuf {
        store::data_dir()
    }

    /* ------------------------------------------------------------- results */

    pub fn remember(&self, id: &str, text: String) {
        if !valid_result_id(id) {
            return;
        }
        let mut results = match self.results.lock() {
            Ok(results) => results,
            Err(_) => return,
        };
        if results.len() >= MAX_PENDING_RESULTS {
            if let Some(oldest) = results.iter().min_by_key(|(_, (_, at))| *at).map(|(k, _)| k.clone()) {
                results.remove(&oldest);
            }
        }
        results.insert(id.to_string(), (text, now_ms()));
        if results.len() > 8 {
            let cutoff = now_ms().saturating_sub(5 * 60 * 1000);
            results.retain(|_, (_, at)| *at >= cutoff);
        }
    }

    pub fn take_result(&self, id: &str) -> Option<String> {
        self.results.lock().ok()?.remove(id).map(|(text, _)| text)
    }

    /// Records an error the page was handed, and names the call it came from so
    /// the message on screen is actionable instead of "something failed".
    pub fn note_failure(&self, method: &str, reason: &str) {
        let Ok(mut list) = self.failures.lock() else {
            return;
        };
        let label = match method {
            "get" => "Loading from the source",
            "catalog573" => "Catalogue",
            "news" | "newsMetadata" => "News",
            "adultMetadata" => "Title check",
            "account" => "Accounts",
            other => other,
        };
        list.push(format!("{label}: {reason}"));
        if list.len() > 4 {
            list.remove(0);
        }
    }

    /// The newest errors, for the shell's on-screen panel.
    pub fn failures(&self) -> Vec<String> {
        self.failures
            .lock()
            .map(|list| list.clone())
            .unwrap_or_default()
    }

    /// A fresh page load starts with a clean failure list, otherwise a stale
    /// message from the previous navigation would outlive its cause.
    pub fn clear_failures(&self) {
        if let Ok(mut list) = self.failures.lock() {
            list.clear();
        }
    }

    /* ---------------------------------------------------------- networking */

    pub fn fetch_source(&self, url: &str) -> Result<String, String> {
        let cookie = self.cookie.lock().map(|c| c.clone()).unwrap_or_default();
        net::fetch_source(url, &cookie)
    }

    pub fn set_cookie(&self, cookie: String) {
        if let Ok(mut current) = self.cookie.lock() {
            *current = cookie;
        }
    }

    /* ------------------------------------------------------- cookie (miruro) */

    /// The shell feeds this from the webview's cookie store so `/proxy` requests
    /// to miruro carry the verification cookie, like `cookieProvider` in Electron.
    pub fn cookie(&self) -> String {
        self.cookie.lock().map(|value| value.clone()).unwrap_or_default()
    }

    /* ------------------------------------------------------ progress + keys */

    /// `KuroPlayback561.key()`: SHA-256 over `source\nshowIdentity\nepisode`.
    pub fn progress_key(&self, source: &str, show_identity: &str, episode: &str) -> String {
        if !valid_source_id(source) || show_identity.is_empty() || show_identity.len() > 4096 {
            return String::new();
        }
        if !valid_episode(episode) {
            return String::new();
        }
        sha256(&format!("{source}\n{show_identity}\n{episode}"))
    }

    fn playback(&self) -> Map<String, Value> {
        self.store.playback()
    }

    pub fn progress(&self, source: &str, show_identity: &str, episode: &str) -> f64 {
        let key = self.progress_key(source, show_identity, episode);
        if key.is_empty() {
            return 0.0;
        }
        let value = self.playback().get(&key).and_then(|v| v.as_f64()).unwrap_or(0.0);
        if (5000.0..=MAX_POSITION_MS).contains(&value) {
            value
        } else {
            0.0
        }
    }

    /// `KuroPlayback561.save()`: sub-five-second positions mean "not started".
    pub fn save_progress(&self, key: &str, position: f64, duration: f64) {
        if !valid_progress_key(key) {
            return;
        }
        let ms = position.round();
        if !ms.is_finite() || !(0.0..=MAX_POSITION_MS).contains(&ms) {
            return;
        }
        let total = duration.round();
        if total > 0.0 && total <= MAX_POSITION_MS && ms > total + 10_000.0 {
            return;
        }
        let mut map = self.playback();
        if ms < 5000.0 {
            if map.remove(key).is_none() {
                return;
            }
        } else {
            map.insert(key.to_string(), serde_json::json!(ms as u64));
        }
        self.store.set("playback", Value::Object(map));
    }

    /// Intro/outro markers, stored as `intro-start:<hash>` + `intro-end:<hash>`
    /// milliseconds exactly like the Android `SharedPreferences` record.
    pub fn intro_range(&self, source: &str, show_identity: &str, episode: &str) -> Option<Value> {
        let key = self.progress_key(source, show_identity, episode);
        if key.is_empty() {
            return None;
        }
        let map = self.playback();
        let start = map.get(&format!("intro-start:{key}")).and_then(|v| v.as_f64())?;
        let end = map.get(&format!("intro-end:{key}")).and_then(|v| v.as_f64())?;
        if start < 0.0 || end <= start {
            return None;
        }
        Some(serde_json::json!({ "start": start / 1000.0, "end": end / 1000.0 }))
    }

    pub fn set_range(
        &self,
        kind: &str,
        source: &str,
        show_identity: &str,
        episode: &str,
        start: f64,
        end: f64,
    ) {
        if kind != "intro" && kind != "outro" {
            return;
        }
        let key = self.progress_key(source, show_identity, episode);
        if key.is_empty() {
            return;
        }
        let mut map = self.playback();
        let start_ms = (start * 1000.0).round();
        let end_ms = (end * 1000.0).round();
        if !start_ms.is_finite() || !end_ms.is_finite() || start_ms < 0.0 || end_ms <= start_ms {
            map.remove(&format!("{kind}-start:{key}"));
            map.remove(&format!("{kind}-end:{key}"));
        } else {
            map.insert(format!("{kind}-start:{key}"), serde_json::json!(start_ms as u64));
            map.insert(format!("{kind}-end:{key}"), serde_json::json!(end_ms as u64));
        }
        self.store.set("playback", Value::Object(map));
    }

    /* --------------------------------------------------------- checkpoints */

    /// `KuroPlayback561.exportCheckpoints152()` — a flat `{ key: ms }` object for
    /// the shared backup format, capped at 2000 entries.
    pub fn checkpoints_export(&self) -> Value {
        let mut out = Map::new();
        let mut count = 0;
        for (key, value) in self.playback() {
            if count >= 2000 {
                break;
            }
            if !valid_checkpoint_key(&key) {
                continue;
            }
            let Some(ms) = value.as_f64() else { continue };
            if !(0.0..=MAX_POSITION_MS).contains(&ms) {
                continue;
            }
            if valid_progress_key(&key) && ms < 5000.0 {
                continue;
            }
            out.insert(key, serde_json::json!(ms.round() as u64));
            count += 1;
        }
        Value::Object(out)
    }

    /// `KuroPlayback561.mergeCheckpoints152()` — never overwrites an existing key.
    pub fn checkpoints_merge(&self, raw: &str) -> Result<usize, String> {
        if raw.is_empty() || raw.len() > 2_000_000 {
            return Ok(0);
        }
        let Ok(Value::Object(parsed)) = serde_json::from_str::<Value>(raw) else {
            return Ok(0);
        };
        let mut map = self.playback();
        let mut merged = 0;
        let mut seen = 0;
        for (key, value) in parsed {
            if seen >= 2000 {
                break;
            }
            seen += 1;
            if !valid_checkpoint_key(&key) {
                continue;
            }
            let Some(ms) = value.as_f64() else { continue };
            if !(0.0..=MAX_POSITION_MS).contains(&ms) {
                continue;
            }
            if valid_progress_key(&key) && ms < 5000.0 {
                continue;
            }
            if map.contains_key(&key) {
                continue;
            }
            map.insert(key, serde_json::json!(ms.round() as u64));
            merged += 1;
        }
        if merged > 0 {
            self.store.set("playback", Value::Object(map));
        }
        Ok(merged)
    }

    /* ----------------------------------------------------------- settings */

    pub fn settings(&self) -> Map<String, Value> {
        self.store.get_object("settings")
    }

    pub fn apply_settings(&self, raw: &str) {
        if raw.len() > 10_000 {
            return;
        }
        let Ok(Value::Object(map)) = serde_json::from_str::<Value>(raw) else {
            return;
        };
        self.store.set("settings", Value::Object(map));
    }

    pub fn site_view(&self) -> String {
        match self.settings().get("siteView").and_then(|v| v.as_str()) {
            Some("mobile") => "mobile".into(),
            Some("desktop") => "desktop".into(),
            _ => "desktop".into(),
        }
    }

    pub fn initial_settings(&self) -> Value {
        json!({ "siteView": self.site_view() })
    }

    pub fn accent(&self) -> String {
        let value = self.store.get_string("theme.accent", "violet");
        if valid_slug(&value, 24) {
            value
        } else {
            "violet".into()
        }
    }

    pub fn set_accent(&self, value: &str) {
        if valid_slug(value, 24) {
            self.store.set("theme.accent", Value::String(value.into()));
        }
    }

    pub fn amoled(&self) -> bool {
        self.store.get_bool("theme.amoled", false)
    }

    pub fn set_amoled(&self, on: bool) {
        self.store.set("theme.amoled", Value::Bool(on));
    }

    /* --------------------------------------------------------- diagnostics */

    pub fn diagnostics(&self) -> String {
        format!(
            "Kuro Desktop {} (bundle {}) · {} · Rust {} · {}",
            self.version,
            BUNDLE_VERSION,
            self.platform,
            rustc_channel(),
            std::env::consts::OS
        )
    }

    /* ------------------------------------------------------------ dispatch */

    /// Synchronous methods the page expects to answer immediately.
    pub fn sync(&self, method: &str, args: &[Value]) -> Option<String> {
        match method {
            "appVersion" => Some(self.version.clone()),
            "progress15" => Some(json!(self.progress(
                args.first().and_then(|v| v.as_str()).unwrap_or(""),
                args.get(1).and_then(|v| v.as_str()).unwrap_or(""),
                args.get(2).and_then(|v| v.as_str()).unwrap_or(""),
            ))
            .to_string()),
            "siteView154" => Some(self.site_view()),
            "initialSettings" => Some(self.initial_settings().to_string()),
            "diagnostics560" => Some(self.diagnostics()),
            "themeAccent111" => Some(self.accent()),
            "themeAmoled152" => Some(self.amoled().to_string()),
            "checkpointsExport152" => Some(self.checkpoints_export().to_string()),
            "checkpointsMerge152" => Some(
                self.checkpoints_merge(args.first().and_then(|v| v.as_str()).unwrap_or(""))
                    .unwrap_or(0)
                    .to_string(),
            ),
            "perfGet154" => Some(self.perf().to_string()),
            "perfSet154" => Some(self.set_perf(args.first().and_then(|v| v.as_str()).unwrap_or("")).to_string()),
            "clearTempCache154" => Some(self.clear_cache().to_string()),
            "hasVoiceSearch154" => Some("false".into()),
            "newsSettings" => Some(self.news.status().to_string()),
            "displayInfo155" => Some(self.display_info().to_string()),
            "saveDisplay155" => Some(self.save_display(args).to_string()),
            "discordRpcEnabled563" => Some("false".into()),
            "discordOptions564" => Some("{}".into()),
            "discordHistory564" => Some("No connection events yet.".into()),
            "discordRpcStatus563" => {
                Some("Discord Rich Presence needs the Android build's Discord SDK.".into())
            }
            "discordLinkStatus154" => Some(DISCORD_LINK_STATUS.to_string()),
            "setDiscordOption564" => Some("false".into()),
            "setDiscordDownloadUrl564" => Some("false".into()),
            _ => None,
        }
    }

    pub fn perf(&self) -> Value {
        let mode = self.store.get_string("perf.dohMode", "auto");
        let doh_mode = if mode == "off" || mode == "always" { mode } else { "auto".into() };
        json!({
            "dohMode": doh_mode,
            "isTv": false,
            "lowRam": false,
            "ramMb": total_ram_mb(),
            "cacheMb": self.cache_size_mb(),
        })
    }

    pub fn set_perf(&self, raw: &str) -> Value {
        if !raw.is_empty() && raw.len() <= 2000 {
            if let Ok(Value::Object(parsed)) = serde_json::from_str::<Value>(raw) {
                if let Some(mode) = parsed.get("dohMode").and_then(|v| v.as_str()) {
                    if mode == "off" || mode == "auto" || mode == "always" {
                        self.store.set("perf.dohMode", Value::String(mode.into()));
                    }
                }
            }
        }
        self.perf()
    }

    fn cache_size_mb(&self) -> f64 {
        let bytes = self.store.get_number("cache.bytes", 0.0);
        (bytes / 1_048_576.0 * 10.0).round() / 10.0
    }

    pub fn clear_cache(&self) -> Value {
        let before = self.store.get_number("cache.bytes", 0.0);
        self.store.set("cache.bytes", json!(0));
        if let Ok(mut results) = self.results.lock() {
            results.clear();
        }
        json!({ "freedMb": (before / 1_048_576.0 * 10.0).round() / 10.0, "ok": true })
    }

    fn display(&self) -> Map<String, Value> {
        let saved = self.store.get_object("display");
        let mut out = Map::new();
        out.insert(
            "uiScale".into(),
            json!(clamp_f64(saved.get("uiScale").and_then(|v| v.as_f64()).unwrap_or(100.0), 75.0, 135.0) as i64),
        );
        out.insert(
            "autoNextSec".into(),
            json!(clamp_f64(saved.get("autoNextSec").and_then(|v| v.as_f64()).unwrap_or(8.0), 3.0, 20.0) as i64),
        );
        out.insert(
            "upNextScale".into(),
            json!(clamp_f64(saved.get("upNextScale").and_then(|v| v.as_f64()).unwrap_or(100.0), 80.0, 125.0) as i64),
        );
        out
    }

    /// `KuroDisplay155.infoJson()` — the page only reads these keys.
    pub fn display_info(&self) -> Value {
        let display = self.display();
        let ui_scale = display.get("uiScale").and_then(|v| v.as_i64()).unwrap_or(100);
        json!({
            "dpi": 0,
            "dpiMode": "system",
            "systemDpi": 160,
            "baseDpi": 160,
            "uiScale": ui_scale,
            "effectiveDpi": (160.0 * (ui_scale as f64 / 100.0)).round() as i64,
            "widthDp": 0,
            "heightDp": 0,
            "autoNextEnabled": self.auto_next(),
            "autoNextSec": display.get("autoNextSec").and_then(|v| v.as_i64()).unwrap_or(8),
            "upNextScale": display.get("upNextScale").and_then(|v| v.as_i64()).unwrap_or(100),
            "physicalWidth": 0,
            "physicalHeight": 0,
        })
    }

    pub fn save_display(&self, args: &[Value]) -> Value {
        let number = |index: usize, fallback: f64| {
            args.get(index).and_then(|v| v.as_f64()).unwrap_or(fallback)
        };
        let mut display = Map::new();
        display.insert("dpi".into(), json!(clamp_f64(number(0, 0.0), 0.0, 640.0) as i64));
        display.insert("uiScale".into(), json!(clamp_f64(number(1, 100.0), 75.0, 135.0) as i64));
        display.insert("autoNextSec".into(), json!(clamp_f64(number(2, 8.0), 3.0, 20.0) as i64));
        display.insert("upNextScale".into(), json!(clamp_f64(number(3, 100.0), 80.0, 125.0) as i64));
        self.store.set("display", Value::Object(display));
        self.display_info()
    }

    pub fn auto_next(&self) -> bool {
        self.store.get_bool("autoNext", true)
    }

    pub fn set_auto_next(&self, on: bool) {
        self.store.set("autoNext", Value::Bool(on));
    }

    /// What the in-window player needs before its first frame.
    pub fn player_resume(&self, source: &str, show_identity: &str, episode: &str) -> Value {
        let key = self.progress_key(source, show_identity, episode);
        json!({
            "key": key,
            "position": if key.is_empty() { 0.0 } else { self.progress(source, show_identity, episode) },
            "intro": if key.is_empty() { Value::Null } else { self.intro_range(source, show_identity, episode).unwrap_or(Value::Null) },
            "autoNext": self.auto_next(),
            "autoNextSec": self.display().get("autoNextSec").cloned().unwrap_or(json!(8)),
            "upNextScale": self.display().get("upNextScale").cloned().unwrap_or(json!(100)),
        })
    }

    /// Asynchronous work: catalogue, network, news, accounts.
    pub fn call(&self, method: &str, args: &[Value]) -> Result<String, String> {
        match method {
            "get" => {
                let url = args.get(1).and_then(|v| v.as_str()).unwrap_or("");
                self.fetch_source(url)
            }
            "catalog573" => catalog::lookup(
                args.get(1).and_then(|v| v.as_str()).unwrap_or(""),
                args.get(2).and_then(|v| v.as_str()).unwrap_or(""),
            ),
            "news" => {
                let mode = args.get(1).and_then(|v| v.as_str()).unwrap_or("cache");
                if mode == "cache" {
                    Ok(self.news.cached().to_string())
                } else {
                    self.news.refresh(mode == "force").map(|v| v.to_string())
                }
            }
            "newsMetadata" => catalog::lookup_news(args.get(1).and_then(|v| v.as_str()).unwrap_or("")),
            "adultMetadata" => catalog::lookup_adult(
                args.get(1).and_then(|v| v.as_str()).unwrap_or(""),
            ),
            "account" => {
                let action = args.get(1).and_then(|v| v.as_str()).unwrap_or("");
                // `begin` wants the provider; the page may send either `{provider}`
                // in the payload or nothing at all (defaults to MyAnimeList).
                if action == "begin" {
                    let provider = args
                        .get(2)
                        .and_then(|v| v.as_str())
                        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                        .and_then(|p| p.get("provider").and_then(|v| v.as_str()).map(str::to_string))
                        .unwrap_or_default();
                    return self.accounts.begin(&provider).map(|v| v.to_string());
                }
                let payload: Value = args
                    .get(2)
                    .and_then(|v| v.as_str())
                    .and_then(|raw| serde_json::from_str(raw).ok())
                    .unwrap_or_else(|| json!({}));
                self.accounts.handle(action, &payload).map(|v| v.to_string())
            }
            _ => Err("Unsupported request".into()),
        }
    }

    /// Fire-and-forget actions (theme, settings, player hand-off, external links).
    pub fn action(&self, method: &str, args: &[Value]) -> Option<Action> {
        let text = |index: usize| args.get(index).and_then(|v| v.as_str()).unwrap_or("").to_string();
        Some(match method {
            "themeAccent111" => Action::SetAccent(text(0)),
            "themeAmoled152" => Action::SetAmoled(args.first().and_then(|v| v.as_bool()).unwrap_or(false)),
            "applySettings560" => Action::ApplySettings(text(0)),
            "setAutoNextEnabled155" => Action::SetAutoNext(args.first().and_then(|v| v.as_bool()).unwrap_or(false)),
            "play" => Action::Play(text(0)),
            "addServers" => Action::AddServers(text(0), text(1)),
            "openExternal" => Action::OpenExternal(text(0)),
            "openNewsUrl" => Action::OpenExternal(text(0)),
            "verifyLibrary11" => Action::VerifyLibrary11,
            // Picking a search result while the player is open: Android closes the
            // player and hands the validated item back to the library. Dropping
            // this made in-player search look broken.
            "watchSearchSelected" => Action::WatchSearchSelected(text(0), text(1)),
            "backupFile560" => Action::BackupFile(text(0), text(1)),
            "pickProfileImage155" => Action::PickProfileImage(text(0)),
            "settingsAction560" => Action::SettingsAction(text(0)),
            "accountBrowser" => Action::AccountBrowser(text(0)),
            "accountClose" => Action::AccountClose,
            "copyAccountRedirect" => Action::CopyRedirect(text(0)),
            "updateButton15" | "updates572" => Action::CheckUpdates,
            "dismissEntry15" | "forgetDeadHosts610" | "profileArt581" | "profileHeader560"
            | "watchMenuNavigate560" | "watchSearchClosed"
            | "watchAccountClosed" | "watchNewsClosed" | "setDiscordRpcEnabled563"
            | "setNewsAlerts" | "previewAutoNext155" | "focusPlayer" => Action::Noop,
            "openDisplayDialog155" => Action::Notice(
                "Display & UI size".into(),
                "UI size, the auto-next delay and the Up Next card scale live in Settings → Display & auto-play next.".into(),
            ),
            "voiceSearch154" => Action::Notice(
                "Voice search".into(),
                "Voice search needs Android's speech recogniser. Type in the search field on desktop.".into(),
            ),
            // The account hub's Discord button calls this, not `account begin`.
            // Android starts the social-SDK OAuth here (`KuroDiscordOAuth564`), so
            // the desktop build starts its own OAuth instead of showing a dead end.
            "discordAction564" => Action::DiscordLink(text(0)),
            "openAccountHelp" => {
                let kind = text(0);
                let address = match kind.as_str() {
                    "discord" => "https://discord.com/developers/applications",
                    "mal" => "https://myanimelist.net/apiconfig",
                    "anilist" => "https://anilist.co/settings/developer",
                    _ => "",
                };
                if address.is_empty() {
                    Action::Noop
                } else {
                    Action::OpenExternal(address.into())
                }
            }
            "openAnirakuTitle" => {
                let id = text(0);
                if valid_digits(&id, 8) {
                    Action::OpenExternal(format!("https://www.aniraku.tech/anime/{}", trim_zeros(&id)))
                } else {
                    Action::Noop
                }
            }
            "openLibrary11Episode" => {
                let id = text(0);
                let episode = text(1);
                if valid_slug_id(&id, 80) && valid_episode_number(&episode) {
                    Action::OpenExternal(format!(
                        "https://www.miruro.cx/watch/{}?ep={}",
                        id,
                        trim_zeros(&episode)
                    ))
                } else {
                    Action::Noop
                }
            }
            "openLibrary12Episode" => {
                let id = text(0);
                let episode = text(1);
                if valid_digits(&id, 8) && valid_episode_number(&episode) {
                    Action::OpenExternal(format!(
                        "https://kitsunee.moe/anime/watch?anime={}&ep={}",
                        id,
                        trim_zeros(&episode)
                    ))
                } else {
                    Action::Noop
                }
            }
            "openExternalSource" => {
                let code = text(0);
                let target = match code.as_str() {
                    "anicult" => "https://anicult.vercel.app/",
                    "aniraku" => "https://www.aniraku.tech/",
                    "justanime" => "https://justanime.to/",
                    "paradise" => "https://www.animeparadise.moe/",
                    _ => "",
                };
                if target.is_empty() {
                    Action::Noop
                } else {
                    Action::OpenExternal(target.into())
                }
            }
            _ => return None,
        })
    }
}

/// What the shell should do for a fire-and-forget bridge call.
pub enum Action {
    SetAccent(String),
    SetAmoled(bool),
    ApplySettings(String),
    SetAutoNext(bool),
    Play(String),
    AddServers(String, String),
    OpenExternal(String),
    VerifyLibrary11,
    WatchSearchSelected(String, String),
    BackupFile(String, String),
    PickProfileImage(String),
    SettingsAction(String),
    AccountBrowser(String),
    AccountClose,
    CopyRedirect(String),
    DiscordLink(String),
    CheckUpdates,
    Notice(String, String),
    Noop,
}

pub fn valid_result_id(id: &str) -> bool {
    (1..=40).contains(&id.len())
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

pub fn valid_source_id(value: &str) -> bool {
    (1..=30).contains(&value.len())
        && value
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

pub fn valid_episode(value: &str) -> bool {
    let mut parts = value.split('.');
    let whole = parts.next().unwrap_or("");
    let fraction = parts.next();
    if parts.next().is_some() {
        return false;
    }
    if whole.is_empty() || whole.len() > 5 || !whole.chars().all(|c| c.is_ascii_digit()) {
        return false;
    }
    match fraction {
        None => true,
        Some(part) => !part.is_empty() && part.len() <= 3 && part.chars().all(|c| c.is_ascii_digit()),
    }
}

pub fn valid_progress_key(key: &str) -> bool {
    key.len() == 64 && key.chars().all(|c| c.is_ascii_hexdigit())
}

/// `<64 hex>` or `(intro|outro)-(start|end):<64 hex>`.
pub fn valid_checkpoint_key(key: &str) -> bool {
    if valid_progress_key(key) {
        return true;
    }
    for prefix in ["intro-start:", "intro-end:", "outro-start:", "outro-end:"] {
        if let Some(rest) = key.strip_prefix(prefix) {
            return valid_progress_key(rest);
        }
    }
    false
}

fn valid_digits(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max && value.chars().all(|c| c.is_ascii_digit())
}

fn valid_episode_number(value: &str) -> bool {
    valid_digits(value, 4) && !trim_zeros(value).is_empty()
}

/// `007` → `7`, `000` → `0` (Android parses these as integers).
fn trim_zeros(value: &str) -> String {
    let trimmed = value.trim_start_matches('0');
    if trimmed.is_empty() {
        "0".to_string()
    } else {
        trimmed.to_string()
    }
}

fn valid_slug_id(value: &str, max: usize) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

pub fn valid_slug(value: &str, max: usize) -> bool {
    (1..=max).contains(&value.len())
        && value
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn platform_name() -> &'static str {
    if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

fn rustc_channel() -> String {
    // Reported in the About/diagnostics row; the toolchain is whatever built us.
    option_env!("KURO_RUSTC").unwrap_or("rustc").to_string()
}

fn total_ram_mb() -> f64 {
    #[cfg(windows)]
    {
        #[repr(C)]
        struct MemoryStatusEx {
            length: u32,
            memory_load: u32,
            total_phys: u64,
            avail_phys: u64,
            total_page_file: u64,
            avail_page_file: u64,
            total_virtual: u64,
            avail_virtual: u64,
            avail_extended_virtual: u64,
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GlobalMemoryStatusEx(status: *mut MemoryStatusEx) -> i32;
        }
        let mut status = MemoryStatusEx {
            length: std::mem::size_of::<MemoryStatusEx>() as u32,
            memory_load: 0,
            total_phys: 0,
            avail_phys: 0,
            total_page_file: 0,
            avail_page_file: 0,
            total_virtual: 0,
            avail_virtual: 0,
            avail_extended_virtual: 0,
        };
        if unsafe { GlobalMemoryStatusEx(&mut status) } != 0 {
            return (status.total_phys / 1_048_576) as f64;
        }
    }
    0.0
}

const DISCORD_LINK_STATUS: &str =
    "{\"linked\":false,\"enabled\":false,\"appInstalled\":false,\"status\":\"\"}";

/// Keyed JSON views used by the shell's protocol handler.
pub fn content_type_for(path: &str) -> &'static str {
    let extension = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match extension.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "txt" => "text/plain; charset=utf-8",
        "woff2" => "font/woff2",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "vtt" => "text/vtt",
        "m3u8" => "application/vnd.apple.mpegurl",
        "ts" => "video/mp2t",
        _ => "application/octet-stream",
    }
}
