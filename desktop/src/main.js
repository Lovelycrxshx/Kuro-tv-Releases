'use strict';

/**
 * Kuro TV · desktop shell.
 *
 * The app loads the exact web bundle that ships in the Android APK, but from
 * `https://kuro.local`, and injects the same `window.KuroNative` bridge the
 * WebView provides. Everything that touches the network, the file system, the
 * player window or the operating system happens in this process.
 */

const fs = require('node:fs');
const path = require('node:path');

const {
  app,
  BrowserWindow,
  Menu,
  clipboard,
  dialog,
  ipcMain,
  net,
  session,
  shell,
} = require('electron');

const { Store } = require('./bridge/store');
const { Core, mimeFor } = require('./bridge/core');
const catalog = require('./bridge/catalog');

const APP_ORIGIN = 'https://kuro.local';
const IS_DEV = process.argv.includes('--dev');
const EMBED_PARTITION = 'persist:kuro-embeds';
const ASSETS_DIR = path.join(__dirname, '..', 'assets');
const PLAYER_DIR = path.join(__dirname, 'player');
const SOURCE_REPO = 'Lovelycrxshx/Kuro-tv-Releases';

let mainWindow = null;
let playerWindow = null;
let core = null;
let store = null;
let embedReferer = '';
let adHostsPromise = null;
let quitting = false;

/* ----------------------------------------------------------------- windows */

function windowState() {
  const saved = store.get('window', null) || {};
  const state = {
    width: Math.max(1024, Math.min(4096, Number(saved.width) || 1360)),
    height: Math.max(640, Math.min(2400, Number(saved.height) || 860)),
    x: Number.isFinite(saved.x) ? saved.x : undefined,
    y: Number.isFinite(saved.y) ? saved.y : undefined,
    maximized: saved.maximized === true,
  };
  return state;
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const bounds = mainWindow.isMaximized() ? mainWindow.getNormalBounds() : mainWindow.getBounds();
  store.set('window', {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    maximized: mainWindow.isMaximized(),
  });
}

function backgroundColor() {
  if (core && core.amoled()) return '#000000';
  return '#0b0710';
}

function createMainWindow() {
  const state = windowState();
  mainWindow = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 960,
    minHeight: 620,
    show: false,
    backgroundColor: backgroundColor(),
    title: 'Kuro TV',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webviewTag: false,
      backgroundThrottling: false,
    },
  });

  if (state.maximized) mainWindow.maximize();

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (IS_DEV) mainWindow.webContents.openDevTools({ mode: 'detach' });
  });

  mainWindow.on('resize', debounce(saveWindowState, 400));
  mainWindow.on('move', debounce(saveWindowState, 400));
  mainWindow.on('close', () => {
    saveWindowState();
    if (!quitting && playerWindow && !playerWindow.isDestroyed()) {
      // Closing the library closes the player with it, like leaving the app.
      quitting = true;
      playerWindow.destroy();
      quitting = false;
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith(`${APP_ORIGIN}/`)) return;
    event.preventDefault();
    openExternalSafely(url);
  });

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = String(input.key || '').toLowerCase();
    const control = input.control || input.meta;
    if (key === 'f11') {
      mainWindow.setFullScreen(!mainWindow.isFullScreen());
      event.preventDefault();
    } else if (key === 'f5' || (control && key === 'r')) {
      mainWindow.reload();
      event.preventDefault();
    } else if (control && key === 'f') {
      run(`document.querySelector('#header-search')?.click()`);
      event.preventDefault();
    } else if (control && (key === '+' || key === '=')) {
      setZoom(mainWindow.webContents.getZoomFactor() + 0.1);
      event.preventDefault();
    } else if (control && key === '-') {
      setZoom(mainWindow.webContents.getZoomFactor() - 0.1);
      event.preventDefault();
    } else if (control && key === '0') {
      setZoom(1);
      event.preventDefault();
    }
  });

  let crashReloads = 0;
  mainWindow.webContents.on('render-process-gone', () => {
    // Matches Android's low-RAM WebView recovery, without a reload loop.
    crashReloads += 1;
    if (crashReloads > 3) {
      toast('Kuro TV stopped responding. Close the window and open the app again.');
      return;
    }
    if (!mainWindow.isDestroyed()) mainWindow.reload();
    setTimeout(() => {
      crashReloads = 0;
    }, 60_000);
  });

  // Android calls kuroSyncDesktopSite154() from applyWindowPreferences560() once the
  // page is ready — that is what turns on the widescreen left-rail shell.
  mainWindow.webContents.on('dom-ready', () => {
    const desktop = core.siteView() === 'desktop';
    run(
      `window.kuroSyncDesktopSite154 && window.kuroSyncDesktopSite154(${desktop});` +
        'window.kuroSyncDisplay155 && window.kuroSyncDisplay155()'
    );
  });

  mainWindow.webContents.on('did-finish-load', () => {
    // Android calls this from onPageFinished: restore the last route and scroll.
    run('window.kuroRestoreStartup560 && window.kuroRestoreStartup560()');
  });

  mainWindow.loadURL(`${APP_ORIGIN}/index.html`);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function setZoom(factor) {
  const clamped = Math.max(0.6, Math.min(2, Math.round(factor * 10) / 10));
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.setZoomFactor(clamped);
}

