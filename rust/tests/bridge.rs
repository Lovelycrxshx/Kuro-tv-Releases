//! Parity tests for the Rust bridge: the same cases the Electron build asserted,
//! plus the ones that only exist now (in-window accounts, checkpoints, news).
//!
//! These run headless:
//!   cargo test --no-default-features

use serde_json::{json, Value};

use kuro_tv::bridge::{catalog, news, protocol, store::Store, Bridge};

fn temp_store() -> (Store, tempfile::TempDir) {
    let dir = tempfile::tempdir().expect("temp dir");
    let store = Store::open(dir.path().join("kuro.json"));
    (store, dir)
}

fn bridge() -> (Bridge, tempfile::TempDir) {
    let (store, dir) = temp_store();
    (Bridge::new(store), dir)
}

/* ------------------------------------------------------------- sync surface */

#[test]
fn app_version_is_the_desktop_release_and_names_the_bundle() {
    let (bridge, _dir) = bridge();
    // The desktop app has its own version line; the Android web bundle it
    // serves is still 1.5.8 and must be visible somewhere.
    assert_eq!(
        bridge.sync("appVersion", &[]).as_deref(),
        Some(env!("CARGO_PKG_VERSION"))
    );
    assert_eq!(env!("CARGO_PKG_VERSION"), "1.0.0");
    assert_eq!(kuro_tv::bridge::BUNDLE_VERSION, "1.5.8");
}

#[test]
fn site_view_defaults_to_desktop() {
    let (bridge, _dir) = bridge();
    assert_eq!(bridge.site_view(), "desktop");
    let boot: Value = serde_json::from_str(&bridge.initial_settings().to_string()).unwrap();
    assert_eq!(boot["siteView"], "desktop");
}

