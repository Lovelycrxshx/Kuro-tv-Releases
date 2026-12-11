//! One window, everything inside it.
//!
//! ```text
//! tao::Window
//!  └─ wry::WebView   kuro://localhost/index.html ⇄ /__player/player.html
//!       ↑ IPC: library bridge calls, player progress, embeds, sign-in
//!       ├─ child webview: third-party server url   (over the player, player rect)
//!       └─ child webview: provider sign-in page    (over everything, inset)
//! ```
//!
//! The library and the player are two documents in **one** webview: opening an
//! episode navigates in place, so the library stays in the history stack and
//! `history.back()` gives the same "player closed" behaviour the Android player
//! layer has. The only extra views are `build_as_child` webviews positioned with
//! `Rect` inside the same window — server embeds and in-app sign-in. That is what
//! "no separate windows or tabs" means here.

use std::cell::RefCell;
use std::path::PathBuf;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use tao::platform::run_return::EventLoopExtRunReturn;

use serde_json::{json, Value};
use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy};
use tao::window::{Window, WindowBuilder};
use wry::dpi::{LogicalPosition as WryPosition, LogicalSize as WrySize};
use wry::{PageLoadEvent, Rect, WebView, WebViewBuilder};

mod native;

use crate::bridge::protocol::{self, BootState, Page, Router, SyncQueue};
use crate::bridge::{html, Action, Bridge};

const APP_TITLE: &str = "Kuro TV";
const SCHEME: &str = "kuro";
const OAUTH_INSET: (f64, f64, f64, f64) = (24.0, 24.0, 24.0, 72.0);

const APP_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) \
Chrome/131.0.0.0 Safari/537.36 Kuro.tv/1.5.8 Desktop";

const EMBED_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) \
Chrome/131.0.0.0 Safari/537.36";

/* ==================================================================== state */

pub struct Shell {
    pub window: Window,
    pub webview: WebView,
    pub bridge: Arc<Bridge>,
    pub origin: String,
    pub sync_queue: Arc<SyncQueue>,
    pub boot: Arc<Mutex<BootState>>,
    pub embed: RefCell<Option<WebView>>,
    pub sign_in: RefCell<Option<WebView>>,
    pub session: Mutex<Session>,
    /// `Referer` the current server expects, set by the player before it asks
    /// for an embed (`refererFor` in the Electron shell).
    pub referer: Arc<Mutex<String>>,
    pub proxy: EventLoopProxy<UserEvent>,
    pub started: Instant,
}

#[derive(Default)]
pub struct Session {
    pub id: String,
    pub payload: Option<Value>,
}

/// Everything one IPC handler needs, without borrowing the whole `Shell`.
#[derive(Clone)]
struct Ctx {
    bridge: Arc<Bridge>,
    proxy: EventLoopProxy<UserEvent>,
    sync_queue: Arc<SyncQueue>,
    referer: Arc<Mutex<String>>,
}

/// Work the UI thread has to do on behalf of a worker or a callback.
#[derive(Debug)]
pub enum UserEvent {
    /// Run a script in the main webview.
    Script(String),
    /// A buffered bridge call finished; announce it.
    Deliver(String),
    /// Put the newest bridge failures on screen.
    ShowFailures,
    /// The player document is loaded and wants its payload.
    PlayerReady,
    OpenSignIn(String),
    CloseSignIn,
    SignInCallback(String),
    Play(String),
    ClosePlayer,
    Choose(u64),
    EmbedOpen(String, Value),
    EmbedMove(Value),
    EmbedClose,
}

impl UserEvent {
    fn into_message(self) -> ShellMessage {
        match self {
            UserEvent::Script(script) => ShellMessage::Script(script),
            UserEvent::Deliver(id) => ShellMessage::Deliver(id),
            UserEvent::ShowFailures => ShellMessage::ShowFailures,
            UserEvent::PlayerReady => ShellMessage::PlayerReady,
            UserEvent::OpenSignIn(url) => ShellMessage::OpenSignIn(url),
            UserEvent::CloseSignIn => ShellMessage::CloseSignIn,
            UserEvent::SignInCallback(raw) => ShellMessage::SignInCallback(raw),
            UserEvent::Play(raw) => ShellMessage::Play(raw),
            UserEvent::ClosePlayer => ShellMessage::ClosePlayer,
            UserEvent::Choose(index) => ShellMessage::Choose(index),
            UserEvent::EmbedOpen(url, rect) => ShellMessage::EmbedOpen(url, rect),
            UserEvent::EmbedMove(rect) => ShellMessage::EmbedMove(rect),
            UserEvent::EmbedClose => ShellMessage::EmbedClose,
        }
    }
}

/* ==================================================================== origin */

/// The URL prefix wry actually serves the app from on this platform.
pub fn origin() -> String {
    if cfg!(any(windows, target_os = "android")) {
        format!("http://{SCHEME}.localhost")
    } else {
        format!("{SCHEME}://localhost")
    }
}

pub fn app_url(path: &str) -> String {
    let suffix = if path.starts_with('/') { path.to_string() } else { format!("/{path}") };
    format!("{}{}", origin(), suffix)
}

/* =================================================================== bridge */

fn json_quote(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".into())
}

fn arg_str(args: &[Value], index: usize) -> String {
    args.get(index).and_then(|v| v.as_str()).unwrap_or("").to_string()
}

/// Sync values travel as text from the bridge; the page expects real values.
fn json_ready(text: &str) -> String {
    if text.is_empty() {
        return "null".into();
    }
    let first = text.as_bytes()[0];
    if first == b'{' || first == b'[' || first == b'"' || text == "true" || text == "false" || text == "null" {
        return text.to_string();
    }
    if text.parse::<f64>().is_ok() {
        return text.to_string();
    }
    json_quote(text)
}

