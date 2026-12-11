'use strict';

/**
 * Public AniList catalogue queries — a direct port of the Android app's
 * KuroCatalog573: fixed endpoint, fixed queries, no account tokens, and the same
 * input limits. The page parses the JSON exactly as it does on Android.
 */

const ANILIST_ENDPOINT = 'https://graphql.anilist.co';
const MAX_RESULT_BYTES = 700_000;

function invalid(message) {
  return new Error(message);
}

function cleanIdList(values) {
  const out = [];
  if (!Array.isArray(values)) return out;
  for (const value of values) {
    if (out.length >= 36) break;
    const id = Number(value);
    if (Number.isInteger(id) && id >= 1 && id <= 999_999_999) out.push(id);
  }
  return out;
}

const DETAIL_FIELDS =
  '{id idMal isAdult title{romaji english} bannerImage coverImage{extraLarge large} averageScore duration ' +
  'episodes status format season seasonYear genres studios(isMain:true){nodes{name}} ' +
  'nextAiringEpisode{airingAt episode} streamingEpisodes{title thumbnail} ' +
  'relations{edges{relationType node{id idMal type isAdult title{romaji english} format status episodes startDate{year month day}}}}}';

const REC_FIELDS =
  '{id idMal isAdult title{romaji english} bannerImage coverImage{extraLarge large} averageScore episodes ' +
  'format seasonYear genres studios(isMain:true){nodes{name}}}';

const META_FIELDS =
  'id idMal isAdult title{romaji english} averageScore format status episodes season seasonYear genres';

/** Builds { query, variables } from the bridge action, mirroring the native contract. */
function buildRequest(action, payloadString) {
  const limit = action === 'metaBatch154' || action === 'watchFeed154' ? 2400 : 300;
  if (typeof payloadString !== 'string' || payloadString.length > limit) throw invalid('Invalid request');
  let payload;
  try {
    payload = JSON.parse(payloadString || '{}');
  } catch (_) {
    throw invalid('Invalid request');
  }
  if (!payload || typeof payload !== 'object') throw invalid('Invalid request');
  const variables = {};

  const providerId = (provider) => {
    const id = Number(payload.id);
    const name = String(payload.provider || '');
    if (!Number.isInteger(id) || id < 1 || id > 999_999_999) throw invalid('Invalid catalogue ID');
    if (name !== 'anilist' && name !== 'mal') throw invalid('Invalid catalogue ID');
    variables.id = id;
    return name === 'mal' ? 'idMal' : 'id';
  };

  switch (action) {
    case 'season': {
      const year = Number(payload.year);
      const page = Number(payload.page);
      const season = String(payload.season || '');
      if (!Number.isInteger(year) || year < 1940 || year > 2100) throw invalid('Invalid season');
      if (!Number.isInteger(page) || page < 1 || page > 50) throw invalid('Invalid season');
      if (!['WINTER', 'SPRING', 'SUMMER', 'FALL'].includes(season)) throw invalid('Invalid season');
      Object.assign(variables, { year, season, page });
      return {
        variables,
        query:
          'query($year:Int,$season:MediaSeason,$page:Int){Page(page:$page,perPage:20){pageInfo{hasNextPage} ' +
          'media(type:ANIME,seasonYear:$year,season:$season,isAdult:false,sort:POPULARITY_DESC){id isAdult ' +
          'title{romaji english} format status episodes startDate{year month day} nextAiringEpisode{airingAt episode}}}}',
      };
    }
    case 'calendar': {
      const start = Number(payload.start);
      const end = Number(payload.end);
      const page = Number(payload.page);
      if (!Number.isInteger(start) || start < 1) throw invalid('Invalid calendar range');
      if (!Number.isInteger(end) || end <= start || end - start > 8 * 86400 || end > 2147483647) {
        throw invalid('Invalid calendar range');
      }
      if (!Number.isInteger(page) || page < 1 || page > 50) throw invalid('Invalid calendar range');
      Object.assign(variables, { start, end, page });
      return {
        variables,
        query:
          'query($start:Int,$end:Int,$page:Int){Page(page:$page,perPage:50){pageInfo{hasNextPage} ' +
          'airingSchedules(airingAt_greater:$start,airingAt_lesser:$end,sort:TIME){airingAt episode ' +
          'media{id type isAdult title{romaji english}}}}}',
      };
    }
    case 'recommend': {
      const field = providerId();
      return {
        variables,
        query:
          `query($id:Int){Media(${field}:$id,type:ANIME){id isAdult recommendations(page:1,perPage:20,sort:RATING_DESC)` +
          '{nodes{rating mediaRecommendation{id type isAdult title{romaji english} format}}}}}',
      };
    }
    case 'related': {
      const field = providerId();
      return {
        variables,
        query:
          `query($id:Int){Media(${field}:$id,type:ANIME){id isAdult title{romaji english} ` +
          'relations{edges{relationType node{id type isAdult title{romaji english} format startDate{year month day}}}}}}',
      };
    }
    case 'detail154': {
      const id = Number(payload.id);
      const provider = String(payload.provider || '');
      const search = String(payload.search || '').trim();
      if (Number.isInteger(id) && id >= 1 && id <= 999_999_999 && (provider === 'anilist' || provider === 'mal')) {
        variables.id = id;
        const field = provider === 'mal' ? 'idMal' : 'id';
        return { variables, query: `query($id:Int){Media(${field}:$id,type:ANIME,isAdult:false)${DETAIL_FIELDS}}` };
      }
      if (search.length >= 1 && search.length <= 140) {
        variables.search = search;
        return {
          variables,
          query: `query($search:String){Media(search:$search,type:ANIME,isAdult:false,sort:SEARCH_MATCH)${DETAIL_FIELDS}}`,
        };
      }
      throw invalid('Invalid detail lookup');
    }
    case 'metaBatch154': {
      if (payload.random === true) {
        const page = Math.max(1, Math.min(12, Number(payload.page) || 1));
        variables.page = page;
        return {
          variables,
          query:
            'query($page:Int){Page(page:$page,perPage:24){media(type:ANIME,isAdult:false,sort:POPULARITY_DESC,' +
            `averageScore_greater:74){${META_FIELDS}}}}`,
        };
      }
      if (Array.isArray(payload.ids)) {
        const ids = cleanIdList(payload.ids);
        if (!ids.length) throw invalid('Empty IDs');
        variables.ids = ids;
        return {
          variables,
          query: `query($ids:[Int]){Page(page:1,perPage:36){media(id_in:$ids,type:ANIME,isAdult:false){${META_FIELDS}}}}`,
        };
      }
      if (Array.isArray(payload.titles)) {
        const names = payload.titles;
        if (!names.length || names.length > 8) throw invalid('Invalid title batch');
        const params = [];
        const body = [];
        let count = 0;
        for (const rawName of names) {
          const name = String(rawName || '').trim();
          if (name.length < 2 || name.length > 140) continue;
          params.push(`$q${count}:String`);
          body.push(`m${count}:Media(search:$q${count},type:ANIME,isAdult:false,sort:SEARCH_MATCH){${META_FIELDS}}`);
          variables[`q${count}`] = name;
          count += 1;
        }
        if (!count) throw invalid('Empty title batch');
        return { variables, query: `query(${params.join(',')}){${body.join(' ')}}` };
      }
      throw invalid('Invalid batch lookup');
    }
    case 'watchFeed154': {
      const id = Number(payload.id);
      const search = String(payload.search || '').trim();
      const mediaFields =
        '{id bannerImage coverImage{extraLarge large} averageScore duration seasonYear genres ' +
        'streamingEpisodes{title thumbnail} recommendations(page:1,perPage:14,sort:RATING_DESC){nodes{mediaRecommendation' +
        `${REC_FIELDS}}}}`;
      const fallback = `fallback:Page(page:1,perPage:16){media(type:ANIME,isAdult:false,sort:POPULARITY_DESC)${REC_FIELDS}}`;
      if (Number.isInteger(id) && id >= 1 && id <= 999_999_999) {
        variables.id = id;
        return { variables, query: `query($id:Int){Media(id:$id,type:ANIME,isAdult:false)${mediaFields} ${fallback}}` };
      }
      if (search.length >= 1 && search.length <= 140) {
        variables.search = search;
        return {
          variables,
          query: `query($search:String){Media(search:$search,type:ANIME,isAdult:false,sort:SEARCH_MATCH)${mediaFields} ${fallback}}`,
        };
      }
      return { variables, query: `query{${fallback}}` };
    }
    default:
      throw invalid('Invalid action');
  }
}

