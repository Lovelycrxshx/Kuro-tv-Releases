/*
 * Injected into the in-window player document — the Rust replacement for
 * `desktop/src/player-preload.js`.
 *
 * The player reports progress, intro/outro markers and "episode ended", and asks
 * the shell for a new episode. Third-party embeds do **not** open a window: the
 * shell creates a child webview of the same window, positioned over `#embed-host`.
 *
 * Ordering matters: this file runs before `player.js`, but the payload must only
 * be handed over once `player.js` has subscribed. `ready()` pulls it from
 * `/__boot`; if the shell pushes it first, it waits in `pendingPayload`.
 */
(function () {
  'use strict';
  if (window.__kuroPlayerInstalled) return;
  window.__kuroPlayerInstalled = true;

  var handlers = Object.create(null);
  var pendingPayload = null;
  var delivered = false;

  function emit(name, data) {
    var list = handlers[name] || [];
    for (var i = 0; i < list.length; i++) {
      try { list[i](data); } catch (_) {}
    }
  }

  function deliver(data) {
    if (!data || !data.payload) return;
    delivered = true;
    if (!handlers.payload || !handlers.payload.length) {
      pendingPayload = data;
      return;
    }
    pendingPayload = null;
    emit('payload', data);
  }

  function on(name, callback) {
    if (typeof callback !== 'function') return function () {};
    handlers[name] = handlers[name] || [];
    handlers[name].push(callback);
    if (name === 'payload' && pendingPayload) {
      var data = pendingPayload;
      pendingPayload = null;
      try { callback(data); } catch (_) {}
    }
    return function () {
      handlers[name] = handlers[name].filter(function (fn) { return fn !== callback; });
    };
  }

  function post(event, data) {
    try {
      window.ipc.postMessage(
        JSON.stringify({ kind: 'player', event: event, data: data === undefined ? null : data })
      );
    } catch (_) {}
  }

  /* The payload for this document, stashed by the shell before navigation. */
  function boot() {
    if (delivered) return;
    try {
      var request = new XMLHttpRequest();
      request.open('GET', '/__boot', false);
      request.send(null);
      if (request.status !== 200) return;
      var data = JSON.parse(request.responseText);
      deliver(data);
    } catch (_) {}
  }

  var KuroPlayer = {
    __deliver: deliver,
    ready: function () { boot(); post('ready'); },
    onPayload: function (callback) { return on('payload', callback); },
    onServers: function (callback) { return on('servers', callback); },
    onCommand: function (callback) { return on('command', callback); },
    /* The shell could not create the child view for a third-party player. */
    onEmbedFailed: function (callback) { return on('embedFailed', callback); },
    progress: function (data) { post('progress', data); },
    intro: function (data) { post('intro', data); },
    outro: function (data) { post('outro', data); },
    ended: function (data) { post('ended', data); },
    choose: function (index) { post('choose', { index: index }); },
    close: function () { post('close'); },
    referer: function (code) { post('referer', code); },
    external: function (url) { post('external', url); },
    title: function (text) { post('title', text); },
    state: function (state) { post('state', state); },
    /* In-window embedding: a child webview, not a <webview> and not a window. */
    embedOpen: function (url, rect) { post('embed', { action: 'open', url: url, rect: rect }); },
    embedMove: function (rect) { post('embed', { action: 'move', rect: rect }); },
    embedClose: function () { post('embed', { action: 'close' }); },
    __embedFailed: function (message) { emit('embedFailed', message); }
  };

  Object.defineProperty(window, 'KuroPlayer', { value: KuroPlayer, writable: false, configurable: false });
  /* Marks this document as the native shell's player (changes how embeds work). */
  window.KuroShell = { embed: 'child-webview', page: 'player', shell: 'rust', version: '1.5.8' };

  /* Shell → player pushes (payload, extra servers, transport commands). */
  window.addEventListener('message', function (event) {
    var data = event && event.data;
    if (!data || data.channel !== 'kuro-player') return;
    if (data.event === 'payload') deliver(data.data);
    else emit(data.event, data.data);
  });
})();