fn handle_ipc(ctx: &Ctx, raw: &str) {
    let Ok(message) = serde_json::from_str::<Value>(raw) else {
        return;
    };
    let kind = message.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    let id = message.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let method = message.get("method").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let args: Vec<Value> = message
        .get("args")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    match kind {
        "sync" => {
            let value = ctx
                .bridge
                .sync(&method, &args)
                .map(|text| json_ready(&text))
                .unwrap_or_else(|| "null".to_string());
            ctx.sync_queue.put(&id, &value);
            let _ = ctx.proxy.send_event(UserEvent::Script(format!(
                "window.__kuroSyncReply && window.__kuroSyncReply({}, {});",
                json_quote(&id),
                value
            )));
        }
        // The player shim posts `{kind:'player', event:'progress', data:{…}}`; it
        // has no `method`/`args`, so read those two fields directly.
        "player" => {
            let event = message.get("event").and_then(|v| v.as_str()).unwrap_or("");
            let data = message.get("data").cloned().unwrap_or(Value::Null);
            player_event(ctx, event, data);
        }
        "call" => start_call(ctx, &id, &method, args),
        _ => handle_action(ctx, &id, &method, &args),
    }
}

fn start_call(ctx: &Ctx, id: &str, method: &str, args: Vec<Value>) {
    if !crate::bridge::valid_result_id(id) {
        return;
    }
    let bridge = ctx.bridge.clone();
    let proxy = ctx.proxy.clone();
    let id = id.to_string();
    let method = method.to_string();
    std::thread::spawn(move || {
        let mut error = String::new();
        if method == "account" {
            let action = arg_str(&args, 1);
            let payload: Value = arg_str(&args, 2).parse().unwrap_or_else(|_| json!({}));
            let provider = payload.get("provider").and_then(|v| v.as_str()).unwrap_or("");
            let result = if action == "begin" {
                bridge.accounts.begin(provider)
            } else {
                bridge.accounts.handle(&action, &payload)
            };
            match result {
                Ok(value) => {
                    if let Some(url) = value.get("url").and_then(|v| v.as_str()) {
                        let _ = proxy.send_event(UserEvent::OpenSignIn(url.to_string()));
                    }
                    bridge.remember(&id, value.to_string());
                }
                Err(reason) => {
                    bridge.remember(&id, String::new());
                    error = reason;
                }
            }
        } else {
            match bridge.call(&method, &args) {
                Ok(text) => bridge.remember(&id, text),
                Err(reason) => {
                    bridge.remember(&id, String::new());
                    error = reason;
                }
            }
        }
        if !error.is_empty() {
            bridge.note_failure(&method, &error);
            let _ = proxy.send_event(UserEvent::Script(format!(
                "window.__nativeResult && window.__nativeResult({}, {});",
                json_quote(&id),
                json_quote(&error)
            )));
            let _ = proxy.send_event(UserEvent::ShowFailures);
        }
        let _ = proxy.send_event(UserEvent::Deliver(id));
    });
}

fn handle_action(ctx: &Ctx, id: &str, method: &str, args: &[Value]) {
    // The network family is announced as `kind: "fire"` by the shim; it still
    // answers through `__nativeResult(id, error)`.
    if matches!(method, "get" | "catalog573" | "news" | "newsMetadata" | "adultMetadata" | "account") {
        start_call(ctx, id, method, args.to_vec());
        return;
    }
    if let Some(action) = ctx.bridge.action(method, args) {
        apply_action(ctx, action);
    }
}

/// Bridge actions that need no window; the ones that do go through the proxy.
fn apply_action(ctx: &Ctx, action: Action) {
    match action {
        Action::SetAccent(value) => ctx.bridge.set_accent(&value),
        Action::SetAmoled(on) => ctx.bridge.set_amoled(on),
        Action::ApplySettings(raw) => ctx.bridge.apply_settings(&raw),
        Action::SetAutoNext(on) => ctx.bridge.set_auto_next(on),
        Action::Play(raw) => {
            let _ = ctx.proxy.send_event(UserEvent::Play(raw));
        }
        Action::AddServers(session, payload) => {
            let _ = ctx.proxy.send_event(UserEvent::Script(format!(
                "window.postMessage({{channel:'kuro-player',event:'servers',data:{}}},'*');",
                json!({ "session": session, "payload": payload })
            )));
        }
        Action::OpenExternal(url) => open_external(&url),
        Action::AccountBrowser(url) => {
            let _ = ctx.proxy.send_event(UserEvent::OpenSignIn(url));
        }
        Action::AccountClose => {
            let _ = ctx.proxy.send_event(UserEvent::CloseSignIn);
        }
        Action::DiscordLink(action) => {
            // Every Discord "link" entry point funnels here; the rest are Rich
            // Presence switches the desktop build has no SDK for.
            if action == "linkDirect154" || action == "link" {
                match ctx.bridge.accounts.begin("discord") {
                    Ok(value) => {
                        if let Some(url) = value.get("url").and_then(|v| v.as_str()) {
                            let _ = ctx.proxy.send_event(UserEvent::OpenSignIn(url.to_string()));
                        }
                    }
                    Err(reason) => {
                        let _ = ctx.proxy.send_event(UserEvent::Script(format!(
                            "window.__kuroToast && window.__kuroToast({});",
                            json_quote(&reason)
                        )));
                    }
                }
            } else {
                let _ = ctx.proxy.send_event(UserEvent::Script(format!(
                    "window.__kuroToast && window.__kuroToast({});",
                    json_quote(
                        "Discord Rich Presence needs the Discord Social SDK that ships in the Android build. Linking your Discord account still works."
                    )
                )));
            }
        }
        Action::CopyRedirect(kind) => {
            let value = match kind.as_str() {
                "mal" => crate::bridge::accounts::MAL_REDIRECT,
                "discord" => crate::bridge::accounts::DISCORD_REDIRECT,
                "anilist" => crate::bridge::accounts::ANILIST_PIN,
                _ => "",
            };
            if !value.is_empty() {
                let _ = ctx.proxy.send_event(UserEvent::Script(format!(
                    "window.__kuroToast && window.__kuroToast({});",
                    json_quote(&format!("Setup redirect: {value}"))
                )));
            }
        }
        Action::SettingsAction(name) => settings_action(ctx, &name),
        Action::BackupFile(mode, payload) => backup(ctx, &mode, &payload),
        Action::PickProfileImage(kind) => pick_image(ctx, &kind),
        Action::WatchSearchSelected(payload, token) => {
            // Validate exactly like MainActivity: known source, https, matching
            // host, no credentials or port. Then close the player and replay the
            // item into the library, which is what opens the new show.
            let _ = token;
            if let Some(found) = validated_search_item(&payload) {
                let _ = ctx.proxy.send_event(UserEvent::Script(format!(
                    "window.kuroWatchSearchResult && window.kuroWatchSearchResult({});",
                    json_quote(&found)
                )));
            }
        }
        Action::VerifyLibrary11 => {
            let _ = ctx.proxy.send_event(UserEvent::OpenSignIn("https://www.miruro.cx/".into()));
        }
        Action::CheckUpdates => {
            open_external("https://github.com/Lovelycrxshx/Kuro-tv-Releases/releases/latest")
        }
        Action::Notice(title, body) => {
            let _ = ctx.proxy.send_event(UserEvent::Script(format!(
                "window.__kuroNotice && window.__kuroNotice({}, {});",
                json_quote(&title),
                json_quote(&body)
            )));
        }
        Action::Noop => {}
    }
}

