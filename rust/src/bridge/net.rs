//! Native source fetcher — the Rust port of `desktop/src/bridge/net.js`
//! (which itself mirrors the Android `Bridge.get()`).
//!
//! The page cannot make cross-origin requests (CSP `connect-src 'self'`), so every
//! library request is handed to the app: checked against the same host allow-list
//! the Android build trusts, fetched with the same mobile user agent, size-capped,
//! and returned to the page through `https://kuro.local/result/<id>`.

use std::collections::HashSet;
use std::io::Read;
use std::sync::OnceLock;
use std::time::Duration;

use flate2::read::GzDecoder;
use url::Url;

pub const SOURCE_UA: &str =
    "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36";
pub const MIRURO_ORIGIN: &str = "https://www.miruro.cx";
pub const MAX_SOURCE_BYTES: usize = 2_500_000;

pub fn source_hosts() -> &'static HashSet<&'static str> {
    static HOSTS: OnceLock<HashSet<&'static str>> = OnceLock::new();
    HOSTS.get_or_init(|| {
        [
            "www.animevillage.org",
            "gogoanimes.cv",
            "aniwaves.tv",
            "anikoto.cz",
            "hianime.ms",
            "hianime.dk",
            "hianime.gg",
            "hianime.bz",
            "hianime.me",
            "hianime.pe",
            "hianime.tf",
            "9anime.or.at",
            "zorotv.ba",
            "animesalt.cx",
            "aniwaves.ru",
            "hianimeq.top",
            "www.zenkaitv.com",
            "animeav1.com",
            "aniwatch.co.at",
            "www.miruro.cx",
            "miruro.cx",
            "kitsunee.moe",
            "api.animeparadise.moe",
            // The page's own allow-list accepts the web origin too, and the news
            // sheet links to it.
            "www.animeparadise.moe",
        ]
        .into_iter()
        .collect()
    })
}

fn allow_path(host: &str, path: &str) -> bool {
    match host {
        "api.animeparadise.moe" => path == "/search" || is_episode_path(path),
        "www.animeparadise.moe" => path == "/" || is_episode_path(path),
        "www.animevillage.org" => {
            path.starts_with("/api/search")
                || (path.starts_with("/api/episodes/") && slug_ok(&path["/api/episodes/".len()..]))
                || (path.starts_with("/api/stream/") && slug_ok(&path["/api/stream/".len()..]))
        }
        _ => true,
    }
}

fn is_episode_path(path: &str) -> bool {
    path.starts_with("/anime/")
        && path.ends_with("/episode")
        && path["/anime/".len()..path.len() - "/episode".len()]
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        && !path["/anime/".len()..path.len() - "/episode".len()].is_empty()
}

fn slug_ok(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 160
        && slug.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// The native `get()` validation: https only, default port, no credentials,
/// host allow-list, and per-host path rules. The error text is what the page shows.
pub fn validate_source_url(raw: &str) -> Result<Url, String> {
    const BAD: &str = "Invalid source URL";
    if raw.is_empty() || raw.len() > 4096 {
        return Err(BAD.into());
    }
    let url = Url::parse(raw).map_err(|_| BAD.to_string())?;
    if url.scheme() != "https" {
        return Err("Source not allowed".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Source not allowed".into());
    }
    if url.port().is_some() {
        return Err("Source not allowed".into());
    }
    let host = url.host_str().unwrap_or("");
    if !source_hosts().contains(host) {
        return Err("Source not allowed".into());
    }
    if !allow_path(host, url.path()) {
        return Err("Source path not allowed".into());
    }
    Ok(url)
}

pub fn is_miruro(url: &Url) -> bool {
    url.host_str() == Some("www.miruro.cx")
}

fn request_headers(url: &Url, cookie: &str) -> Vec<(String, String)> {
    let host = url.host_str().unwrap_or("");
    let mut headers = vec![
        ("User-Agent".to_string(), SOURCE_UA.to_string()),
        (
            "Accept".to_string(),
            "text/html,application/json,*/*".to_string(),
        ),
        ("X-Requested-With".to_string(), "XMLHttpRequest".to_string()),
    ];
    if host == "aniwaves.tv" || host == "anikoto.cz" {
        headers.push(("Referer".into(), format!("https://{host}/")));
    }
    if is_miruro(url) {
        headers.push(("Origin".into(), MIRURO_ORIGIN.to_string()));
        headers.push(("Referer".into(), format!("{MIRURO_ORIGIN}/")));
        if !cookie.is_empty() && cookie.len() <= 8192 {
            headers.push(("Cookie".into(), cookie.to_string()));
        }
    }
    headers
}

/// Library 11 answers its JSON API with an XOR+gzip envelope.
pub fn decode_miruro(bytes: &[u8], limit: usize) -> Result<Vec<u8>, String> {
    const KEY: &[u8] = b"miruro/catalog";
    let decoded: Vec<u8> = bytes
        .iter()
        .enumerate()
        .map(|(index, byte)| byte ^ KEY[index % KEY.len()])
        .collect();
    let mut out = Vec::new();
    let mut decoder = GzDecoder::new(&decoded[..]);
    let mut chunk = [0u8; 8192];
    loop {
        match decoder.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if out.len() + n > limit {
                    return Err("Source response too large".into());
                }
                out.extend_from_slice(&chunk[..n]);
            }
            Err(_) => return Err("Library 11 catalogue response could not be decoded".into()),
        }
    }
    Ok(out)
}

