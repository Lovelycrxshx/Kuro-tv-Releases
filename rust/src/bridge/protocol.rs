//! The `kuro://localhost` origin.
//!
//! The Android app loads its web bundle from `https://kuro.local` (a
//! `WebViewClient.shouldInterceptRequest` override); Electron did the same with
//! `protocol.handle`. Here it is a wry custom protocol. wry serves custom schemes
//! as `http://<scheme>.<host>` on Windows/Android and `<scheme>://<host>`
//! elsewhere, so handlers pass the *parsed request path* in and this module never
//! needs to know which form the webview used.
//!
//! Routes (the Electron shell's, plus the two the Rust bridge needs):
//!
//! | path                | answer                                                    |
//! |---------------------|-----------------------------------------------------------|
//! | `/`                 | `assets/index.html`                                       |
//! | `/result/<id>`      | buffered bridge reply body for `<id>`                     |
//! | `/proxy?url=`       | `Bridge::fetch_source`                                    |
//! | `/__sync/<id>`      | resolved value for a synchronous bridge call              |
//! | `/__boot`           | `{payload, serverIndex, resume}` for the player document  |
//! | `/__kuro/player-bridge.js` | `window.KuroPlayer` for the player document         |
//! | `/__player/<file>`  | the player page and its assets                            |
//! | `/<file>`           | `assets/<file>`                                           |

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use percent_encoding::percent_decode_str;
use serde_json::Value;

use super::Bridge;

/// Where the player page loads its bridge shim from.
pub const PLAYER_BRIDGE_PATH: &str = "/__kuro/player-bridge.js";

/// Which of the two documents the shell is serving.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Page {
    Library,
    Player,
}

pub struct Response {
    pub status: u16,
    pub content_type: &'static str,
    pub body: Vec<u8>,
    pub headers: Vec<(&'static str, String)>,
}

impl Response {
    pub fn text(status: u16, body: impl Into<String>) -> Response {
        Response {
            status,
            content_type: "text/plain; charset=utf-8",
            body: body.into().into_bytes(),
            headers: Vec::new(),
        }
    }

    pub fn json(body: impl Into<String>) -> Response {
        Response::text(200, body).with_type("application/json; charset=utf-8")
    }

    pub fn with_type(mut self, content_type: &'static str) -> Response {
        self.content_type = content_type;
        self
    }

    pub fn not_found() -> Response {
        Response::text(404, "Not found")
    }
}

/// Values resolved synchronously, handed to the page through `/__sync/<id>`.
#[derive(Default)]
pub struct SyncQueue {
    entries: Mutex<std::collections::HashMap<String, String>>,
}

impl SyncQueue {
    pub fn put(&self, id: &str, value: &str) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.insert(id.to_string(), value.to_string());
        }
    }

    pub fn take(&self, id: &str) -> Option<String> {
        self.entries.lock().ok()?.remove(id)
    }
}

/// The payload the player document pulls from `/__boot`.
#[derive(Default)]
pub struct BootState {
    pub payload: Option<Value>,
    /// Session the player closed, waiting for the library document to load so
    /// `kuroPlayerClosed(session)` lands on a live page.
    pub pending_close: Option<String>,
    /// Episode index the player asked for (`choose`), delivered to the library
    /// after the same navigation — the page is gone by then, like Electron's
    /// `kuroChooseEpisode` timeout.
    pub pending_choose: Option<u64>,
}

/// Resolves a request path inside `root`, refusing traversal and NULs.
pub fn resolve_in(root: &Path, relative: &str) -> Option<PathBuf> {
    let decoded = percent_decode_str(relative).decode_utf8().ok()?.into_owned();
    let clean = decoded.trim_start_matches('/').replace('\\', "/");
    if clean.is_empty() || clean.contains('\0') {
        return None;
    }
    if clean.split('/').any(|part| part == ".." || part == ".") {
        return None;
    }
    let mut candidate = root.join(&clean);
    if candidate.is_dir() {
        candidate = candidate.join("index.html");
    }
    if !candidate.starts_with(root) || !candidate.is_file() {
        return None;
    }
    Some(candidate)
}

