//! Public AniList catalogue queries — port of `KuroCatalog573` and
//! `desktop/src/bridge/catalog.js`: fixed endpoint, fixed queries, no account
//! tokens, the same input limits and the same error text.

use serde_json::{json, Map, Value};

use super::http::APP_UA;

pub const ANILIST_ENDPOINT: &str = "https://graphql.anilist.co";
pub const MAX_RESULT_BYTES: u64 = 700_000;

const DETAIL_FIELDS: &str =
    "{id idMal isAdult title{romaji english} bannerImage coverImage{extraLarge large} averageScore duration \
episodes status format season seasonYear genres studios(isMain:true){nodes{name}} \
nextAiringEpisode{airingAt episode} streamingEpisodes{title thumbnail} \
relations{edges{relationType node{id idMal type isAdult title{romaji english} format status episodes startDate{year month day}}}}}";

const REC_FIELDS: &str =
    "{id idMal isAdult title{romaji english} bannerImage coverImage{extraLarge large} averageScore episodes \
format seasonYear genres studios(isMain:true){nodes{name}}}";

const META_FIELDS: &str =
    "id idMal isAdult title{romaji english} averageScore format status episodes season seasonYear genres";

pub struct CatalogRequest {
    pub query: String,
    pub variables: Value,
}

fn invalid(message: &str) -> String {
    message.to_string()
}

fn as_int(value: Option<&Value>) -> Option<i64> {
    match value {
        Some(Value::Number(number)) => number.as_i64(),
        Some(Value::String(text)) => text.parse().ok(),
        _ => None,
    }
}

fn id_list(values: Option<&Value>) -> Vec<i64> {
    let mut out = Vec::new();
    if let Some(Value::Array(items)) = values {
        for item in items {
            if out.len() >= 36 {
                break;
            }
            if let Some(id) = as_int(Some(item)) {
                if (1..=999_999_999).contains(&id) {
                    out.push(id);
                }
            }
        }
    }
    out
}

