'use strict';

/**
 * "Anime updates" for the desktop build.
 *
 * The Android app downloads a small, labelled set of publisher feeds with a job
 * scheduler and shows a notification. Desktop has no background job, so this is a
 * bounded on-demand cache: `cache` returns what was fetched last, `refresh` fetches
 * (throttled to two minutes, like Android) and `force` bypasses the throttle.
 *
 * Only public RSS/Atom/RDF documents are parsed — never page scripts — and every
 * link and image is checked against the same host allow-lists the app uses.
 */

const crypto = require('node:crypto');

const FEEDS = [
  {
    id: 'crunchyroll',
    label: 'Crunchyroll News',
    kind: 'news',
    url: 'https://cr-news-api-service.prd.crunchyrollsvc.com/v1/en-US/rss',
  },
  { id: 'animecorner', label: 'Anime Corner', kind: 'news', url: 'https://animecorner.me/feed/' },
  { id: 'trending541', label: 'Anime Trending', kind: 'news', url: 'https://anitrendz.net/news/feed/' },
  { id: 'mal541', label: 'MyAnimeList News', kind: 'news', url: 'https://myanimelist.net/rss/news.xml' },
  {
    id: 'tohostore541',
    label: 'TOHO animation Store · official blog',
    kind: 'official',
    url: 'https://tohoanimationstore.us/blogs/news/tagged/news.atom',
  },
  {
    id: 'aniplexjp541',
    label: 'Aniplex official · Japan',
    kind: 'official',
    url: 'https://www.aniplex.co.jp/news/',
    format: 'aniplex-html',
  },
  {
    id: 'kadopr541',
    label: 'KADOKAWA press · Japan',
    kind: 'official',
    url: 'https://prtimes.jp/companyrdf.php?company_id=7006',
    format: 'anime-only',
  },
];

const MAX_CACHE = 150;
const THROTTLE = 2 * 60 * 1000;
const MAX_FEED_BYTES = 1_500_000;
const UA =
  'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36';
const ANIME_TERM = /アニメ(?!イト|ーション)|声優|\banime\b/i;

function sha(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function hostMatches(host, domain) {
  return host === domain || host === `www.${domain}`;
}

function safeLink(address) {
  try {
    const url = new URL(String(address).trim());
    const host = (url.hostname || '').toLowerCase();
    if (url.protocol !== 'https:' || !host || url.username || url.password || url.port) return '';
    if (
      host === 'crunchyroll.com' ||
      host.endsWith('.crunchyroll.com') ||
      hostMatches(host, 'animecorner.me') ||
      hostMatches(host, 'anitrendz.net') ||
      hostMatches(host, 'myanimelist.net') ||
      hostMatches(host, 'tohoanimationstore.us') ||
      hostMatches(host, 'aniplex.co.jp') ||
      hostMatches(host, 'prtimes.jp') ||
      hostMatches(host, 'youtube.com') ||
      host === 'anilist.co'
    ) {
      return url.href;
    }
  } catch (_) {}
  return '';
}

function safeImage(address) {
  try {
    const url = new URL(String(address).trim());
    const host = (url.hostname || '').toLowerCase();
    const path = url.pathname || '';
    if (url.protocol !== 'https:' || !host || url.username || url.password || url.port) return '';
    if (
      host === 'a.storyblok.com' ||
      hostMatches(host, 'animecorner.me') ||
      hostMatches(host, 'anitrendz.net') ||
      host === 'cdn.myanimelist.net' ||
      host === 'ytimg.com' ||
      host.endsWith('.ytimg.com') ||
      host === 's4.anilist.co' ||
      host === 's3.anilist.co' ||
      (host === 'i0.wp.com' && path.startsWith('/anitrendz.net/news/wp-content/uploads/'))
    ) {
      return url.href;
    }
  } catch (_) {}
  return '';
}

const NAMED = {
  '&nbsp;': ' ',
  '&hellip;': '…',
  '&mdash;': '—',
  '&ndash;': '–',
  '&rsquo;': '’',
  '&lsquo;': '‘',
  '&ldquo;': '“',
  '&rdquo;': '”',
  '&quot;': '"',
  '&apos;': "'",
  '&#39;': "'",
  '&lt;': '<',
  '&gt;': '>',
  '&amp;': '&',
};

function entity(text) {
  let out = String(text || '');
  for (const [from, to] of Object.entries(NAMED)) out = out.split(from).join(to);
  return out.replace(/&#(x[0-9a-fA-F]+|[0-9]+);/g, (match, code) => {
    try {
      const point = code[0] === 'x' ? parseInt(code.slice(1), 16) : parseInt(code, 10);
      return Number.isFinite(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : '';
    } catch (_) {
      return '';
    }
  });
}

function plain(text, max) {
  let out = entity(String(text || '').replace(/<!\[CDATA\[/g, '').replace(/\]\]>/g, ''))
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (out.length > max) {
    let cut = out.lastIndexOf(' ', max);
    if (cut < max / 2) cut = max;
    out = `${out.slice(0, cut).trim()}…`;
  }
  return out;
}

function parseDate(text) {
  const value = String(text || '').trim();
  if (!value) return 0;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : 0;
}

function firstTag(source, names) {
  for (const name of names) {
    const pattern = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'i');
    const match = pattern.exec(source);
    if (match) return match[1];
  }
  return '';
}

