'use strict';

/*
 * Browser-preview bridge.
 *
 * `npm run web` serves the real Kuro web bundle with this file injected. It
 * implements the same `window.KuroNative` surface the Electron preload provides,
 * but over HTTP endpoints handled by devserver.js, so the UI can be reviewed in a
 * normal browser (or the Arena live preview) without packaging the app.
 *
 * It is not shipped inside the desktop build.
 */

(function () {
  const state = window.__kuroState || {};
  const channel = 'BroadcastChannel' in window ? new BroadcastChannel('kuro-preview') : null;

  /* ---- compact SHA-256 (needed to resolve the same progress keys as native) */

  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];

  function sha256(text) {
    const bytes = new TextEncoder().encode(text);
    const length = bytes.length;
    const words = [];
    const padded = new Uint8Array((((length + 9) >> 6) + 1) << 6);
    padded.set(bytes);
    padded[length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(padded.length - 4, (length * 8) >>> 0, false);
    view.setUint32(padded.length - 8, Math.floor((length * 8) / 4294967296), false);
    for (let i = 0; i < padded.length; i += 4) words.push(view.getUint32(i, false));

    const H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    const w = new Array(64);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    for (let block = 0; block < words.length; block += 16) {
      for (let i = 0; i < 16; i += 1) w[i] = words[block + i];
      for (let i = 16; i < 64; i += 1) {
        const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      let [a, b, c, d, e, f, g, h] = H;
      for (let i = 0; i < 64; i += 1) {
        const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
        const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h = g;
        g = f;
        f = e;
        e = (d + t1) >>> 0;
        d = c;
        c = b;
        b = a;
        a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0;
      H[1] = (H[1] + b) >>> 0;
      H[2] = (H[2] + c) >>> 0;
      H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0;
      H[5] = (H[5] + f) >>> 0;
      H[6] = (H[6] + g) >>> 0;
      H[7] = (H[7] + h) >>> 0;
    }
    return H.map((value) => value.toString(16).padStart(8, '0')).join('');
  }

  function progressFor(source, showIdentity, episode) {
    const key = sha256(`${source}\n${showIdentity}\n${episode}`);
    const value = Number((state.progress || {})[key]) || 0;
    return value >= 5000 ? value : 0;
  }

  try {
    const SETTINGS_KEY = 'kuro-settings560-v1';
    if (!window.localStorage.getItem(SETTINGS_KEY)) {
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ siteView: state.siteView || 'desktop' }));
    }
  } catch (_) {}

  const post = (path, body) =>
    fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => null);

  async function call(method, args) {
    const id = args[0];
    try {
      const response = await post('/__kuro/call', { method, args });
      if (!response) throw new Error('Preview server unavailable');
      const data = await response.json();
      window.__nativeResult && window.__nativeResult(id, data.error || '');
    } catch (error) {
      window.__nativeResult && window.__nativeResult(id, error.message || 'Preview error');
    }
  }

  function action(method, args) {
    post('/__kuro/action', { method, args });
  }

  const dims = () => ({
    width: window.innerWidth,
    height: window.innerHeight,
    physicalWidth: Math.round(window.innerWidth * (window.devicePixelRatio || 1)),
    physicalHeight: Math.round(window.innerHeight * (window.devicePixelRatio || 1)),
  });

  const native = {
    themeAccent111: (id) => action('themeAccent111', [id]),
    themeAmoled152: (on) => action('themeAmoled152', [on]),

    get: (id, url) => call('get', [id, url]),
    catalog573: (id, method, payload) => call('catalog573', [id, method, payload]),
    news: (id, mode) => call('news', [id, mode]),
    newsMetadata: (id, names) => call('newsMetadata', [id, names]),
    adultMetadata: (id) => call('adultMetadata', [id]),

    progress15: (source, showIdentity, episode) => progressFor(String(source || ''), String(showIdentity || ''), String(episode || '')),
    checkpointsExport152: () => JSON.stringify(state.checkpoints || {}),
    checkpointsMerge152: () => 0,

    displayInfo155: () => JSON.stringify(Object.assign({}, state.display || {}, dims(), { widthDp: window.innerWidth, heightDp: window.innerHeight })),
    saveDisplay155: (dpi, uiScale, autoNextSec, upNextScale) => {
      action('saveDisplay155', [dpi, uiScale, autoNextSec, upNextScale]);
      return JSON.stringify(Object.assign({}, state.display || {}, { uiScale, autoNextSec, upNextScale }));
    },
    setAutoNextEnabled155: (on) => action('setAutoNextEnabled155', [on]),
    previewAutoNext155: () => action('previewAutoNext155', []),
    openDisplayDialog155: () => action('openDisplayDialog155', []),

    perfGet154: () => JSON.stringify(state.perf || {}),
    perfSet154: (raw) => {
      action('perfSet154', [raw]);
      return JSON.stringify(state.perf || {});
    },
    clearTempCache154: () => JSON.stringify({ freedMb: 0 }),
    forgetDeadHosts610: () => {},
    siteView154: () => state.siteView || 'desktop',

    applySettings560: (raw) => action('applySettings560', [raw]),
    settingsAction560: (method) => action('settingsAction560', [method]),
    diagnostics560: () => state.diagnostics || 'Kuro TV · desktop preview',
    updateButton15: () => action('updateButton15', []),

    newsSettings: () => JSON.stringify(state.newsSettings || { enabled: false, allowed: false, checkedAt: 0 }),
    setNewsAlerts: () => {},
    openNewsUrl: (url) => window.open(url, '_blank', 'noopener'),

    backupFile560: (mode, payload) => {
      if (mode === 'export') {
        const blob = new Blob([payload || ''], { type: 'application/json' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = 'Kuro-local-backup.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 4000);
      } else {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json,application/json';
        input.onchange = async () => {
          const file = input.files && input.files[0];
          if (!file) return;
          const text = await file.text();
          window.kuroBackupLoaded560 && window.kuroBackupLoaded560(text, '');
        };
        input.click();
      }
    },
    pickProfileImage155: () => {},
    profileArt581: () => {},
    profileHeader560: () => {},

    openAccountHelp: (kind) => action('openAccountHelp', [kind]),
    copyAccountRedirect: () => {},
    openExternalSource: () => {},
    openAnirakuTitle: () => {},
    openLibrary11Episode: () => {},
    openLibrary12Episode: () => {},
    verifyLibrary11: () => window.open('https://www.miruro.cx/', '_blank', 'noopener'),

    play: (payload) => {
      try {
        const parsed = JSON.parse(payload);
        window.localStorage.setItem(
          'kuro-preview-play',
          JSON.stringify({ payload: parsed, serverIndex: Number(parsed.index) || 0, resume: { key: '', position: 0, autoNext: true, autoNextSec: 8 } })
        );
        window.open('/__player/player.html', 'kuro-player', 'width=1280,height=780');
      } catch (_) {}
    },
    addServers: (session, payload) => channel && channel.postMessage({ type: 'servers', session, payload }),

    watchMenuNavigate560: () => {},
    watchSearchClosed: () => {},
    watchSearchSelected: () => {},
    watchAccountClosed: () => {},
    watchNewsClosed: () => {},

    hasVoiceSearch154: () => false,
    voiceSearch154: () => {},
  };

  window.KuroNative = native;
  window.KuroDesktop = { shell: 'browser-preview', version: state.appVersion || '1.5.8', platform: 'preview' };

  /* Same call the Android bridge makes in applyWindowPreferences560(). */
  const syncShell = () => {
    try {
      window.kuroSyncDesktopSite154 && window.kuroSyncDesktopSite154(native.siteView154() === 'desktop');
      window.kuroSyncDisplay155 && window.kuroSyncDisplay155();
    } catch (_) {}
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', syncShell, { once: true });
  syncShell();
  setTimeout(syncShell, 400);
  setTimeout(syncShell, 1200);

  if (channel) {
    channel.addEventListener('message', (event) => {
      const data = event.data || {};
      if (data.type === 'ended' && data.session && window.kuroEpisodeEnded553) {
        window.kuroEpisodeEnded553(data.session, data.episode);
      } else if (data.type === 'choose' && Number.isInteger(data.index) && window.kuroChooseEpisode) {
        if (data.session && window.kuroPlayerClosed) window.kuroPlayerClosed(data.session);
        window.kuroChooseEpisode(data.index);
      } else if (data.type === 'close' && data.session && window.kuroPlayerClosed) {
        window.kuroPlayerClosed(data.session);
      } else if (data.type === 'progress' && data.source) {
        post('/__kuro/progress', {
          source: data.source,
          showIdentity: data.showIdentity,
          episode: data.episode,
          position: data.position,
          duration: data.duration,
        });
      }
    });
  }
})();
