'use strict';

/*
 * Kuro TV · desktop player window.
 *
 * Two playback paths, chosen per server:
 *   · direct  — .m3u8/.mp4 and Library 8's Zenkai proxy: <video> + hls.js, with the
 *               full custom control bar, resume, skip-intro and auto-next.
 *   · server  — third-party embeds: a locked-down <webview> inside the same frame,
 *               with ad hosts blocked at the network layer and the ad guard injected
 *               by the main process.
 *
 * The player never talks to the network itself except for media it is told to play.
 */

(function () {
  const $ = (selector) => document.querySelector(selector);
  const isElectron = Boolean(window.KuroPlayer);
  // `window.KuroShell` is injected by the Rust shell: embeds become child
  // webviews of the one window (no <webview>, no second window, no iframe).
  const isNativeShell = Boolean(window.KuroShell && window.KuroShell.embed === 'child-webview');
  const previewChannel = !isElectron && 'BroadcastChannel' in window ? new BroadcastChannel('kuro-preview') : null;
  void previewChannel;
  const post = (data) => {
    if (previewChannel) previewChannel.postMessage(data);
  };
  const bridge = window.KuroPlayer || {
    __deliver() {},
    ready() {},
    onPayload() {},
    onServers() {},
    onCommand() {},
    onEmbedFailed() {},
    progress(data) {
      post({ type: 'progress', ...data });
    },
    intro() {},
    outro() {},
    ended(data) {
      post({ type: 'ended', session: data.session, episode: data.number || data.episode });
    },
    choose(index) {
      post({ type: 'choose', index, session: state.payload ? state.payload.session : '' });
    },
    close() {
      if (state.payload) post({ type: 'close', session: state.payload.session });
      window.close();
    },
    referer() {},
    external(url) {
      if (url) window.open(url, '_blank', 'noopener');
    },
    title(documentTitle) {
      if (documentTitle) document.title = documentTitle;
    },
    state() {},
  };

  const state = {
    payload: null,
    serverIndex: 0,
    server: null,
    resume: { key: '', position: 0, intro: null, autoNext: true, autoNextSec: 8 },
    mode: 'none',
    savedIntro: null,
    hls: null,
    embed: null,
    lastProgress: 0,
    upNextTimer: null,
    speedIndex: 0,
    idleTimer: null,
    endedSent: false,
    controlsBound: false,
  };

  const SPEEDS = [1, 1.25, 1.5, 2, 0.75, 1];

  const video = $('#video');
  const embedHost = $('#embed-host');
  const surface = $('#surface');
  const spinner = $('#spinner');
  const overlay = $('#overlay');
  const overlayTitle = $('#overlay-title');
  const overlayText = $('#overlay-text');
  const overlayActions = $('#overlay-actions');
  const skipButton = $('#skip');
  const bigPlay = $('#bigplay');
  const playIcon = $('#play-icon');
  const seekFill = $('#seek-fill');
  const seekBuffer = $('#seek-buffer');
  const seekKnob = $('#seek-knob');
  const seek = $('#seek');
  const seekTip = $('#seek-tip');
  const timeLabel = $('#time');
  const modePill = $('#mode-pill');
  const qualitySelect = $('#quality');
  const speedButton = $('#speed');
  const upNext = $('#upnext');

  /* ----------------------------------------------------------------- utils */

  function time(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const total = Math.floor(seconds);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const rest = total % 60;
    const pad = (value) => String(value).padStart(2, '0');
    return hours ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${minutes}:${pad(rest)}`;
  }

  function text(node, value) {
    if (node) node.textContent = value == null ? '' : String(value);
  }

  function directUrl(server) {
    if (!server || typeof server.url !== 'string') return '';
    let url;
    try {
      url = new URL(server.url);
    } catch (_) {
      return '';
    }
    if (url.protocol !== 'https:') return '';
    if (String(server.type || '') === 'hls') {
      // Library 8 hands out its own /api/source proxy around a real m3u8.
      if (url.hostname === 'www.zenkaitv.com' && url.pathname === '/api/source') {
        try {
          const inner = new URL(url.searchParams.get('url'));
          if (inner.protocol === 'https:' && inner.hostname === 'player.zilla-networks.com') return inner.href;
        } catch (_) {}
      }
      return url.href;
    }
    if (/\.(m3u8|mp4)(\?|#|$)/i.test(url.pathname + url.search)) return url.href;
    return '';
  }

  function isIntroRange(range) {
    return range && Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start;
  }

  function serverRange(server) {
    const skip = server && server.skip;
    if (!skip) return null;
    if (Array.isArray(skip) && skip.length === 2) {
      const [start, end] = skip.map(Number);
      return isIntroRange({ start, end }) ? { start, end } : null;
    }
    if (Array.isArray(skip.ranges) && skip.ranges.length) {
      const first = skip.ranges[0];
      if (Array.isArray(first) && first.length === 2) {
        const [start, end] = first.map(Number);
        return isIntroRange({ start, end }) ? { start, end } : null;
      }
    }
    if (Number.isFinite(Number(skip.start)) && Number.isFinite(Number(skip.end))) {
      return isIntroRange({ start: Number(skip.start), end: Number(skip.end) }) ? { start: Number(skip.start), end: Number(skip.end) } : null;
    }
    return null;
  }

  /* ------------------------------------------------------------- overlays */

  function showSpinner(on) {
    spinner.hidden = !on;
  }

  function showOverlay(title, message, actions) {
    text(overlayTitle, title);
    text(overlayText, message || '');
    overlayActions.replaceChildren();
    for (const action of actions || []) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = action.label;
      if (action.primary) button.className = 'primary';
      button.onclick = action.run;
      overlayActions.append(button);
    }
    overlay.hidden = false;
  }

  function hideOverlay() {
    overlay.hidden = true;
  }

  /* ----------------------------------------------------------------- lists */

  function renderServers() {
    const list = $('#servers');
    list.replaceChildren();
    const servers = (state.payload && state.payload.servers) || [];
    text($('#server-count'), servers.length ? `${servers.length}` : '');
    if (!servers.length) {
      const empty = document.createElement('p');
      empty.className = 'empty';
      empty.textContent = 'No streams were found for this episode yet.';
      list.append(empty);
      return;
    }
    servers.forEach((server, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'item' + (index === state.serverIndex ? ' active' : '');
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = String(server.lang || 'sub').toUpperCase();
      const label = document.createElement('span');
      label.className = 'label';
      const strong = document.createElement('strong');
      strong.textContent = server.name || `Server ${index + 1}`;
      const small = document.createElement('small');
      small.textContent = [server.note, server.type === 'hls' ? 'direct stream' : 'server player'].filter(Boolean).join(' · ');
      label.append(strong, small);
      button.append(badge, label);
      if (index === state.serverIndex) {
        const dot = document.createElement('span');
        dot.className = 'dot';
        button.append(dot);
      }
      button.onclick = () => {
        state.serverIndex = index;
        playServer(index);
      };
      list.append(button);
    });
  }

  function renderEpisodes() {
    const list = $('#episodes');
    list.replaceChildren();
    const payload = state.payload;
    const episodes = (payload && payload.episodes) || [];
    text($('#episode-count'), episodes.length ? `${episodes.length}` : '');
    if (!episodes.length) {
      const empty = document.createElement('p');
      empty.className = 'empty';
      empty.textContent = 'This source did not publish an episode list.';
      list.append(empty);
      return;
    }
    const current = Number(payload.current);
    episodes.forEach((episode, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'item' + (index === current ? ' active' : '');
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = String(episode.number || index + 1);
      const label = document.createElement('span');
      label.className = 'label';
      const strong = document.createElement('strong');
      strong.textContent = episode.name || `Episode ${episode.number || index + 1}`;
      const small = document.createElement('small');
      const flags = [];
      if (episode.filler154 || episode.f) flags.push('Filler');
      if (episode.r) flags.push('Recap');
      if (episode.w) flags.push('Watched');
      small.textContent = flags.join(' · ') || (index === current ? 'Now playing' : '');
      label.append(strong, small);
      button.append(badge, label);
      button.onclick = () => {
        if (index === current) return;
        bridge.choose(index);
      };
      list.append(button);
      if (index === current) {
        requestAnimationFrame(() => {
          try {
            button.scrollIntoView({ block: 'center' });
          } catch (_) {}
        });
      }
    });
  }

  function syncHeader() {
    const payload = state.payload;
    if (!payload) return;
    text($('#now-title'), payload.title || 'Kuro TV');
    const parts = [`Episode ${payload.episode || '?'}`];
    if (payload.episodeName) parts.push(payload.episodeName);
    if (state.server) parts.push(state.server.name || '');
    text($('#now-episode'), parts.join(' · '));
    bridge.title(`${payload.title || 'Kuro TV'} · Episode ${payload.episode || ''}`);
  }

  /* ---------------------------------------------------------------- player */

  function teardown() {
    if (state.hls) {
      try {
        state.hls.destroy();
      } catch (_) {}
      state.hls = null;
    }
    if (state.embed) {
      try {
        state.embed.remove();
      } catch (_) {}
      state.embed = null;
    }
    if (nativeEmbed) {
      nativeEmbed = false;
      try { bridge.embedClose(); } catch (_) {}
    }
    embedHost.replaceChildren();
    embedHost.hidden = true;
    video.pause();
    video.removeAttribute('src');
    video.load();
    clearInterval(state.upNextTimer);
    upNext.hidden = true;
    state.endedSent = false;
    state.mode = 'none';
  }

  function embedRect() {
    const box = (embedHost && embedHost.getBoundingClientRect) ? embedHost.getBoundingClientRect() : null;
    const rect = box && box.width > 0
      ? box
      : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    return { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) };
  }

  let nativeEmbed = false;
  function startNativeEmbed(url) {
    nativeEmbed = true;
    bridge.embedOpen(url, embedRect());
    showSpinner(false);
    const reposition = () => bridge.embedMove(embedRect());
    window.addEventListener('resize', reposition);
    if (window.ResizeObserver && embedHost) {
      try {
        const observer = new ResizeObserver(reposition);
        observer.observe(embedHost);
      } catch (_) {}
    }
    return null;
  }

  function makeEmbed(url) {
    if (isNativeShell) return startNativeEmbed(url);
    if (!isElectron) {
      // The browser preview has no <webview>; an iframe is the closest stand-in.
      const frame = document.createElement('iframe');
      frame.className = 'embed';
      frame.setAttribute('src', url);
      frame.setAttribute('allow', 'autoplay; fullscreen; encrypted-media; picture-in-picture');
      frame.setAttribute('referrerpolicy', 'no-referrer-when-downgrade');
      queueMicrotask(() => showSpinner(false));
      return frame;
    }
    const webview = document.createElement('webview');
    webview.setAttribute('partition', 'persist:kuro-embeds');
    webview.setAttribute('allowpopups', '');
    webview.setAttribute('src', url);
    webview.className = 'embed';
    webview.addEventListener('did-start-loading', () => showSpinner(true));
    webview.addEventListener('did-finish-load', () => showSpinner(false));
    webview.addEventListener('did-fail-load', (event) => {
      showSpinner(false);
      if (event.errorCode === -3) return;
      showOverlay('This server did not load', 'The third-party player refused the request. Try another server, or open it in your browser.', [
        { label: 'Retry', run: () => playServer(state.serverIndex) },
        { label: 'Open in browser', run: () => bridge.external(url) },
      ]);
    });
    webview.addEventListener('new-window', (event) => {
      event.preventDefault();
      if (event.url) bridge.external(event.url);
    });
    return webview;
  }

  function startEmbed(server) {
    teardown();
    state.mode = 'embed';
    text(modePill, 'Server player');
    qualitySelect.hidden = true;
    video.hidden = true;
    embedHost.hidden = false;
    showSpinner(true);
    hideOverlay();
    const webview = makeEmbed(server.url);
    state.embed = webview;
    if (webview) embedHost.append(webview);
    // The control bar cannot drive a third-party player; keep only the essentials.
    $('#seek').style.pointerEvents = 'none';
    $('#play').disabled = true;
    $('#mute').disabled = true;
    $('#volume').disabled = true;
    $('#speed').disabled = true;
    text(timeLabel, 'Server player');
  }

  function ensureHls() {
    if (window.Hls) return Promise.resolve(window.Hls);
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/hls-1.6.16.min.js';
      script.onload = () => (window.Hls ? resolve(window.Hls) : reject(new Error('hls.js unavailable')));
      script.onerror = () => reject(new Error('hls.js unavailable'));
      document.head.append(script);
    });
  }

  function applyQuality() {
    if (!state.hls || !state.hls.levels || !state.hls.levels.length) {
      qualitySelect.hidden = true;
      return;
    }
    const levels = state.hls.levels;
    qualitySelect.replaceChildren();
    const auto = document.createElement('option');
    auto.value = '-1';
    auto.textContent = 'Auto';
    qualitySelect.append(auto);
    levels
      .map((level, index) => ({ index, height: level.height || 0 }))
      .sort((a, b) => b.height - a.height)
      .forEach((level) => {
        const option = document.createElement('option');
        option.value = String(level.index);
        option.textContent = level.height ? `${level.height}p` : `Level ${level.index + 1}`;
        qualitySelect.append(option);
      });
    qualitySelect.value = String(state.hls.currentLevel);
    qualitySelect.hidden = false;
  }

  async function startDirect(server, url) {
    teardown();
    state.mode = 'direct';
    video.hidden = false;
    $('#seek').style.pointerEvents = '';
    $('#play').disabled = false;
    $('#mute').disabled = false;
    $('#volume').disabled = false;
    $('#speed').disabled = false;
    text(modePill, 'Built-in player');
    showSpinner(true);
    hideOverlay();

    const isStream = /\.m3u8(\?|#|$)/i.test(url);
    if (isStream) {
      try {
        const Hls = await ensureHls();
        if (Hls && Hls.isSupported()) {
          const hls = new Hls({ enableWorker: true, lowLatencyMode: false, backBufferLength: 90 });
          state.hls = hls;
          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (!data || !data.fatal) return;
            showSpinner(false);
            const status = Number((data.response && data.response.code) || 0);
            showOverlay(
              'This stream did not start',
              status === 401 || status === 403 || status === 429
                ? 'The host asked for verification and refused the stream. That usually means the library needs a browser check — try another server.'
                : 'The stream could not be decoded in the built-in player. Usually the host does not allow cross-origin playback; the server player on the Servers list will still work.',
              [
                { label: 'Try server player', primary: true, run: () => startEmbed(server) },
                { label: 'Open in browser', run: () => bridge.external(url) },
              ]
            );
          });
          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            showSpinner(false);
            applyQuality();
            attemptPlay();
          });
          hls.attachMedia(video);
          hls.loadSource(url);
        } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
          video.src = url;
          attemptPlay();
        } else {
          showSpinner(false);
          showOverlay('HLS is not available', 'This build cannot decode HLS streams directly.', [
            { label: 'Try server player', primary: true, run: () => startEmbed(server) },
          ]);
        }
      } catch (_) {
        showSpinner(false);
        startEmbed(server);
      }
    } else {
      video.src = url;
      attemptPlay();
    }
  }

  function attemptPlay() {
    const play = video.play();
    if (play && typeof play.catch === 'function') {
      play.catch(() => {
        bigPlay.hidden = false;
      });
    }
  }

  function playServer(index) {
    const payload = state.payload;
    if (!payload) return;
    const servers = payload.servers || [];
    state.serverIndex = Math.max(0, Math.min(servers.length - 1, Number(index) || 0));
    state.server = servers[state.serverIndex] || null;
    state.endedSent = false;

    bridge.referer((state.server && state.server.referer) || '');
    renderServers();
    syncHeader();

    if (!state.server) {
      teardown();
      showOverlay('No servers yet', 'Still searching the libraries for this episode. Servers appear here as soon as they answer.', []);
      return;
    }

    state.resume.intro = serverRange(state.server) || state.savedIntro || null;
    bigPlay.hidden = true;
    skipButton.hidden = true;

    const direct = directUrl(state.server);
    if (direct) startDirect(state.server, direct);
    else startEmbed(state.server);
  }

  function nextEpisodeIndex() {
    const payload = state.payload;
    if (!payload || !Array.isArray(payload.episodes)) return -1;
    return Number(payload.current) + 1 < payload.episodes.length ? Number(payload.current) + 1 : -1;
  }

  function goNext() {
    const payload = state.payload;
    const index = nextEpisodeIndex();
    if (!payload || index < 0) return;
    bridge.choose(index);
  }

  function goPrevious() {
    const payload = state.payload;
    if (!payload) return;
    const index = Number(payload.current) - 1;
    if (index >= 0) bridge.choose(index);
  }

  /* -------------------------------------------------------------- controls */

  function paintProgress() {
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    const current = Number.isFinite(video.currentTime) ? video.currentTime : 0;
    const percent = duration ? Math.min(100, (current / duration) * 100) : 0;
    seekFill.style.width = `${percent}%`;
    seekKnob.style.left = `${percent}%`;
    try {
      if (video.buffered.length && duration) {
        const end = video.buffered.end(video.buffered.length - 1);
        seekBuffer.style.width = `${Math.min(100, (end / duration) * 100)}%`;
      }
    } catch (_) {}
    text(timeLabel, `${time(current)} / ${time(duration)}`);
  }

  function setPlayIcon(playing) {
    playIcon.replaceChildren();
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', playing ? 'M8 5h3v14H8zM13 5h3v14h-3z' : 'M8 5.5v13L19 12z');
    playIcon.append(path);
  }

  function togglePlay() {
    if (state.mode === 'embed') return;
    if (video.paused) {
      attemptPlay();
    } else {
      video.pause();
    }
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen().catch(() => {});
    bridge.state({ fullscreen: !document.fullscreenElement });
  }

  function cycleSpeed() {
    state.speedIndex = (state.speedIndex + 1) % SPEEDS.length;
    const speed = SPEEDS[state.speedIndex];
    video.playbackRate = speed;
    text(speedButton, `${speed}×`);
  }

  function clearProgress() {
    if (!state.resume.key) return;
    bridge.progress({ key: state.resume.key, position: 0, duration: -1 });
  }

  function saveProgress(force) {
    if (state.mode !== 'direct' || !state.resume.key) return;
    const now = Date.now();
    if (!force && now - state.lastProgress < 5000) return;
    state.lastProgress = now;
    const position = Math.round(video.currentTime * 1000);
    const duration = Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : -1;
    if (!Number.isFinite(position) || position < 0) return;
    bridge.progress({
      key: state.resume.key,
      position,
      duration,
      source: state.payload.source,
      showIdentity: state.payload.showIdentity,
      episode: state.payload.episode,
    });
  }

  function showUpNext() {
    const payload = state.payload;
    if (!payload || !state.resume.autoNext) return;
    const index = nextEpisodeIndex();
    if (index < 0) return;
    const next = payload.episodes[index];
    const art = $('#upnext-art');
    if (next && (next.thumbnail || next.image || next.img)) {
      art.style.backgroundImage = `url("${String(next.thumbnail || next.image || next.img).replace(/"/g, '')}")`;
    } else {
      art.style.backgroundImage = '';
    }
    text($('#upnext-title'), (next && next.name) || `Episode ${next && next.number}`);
    let remaining = Math.max(3, Number(state.resume.autoNextSec) || 8);
    const label = () => text($('#upnext-meta'), `Starts in ${remaining}s · ${payload.title || ''}`);
    label();
    upNext.hidden = false;
    clearInterval(state.upNextTimer);
    state.upNextTimer = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        clearInterval(state.upNextTimer);
        goNext();
        return;
      }
      label();
    }, 1000);
  }

  function bindControls() {
    if (state.controlsBound) return;
    state.controlsBound = true;

    $('#play').onclick = togglePlay;
    $('#bigplay').onclick = () => {
      bigPlay.hidden = true;
      attemptPlay();
    };
    video.addEventListener('click', togglePlay);
    video.addEventListener('dblclick', toggleFullscreen);
    video.addEventListener('play', () => {
      setPlayIcon(true);
      bigPlay.hidden = true;
      wake();
    });
    video.addEventListener('pause', () => {
      setPlayIcon(false);
      saveProgress(true);
      wake();
    });
    video.addEventListener('timeupdate', () => {
      paintProgress();
      saveProgress(false);
      checkSkip();
    });
    video.addEventListener('loadedmetadata', () => {
      showSpinner(false);
      if (state.resume.position >= 5000) {
        const target = state.resume.position / 1000;
        if (!Number.isFinite(video.duration) || target < video.duration - 2) {
          try {
            video.currentTime = target;
          } catch (_) {}
        }
      }
      paintProgress();
    });
    video.addEventListener('waiting', () => showSpinner(true));
    video.addEventListener('playing', () => showSpinner(false));
    video.addEventListener('canplay', () => showSpinner(false));
    video.addEventListener('ended', () => {
      showSpinner(false);
      // Finished: drop the resume checkpoint so Continue watching does not jump to the credits.
      clearProgress();
      if (!state.endedSent) {
        state.endedSent = true;
        bridge.ended({ session: state.payload.session, episode: state.payload.episode, number: state.payload.episode });
      }
      showUpNext();
    });
    video.addEventListener('error', () => {
      if (state.mode !== 'direct') return;
      showSpinner(false);
      showOverlay('This stream did not start', 'The host refused the media request. Try another server, or use the server player.', [
        { label: 'Server player', primary: true, run: () => startEmbed(state.server) },
      ]);
    });

    $('#mute').onclick = () => {
      video.muted = !video.muted;
      $('#volume').value = String(video.muted ? 0 : video.volume);
    };
    $('#volume').oninput = (event) => {
      video.volume = Number(event.target.value);
      video.muted = video.volume === 0;
    };
    $('#speed').onclick = cycleSpeed;
    $('#quality').onchange = (event) => {
      if (!state.hls) return;
      state.hls.currentLevel = Number(event.target.value);
    };
    $('#fullscreen').onclick = toggleFullscreen;
    $('#fullscreen-2').onclick = toggleFullscreen;
    $('#pip').onclick = async () => {
      try {
        if (document.pictureInPictureElement) await document.exitPictureInPicture();
        else if (state.mode === 'direct') await video.requestPictureInPicture();
      } catch (_) {}
    };
    $('#next-episode').onclick = goNext;
    $('#prev-episode').onclick = goPrevious;
    $('#next-inline').onclick = goNext;
    $('#back').onclick = () => {
      saveProgress(true);
      if (state.embed) bridge.referer('');
      bridge.close();
    };
    $('#upnext-play').onclick = goNext;
    $('#upnext-cancel').onclick = () => {
      clearInterval(state.upNextTimer);
      upNext.hidden = true;
    };
    skipButton.onclick = skipIntro;

    const seekTo = (clientX) => {
      const rect = seek.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      if (Number.isFinite(video.duration)) {
        video.currentTime = ratio * video.duration;
        paintProgress();
      }
    };
    let dragging = false;
    seek.addEventListener('pointerdown', (event) => {
      if (state.mode !== 'direct') return;
      dragging = true;
      seek.setPointerCapture(event.pointerId);
      seekTo(event.clientX);
    });
    seek.addEventListener('pointermove', (event) => {
      const rect = seek.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
      if (Number.isFinite(video.duration)) {
        const seconds = ratio * video.duration;
        text(seekTip, time(seconds));
        seekTip.style.left = `${ratio * 100}%`;
      }
      if (dragging) seekTo(event.clientX);
    });
    seek.addEventListener('pointerup', (event) => {
      dragging = false;
      try {
        seek.releasePointerCapture(event.pointerId);
      } catch (_) {}
    });

    document.addEventListener('keydown', (event) => {
      if (event.target && /input|select|textarea/i.test(event.target.tagName)) return;
      const key = event.key.toLowerCase();
      if (event.ctrlKey || event.metaKey) return;
      if (key === ' ') {
        event.preventDefault();
        togglePlay();
      } else if (key === 'arrowright') {
        video.currentTime = Math.min((video.duration || 0) - 1, video.currentTime + 10);
      } else if (key === 'arrowleft') {
        video.currentTime = Math.max(0, video.currentTime - 10);
      } else if (key === 'arrowup') {
        video.volume = Math.min(1, video.volume + 0.05);
        $('#volume').value = String(video.volume);
      } else if (key === 'arrowdown') {
        video.volume = Math.max(0, video.volume - 0.05);
        $('#volume').value = String(video.volume);
      } else if (key === 'f') {
        toggleFullscreen();
      } else if (key === 'm') {
        video.muted = !video.muted;
      } else if (key === 'n') {
        goNext();
      } else if (key === 'p') {
        goPrevious();
      } else if (key === 's') {
        skipIntro();
      } else if (key === 'escape') {
        if (!document.fullscreenElement) bridge.close();
      }
      wake();
    });

    document.addEventListener('fullscreenchange', () => {
      bridge.state({ fullscreen: Boolean(document.fullscreenElement) });
    });

    surface.addEventListener('mousemove', wake);
    surface.addEventListener('mouseleave', () => surface.classList.add('idle'));
  }

  function skipIntro() {
    const range = state.resume.intro;
    if (range && Number.isFinite(video.currentTime) && video.currentTime >= range.start - 1) {
      video.currentTime = Math.min(range.end, Number.isFinite(video.duration) ? video.duration : range.end);
    }
    skipButton.hidden = true;
  }

  function checkSkip() {
    const range = state.resume.intro;
    if (!isIntroRange(range)) {
      skipButton.hidden = true;
      return;
    }
    const inside = video.currentTime >= range.start && video.currentTime < range.end - 1;
    skipButton.hidden = !inside || video.paused;
    if (inside && window.localStorage.getItem('kuro-skip-intro') === '1') skipIntro();
  }

  function wake() {
    surface.classList.remove('idle');
    clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => {
      if (!video.paused) surface.classList.add('idle');
    }, 2600);
  }

  /* ------------------------------------------------------------ main flow */

  function load(data) {
    const payload = data && data.payload;
    if (!payload) return;
    teardown();
    state.payload = payload;
    state.resume = Object.assign({ key: '', position: 0, intro: null, autoNext: true, autoNextSec: 8 }, data.resume || {});
    state.savedIntro = state.resume.intro || null;
    state.lastProgress = 0;
    state.speedIndex = 0;
    video.playbackRate = 1;
    text(speedButton, '1×');
    bindControls();
    renderServers();
    renderEpisodes();
    syncHeader();
    playServer(Number.isInteger(data.serverIndex) ? data.serverIndex : Number(payload.index) || 0);
  }

  bridge.onPayload(load);

  bridge.onServers((data) => {
    if (!state.payload || !data) return;
    if (data.session !== state.payload.session) return;
    let parsed;
    try {
      parsed = JSON.parse(data.payload);
    } catch (_) {
      return;
    }
    if (!parsed || !Array.isArray(parsed.servers)) return;
    const known = new Set((state.payload.servers || []).map((server) => `${server.url}|${server.lang}`));
    for (const server of parsed.servers) {
      if (!server || typeof server.url !== 'string' || !/^https:\/\//.test(server.url)) continue;
      const key = `${server.url}|${server.lang}`;
      if (known.has(key)) continue;
      known.add(key);
      state.payload.servers.push(server);
    }
    renderServers();
  });

  bridge.onCommand((data) => {
    if (!data) return;
    if (data.command === 'next') goNext();
    else if (data.command === 'previous') goPrevious();
    else if (data.command === 'pip') $('#pip').click();
    else if (data.command === 'pause') video.pause();
  });

  bridge.onEmbedFailed((message) => {
    showSpinner(false);
    state.mode = 'none';
    showOverlay(
      'This server did not load',
      String(message || 'The third-party player could not open inside Kuro.'),
      [
        { label: 'Retry', primary: true, run: () => playServer(state.serverIndex) },
        { label: 'Open in browser', run: () => bridge.external(state.server ? state.server.url : '') },
      ]
    );
  });

  window.addEventListener('beforeunload', () => {
    saveProgress(true);
    if (nativeEmbed) { try { bridge.embedClose(); } catch (_) {} }
  });

  bridge.ready();
  if (isNativeShell) {
    /* The Rust shell injects a second view over the player for server embeds and
     * hides the library chrome underneath it; nothing else differs here. */
    document.documentElement.setAttribute('data-kuro-shell', 'rust');
  }
  showSpinner(true);
  text(overlayTitle, 'Waiting for the episode…');
  showOverlay('Waiting for the episode…', 'The library is still resolving servers for this episode.', []);

  /* Browser preview only (devserver.js): the library stashes the payload locally
   * before opening the tab. The native shell and Electron both hand it over. */
  if (!isElectron && !isNativeShell) {
    setTimeout(() => {
      if (state.payload) return;
      try {
        const raw = window.localStorage.getItem('kuro-preview-play');
        if (!raw) return;
        const data = JSON.parse(raw);
        if (data && data.payload) load(data);
      } catch (_) {}
    }, 120);
  }
})();