function run(script) {
  if (!mainWindow || mainWindow.isDestroyed()) return Promise.resolve();
  return mainWindow.webContents.executeJavaScript(script, true).catch(() => {});
}

function deliver(id, error) {
  const safeId = String(id || '');
  const safeError = String(error || '');
  run(`window.__nativeResult && window.__nativeResult(${JSON.stringify(safeId)}, ${JSON.stringify(safeError)})`);
}

/* ------------------------------------------------------------------ player */

function parsePayload(raw) {
  if (typeof raw !== 'string' || raw.length > 600_000) throw new Error('Invalid player payload');
  const payload = JSON.parse(raw);
  if (!payload || typeof payload !== 'object') throw new Error('Invalid player payload');
  if (!/^watch-[0-9]{1,12}$/.test(String(payload.session || ''))) throw new Error('Invalid player session');
  if (!Array.isArray(payload.servers)) payload.servers = [];
  payload.servers = payload.servers
    .filter((server) => server && typeof server.url === 'string' && /^https:\/\//.test(server.url))
    .slice(0, 50);
  payload.episodes = Array.isArray(payload.episodes) ? payload.episodes.slice(0, 5000) : [];
  return payload;
}

function playerResumeFor(payload) {
  const fallback = { key: '', position: 0, intro: null, autoNext: true, autoNextSec: 8 };
  try {
    return core.playerResume(String(payload.source || ''), String(payload.showIdentity || ''), String(payload.episode || ''));
  } catch (_) {
    return fallback;
  }
}

function refererFor(server) {
  const code = String((server && server.referer) || '');
  const map = {
    ms: 'https://hianime.ms/',
    dk: 'https://hianime.dk/',
    ani: 'https://aniwaves.ru/',
    'gogo-cv': 'https://gogoanimes.cv/',
    village578: 'https://www.animevillage.org/',
    'aniwaves-tv': 'https://aniwaves.tv/',
    'anikoto-cz': 'https://anikoto.cz/',
    zenkai: 'https://www.zenkaitv.com/',
  };
  return map[code] || '';
}

function openPlayer(rawPayload, index) {
  const payload = parsePayload(rawPayload);
  const serverIndex = Number.isInteger(index) && index >= 0 ? index : Number(payload.index) || 0;
  const server = payload.servers[serverIndex] || payload.servers[0] || null;
  const resume = playerResumeFor(payload);
  embedReferer = refererFor(server);

  if (playerWindow && !playerWindow.isDestroyed()) {
    playerWindow.show();
    playerWindow.focus();
    playerWindow.webContents.send('kuro:player:payload', { payload, serverIndex, resume });
    return;
  }

  playerWindow = new BrowserWindow({
    width: 1280,
    height: 780,
    minWidth: 720,
    minHeight: 420,
    backgroundColor: '#000000',
    title: `${payload.title || 'Kuro TV'} · Episode ${payload.episode || ''}`,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'player-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true,
      backgroundThrottling: false,
    },
  });

  playerWindow.setMenu(null);
  playerWindow.loadURL(`${APP_ORIGIN}/__player/player.html`);

  let sent = false;
  const send = () => {
    if (sent || !playerWindow || playerWindow.isDestroyed()) return;
    sent = true;
    playerWindow.webContents.send('kuro:player:payload', { payload, serverIndex, resume });
  };
  // The player signals when its preload is live; this is only a safety net.
  playerWindow.webContents.once('did-finish-load', () => setTimeout(send, 500));
  ipcMain.removeAllListeners('kuro:player:ready');
  ipcMain.once('kuro:player:ready', send);

  playerWindow.on('closed', () => {
    const session = String((payload && payload.session) || '');
    playerWindow = null;
    embedReferer = '';
    if (session) run(`window.kuroPlayerClosed && window.kuroPlayerClosed(${JSON.stringify(session)})`);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  playerWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = String(input.key || '').toLowerCase();
    if (key === 'f11') {
      playerWindow.setFullScreen(!playerWindow.isFullScreen());
      event.preventDefault();
    } else if (key === 'escape' && playerWindow.isFullScreen()) {
      playerWindow.setFullScreen(false);
      event.preventDefault();
    }
  });
}