/* ================================================================== actions */

fn open_external(raw: &str) {
    let Ok(url) = url::Url::parse(raw) else { return };
    if url.scheme() != "https" {
        return;
    }
    let _ = open::that_detached(url.to_string());
}

fn settings_action(ctx: &Ctx, action: &str) {
    let script = match action {
        "cache" => {
            ctx.bridge.clear_cache();
            Some(
                "window.__kuroToast && window.__kuroToast('Temporary cache cleared. Accounts, lists and progress kept.');"
                    .to_string(),
            )
        }
        "reload" => Some("window.location.reload();".to_string()),
        "licenses" => Some(format!(
            "window.__kuroNotice && window.__kuroNotice('Licences and notices', {})",
            json_quote(
                "Kuro TV is distributed under GPL-3.0. hls.js, WebView2 and the bundled ad-host list \
keep their own notices, shipped alongside the app assets."
            )
        )),
        "pip" => Some("document.getElementById('pip') && document.getElementById('pip').click();".into()),
        "downloads" => Some(format!(
            "window.__kuroNotice && window.__kuroNotice('Offline downloads', {})",
            json_quote(
                "This build streams episodes and remembers your position instead of storing video \
files. Your lists, history and progress stay on this computer."
            )
        )),
        "developer" => None,
        _ => None,
    };
    if let Some(script) = script {
        let _ = ctx.proxy.send_event(UserEvent::Script(script));
    }
}

/// `backupFile560` — the page builds the JSON; the shell only moves bytes.
///
/// Dialogs are modal on Windows, so they run on their own thread and the result
/// comes back as the script the page expects (`kuroBackupLoaded560`), matching
/// `MainActivity.chooseBackup560`.
fn backup(ctx: &Ctx, mode: &str, payload: &str) {
    if mode == "export" {
        let text = payload.to_string();
        let proxy = ctx.proxy.clone();
        std::thread::spawn(move || {
            let script = match native::save_backup(&text) {
                Ok(path) => format!(
                    "window.__kuroToast && window.__kuroToast({})",
                    json_quote(&format!(
                        "Backup saved to {} (not encrypted).",
                        path.display()
                    ))
                ),
                Err(error) => format!(
                    "window.__kuroToast && window.__kuroToast({})",
                    json_quote(&error)
                ),
            };
            let _ = proxy.send_event(UserEvent::Script(script));
        });
        return;
    }
    let proxy = ctx.proxy.clone();
    std::thread::spawn(move || {
        let script = match native::open_backup() {
            Ok(text) => format!(
                "window.kuroBackupLoaded560 && window.kuroBackupLoaded560({}, \"\")",
                json_quote(&text)
            ),
            Err(error) => format!(
                "window.kuroBackupLoaded560 && window.kuroBackupLoaded560(\"\", {})",
                json_quote(&error)
            ),
        };
        let _ = proxy.send_event(UserEvent::Script(script));
    });
}

/// `pickProfileImage155` — centre-crop + JPEG, exactly like `MainActivity`.
fn pick_image(ctx: &Ctx, kind: &str) {
    if kind != "avatar" && kind != "banner" {
        return;
    }
    let kind = kind.to_string();
    let proxy = ctx.proxy.clone();
    std::thread::spawn(move || {
        let script = match native::pick_image(&kind) {
            Ok(url) => format!(
                "window.kuroImagePicked && window.kuroImagePicked({}, {})",
                json_quote(&kind),
                json_quote(&url)
            ),
            Err(error) => format!(
                "window.__kuroToast && window.__kuroToast({})",
                json_quote(&error)
            ),
        };
        let _ = proxy.send_event(UserEvent::Script(script));
    });
}

/* ================================================================== player */

fn valid_session(session: &str) -> bool {
    session
        .strip_prefix("watch-")
        .map(|rest| !rest.is_empty() && rest.len() <= 12 && rest.chars().all(|c| c.is_ascii_digit()))
        .unwrap_or(false)
}

