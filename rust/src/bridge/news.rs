//! "Anime updates" for the desktop build — port of `desktop/src/bridge/news.js`
//! and `KuroNews541`.
//!
//! Only public RSS/Atom/RDF documents are parsed (never page scripts), and every
//! link and image is checked against the same host allow-lists the app uses.
//! Desktop has no background job scheduler, so this is a bounded on-demand
//! cache: `cache` returns the last fetch, `refresh` fetches (throttled to two
//! minutes, like Android) and `force` bypasses the throttle.

use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use super::store::{now_ms, Store};

pub const MAX_CACHE: usize = 150;
pub const THROTTLE_MS: u64 = 2 * 60 * 1000;
pub const MAX_FEED_BYTES: usize = 1_500_000;
const UA: &str = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36";

#[derive(Clone, Copy)]
pub enum Format {
    Feed,
    AniplexHtml,
    AnimeOnly,
}

#[derive(Clone, Copy)]
pub struct Feed {
    pub id: &'static str,
    pub label: &'static str,
    pub kind: &'static str,
    pub url: &'static str,
    pub format: Format,
}

pub const FEEDS: &[Feed] = &[
    Feed {
        id: "crunchyroll",
        label: "Crunchyroll News",
        kind: "news",
        url: "https://cr-news-api-service.prd.crunchyrollsvc.com/v1/en-US/rss",
        format: Format::Feed,
    },
    Feed {
        id: "animecorner",
        label: "Anime Corner",
        kind: "news",
        url: "https://animecorner.me/feed/",
        format: Format::Feed,
    },
    Feed {
        id: "trending541",
        label: "Anime Trending",
        kind: "news",
        url: "https://anitrendz.net/news/feed/",
        format: Format::Feed,
    },
    Feed {
        id: "mal541",
        label: "MyAnimeList News",
        kind: "news",
        url: "https://myanimelist.net/rss/news.xml",
        format: Format::Feed,
    },
    Feed {
        id: "tohostore541",
        label: "TOHO animation Store · official blog",
        kind: "official",
        url: "https://tohoanimationstore.us/blogs/news/tagged/news.atom",
        format: Format::Feed,
    },
    Feed {
        id: "aniplexjp541",
        label: "Aniplex official · Japan",
        kind: "official",
        url: "https://www.aniplex.co.jp/news/",
        format: Format::AniplexHtml,
    },
    Feed {
        id: "kadopr541",
        label: "KADOKAWA press · Japan",
        kind: "official",
        url: "https://prtimes.jp/companyrdf.php?company_id=7006",
        format: Format::AnimeOnly,
    },
];

/* --------------------------------------------------------------- helpers */

fn sha(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

fn host_matches(host: &str, domain: &str) -> bool {
    host == domain || host == format!("www.{domain}")
}

/// Allow-listed article links; empty string means "reject".
pub fn safe_link(address: &str) -> String {
    let Ok(url) = url::Url::parse(address.trim()) else {
        return String::new();
    };
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return String::new();
    }
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    if host.is_empty() {
        return String::new();
    }
    let ok = host == "crunchyroll.com"
        || host.ends_with(".crunchyroll.com")
        || host_matches(&host, "animecorner.me")
        || host_matches(&host, "anitrendz.net")
        || host_matches(&host, "myanimelist.net")
        || host_matches(&host, "tohoanimationstore.us")
        || host_matches(&host, "aniplex.co.jp")
        || host_matches(&host, "prtimes.jp")
        || host_matches(&host, "youtube.com")
        || host == "anilist.co";
    if ok {
        url.to_string()
    } else {
        String::new()
    }
}

pub fn safe_image(address: &str) -> String {
    let Ok(url) = url::Url::parse(address.trim()) else {
        return String::new();
    };
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return String::new();
    }
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let path = url.path();
    let ok = host == "a.storyblok.com"
        || host_matches(&host, "animecorner.me")
        || host_matches(&host, "anitrendz.net")
        || host == "cdn.myanimelist.net"
        || host == "ytimg.com"
        || host.ends_with(".ytimg.com")
        || host == "s4.anilist.co"
        || host == "s3.anilist.co"
        || (host == "i0.wp.com" && path.starts_with("/anitrendz.net/news/wp-content/uploads/"));
    if ok {
        url.to_string()
    } else {
        String::new()
    }
}