function playerCommand(command, value) {
  if (!playerWindow || playerWindow.isDestroyed()) return;
  playerWindow.webContents.send('kuro:player:command', { command, value });
}

/* ---------------------------------------------------------------- embeds */

const AD_PATH_HINTS = [
  /[?&](ad_?id|adunit|ad_?slot|zone_?id|utm_source=popads)=/i,
  /\/ads?[._/-]/i,
  /\/popunder/i,
  /\/adserver/i,
];

async function adHostSet() {
  if (!adHostsPromise) {
    adHostsPromise = (async () => {
      const hosts = new Set();
      try {
        const text = await fs.promises.readFile(path.join(ASSETS_DIR, 'player-ad-hosts541.txt'), 'utf8');
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || line.startsWith('#')) continue;
          const parts = line.split(/\s+/);
          const host = (parts.length > 1 ? parts[1] : parts[0]).toLowerCase();
          if (!host || host.length > 253 || !host.includes('.')) continue;
          hosts.add(host.replace(/^www\./, ''));
          if (hosts.size >= 60_000) break;
        }
      } catch (_) {}
      return hosts;
    })();
  }
  return adHostsPromise;
}

async function setupEmbedSession() {
  const embedSession = session.fromPartition(EMBED_PARTITION);
  const hosts = await adHostSet();

  embedSession.webRequest.onBeforeRequest({ urls: ['*://*/*'] }, (details, callback) => {
    try {
      const url = new URL(details.url);
      const host = url.hostname.toLowerCase().replace(/^www\./, '');
      if (hosts.has(host)) return callback({ cancel: true });
      if (AD_PATH_HINTS.some((pattern) => pattern.test(url.pathname + url.search))) return callback({ cancel: true });
    } catch (_) {}
    callback({});
  });

  embedSession.webRequest.onBeforeSendHeaders({ urls: ['*://*/*'] }, (details, callback) => {
    if (embedReferer) details.requestHeaders.Referer = embedReferer;
    callback({ requestHeaders: details.requestHeaders });
  });

  embedSession.setPermissionRequestHandler((contents, permission, callback) => {
    callback(['fullscreen', 'media', 'clipboard-sanitized-write'].includes(permission));
  });
}

async function injectAdGuard(contents) {
  try {
    const source = await fs.promises.readFile(path.join(ASSETS_DIR, 'player-ad-guard541.js'), 'utf8');
    await contents.executeJavaScript(source, true);
  } catch (_) {}
}

/* --------------------------------------------------------------- protocol */

function fileResponse(file) {
  try {
    const body = fs.readFileSync(file);
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': mimeFor(file),
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      },
    });
  } catch (_) {
    return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });
  }
}

