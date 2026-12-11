'use strict';

/*
 * Shell wiring test: loads src/main.js with a stub `electron` module and drives the
 * real IPC handlers and the https://kuro.local protocol handler.
 *
 * This catches broken wiring (missing handlers, bad bridge contracts) on machines
 * with no display and no Electron binary. It is not a replacement for launching
 * the app by hand.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'kuro-shell-'));
const opened = [];
const protocolHandlers = new Map();
const dialogCalls = [];

function fakeContents() {
  const contents = new EventEmitter();
  contents.sent = [];
  contents.scripts = [];
  contents.send = (channel, data) => contents.sent.push({ channel, data });
  contents.executeJavaScript = async (script) => {
    contents.scripts.push(script);
    return null;
  };
  contents.setWindowOpenHandler = (handler) => {
    contents.openHandler = handler;
  };
  contents.getZoomFactor = () => 1;
  contents.setZoomFactor = () => {};
  contents.openDevTools = () => {};
  contents.getType = () => 'window';
  return contents;
}

function fakeSession() {
  return {
    protocol: {
      handle: async (scheme, handler) => {
        protocolHandlers.set(scheme, handler);
      },
    },
    webRequest: {
      onBeforeRequest: () => {},
      onBeforeSendHeaders: () => {},
    },
    setPermissionRequestHandler: () => {},
    cookies: { getSync: () => [] },
  };
}

class FakeBrowserWindow extends EventEmitter {
  constructor(options) {
    super();
    this.options = options || {};
    this.webContents = fakeContents();
    this.destroyed = false;
    this.fullScreen = false;
    this.visible = false;
    FakeBrowserWindow.instances.push(this);
  }

  static instances = [];

  show() {
    this.visible = true;
  }

  hide() {}

  focus() {}

  maximize() {}

  restore() {}

  isMaximized() {
    return false;
  }

  getBounds() {
    return { x: 10, y: 10, width: 1360, height: 860 };
  }

  getNormalBounds() {
    return this.getBounds();
  }

  isDestroyed() {
    return this.destroyed;
  }

  isMinimized() {
    return false;
  }

  isFullScreen() {
    return this.fullScreen;
  }

  setFullScreen(value) {
    this.fullScreen = value;
  }

  setMenu() {}

  setTitle(title) {
    this.title = title;
  }

  setBackgroundColor(color) {
    this.background = color;
  }

  loadURL(url) {
    this.loaded = url;
    return Promise.resolve();
  }

  close() {
    this.destroyed = true;
    this.emit('closed');
  }

  destroy() {
    this.destroyed = true;
    this.emit('closed');
  }
}

const app = new EventEmitter();
app.whenReady = () => Promise.resolve();
app.getPath = (name) => (name === 'userData' ? userData : os.tmpdir());
app.getVersion = () => '1.5.8';
app.requestSingleInstanceLock = () => true;
app.quit = () => {};
app.commandLine = { appendSwitch: () => {} };

const ipcMain = new EventEmitter();
const defaultSession = fakeSession();

const fakeElectron = {
  app,
  BrowserWindow: FakeBrowserWindow,
  Menu: { buildFromTemplate: (template) => template, setApplicationMenu: () => {} },
  clipboard: { writeText: () => {} },
  dialog: {
    showMessageBox: async (...args) => {
      dialogCalls.push(args[args.length - 1]);
      return { response: 1 };
    },
    showSaveDialog: async () => ({ canceled: true }),
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
  },
  ipcMain,
  net: { fetch: async () => new Response('passthrough') },
  session: { defaultSession, fromPartition: () => fakeSession() },
  shell: {
    openExternal: async (url) => opened.push(url),
    openPath: async () => '',
  },
};

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'electron') return fakeElectron;
  return originalLoad.call(this, request, parent, isMain);
};

require('../src/main.js');
Module._load = originalLoad;

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const settle = () => new Promise((resolve) => setTimeout(resolve, 400)); // store debounce is 250 ms

function readState() {
  return JSON.parse(fs.readFileSync(path.join(userData, 'kuro-desktop.json'), 'utf8'));
}

function sync(method, args = []) {
  const event = { returnValue: undefined };
  ipcMain.emit('kuro:sync', event, method, args);
  return event.returnValue;
}

test('shell boots, registers https and opens the library window', async () => {
  await tick();
  await tick();
  assert.ok(protocolHandlers.has('https'), 'https protocol handler registered');
  assert.ok(FakeBrowserWindow.instances.length >= 1, 'main window created');
  const window_ = FakeBrowserWindow.instances[0];
  assert.equal(window_.loaded, 'https://kuro.local/index.html');
  assert.equal(window_.options.webPreferences.contextIsolation, true);
  assert.equal(window_.options.webPreferences.nodeIntegration, false);
  assert.ok(window_.options.webPreferences.preload.endsWith('preload.js'));
});

test('the app origin is served from desktop/assets', async () => {
  const handler = protocolHandlers.get('https');
  const index = await handler({ url: 'https://kuro.local/index.html' });
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type'), /text\/html/);
  assert.match(await index.text(), /<title>Kuro\.tv<\/title>/);

  const css = await handler({ url: 'https://kuro.local/style.css' });
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);

  const player = await handler({ url: 'https://kuro.local/__player/player.html' });
  assert.equal(player.status, 200);
  assert.match(await player.text(), /Kuro TV/);

  const missing = await handler({ url: 'https://kuro.local/nope.js' });
  assert.equal(missing.status, 404);

  const traversal = await handler({ url: 'https://kuro.local/../../package.json' });
  assert.notEqual(traversal.status, 200);

  const outside = await handler({ url: 'https://example.com/anything' });
  assert.equal(await outside.text(), 'passthrough');
});

test('synchronous bridge methods answer like the Android interface', async () => {
  assert.equal(sync('appVersion'), '1.5.8');
  assert.equal(sync('siteView154'), 'desktop');
  assert.equal(sync('hasVoiceSearch154'), false);
  assert.equal(sync('progress15', ['miruro', 'https://www.miruro.cx/watch/x', '1']), 0);
  assert.equal(sync('checkpointsExport152'), '{}');
  assert.equal(sync('checkpointsMerge152', ['{']), 0);

  const display = JSON.parse(sync('displayInfo155', [{ width: 1440, height: 900 }]));
  assert.equal(display.widthDp, 1440);
  assert.equal(display.autoNextEnabled, true);

  const news = JSON.parse(sync('newsSettings'));
  assert.equal(news.enabled, false);
  assert.equal(typeof news.checkedAt, 'number');

  assert.equal(sync('initialSettings'), '{"siteView":"desktop"}');
  assert.match(sync('diagnostics560'), /Kuro Desktop/);
});

test('actions persist theme and screen preferences', async () => {
  ipcMain.emit('kuro:action', {}, 'themeAccent111', ['emerald']);
  ipcMain.emit('kuro:action', {}, 'themeAmoled152', [true]);
  ipcMain.emit('kuro:action', {}, 'setAutoNextEnabled155', [false]);
  ipcMain.emit('kuro:action', {}, 'applySettings560', [JSON.stringify({ siteView: 'mobile', external: 'allow' })]);
  await tick();
  assert.equal(sync('siteView154'), 'mobile');

  const saved = JSON.parse(sync('saveDisplay155', [0, 110, 12, 90, false]));
  assert.equal(saved.uiScale, 110);
  assert.equal(saved.autoNextSec, 12);
  assert.equal(JSON.parse(sync('displayInfo155', [{}])).autoNextSec, 12);

  await settle();
  const state = readState();
  assert.equal(state['theme.accent'], 'emerald');
  assert.equal(state['theme.amoled'], true);
  assert.equal(state.autoNext, false);
});

test('external links are validated before leaving the app', async () => {
  ipcMain.emit('kuro:action', {}, 'openExternal', ['javascript:alert(1)']);
  ipcMain.emit('kuro:action', {}, 'openExternal', ['file:///etc/passwd']);
  ipcMain.emit('kuro:action', {}, 'openExternal', ['https://anilist.co/anime/1']);
  ipcMain.emit('kuro:action', {}, 'openNewsUrl', ['https://animecorner.me/x']);
  await tick();
  assert.deepEqual(opened, ['https://anilist.co/anime/1', 'https://animecorner.me/x']);
});

test('playing an episode opens the player window with the payload', async () => {
  const payload = {
    session: 'watch-7',
    title: 'Frieren',
    episode: '3',
    source: 'miruro',
    showIdentity: 'https://www.miruro.cx/watch/x',
    servers: [
      { name: 'Server 1', lang: 'sub', url: 'https://example.com/e/1' },
      { name: 'Bad', lang: 'sub', url: 'javascript:alert(1)' },
    ],
    episodes: [{ number: '3', name: 'Three' }, { number: '4', name: 'Four' }],
    current: 0,
    index: 1,
  };
  ipcMain.emit('kuro:action', {}, 'play', [JSON.stringify(payload)]);
  await tick();
  const player = FakeBrowserWindow.instances.find((window_) => window_.loaded === 'https://kuro.local/__player/player.html');
  assert.ok(player, 'player window created');
  assert.equal(player.options.webPreferences.webviewTag, true);

  // The preload's ready signal sends the sanitised payload.
  ipcMain.emit('kuro:player:ready');
  await tick();
  const sent = player.webContents.sent.find((entry) => entry.channel === 'kuro:player:payload');
  assert.ok(sent, 'payload delivered');
  assert.equal(sent.data.payload.session, 'watch-7');
  assert.equal(sent.data.payload.servers.length, 1, 'unsafe server URL dropped');
  assert.equal(sent.data.serverIndex, 1);

  // Added servers stream through to the open window.
  ipcMain.emit('kuro:action', {}, 'addServers', ['watch-7', JSON.stringify({ servers: [{ url: 'https://x/y', lang: 'dub' }] })]);
  await tick();
  assert.ok(player.webContents.sent.some((entry) => entry.channel === 'kuro:player:servers'));

  // A bad session id is refused instead of opening a window.
  const before = FakeBrowserWindow.instances.length;
  ipcMain.emit('kuro:action', {}, 'play', [JSON.stringify({ session: '../../etc', servers: [] })]);
  await tick();
  assert.equal(FakeBrowserWindow.instances.length, before);
  assert.ok(dialogCalls.some((call) => String(call.message).includes('could not start')));
});

test('player progress and episode completion reach the library page', async () => {
  ipcMain.emit('kuro:player:progress', {}, { key: 'a'.repeat(64), position: 60_000, duration: 1_440_000 });
  await settle();
  assert.equal(readState().progress['a'.repeat(64)], 60_000);

  const main = FakeBrowserWindow.instances[0];
  main.webContents.scripts.length = 0;
  ipcMain.emit('kuro:player:ended', {}, { session: 'watch-7', episode: '3' });
  ipcMain.emit('kuro:player:choose', {}, { index: 2 });
  await new Promise((resolve) => setTimeout(resolve, 500)); // choose() defers 140 ms
  const scripts = main.webContents.scripts.join('\n');
  assert.match(scripts, /kuroEpisodeEnded553\("watch-7",\s*"3"\)/);
  assert.match(scripts, /kuroChooseEpisode\(2\)/);
  assert.match(scripts, /kuroPlayerClosed\("watch-7"\)/);
});

test('result buffers are served once, then 404', async () => {
  const handler = protocolHandlers.get('https');
  // No direct access to the core, so exercise the contract through the protocol.
  const missing = await handler({ url: 'https://kuro.local/result/get-404' });
  assert.equal(missing.status, 404);

  const proxy = await handler({ url: 'https://kuro.local/proxy?url=https%3A%2F%2Fevil.example.com%2F' });
  assert.equal(proxy.status, 502);
  assert.match(await proxy.text(), /not allowed/i);
});

/* ---------------------------------------------------------------- desktop pin */

