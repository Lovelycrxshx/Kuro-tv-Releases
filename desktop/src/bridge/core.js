'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const net = require('./net');
const catalog = require('./catalog');
const { News } = require('./news');

const MAX_POSITION_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_RESULTS = 64;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.vtt': 'text/vtt',
};

function mimeFor(file) {
  return MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
}

function sha256(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function clamp(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return min;
  return Math.min(max, Math.max(min, Math.round(number)));
}

/**
 * The desktop replacement for MainActivity's `Bridge` + native helpers.
 *
 * Every method here answers one Kotlin method that the web UI already calls
 * through `window.KuroNative`; the Electron layer and the browser preview server
 * both talk to this same object, so the UI behaves identically in either shell.
 */
class Core {
  constructor(options) {
    this.assetsDir = options.assetsDir;
    this.playerDir = options.playerDir;
    this.store = options.store;
    this.version = options.version || '1.5.8';
    this.platform = options.platform || process.platform;
    this.results = new Map();
    this.news = new News(options.store);
    this.cookieProvider = options.cookieProvider || (() => '');
    this.onAccent = options.onAccent || (() => {});
    this.onAction = options.onAction || (() => {});
  }

  /* ------------------------------------------------------------------ assets */

  /** Resolves a request path inside a directory, refusing traversal. */
  resolveIn(root, relativePath) {
    const clean = decodeURIComponent(relativePath).replace(/^\/+/, '');
    if (!clean || clean.includes('\0')) return null;
    const target = path.resolve(root, clean);
    const prefix = path.resolve(root) + path.sep;
    if (target !== path.resolve(root) && !target.startsWith(prefix)) return null;
    try {
      const stat = fs.statSync(target);
      if (stat.isDirectory()) return this.resolveIn(root, path.join(clean, 'index.html'));
      return target;
    } catch (_) {
      return null;
    }
  }

  asset(pathname) {
    return this.resolveIn(this.assetsDir, pathname);
  }

  playerAsset(pathname) {
    return this.resolveIn(this.playerDir, pathname);
  }

  /** Buffers a bridge reply until the page asks for `/result/<id>`. */
  remember(id, text) {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) return;
    if (this.results.size >= MAX_PENDING_RESULTS) {
      const oldest = this.results.keys().next().value;
      this.results.delete(oldest);
    }
    this.results.set(id, { text, at: Date.now() });
    if (this.results.size > 8) {
      const cutoff = Date.now() - 5 * 60 * 1000;
      for (const [key, value] of this.results) if (value.at < cutoff) this.results.delete(key);
    }
  }

  takeResult(id) {
    const entry = this.results.get(id);
    if (!entry) return null;
    this.results.delete(id);
    return entry.text;
  }

  /* -------------------------------------------------------------- networking */

  async fetchSource(url) {
    return net.fetchSource(url, { cookie: this.cookieProvider() });
  }

  async catalogue(action, payload) {
    return catalog.lookup(action, payload);
  }

  async newsFetch(mode) {
    if (mode === 'cache') return this.news.cached();
    return this.news.refresh(mode === 'force');
  }

  /* ---------------------------------------------------------------- progress */

  progressKey(source, showIdentity, episode) {
    if (typeof source !== 'string' || !/^[a-z0-9-]{1,30}$/.test(source)) return '';
    if (typeof showIdentity !== 'string' || !showIdentity || showIdentity.length > 4096) return '';
    if (typeof episode !== 'string' || !/^[0-9]{1,5}(?:\.[0-9]{1,3})?$/.test(episode)) return '';
    return sha256(`${source}\n${showIdentity}\n${episode}`);
  }

  progressMap() {
    const map = this.store.get('progress', null);
    return map && typeof map === 'object' ? map : {};
  }

  progress(source, showIdentity, episode) {
    const key = this.progressKey(source, showIdentity, episode);
    if (!key) return 0;
    const value = Number(this.progressMap()[key]) || 0;
    return value >= 5000 && value <= MAX_POSITION_MS ? value : 0;
  }

  /** Called by the player; mirrors KuroPlayback561.save(). */
  saveProgress(key, position, duration) {
    if (!/^[0-9a-f]{64}$/.test(key || '')) return;
    const ms = Math.round(Number(position));
    if (!Number.isFinite(ms) || ms < 0 || ms > MAX_POSITION_MS) return;
    const total = Math.round(Number(duration));
    if (total > 0 && total <= MAX_POSITION_MS && ms > total + 10000) return;
    const map = this.progressMap();
    if (ms < 5000) {
      if (map[key] === undefined) return;
      delete map[key];
    } else {
      map[key] = ms;
    }
    this.store.set('progress', map);
  }

  ranges() {
    const map = this.store.get('ranges', null);
    return map && typeof map === 'object' ? map : {};
  }

  introRange(source, showIdentity, episode) {
    const key = this.progressKey(source, showIdentity, episode);
    if (!key) return null;
    const map = this.ranges();
    const start = Number(map[`intro-start:${key}`]);
    const end = Number(map[`intro-end:${key}`]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return null;
    return { start: start / 1000, end: end / 1000 };
  }

  setRange(kind, source, showIdentity, episode, startSec, endSec) {
    const key = this.progressKey(source, showIdentity, episode);
    if (!key) return false;
    const map = this.ranges();
    if (startSec == null || endSec == null) {
      delete map[`${kind}-start:${key}`];
      delete map[`${kind}-end:${key}`];
    } else {
      const start = Math.round(Number(startSec) * 1000);
      const end = Math.round(Number(endSec) * 1000);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return false;
      map[`${kind}-start:${key}`] = start;
      map[`${kind}-end:${key}`] = end;
    }
    this.store.set('ranges', map);
    return true;
  }

  checkpointKeyValid(key) {
    if (/^[0-9a-f]{64}$/.test(key)) return true;
    const match = /^(intro-start|intro-end|outro-start|outro-end):([0-9a-f]{64})$/.exec(key || '');
    return Boolean(match);
  }

  checkpointsExport() {
    const out = {};
    let count = 0;
    const add = (key, value) => {
      if (count >= 2000) return;
      if (!this.checkpointKeyValid(key)) return;
      const ms = Number(value);
      if (!Number.isFinite(ms) || ms < 0 || ms > MAX_POSITION_MS) return;
      if (/^[0-9a-f]{64}$/.test(key) && ms < 5000) return;
      out[key] = Math.round(ms);
      count += 1;
    };
    for (const [key, value] of Object.entries(this.progressMap())) add(key, value);
    for (const [key, value] of Object.entries(this.ranges())) add(key, value);
    return out;
  }

  checkpointsMerge(raw) {
    if (typeof raw !== 'string' || !raw || raw.length > 2_000_000) return 0;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      return 0;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0;
    const progress = this.progressMap();
    const ranges = this.ranges();
    let merged = 0;
    let seen = 0;
    for (const [key, rawValue] of Object.entries(parsed)) {
      if (seen >= 2000) break;
      seen += 1;
      if (!this.checkpointKeyValid(key)) continue;
      const ms = Number(rawValue);
      if (!Number.isFinite(ms) || ms < 0 || ms > MAX_POSITION_MS) continue;
      const isProgress = /^[0-9a-f]{64}$/.test(key);
      if (isProgress && ms < 5000) continue;
      const bucket = isProgress ? progress : ranges;
      if (bucket[key] !== undefined) continue;
      bucket[key] = Math.round(ms);
      merged += 1;
    }
    if (merged) {
      this.store.set('progress', progress);
      this.store.set('ranges', ranges);
    }
    return merged;
  }

  /* ------------------------------------------------------------ preferences */

  settings() {
    const value = this.store.get('settings', null);
    return value && typeof value === 'object' ? value : {};
  }

  applySettings(raw) {
    if (typeof raw !== 'string' || raw.length > 10000) return;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    this.store.set('settings', parsed);
  }

  siteView() {
    const value = this.settings().siteView;
    return value === 'mobile' || value === 'desktop' ? value : 'desktop';
  }

  /** First-run defaults the page needs before its own settings module runs. */
  initialSettings() {
    return { siteView: this.siteView() };
  }

  setSiteView(value) {
    if (value !== 'mobile' && value !== 'desktop') return;
    const settings = this.settings();
    settings.siteView = value;
    this.store.set('settings', settings);
  }

  accent() {
    const value = this.store.get('theme.accent', 'violet');
    return typeof value === 'string' ? value : 'violet';
  }

  setAccent(value) {
    if (typeof value !== 'string' || !/^[a-z0-9-]{1,24}$/.test(value)) return;
    this.store.set('theme.accent', value);
    this.onAccent({ accent: value });
  }

  amoled() {
    return this.store.get('theme.amoled', false) === true;
  }

  setAmoled(on) {
    this.store.set('theme.amoled', on === true);
    this.onAccent({ amoled: on === true });
  }

  display() {
    const saved = this.store.get('display', null);
    const display = saved && typeof saved === 'object' ? saved : {};
    return {
      dpi: 0,
      uiScale: clamp(display.uiScale ?? 100, 75, 135),
      autoNextSec: clamp(display.autoNextSec ?? 8, 3, 20),
      upNextScale: clamp(display.upNextScale ?? 100, 80, 125),
      autoNextEnabled: this.store.get('autoNext', true) !== false,
    };
  }

  displayInfo(dims) {
    const display = this.display();
    return {
      dpi: 0,
      dpiMode: 'system',
      systemDpi: 160,
      baseDpi: 160,
      uiScale: display.uiScale,
      effectiveDpi: Math.round(160 * (display.uiScale / 100)),
      widthDp: Math.max(0, Math.round(Number(dims && dims.width) || 0)),
      heightDp: Math.max(0, Math.round(Number(dims && dims.height) || 0)),
      autoNextEnabled: display.autoNextEnabled,
      autoNextSec: display.autoNextSec,
      upNextScale: display.upNextScale,
      physicalWidth: Math.round(Number(dims && dims.physicalWidth) || 0),
      physicalHeight: Math.round(Number(dims && dims.physicalHeight) || 0),
    };
  }

  saveDisplay(dpi, uiScale, autoNextSec, upNextScale) {
    const next = {
      dpi: clamp(dpi, 0, 640),
      uiScale: clamp(uiScale || 100, 75, 135),
      autoNextSec: clamp(autoNextSec || 8, 3, 20),
      upNextScale: clamp(upNextScale || 100, 80, 125),
    };
    this.store.set('display', next);
    this.onAction('display', next);
    return { ...next, dpiMode: 'system' };
  }

  setAutoNext(on) {
    this.store.set('autoNext', on === true);
  }

  perf() {
    const saved = this.store.get('perf', null);
    const perf = saved && typeof saved === 'object' ? saved : {};
    return {
      dohMode: ['off', 'auto', 'always'].includes(perf.dohMode) ? perf.dohMode : 'auto',
      isTv: false,
      lowRam: false,
      ramMb: Math.round(require('node:os').totalmem() / 1048576),
      cacheMb: this.cacheSizeMb(),
    };
  }

  setPerf(raw) {
    if (typeof raw !== 'string' || raw.length > 2000) return this.perf();
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      return this.perf();
    }
    const current = this.store.get('perf', {}) || {};
    if (parsed && ['off', 'auto', 'always'].includes(parsed.dohMode)) current.dohMode = parsed.dohMode;
    this.store.set('perf', current);
    return this.perf();
  }

  cacheSizeMb() {
    const cacheFile = this.store.get('cache.bytes', 0);
    return Math.round((Number(cacheFile) / 1048576) * 10) / 10;
  }

  clearCache() {
    const before = Number(this.store.get('cache.bytes', 0)) || 0;
    this.store.set('cache.bytes', 0);
    this.results.clear();
    this.onAction('clearCache');
    return { freedMb: Math.round((before / 1048576) * 10) / 10, ok: true };
  }

  diagnostics() {
    return (
      `Kuro.tv ${this.version} · Kuro Desktop (${this.platform}) · ` +
      `Electron ${process.versions.electron || 'preview'} · Chromium ${process.versions.chrome || 'n/a'} · ` +
      `Node ${process.versions.node}`
    );
  }

  /* -------------------------------------------------------- desktop helpers */

  /** Titles the player window needs to show "Up next" without another round trip. */
  playerResume(source, showIdentity, episode) {
    const key = this.progressKey(source, showIdentity, episode);
    return {
      key,
      position: key ? this.progress(source, showIdentity, episode) : 0,
      intro: this.introRange(source, showIdentity, episode),
      autoNext: this.store.get('autoNext', true) !== false,
      autoNextSec: this.display().autoNextSec,
      upNextScale: this.display().upNextScale,
    };
  }
}

module.exports = { Core, MIME, mimeFor, sha256, MAX_POSITION_MS };