function textResponse(text, status = 200) {
  return new Response(String(text), { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

async function handleAppRequest(request) {
  const url = new URL(request.url);

  if (url.pathname.startsWith('/result/')) {
    const id = url.pathname.slice('/result/'.length);
    const text = core.takeResult(decodeURIComponent(id));
    if (text === null) return textResponse('Missing', 404);
    return textResponse(text);
  }

  if (url.pathname === '/proxy') {
    const target = url.searchParams.get('url') || '';
    try {
      return textResponse(await core.fetchSource(target));
    } catch (error) {
      return textResponse(error.message || 'Proxy error', 502);
    }
  }

  if (url.pathname.startsWith('/__player/')) {
    const file = core.playerAsset(url.pathname.slice('/__player/'.length) || 'player.html');
    return file ? fileResponse(file) : textResponse('Not found', 404);
  }

  const file = core.asset(url.pathname === '/' ? 'index.html' : url.pathname);
  if (file) return fileResponse(file);
  return textResponse('Not found', 404);
}

async function registerProtocol() {
  await session.defaultSession.protocol.handle('https', async (request) => {
    const url = new URL(request.url);
    if (url.hostname === 'kuro.local') {
      try {
        return await handleAppRequest(request);
      } catch (error) {
        return textResponse(error.message || 'Error', 500);
      }
    }
    // Everything else continues to the real internet, unmodified.
    return net.fetch(request, { bypassCustomProtocolHandlers: true });
  });
}

/* ------------------------------------------------------------ native calls */

async function handleAsyncCall(method, args) {
  const [id] = args;
  try {
    if (method === 'get') {
      const [, url] = args;
      const text = await core.fetchSource(url);
      core.remember(id, text);
      deliver(id, '');
      return;
    }
    if (method === 'catalog573') {
      const [, action, payload] = args;
      const text = await catalog.lookup(action, payload);
      core.remember(id, text);
      deliver(id, '');
      return;
    }
    if (method === 'news') {
      const [, mode] = args;
      const data = await core.newsFetch(mode);
      core.remember(id, JSON.stringify(data));
      deliver(id, '');
      return;
    }
    if (method === 'newsMetadata') {
      const [, names] = args;
      const text = await catalog.lookupNews(names);
      core.remember(id, text);
      deliver(id, '');
      return;
    }
    if (method === 'adultMetadata') {
      deliver(id, '18+ classification is not available in the desktop build.');
      return;
    }
    if (method === 'account') {
      // Same shape as MainActivity: the page gets a reply, with the reason it failed.
      deliver(id, 'Accounts need the Android app. Lists and progress stay on this computer.');
      return;
    }
    deliver(id, 'Unsupported request');
  } catch (error) {
    deliver(id, error.message || 'Network error');
  }
}

function handleSync(method, args) {
  switch (method) {
    case 'appVersion':
      return app.getVersion();
    case 'progress15':
      return core.progress(String(args[0] || ''), String(args[1] || ''), String(args[2] || ''));
    case 'displayInfo155':
      return JSON.stringify(core.displayInfo(args[0] || {}));
    case 'saveDisplay155':
      return JSON.stringify(core.saveDisplay(args[0], args[1], args[2], args[3]));
    case 'perfGet154':
      return JSON.stringify(core.perf());
    case 'perfSet154':
      return JSON.stringify(core.setPerf(String(args[0] || '')));
    case 'clearTempCache154':
      return JSON.stringify(core.clearCache());
    case 'siteView154':
      return core.siteView();
    case 'initialSettings':
      return JSON.stringify(core.initialSettings());
    case 'diagnostics560':
      return core.diagnostics();
    case 'newsSettings':
      return JSON.stringify(core.news.status());
    case 'checkpointsExport152':
      return JSON.stringify(core.checkpointsExport());
    case 'checkpointsMerge152':
      return core.checkpointsMerge(String(args[0] || ''));
    case 'hasVoiceSearch154':
      return false;
    default:
      return null;
  }
}

function applyAccent() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.setBackgroundColor(backgroundColor());
  } catch (_) {}
}

async function openExternalSafely(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl));
  } catch (_) {
    return;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
  const settings = core.settings();
  if (settings.external === 'blocked') {
    messageBox({
      type: 'info',
      message: 'External links are blocked',
      detail: 'Settings → External links is set to "Blocked". Change it to open this link.',
      buttons: ['OK'],
    });
    return;
  }
  await shell.openExternal(url.href);
}

function messageBox(options) {
  const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
  return dialog.showMessageBox(parent, options);
}

function toast(message) {
  messageBox({ type: 'info', message, buttons: ['OK'] });
}

async function chooseBackup(mode, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mode === 'export') {
    if (typeof payload !== 'string' || payload.length > 6_000_000) return;
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Save Kuro backup',
      defaultPath: path.join(app.getPath('documents'), 'Kuro-local-backup.json'),
      filters: [{ name: 'JSON backup', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) return;
    try {
      await fs.promises.writeFile(result.filePath, payload, 'utf8');
      toast('Local backup saved. It is not encrypted.');
    } catch (_) {
      toast('Could not write the backup.');
    }
    return;
  }
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Open a Kuro backup',
    properties: ['openFile'],
    filters: [{ name: 'JSON backup', extensions: ['json'] }],
  });
  if (result.canceled || !result.filePaths.length) return;
  try {
    const stat = await fs.promises.stat(result.filePaths[0]);
    if (stat.size > 6_000_000) throw new Error('too large');
    const text = await fs.promises.readFile(result.filePaths[0], 'utf8');
    new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(text, 'utf8'));
    run(`window.kuroBackupLoaded560 && window.kuroBackupLoaded560(${JSON.stringify(text)}, "")`);
  } catch (_) {
    run(`window.kuroBackupLoaded560 && window.kuroBackupLoaded560("", "Could not read this backup. Nothing was changed.")`);
  }
}