/// Builds `{ query, variables }` from a bridge action, mirroring the native contract.
pub fn build_request(action: &str, payload: &str) -> Result<CatalogRequest, String> {
    let limit = if action == "metaBatch154" || action == "watchFeed154" {
        2400
    } else {
        300
    };
    if payload.len() > limit {
        return Err(invalid("Invalid request"));
    }
    let body: Value = serde_json::from_str(if payload.is_empty() { "{}" } else { payload })
        .map_err(|_| invalid("Invalid request"))?;
    if !body.is_object() {
        return Err(invalid("Invalid request"));
    }
    let mut variables = Map::new();

    let provider_id = |variables: &mut Map<String, Value>| -> Result<&'static str, String> {
        let id = as_int(body.get("id")).ok_or_else(|| invalid("Invalid catalogue ID"))?;
        if !(1..=999_999_999).contains(&id) {
            return Err(invalid("Invalid catalogue ID"));
        }
        let provider = body.get("provider").and_then(|v| v.as_str()).unwrap_or("");
        if provider != "anilist" && provider != "mal" {
            return Err(invalid("Invalid catalogue ID"));
        }
        variables.insert("id".into(), json!(id));
        Ok(if provider == "mal" { "idMal" } else { "id" })
    };

    match action {
        "season" => {
            let year = as_int(body.get("year")).unwrap_or(0);
            let page = as_int(body.get("page")).unwrap_or(0);
            let season = body.get("season").and_then(|v| v.as_str()).unwrap_or("");
            if !(1940..=2100).contains(&year) {
                return Err(invalid("Invalid season"));
            }
            if !(1..=50).contains(&page) {
                return Err(invalid("Invalid season"));
            }
            if !["WINTER", "SPRING", "SUMMER", "FALL"].contains(&season) {
                return Err(invalid("Invalid season"));
            }
            variables.insert("year".into(), json!(year));
            variables.insert("season".into(), json!(season));
            variables.insert("page".into(), json!(page));
            Ok(CatalogRequest {
                variables: Value::Object(variables),
                query: "query($year:Int,$season:MediaSeason,$page:Int){Page(page:$page,perPage:20){pageInfo{hasNextPage} \
media(type:ANIME,seasonYear:$year,season:$season,isAdult:false,sort:POPULARITY_DESC){id isAdult \
title{romaji english} format status episodes startDate{year month day} nextAiringEpisode{airingAt episode}}}}"
                    .into(),
            })
        }
        "calendar" => {
            let start = as_int(body.get("start")).unwrap_or(0);
            let end = as_int(body.get("end")).unwrap_or(0);
            let page = as_int(body.get("page")).unwrap_or(0);
            if start < 1 {
                return Err(invalid("Invalid calendar range"));
            }
            // A calendar window is at most eight days (Android's own cap).
            if end <= start || end - start > 8 * 86_400 || end > 2_147_483_647 {
                return Err(invalid("Invalid calendar range"));
            }
            if !(1..=50).contains(&page) {
                return Err(invalid("Invalid calendar range"));
            }
            variables.insert("start".into(), json!(start));
            variables.insert("end".into(), json!(end));
            variables.insert("page".into(), json!(page));
            Ok(CatalogRequest {
                variables: Value::Object(variables),
                query: "query($start:Int,$end:Int,$page:Int){Page(page:$page,perPage:50){pageInfo{hasNextPage} \
airingSchedules(airingAt_greater:$start,airingAt_lesser:$end,sort:TIME){airingAt episode \
media{id type isAdult title{romaji english}}}}}"
                    .into(),
            })
        }
        "recommend" => {
            let field = provider_id(&mut variables)?;
            Ok(CatalogRequest {
                variables: Value::Object(variables),
                query: format!(
                    "query($id:Int){{Media(${field}:$id,type:ANIME){{id isAdult recommendations(page:1,perPage:20,sort:RATING_DESC)\
{{nodes{{rating mediaRecommendation{{id type isAdult title{{romaji english}} format}}}}}}}}"
                ),
            })
        }
        "related" => {
            let field = provider_id(&mut variables)?;
            Ok(CatalogRequest {
                variables: Value::Object(variables),
                query: format!(
                    "query($id:Int){{Media(${field}:$id,type:ANIME){{id isAdult title{{romaji english}} \
relations{{edges{{relationType node{{id type isAdult title{{romaji english}} format startDate{{year month day}}}}}}}}}}"
                ),
            })
        }
        "detail154" => {
            let id = as_int(body.get("id")).unwrap_or(0);
            let provider = body.get("provider").and_then(|v| v.as_str()).unwrap_or("");
            let search = body.get("search").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
            if (1..=999_999_999).contains(&id) && (provider == "anilist" || provider == "mal") {
                variables.insert("id".into(), json!(id));
                let field = if provider == "mal" { "idMal" } else { "id" };
                return Ok(CatalogRequest {
                    variables: Value::Object(variables),
                    query: format!("query($id:Int){{Media(${field}:$id,type:ANIME,isAdult:false){DETAIL_FIELDS}}}"),
                });
            }
            if !search.is_empty() && search.chars().count() <= 140 {
                variables.insert("search".into(), json!(search));
                return Ok(CatalogRequest {
                    variables: Value::Object(variables),
                    query: format!(
                        "query($search:String){{Media(search:$search,type:ANIME,isAdult:false,sort:SEARCH_MATCH){DETAIL_FIELDS}}}"
                    ),
                });
            }
            Err(invalid("Invalid detail lookup"))
        }
        "metaBatch154" => {
            if body.get("random") == Some(&Value::Bool(true)) {
                let page = as_int(body.get("page")).unwrap_or(1).clamp(1, 12);
                variables.insert("page".into(), json!(page));
                return Ok(CatalogRequest {
                    variables: Value::Object(variables),
                    query: format!(
                        "query($page:Int){{Page(page:$page,perPage:24){{media(type:ANIME,isAdult:false,sort:POPULARITY_DESC,\
averageScore_greater:74){{{META_FIELDS}}}}}}}"
                    ),
                });
            }
            if body.get("ids").map(|v| v.is_array()).unwrap_or(false) {
                let ids = id_list(body.get("ids"));
                if ids.is_empty() {
                    return Err(invalid("Empty IDs"));
                }
                variables.insert("ids".into(), json!(ids));
                return Ok(CatalogRequest {
                    variables: Value::Object(variables),
                    query: format!(
                        "query($ids:[Int]){{Page(page:1,perPage:36){{media(id_in:$ids,type:ANIME,isAdult:false){{{META_FIELDS}}}}}}}"
                    ),
                });
            }
            if let Some(Value::Array(names)) = body.get("titles") {
                if names.is_empty() || names.len() > 8 {
                    return Err(invalid("Invalid title batch"));
                }
                let mut params = Vec::new();
                let mut selections = Vec::new();
                let mut count = 0;
                for raw in names {
                    let name = raw.as_str().unwrap_or("").trim();
                    let length = name.chars().count();
                    if length < 2 || length > 140 {
                        continue;
                    }
                    params.push(format!("$q{count}:String"));
                    selections.push(format!(
                        "m{count}:Media(search:$q{count},type:ANIME,isAdult:false,sort:SEARCH_MATCH){{{META_FIELDS}}}"
                    ));
                    variables.insert(format!("q{count}"), json!(name));
                    count += 1;
                }
                if count == 0 {
                    return Err(invalid("Empty title batch"));
                }
                return Ok(CatalogRequest {
                    variables: Value::Object(variables),
                    query: format!("query({}){{{}}}", params.join(","), selections.join(" ")),
                });
            }
            Err(invalid("Invalid batch lookup"))
        }
        "watchFeed154" => {
            let id = as_int(body.get("id")).unwrap_or(0);
            let search = body.get("search").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
            let media_fields = format!(
                "{{id bannerImage coverImage{{extraLarge large}} averageScore duration seasonYear genres \
streamingEpisodes{{title thumbnail}} recommendations(page:1,perPage:14,sort:RATING_DESC){{nodes{{mediaRecommendation{REC_FIELDS}}}}}}}"
            );
            let fallback = format!(
                "fallback:Page(page:1,perPage:16){{media(type:ANIME,isAdult:false,sort:POPULARITY_DESC){REC_FIELDS}}}"
            );
            if (1..=999_999_999).contains(&id) {
                variables.insert("id".into(), json!(id));
                return Ok(CatalogRequest {
                    variables: Value::Object(variables),
                    query: format!("query($id:Int){{Media(id:$id,type:ANIME,isAdult:false){media_fields} {fallback}}}"),
                });
            }
            if !search.is_empty() && search.chars().count() <= 140 {
                variables.insert("search".into(), json!(search));
                return Ok(CatalogRequest {
                    variables: Value::Object(variables),
                    query: format!(
                        "query($search:String){{Media(search:$search,type:ANIME,isAdult:false,sort:SEARCH_MATCH){media_fields} {fallback}}}"
                    ),
                });
            }
            Ok(CatalogRequest {
                variables: Value::Object(variables),
                query: format!("query{{{fallback}}}"),
            })
        }
        _ => Err(invalid("Invalid action")),
    }
}

