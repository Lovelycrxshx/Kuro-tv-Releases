/*
 * Injected before the Kuro web bundle runs — the Rust replacement for
 * `desktop/src/preload.js`.
 *
 * The bundle is the unmodified Android asset set: it calls `window.KuroNative.*`
 * exactly as it does inside the phone's WebView. Every one of those calls is
 * forwarded to the Rust bridge over wry's IPC channel:
 *
 *   sync  → answered in place (the shell replies with `__kuroSyncReply`)
 *   fire  → answered later through the bundle's own `__nativeResult(id, error)`,
 *           which fetches the buffered body from `/result/<id>`; or a pure side
 *           effect with no reply at all
 *
 * Nothing here is a stub: the page feature-detects with `typeof … === 'function'`,
 * so an omitted method would silently break a screen instead of failing loudly.
 */
(function () {
  'use strict';
  if (window.__kuroBridgeInstalled) return;
  window.__kuroBridgeInstalled = true;

  var seq = 0;
  var syncWaiters = Object.create(null);
  var VERSION = __KURO_VERSION__;

  function post(message) {
    try {
      window.ipc.postMessage(JSON.stringify(message));
    } catch (error) {
      if (window.console) console.error('Kuro bridge unavailable', error);
    }
  }

  /*
   * `window.__nativeResult(id, error)` is the bundle's own function (`app.js`
   * defines it and every pending request — sources, catalogue, news, accounts —
   * is resolved from it against `/result/<id>`). The shell calls it as Android's
   * `reply()` would; this shim must not shadow it, only make sure it exists so a
   * page that loaded before `app.js` cannot throw.
   */
  if (typeof window.__nativeResult !== 'function') {
    window.__nativeResult = function () {};
  }

  /* Resolved value for a `sync` call, published by the shell. */
  window.__kuroSyncReply = function (id, value) {
    var entry = syncWaiters[id];
    if (!entry) return;
    delete syncWaiters[id];
    entry(value);
  };

  /* A sync call is a short blocking wait: the shell answers on the same thread. */
  function sync(method, args) {
    var id = String(++seq);
    var resolved = false;
    var value = null;
    syncWaiters[id] = function (result) {
      resolved = true;
      value = result;
    };
    post({ kind: 'sync', id: id, method: method, args: args || [] });
    if (!resolved) {
      /* Fallback: read the value through the blocking XHR the shell offers. */
      try {
        var request = new XMLHttpRequest();
        request.open('GET', '/__sync/' + id, false);
        request.send(null);
        if (request.status === 200) value = JSON.parse(request.responseText).value;
      } catch (_) {}
    }
    delete syncWaiters[id];
    return value;
  }

  function fire(method, args) {
    post({ kind: 'fire', id: String(++seq), method: method, args: args || [] });
  }

  var dims = function () {
    return {
      width: window.innerWidth,
      height: window.innerHeight,
      physicalWidth: Math.round(window.innerWidth * (window.devicePixelRatio || 1)),
      physicalHeight: Math.round(window.innerHeight * (window.devicePixelRatio || 1)),
      dpr: window.devicePixelRatio || 1
    };
  };

  var KuroNative = {
    /* theme + window chrome */
    themeAccent111: function (id) { fire('themeAccent111', [id]); },
    themeAmoled152: function (on) { fire('themeAmoled152', [on]); },

    /* network answered through __nativeResult */
    get: function (id, url) { fire('get', [id, url]); },
    catalog573: function (id, action, payload) { fire('catalog573', [id, action, payload]); },
    news: function (id, mode) { fire('news', [id, mode]); },
    newsMetadata: function (id, names) { fire('newsMetadata', [id, names]); },
    adultMetadata: function (id, ids) { fire('adultMetadata', [id, ids]); },

    /* playback progress + checkpoints (shared with Android's backup format) */
    progress15: function (source, showIdentity, episode) {
      return Number(sync('progress15', [source, showIdentity, episode])) || 0;
    },
    checkpointsExport152: function () { return JSON.stringify(sync('checkpointsExport152', []) || {}); },
    checkpointsMerge152: function (raw) { return Number(sync('checkpointsMerge152', [raw])) || 0; },

    /* display / auto-next */
    displayInfo155: function () { return JSON.stringify(sync('displayInfo155', [dims()]) || {}); },
    saveDisplay155: function (dpi, uiScale, autoNextSec, upNextScale, recreateNow) {
      return JSON.stringify(sync('saveDisplay155', [dpi, uiScale, autoNextSec, upNextScale, recreateNow]) || {});
    },
    setAutoNextEnabled155: function (on) { fire('setAutoNextEnabled155', [on]); },
    previewAutoNext155: function () { fire('previewAutoNext155', []); },
    openDisplayDialog155: function () { fire('openDisplayDialog155', []); },

    /* network / performance */
    perfGet154: function () { return JSON.stringify(sync('perfGet154', []) || {}); },
    perfSet154: function (raw) { return JSON.stringify(sync('perfSet154', [raw]) || {}); },
    clearTempCache154: function () { return JSON.stringify(sync('clearTempCache154', []) || {}); },
    forgetDeadHosts610: function () { fire('forgetDeadHosts610', []); },
    siteView154: function () { return sync('siteView154', []) || 'desktop'; },

    /* settings + diagnostics */
    applySettings560: function (raw) { fire('applySettings560', [raw]); },
    settingsAction560: function (action) { fire('settingsAction560', [action]); },
    diagnostics560: function () { return sync('diagnostics560', []) || ''; },
    updateButton15: function () { fire('updateButton15', []); },
    updates572: function () { fire('updateButton15', []); },

    /* news */
    newsSettings: function () { return JSON.stringify(sync('newsSettings', []) || {}); },
    setNewsAlerts: function (enabled) { fire('setNewsAlerts', [enabled]); },
    openNewsUrl: function (url) { fire('openNewsUrl', [url]); },

    /* local backup + profile images */
    backupFile560: function (action, payload) { fire('backupFile560', [action, payload]); },
    pickProfileImage155: function (kind) { fire('pickProfileImage155', [kind]); },
    profileArt581: function (id) { fire('profileArt581', [id]); },
    profileHeader560: function (signedIn, avatar) { fire('profileHeader560', [signedIn, avatar]); },

    /* browsers / external libraries */
    openAccountHelp: function (kind) { fire('openAccountHelp', [kind]); },
    copyAccountRedirect: function (kind) { fire('copyAccountRedirect', [kind]); },
    openExternalSource: function (code) { fire('openExternalSource', [code]); },
    openAnirakuTitle: function (id) { fire('openAnirakuTitle', [id]); },
    openLibrary11Episode: function (id, episode) { fire('openLibrary11Episode', [id, episode]); },
    openLibrary12Episode: function (id, episode) { fire('openLibrary12Episode', [id, episode]); },
    verifyLibrary11: function () { fire('verifyLibrary11', []); },

    /* player hand-off — same window, played in place */
    play: function (payload) { fire('play', [payload]); },
    addServers: function (session, payload) { fire('addServers', [session, payload]); },
    focusPlayer: function () { fire('focusPlayer', []); },

    /* entry splash + host health (Android-only visuals, accepted and ignored) */
    dismissEntry15: function () { fire('dismissEntry15', []); },

    /* watch-page overlays that only exist on Android: accepted and ignored */
    watchMenuNavigate560: function (action, token) { fire('watchMenuNavigate560', [action, token]); },
    watchSearchClosed: function (token) { fire('watchSearchClosed', [token]); },
    watchSearchSelected: function (payload, token) { fire('watchSearchSelected', [payload, token]); },
    watchAccountClosed: function (token) { fire('watchAccountClosed', [token]); },
    watchNewsClosed: function (token) { fire('watchNewsClosed', [token]); },

    /* accounts (AniList / MAL / Discord) — in-window sign-in, real sessions */
    account: function (id, action, payload) { fire('account', [id, action, payload]); },
    accountBrowser: function (url) { fire('accountBrowser', [url]); },
    accountClose: function () { fire('accountClose', []); },

    /* Discord Rich Presence: not part of this build */
    discordRpcEnabled563: function () { return false; },
    setDiscordRpcEnabled563: function (on) { fire('setDiscordRpcEnabled563', [on]); },
    discordRpcStatus563: function () { return sync('discordRpcStatus563', []) || ''; },
    discordOptions564: function () { return JSON.stringify(sync('discordOptions564', []) || {}); },
    discordHistory564: function () { return sync('discordHistory564', []) || ''; },
    discordLinkStatus154: function () { return JSON.stringify(sync('discordLinkStatus154', []) || {}); },
    setDiscordOption564: function (key, value) { return Boolean(sync('setDiscordOption564', [key, value])); },
    setDiscordDownloadUrl564: function (value) { return Boolean(sync('setDiscordDownloadUrl564', [value])); },
    discordAction564: function (action) { fire('discordAction564', [action]); },

    /* voice search needs an Android speech recogniser */
    hasVoiceSearch154: function () { return false; },
    voiceSearch154: function () { fire('voiceSearch154', []); }
  };

  var KuroDesktop = {
    shell: 'rust',
    version: VERSION,
    platform: 'desktop',
    openExternal: function (url) { fire('openExternal', [url]); },
    focusPlayer: function () { fire('focusPlayer', []); }
  };

  Object.defineProperty(window, 'KuroNative', { value: KuroNative, writable: false, configurable: false });
  Object.defineProperty(window, 'KuroDesktop', { value: KuroDesktop, writable: false, configurable: false });

  /* Desktop seeds the widescreen left-rail shell before the bundle's settings
   * module boots, exactly like the Electron preload did. */
  try {
    var SETTINGS_KEY = 'kuro-settings560-v1';
    if (!localStorage.getItem(SETTINGS_KEY)) {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({ siteView: __KURO_SITE_VIEW__ }));
    }
  } catch (_) {}

  window.__kuroAccent = __KURO_ACCENT__;
  window.__kuroAmoled = __KURO_AMOLED__;

  /* Toast/notice helpers the shell calls for things the phone shows in a Dialog. */
  window.__kuroToast = function (message) {
    try {
      var node = document.getElementById('__kuro-toast');
      if (!node) {
        node = document.createElement('div');
        node.id = '__kuro-toast';
        node.style.cssText = 'position:fixed;left:50%;bottom:32px;transform:translateX(-50%);' +
          'background:#1d1428;color:#f4eefb;border:1px solid #3b2b4d;border-radius:12px;' +
          'padding:10px 16px;font:14px system-ui,sans-serif;z-index:2147483647;max-width:70vw;' +
          'box-shadow:0 10px 30px rgba(0,0,0,.5);pointer-events:none;opacity:0;transition:opacity .18s';
        document.body.append(node);
      }
      node.textContent = String(message);
      node.style.opacity = '1';
      clearTimeout(window.__kuroToastTimer);
      window.__kuroToastTimer = setTimeout(function () { node.style.opacity = '0'; }, 4200);
    } catch (_) {}
  };

  window.__kuroNotice = function (title, body) {
    try {
      if (!document.getElementById('__kuro-notice')) {
        var host = document.createElement('div');
        host.id = '__kuro-notice';
        host.style.cssText = 'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;' +
          'background:rgba(9,5,14,.66);z-index:2147483646;font:15px system-ui,sans-serif';
        var card = document.createElement('div');
        card.style.cssText = 'background:#160f21;color:#f4eefb;border:1px solid #3b2b4d;border-radius:18px;' +
          'padding:22px 24px;max-width:min(520px,84vw);box-shadow:0 20px 60px rgba(0,0,0,.6)';
        card.innerHTML = '<h3 style="margin:0 0 10px;font-size:18px"></h3>' +
          '<p style="margin:0 0 18px;line-height:1.5;color:#c9bed9"></p>' +
          '<button type="button" style="background:#7c4dff;border:0;color:#fff;border-radius:10px;' +
          'padding:9px 18px;font:inherit;cursor:pointer">OK</button>';
        card.querySelector('button').onclick = function () { host.remove(); };
        host.append(card);
        host.addEventListener('click', function (event) { if (event.target === host) host.remove(); });
        document.body.append(host);
      }
      var notice = document.getElementById('__kuro-notice');
      notice.querySelector('h3').textContent = String(title || 'Kuro TV');
      notice.querySelector('p').textContent = String(body || '');
    } catch (_) {}
  };

  /*
   * Failure panel. The bundle swallows almost every bridge error: a rejected
   * source, an unreachable host or a bad reply leaves a blank grid and no text.
   * In a release build there are also no DevTools, so the shell has nothing to
   * show. This paints the reason on top of the page (dismissible, and it never
   * blocks the app underneath) so a broken screen explains itself.
   */
  var reportedErrors = 0;
  function reportError(what, detail) {
    if (reportedErrors++ > 12) return;
    try {
      var list = [what + ': ' + String(detail || 'unknown error')];
      window.__kuroFailures(list);
    } catch (_) {}
  }
  window.addEventListener('error', function (event) {
    reportError('Page script failed', (event && (event.message || event.type)) || '');
  });
  window.addEventListener('unhandledrejection', function (event) {
    var reason = event && event.reason;
    reportError('Page request failed', (reason && (reason.message || reason)) || '');
  });

  window.__kuroFailures = function (lines) {
    try {
      var existing = document.getElementById('__kuro-failures');
      var list = (lines || []).filter(Boolean);
      if (!list.length) {
        if (existing) existing.remove();
        return;
      }
      if (!existing) {
        existing = document.createElement('div');
        existing.id = '__kuro-failures';
        existing.style.cssText =
          'position:fixed;left:14px;bottom:14px;z-index:2147483600;max-width:min(560px,90vw);' +
          'background:rgba(38,10,18,.96);color:#ffd9e0;border:1px solid #7a2740;' +
          'border-radius:14px;padding:12px 14px;font:13px/1.45 system-ui,sans-serif;' +
          'box-shadow:0 14px 40px rgba(0,0,0,.55);pointer-events:auto';
        (document.body || document.documentElement).appendChild(existing);
        existing.addEventListener('click', function (event) {
          if (event.target === existing || event.target.tagName === 'BUTTON') existing.remove();
        });
      }
      var html = '<div style="display:flex;gap:10px;align-items:baseline">' +
        '<strong style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#ff9db4">' +
        'Kuro \u2014 what went wrong</strong>' +
        '<button type="button" style="margin-left:auto;background:transparent;border:0;color:#ff9db4;' +
        'font:inherit;cursor:pointer">hide</button></div><ul style="margin:8px 0 0;padding-left:18px">';
      for (var i = 0; i < list.length; i++) {
        var item = document.createElement('div');
        item.textContent = String(list[i]);
        html += '<li>' + item.innerHTML + '</li>';
      }
      existing.innerHTML = html + '</ul>';
    } catch (_) {}
  };

})();
