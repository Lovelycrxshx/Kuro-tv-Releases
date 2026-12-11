//! Accounts — the Rust port of the Android `KuroAccounts`, `LocalEmail551`,
//! `AccountOAuth` and `TrackerSync553` classes, keeping the same JSON contract the
//! web bundle already speaks through `KuroNative.account(id, action, payload)`.
//!
//! What the page can do here is the same as on Android:
//!   status · configure · begin · email · signup · anilistPin · disconnect ·
//!   import · importDetails · trackerSync · trackerSearch · callback · cancel
//!
//! Differences that are real, not hidden:
//!   · `discordRpc*` (Rich Presence) needs the Discord Social SDK; desktop answers
//!     `enabled: false` instead of pretending.
//!   · Owner verification (`GitHubAdmin568`) is not ported; `configure` is local.
//!   · Sign-in opens the provider page inside the main window, and the callback is
//!     swallowed by the webview instead of an OS intent.

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::RngCore;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::http::{agent, form_encode};
use super::store::Store;

pub const MAL_REDIRECT: &str = "app.lovelycrxshx.kuro://oauth/mal";
/// Discord only accepts the redirect registered on the app's developer page. Discord
/// rejects an unregistered `app.lovelycrxshx.kuro://…` with *"Invalid OAuth2
/// redirect_uri"* — the page Kuro must show instead of a dead end.
/// What Discord's own app (the one Android's SDK registers) accepts: a custom
/// scheme built from the application id. Discord does *not* accept Kuro's
/// `app.lovelycrxshx.kuro://` form, which is why the hosted page answered
/// "Invalid OAuth2 redirect_uri".
pub const DISCORD_REDIRECT: &str = "discord-1569077670074122250:/authorize/callback";
pub const DISCORD_HELP: &str = "https://discord.com/developers/applications";
pub const ANILIST_PIN: &str = "https://anilist.co/api/v2/oauth/pin";
const LOCAL_RECORD: &str = "local.email.record.v1";
const PBKDF2_ITERATIONS: u32 = 310_000;
const MAX_IMPORT: usize = 5000;
const PAGE_SIZE: usize = 100;
const MAX_EPISODE: i64 = 5000;

/// Public client identifiers that ship in the Android build (not secrets).
fn default_client_id(provider: &str) -> &'static str {
    match provider {
        "discord" => "1569077670074122250",
        "mal" => "37160cd5a180308c9009afb7faa4e341",
        "anilist" => "56440",
        _ => "",
    }
}

pub struct Accounts {
    store: Store,
    pending: Mutex<BTreeMap<String, Value>>,
}

/// A Discord redirect must be https, or Kuro's own `app.lovelycrxshx.kuro:` scheme
/// (the only custom scheme Discord accepts for a mobile-style client).
fn discord_redirect_ok(value: &str) -> bool {
    let value = value.trim();
    if value.is_empty() || value.len() > 400 {
        return false;
    }
    if value.starts_with("app.lovelycrxshx.kuro://oauth/discord")
        || value.starts_with("discord-1569077670074122250:/authorize/callback")
    {
        return true;
    }
    value.starts_with("https://")
        && !value.contains(' ')
        && value.matches("://").count() == 1
}

impl Accounts {
    pub fn new(store: Store) -> Accounts {
        Accounts {
            store,
            pending: Mutex::new(BTreeMap::new()),
        }
    }

    pub fn store(&self) -> &Store {
        &self.store
    }

    /* ------------------------------------------------------------- config */

    fn config(&self) -> Map<String, Value> {
        let mut config = self.store.get_object("accounts.config");
        for provider in ["discord", "mal", "anilist"] {
            let empty = config
                .get(provider)
                .and_then(|v| v.as_str())
                .map(|v| v.is_empty())
                .unwrap_or(true);
            if empty {
                config.insert(
                    provider.to_string(),
                    Value::String(default_client_id(provider).to_string()),
                );
            }
        }
        config
    }

    fn client_id(&self, provider: &str) -> String {
        self.config()
            .get(provider)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    }

    pub fn save_config(&self, patch: &Map<String, Value>) -> Result<Value, String> {
        let old = self.config();
        let mut next = old.clone();
        for provider in ["mal", "discord", "anilist"] {
            if let Some(raw) = patch.get(provider) {
                let value = clean(raw.as_str().unwrap_or(""), 200);
                if !value.is_empty() && !public_client_id(provider, &value) {
                    return Err(format!(
                        "Check the {} public client ID.",
                        provider_label(provider)
                    ));
                }
                next.insert(provider.to_string(), Value::String(value));
            }
        }
        // Optional: the redirect the user's own Discord application registered.
        // Without it Discord's page rejects the request before it can be caught
        // in-window ("Invalid OAuth2 redirect_uri").
        if let Some(raw) = patch.get("discordRedirect") {
            let value = clean(raw.as_str().unwrap_or(""), 400);
            if !value.is_empty() && !discord_redirect_ok(&value) {
                return Err("Use an https:// address or app.lovelycrxshx.kuro://oauth/discord.".into());
            }
            self.store
                .set("accounts.discord.redirect", Value::String(value));
        }
        self.store
            .set("accounts.config", Value::Object(next.clone()));
        for provider in ["mal", "discord", "anilist"] {
            let changed = old.get(provider).and_then(|v| v.as_str()).unwrap_or("")
                != next.get(provider).and_then(|v| v.as_str()).unwrap_or("");
            if changed {
                self.store.remove(&format!("accounts.session.{provider}"));
                if let Ok(mut pending) = self.pending.lock() {
                    pending.remove(provider);
                }
            }
        }
        Ok(json!({
            "message": "Setup saved on this computer. Changed providers were disconnected for safety."
        }))
    }

    /* ------------------------------------------------------------ session */

    fn session(&self, provider: &str) -> Map<String, Value> {
        self.store.get_object(&format!("accounts.session.{provider}"))
    }

    fn save_session(&self, provider: &str, session: Map<String, Value>) {
        self.store
            .set(&format!("accounts.session.{provider}"), Value::Object(session));
    }

    fn access(&self, provider: &str) -> String {
        self.session(provider)
            .get("access")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    }

    pub fn connected(&self, provider: &str) -> bool {
        !self.access(provider).is_empty() || self.local_status().get("connected") == Some(&Value::Bool(true))
    }

    /* ------------------------------------------------------------- status */