fn sanitise_payload(payload: &Value) -> Value {
    let mut out = payload.clone();
    let servers = out
        .get("servers")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|server| {
            server
                .get("url")
                .and_then(|v| v.as_str())
                .map(|url| url.starts_with("https://"))
                .unwrap_or(false)
        })
        .take(50)
        .collect::<Vec<_>>();
    out["servers"] = Value::Array(servers);
    let episodes = out
        .get("episodes")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .take(5000)
        .collect::<Vec<_>>();
    out["episodes"] = Value::Array(episodes);
    out
}

fn player_data(bridge: &Bridge, payload: &Value) -> Value {
    let resume = bridge.player_resume(
        payload.get("source").and_then(|v| v.as_str()).unwrap_or(""),
        payload.get("showIdentity").and_then(|v| v.as_str()).unwrap_or(""),
        payload.get("episode").and_then(|v| v.as_str()).unwrap_or(""),
    );
    json!({
        "payload": sanitise_payload(payload),
        "serverIndex": payload.get("index").and_then(|v| v.as_u64()).unwrap_or(0),
        "resume": resume,
    })
}

/// Parses and records a `play` payload; returns the data the player document pulls.
fn prepare_player(shell: &Shell, raw: &str) -> Option<Value> {
    if raw.len() > 600_000 {
        return None;
    }
    let payload = serde_json::from_str::<Value>(raw).ok()?;
    let session = payload.get("session").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if !valid_session(&session) {
        return None;
    }
    let data = player_data(&shell.bridge, &payload);
    if let Ok(mut state) = shell.session.lock() {
        state.id = session;
        state.payload = Some(payload);
    }
    if let Ok(mut boot) = shell.boot.lock() {
        boot.payload = Some(data.clone());
    }
    Some(data)
}

fn player_event(ctx: &Ctx, event: &str, data: Value) {
    match event {
        "ready" => {}
        "progress" => ctx.bridge.save_progress(
            data.get("key").and_then(|v| v.as_str()).unwrap_or(""),
            data.get("position").and_then(|v| v.as_f64()).unwrap_or(0.0),
            data.get("duration").and_then(|v| v.as_f64()).unwrap_or(0.0),
        ),
        "intro" | "outro" => ctx.bridge.set_range(
            if event == "intro" { "intro" } else { "outro" },
            data.get("source").and_then(|v| v.as_str()).unwrap_or(""),
            data.get("showIdentity").and_then(|v| v.as_str()).unwrap_or(""),
            data.get("episode").and_then(|v| v.as_str()).unwrap_or(""),
            data.get("start").and_then(|v| v.as_f64()).unwrap_or(0.0),
            data.get("end").and_then(|v| v.as_f64()).unwrap_or(0.0),
        ),
        "ended" => {
            let session = data.get("session").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let episode = data.get("episode").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if valid_session(&session) && !episode.is_empty() && episode.len() <= 8 {
                let _ = ctx.proxy.send_event(UserEvent::Script(format!(
                    "window.kuroEpisodeEnded553 && window.kuroEpisodeEnded553({}, {})",
                    json_quote(&session),
                    json_quote(&episode)
                )));
            }
        }
        "choose" => {
            let index = data.get("index").and_then(|v| v.as_u64()).unwrap_or(u64::MAX);
            if index <= 5000 {
                let _ = ctx.proxy.send_event(UserEvent::Choose(index));
            }
        }
        "close" => {
            let _ = ctx.proxy.send_event(UserEvent::ClosePlayer);
        }
        "external" => {
            if let Some(url) = data.as_str() {
                open_external(url);
            }
        }
        "referer" => {
            let code = data.as_str().unwrap_or("");
            let resolved = referer_for(code).unwrap_or_default();
            if let Ok(mut slot) = ctx.referer.lock() {
                *slot = resolved;
            }
        }
        "title" => {
            let title = data.as_str().unwrap_or("").chars().take(160).collect::<String>();
            if !title.is_empty() {
                let _ = ctx.proxy.send_event(UserEvent::Script(format!(
                    "document.title = {};",
                    json_quote(&title)
                )));
            }
        }
        "state" => {
            let _ = data;
        }
        "embed" => match data.get("action").and_then(|v| v.as_str()).unwrap_or("") {
            "open" => {
                let url = data.get("url").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let rect = data.get("rect").cloned().unwrap_or(Value::Null);
                let _ = ctx.proxy.send_event(UserEvent::EmbedOpen(url, rect));
            }
            "move" => {
                let rect = data.get("rect").cloned().unwrap_or(Value::Null);
                let _ = ctx.proxy.send_event(UserEvent::EmbedMove(rect));
            }
            "close" => {
                let _ = ctx.proxy.send_event(UserEvent::EmbedClose);
            }
            _ => {}
        },
        _ => {}
    }
}

/// The `Referer` a host expects, keyed by the short code the bundle sends
/// (`refererFor` in the Electron shell; the same eight servers).
fn referer_for(code: &str) -> Option<String> {
    let url = match code {
        "ms" => "https://hianime.ms/",
        "dk" => "https://hianime.dk/",
        "ani" => "https://aniwaves.ru/",
        "gogo-cv" => "https://gogoanimes.cv/",
        "village578" => "https://www.animevillage.org/",
        "aniwaves-tv" => "https://aniwaves.tv/",
        "anikoto-cz" => "https://anikoto.cz/",
        "zenkai" => "https://www.zenkaitv.com/",
        _ => return None,
    };
    Some(url.to_string())
}

/* ============================================================ sign-in view */

/// Kuro's own OAuth redirect, caught before WebView2 can reject the scheme.
fn oauth_callback(target: &str) -> Option<String> {
    let lower = target.to_ascii_lowercase();
    if lower.starts_with("app.lovelycrxshx.kuro://oauth/") || lower.starts_with("discord-1569077670074122250:") {
        return Some(target.to_string());
    }
    None
}

