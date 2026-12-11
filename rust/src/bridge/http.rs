//! Small HTTP helpers shared by the catalogue, news and account code.
//!
//! One user agent for app-owned requests, one timeout policy, and percent
//! encoding that matches the Java `URLEncoder` the Android build uses for form
//! bodies and query strings.

use std::sync::OnceLock;
use std::time::Duration;

use ureq::Agent;

pub const APP_UA: &str = "Kuro.tv Desktop/1.5.8";

pub fn agent() -> Agent {
    static AGENT: OnceLock<Agent> = OnceLock::new();
    AGENT
        .get_or_init(|| {
            ureq::Agent::config_builder()
                .timeout_global(Some(Duration::from_secs(25)))
                .http_status_as_error(false)
                .user_agent(APP_UA)
                .build()
                .into()
        })
        .clone()
}

/// `application/x-www-form-urlencoded` encoding (space → `+`, like Java).
pub fn form_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'*' => {
                out.push(byte as char)
            }
            b' ' => out.push('+'),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// Builds `key=value&…` from pairs, encoding both sides.
pub fn form(pairs: &[(&str, &str)]) -> String {
    pairs
        .iter()
        .map(|(key, value)| format!("{}={}", form_encode(key), form_encode(value)))
        .collect::<Vec<_>>()
        .join("&")
}

/// GET returning JSON, mapping transport problems to the page's wording.
#[allow(dead_code)]
pub fn get_json(url: &str) -> Result<serde_json::Value, String> {
    let response = agent()
        .get(url)
        .header("Accept", "application/json")
        .call()
        .map_err(|error| describe(error))?;
    if response.status().as_u16() >= 400 {
        return Err(format!("HTTP {}", response.status().as_u16()));
    }
    response
        .into_body()
        .read_json()
        .map_err(|_| "The server returned an unreadable response.".to_string())
}

fn describe(error: ureq::Error) -> String {
    let text = error.to_string();
    if text.to_lowercase().contains("timeout") {
        "Request timed out".into()
    } else {
        text
    }
}