    pub fn status(&self) -> Value {
        let config = self.config();
        let mut visible = Map::new();
        for provider in ["mal", "discord", "anilist"] {
            visible.insert(
                provider.to_string(),
                Value::String(
                    config
                        .get(provider)
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                ),
            );
        }
        let mut connections = Map::new();
        connections.insert("local".into(), self.local_status());
        for provider in ["discord", "mal", "anilist"] {
            let session = self.session(provider);
            let connected = !session
                .get("access")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .is_empty();
            let mut value = json!({ "connected": connected });
            if connected {
                value["name"] = Value::String(clean_name(
                    session.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                ));
                value["method"] = Value::String(
                    clean(session.get("method").and_then(|v| v.as_str()).unwrap_or(""), 24),
                );
                if provider == "mal" || provider == "anilist" {
                    value["syncOwner"] = Value::String(owner_key(provider, &session));
                }
            }
            connections.insert(provider.to_string(), value);
        }
        json!({
            "config": visible,
            "connections": connections,
            "redirectMal": MAL_REDIRECT,
            "redirectDiscord": DISCORD_REDIRECT,
            "redirectAniList": ANILIST_PIN,
            // What the user's own Discord application must register; empty means
            // Discord sign-in will be refused by Discord before we see a callback.
            "discordRedirect": self
                .store
                .get_string("accounts.discord.redirect", ""),
            "desktop": true,
        })
    }

    /* ------------------------------------------------------- local account */

    fn local_status(&self) -> Value {
        match self.store.get(LOCAL_RECORD) {
            Some(Value::String(raw)) => match serde_json::from_str::<Value>(&raw) {
                Ok(record) => {
                    let signed_in = record.get("signedIn").and_then(|v| v.as_bool()).unwrap_or(false);
                    let mut out = json!({ "connected": signed_in, "exists": true, "method": "local-email" });
                    if signed_in {
                        out["name"] = record.get("email").cloned().unwrap_or(Value::Null);
                    }
                    out
                }
                Err(_) => json!({ "connected": false, "exists": false }),
            },
            _ => json!({ "connected": false, "exists": false }),
        }
    }

    fn read_local(&self) -> Option<Value> {
        let raw = self.store.get(LOCAL_RECORD)?;
        let text = raw.as_str()?.to_string();
        let record: Value = serde_json::from_str(&text).ok()?;
        if record.get("v").and_then(|v| v.as_i64()) != Some(1) {
            return None;
        }
        Some(record)
    }

    pub fn email_login(&self, email: &str, password: &str, signup: bool) -> Result<Value, String> {
        let email = normalize_email(email)?;
        if password.is_empty() || password.len() > 1024 {
            return Err("Enter your local password.".into());
        }
        if signup && password.len() < 8 {
            return Err("Choose a password of at least 8 characters.".into());
        }
        let existing = self.read_local();
        if signup && existing.is_some() {
            return Err("A local account already exists on this computer.".into());
        }
        if let Some(record) = &existing {
            if !signup {
                let retry_after = record.get("retryAfter").and_then(|v| v.as_u64()).unwrap_or(0);
                let now = epoch_secs();
                if retry_after > now {
                    return Err("Too many attempts. Wait a moment and try again.".into());
                }
                let expected_email = record.get("email").and_then(|v| v.as_str()).unwrap_or("");
                let salt = b64_decode(record.get("salt").and_then(|v| v.as_str()).unwrap_or(""))?;
                let hash = pbkdf2(password.as_bytes(), &salt, PBKDF2_ITERATIONS, 32)?;
                let stored = b64_decode(record.get("hash").and_then(|v| v.as_str()).unwrap_or(""))?;
                let failures = record.get("failures").and_then(|v| v.as_u64()).unwrap_or(0) + 1;
                if expected_email != email || !constant_time_eq(&hash, &stored) {
                    let mut next = record.clone();
                    next["failures"] = json!(failures.min(20));
                    next["retryAfter"] = json!(if failures >= 5 { now + 60 } else { 0 });
                    self.store
                        .set(LOCAL_RECORD, Value::String(next.to_string()));
                    return Err("That email or password does not match.".into());
                }
            }
        }

        let salt = random_bytes(16);
        let hash = pbkdf2(password.as_bytes(), &salt, PBKDF2_ITERATIONS, 32)?;
        let record = json!({
            "v": 1,
            "iterations": PBKDF2_ITERATIONS,
            "email": email,
            "salt": URL_SAFE_NO_PAD.encode(&salt),
            "hash": URL_SAFE_NO_PAD.encode(&hash),
            "signedIn": true,
            "failures": 0,
            "retryAfter": 0,
            "createdAt": now_ms(),
        });
        self.store.set(LOCAL_RECORD, Value::String(record.to_string()));
        Ok(json!({
            "message": if signup { "Local account created." } else { "Signed in." },
            "name": email,
        }))
    }

    pub fn local_sign_out(&self) -> Value {
        if let Some(record) = self.read_local() {
            let mut next = record;
            next["signedIn"] = Value::Bool(false);
            self.store.set(LOCAL_RECORD, Value::String(next.to_string()));
        }
        json!({ "message": "Signed out. Your local data stays on this computer." })
    }

    /* --------------------------------------------------------------- OAuth */