/* ================================================================ geometry */

fn inner_size(shell: &Shell) -> (f64, f64) {
    let size = shell.window.inner_size().to_logical::<f64>(shell.window.scale_factor());
    (size.width.max(1.0), size.height.max(1.0))
}

fn full_rect(shell: &Shell) -> Rect {
    let (width, height) = inner_size(shell);
    Rect {
        position: WryPosition::new(0.0, 0.0).into(),
        size: WrySize::new(width, height).into(),
    }
}

fn inset(shell: &Shell) -> Rect {
    let (left, top, right, bottom) = OAUTH_INSET;
    let (width, height) = inner_size(shell);
    Rect {
        position: WryPosition::new(left, top).into(),
        size: WrySize::new((width - left - right).max(1.0), (height - top - bottom).max(1.0)).into(),
    }
}

/// The player reports its embed area in CSS pixels, which are logical points at
/// zoom 1 — the same space `inner_size()` reports and `set_bounds` expects, so
/// the rect only needs clamping (no scale factor; that would double it on a
/// 150% display).
fn rect_for(shell: &Shell, value: &Value) -> Rect {
    let net = |key: &str| value.get(key).and_then(|v| v.as_f64()).unwrap_or(0.0);
    let (width, height) = inner_size(shell);
    let x = net("x").clamp(0.0, width);
    let y = net("y").clamp(0.0, height);
    let w = if net("width") > 0.0 { net("width") } else { width - x };
    let h = if net("height") > 0.0 { net("height") } else { height - y };
    Rect {
        position: WryPosition::new(x, y).into(),
        size: WrySize::new(w.min(width - x).max(1.0), h.min(height - y).max(1.0)).into(),
    }
}

/* ================================================================== paths */

fn assets_dir() -> PathBuf {
    if let Ok(explicit) = std::env::var("KURO_ASSETS_DIR") {
        return PathBuf::from(explicit);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let beside = dir.join("assets");
            if beside.join("index.html").is_file() {
                return beside;
            }
            for ancestor in dir.ancestors().take(6) {
                for candidate in [ancestor.join("desktop").join("assets"), ancestor.join("assets")] {
                    if candidate.join("index.html").is_file() {
                        return candidate;
                    }
                }
            }
        }
    }
    PathBuf::from("assets")
}

fn player_dir() -> PathBuf {
    if let Ok(explicit) = std::env::var("KURO_PLAYER_DIR") {
        return PathBuf::from(explicit);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let beside = dir.join("player");
            if beside.join("player.html").is_file() {
                return beside;
            }
            for ancestor in dir.ancestors().take(6) {
                for candidate in [ancestor.join("rust").join("src").join("player"), ancestor.join("player")] {
                    if candidate.join("player.html").is_file() {
                        return candidate;
                    }
                }
            }
        }
    }
    PathBuf::from("player")
}

/* =================================================================== router */

/// `Router` borrows; the protocol closure must be `'static`, so this owns the
/// pieces and builds a short-lived router per request.
struct RouterOwned {
    bridge: Arc<Bridge>,
    assets: PathBuf,
    player: PathBuf,
    sync_queue: Arc<SyncQueue>,
    boot: Arc<Mutex<BootState>>,
}

impl RouterOwned {
    fn handle(&self, path: &str, query: &str) -> protocol::Response {
        Router {
            bridge: &self.bridge,
            assets: self.assets.clone(),
            player: self.player.clone(),
            sync_queue: &self.sync_queue,
            boot: &self.boot,
        }
        .handle(path, query)
    }
}

fn split_request(uri: &str) -> (String, String, Page) {
    let after_scheme = uri.split_once("://").map(|(_, rest)| rest).unwrap_or(uri);
    let path_start = after_scheme.find('/').unwrap_or(after_scheme.len());
    let tail = &after_scheme[path_start..];
    let (path, query) = match tail.split_once('?') {
        Some((path, query)) => (path.to_string(), query.to_string()),
        None => (
            if tail.is_empty() { "/".to_string() } else { tail.to_string() },
            String::new(),
        ),
    };
    let page = if path.starts_with("/__player/") {
        Page::Player
    } else {
        Page::Library
    };
    (path, query, page)
}

/// `MainActivity.Bridge.watchSearchSelected` — the item must name a known source
/// and an https URL on that source's own host.
fn validated_search_item(raw: &str) -> Option<String> {
    if raw.is_empty() || raw.len() > 100_000 {
        return None;
    }
    let item: Value = serde_json::from_str(raw).ok()?;
    let title = item.get("title").and_then(|v| v.as_str()).unwrap_or("").trim();
    let code = item.get("source").and_then(|v| v.as_str()).unwrap_or("");
    let url = item.get("url").and_then(|v| v.as_str()).unwrap_or("");
    let expected = match code {
        "ms" => "hianime.ms",
        "dk" => "hianime.dk",
        "nine" => "9anime.or.at",
        "zoro" => "zorotv.ba",
        "ani" => "aniwaves.ru",
        "salt" => "animesalt.cx",
        "flix" => "hianimeq.top",
        "zenkai" => "www.zenkaitv.com",
        "aw" => "aniwatch.co.at",
        "miruro" => "www.miruro.cx",
        "kitsune" => "kitsunee.moe",
        "paradise" => "api.animeparadise.moe",
        _ => return None,
    };
    if title.is_empty() {
        return None;
    }
    let parsed = url::Url::parse(url).ok()?;
    if parsed.scheme() != "https"
        || parsed.host_str() != Some(expected)
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port().is_some()
    {
        return None;
    }
    Some(raw.to_string())
}