async function pickProfileImage(kind) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (kind !== 'avatar' && kind !== 'banner') return;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: kind === 'avatar' ? 'Choose a profile picture' : 'Choose a banner',
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp'] }],
  });
  if (result.canceled || !result.filePaths.length) return;
  try {
    const stat = await fs.promises.stat(result.filePaths[0]);
    if (stat.size > 2_500_000) {
      toast('That image is too large. Choose one under 2.5 MB.');
      return;
    }
    const data = await fs.promises.readFile(result.filePaths[0]);
    const type = mimeFor(result.filePaths[0]).split(';')[0];
    const dataUrl = `data:${type};base64,${data.toString('base64')}`;
    run(`window.kuroImagePicked && window.kuroImagePicked(${JSON.stringify(kind)}, ${JSON.stringify(dataUrl)})`);
  } catch (_) {
    toast('Could not read that image.');
  }
}

async function checkForUpdates() {
  const current = app.getVersion();
  try {
    const response = await fetch(`https://api.github.com/repos/${SOURCE_REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Kuro.tv Desktop' },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const release = await response.json();
    const latest = String(release.tag_name || '').replace(/^v/, '');
    const notes = `${release.name || release.tag_name || ''}\n\n${(release.body || '').slice(0, 600)}`;
    const result = await messageBox({
      type: 'info',
      title: 'Kuro desktop updates',
      message: latest && latest !== current ? `Kuro ${latest} is available` : `Kuro ${current} is up to date`,
      detail:
        (latest && latest !== current
          ? `You are on ${current}. The release page covers the Android APK and the shared source; ` +
            'desktop installers are built from this folder with `npm run dist`.\n\n'
          : 'Desktop builds are not downloaded automatically — install a newer build when you have one.\n\n') +
        notes,
      buttons: ['Open release page', 'Close'],
      defaultId: 1,
      cancelId: 1,
    });
    if (result.response === 0) await shell.openExternal(`https://github.com/${SOURCE_REPO}/releases/latest`);
  } catch (_) {
    toast(`Kuro ${current}. Could not reach GitHub for the latest release.`);
  }
}

async function refreshCacheSize() {
  try {
    const bytes = await session.defaultSession.getCacheSize();
    store.set('cache.bytes', Number(bytes) || 0);
  } catch (_) {}
}

function settingsAction(action) {
  switch (action) {
    case 'cache': {
      const result = core.clearCache();
      session.defaultSession
        .clearCache()
        .then(refreshCacheSize)
        .catch(() => {});
      toast(`Temporary cache cleared (${result.freedMb.toFixed(1)} MB). Accounts, lists and downloads kept.`);
      break;
    }
    case 'downloads':
      messageBox({
        type: 'info',
        message: 'Offline downloads',
        detail:
          'The desktop build streams episodes instead of saving them: Android’s download manager is not part of ' +
          'the shared web bundle. Your lists, history and progress stay on this computer.',
        buttons: ['OK'],
      });
      break;
    case 'developer':
      if (mainWindow) mainWindow.webContents.openDevTools({ mode: 'detach' });
      break;
    case 'licenses':
      messageBox({
        type: 'info',
        message: 'Licences and notices',
        detail:
          'Kuro TV is distributed under GPL-3.0. Third-party notices for hls.js, Chromium, Anime4K and the ad ' +
          'host list ship inside the app assets.',
        buttons: ['Open notices folder', 'Close'],
        defaultId: 1,
        cancelId: 1,
      }).then((result) => {
        if (result.response === 0) shell.openPath(ASSETS_DIR);
      });
      break;
    case 'pip':
      if (playerWindow) playerCommand('pip');
      else toast('Open an episode first — picture-in-picture applies to the player.');
      break;
    case 'reload':
      if (mainWindow) mainWindow.reload();
      break;
    case 'updates572':
    case 'updatesInterval573':
    case 'updatesNetwork573':
    case 'updatesAuto582':
    case 'updatesDelay583':
      checkForUpdates();
      break;
    default:
      break;
  }
}

/* -------------------------------------------------------------------- menu */

function buildMenu() {
  const template = [
    ...(process.platform === 'darwin'
      ? [
          {
            label: 'Kuro TV',
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { label: 'Check for updates…', click: checkForUpdates },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [
        { label: 'Home', accelerator: 'CmdOrCtrl+1', click: () => run(`document.querySelector('.kuro-dock [data-nav="home"]')?.click()`) },
        { label: 'My Lists', accelerator: 'CmdOrCtrl+2', click: () => run(`document.querySelector('.kuro-dock [data-nav="library"]')?.click()`) },
        { label: 'Browse', accelerator: 'CmdOrCtrl+3', click: () => run(`document.querySelector('.kuro-dock [data-nav="search"]')?.click()`) },
        { label: 'Simulcasts', accelerator: 'CmdOrCtrl+4', click: () => run(`document.querySelector('.kuro-dock [data-nav="simulcasts"]')?.click()`) },
        { label: 'Account', accelerator: 'CmdOrCtrl+5', click: () => run(`document.querySelector('.kuro-dock [data-nav="profile"]')?.click()`) },
        { type: 'separator' },
        { label: 'Anime updates', accelerator: 'CmdOrCtrl+N', click: () => run(`window.kuroNewsOpen && window.kuroNewsOpen()`) },
        { label: 'Seasonal catalogue', click: () => run(`window.kuroSeason573 && window.kuroSeason573()`) },
        { label: 'Release calendar', click: () => run(`window.kuroCalendar573 && window.kuroCalendar573()`) },
        { type: 'separator' },
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => mainWindow && mainWindow.reload() },
        { type: 'separator' },
        process.platform === 'darwin' ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Playback',
      submenu: [
        { label: 'Picture-in-picture', click: () => settingsAction('pip') },
        { label: 'Focus player', click: () => playerWindow && playerWindow.focus() },
        { type: 'separator' },
        { label: 'Next episode', accelerator: 'CmdOrCtrl+Right', click: () => playerCommand('next') },
        { label: 'Previous episode', accelerator: 'CmdOrCtrl+Left', click: () => playerCommand('previous') },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { type: 'separator' },
        { role: 'toggleDevTools' },
      ],
    },
    {
      role: 'help',
      submenu: [
        { label: 'Kuro on GitHub', click: () => shell.openExternal(`https://github.com/${SOURCE_REPO}`) },
        { label: 'Release notes', click: () => shell.openExternal(`https://github.com/${SOURCE_REPO}/releases`) },
        { type: 'separator' },
        { label: 'Check for updates…', click: checkForUpdates },
        {
          label: 'About Kuro TV',
          click: () =>
            messageBox({
              type: 'info',
              message: `Kuro TV ${app.getVersion()} · desktop`,
              detail:
                'An open-source media client. Kuro is only a front-end: it does not host or control any media ' +
                'content, and every catalogue and stream request is made by this app on your behalf.\n\n' +
                'GPL-3.0 · built from the same web bundle as the Android release.',
              buttons: ['OK'],
            }),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ------------------------------------------------------------------- setup */

function debounce(fn, wait) {
  let timer = null;
  return (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, wait);
  };
}

function applyDohSwitch() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'kuro-desktop.json'), 'utf8'));
    const mode = data && data.perf && data.perf.dohMode;
    if (mode === 'always') {
      app.commandLine.appendSwitch('dns-over-https-templates', 'https://cloudflare-dns.com/dns-query');
      app.commandLine.appendSwitch('enable-features', 'DnsOverHttps,EncryptedClientHello');
    }
  } catch (_) {}
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  applyDohSwitch();

  app.whenReady().then(async () => {
    store = new Store(path.join(app.getPath('userData'), 'kuro-desktop.json'));
    core = new Core({
      assetsDir: ASSETS_DIR,
      playerDir: PLAYER_DIR,
      store,
      version: app.getVersion(),
      platform: `${process.platform} ${process.arch}`,
      cookieProvider: () => {
        try {
          const cookies = session.defaultSession.cookies.getSync({ domain: '.miruro.cx' });
          return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
        } catch (_) {
          return '';
        }
      },
      onAccent: applyAccent,
    });

    await registerProtocol();
    await setupEmbedSession();
    buildMenu();
    createMainWindow();
    refreshCacheSize();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });
  });

  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() === 'webview') {
      contents.setWindowOpenHandler(({ url }) => {
        openExternalSafely(url);
        return { action: 'deny' };
      });
      contents.on('dom-ready', () => injectAdGuard(contents));
      contents.on('did-navigate', () => injectAdGuard(contents));
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    quitting = true;
    if (store) store.flush();
  });
}