fn named_entities(text: &str) -> String {
    const NAMED: &[(&str, &str)] = &[
        ("&nbsp;", " "),
        ("&hellip;", "…"),
        ("&mdash;", "—"),
        ("&ndash;", "–"),
        ("&rsquo;", "’"),
        ("&lsquo;", "‘"),
        ("&ldquo;", "“"),
        ("&rdquo;", "”"),
        ("&quot;", "\""),
        ("&apos;", "'"),
        ("&#39;", "'"),
        ("&lt;", "<"),
        ("&gt;", ">"),
        ("&amp;", "&"),
    ];
    let mut out = text.to_string();
    for (from, to) in NAMED {
        out = out.replace(from, to);
    }
    entities_numeric(&out)
}

fn entities_numeric(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let bytes: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == '&' && i + 1 < bytes.len() && bytes[i + 1] == '#' {
            if let Some(end) = text_until_semicolon(&bytes, i + 2) {
                let code: String = bytes[i + 2..end].iter().collect();
                let point = if let Some(hex) = code.strip_prefix('x').or_else(|| code.strip_prefix('X')) {
                    u32::from_str_radix(hex, 16).ok()
                } else {
                    code.parse::<u32>().ok()
                };
                if let Some(point) = point {
                    if point > 0 && point <= 0x10ffff {
                        if let Some(ch) = char::from_u32(point) {
                            out.push(ch);
                            i = end + 1;
                            continue;
                        }
                    }
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    out
}

fn text_until_semicolon(chars: &[char], start: usize) -> Option<usize> {
    let mut index = start;
    while index < chars.len() && index - start < 10 {
        if chars[index] == ';' {
            return Some(index);
        }
        if !chars[index].is_ascii_alphanumeric() && chars[index] != 'x' && chars[index] != 'X' {
            return None;
        }
        index += 1;
    }
    None
}

/// Strips markup and collapses whitespace, with an ellipsis on truncation.
pub fn plain(text: &str, max: usize) -> String {
    let cleaned = named_entities(&text.replace("<![CDATA[", "").replace("]]>", ""));
    let stripped = strip_tags(&strip_blocks(&cleaned));
    let collapsed = stripped.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() > max {
        let chars: Vec<char> = collapsed.chars().collect();
        let mut cut = max;
        // Prefer a word boundary, but not deeper than half the budget.
        if let Some(space) = collapsed[..byte_index(&chars, max)].rfind(' ') {
            if space >= byte_index(&chars, max / 2) {
                cut = collapsed[..space].chars().count();
            }
        }
        let head: String = chars[..cut.min(chars.len())].iter().collect();
        format!("{}…", head.trim_end())
    } else {
        collapsed
    }
}

fn byte_index(chars: &[char], count: usize) -> usize {
    chars.iter().take(count).map(|c| c.len_utf8()).sum()
}

fn strip_blocks(text: &str) -> String {
    // Drop <script>/<style> bodies case-insensitively without a regex crate.
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0;
    for tag in ["script", "style"] {
        let open = format!("<{tag}");
        let close = format!("</{tag}");
        while let Some(start) = lower[cursor..].find(&open) {
            let start = cursor + start;
            out.push_str(&text[cursor..start]);
            match lower[start..].find(&close) {
                Some(offset) => {
                    let end = start + offset;
                    match lower[end..].find('>') {
                        Some(tail) => cursor = end + tail + 1,
                        None => {
                            cursor = text.len();
                            break;
                        }
                    }
                }
                None => {
                    cursor = text.len();
                    break;
                }
            }
        }
    }
    out.push_str(&text[cursor.min(text.len())..]);
    out
}

fn strip_tags(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut depth = 0usize;
    for ch in text.chars() {
        match ch {
            '<' => depth += 1,
            '>' if depth > 0 => {
                depth -= 1;
                out.push(' ');
            }
            _ if depth == 0 => out.push(ch),
            _ => {}
        }
    }
    out
}

fn parse_date(text: &str) -> u64 {
    let value = text.trim();
    if value.is_empty() {
        return 0;
    }
    parse_rfc822_or_iso(value)
}

fn parse_rfc822_or_iso(value: &str) -> u64 {
    // Accept RFC 822 (`Wed, 02 Oct 2024 13:00:00 +0000`) and ISO 8601.
    if let Some(stamp) = iso_timestamp(value) {
        return stamp;
    }
    let mut parts = value.split_whitespace().filter(|p| !p.ends_with(','));
    let (Some(day), Some(month), Some(year)) = (parts.next(), parts.next(), parts.next()) else {
        return 0;
    };
    let (Some(time), Some(zone)) = (parts.next(), parts.next()) else {
        return 0;
    };
    let day: i64 = day.parse().unwrap_or(0);
    let month = month_number(month);
    let year: i64 = year.parse().unwrap_or(0);
    if day == 0 || month == 0 || year == 0 {
        return 0;
    }
    let mut clock = time.split(':');
    let hour: i64 = clock.next().and_then(|v| v.parse().ok()).unwrap_or(0);
    let minute: i64 = clock.next().and_then(|v| v.parse().ok()).unwrap_or(0);
    let second: i64 = clock.next().and_then(|v| v.parse().ok()).unwrap_or(0);
    let offset = zone_offset(zone);
    epoch_ms(year, month, day, hour, minute, second, offset)
}

fn month_number(name: &str) -> i64 {
    const MONTHS: [&str; 12] = [
        "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
    ];
    let lower = name.to_ascii_lowercase();
    MONTHS
        .iter()
        .position(|m| lower.starts_with(m))
        .map(|index| index as i64 + 1)
        .unwrap_or(0)
}

fn zone_offset(zone: &str) -> i64 {
    match zone {
        "GMT" | "UT" | "UTC" | "Z" => 0,
        _ => {
            let (sign, rest) = match zone.as_bytes().first() {
                Some(b'+') => (1, &zone[1..]),
                Some(b'-') => (-1, &zone[1..]),
                _ => return 0,
            };
            let digits: String = rest.chars().filter(|c| c.is_ascii_digit()).collect();
            if digits.len() < 4 {
                return 0;
            }
            let hours: i64 = digits[0..2].parse().unwrap_or(0);
            let minutes: i64 = digits[2..4].parse().unwrap_or(0);
            sign * (hours * 3600 + minutes * 60)
        }
    }
}

fn iso_timestamp(value: &str) -> Option<u64> {
    let bytes = value.as_bytes();
    if bytes.len() < 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year: i64 = value[0..4].parse().ok()?;
    let month: i64 = value[5..7].parse().ok()?;
    let day: i64 = value[8..10].parse().ok()?;
    let mut hour = 0;
    let mut minute = 0;
    let mut second = 0;
    let mut offset = 0;
    if bytes.len() >= 16 && bytes[10] == b'T' {
        hour = value[11..13].parse().ok()?;
        minute = value[14..16].parse().ok()?;
        if bytes.len() >= 19 {
            second = value[17..19].parse().ok()?;
        }
        if let Some(rest) = value.get(19..) {
            let rest = rest.trim_start_matches('.');
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            let _ = digits;
            if let Some(pos) = rest.find(['+', '-', 'Z']) {
                offset = zone_offset(&rest[pos..]);
            }
        }
    }
    Some(epoch_ms(year, month, day, hour, minute, second, offset))
}

/// Seconds since the Unix epoch for a civil time; needs no time crate.
fn civil_to_ms(year: i64, month: i64, day: i64, hour: i64, minute: i64, second: i64) -> i64 {
    let mut y = year;
    let mut m = month;
    if m <= 2 {
        y -= 1;
        m += 12;
    }
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    days * 86_400 + hour * 3600 + minute * 60 + second
}

/// Unix milliseconds for a civil time at `offset_seconds` from UTC, clamped at
/// the epoch so a malformed feed date becomes `0` ("unknown") rather than a panic.
fn epoch_ms(
    year: i64,
    month: i64,
    day: i64,
    hour: i64,
    minute: i64,
    second: i64,
    offset_seconds: i64,
) -> u64 {
    let seconds = civil_to_ms(year, month, day, hour, minute, second) - offset_seconds;
    if seconds <= 0 {
        return 0;
    }
    (seconds as u64) * 1000
}

/// Case-insensitive `<name ...>body</name>` extraction.
fn first_tag(source: &str, names: &[&str]) -> String {
    for name in names {
        if let Some(body) = tag_body(source, name) {
            return body;
        }
    }
    String::new()
}

fn tag_body(source: &str, name: &str) -> Option<String> {
    let lower = source.to_ascii_lowercase();
    let open = format!("<{}", name.to_ascii_lowercase());
    let mut search = 0;
    while let Some(found) = lower[search..].find(&open) {
        let start = search + found;
        let after = lower.as_bytes().get(start + open.len()).copied().unwrap_or(b' ');
        if after.is_ascii_alphanumeric() || after == b':' || after == b'-' || after == b'_' {
            search = start + open.len();
            continue;
        }
        let Some(close_open) = lower[start..].find('>') else {
            return None;
        };
        let body_start = start + close_open + 1;
        let close = format!("</{}>", name.to_ascii_lowercase());
        let end = lower[body_start..].find(&close)?;
        return Some(source[body_start..body_start + end].to_string());
    }
    None
}

fn attr(source: &str, name: &str) -> String {
    let lower = source.to_ascii_lowercase();
    let target = name.to_ascii_lowercase();
    let mut search = 0;
    while let Some(found) = lower[search..].find(&target) {
        let start = search + found;
        let mut index = start + target.len();
        let bytes = source.as_bytes();
        while index < bytes.len() && (bytes[index] as char).is_ascii_whitespace() {
            index += 1;
        }
        if index < bytes.len() && bytes[index] == b'=' {
            index += 1;
            while index < bytes.len() && (bytes[index] as char).is_ascii_whitespace() {
                index += 1;
            }
            if index < bytes.len() && (bytes[index] == b'"' || bytes[index] == b'\'') {
                let quote = bytes[index];
                let value_start = index + 1;
                if let Some(end) = bytes[value_start..].iter().position(|b| *b == quote) {
                    return source[value_start..value_start + end].to_string();
                }
            }
        }
        search = start + target.len();
    }
    String::new()
}

fn atom_link(block: &str) -> String {
    let lower = block.to_ascii_lowercase();
    let mut search = 0;
    while let Some(found) = lower[search..].find("<link") {
        let start = search + found;
        let Some(end) = lower[start..].find('>') else { break };
        let tag = &block[start..start + end + 1];
        let rel = attr(tag, "rel");
        if rel.is_empty() || rel == "alternate" {
            let href = attr(tag, "href");
            if !href.is_empty() {
                return href;
            }
        }
        search = start + end + 1;
    }
    String::new()
}

/// First http(s) `<img src>`/`data-src` in an HTML fragment, host-checked.
fn first_body_image(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let mut search = 0;
    while let Some(found) = lower[search..].find("<img") {
        let start = search + found;
        let Some(end) = lower[start..].find('>') else { break };
        let tag = &html[start..start + end + 1];
        for name in ["src", "data-src", "data-lazy-src"] {
            let value = attr(tag, name);
            if !value.is_empty() {
                let safe = safe_image(&value);
                if !safe.is_empty() {
                    return safe;
                }
            }
        }
        search = start + end + 1;
    }
    String::new()
}

fn encoded_image(block: &str) -> String {
    let Some(body) = tag_body(block, "content:encoded") else {
        return String::new();
    };
    let lower = body.to_ascii_lowercase();
    let mut search = 0;
    while let Some(found) = lower[search..].find("<img") {
        let start = search + found;
        let Some(end) = lower[start..].find('>') else { break };
        let tag = &body[start..start + end + 1];
        let src = attr(tag, "src");
        if !src.is_empty() {
            return safe_image(&named_entities(&src));
        }
        search = start + end + 1;
    }
    String::new()
}

fn anime_term(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("anime")
        || text.contains("アニメ")
        || text.contains("声優")
        || text.contains("アニメーション")
}

/* ----------------------------------------------------------------- parse */

pub fn parse_feed(xml: &str, feed: &Feed) -> Result<Vec<Value>, String> {
    if xml.len() > MAX_FEED_BYTES {
        return Err("Feed too large".into());
    }
    let cleaned = xml.trim_start_matches('\u{feff}').to_string();
    let root = document_root(&cleaned);
    let is_atom = root == "feed";
    let is_rss = root == "rss";
    let is_rdf = root.starts_with("rdf") || cleaned.to_ascii_lowercase().contains("<rdf:rdf");
    if !is_atom && !is_rss && !is_rdf {
        return Err("Unexpected feed document".into());
    }

    let block_tag = if is_atom { "entry" } else { "item" };
    let mut items: Vec<Value> = Vec::new();
    let mut used: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut cursor = 0;
    for _ in 0..200 {
        let Some(block) = next_block(&cleaned, block_tag, cursor) else {
            break;
        };
        cursor = block.1;
        let body = &cleaned[block.0..block.1];
        let title = plain(&first_tag(body, &["title"]), 300);
        let link = if is_atom {
            atom_link(body)
        } else {
            plain(&first_tag(body, &["link"]), 2000)
        };
        let url = safe_link(&link);
        if title.is_empty() || url.is_empty() {
            continue;
        }

        // `first_tag` returns the first *present* tag, so a RSS item that only
        // carries `content:encoded` (WordPress feeds do) still gets its summary,
        // and an Atom entry with both prefers `summary`.
        let mut description = if is_atom {
            first_tag(body, &["summary", "content"])
        } else {
            let description = first_tag(body, &["description"]);
            if description.trim().is_empty() {
                first_tag(body, &["content:encoded"])
            } else {
                description
            }
        };
        if is_atom {
            if let Some(media) = tag_body(body, "media:description") {
                description = media;
            }
        }
        if matches!(feed.format, Format::AnimeOnly) && !anime_term(&format!("{title} {description}")) {
            continue;
        }

        let published = parse_date(&first_tag(
            body,
            if is_atom {
                &["published", "updated"]
            } else {
                &["pubDate", "dc:date"]
            },
        ));

        let mut image = String::new();
        if let Some(thumb) = tag_open(body, "media:thumbnail") {
            image = safe_image(&attr(&thumb, "url"));
        }
        if image.is_empty() {
            if let Some(content) = tag_open(body, "media:content") {
                image = safe_image(&attr(&content, "url"));
            }
        }
        if image.is_empty() {
            if let Some(enclosure) = tag_open(body, "enclosure") {
                let kind = attr(&enclosure, "type").to_ascii_lowercase();
                if kind.starts_with("image/") {
                    image = safe_image(&attr(&enclosure, "url"));
                }
            }
        }
        if image.is_empty() {
            image = encoded_image(body);
        }
        if image.is_empty() {
            // Last resort: the first <img> in the description body.
            image = first_body_image(&description);
        }

        let guid = {
            let raw = plain(&first_tag(body, if is_atom { &["id"] } else { &["guid"] }), 2000);
            if raw.is_empty() {
                url.clone()
            } else {
                raw
            }
        };
        let id = format!("{}:{}", feed.id, sha(&guid));
        if !used.insert(id.clone()) {
            continue;
        }
        let mut item = Map::new();
        item.insert("id".into(), json!(id));
        item.insert("title".into(), json!(title));
        item.insert("summary".into(), json!(plain(&description, 380)));
        item.insert("url".into(), json!(url));
        item.insert("image".into(), json!(image));
        item.insert("source".into(), json!(feed.label));
        item.insert("kind".into(), json!(feed.kind));
        item.insert("published".into(), json!(published));
        items.push(Value::Object(item));
    }
    if items.is_empty() {
        return Err("No readable items".into());
    }
    Ok(items)
}

/// The document element's local name: skips the XML declaration, comments,
/// doctype and any namespaced prefix, so `<rss>`, `<feed>` and `<rdf:RDF>` all
/// report as themselves.
fn document_root(xml: &str) -> String {
    let mut rest = xml.trim_start();
    loop {
        if let Some(tail) = rest.strip_prefix("<?") {
            match tail.find("?>") {
                Some(end) => rest = tail[end + 2..].trim_start(),
                None => return String::new(),
            }
        } else if let Some(tail) = rest.strip_prefix("<!--") {
            match tail.find("-->") {
                Some(end) => rest = tail[end + 3..].trim_start(),
                None => return String::new(),
            }
        } else if rest.starts_with("<!") {
            match rest.find('>') {
                Some(end) => rest = rest[end + 1..].trim_start(),
                None => return String::new(),
            }
        } else {
            break;
        }
    }
    let name: String = rest
        .trim_start_matches('<')
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == ':' || *c == '_' || *c == '-' || *c == '.')
        .collect();
    let local = name.rsplit(':').next().unwrap_or("");
    local.to_ascii_lowercase()
}

/// Returns `(body_start, body_end)` for the next `<tag>…</tag>` pair.
fn next_block(source: &str, tag: &str, from: usize) -> Option<(usize, usize)> {
    let lower = source.to_ascii_lowercase();
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut search = from;
    while let Some(found) = lower[search..].find(&open) {
        let start = search + found;
        let after = lower.as_bytes().get(start + open.len()).copied().unwrap_or(b' ');
        if after.is_ascii_alphanumeric() {
            search = start + open.len();
            continue;
        }
        // Malformed markup must not end the feed: skip this block and keep
        // looking. Returning `None` here used to truncate everything after the
        // first unclosed `<item>`, which is how a single bad publisher entry
        // blanked a whole category.
        let Some(open_end) = lower[start..].find('>') else {
            return None;
        };
        let body_start = start + open_end + 1;
        if lower.as_bytes().get(start + open.len()..start + open_end).is_some_and(|attrs| {
            attrs.last() == Some(&b'/')
        }) {
            // `<item/>` — empty entry, nothing to read.
            search = body_start;
            continue;
        }
        match lower[body_start..].find(&close) {
            Some(offset) => return Some((body_start, body_start + offset)),
            // Unclosed block: take the rest of the document as this item so the
            // parser still reports what it can, then stop.
            None => return Some((body_start, lower.len())),
        }
    }
    None
}

fn tag_open(source: &str, tag: &str) -> Option<String> {
    let lower = source.to_ascii_lowercase();
    let start = lower.find(&tag.to_ascii_lowercase())?;
    let end = start + lower[start..].find('>')?;
    Some(source[start..=end].to_string())
}

fn class_text(html: &str, class_name: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let mut search = 0;
    while let Some(found) = lower[search..].find("<div") {
        let start = search + found;
        let Some(end) = lower[start..].find('>') else { break };
        let open = &html[start..start + end + 1];
        if attr(open, "class").split_whitespace().any(|c| c == class_name) {
            if let Some(body) = tag_body(&html[start + end + 1..], "div") {
                return body;
            }
        }
        search = start + end + 1;
    }
    String::new()
}

/// Aniplex publishes a plain Japanese news index rather than a feed.
pub fn parse_aniplex(html: &str, feed: &Feed) -> Result<Vec<Value>, String> {
    let lower = html.to_ascii_lowercase();
    let mut items: Vec<Value> = Vec::new();
    let mut used: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut search = 0;
    while items.len() < 40 {
        let Some(found) = lower[search..].find("p-news-archive__list-item") else {
            break;
        };
        let marker = search + found;
        // Walk back to the enclosing <li> and forward to its close.
        let Some(list_item) = lower[..marker].rfind("<li") else { break };
        let Some(card_end) = lower[marker..].find("</li>") else { break };
        let card = &html[list_item..marker + card_end];
        search = marker + card_end;

        let Some(link) = href_news_id(card) else { continue };
        let title = plain(&class_text(card, "p-news-article__title"), 300);
        let summary = plain(&class_text(card, "p-news-article__category"), 150);
        let date_text = plain(&class_text(card, "p-news-article__date"), 20);
        let published = parse_aniplex_date(&date_text);
        let url = safe_link(&format!("https://www.aniplex.co.jp/news/detail/?id={link}"));
        if title.is_empty() || url.is_empty() {
            continue;
        }
        let id = format!("{}:{}", feed.id, sha(&url));
        if !used.insert(id.clone()) {
            continue;
        }
        let mut item = Map::new();
        item.insert("id".into(), json!(id));
        item.insert("title".into(), json!(title));
        item.insert("summary".into(), json!(summary));
        item.insert("url".into(), json!(url));
        item.insert("image".into(), json!(""));
        item.insert("source".into(), json!(feed.label));
        item.insert("kind".into(), json!(feed.kind));
        item.insert("published".into(), json!(published));
        items.push(Value::Object(item));
    }
    if items.is_empty() {
        return Err("Official index unavailable or changed".into());
    }
    Ok(items)
}

fn href_news_id(card: &str) -> Option<String> {
    let lower = card.to_ascii_lowercase();
    let mut search = 0;
    while let Some(found) = lower[search..].find("/news/detail/?id=") {
        let start = search + found + "/news/detail/?id=".len();
        let digits: String = card[start..].chars().take_while(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() && digits.len() <= 9 {
            return Some(digits);
        }
        search = start;
    }
    None
}

fn parse_aniplex_date(text: &str) -> u64 {
    let parts: Vec<&str> = text.split(['.', '/', '-']).collect();
    if parts.len() != 3 {
        return 0;
    }
    let (Ok(year), Ok(month), Ok(day)) = (
        parts[0].trim().parse::<i64>(),
        parts[1].trim().parse::<i64>(),
        parts[2].trim().parse::<i64>(),
    ) else {
        return 0;
    };
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return 0;
    }
    // Japan Standard Time midnight.
    epoch_ms(year, month, day, 0, 0, 0, 9 * 3600)
}

/* ---------------------------------------------------------------- server */

pub struct News {
    store: Store,
    in_flight: Mutex<()>,
}

impl News {
    pub fn new(store: Store) -> News {
        News {
            store,
            in_flight: Mutex::new(()),
        }
    }

    pub fn cached(&self) -> Value {
        let cache = self.store.get("news.cache").unwrap_or(Value::Null);
        let items = cache.get("items").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let failed = cache.get("failed").and_then(|v| v.as_array()).cloned().unwrap_or_default();
        let checked_at = cache.get("checkedAt").and_then(|v| v.as_u64()).unwrap_or(0);
        json!({ "items": items, "failed": failed, "checkedAt": checked_at })
    }

    pub fn status(&self) -> Value {
        let enabled = self.store.get_bool("news.enabled", false);
        let checked_at = self
            .store
            .get("news.cache")
            .and_then(|c| c.get("checkedAt").and_then(|v| v.as_u64()))
            .unwrap_or(0);
        json!({ "enabled": enabled, "allowed": false, "checkedAt": checked_at })
    }

    pub fn set_enabled(&self, on: bool) {
        self.store.set("news.enabled", Value::Bool(on));
    }

    pub fn refresh(&self, force: bool) -> Result<Value, String> {
        let checked_at = self
            .store
            .get("news.cache")
            .and_then(|c| c.get("checkedAt").and_then(|v| v.as_u64()))
            .unwrap_or(0);
        if !force && checked_at > 0 && now_ms().saturating_sub(checked_at) < THROTTLE_MS {
            return Ok(self.cached());
        }
        let Ok(_guard) = self.in_flight.lock() else {
            return Err("Feeds unavailable".into());
        };
        self.load(checked_at)
    }

    fn load(&self, previous_checked_at: u64) -> Result<Value, String> {
        let mut items: Vec<Value> = Vec::new();
        let mut failed: Vec<Value> = Vec::new();
        for feed in FEEDS {
            match download(feed.url) {
                Ok(body) => {
                    let parsed = match feed.format {
                        Format::AniplexHtml => parse_aniplex(&body, feed),
                        _ => parse_feed(&body, feed),
                    };
                    match parsed {
                        Ok(mut list) => items.append(&mut list),
                        Err(_) => failed.push(json!(feed.label)),
                    }
                }
                Err(_) => failed.push(json!(feed.label)),
            }
        }
        if items.is_empty() {
            return Err("Feeds unavailable".into());
        }
        items.sort_by_key(|item| std::cmp::Reverse(item.get("published").and_then(|v| v.as_u64()).unwrap_or(0)));
        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut kept: Vec<Value> = Vec::new();
        for item in items {
            let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            if !seen.insert(id) {
                continue;
            }
            kept.push(item);
            if kept.len() >= MAX_CACHE {
                break;
            }
        }
        let checked_at = now_ms().max(previous_checked_at);
        let cache = json!({ "items": kept, "failed": failed, "checkedAt": checked_at });
        self.store.set("news.cache", cache.clone());
        Ok(cache)
    }
}

fn download(feed_url: &str) -> Result<String, String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(15)))
        .http_status_as_error(false)
        .user_agent(UA)
        .build()
        .into();
    let response = agent
        .get(feed_url)
        .header(
            "Accept",
            "application/rss+xml,application/atom+xml,application/xml,text/xml,text/html;q=0.8,*/*;q=0.2",
        )
        .call()
        .map_err(|e| format!("feed error: {e}"))?;
    if response.status().as_u16() != 200 {
        return Err(format!("feed HTTP {}", response.status().as_u16()));
    }
    let bytes = response
        .into_body()
        .into_with_config()
        .limit(MAX_FEED_BYTES as u64)
        .read_to_vec()
        .map_err(|_| "feed too large".to_string())?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}