/// Runs a catalogue lookup and returns the AniList JSON body as text.
pub fn lookup(action: &str, payload: &str) -> Result<String, String> {
    let request = build_request(action, payload)?;
    let body = json!({ "query": request.query, "variables": request.variables });
    let response = super::http::agent()
        .post(ANILIST_ENDPOINT)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("User-Agent", APP_UA)
        .send_json(&body)
        .map_err(|error| format!("Catalogue unavailable ({error})"))?;
    let status = response.status().as_u16();
    if status >= 400 {
        return Err(format!("Catalogue HTTP {status}"));
    }
    let bytes = response
        .into_body()
        .into_with_config()
        .limit(MAX_RESULT_BYTES)
        .read_to_vec()
        .map_err(|_| "Catalogue response too large".to_string())?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

const NEWS_FIELDS: &str =
    "{media(search:$q%d,type:ANIME,sort:SEARCH_MATCH){id title{romaji english native} synonyms \
description(asHtml:false) genres studios(isMain:true){nodes{name isAnimationStudio}} coverImage{large} siteUrl}}";

/// Optional exact-title metadata for news cards (8 candidates max, like Android).
pub fn lookup_news(input: &str) -> Result<String, String> {
    const APP: &str = "Kuro.tv/5.36 (anime metadata)";
    const LIMIT: u64 = 1_500_000;
    if input.len() > 1800 {
        return Err("Invalid lookup".into());
    }
    let names: Vec<Value> = serde_json::from_str(input).map_err(|_| "Invalid lookup".to_string())?;
    if names.is_empty() || names.len() > 8 {
        return Err("Invalid lookup".into());
    }
    let mut params = Vec::new();
    let mut body = Vec::new();
    let mut variables = Map::new();
    for (index, raw) in names.iter().enumerate() {
        let name = raw.as_str().unwrap_or("").trim();
        let length = name.chars().count();
        if length < 2 || length > 140 {
            return Err("Invalid title".into());
        }
        params.push(format!("$q{index}:String"));
        body.push(format!(
            "m{index}:Page(page:1,perPage:8){}",
            NEWS_FIELDS.replace("%d", &index.to_string())
        ));
        variables.insert(format!("q{index}"), json!(name));
    }
    let query = format!("query({}){{{}}}", params.join(","), body.join(""));
    let response = super::http::agent()
        .post(ANILIST_ENDPOINT)
        .header("Content-Type", "application/json; charset=utf-8")
        .header("Accept", "application/json")
        .header("User-Agent", APP)
        .send_json(&json!({ "query": query, "variables": variables }))
        .map_err(|_| "Metadata unavailable".to_string())?;
    if response.status().as_u16() != 200 {
        return Err("Metadata unavailable".into());
    }
    let bytes = response
        .into_body()
        .into_with_config()
        .limit(LIMIT)
        .read_to_vec()
        .map_err(|_| "Metadata unavailable".to_string())?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}


/// `AdultMetadata.lookup()` — the fail-closed 18+ classifier.
///
/// The page keeps unknown titles *hidden*, so this must answer every request it
/// can: returning an error makes `classifyAdded()` reject and the show screen
/// never finishes loading. The query and its `a`/`m` aliases are identical to the
/// Android class so the response shape matches what the page parses.
pub fn lookup_adult(input: &str) -> Result<String, String> {
    let body = adult_query(input)?;
    let response = super::http::agent()
        .post(ANILIST_ENDPOINT)
        .header("Content-Type", "application/json; charset=utf-8")
        .header("Accept", "application/json")
        .header("User-Agent", "Kuro.tv/5.36 (content classification)")
        .send_json(&body)
        .map_err(|_| "Classification temporarily unavailable".to_string())?;
    let status = response.status().as_u16();
    if status != 200 {
        return Err("Classification temporarily unavailable".into());
    }
    let bytes = response
        .into_body()
        .into_with_config()
        .limit(700_000)
        .read_to_vec()
        .map_err(|_| "Classification response too large".to_string())?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// The classification request the page needs, split out so it can be tested
/// without a network round trip.
pub fn adult_query(input: &str) -> Result<Value, String> {
    if input.len() > 4000 {
        return Err("Invalid classification request".into());
    }
    let request: Value = serde_json::from_str(input).map_err(|_| "Invalid classification request".to_string())?;
    let anilist = valid_id_list(request.get("anilist"))?;
    let mal = valid_id_list(request.get("mal"))?;
    if anilist.is_empty() && mal.is_empty() || anilist.len() + mal.len() > 50 {
        return Err("Invalid classification request".into());
    }

    let fields = "{media(%s,type:ANIME){id idMal isAdult startDate{year} title{romaji english native} synonyms}}";
    let mut params: Vec<String> = Vec::new();
    let mut aliases: Vec<String> = Vec::new();
    let mut variables = Map::new();
    if !anilist.is_empty() {
        params.push("$a:[Int]".into());
        aliases.push(format!("a:Page(page:1,perPage:50){}", fields.replacen("%s", "id_in:$a", 1)));
        variables.insert("a".into(), serde_json::json!(anilist));
    }
    if !mal.is_empty() {
        params.push("$m:[Int]".into());
        aliases.push(format!("m:Page(page:1,perPage:50){}", fields.replacen("%s", "idMal_in:$m", 1)));
        variables.insert("m".into(), serde_json::json!(mal));
    }
    let query = format!("query({}){{{}}}", params.join(","), aliases.join(" "));
    Ok(json!({ "query": query, "variables": Value::Object(variables) }))
}

/// Up to 50 unique positive ids; anything else is a refused request.
fn valid_id_list(value: Option<&Value>) -> Result<Vec<i64>, String> {
    let Some(Value::Array(items)) = value else {
        return Ok(Vec::new());
    };
    if items.len() > 50 {
        return Err("Too many IDs".into());
    }
    let mut out = Vec::new();
    for item in items {
        let number = item
            .as_i64()
            .ok_or_else(|| "Invalid ID".to_string())?;
        if !(1..=999_999_999).contains(&number) {
            return Err("Invalid ID".into());
        }
        if !out.contains(&number) {
            out.push(number);
        }
    }
    Ok(out)
}