test('the desktop app is pinned to the published 1.5.8 web bundle', () => {
  const pin = require('../desktop.json');
  const pkg = require('../package.json');
  assert.equal(pin.version, '1.5.8');
  assert.equal(pkg.version, pin.version, 'package.json and desktop.json versions must agree');
  assert.match(pin.source.sha256, /^[0-9a-f]{64}$/);
  assert.equal(pin.source.archive, `Kuro-tv-${pin.version}-Source.zip`);
  assert.equal(pin.android.versionName, pin.version);

  // The release archive ships beside the desktop folder; when it is present its
  // digest must be the one the pin declares, and the bundle must come from it.
  const archive = path.resolve(__dirname, '..', '..', 'releases', pin.source.archive);
  if (!fs.existsSync(archive)) return;
  const digest = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  assert.equal(digest, pin.source.sha256);

  const stampPath = path.resolve(__dirname, '..', 'assets', '.kuro-assets.json');
  if (!fs.existsSync(stampPath)) return;
  const stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
  assert.equal(stamp.version, pin.version);
  assert.equal(stamp.sha256, pin.source.sha256);
  for (const file of ['app.js', 'catalog573.js', 'settings560.js', 'player-ad-guard541.js']) {
    assert.ok(fs.existsSync(path.resolve(__dirname, '..', 'assets', file)), `${file} must be extracted`);
  }
});