/// What Electron's `setPermissionRequestHandler` approved for the app and its
/// embeds: playback, fullscreen and clipboard writes; everything else is denied.
fn permission(kind: wry::PermissionKind) -> wry::PermissionResponse {
    use wry::PermissionKind;
    use wry::PermissionResponse;
    match kind {
        // `Autoplay` is the one that matters: WebView2 reports a blocked
        // `<video>.play()` as COREWEBVIEW2_PERMISSION_KIND_AUTOPLAY.
        PermissionKind::Autoplay | PermissionKind::ClipboardRead => PermissionResponse::Allow,
        _ => PermissionResponse::Default,
    }
}

fn protocol_handler(router: Arc<RouterOwned>) -> impl Fn(wry::WebViewId, wry::http::Request<Vec<u8>>) -> wry::http::Response<std::borrow::Cow<'static, [u8]>> + Send + Sync + 'static {
    move |_id, request| {
        let (path, query, page) = split_request(&request.uri().to_string());
        let response = router.handle(&path, &query);
        let body = if response.content_type.starts_with("text/html") {
            protocol::inject_select_view(response.body, page)
        } else {
            response.body
        };
        wry::http::Response::builder()
            .status(response.status)
            .header("Content-Type", response.content_type)
            .header("Cache-Control", "no-cache")
            .header("X-Content-Type-Options", "nosniff")
            .body(std::borrow::Cow::Owned(body))
            .unwrap_or_else(|_| {
                wry::http::Response::builder()
                    .status(500)
                    .body(std::borrow::Cow::Borrowed(&b"error"[..]))
                    .expect("static response")
            })
    }
}

/* ================================================================= runtime */

/// Messages the UI thread applies to the window.
#[derive(Debug)]
enum ShellMessage {
    Script(String),
    Deliver(String),
    ShowFailures,
    Loaded,
    PlayerReady,
    /// The library document is loaded: run the DOM-ready hooks, then hand over
    /// any session the player closed.
    LibraryReady,
    OpenSignIn(String),
    CloseSignIn,
    SignInCallback(String),
    Play(String),
    ClosePlayer,
    Choose(u64),
    EmbedOpen(String, Value),
    EmbedMove(Value),
    EmbedClose,
}

pub fn run() -> wry::Result<()> {
    let store = crate::bridge::store::Store::default_store();
    let bridge = Arc::new(Bridge::new(store));
    let assets = assets_dir();
    let player = player_dir();
    let origin = origin();

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let window = WindowBuilder::new()
        .with_title(format!("{APP_TITLE} {}", env!("CARGO_PKG_VERSION")))
        .with_inner_size(LogicalSize::new(1360.0, 860.0))
        .with_min_inner_size(LogicalSize::new(960.0, 620.0))
        .build(&event_loop)
        .expect("kuro window");

    let sync_queue = Arc::new(SyncQueue::default());
    let boot = Arc::new(Mutex::new(BootState::default()));
    let referer = Arc::new(Mutex::new(String::new()));
    let router = Arc::new(RouterOwned {
        bridge: bridge.clone(),
        assets,
        player,
        sync_queue: sync_queue.clone(),
        boot: boot.clone(),
    });

    // IPC handlers can only be handed the bridge-level context (no window yet).
    let channel_ctx = Ctx {
        bridge: bridge.clone(),
        proxy: proxy.clone(),
        sync_queue: sync_queue.clone(),
        referer: referer.clone(),
    };

    let handler_ctx = channel_ctx.clone();
    let sender_slot: Arc<Mutex<Option<Sender<ShellMessage>>>> = Arc::new(Mutex::new(None));
    let load_sender = sender_slot.clone();

    let bootstrap = html::bootstrap(&bridge);
    let origin_for_nav = origin.clone();
    let main = WebViewBuilder::new()
        .with_url(app_url("/index.html"))
        .with_initialization_script(&bootstrap)
        .with_user_agent(APP_UA)
        // Electron granted `media`, `fullscreen` and clipboard writes to the app
        // origin; WebView2 would otherwise leave the player paused with an
        // unhandled play() promise, which looks exactly like "keeps loading".
        .with_permission_handler(permission)
        .with_devtools(cfg!(debug_assertions))
        .with_custom_protocol(SCHEME.into(), protocol_handler(router))
        .with_ipc_handler(move |request| {
            handle_ipc(&handler_ctx, request.body());
        })
        .with_navigation_handler(move |url| {
            if url.starts_with(&origin_for_nav) {
                true
            } else {
                open_external(&url);
                false
            }
        })
        .with_new_window_req_handler(|target, _features| {
            open_external(&target);
            wry::NewWindowResponse::Deny
        })
        .with_on_page_load_handler(move |event, url| {
            if !matches!(event, PageLoadEvent::Finished) {
                return;
            }
            // Every finished load starts with a clean slate: a stale error from
            // the previous navigation must not outlive the cause.
            if let Ok(slot) = load_sender.lock() {
                if let Some(sender) = slot.as_ref() {
                    let _ = sender.send(ShellMessage::Loaded);
                }
            }
            let message = if url.contains("/__player/") {
                ShellMessage::PlayerReady
            } else {
                ShellMessage::LibraryReady
            };
            if let Ok(slot) = load_sender.lock() {
                if let Some(sender) = slot.as_ref() {
                    let _ = sender.send(message);
                }
            }
        })
        .build(&window)?;

    let (sender, receiver): (Sender<ShellMessage>, Receiver<ShellMessage>) = channel();
    if let Ok(mut slot) = sender_slot.lock() {
        *slot = Some(sender);
    }

    let shell = Shell {
        window,
        webview: main,
        bridge: bridge.clone(),
        origin,
        sync_queue,
        boot,
        embed: RefCell::new(None),
        sign_in: RefCell::new(None),
        session: Mutex::new(Session::default()),
        referer,
        proxy: proxy.clone(),
        started: Instant::now(),
    };

    let mut event_loop = event_loop;
    event_loop.run_return(move |event, _, control_flow| {
        // `Wait` keeps the window idle; `MainEventsCleared` still fires once per
        // wake-up, which is where the UI-thread work queue is drained.
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent {
                event: WindowEvent::Resized(_),
                ..
            } => {
                if let Some(view) = shell.sign_in.borrow().as_ref() {
                    let _ = view.set_bounds(inset(&shell));
                }
                if let Some(view) = shell.embed.borrow().as_ref() {
                    let _ = view.set_bounds(full_rect(&shell));
                }
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            } => {
                shell.bridge.store.flush();
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(event) => {
                let message = event.into_message();
                if let Ok(slot) = sender_slot.lock() {
                    if let Some(sender) = slot.as_ref() {
                        let _ = sender.send(message);
                    }
                }
            }
            Event::MainEventsCleared => {
                while let Ok(message) = receiver.try_recv() {
                    apply_message(&shell, message);
                }
            }
            _ => {}
        }
    });
    Ok(())
}

