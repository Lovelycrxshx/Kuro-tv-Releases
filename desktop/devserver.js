#!/usr/bin/env node
'use strict';

/*
 * Kuro TV · browser preview server.
 *
 *   npm run web        → http://localhost:4173
 *
 * This is a development convenience, not the desktop app: Electron runs the same
 * web bundle with a preload bridge instead of HTTP endpoints. It exists so the UI
 * can be reviewed (or shown in a hosted preview) without packaging anything.
 */

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('./src/bridge/store');
const { Core, mimeFor } = require('./src/bridge/core');
const catalog = require('./src/bridge/catalog');

const PORT = Number(process.env.PORT) || 4173;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = __dirname;
const ASSETS = path.join(ROOT, 'assets');
const PLAYER = path.join(ROOT, 'src', 'player');
const DEV = path.join(ROOT, 'dev');
const STATE_FILE = process.env.KURO_STATE || path.join(os.tmpdir(), 'kuro-desktop-preview', 'state.json');

if (!fs.existsSync(path.join(ASSETS, 'index.html'))) {
  console.error('[kuro] desktop/assets is missing — run `npm run sync-assets` first.');
  process.exit(1);
}

const store = new Store(STATE_FILE);
const core = new Core({
  assetsDir: ASSETS,
  playerDir: PLAYER,
  store,
  version: '1.5.8-preview',
  platform: 'browser preview',
});

// Injected inside <head> so `window.KuroNative` exists before the bundle boots.
const INJECT = '<script src="/__kuro/state.js"></script><script src="/__kuro/bridge-client.js"></script></head>';

function sendFile(response, file, status = 200) {
  try {
    const body = fs.readFileSync(file);
    response.writeHead(status, {
      'content-type': mimeFor(file),
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    });
    response.end(body);
  } catch (_) {
    sendText(response, 'Not found', 404);
  }
}

function sendText(response, text, status = 200, type = 'text/plain; charset=utf-8') {
  response.writeHead(status, { 'content-type': type, 'cache-control': 'no-cache' });
  response.end(text);
}

function sendJson(response, value, status = 200) {
  sendText(response, JSON.stringify(value), status, 'application/json; charset=utf-8');
}

function readBody(request) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > 8_000_000) {
        request.destroy();
        resolve('');
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', () => resolve(''));
  });
}

function stateScript() {
  const payload = {
    appVersion: '1.5.8-preview',
    display: core.displayInfo({ width: 0, height: 0 }),
    perf: core.perf(),
    siteView: core.siteView(),
    diagnostics: core.diagnostics(),
    newsSettings: core.news.status(),
    checkpoints: core.checkpointsExport(),
    progress: core.progressMap(),
  };
  return `window.__kuroState = ${JSON.stringify(payload)};`;
}

async function handleCall(body) {
  const method = String(body.method || '');
  const args = Array.isArray(body.args) ? body.args : [];
  const id = args[0];
  try {
    if (method === 'get') {
      const text = await core.fetchSource(args[1]);
      core.remember(id, text);
      return {};
    }
    if (method === 'catalog573') {
      const text = await catalog.lookup(args[1], args[2]);
      core.remember(id, text);
      return {};
    }
    if (method === 'news') {
      core.remember(id, JSON.stringify(await core.newsFetch(args[1])));
      return {};
    }
    if (method === 'newsMetadata') {
      core.remember(id, await catalog.lookupNews(args[1]));
      return {};
    }
    if (method === 'adultMetadata') {
      return { error: '18+ classification is not available in the desktop build.' };
    }
    return { error: 'Unsupported request' };
  } catch (error) {
    return { error: error.message || 'Network error' };
  }
}

function handleAction(body) {
  const method = String(body.method || '');
  const args = Array.isArray(body.args) ? body.args : [];
  if (method === 'themeAccent111') core.setAccent(String(args[0] || ''));
  else if (method === 'themeAmoled152') core.setAmoled(args[0] === true);
  else if (method === 'applySettings560') core.applySettings(String(args[0] || ''));
  else if (method === 'setAutoNextEnabled155') core.setAutoNext(args[0] === true);
  else if (method === 'saveDisplay155') core.saveDisplay(args[0], args[1], args[2], args[3]);
  else if (method === 'perfSet154') core.setPerf(String(args[0] || ''));
  return {};
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);

  if (request.method === 'POST') {
    const raw = await readBody(request);
    let body = {};
    try {
      body = JSON.parse(raw || '{}');
    } catch (_) {}
    if (pathname === '/__kuro/call') return sendJson(response, await handleCall(body));
    if (pathname === '/__kuro/action') return sendJson(response, handleAction(body));
    if (pathname === '/__kuro/progress') {
      const key = core.progressKey(String(body.source || ''), String(body.showIdentity || ''), String(body.episode || ''));
      core.saveProgress(key, Number(body.position) || 0, Number(body.duration) || -1);
      return sendJson(response, { ok: true });
    }
    return sendJson(response, { error: 'Unknown endpoint' }, 404);
  }

  if (pathname === '/__kuro/state.js') {
    response.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache' });
    return response.end(stateScript());
  }

  if (pathname === '/__kuro/bridge-client.js') {
    return sendFile(response, path.join(DEV, 'bridge-client.js'));
  }

  if (pathname.startsWith('/result/')) {
    const text = core.takeResult(pathname.slice('/result/'.length));
    return sendText(response, text === null ? 'Missing' : text, text === null ? 404 : 200);
  }

  if (pathname === '/proxy') {
    try {
      return sendText(response, await core.fetchSource(url.searchParams.get('url') || ''));
    } catch (error) {
      return sendText(response, error.message || 'Proxy error', 502);
    }
  }

  if (pathname.startsWith('/__player/')) {
    const file = core.playerAsset(pathname.slice('/__player/'.length) || 'player.html');
    return file ? sendFile(response, file) : sendText(response, 'Not found', 404);
  }

  const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = core.asset(relative);
  if (!file) return sendText(response, 'Not found', 404);

  if (file.endsWith('index.html')) {
    const html = fs.readFileSync(file, 'utf8').replace('</head>', INJECT);
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    return response.end(html);
  }
  return sendFile(response, file);
});

server.listen(PORT, HOST, () => {
  console.log(`[kuro] preview on http://localhost:${PORT} (state: ${STATE_FILE})`);
  console.log('[kuro] this is the browser preview — `npm start` opens the real Electron shell');
});

process.on('SIGTERM', () => {
  store.flush();
  server.close(() => process.exit(0));
});