function attr(source, name) {
  const match = new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(source);
  return match ? match[1] : '';
}

function atomLink(block) {
  const tags = block.match(/<link\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const rel = attr(tag, 'rel');
    if (rel && rel !== 'alternate') continue;
    const href = attr(tag, 'href');
    if (href) return href;
  }
  return '';
}

function encodedImage(block) {
  const match = /<content:encoded\b[^>]*>([\s\S]*?)<\/content:encoded>/i.exec(block);
  if (!match) return '';
  const img = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i.exec(match[1]);
  return img ? safeImage(entity(img[1])) : '';
}

function parseFeed(xml, feed) {
  if (typeof xml !== 'string' || xml.length > MAX_FEED_BYTES) throw new Error('Feed too large');
  const rootMatch = /<([a-zA-Z][\w:.-]*)[\s>]/.exec(xml.replace(/<\?xml[^>]*\?>/, '').replace(/<!--[\s\S]*?-->/g, ''));
  const root = rootMatch ? rootMatch[1].toLowerCase() : '';
  const isAtom = root === 'feed';
  const isRss = root === 'rss';
  const isRdf = root === 'rdf';
  if (!isAtom && !isRss && !isRdf) throw new Error('Unexpected feed document');

  const blockRe = isAtom ? /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi : /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  const items = [];
  const used = new Set();
  let match;
  let count = 0;
  while ((match = blockRe.exec(xml)) && count < 200) {
    count += 1;
    const block = match[1];
    const title = plain(firstTag(block, ['title']), 300);
    const link = isAtom ? atomLink(block) : plain(firstTag(block, ['link']), 2000);
    const url = safeLink(link);
    if (!title || !url) continue;

    let description = isAtom
      ? firstTag(block, ['summary', 'content'])
      : firstTag(block, ['description', 'content:encoded']);
    const media = /<media:description\b[^>]*>([\s\S]*?)<\/media:description>/i.exec(block);
    if (isAtom && media) description = media[1];
    if (feed.format === 'anime-only' && !ANIME_TERM.test(`${title} ${description}`)) continue;

    const published =
      parseDate(firstTag(block, isAtom ? ['published', 'updated'] : ['pubDate', 'dc:date'])) || 0;
    let image = '';
    const thumb = /<media:thumbnail\b[^>]*>/i.exec(block);
    if (thumb) image = safeImage(attr(thumb[0], 'url'));
    if (!image) image = encodedImage(block);

    const guid = plain(firstTag(block, isAtom ? ['id'] : ['guid']), 2000) || url;
    const id = `${feed.id}:${sha(guid)}`;
    if (used.has(id)) continue;
    used.add(id);
    items.push({
      id,
      title,
      summary: plain(description, 380),
      url,
      image,
      source: feed.label,
      kind: feed.kind,
      published,
    });
  }
  if (!items.length) throw new Error('No readable items');
  return items;
}