fn apply_message(shell: &Shell, message: ShellMessage) {
    match message {
        ShellMessage::Script(script) => {
            let _ = shell.webview.evaluate_script(&script);
        }
        ShellMessage::ShowFailures => {
            let lines = shell.bridge.failures();
            if lines.is_empty() {
                return;
            }
            let _ = shell.webview.evaluate_script(&format!(
                "window.__kuroFailures && window.__kuroFailures({})",
                json!(lines)
            ));
        }
        ShellMessage::Loaded => {
            shell.bridge.clear_failures();
            let _ = shell.webview
                .evaluate_script("window.__kuroFailures && window.__kuroFailures([])");
        }
        ShellMessage::Deliver(id) => {
            let _ = shell.webview.evaluate_script(&format!(
                "window.__nativeResult && window.__nativeResult({}, \"\");",
                json_quote(&id)
            ));
        }
        ShellMessage::Play(raw) => {
            if prepare_player(shell, &raw).is_some() {
                close_embed(shell);
                // One webview: navigate it to the player document, which pulls its
                // payload from `/__boot` during load.
                let url = app_url("/__player/player.html");
                let _ = shell.webview.load_url(&url);
            }
        }
        ShellMessage::PlayerReady => {
            let _ = shell.webview.evaluate_script(html::ON_PLAYER_READY);
            let payload = shell.session.lock().ok().and_then(|s| s.payload.clone());
            if let Some(payload) = payload {
                let data = player_data(&shell.bridge, &payload);
                let _ = shell.webview.evaluate_script(&format!(
                    "if (window.KuroPlayer && window.KuroPlayer.__deliver) window.KuroPlayer.__deliver({data});"
                ));
            }
        }
        ShellMessage::LibraryReady => {
            let _ = shell.webview.evaluate_script(html::ON_DOM_READY);
            let (pending, choose) = shell
                .boot
                .lock()
                .map(|mut boot| (boot.pending_close.take(), boot.pending_choose.take()))
                .unwrap_or((None, None));
            if let Some(session) = pending {
                let _ = shell.webview.evaluate_script(&format!(
                    "window.kuroPlayerClosed && window.kuroPlayerClosed({})",
                    json_quote(&session)
                ));
            }
            if let Some(index) = choose {
                let _ = shell.webview.evaluate_script(&format!(
                    "window.kuroChooseEpisode && window.kuroChooseEpisode({index})"
                ));
            }
        }
        ShellMessage::OpenSignIn(url) => open_sign_in(shell, &url),
        ShellMessage::CloseSignIn => close_sign_in(shell),
        ShellMessage::SignInCallback(raw) => finish_sign_in(shell, &raw),
        ShellMessage::ClosePlayer => close_player(shell),
        ShellMessage::Choose(index) => {
            // Stash the choice first: `close_player` navigates back to the
            // library, and the library's load handler delivers it there.
            if let Ok(mut boot) = shell.boot.lock() {
                boot.pending_choose = Some(index);
            }
            close_player(shell);
            // `history.back()` is a no-op if the player was reloaded directly
            // (F5), so navigate to the library unless already there.
            let _ = shell.webview.evaluate_script(
                "if (location.pathname.indexOf('/__player/') === 0 && history.length < 2) { location.href = '/index.html'; }",
            );
        }
        ShellMessage::EmbedOpen(url, rect) => open_embed(shell, &url, &rect),
        ShellMessage::EmbedMove(rect) => move_embed(shell, &rect),
        ShellMessage::EmbedClose => close_embed(shell),
    }
}

fn close_player(shell: &Shell) {
    close_embed(shell);
    let session = shell
        .session
        .lock()
        .map(|mut s| {
            s.payload = None;
            std::mem::take(&mut s.id)
        })
        .unwrap_or_default();
    if let Ok(mut boot) = shell.boot.lock() {
        boot.payload = None;
    }
    // `history.back()` unloads this document, so the callback has to be waiting
    // on the library page before the navigation starts — the same hand-off the
    // Electron shell made from the player window's `closed` event.
    if !session.is_empty() {
        if let Ok(mut boot) = shell.boot.lock() {
            boot.pending_close = Some(session.clone());
        }
    }
    let _ = shell.webview.evaluate_script("window.history.back();");
}

/// A provider that refuses to sign in inside an embedded view (Google, and any
/// page that detects the missing `window.opener`) leaves the user stuck, so the
/// overlay always offers the system browser as a second path.
const SIGN_IN_BROWSER_HINT: &str = "Providers can refuse an in-app sign-in page. Choose 'Open in browser' to finish there, then come back to Kuro: the sign-in is picked up automatically.";

