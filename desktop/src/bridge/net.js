'use strict';

const zlib = require('node:zlib');

/**
 * The desktop equivalent of Kuro's native source fetcher: the page cannot make
 * cross-origin requests (its CSP says `connect-src 'self'`), so every library
 * request is handed to the app, checked against an allow-list of the same hosts
 * the Android build trusts, fetched with the same user agent, and returned to the
 * page through `https://kuro.local/result/<id>`.
 */

const SOURCE_UA =
  'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36';

const SOURCE_HOSTS = new Set([
  'www.animevillage.org',
  'gogoanimes.cv',
  'aniwaves.tv',
  'anikoto.cz',
  'hianime.ms',
  'hianime.dk',
  'hianime.gg',
  'hianime.bz',
  'hianime.me',
  'hianime.pe',
  'hianime.tf',
  '9anime.or.at',
  'zorotv.ba',
  'animesalt.cx',
  'aniwaves.ru',
  'hianimeq.top',
  'www.zenkaitv.com',
  'animeav1.com',
  'aniwatch.co.at',
  'www.miruro.cx',
  'miruro.cx',
  'kitsunee.moe',
  'api.animeparadise.moe',
]);

const MIRURO_ORIGIN = 'https://www.miruro.cx';

function allowSource(url, host) {
  if (host === 'api.animeparadise.moe') {
    return url.pathname === '/search' || /^\/anime\/[A-Za-z0-9_-]{1,80}\/episode$/.test(url.pathname);
  }
  if (host === 'www.animevillage.org') {
    return /^\/api\/(search|episodes\/[a-z0-9-]{1,160}|stream\/[a-z0-9-]{1,160})$/.test(url.pathname);
  }
  return true;
}

/** Mirrors the native `get()` validation; throws with a readable message. */
function validateSourceUrl(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 4096) throw new Error('Invalid source URL');
  let url;
  try {
    url = new URL(raw);
  } catch (_) {
    throw new Error('Invalid source URL');
  }
  if (url.protocol !== 'https:') throw new Error('Source not allowed');
  if (url.username || url.password) throw new Error('Source not allowed');
  if (url.port) throw new Error('Source not allowed');
  if (!SOURCE_HOSTS.has(url.hostname)) throw new Error('Source not allowed');
  if (!allowSource(url, url.hostname)) throw new Error('Source path not allowed');
  return url;
}

function isMiruro(url) {
  return url.hostname === 'www.miruro.cx';
}

function requestHeaders(url, cookie) {
  const headers = {
    'User-Agent': SOURCE_UA,
    Accept: 'text/html,application/json,*/*',
    'X-Requested-With': 'XMLHttpRequest',
  };
  if (url.hostname === 'aniwaves.tv' || url.hostname === 'anikoto.cz') {
    headers.Referer = `https://${url.hostname}/`;
  }
  if (isMiruro(url)) {
    headers.Origin = MIRURO_ORIGIN;
    headers.Referer = `${MIRURO_ORIGIN}/`;
    if (cookie && cookie.length <= 8192) headers.Cookie = cookie;
  }
  return headers;
}

async function readCapped(response, maxBytes) {
  const chunks = [];
  let total = 0;
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw new Error('Source response too large');
    return buffer;
  }
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch (_) {}
      throw new Error('Source response too large');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/**
 * Fetches a library response and returns UTF-8 text.
 * @param {string} raw validated URL string
 * @param {{cookie?: string, maxBytes?: number, timeout?: number}} options
 */
async function fetchSource(raw, options = {}) {
  const url = validateSourceUrl(raw);
  const maxBytes = options.maxBytes || 2_500_000;
  const timeout = options.timeout || 25_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url.href, {
      headers: requestHeaders(url, options.cookie),
      redirect: 'follow',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (response.status >= 400) throw new Error(`HTTP ${response.status}`);
    let body = await readCapped(response, maxBytes);
    const type = (response.headers.get('content-type') || '').toLowerCase();

    // Library 11 answers its JSON API with an XOR+gzip envelope.
    if (isMiruro(url) && url.pathname.startsWith('/api/v1/anime') && type.includes('application/octet-stream')) {
      body = decodeMiruro(body, maxBytes);
    }
    let text = body.toString('utf8');

    // Library 12 returns a very large episode payload; the app keeps only what it draws.
    if (url.hostname === 'kitsunee.moe' && /^\/api\/episodes\/anikoto\/[0-9]{1,8}$/.test(url.pathname)) {
      text = compactKitsune(text);
    }
    return text;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Source request timed out');
    throw new Error(error.message || 'Network error');
  } finally {
    clearTimeout(timer);
  }
}

function decodeMiruro(bytes, limit) {
  const key = Buffer.from('miruro/catalog', 'utf8');
  const input = Buffer.from(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) input[i] = bytes[i] ^ key[i % key.length];
  try {
    const out = zlib.gunzipSync(input, { maxOutputLength: limit });
    return out;
  } catch (_) {
    throw new Error('Library 11 catalogue response could not be decoded');
  }
}

function compactKitsune(json) {
  if (!json || json.length > 6_500_000) throw new Error('Library 12 response is too large');
  let root;
  try {
    root = JSON.parse(json);
  } catch (_) {
    throw new Error('Library 12 episode list unavailable');
  }
  const original = root && root.providers && root.providers.anikoto;
  if (!original) throw new Error('Library 12 episode list unavailable');
  const meta = original.meta;
  const rawEpisodes = original.episodes;
  if (!meta || !rawEpisodes) throw new Error('Library 12 episode list is incomplete');
  const minimalMeta = {
    title: String(meta.title || '').slice(0, 240),
    malId: Number(meta.malId) || 0,
  };
  const episodes = {};
  for (const lang of ['sub', 'dub']) {
    const list = Array.isArray(rawEpisodes[lang]) ? rawEpisodes[lang] : [];
    if (list.length > 5000) throw new Error('Library 12 episode list is too large');
    const out = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const number = Number(entry.number);
      const id = String(entry.id || '');
      if (!Number.isFinite(number) || !Number.isInteger(number) || number < 1 || number > 5000) continue;
      if (id.length > 128) continue;
      if (!id.startsWith(`watch/anikoto/`) || !id.endsWith(`/${lang}/anikoto-${number}`)) continue;
      if (String(entry.audio || '') !== lang) continue;
      out.push({
        id,
        number,
        audio: lang,
        title: String(entry.title || '').slice(0, 160),
      });
    }
    episodes[lang] = out;
  }
  return JSON.stringify({ providers: { anikoto: { meta: minimalMeta, episodes } } });
}

module.exports = {
  SOURCE_UA,
  SOURCE_HOSTS,
  MIRURO_ORIGIN,
  validateSourceUrl,
  fetchSource,
  decodeMiruro,
  compactKitsune,
  isMiruro,
};