/* --------------------------------------------------------------------- IPC */

ipcMain.on('kuro:sync', (event, method, args) => {
  let value = null;
  try {
    value = handleSync(String(method), Array.isArray(args) ? args : []);
  } catch (error) {
    value = null;
  }
  event.returnValue = value;
});

ipcMain.on('kuro:call', (_event, method, args) => {
  handleAsyncCall(String(method), Array.isArray(args) ? args : []);
});

ipcMain.on('kuro:action', (_event, method, rawArgs) => {
  const args = Array.isArray(rawArgs) ? rawArgs : [];
  const name = String(method);
  switch (name) {
    case 'themeAccent111':
      core.setAccent(String(args[0] || ''));
      break;
    case 'themeAmoled152':
      core.setAmoled(args[0] === true);
      break;
    case 'applySettings560':
      core.applySettings(String(args[0] || ''));
      break;
    case 'dismissEntry15':
      break;
    case 'setDiscordRpcEnabled563':
      break;
    case 'discordAction564':
      toast('Discord Rich Presence needs the Discord SDK that ships in the Android build.');
      break;
    case 'settingsAction560':
      settingsAction(String(args[0] || ''));
      break;
    case 'setAutoNextEnabled155':
      core.setAutoNext(args[0] === true);
      break;
    case 'previewAutoNext155':
      messageBox({
        type: 'info',
        message: 'Auto-play next is on',
        detail:
          'When an episode ends, the player shows an Up Next card and counts down. Change the delay in ' +
          'Settings → Display & auto-play next.',
        buttons: ['OK'],
      });
      break;
    case 'openDisplayDialog155':
      messageBox({
        type: 'info',
        message: 'Display & UI size',
        detail:
          'Windows handles the resolution, so only UI size, the auto-next delay and the Up Next card scale ' +
          'apply on desktop. They live in Settings → Display & auto-play next.',
        buttons: ['OK'],
      });
      break;
    case 'updateButton15':
      checkForUpdates();
      break;
    case 'news':
      break;
    case 'setNewsAlerts':
      core.news.setEnabled(false);
      messageBox({
        type: 'info',
        message: 'Phone alerts are an Android feature',
        detail: 'The desktop build shows anime updates in-app (Ctrl+N). Nothing is scheduled in the background.',
        buttons: ['OK'],
      });
      break;
    case 'openNewsUrl':
      openExternalSafely(args[0]);
      break;
    case 'backupFile560':
      chooseBackup(String(args[0] || ''), args[1]);
      break;
    case 'pickProfileImage155':
      pickProfileImage(String(args[0] || ''));
      break;
    case 'profileArt581':
    case 'profileHeader560':
    case 'forgetDeadHosts610':
    case 'watchMenuNavigate560':
    case 'watchSearchClosed':
    case 'watchSearchSelected':
    case 'watchAccountClosed':
    case 'watchNewsClosed':
      break;
    case 'copyAccountRedirect':
      clipboard.writeText('');
      toast('Account setup redirects are not needed on desktop.');
      break;
    case 'openAccountHelp': {
      const kind = String(args[0] || '');
      const address =
        kind === 'discord'
          ? 'https://discord.com/developers/applications'
          : kind === 'mal'
            ? 'https://myanimelist.net/apiconfig'
            : kind === 'anilist'
              ? 'https://anilist.co/settings/developer'
              : '';
      if (address) openExternalSafely(address);
      break;
    }
    case 'openExternalSource': {
      const code = String(args[0] || '');
      const targets = {
        anicult: 'https://anicult.vercel.app/',
        aniraku: 'https://www.aniraku.tech/',
        justanime: 'https://justanime.to/',
        paradise: 'https://www.animeparadise.moe/',
      };
      if (targets[code]) openExternalSafely(targets[code]);
      break;
    }
    case 'openAnirakuTitle': {
      const id = String(args[0] || '');
      if (/^[0-9]{1,8}$/.test(id)) openExternalSafely(`https://www.aniraku.tech/anime/${id}`);
      break;
    }
    case 'openLibrary11Episode': {
      const id = String(args[0] || '');
      const episode = String(args[1] || '');
      if (/^[A-Za-z0-9_-]{1,80}$/.test(id) && /^[0-9]{1,4}$/.test(episode)) {
        openExternalSafely(`https://www.miruro.cx/watch/${id}?ep=${Number(episode)}`);
      }
      break;
    }
    case 'openLibrary12Episode': {
      const id = String(args[0] || '');
      const episode = String(args[1] || '');
      if (/^[0-9]{1,8}$/.test(id) && /^[0-9]{1,4}$/.test(episode)) {
        openExternalSafely(`https://kitsunee.moe/anime/watch?anime=${id}&ep=${Number(episode)}`);
      }
      break;
    }
    case 'verifyLibrary11':
      openVerificationWindow();
      break;
    case 'voiceSearch154':
      toast('Voice search needs Android’s speech recogniser. Use the search field on desktop.');
      break;
    case 'play':
      try {
        openPlayer(String(args[0] || ''), undefined);
      } catch (error) {
        toast(`The player could not start: ${error.message}`);
      }
      break;
    case 'addServers':
      if (playerWindow && !playerWindow.isDestroyed()) {
        playerWindow.webContents.send('kuro:player:servers', {
          session: String(args[0] || ''),
          payload: String(args[1] || ''),
        });
      }
      break;
    case 'openExternal':
      openExternalSafely(args[0]);
      break;
    case 'focusPlayer':
      if (playerWindow && !playerWindow.isDestroyed()) playerWindow.focus();
      break;
    default:
      break;
  }
});