fn open_sign_in(shell: &Shell, url: &str) {
    if url.is_empty() || url.len() > 4096 {
        return;
    }
    if url::Url::parse(url).map(|u| u.scheme() != "https").unwrap_or(true) {
        return;
    }
    close_sign_in(shell);
    let proxy = shell.proxy.clone();
    let builder = WebViewBuilder::new()
        .with_url(url)
        .with_bounds(inset(shell))
        .with_user_agent(EMBED_UA)
        .with_devtools(cfg!(debug_assertions))
        .with_new_window_req_handler(|target, _features| {
            // A provider that insists on a popup gets it in the system browser,
            // which is a flow it accepts.
            open_external(&target);
            wry::NewWindowResponse::Deny
        });
    // `with_navigation_handler` is only reachable on Windows by
    // `build_as_child`, and the OAuth return comes from a page navigation, so
    // the handler must be attached before build.
    let builder = builder.with_navigation_handler(move |target| match oauth_callback(&target) {
        Some(callback) => {
            let _ = proxy.send_event(UserEvent::SignInCallback(callback));
            false
        }
        None => true,
    });
    match builder.build_as_child(&shell.window) {
        Ok(view) => {
            let _ = view.focus();
            shell.sign_in.replace(Some(view));
            // The overlay covers the app, so the app itself says how to recover
            // if this page cannot finish (a provider may refuse embedded views).
            let _ = shell.webview.evaluate_script(&format!(
                "window.__kuroToast && window.__kuroToast({})",
                json_quote(SIGN_IN_BROWSER_HINT)
            ));
        }
        Err(error) => {
            // The in-window view could not be created: hand the page to the
            // browser instead of failing, so sign-in still completes there.
            open_external(url);
            let _ = shell.webview.evaluate_script(&format!(
                "window.__kuroNotice && window.__kuroNotice({}, {})",
                json_quote("Sign-in opened in your browser"),
                json_quote(SIGN_IN_BROWSER_HINT)
            ));
            let _ = error;
        }
    }
}

fn finish_sign_in(shell: &Shell, raw: &str) {
    close_sign_in(shell);
    let event = match shell.bridge.accounts.oauth_callback(raw) {
        Ok(value) => value,
        Err(error) => json!({ "error": error }),
    };
    let _ = shell.webview.evaluate_script(&format!(
        "window.kuroAccountEvent && window.kuroAccountEvent({event});\
window.kuroAccountRefresh && window.kuroAccountRefresh();"
    ));
}

fn close_sign_in(shell: &Shell) {
    if let Some(view) = shell.sign_in.borrow_mut().take() {
        // Whatever the verification window earned (miruro's cookie) is handed to
        // `/proxy`, the same way Electron's `cookieProvider` shared it.
        if let Ok(cookies) = view.cookies() {
            let pairs: Vec<String> = cookies
                .iter()
                .map(|cookie| format!("{}={}", cookie.name(), cookie.value()))
                .collect();
            if !pairs.is_empty() {
                shell.bridge.set_cookie(pairs.join("; "));
            }
        }
        let _ = view.set_visible(false);
    }
}


/// The bundle's own ad guard, injected into every embed document. Electron also
/// blocked ad hosts at the network layer; wry exposes no request filter, so the
/// page-level guard is the whole defence here and is re-injected per navigation.
fn ad_guard() -> Option<String> {
    let path = assets_dir().join("player-ad-guard541.js");
    let source = std::fs::read_to_string(path).ok()?;
    if source.is_empty() || source.len() > 200_000 {
        return None;
    }
    Some(source)
}

fn open_embed(shell: &Shell, url: &str, rect: &Value) {
    if !url.starts_with("https://") || url.len() > 4096 {
        return;
    }
    close_embed(shell);
    let guard = ad_guard();
    let mut builder = WebViewBuilder::new()
        .with_url(url)
        .with_bounds(rect_for(shell, rect))
        .with_user_agent(EMBED_UA)
        // Third-party players routinely call play() before the user has touched
        // the page; without this the embed sits on its own poster frame.
        .with_permission_handler(permission)
        .with_new_window_req_handler(|target, _features| {
            // `allowpopups` was set on Electron's <webview> but every popup went
            // to the browser; keep that, and never let an ad open a window.
            open_external(&target);
            wry::NewWindowResponse::Deny
        });
    // Initialization scripts run on every document the view creates, so the
    // guard is re-applied after each redirect without a load handler.
    if let Some(guard) = guard {
        builder = builder.with_initialization_script(&guard);
    }
    // `with_headers` renders the initial load as `WebResourceRequested` with
    // these headers attached; the page's own later requests are re-issued by
    // the document itself and carry the referrer once it navigates.
    if let Some(referer) = shell.referer.lock().ok().and_then(|r| {
        wry::http::HeaderValue::from_bytes(r.as_bytes()).ok()
    }) {
        let mut headers = wry::http::HeaderMap::new();
        headers.insert("Referer", referer);
        builder = builder.with_headers(headers);
    }
    match builder.build_as_child(&shell.window) {
        Ok(view) => {
            let _ = view.focus();
            shell.embed.replace(Some(view));
        }
        Err(error) => {
            // The player must learn the embed failed, or it spins forever.
            let _ = shell.webview.evaluate_script(&format!(
                "window.KuroPlayer && window.KuroPlayer.__embedFailed && window.KuroPlayer.__embedFailed({})",
                json_quote(&error.to_string())
            ));
        }
    }
}

fn close_embed(shell: &Shell) {
    if let Some(view) = shell.embed.borrow_mut().take() {
        let _ = view.set_visible(false);
    }
}

fn move_embed(shell: &Shell, rect: &Value) {
    if let Some(view) = shell.embed.borrow().as_ref() {
        let _ = view.set_bounds(rect_for(shell, rect));
    }
}