#[test]
fn settings_round_trip_through_the_page_contract() {
    let (bridge, _dir) = bridge();
    bridge.apply_settings(r#"{"siteView":"mobile","external":"blocked"}"#);
    assert_eq!(bridge.site_view(), "mobile");
    bridge.apply_settings("not json");
    assert_eq!(bridge.site_view(), "mobile");
    bridge.apply_settings(r#"{"siteView":"desktop"}"#);
    assert_eq!(bridge.site_view(), "desktop");
}

#[test]
fn theme_preferences_are_validated() {
    let (bridge, _dir) = bridge();
    assert_eq!(bridge.accent(), "violet");
    bridge.set_accent("teal");
    assert_eq!(bridge.accent(), "teal");
    bridge.set_accent("../../etc/passwd");
    assert_eq!(bridge.accent(), "teal");
    assert!(!bridge.amoled());
    bridge.set_amoled(true);
    assert!(bridge.amoled());
}

#[test]
fn unknown_methods_answer_null_instead_of_breaking_the_page() {
    let (bridge, _dir) = bridge();
    assert!(bridge.sync("nope", &[]).is_none());
    assert!(bridge.call("nope", &[]).is_err());
}

/* --------------------------------------------------------------- progress */

#[test]
fn progress_key_is_the_android_sha256_scheme() {
    let (bridge, _dir) = bridge();
    // Same inputs the Android build hashes: source, identity, episode.
    let key = bridge.progress_key("kitsune", "anikoto-1234", "3");
    assert_eq!(key.len(), 64);
    assert!(key.chars().all(|c| c.is_ascii_hexdigit()));
    // And it is stable across calls.
    assert_eq!(key, bridge.progress_key("kitsune", "anikoto-1234", "3"));
    // Invalid inputs produce an empty key, not a panic.
    assert!(bridge.progress_key("Kitsune", "x", "1").is_empty());
    assert!(bridge.progress_key("kitsune", "", "1").is_empty());
    assert!(bridge.progress_key("kitsune", "x", "1.2.3").is_empty());
    assert!(bridge.progress_key("kitsune", "x", "123456").is_empty());
}

#[test]
fn progress_ignores_short_or_absurd_positions() {
    let (bridge, _dir) = bridge();
    let key = bridge.progress_key("kitsune", "show", "1");
    bridge.save_progress(&key, 4_000.0, 1_400_000.0);
    assert_eq!(bridge.progress("kitsune", "show", "1"), 0.0);
    bridge.save_progress(&key, 90_000.0, 1_400_000.0);
    assert_eq!(bridge.progress("kitsune", "show", "1"), 90_000.0);
    // Beyond the duration is a stale write and is dropped.
    bridge.save_progress(&key, 9_000_000.0, 1_400_000.0);
    assert_eq!(bridge.progress("kitsune", "show", "1"), 90_000.0);
    // Below five seconds clears the checkpoint.
    bridge.save_progress(&key, 1_000.0, 1_400_000.0);
    assert_eq!(bridge.progress("kitsune", "show", "1"), 0.0);
}

#[test]
fn intro_markers_use_the_start_end_pref_keys() {
    let (bridge, _dir) = bridge();
    bridge.set_range("intro", "kitsune", "show", "2", 12.0, 102.0);
    let range = bridge.intro_range("kitsune", "show", "2").expect("range");
    assert_eq!(range["start"], 12.0);
    assert_eq!(range["end"], 102.0);
    // End before start clears it.
    bridge.set_range("intro", "kitsune", "show", "2", 100.0, 20.0);
    assert!(bridge.intro_range("kitsune", "show", "2").is_none());
}

#[test]
fn checkpoints_export_and_merge_are_lossless_and_non_destructive() {
    let (bridge, _dir) = bridge();
    let key = bridge.progress_key("kitsune", "show", "1");
    bridge.save_progress(&key, 120_000.0, 1_400_000.0);
    bridge.set_range("outro", "kitsune", "show", "1", 1_300.0, 1_380.0);

    let exported = bridge.checkpoints_export();
    let object = exported.as_object().expect("object");
    assert!(object.contains_key(&key));
    assert!(object.contains_key(&format!("outro-start:{key}")));

    // Switch to a fresh store and import: both survive.
    let (other, _dir2) = temp_store();
    let other = Bridge::new(other);
    let merged = other.checkpoints_merge(&exported.to_string()).unwrap();
    // One position plus the intro/outro pair's start and end.
    assert_eq!(merged, 3);
    assert_eq!(other.progress("kitsune", "show", "1"), 120_000.0);
    assert!(other.intro_range("kitsune", "show", "1").is_none());
    assert!(other
        .checkpoints_export()
        .as_object()
        .unwrap()
        .contains_key(&format!("outro-end:{key}")));

    // Re-importing never overwrites, and bad input is a no-op.
    assert_eq!(other.checkpoints_merge(&exported.to_string()).unwrap(), 0);
    assert_eq!(other.checkpoints_merge("[]").unwrap(), 0);
    assert_eq!(other.checkpoints_merge("{\"zzz\":1}").unwrap(), 0);
}

#[test]
fn checkpoints_skip_junk_keys_and_impossible_times() {
    let (bridge, _dir) = bridge();
    let merged = bridge
        .checkpoints_merge(r#"{"deadbeef":9000,"not-a-key":9000}"#)
        .unwrap();
    assert_eq!(merged, 0);
    assert!(bridge.checkpoints_export().as_object().unwrap().is_empty());
}

/* ---------------------------------------------------------------- display */

#[test]
fn display_save_clamps_and_reports_android_shaped_json() {
    let (bridge, _dir) = bridge();
    let info: Value = serde_json::from_str(
        &bridge
            .sync(
                "saveDisplay155",
                &[json!(0), json!(400), json!(60), json!(20), json!(false)],
            )
            .unwrap(),
    )
    .unwrap();
    assert_eq!(info["uiScale"], 135);
    assert_eq!(info["autoNextSec"], 20);
    assert_eq!(info["upNextScale"], 80);
    assert_eq!(info["dpiMode"], "system");
    assert!(info["autoNextEnabled"].as_bool().unwrap());
    assert_eq!(info["effectiveDpi"], 216);
}

#[test]
fn auto_next_is_a_separate_flag() {
    let (bridge, _dir) = bridge();
    bridge.set_auto_next(false);
    assert!(!bridge.auto_next());
    let resume = bridge.player_resume("kitsune", "show", "1");
    assert_eq!(resume["autoNext"], false);
    assert_eq!(resume["autoNextSec"], 8);
}

/* ------------------------------------------------------------------- perf */

#[test]
fn perf_mode_is_restricted_to_known_values() {
    let (bridge, _dir) = bridge();
    let value: Value = serde_json::from_str(&bridge.sync("perfSet154", &[json!(r#"{"dohMode":"always"}"#)]).unwrap()).unwrap();
    assert_eq!(value["dohMode"], "always");
    let value: Value = serde_json::from_str(&bridge.sync("perfSet154", &[json!(r#"{"dohMode":"tunnel"}"#)]).unwrap()).unwrap();
    assert_eq!(value["dohMode"], "always");
    assert!(value["ramMb"].as_f64().unwrap() >= 0.0);
}

#[test]
fn clearing_the_cache_zeroes_the_counter() {
    let (bridge, _dir) = bridge();
    bridge.store.set("cache.bytes", json!(5_242_880));
    let value: Value = serde_json::from_str(&bridge.sync("clearTempCache154", &[]).unwrap()).unwrap();
    assert_eq!(value["freedMb"], 5.0);
    assert_eq!(value["ok"], true);
    assert_eq!(bridge.store.get_number("cache.bytes", -1.0), 0.0);
}

/* ------------------------------------------------------------- diagnostics */

#[test]
fn diagnostics_names_the_native_shell() {
    let (bridge, _dir) = bridge();
    let text = bridge.sync("diagnostics560", &[]).unwrap();
    // The desktop app has its own version; the bundle it serves is named too.
    assert!(text.contains("Kuro Desktop 1.0.0"), "{text}");
    assert!(text.contains("bundle 1.5.8"), "{text}");
    assert!(!text.contains("Electron"));
}

/* ---------------------------------------------------------------- catalogue */

#[test]
fn catalogue_rejects_bad_input_before_the_network() {
    assert!(catalog::build_request("season", r#"{"year":1800,"season":"SPRING","page":1}"#).is_err());
    assert!(catalog::build_request("season", r#"{"year":2024,"season":"SPRING","page":1}"#).is_ok());
    // Nine days is past Android's eight-day window.
    assert!(catalog::build_request("calendar", r#"{"start":100,"end":700000,"page":1}"#).is_err());
    assert!(catalog::build_request("calendar", r#"{"start":100,"end":200000,"page":1}"#).is_ok());
    assert!(catalog::build_request("detail154", r#"{"id":0,"provider":"anilist"}"#).is_err());
    assert!(catalog::build_request("detail154", r#"{"search":"frieren"}"#).is_ok());
    assert!(catalog::build_request("metaBatch154", r#"{"ids":[]}"#).is_err());
    assert!(catalog::build_request("metaBatch154", r#"{"ids":[1,2,3]}"#).is_ok());
    assert!(catalog::build_request("watchFeed154", "{}").is_ok());
    assert!(catalog::build_request("nope", "{}").is_err());
    // Oversized payloads never reach AniList.
    let huge = "x".repeat(400);
    assert!(catalog::build_request("season", &format!(r#"{{"search":"{huge}"}}"#)).is_err());
}

#[test]
fn catalogue_respects_the_watch_feed_payload_allowance() {
    let names = r#"{"titles":["One Piece","Naruto","Bleach","Frieren","Berserk","Monster","Dorohedoro","Vinland Saga"]}"#;
    assert!(names.len() <= 2400);
    assert!(catalog::build_request("metaBatch154", names).is_ok());
    // A ninth title is refused, exactly like Android's cap.
    let nine = names.replace("Vinland Saga\"]", "Vinland Saga\",\"Pluto\"]");
    assert!(catalog::build_request("metaBatch154", &nine).is_err() || nine.len() > 2400);
}

/* ------------------------------------------------------------------- news */

#[test]
fn news_rejects_foreign_links_and_images() {
    assert!(news::safe_link("https://animecorner.me/2024/01/x/").starts_with("https://"));
    assert_eq!(news::safe_link("https://evil.example/x"), "");
    assert_eq!(news::safe_link("http://animecorner.me/x"), "");
    assert_eq!(news::safe_link("https://animecorner.me:8443/x"), "");
    assert_eq!(news::safe_link("https://user:pass@animecorner.me/x"), "");
    assert!(news::safe_image("https://cdn.myanimelist.net/images/a.jpg").starts_with("https://"));
    assert_eq!(news::safe_image("https://i0.wp.com/evil.example/x.jpg"), "");
    assert!(!news::safe_image("https://i0.wp.com/anitrendz.net/news/wp-content/uploads/x.jpg").is_empty());
}

#[test]
fn news_plain_text_strips_markup_and_entities() {
    let text = news::plain("<p>Hello <b>world</b> &amp; friends &mdash; ok</p>", 200);
    assert_eq!(text, "Hello world & friends — ok");
    let long = news::plain(&"word ".repeat(200), 40);
    assert!(long.ends_with('…'));
    assert!(long.chars().count() <= 41);
    let scripted = news::plain("<script>alert(1)</script>safe", 100);
    assert_eq!(scripted, "safe");
}

#[test]
fn news_keeps_items_after_a_malformed_block() {
    // A publisher once shipped an unclosed <item>; the parser used to stop at it
    // and report only what came before.
    let rss = r#"<?xml version="1.0"?><rss><channel>
      <item><title>First</title><link>https://animecorner.me/first/</link>
        <description>one</description><pubDate>Wed, 02 Oct 2024 13:00:00 +0000</pubDate></item>
      <item><title>Broken</title><link>https://animecorner.me/broken/</description>
      <item><title>Third</title><link>https://animecorner.me/third/</link>
        <description>three</description><pubDate>Thu, 03 Oct 2024 13:00:00 +0000</pubDate></item>
    </channel></rss>"#;
    let items = news::parse_feed(rss, &news::FEEDS[1]).expect("items");
    assert!(items.len() >= 2, "kept {} items", items.len());
    assert_eq!(items[0]["title"], "First");
}

#[test]
fn news_uses_content_encoded_and_body_images() {
    let rss = r#"<rss><channel><item>
      <title>WordPress style</title>
      <link>https://animecorner.me/wp/</link>
      <content:encoded><![CDATA[<p>Body text</p><img src="https://cdn.myanimelist.net/a.jpg">]]></content:encoded>
      <pubDate>Wed, 02 Oct 2024 13:00:00 +0000</pubDate>
    </item></channel></rss>"#;
    let items = news::parse_feed(rss, &news::FEEDS[1]).expect("items");
    assert_eq!(items[0]["summary"], "Body text");
    assert_eq!(items[0]["image"], "https://cdn.myanimelist.net/a.jpg");
}

#[test]
fn adult_metadata_is_a_real_query_not_an_error() {
    // The page hides anything it cannot classify, so an error here left the show
    // screen spinning forever. It must build a valid AniList query instead.
    let body = catalog::adult_query(r#"{"anilist":[1,2],"mal":[21]}"#).expect("query");
    let query = body["query"].as_str().expect("query text");
    assert!(query.contains("id_in:$a"), "{query}");
    assert!(query.contains("idMal_in:$m"), "{query}");
    assert!(query.contains("isAdult"), "{query}");
    assert_eq!(body["variables"]["a"], json!([1, 2]));
    assert_eq!(body["variables"]["m"], json!([21]));
    // Refused shapes stay refused.
    assert!(catalog::adult_query(r#"{"anilist":[0]}"#).is_err());
    assert!(catalog::adult_query(r#"{"anilist":[],"mal":[]}"#).is_err());
    assert!(catalog::adult_query(r#"{"anilist":["x"]}"#).is_err());
    let many = serde_json::json!({ "anilist": (1..=51).collect::<Vec<i32>>() }).to_string();
    assert!(catalog::adult_query(&many).is_err());
}

#[test]
fn discord_begin_uses_the_registered_redirect_by_default() {
    let (bridge, _dir) = bridge();
    // With nothing saved, the flow must use Discord's own registered redirect
    // rather than Kuro's scheme, which Discord answers "Invalid OAuth2
    // redirect_uri" for.
    let value = bridge
        .accounts
        .handle("begin", &serde_json::json!({ "provider": "discord" }))
        .expect("url");
    let url = value["url"].as_str().unwrap().to_string();
    assert!(
        url.contains("redirect_uri=discord-1569077670074122250"),
        "{url}"
    );

    // A saved https redirect wins instead.
    bridge
        .accounts
        .handle(
            "configure",
            &serde_json::json!({ "discordRedirect": "https://kuro.example/callback" }),
        )
        .expect("saved");
    let value = bridge
        .accounts
        .handle("begin", &serde_json::json!({ "provider": "discord" }))
        .expect("url");
    assert!(value["url"]
        .as_str()
        .unwrap()
        .contains("redirect_uri=https%3A%2F%2Fkuro.example%2Fcallback"));
}

#[test]
fn news_parses_rss_and_atom_and_rejects_junk() {
    let rss = r#"<?xml version="1.0"?><rss version="2.0" xmlns:media="m">
      <channel><item>
        <title>New season announced</title>
        <link>https://animecorner.me/new-season/</link>
        <description><![CDATA[<p>A &amp; B</p>]]></description>
        <pubDate>Wed, 02 Oct 2024 13:00:00 +0000</pubDate>
        <guid>abc</guid>
        <media:thumbnail url="https://cdn.myanimelist.net/x.jpg"/>
      </item></channel></rss>"#;
    let feed = &news::FEEDS[1];
    let items = news::parse_feed(rss, feed).expect("rss items");
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["title"], "New season announced");
    assert_eq!(items[0]["summary"], "A & B");
    assert_eq!(items[0]["image"], "https://cdn.myanimelist.net/x.jpg");
    assert!(items[0]["published"].as_u64().unwrap() > 1_700_000_000_000);

    let atom = r#"<feed xmlns="http://www.w3.org/2005/Atom"><entry>
        <title>Store news</title>
        <link rel="alternate" href="https://tohoanimationstore.us/blogs/news/x"/>
        <summary>Something</summary>
        <published>2024-10-02T13:00:00Z</published>
        <id>tag:x</id>
      </entry></feed>"#;
    let items = news::parse_feed(atom, &news::FEEDS[4]).expect("atom items");
    assert_eq!(items[0]["url"], "https://tohoanimationstore.us/blogs/news/x");
    assert!(items[0]["published"].as_u64().unwrap() > 1_700_000_000_000);

    assert!(news::parse_feed("<html><body>nope</body></html>", feed).is_err());
    assert!(news::parse_feed("", feed).is_err());
}

#[test]
fn news_kadokawa_feed_only_keeps_anime_items() {
    let rdf = r#"<rdf:RDF><item>
        <title>アニメ新作の発表</title>
        <link>https://prtimes.jp/main/html/rd/p/0001.html</link>
        <description>本文</description>
        <dc:date>2024-10-02T13:00:00+09:00</dc:date>
      </item><item>
        <title>Novel award</title>
        <link>https://prtimes.jp/main/html/rd/p/0002.html</link>
        <description>Books</description>
      </item></rdf:RDF>"#;
    let items = news::parse_feed(rdf, &news::FEEDS[6]).expect("rdf items");
    assert_eq!(items.len(), 1);
    assert!(items[0]["title"].as_str().unwrap().contains("アニメ"));
}

#[test]
fn news_cache_round_trips_through_the_store() {
    let (store, _dir) = temp_store();
    let news = news::News::new(store);
    assert_eq!(news.cached()["items"].as_array().unwrap().len(), 0);
    assert_eq!(news.status()["enabled"], false);
    news.set_enabled(true);
    assert_eq!(news.status()["enabled"], true);
    assert_eq!(news.status()["allowed"], false);
}

/* ------------------------------------------------------------------ router */

#[test]
fn router_serves_the_bundle_and_refuses_traversal() {
    let dir = tempfile::tempdir().unwrap();
    let assets = dir.path().join("assets");
    std::fs::create_dir_all(assets.join("sub")).unwrap();
    std::fs::write(assets.join("index.html"), "<html>hi</html>").unwrap();
    std::fs::write(assets.join("app.js"), "console.log(1)").unwrap();
    std::fs::write(assets.join("sub/thing.css"), "body{}").unwrap();
    let player = dir.path().join("player");
    std::fs::create_dir_all(&player).unwrap();
    std::fs::write(player.join("player.html"), "<html>player</html>").unwrap();
    std::fs::write(dir.path().join("secret.txt"), "no").unwrap();

    let (store, _state) = temp_store();
    let bridge = Bridge::new(store);
    let queue = protocol::SyncQueue::default();
    let boot = std::sync::Mutex::new(protocol::BootState::default());
    let router = protocol::Router {
        bridge: &bridge,
        assets: assets.clone(),
        player: player.clone(),
        sync_queue: &queue,
        boot: &boot,
    };

    assert_eq!(router.handle("/", "").status, 200);
    assert_eq!(router.handle("/index.html", "").body, b"<html>hi</html>");
    assert_eq!(router.handle("/app.js", "").content_type, "application/javascript; charset=utf-8");
    assert_eq!(router.handle("/sub/thing.css", "").content_type, "text/css; charset=utf-8");
    assert_eq!(router.handle("/__player/player.html", "").status, 200);
    assert_eq!(router.handle("/__player/", "").body, b"<html>player</html>");
    assert_eq!(router.handle("/../secret.txt", "").status, 404);
    assert_eq!(router.handle("/sub/../../secret.txt", "").status, 404);
    assert_eq!(router.handle("/%2e%2e/secret.txt", "").status, 404);
    assert_eq!(router.handle("/missing.js", "").status, 404);
}

#[test]
fn router_answers_buffered_results_once() {
    let dir = tempfile::tempdir().unwrap();
    let (store, _state) = temp_store();
    let bridge = Bridge::new(store);
    let queue = protocol::SyncQueue::default();
    let boot = std::sync::Mutex::new(protocol::BootState::default());
    let router = protocol::Router {
        bridge: &bridge,
        assets: dir.path().to_path_buf(),
        player: dir.path().to_path_buf(),
        sync_queue: &queue,
        boot: &boot,
    };

    bridge.remember("abc", "{\"ok\":true}".into());
    assert_eq!(router.handle("/result/abc", "").status, 200);
    assert_eq!(router.handle("/result/abc", "").status, 404);

    queue.put("s1", "42");
    let response = router.handle("/__sync/s1", "");
    assert_eq!(response.body, b"{\"value\":42}");
    assert_eq!(router.handle("/__sync/s1", "").status, 404);

    assert_eq!(router.handle("/__boot", "").body, b"{}");
    boot.lock().unwrap().payload = Some(json!({"payload":{"title":"x"}}));
    assert!(String::from_utf8_lossy(&router.handle("/__boot", "").body).contains("\"title\":\"x\""));
}

#[test]
fn html_injection_marks_only_the_player_document() {
    let html = b"<html><head><title>x</title></head><body></body></html>".to_vec();
    let library = protocol::inject_select_view(html.clone(), protocol::Page::Library);
    assert_eq!(library, html);
    let player = protocol::inject_select_view(html, protocol::Page::Player);
    let text = String::from_utf8_lossy(&player);
    assert!(text.contains(protocol::SELECT_VIEW_JS));
    assert!(text.find(protocol::SELECT_VIEW_JS).unwrap() < text.find("</head>").unwrap());
}

#[test]
fn query_parameters_are_decoded_like_the_page_expects() {
    assert_eq!(
        protocol::query_param("url=https%3A%2F%2Fx.test%2Fa%3Fb%3D1&x=2", "url").as_deref(),
        Some("https://x.test/a?b=1")
    );
    assert_eq!(protocol::query_param("q=hello+world", "q").as_deref(), Some("hello world"));
    assert_eq!(protocol::query_param("", "url"), None);
}

/* ---------------------------------------------------------------- accounts */

#[test]
fn account_status_has_every_provider_slot() {
    let (bridge, _dir) = bridge();
    let status: Value = serde_json::from_str(&bridge.call("account", &[json!("id1"), json!("status"), json!("{}")]).unwrap()).unwrap();
    for key in ["mal", "discord", "anilist"] {
        assert!(status["config"].get(key).is_some(), "config.{key}");
        assert!(status["connections"].get(key).is_some(), "connections.{key}");
    }
    assert!(status["connections"].get("local").is_some());
    assert!(status["redirectMal"].as_str().unwrap().starts_with("app.lovelycrxshx.kuro://"));
    // Discord rejects Kuro's own scheme, so the reported redirect is the one the
    // application actually registers.
    assert!(status["redirectDiscord"]
        .as_str()
        .unwrap()
        .starts_with("discord-"));
    assert!(status["connections"]["discord"].get("connected").is_some());
}

#[test]
fn account_configure_validates_public_client_ids() {
    let (bridge, _dir) = bridge();
    let bad = bridge.call(
        "account",
        &[json!("id2"), json!("configure"), json!(r#"{"discord":"abc"}"#)],
    );
    assert!(bad.is_err(), "a non-numeric Discord id must be refused");
    let good = bridge.call(
        "account",
        &[json!("id3"), json!("configure"), json!(r#"{"anilist":"56440"}"#)],
    );
    assert!(good.is_ok(), "{good:?}");
}

#[test]
fn account_begin_for_each_provider_returns_a_page_to_open_in_window() {
    let (bridge, _dir) = bridge();
    // Discord only works with a redirect the user registered on their app.
    bridge
        .accounts
        .handle(
            "configure",
            &serde_json::json!({ "discordRedirect": "https://kuro.example/callback" }),
        )
        .expect("discord redirect");
    for provider in ["mal", "discord", "anilist"] {
        let value = bridge
            .accounts
            .begin(provider)
            .unwrap_or_else(|error| panic!("{provider}: {error}"));
        let url = value["url"].as_str().expect("url");
        assert!(url.starts_with("https://"), "{provider}: {url}");
        assert!(!value["message"].as_str().unwrap().is_empty());
    }
    assert!(bridge.accounts.begin("myspace").is_err());
}

#[test]
fn account_callback_rejects_foreign_and_mismatched_states() {
    let (bridge, _dir) = bridge();
    assert!(bridge
        .accounts
        .oauth_callback("https://evil.example/oauth/mal?code=x&state=y")
        .is_err());
    // A callback with no pending request is refused, not silently accepted.
    assert!(bridge
        .accounts
        .oauth_callback("app.lovelycrxshx.kuro://oauth/mal?code=x&state=y")
        .is_err());
}

#[test]
fn email_login_enforces_length_and_stores_a_salted_record() {
    let (bridge, _dir) = bridge();
    assert!(bridge.accounts.email_login("a@b.test", "short", true).is_err());
    let created = bridge.accounts.email_login("a@b.test", "correct horse", true).unwrap();
    assert!(created["message"].as_str().is_some());
    // Plaintext never lands in the store.
    let record = bridge.store.get("local.email.record.v1").expect("record");
    let text = record.to_string();
    assert!(!text.contains("correct horse"));
    assert!(text.contains("iterations"));
    // Wrong password is refused; the right one signs in.
    assert!(bridge.accounts.email_login("a@b.test", "wrong horse", false).is_err());
    assert!(bridge.accounts.email_login("a@b.test", "correct horse", false).is_ok());
}

#[test]
fn tracker_and_import_need_a_connected_account() {
    let (bridge, _dir) = bridge();
    // No session: every network-bound action refuses before it touches the net.
    assert!(bridge.accounts.import_list("mal").is_err());
    assert!(bridge.accounts.import_list("anilist").is_err());
    assert!(bridge.accounts.import_list("discord").is_err());
    assert!(bridge.accounts.import_details("mal", "1").is_err());
    // Disconnecting without a session is a no-op, not an error.
    let disconnected = bridge.accounts.disconnect("mal").unwrap();
    assert!(!disconnected["message"].as_str().unwrap().is_empty());
}

#[test]
fn account_dispatch_rejects_unknown_actions() {
    let (bridge, _dir) = bridge();
    assert!(bridge.accounts.handle("drop database", &json!({})).is_err());
    assert!(bridge.accounts.handle("", &json!({})).is_err());
}

#[test]
fn failures_are_named_and_cleared() {
    let (bridge, _dir) = bridge();
    bridge.note_failure("get", "Source not allowed");
    bridge.note_failure("adultMetadata", "Classification temporarily unavailable");
    let lines = bridge.failures();
    assert_eq!(lines.len(), 2);
    // The panel must say which call failed; "something went wrong" is useless.
    assert_eq!(lines[0], "Loading from the source: Source not allowed");
    assert_eq!(lines[1], "Title check: Classification temporarily unavailable");
    bridge.clear_failures();
    assert!(bridge.failures().is_empty());
}