/** Aniplex publishes a plain Japanese news index rather than a feed. */
function parseAniplex(html, feed) {
  const cards = html.match(/<li\b[^>]*class\s*=\s*["'][^"']*p-news-archive__list-item[^"']*["'][^>]*>[\s\S]*?<\/li>/gi) || [];
  const items = [];
  const used = new Set();
  for (const card of cards) {
    if (items.length >= 40) break;
    const link = /href\s*=\s*["']\/news\/detail\/\?id=([0-9]{1,9})["']/i.exec(card);
    if (!link) continue;
    const title = plain(classText(card, 'p-news-article__title'), 300);
    const summary = plain(classText(card, 'p-news-article__category'), 150);
    const dateText = plain(classText(card, 'p-news-article__date'), 20);
    const day = /^(\d{4})\.(\d{2})\.(\d{2})$/.exec(dateText);
    const published = day ? Date.parse(`${day[1]}-${day[2]}-${day[3]}T00:00:00+09:00`) : 0;
    const url = safeLink(`https://www.aniplex.co.jp/news/detail/?id=${link[1]}`);
    if (!title || !url || !Number.isFinite(published)) continue;
    const id = `${feed.id}:${sha(url)}`;
    if (used.has(id)) continue;
    used.add(id);
    items.push({ id, title, summary, url, image: '', source: feed.label, kind: feed.kind, published });
  }
  if (!items.length) throw new Error('Official index unavailable or changed');
  return items;
}

function classText(html, className) {
  const pattern = new RegExp(`<div\\b[^>]*\\bclass\\s*=\\s*["'][^"']*\\b${className}\\b[^"']*["'][^>]*>([\\s\\S]*?)</div\\s*>`, 'i');
  const match = pattern.exec(html);
  return match ? match[1] : '';
}

async function download(feedUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(feedUrl, {
      headers: {
        'User-Agent': UA,
        Accept: 'application/rss+xml,application/atom+xml,application/xml,text/xml,text/html;q=0.8,*/*;q=0.2',
      },
      redirect: 'follow',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (response.status !== 200) throw new Error(`feed HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_FEED_BYTES) throw new Error('feed too large');
    return buffer.toString('utf8');
  } finally {
    clearTimeout(timer);
  }
}

class News {
  constructor(store) {
    this.store = store;
    this.inFlight = null;
  }

  cached() {
    const cache = this.store.get('news.cache', null);
    const items = Array.isArray(cache && cache.items) ? cache.items : [];
    const failed = Array.isArray(cache && cache.failed) ? cache.failed : [];
    return { items, failed, checkedAt: Number(cache && cache.checkedAt) || 0 };
  }

  status() {
    const cache = this.store.get('news.cache', null);
    const enabled = this.store.get('news.enabled', false) === true;
    return { enabled, allowed: false, checkedAt: Number(cache && cache.checkedAt) || 0 };
  }

  setEnabled(value) {
    this.store.set('news.enabled', value === true);
  }

  async refresh(force) {
    const cached = this.store.get('news.cache', null);
    const checkedAt = Number(cached && cached.checkedAt) || 0;
    if (!force && checkedAt && Date.now() - checkedAt < THROTTLE) return this.cached();
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.load(checkedAt).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  async load(previousCheckedAt) {
    const results = await Promise.allSettled(
      FEEDS.map(async (feed) => {
        const body = await download(feed.url);
        return feed.format === 'aniplex-html' ? parseAniplex(body, feed) : parseFeed(body, feed);
      })
    );
    const items = [];
    const failed = [];
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') items.push(...result.value);
      else failed.push(FEEDS[index].label);
    });
    if (!items.length) {
      // Keep the last good copy rather than blanking the feed during an outage.
      const cached = this.cached();
      if (cached.items.length) throw new Error('Feeds unavailable');
      throw new Error('Feeds unavailable');
    }
    items.sort((a, b) => (b.published || 0) - (a.published || 0));
    const seen = new Set();
    const kept = [];
    for (const item of items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      kept.push(item);
      if (kept.length >= MAX_CACHE) break;
    }
    const cache = { items: kept, failed, checkedAt: Math.max(Date.now(), previousCheckedAt || 0) };
    this.store.set('news.cache', cache);
    return { items: kept, failed, checkedAt: cache.checkedAt };
  }
}

module.exports = { News, FEEDS, parseFeed, parseAniplex, safeLink, safeImage, plain };