async function readTextCapped(response, maxBytes) {
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > maxBytes) throw new Error('Catalogue response too large');
  return buffer.toString('utf8');
}

/** Runs a catalogue lookup and returns the AniList JSON body as text. */
async function lookup(action, payloadString, options = {}) {
  const request = buildRequest(action, payloadString);
  const timeout = options.timeout || 20_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(ANILIST_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'Kuro.tv Desktop/1.5.8',
      },
      body: JSON.stringify(request),
      signal: controller.signal,
      cache: 'no-store',
    });
    if (response.status >= 400) throw new Error(`Catalogue HTTP ${response.status}`);
    return await readTextCapped(response, MAX_RESULT_BYTES);
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Catalogue request timed out');
    throw new Error(error.message || 'Catalogue unavailable');
  } finally {
    clearTimeout(timer);
  }
}

const NEWS_FIELDS =
  '{media(search:$q%d,type:ANIME,sort:SEARCH_MATCH){id title{romaji english native} synonyms ' +
  'description(asHtml:false) genres studios(isMain:true){nodes{name isAnimationStudio}} coverImage{large} siteUrl}}';

/** Optional exact-title metadata for news cards (8 candidates max, like Android). */
async function lookupNews(input, options = {}) {
  if (typeof input !== 'string' || input.length > 1800) throw new Error('Invalid lookup');
  let names;
  try {
    names = JSON.parse(input);
  } catch (_) {
    throw new Error('Invalid lookup');
  }
  if (!Array.isArray(names) || !names.length || names.length > 8) throw new Error('Invalid lookup');
  const params = [];
  const body = [];
  const variables = {};
  names.forEach((rawName, index) => {
    const name = String(rawName || '').trim();
    if (name.length < 2 || name.length > 140) throw new Error('Invalid title');
    params.push(`$q${index}:String`);
    body.push(`m${index}:Page(page:1,perPage:8)${NEWS_FIELDS.replace('%d', index)}`);
    variables[`q${index}`] = name;
  });
  const query = `query(${params.join(',')}){${body.join('')}}`;
  const timeout = options.timeout || 15_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(ANILIST_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Accept: 'application/json',
        'User-Agent': 'Kuro.tv/5.36 (anime metadata)',
      },
      body: JSON.stringify({ query, variables }),
      signal: controller.signal,
      cache: 'no-store',
    });
    if (response.status !== 200) throw new Error('Metadata unavailable');
    return await readTextCapped(response, 1_500_000);
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Metadata unavailable');
    throw new Error(error.message || 'Metadata unavailable');
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { ANILIST_ENDPOINT, buildRequest, lookup, lookupNews };