fn read_file(path: &Path) -> Response {
    match std::fs::read(path) {
        Ok(body) => {
            let mut response = Response {
                status: 200,
                content_type: super::content_type_for(&path.to_string_lossy()),
                body,
                headers: vec![("Cache-Control", "no-cache".to_string())],
            };
            response
                .headers
                .push(("X-Content-Type-Options", "nosniff".into()));
            response
        }
        Err(_) => Response::not_found(),
    }
}

pub struct Router<'a> {
    pub bridge: &'a Bridge,
    pub assets: PathBuf,
    pub player: PathBuf,
    pub sync_queue: &'a SyncQueue,
    pub boot: &'a Mutex<BootState>,
}

impl<'a> Router<'a> {
    pub fn handle(&self, path: &str, query: &str) -> Response {
        let path = if path.is_empty() { "/" } else { path };

        if let Some(id) = path.strip_prefix("/result/") {
            let id = decode(id);
            return match self.bridge.take_result(&id) {
                Some(text) => Response::text(200, text),
                None => Response::text(404, "Missing"),
            };
        }

        if let Some(id) = path.strip_prefix("/__sync/") {
            let id = decode(id);
            return match self.sync_queue.take(&id) {
                Some(value) => Response::json(format!("{{\"value\":{value}}}")),
                None => Response::text(404, "Missing"),
            };
        }

        if path == "/__boot" {
            let body = self
                .boot
                .lock()
                .ok()
                .and_then(|state| state.payload.clone())
                .map(|payload| payload.to_string())
                .unwrap_or_else(|| "{}".to_string());
            return Response::json(body);
        }

        if path == "/proxy" {
            let target = query_param(query, "url").unwrap_or_default();
            return match self.bridge.fetch_source(&target) {
                Ok(text) => Response::text(200, text),
                Err(error) => Response::text(502, error),
            };
        }

        // The player document's `window.KuroPlayer` shim (see `player_bootstrap.js`).
        // Served from the binary so it cannot drift from the Rust side.
        if path == PLAYER_BRIDGE_PATH {
            return Response::text(200, super::html::player_bootstrap())
                .with_type("application/javascript; charset=utf-8");
        }

        if let Some(rest) = path.strip_prefix("/__player/") {
            let file = if rest.is_empty() { "player.html" } else { rest };
            return match resolve_in(&self.player, file) {
                Some(found) => read_file(&found),
                None => Response::not_found(),
            };
        }

        let file = if path == "/" { "index.html" } else { path };
        match resolve_in(&self.assets, file) {
            Some(found) => read_file(&found),
            None => Response::not_found(),
        }
    }
}

fn decode(raw: &str) -> String {
    percent_decode_str(raw).decode_utf8().unwrap_or_default().into_owned()
}

/// Minimal `application/x-www-form-urlencoded` query lookup.
pub fn query_param(query: &str, name: &str) -> Option<String> {
    let decode_pair = |raw: &str| -> Option<String> {
        let spaced = raw.replace('+', " ");
        percent_decode_str(&spaced).decode_utf8().ok().map(|v| v.into_owned())
    };
    for pair in query.split('&') {
        let mut parts = pair.splitn(2, '=');
        let Some(key) = decode_pair(parts.next().unwrap_or("")) else {
            continue;
        };
        if key == name {
            return decode_pair(parts.next().unwrap_or(""));
        }
    }
    None
}

/// Tells the injected shim which document it is in. Injected into HTML responses
/// before `</head>` so it runs ahead of every `<script src>` the bundle loads.
pub const SELECT_VIEW_JS: &str = "(function(){window.KuroShell={embed:'child-webview',page:'player',shell:'rust'};})();";

pub fn inject_select_view(body: Vec<u8>, page: Page) -> Vec<u8> {
    if page != Page::Player {
        return body;
    }
    let html = String::from_utf8_lossy(&body).into_owned();
    let tag = format!("<script>{SELECT_VIEW_JS}</script>");
    let patched = match html.find("</head>") {
        Some(index) => format!("{}{}{}", &html[..index], tag, &html[index..]),
        None => format!("{tag}{html}"),
    };
    patched.into_bytes()
}