/* ------------------------------------------------------------- player IPC */

ipcMain.on('kuro:player:progress', (_event, data) => {
  if (!data || typeof data !== 'object') return;
  core.saveProgress(String(data.key || ''), Number(data.position) || 0, Number(data.duration) || 0);
});

ipcMain.on('kuro:player:intro', (_event, data) => {
  if (!data || typeof data !== 'object') return;
  core.setRange('intro', String(data.source || ''), String(data.showIdentity || ''), String(data.episode || ''), data.start, data.end);
});

ipcMain.on('kuro:player:outro', (_event, data) => {
  if (!data || typeof data !== 'object') return;
  core.setRange('outro', String(data.source || ''), String(data.showIdentity || ''), String(data.episode || ''), data.start, data.end);
});

ipcMain.on('kuro:player:ended', (_event, data) => {
  if (!data || typeof data !== 'object') return;
  const session = String(data.session || '');
  const episode = String(data.episode || '');
  if (/^watch-[0-9]{1,12}$/.test(session) && /^[0-9]{1,4}(\.[0-9]{1,3})?$/.test(episode)) {
    run(`window.kuroEpisodeEnded553 && window.kuroEpisodeEnded553(${JSON.stringify(session)}, ${JSON.stringify(episode)})`);
  }
});

ipcMain.on('kuro:player:choose', (_event, data) => {
  if (!data || typeof data !== 'object') return;
  const index = Number(data.index);
  if (!Number.isInteger(index) || index < 0 || index > 5000) return;
  // Closing the window runs kuroPlayerClosed through the 'closed' handler.
  if (playerWindow && !playerWindow.isDestroyed()) playerWindow.close();
  setTimeout(() => run(`window.kuroChooseEpisode && window.kuroChooseEpisode(${index})`), 140);
});