/// Library 12 returns a huge episode payload; keep only what the app draws.
pub fn compact_kitsune(json: &str) -> Result<String, String> {
    if json.len() > 6_500_000 {
        return Err("Library 12 response is too large".into());
    }
    let root: serde_json::Value =
        serde_json::from_str(json).map_err(|_| "Library 12 episode list unavailable".to_string())?;
    let original = root
        .get("providers")
        .and_then(|p| p.get("anikoto"))
        .ok_or_else(|| "Library 12 episode list unavailable".to_string())?;
    let meta = original
        .get("meta")
        .ok_or_else(|| "Library 12 episode list is incomplete".to_string())?;
    let raw_episodes = original
        .get("episodes")
        .ok_or_else(|| "Library 12 episode list is incomplete".to_string())?;

    let mut minimal_meta = serde_json::Map::new();
    minimal_meta.insert(
        "title".into(),
        serde_json::Value::String(
            meta.get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .chars()
                .take(240)
                .collect(),
        ),
    );
    minimal_meta.insert(
        "malId".into(),
        serde_json::json!(meta.get("malId").and_then(|v| v.as_i64()).unwrap_or(0)),
    );

    let mut episodes = serde_json::Map::new();
    for lang in ["sub", "dub"] {
        let list = raw_episodes
            .get(lang)
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if list.len() > 5000 {
            return Err("Library 12 episode list is too large".into());
        }
        let mut out = Vec::new();
        for entry in list {
            let Some(number) = entry.get("number").and_then(|v| v.as_i64()) else {
                continue;
            };
            if !(1..=5000).contains(&number) {
                continue;
            }
            let id = entry.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if id.len() > 128 {
                continue;
            }
            let expected = format!("/{lang}/anikoto-{number}");
            if !id.starts_with("watch/anikoto/") || !id.ends_with(&expected) {
                continue;
            }
            if entry.get("audio").and_then(|v| v.as_str()).unwrap_or("") != lang {
                continue;
            }
            out.push(serde_json::json!({
                "id": id,
                "number": number,
                "audio": lang,
                "title": entry.get("title").and_then(|v| v.as_str()).unwrap_or("").chars().take(160).collect::<String>(),
            }));
        }
        episodes.insert(lang.to_string(), serde_json::Value::Array(out));
    }

    Ok(serde_json::json!({
        "providers": { "anikoto": { "meta": minimal_meta, "episodes": episodes } }
    })
    .to_string())
}

fn fetch_bytes(url: &Url, cookie: &str, max_bytes: usize, timeout: Duration) -> Result<(Vec<u8>, String), String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        // `timeout_global` alone leaves a stalled TLS handshake hanging forever on
        // Windows; Android's HttpURLConnection had per-phase timeouts, so mirror
        // those and cap redirects the way it did (10).
        .timeout_global(Some(timeout))
        .timeout_connect(Some(Duration::from_secs(12)))
        .timeout_recv_response(Some(Duration::from_secs(20)))
        .max_redirects(10)
        .http_status_as_error(false)
        .build()
        .into();
    let mut request = agent.get(url.as_str());
    for (name, value) in request_headers(url, cookie) {
        request = request.header(&name, value);
    }
    let response = request
        .call()
        .map_err(|error| readable_network_error(&error))?;
    let status = response.status().as_u16();
    if status >= 400 {
        return Err(format!("HTTP {status}"));
    }
    // A 200 with an HTML challenge page is what the libraries answer with when
    // they rate-limit; the page turns that into "human verification", so the
    // body has to reach it rather than being treated as an error here.
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_lowercase();
    let mut body = Vec::new();
    response
        .into_body()
        .into_with_config()
        .limit(max_bytes as u64)
        .reader()
        .read_to_end(&mut body)
        .map_err(|_| "Source response too large".to_string())?;
    Ok((body, content_type))
}

fn readable_network_error(error: &ureq::Error) -> String {
    let text = error.to_string();
    if text.to_lowercase().contains("timeout") {
        "Source request timed out".into()
    } else {
        text
    }
}

/// Fetches a library response and returns UTF-8 text.
///
/// One retry on a transport error (not on HTTP 4xx/5xx): the libraries have
/// flaky edge nodes and Android's host-health tracking effectively did the same
/// by forgetting a host after a failure and letting the page rotate.
pub fn fetch_source(raw: &str, cookie: &str) -> Result<String, String> {
    match fetch_source_with(raw, cookie, MAX_SOURCE_BYTES, Duration::from_secs(25)) {
        Ok(text) => Ok(text),
        Err(first) if !first.starts_with("HTTP ") && first != "Source not allowed" => {
            fetch_source_with(raw, cookie, MAX_SOURCE_BYTES, Duration::from_secs(20))
                .map_err(|_| first)
        }
        Err(error) => Err(error),
    }
}

pub fn fetch_source_with(
    raw: &str,
    cookie: &str,
    max_bytes: usize,
    timeout: Duration,
) -> Result<String, String> {
    let url = validate_source_url(raw)?;
    let (mut body, content_type) = fetch_bytes(&url, cookie, max_bytes, timeout)?;

    if is_miruro(&url)
        && url.path().starts_with("/api/v1/anime")
        && content_type.contains("application/octet-stream")
    {
        body = decode_miruro(&body, max_bytes)?;
    }
    let text = String::from_utf8_lossy(&body).into_owned();

    if url.host_str() == Some("kitsunee.moe") {
        let path = url.path();
        let tail = path.strip_prefix("/api/episodes/anikoto/").unwrap_or("");
        if !tail.is_empty() && tail.chars().all(|c| c.is_ascii_digit()) && tail.len() <= 8 {
            return compact_kitsune(&text);
        }
    }
    Ok(text)
}