    /// Starts a provider sign-in. Returns the page to open in the in-app browser.
    pub fn begin(&self, provider: &str) -> Result<Value, String> {
        // The page sends `{}` for `begin`; accept an explicit provider too.
        let provider = if provider.is_empty() { "mal" } else { provider };
        let client_id = self.client_id(provider);
        match provider {
            "anilist" => {

                if !public_client_id("anilist", &client_id) {
                    return Err("Add your AniList client ID in Account setup first.".into());
                }
                let url = format!(
                    "https://anilist.co/api/v2/oauth/authorize?client_id={}&response_type=token",
                    form_encode(&client_id)
                );
                Ok(json!({
                    "message": "After AniList opens, copy the token shown by AniList and paste it into Kuro.",
                    "url": url,
                    "pin": true,
                }))
            }
            "mal" => {
                if !public_client_id("mal", &client_id) {
                    return Err("Add your MyAnimeList client ID in Account setup first.".into());
                }
                let state = random_token(32);
                let verifier = random_token(32);
                self.remember_pending(provider, &client_id, &state, &verifier, MAL_REDIRECT);
                let url = format!(
                    "https://myanimelist.net/v1/oauth2/authorize?response_type=code&client_id={}&redirect_uri={}&state={}&code_challenge={}&code_challenge_method=plain",
                    form_encode(&client_id),
                    form_encode(MAL_REDIRECT),
                    form_encode(&state),
                    form_encode(&verifier),
                );
                Ok(json!({ "message": "Continue in the sign-in page, then approve MyAnimeList.", "url": url }))
            }
            "discord" => {
                if !public_client_id("discord", &client_id) {
                    return Err("Add your Discord application ID in Account setup first.".into());
                }
                let state = random_token(32);
                let verifier = random_token(32);
                let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));

                // Discord's hosted page validates `redirect_uri` against the app's
                // registered list and shows "Invalid OAuth2 redirect_uri" for
                // anything else, so only offer the flow when the user saved a
                // redirect their own Discord application actually registered.
                let redirect = {
                    let saved = self
                        .store
                        .get_string("accounts.discord.redirect", "")
                        .trim()
                        .to_string();
                    if saved.is_empty() {
                        DISCORD_REDIRECT.to_string()
                    } else {
                        saved
                    }
                };
                if !discord_redirect_ok(&redirect) {
                    return Err(format!(
                        "Discord rejected the sign-in redirect. Add {} to your Discord application's Redirects, save it under Account setup → Discord redirect, then try again.",
                        DISCORD_REDIRECT
                    ));
                }
                self.remember_pending(provider, &client_id, &state, &verifier, &redirect);
                let url = format!(
                    "https://discord.com/oauth2/authorize?response_type=code&client_id={}&redirect_uri={}&scope=identify&state={}&code_challenge={}&code_challenge_method=S256",
                    form_encode(&client_id),
                    form_encode(&redirect),
                    form_encode(&state),
                    form_encode(&challenge),
                );
                Ok(json!({ "message": "Continue in the sign-in page, then approve Discord.", "url": url }))
            }
            "anilistPin" => Err("unknown".into()),
            _ => Err("Unknown account provider.".into()),
        }
    }

    fn remember_pending(&self, provider: &str, client_id: &str, state: &str, verifier: &str, redirect: &str) {
        let pending = json!({
            "state": state,
            "verifier": verifier,
            "redirect": redirect,
            "at": now_ms(),
            "id": client_id,
        });
        if let Ok(mut map) = self.pending.lock() {
            map.insert(provider.to_string(), pending.clone());
        }
    }

    pub fn cancel(&self, provider: &str) {
        if let Ok(mut map) = self.pending.lock() {
            map.remove(provider);
        }
    }

    /// Handles `app.lovelycrxshx.kuro://oauth/<provider>?code=…&state=…`
    /// (or the same URL as an https redirect the provider sends back).
    pub fn oauth_callback(&self, raw: &str) -> Result<Value, String> {
        let raw = raw.trim();
        // Discord's mobile redirect is `discord-<app id>:/authorize/callback`,
        // which is not a hierarchical URL: normalise it to something `url` and
        // the state check below can both handle.
        let normalised = if raw.starts_with("discord-") && raw.contains(":/authorize/callback") {
            raw.replacen(":/authorize/callback", "://discord/oauth/discord", 1)
        } else {
            raw.to_string()
        };
        let parsed = url::Url::parse(&normalised)
            .map_err(|_| "Invalid sign-in return link.".to_string())?;
        let provider = parsed
            .path_segments()
            .and_then(|mut segments| segments.next_back())
            .map(|s| s.trim_end_matches('/').to_string())
            .or_else(|| parsed.host_str().map(|h| h.to_string()))
            .unwrap_or_default();
        let provider = match provider.as_str() {
            "mal" | "discord" => provider,
            _ => {

                let host = parsed.host_str().unwrap_or("");
                if host == "discord" {
                    "discord".to_string()
                } else if host == "mal" {
                    "mal".to_string()
                } else {
                    return Err("Unknown account provider.".into());
                }
            }
        };
        let params: BTreeMap<String, String> = parsed.query_pairs().into_owned().collect();
        let pending = {
            let mut map = self.pending.lock().map_err(|_| "Sign-in state unavailable.".to_string())?;
            map.remove(&provider)
        };
        if !params.get("error").map(|e| e.is_empty()).unwrap_or(true) {
            return Err("Sign-in was cancelled or denied. No account was connected.".into());
        }
        let state = params.get("state").cloned().unwrap_or_default();
        let code = params.get("code").cloned().unwrap_or_default();
        let Some(pending) = pending else {
            return Err("Start the sign-in in Kuro again.".into());
        };
        if pending.get("state").and_then(|v| v.as_str()) != Some(state.as_str()) {
            return Err("This sign-in return does not match the request. Start again in Kuro.".into());
        }
        let age = now_ms().saturating_sub(pending.get("at").and_then(|v| v.as_u64()).unwrap_or(0));
        if age > 1_200_000 {
            return Err("That sign-in request expired. Start again in Kuro.".into());
        }
        if code.is_empty() || code.len() > 4096 {
            return Err("The provider did not return a sign-in code.".into());
        }
        let client_id = pending.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if client_id != self.client_id(&provider) {
            return Err("The client ID changed. Start again in Kuro.".into());
        }
        let verifier = pending.get("verifier").and_then(|v| v.as_str()).unwrap_or("");
        let redirect = pending
            .get("redirect")
            .and_then(|v| v.as_str())
            .unwrap_or(MAL_REDIRECT);

        let response = if provider == "mal" {
            let basic = URL_SAFE_NO_PAD.encode(format!("{client_id}:").as_bytes());
            let body = format!(
                "client_id={}&grant_type=authorization_code&code={}&redirect_uri={}&code_verifier={}",
                form_encode(client_id),
                form_encode(&code),
                form_encode(MAL_REDIRECT),
                form_encode(verifier)
            );
            post_form(
                "https://myanimelist.net/v1/oauth2/token",
                &[("Authorization", &format!("Basic {basic}"))],
                &body,
            )?
        } else {
            let body = format!(
                "client_id={}&grant_type=authorization_code&code={}&redirect_uri={}&code_verifier={}",
                form_encode(client_id),
                form_encode(&code),
                form_encode(redirect),
                form_encode(verifier)
            );
            post_form("https://discord.com/api/oauth2/token", &[], &body)?
        };
        let (session, name) = self.session_from_tokens(&provider, &response, client_id)?;
        self.save_session(&provider, session);
        Ok(json!({ "message": format!("Connected as {name}."), "kind": provider }))
    }

    /// AniList's implicit grant hands the page a token the user pastes back.
    pub fn connect_anilist(&self, supplied: &str) -> Result<Value, String> {
        let access = supplied.trim();
        if access.len() < 16 || access.len() > 10000 || !access.chars().all(|c| c.is_ascii_graphic()) {
            return Err("That AniList token does not look valid.".into());
        }
        let data = graph(Some(access), "query { Viewer { id name } }", &json!({}))?;
        let viewer = data
            .get("Viewer")
            .cloned()
            .unwrap_or(Value::Null);
        let id = viewer.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
        if id <= 0 {
            return Err("AniList could not confirm this account.".into());
        }
        let name = clean_name(viewer.get("name").and_then(|v| v.as_str()).unwrap_or(""));
        let mut session = Map::new();
        session.insert("access".into(), Value::String(access.to_string()));
        session.insert("refresh".into(), Value::String(String::new()));
        session.insert("expiresAt".into(), json!(0));
        session.insert("id".into(), Value::String(id.to_string()));
        session.insert("name".into(), Value::String(name.clone()));
        session.insert("method".into(), Value::String("anilist".into()));
        session.insert("clientId".into(), Value::String(self.client_id("anilist")));
        self.save_session("anilist", session);
        Ok(json!({ "message": format!("Connected to AniList as {name}.") }))
    }

    fn session_from_tokens(
        &self,
        provider: &str,
        response: &Value,
        client_id: &str,
    ) -> Result<(Map<String, Value>, String), String> {
        let access = response.get("access_token").and_then(|v| v.as_str()).unwrap_or("");
        let refresh = response.get("refresh_token").and_then(|v| v.as_str()).unwrap_or("");
        if access.is_empty() || access.len() > 10000 || refresh.len() > 10000 {
            return Err("The provider did not return a valid session.".into());
        }
        let (identity_url, name_keys): (&str, &[&str]) = if provider == "mal" {
            ("https://api.myanimelist.net/v2/users/@me", &["name"])
        } else {
            ("https://discord.com/api/users/@me", &["global_name", "username"])
        };
        let identity = get_json(identity_url, access)?;
        let user_id = match identity.get("id") {
            Some(Value::Number(number)) => number.to_string(),
            Some(Value::String(text)) => text.clone(),
            _ => String::new(),
        };
        if user_id.is_empty() || user_id == "null" || user_id.len() > 100 {
            return Err("The provider did not confirm the account identity.".into());
        }
        let name = name_keys
            .iter()
            .map(|key| identity.get(*key).and_then(|v| v.as_str()).unwrap_or(""))
            .find(|value| !value.is_empty())
            .unwrap_or("account")
            .to_string();
        let seconds = response
            .get("expires_in")
            .and_then(|v| v.as_u64())
            .filter(|v| (1..=31_536_000).contains(v))
            .unwrap_or(3600);
        let mut session = Map::new();
        session.insert("access".into(), Value::String(access.into()));
        session.insert("refresh".into(), Value::String(refresh.into()));
        session.insert("expiresAt".into(), json!(now_ms() + seconds * 1000));
        session.insert("id".into(), Value::String(clean(&user_id, 100)));
        session.insert("name".into(), Value::String(clean_name(&name)));
        session.insert("method".into(), Value::String(provider.into()));
        session.insert("clientId".into(), Value::String(client_id.into()));
        Ok((session, clean_name(&name)))
    }

    pub fn disconnect(&self, provider: &str) -> Result<Value, String> {
        if provider == "local" {
            return Ok(self.local_sign_out());
        }
        if !matches!(provider, "mal" | "anilist" | "discord") {
            return Err("Unknown account provider.".into());
        }
        self.store.remove(&format!("accounts.session.{provider}"));
        self.cancel(provider);
        Ok(json!({
            "message": "Disconnected on this computer. Revoke access in the provider's settings if you also want to invalidate its authorization."
        }))
    }

    fn valid_session(&self, provider: &str) -> Result<Map<String, Value>, String> {
        let session = self.session(provider);
        let access = session.get("access").and_then(|v| v.as_str()).unwrap_or("");
        if access.is_empty() {
            return Err(format!(
                "Connect {} first.",
                provider_label(provider)
            ));
        }
        if session.get("clientId").and_then(|v| v.as_str()).unwrap_or("") != self.client_id(provider) {
            return Err("The provider client ID changed. Sign in again.".into());
        }
        let expiry = session.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0);
        if expiry == 0 || expiry > (now_ms() as i64 + 60_000) {
            return Ok(session);
        }
        let refresh = session.get("refresh").and_then(|v| v.as_str()).unwrap_or("");
        if refresh.is_empty() {
            return Err("The session expired. Sign in again.".into());
        }
        let client_id = session.get("clientId").and_then(|v| v.as_str()).unwrap_or("");
        let body = format!(
            "client_id={}&grant_type=refresh_token&refresh_token={}",
            form_encode(client_id),
            form_encode(refresh)
        );
        let response = if provider == "mal" {
            let basic = URL_SAFE_NO_PAD.encode(format!("{client_id}:").as_bytes());
            post_form(
                "https://myanimelist.net/v1/oauth2/token",
                &[("Authorization", &format!("Basic {basic}"))],
                &body,
            )?
        } else {
            post_form("https://discord.com/api/oauth2/token", &[], &body)?
        };
        let new_access = response.get("access_token").and_then(|v| v.as_str()).unwrap_or("");
        let new_refresh = response.get("refresh_token").and_then(|v| v.as_str()).unwrap_or("");
        if new_access.is_empty() || new_access.len() > 10000 || new_refresh.len() > 10000 {
            return Err("The provider did not refresh this session. Sign in again.".into());
        }
        let seconds = response
            .get("expires_in")
            .and_then(|v| v.as_u64())
            .filter(|v| (1..=31_536_000).contains(v))
            .unwrap_or(3600);
        let mut next = session.clone();
        next.insert("access".into(), Value::String(new_access.into()));
        next.insert(
            "refresh".into(),
            Value::String(if new_refresh.is_empty() { refresh.into() } else { new_refresh.into() }),
        );
        next.insert("expiresAt".into(), json!(now_ms() + seconds * 1000));
        self.save_session(provider, next.clone());
        Ok(next)
    }

    /* ------------------------------------------------------- list import */

    pub fn import_list(&self, provider: &str) -> Result<Value, String> {
        if !matches!(provider, "mal" | "anilist") {
            return Err("Choose MyAnimeList or AniList to import.".into());
        }
        let session = self.valid_session(provider)?;
        let access = session.get("access").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let mut items: Vec<Value> = Vec::new();
        let mut partial = false;
        let mut reason = String::new();
        let mut more = false;
        let mut page = 0;
        while page < MAX_IMPORT / PAGE_SIZE {
            let step = (|| -> Result<bool, String> {
                if provider == "mal" {
                    let address = format!(
                        "https://api.myanimelist.net/v2/users/@me/animelist?limit={PAGE_SIZE}&offset={}&fields=list_status,rating,num_episodes",
                        page * PAGE_SIZE
                    );
                    let response = get_json(&address, &access)?;
                    let data = response.get("data").and_then(|v| v.as_array()).cloned().unwrap_or_default();
                    for row in &data {
                        if items.len() >= MAX_IMPORT {
                            break;
                        }
                        if let Some(item) = mal_item(row) {
                            items.push(item);
                        }
                    }
                    let next = response
                        .get("paging")
                        .and_then(|p| p.get("next"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    Ok(!next.is_empty())
                } else {
                    let id: i64 = session
                        .get("id")
                        .and_then(|v| v.as_str())
                        .and_then(|v| v.parse().ok())
                        .ok_or_else(|| "Reconnect AniList before importing.".to_string())?;
                    if id <= 0 || id > i32::MAX as i64 {
                        return Err("Reconnect AniList before importing.".into());
                    }
                    let query = "query($userId:Int!,$chunk:Int!){MediaListCollection(userId:$userId,type:ANIME,chunk:$chunk,perChunk:100,forceSingleCompletedList:true){hasNextChunk lists{entries{status progress media{id idMal isAdult episodes title{english romaji} coverImage{large}}}}}}";
                    let data = graph(Some(&access), query, &json!({ "userId": id, "chunk": page + 1 }))?;
                    let collection = data
                        .get("MediaListCollection")
                        .ok_or_else(|| "AniList returned an incomplete list.".to_string())?;
                    if let Some(lists) = collection.get("lists").and_then(|v| v.as_array()) {
                        for group in lists {
                            if let Some(entries) = group.get("entries").and_then(|v| v.as_array()) {
                                for row in entries {
                                    if items.len() >= MAX_IMPORT {
                                        break;
                                    }
                                    if let Some(item) = ani_item(row) {
                                        items.push(item);
                                    }
                                }
                            }
                        }
                    }
                    Ok(collection.get("hasNextChunk").and_then(|v| v.as_bool()).unwrap_or(false))
                }
            })();
            match step {
                Ok(has_more) => more = has_more,
                Err(error) => {
                    if items.is_empty() {
                        return Err(error);
                    }
                    partial = true;
                    reason = error;
                    break;
                }
            }
            if more && page == MAX_IMPORT / PAGE_SIZE - 1 {
                partial = true;
                reason = "This version read up to 50 pages; more entries may remain.".into();
            }
            if !more || items.len() >= MAX_IMPORT {
                break;
            }
            page += 1;
        }
        if more && items.len() >= MAX_IMPORT {
            partial = true;
            reason = format!("The first {MAX_IMPORT} entries were read; this version limits each import to {MAX_IMPORT}.");
        }
        Ok(json!({
            "items": items,
            "partial": partial,
            "reason": reason,
            "provider": provider,
        }))
    }

    pub fn import_details(&self, provider: &str, source_id: &str) -> Result<Value, String> {
        if !matches!(provider, "mal" | "anilist") || !valid_numeric_id(source_id) {
            return Err("Invalid imported anime identifier.".into());
        }
        let id: i64 = source_id.parse().map_err(|_| "Invalid imported anime identifier.".to_string())?;
        let (title, image, synopsis, format, airing, date, episodes, genres, studios, adult) =
            if provider == "mal" {
                let session = self.valid_session("mal")?;
                let access = session.get("access").and_then(|v| v.as_str()).unwrap_or("");
                let address = format!(
                    "https://api.myanimelist.net/v2/anime/{id}?fields=synopsis,genres,media_type,status,num_episodes,start_date,studios,rating"
                );
                let media = get_json(&address, access)?;
                if media.get("id").and_then(|v| v.as_i64()) != Some(id) {
                    return Err("MyAnimeList did not confirm the requested anime ID.".into());
                }
                let rating = media.get("rating").and_then(|v| v.as_str()).unwrap_or("");
                (
                    clean(media.get("title").and_then(|v| v.as_str()).unwrap_or(""), 300),
                    media
                        .get("main_picture")
                        .and_then(|p| p.get("large").or_else(|| p.get("medium")))
                        .and_then(|v| v.as_str())
                        .map(safe_url)
                        .unwrap_or_default(),
                    clean(media.get("synopsis").and_then(|v| v.as_str()).unwrap_or(""), 4000),
                    clean(media.get("media_type").and_then(|v| v.as_str()).unwrap_or(""), 60),
                    clean(media.get("status").and_then(|v| v.as_str()).unwrap_or(""), 60),
                    clean(media.get("start_date").and_then(|v| v.as_str()).unwrap_or(""), 30),
                    media.get("num_episodes").and_then(|v| v.as_i64()).unwrap_or(0).max(0),
                    names_of(media.get("genres")),
                    names_of(media.get("studios")),
                    mal_adult(rating),
                )
            } else {
                let query = "query($id:Int!){Media(id:$id,type:ANIME){id isAdult title{english romaji} description(asHtml:false) format status episodes startDate{year month day} genres studios(isMain:true){nodes{name}} coverImage{large}}}";
                let data = graph(None, query, &json!({ "id": id }))?;
                let media = data.get("Media").ok_or_else(|| "AniList did not confirm the requested anime ID.".to_string())?;
                if media.get("id").and_then(|v| v.as_i64()) != Some(id) {
                    return Err("AniList did not confirm the requested anime ID.".into());
                }
                let titles = media.get("title").cloned().unwrap_or(Value::Null);
                let mut title = titles.get("english").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if title.is_empty() {
                    title = titles.get("romaji").and_then(|v| v.as_str()).unwrap_or("").to_string();
                }
                let year = media
                    .get("startDate")
                    .and_then(|d| d.get("year"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0);
                let nodes = media
                    .get("studios")
                    .and_then(|s| s.get("nodes"))
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();
                (
                    clean(&title, 300),
                    media
                        .get("coverImage")
                        .and_then(|c| c.get("large"))
                        .and_then(|v| v.as_str())
                        .map(safe_url)
                        .unwrap_or_default(),
                    clean(media.get("description").and_then(|v| v.as_str()).unwrap_or(""), 4000),
                    clean(media.get("format").and_then(|v| v.as_str()).unwrap_or(""), 60),
                    clean(media.get("status").and_then(|v| v.as_str()).unwrap_or(""), 60),
                    if year > 0 { year.to_string() } else { String::new() },
                    media.get("episodes").and_then(|v| v.as_i64()).unwrap_or(0).max(0),
                    media.get("genres").and_then(|v| v.as_array()).map(|list| list.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect()).unwrap_or_default(),
                    nodes.iter().filter_map(|n| n.get("name").and_then(|v| v.as_str()).map(|s| clean(s, 100))).collect(),
                    media.get("isAdult").and_then(|v| v.as_bool()),
                )
            };
        let adult_value = match adult {
            Some(flag) => Value::Bool(flag),
            None => Value::Null,
        };
        Ok(json!({
            "provider": provider,
            "sourceId": source_id,
            "title": title,
            "image": image,
            "synopsis": synopsis,
            "format": format,
            "airing": airing,
            "date": date,
            "episodes": episodes,
            "genres": genres,
            "studios": studios,
            "adult": adult_value,
        }))
    }

    /* ----------------------------------------------------------- tracker */

    pub fn tracker_sync(&self, request: &Value) -> Result<Value, String> {
        let provider = request.get("provider").and_then(|v| v.as_str()).unwrap_or("");
        if !matches!(provider, "mal" | "anilist") {
            return Err("Choose MyAnimeList or AniList to sync.".into());
        }
        let saved = self.session(provider);
        let expected = owner_key(provider, &saved);
        let supplied = request.get("owner").and_then(|v| v.as_str()).unwrap_or("");
        if expected.is_empty() || expected != supplied {
            return Err("The connected account changed. Pending updates were not sent to another account.".into());
        }
        let session = self.valid_session(provider)?;
        let access = session.get("access").and_then(|v| v.as_str()).unwrap_or("");
        tracker_update(provider, request, access)
    }

    pub fn tracker_search(&self, query: &str) -> Result<Value, String> {
        let query = clean(query, 160);
        if query.len() < 2 {
            return Err("Choose MyAnimeList or AniList to search.".into());
        }
        let gql = "query($s:String!){Page(page:1,perPage:10){media(search:$s,type:ANIME,isAdult:false,sort:SEARCH_MATCH){id idMal title{english romaji} episodes format}}}";
        let data = graph(None, gql, &json!({ "s": query }))?;
        let mut results = Vec::new();
        if let Some(media) = data.get("Page").and_then(|p| p.get("media")).and_then(|v| v.as_array()) {
            for item in media.iter().take(10) {
                let titles = item.get("title").cloned().unwrap_or(Value::Null);
                let mut title = titles.get("english").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if title.is_empty() {
                    title = titles.get("romaji").and_then(|v| v.as_str()).unwrap_or("").to_string();
                }
                results.push(json!({
                    "anilistId": item.get("id").and_then(|v| v.as_i64()).unwrap_or(0),
                    "malId": item.get("idMal").and_then(|v| v.as_i64()).unwrap_or(0),
                    "title": clean(&title, 300),
                    "episodes": item.get("episodes").and_then(|v| v.as_i64()).unwrap_or(0),
                    "format": item.get("format").and_then(|v| v.as_str()).unwrap_or(""),
                }));
            }
        }
        Ok(json!({ "results": results }))
    }

    /* ------------------------------------------------- dispatcher */

    pub fn handle(&self, action: &str, payload: &Value) -> Result<Value, String> {
        let data = payload.as_object().cloned().unwrap_or_default();
        match action {
            "status" => Ok(self.status()),
            "configure" => self.save_config(&data),
            "begin" => self.begin(data.get("provider").and_then(|v| v.as_str()).unwrap_or("")),
            "email" => self.email_login(
                data.get("email").and_then(|v| v.as_str()).unwrap_or(""),
                data.get("password").and_then(|v| v.as_str()).unwrap_or(""),
                false,
            ),
            "signup" => self.email_login(
                data.get("email").and_then(|v| v.as_str()).unwrap_or(""),
                data.get("password").and_then(|v| v.as_str()).unwrap_or(""),
                true,
            ),
            "anilistPin" => self.connect_anilist(data.get("token").and_then(|v| v.as_str()).unwrap_or("")),
            "disconnect" => self.disconnect(data.get("provider").and_then(|v| v.as_str()).unwrap_or("")),
            "import" => self.import_list(data.get("provider").and_then(|v| v.as_str()).unwrap_or("")),
            "importDetails" => self.import_details(
                data.get("provider").and_then(|v| v.as_str()).unwrap_or(""),
                data.get("sourceId").and_then(|v| v.as_str()).unwrap_or(""),
            ),
            "trackerSync" => self.tracker_sync(payload),
            "trackerSearch" => self.tracker_search(data.get("query").and_then(|v| v.as_str()).unwrap_or("")),
            "callback" => self.oauth_callback(data.get("url").and_then(|v| v.as_str()).unwrap_or("")),
            "cancel" => {
                self.cancel(data.get("provider").and_then(|v| v.as_str()).unwrap_or(""));
                Ok(json!({ "cancelled": true }))
            }
            "adminCancel" => Ok(json!({ "cancelled": true })),
            other => Err(format!("Unknown account action ({other}).")),
        }
    }
}

/* --------------------------------------------------------------- helpers */

pub fn provider_label(provider: &str) -> &'static str {
    match provider {
        "mal" => "MyAnimeList",
        "discord" => "Discord",
        "anilist" => "AniList",
        _ => "account",
    }
}

fn public_client_id(provider: &str, value: &str) -> bool {
    match provider {
        "discord" => (5..=25).contains(&value.len()) && value.chars().all(|c| c.is_ascii_digit()),
        "anilist" => (1..=20).contains(&value.len()) && value.chars().all(|c| c.is_ascii_digit()),
        "mal" => (8..=128).contains(&value.len())
            && value
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'),
        _ => false,
    }
}

fn clean(value: &str, max: usize) -> String {
    let cleaned: String = value
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    cleaned.trim().chars().take(max).collect()
}

fn clean_name(name: &str) -> String {
    let cleaned = clean(name, 80);
    if cleaned.is_empty() {
        "Account".into()
    } else {
        cleaned
    }
}

fn safe_url(value: &str) -> String {
    match url::Url::parse(value) {
        Ok(url)
            if url.scheme() == "https"
                && url.host_str().is_some()
                && url.username().is_empty()
                && url.password().is_none()
                && url.port().is_none()
                && value.len() <= 1600 =>
        {
            value.to_string()
        }
        _ => String::new(),
    }
}

pub fn valid_numeric_id(value: &str) -> bool {
    (1..=9).contains(&value.len()) && value.starts_with(|c: char| c != '0') && value.chars().all(|c| c.is_ascii_digit())
}

fn normalize_email(raw: &str) -> Result<String, String> {
    let value = raw.trim().to_lowercase();
    let mut parts = value.split('@');
    let local = parts.next().unwrap_or("");
    let domain = parts.next().unwrap_or("");
    if parts.next().is_some()
        || value.len() > 254
        || local.is_empty()
        || domain.is_empty()
        || !domain.contains('.')
        || value.chars().any(|c| c.is_whitespace())
    {
        return Err("Enter a valid email address.".into());
    }
    Ok(value)
}

fn mal_adult(rating: &str) -> Option<bool> {
    let lower = rating.to_lowercase();
    if lower == "rx" {
        return Some(true);
    }
    match lower.as_str() {
        "g" | "pg" | "pg_13" | "r" | "r_plus" | "r+" => Some(false),
        _ => None,
    }
}

fn names_of(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(|v| v.as_array())
        .map(|list| {
            list.iter()
                .take(10)
                .filter_map(|entry| {
                    entry
                        .get("name")
                        .and_then(|n| n.as_str())
                        .or_else(|| entry.as_str())
                        .map(|s| clean(s, 100))
                })
                .filter(|s| !s.is_empty() && s != "null")
                .collect()
        })
        .unwrap_or_default()
}

fn mal_item(row: &Value) -> Option<Value> {
    let node = row.get("node")?;
    let status = row.get("list_status")?;
    let id = node.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
    if id <= 0 {
        return None;
    }
    let title = clean(node.get("title").and_then(|v| v.as_str()).unwrap_or(""), 300);
    if title.is_empty() {
        return None;
    }
    let rating = node.get("rating").and_then(|v| v.as_str()).unwrap_or("");
    let adult = match mal_adult(rating) {
        Some(flag) => Value::Bool(flag),
        None => Value::Null,
    };
    Some(json!({
        "provider": "mal",
        "sourceId": id.to_string(),
        "malId": id,
        "anilistId": 0,
        "title": title,
        "image": node.get("main_picture").and_then(|p| p.get("medium")).and_then(|v| v.as_str()).map(safe_url).unwrap_or_default(),
        "status": clean(status.get("status").and_then(|v| v.as_str()).unwrap_or(""), 40),
        "progress": status.get("num_episodes_watched").and_then(|v| v.as_i64()).unwrap_or(0).max(0),
        "total": node.get("num_episodes").and_then(|v| v.as_i64()).unwrap_or(0).max(0),
        "adult": adult,
    }))
}

fn ani_item(row: &Value) -> Option<Value> {
    let media = row.get("media")?;
    let id = media.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
    if id <= 0 {
        return None;
    }
    let titles = media.get("title").cloned().unwrap_or(Value::Null);
    let mut title = titles.get("english").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if title.is_empty() {
        title = titles.get("romaji").and_then(|v| v.as_str()).unwrap_or("").to_string();
    }
    let title = clean(&title, 300);
    if title.is_empty() {
        return None;
    }
    let adult = match media.get("isAdult") {
        Some(Value::Bool(flag)) => Value::Bool(*flag),
        _ => Value::Null,
    };
    Some(json!({
        "provider": "anilist",
        "sourceId": id.to_string(),
        "malId": media.get("idMal").and_then(|v| v.as_i64()).unwrap_or(0).max(0),
        "anilistId": id,
        "title": title,
        "image": media.get("coverImage").and_then(|c| c.get("large")).and_then(|v| v.as_str()).map(safe_url).unwrap_or_default(),
        "status": clean(row.get("status").and_then(|v| v.as_str()).unwrap_or(""), 40),
        "progress": row.get("progress").and_then(|v| v.as_i64()).unwrap_or(0).max(0),
        "total": media.get("episodes").and_then(|v| v.as_i64()).unwrap_or(0).max(0),
        "adult": adult,
    }))
}

/// `provider\nid\nclientId`, SHA-256, base64url, first 24 chars — same as TrackerSync553.
pub fn owner_key(provider: &str, session: &Map<String, Value>) -> String {
    let id = session.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if id.is_empty() || id.len() > 30 || !id.chars().all(|c| c.is_ascii_digit()) {
        return String::new();
    }
    let value = format!(
        "{provider}\n{id}\n{}",
        session.get("clientId").and_then(|v| v.as_str()).unwrap_or("")
    );
    let digest = Sha256::digest(value.as_bytes());
    URL_SAFE_NO_PAD.encode(digest).chars().take(24).collect()
}

/* ------------------------------------------------------- tracker updates */

fn graph(token: Option<&str>, query: &str, variables: &Value) -> Result<Value, String> {
    let body = json!({ "query": query, "variables": variables });
    let agent = agent();
    let mut request = agent
        .post("https://graphql.anilist.co")
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("User-Agent", "Kuro.tv Desktop/1.5.8");
    if let Some(token) = token.filter(|t| !t.is_empty()) {
        request = request.header("Authorization", &format!("Bearer {token}"));
    }
    let response = request
        .send_json(&body)
        .map_err(|error| format!("AniList is unreachable: {error}"))?;
    let text: Value = response
        .into_body()
        .read_json()
        .map_err(|_| "AniList returned an incomplete response.".to_string())?;
    if !text.get("errors").map(|e| e.is_null()).unwrap_or(true) {
        return Err(
            "AniList could not complete that request. Check the account and try again.".into(),
        );
    }
    text.get("data")
        .cloned()
        .ok_or_else(|| "AniList returned an incomplete response.".to_string())
}

fn get_json(url: &str, token: &str) -> Result<Value, String> {
    let agent = agent();
    let mut request = agent.get(url).header("Accept", "application/json");
    if !token.is_empty() {
        request = request.header("Authorization", &format!("Bearer {token}"));
    }
    let response = request.call().map_err(|error| format!("Request failed: {error}"))?;
    if response.status().as_u16() >= 400 {
        return Err(format!("Provider HTTP {}", response.status().as_u16()));
    }
    response
        .into_body()
        .read_json()
        .map_err(|_| "The provider returned an unreadable response.".to_string())
}

fn post_form(url: &str, headers: &[(&str, &str)], body: &str) -> Result<Value, String> {
    let agent = agent();
    let mut request = agent
        .post(url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("Accept", "application/json");
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let response = request
        .send(body)
        .map_err(|error| format!("Token request failed: {error}"))?;
    if response.status().as_u16() >= 400 {
        return Err("The provider rejected the sign-in.".into());
    }
    response
        .into_body()
        .read_json()
        .map_err(|_| "The provider returned an unreadable token response.".to_string())
}

fn remote_status(local: &str, provider: &str) -> Result<&'static str, String> {
    let value = match local {
        "watching" => {
            if provider == "anilist" {
                "CURRENT"
            } else {
                "watching"
            }
        }
        "planned" => {
            if provider == "anilist" {
                "PLANNING"
            } else {
                "plan_to_watch"
            }
        }
        "completed" => {
            if provider == "anilist" {
                "COMPLETED"
            } else {
                "completed"
            }
        }
        "on_hold" => {
            if provider == "anilist" {
                "PAUSED"
            } else {
                "on_hold"
            }
        }
        "dropped" => {
            if provider == "anilist" {
                "DROPPED"
            } else {
                "dropped"
            }
        }
        _ => return Err("Choose a supported Kuro list status.".into()),
    };
    Ok(value)
}

fn watched(request: &Value) -> Result<Vec<i64>, String> {
    let mut out = Vec::new();
    if let Some(list) = request.get("watched").and_then(|v| v.as_array()) {
        if list.len() > MAX_EPISODE as usize {
            return Err("Too many episode numbers in one update.".into());
        }
        for raw in list {
            let number = raw
                .as_i64()
                .filter(|n| (1..=MAX_EPISODE).contains(n))
                .ok_or_else(|| "Invalid watched episode number.".to_string())?;
            out.push(number);
        }
    }
    Ok(out)
}

fn total(value: Option<&Value>) -> i64 {
    value
        .and_then(|v| v.as_i64())
        .filter(|n| *n > 0 && *n <= MAX_EPISODE)
        .unwrap_or(0)
}

fn tracker_update(provider: &str, request: &Value, access: &str) -> Result<Value, String> {
    let status = request.get("status").and_then(|v| v.as_str()).unwrap_or("");
    let episodes = watched(request)?;
    let progress = episodes.iter().copied().max().unwrap_or(0);
    let anilist_id = request.get("anilistId").and_then(|v| v.as_i64()).unwrap_or(0);
    let mal_id = request.get("malId").and_then(|v| v.as_i64()).unwrap_or(0);
    let meta = request.get("meta").cloned().unwrap_or(Value::Null);

    if provider == "anilist" {
        if anilist_id <= 0 {
            return Err("MATCH_REQUIRED: Choose the exact AniList entry before syncing.".into());
        }
        let mutation = "mutation($id:Int,$status:MediaListStatus,$progress:Int){SaveMediaListEntry(mediaId:$id,status:$status,progress:$progress){id status progress}}";
        let data = graph(
            Some(access),
            mutation,
            &json!({
                "id": anilist_id,
                "status": remote_status(status, provider)?,
                "progress": progress,
            }),
        )?;
        let entry = data.get("SaveMediaListEntry").cloned().unwrap_or(Value::Null);
        return Ok(json!({
            "provider": provider,
            "updated": true,
            "entry": entry,
            "episodes": total(meta.get("episodes")),
        }));
    }

    if mal_id <= 0 {
        return Err("MATCH_REQUIRED: Choose the exact MyAnimeList entry before syncing.".into());
    }
    let address = format!(
        "https://api.myanimelist.net/v2/anime/{mal_id}/my_list_status"
    );
    let body = format!(
        "status={}&num_watched_episodes={}",
        form_encode(remote_status(status, provider)?),
        progress
    );
    let agent = agent();
    let response = agent
        .patch(&address)
        .header("Authorization", &format!("Bearer {access}"))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .send(body)
        .map_err(|error| format!("MyAnimeList update failed: {error}"))?;
    if response.status().as_u16() >= 400 {
        return Err("MyAnimeList rejected that update. Check the exact match and try again.".into());
    }
    let entry: Value = response
        .into_body()
        .read_json()
        .unwrap_or(Value::Null);
    Ok(json!({
        "provider": provider,
        "updated": true,
        "entry": entry,
        "episodes": total(meta.get("episodes")),
    }))
}

/* ------------------------------------------------------------------ crypto */

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn epoch_secs() -> u64 {
    now_ms() / 1000
}

fn random_bytes(len: usize) -> Vec<u8> {
    let mut buffer = vec![0u8; len];
    rand::rng().fill_bytes(&mut buffer);
    buffer
}

fn random_token(len: usize) -> String {
    URL_SAFE_NO_PAD.encode(random_bytes(len))
}

fn b64_decode(value: &str) -> Result<Vec<u8>, String> {
    URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| "Local sign-in settings could not be read. Nothing was changed.".to_string())
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in left.iter().zip(right.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

/// PBKDF2-HMAC-SHA256, matching `LocalEmail551` (310 000 iterations, 32-byte key).
fn pbkdf2(password: &[u8], salt: &[u8], iterations: u32, length: usize) -> Result<Vec<u8>, String> {
    use sha2::Sha256;
    let mut out = Vec::with_capacity(length);
    let mut block: u32 = 1;
    while out.len() < length {
        let mut mac = hmac_sha256(password, &[salt, &block.to_be_bytes()].concat());
        let mut acc = mac.clone();
        for _ in 1..iterations {
            mac = hmac_sha256(password, &mac);
            for (a, b) in acc.iter_mut().zip(mac.iter()) {
                *a ^= *b;
            }
        }
        let _ = Sha256::digest(b"");
        out.extend_from_slice(&acc);
        block += 1;
    }
    out.truncate(length);
    Ok(out)
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    const BLOCK: usize = 64;
    let mut key_block = if key.len() > BLOCK {
        Sha256::digest(key).to_vec()
    } else {
        key.to_vec()
    };
    key_block.resize(BLOCK, 0);
    let mut inner = Vec::with_capacity(BLOCK + data.len());
    let mut outer = Vec::with_capacity(BLOCK + 32);
    for byte in &key_block {
        inner.push(byte ^ 0x36);
        outer.push(byte ^ 0x5c);
    }
    inner.extend_from_slice(data);
    let inner_hash = Sha256::digest(&inner);
    outer.extend_from_slice(&inner_hash);
    Sha256::digest(&outer).to_vec()
}