ipcMain.on('kuro:player:close', () => {
  if (playerWindow && !playerWindow.isDestroyed()) playerWindow.close();
});

ipcMain.on('kuro:player:referer', (_event, code) => {
  embedReferer = refererFor({ referer: String(code || '') });
});

ipcMain.on('kuro:player:external', (_event, url) => {
  openExternalSafely(url);
});

ipcMain.on('kuro:player:title', (_event, title) => {
  if (playerWindow && !playerWindow.isDestroyed() && typeof title === 'string') {
    playerWindow.setTitle(title.slice(0, 160));
  }
});

ipcMain.on('kuro:player:state', (_event, state) => {
  if (!state || typeof state !== 'object') return;
  if (state.fullscreen === true && playerWindow && !playerWindow.isFullScreen()) playerWindow.setFullScreen(true);
  if (state.fullscreen === false && playerWindow && playerWindow.isFullScreen()) playerWindow.setFullScreen(false);
});

/* ------------------------------------------------- verify Library 11 (DoH) */

function openVerificationWindow() {
  const window_ = new BrowserWindow({
    width: 980,
    height: 760,
    parent: mainWindow,
    modal: false,
    title: 'Verify Library 11',
    backgroundColor: '#0b0710',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
    autoHideMenuBar: true,
  });
  window_.loadURL('https://www.miruro.cx/').catch(() => {});
  window_.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url);
    return { action: 'deny' };
  });
  window_.webContents.once('did-finish-load', () => {
    window_.setTitle('Verify Library 11 · complete the check, then close this window');
  });
}
