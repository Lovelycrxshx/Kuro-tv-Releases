'use strict';

/*
 * Bridge tests — no Electron and no network required.
 *   node --test desktop/test
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { Store } = require('../src/bridge/store');
const { Core } = require('../src/bridge/core');
const catalog = require('../src/bridge/catalog');
const net = require('../src/bridge/net');
const { parseFeed, safeLink, safeImage, plain } = require('../src/bridge/news');

function tempCore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kuro-test-'));
  const store = new Store(path.join(dir, 'state.json'));
  const core = new Core({ assetsDir: path.join(__dirname, '..', 'assets'), playerDir: path.join(__dirname, '..', 'src', 'player'), store });
  return { core, store, dir };
}

test('source URLs follow the same allow-list as the Android bridge', () => {
  assert.equal(net.validateSourceUrl('https://www.miruro.cx/watch/abc?ep=1').hostname, 'www.miruro.cx');
  assert.throws(() => net.validateSourceUrl('http://www.miruro.cx/'), /not allowed|Invalid/i);
  assert.throws(() => net.validateSourceUrl('https://evil.example.com/'), /not allowed/);
  assert.throws(() => net.validateSourceUrl('https://www.miruro.cx:8443/'), /not allowed/);
  assert.throws(() => net.validateSourceUrl('https://user:pass@www.miruro.cx/'), /not allowed/);
  assert.throws(() => net.validateSourceUrl('https://api.animeparadise.moe/other'), /path/);
  assert.equal(net.validateSourceUrl('https://kitsunee.moe/api/episodes/anikoto/12').hostname, 'kitsunee.moe');
});

test('catalogue queries match the native action contract', () => {
  const season = catalog.buildRequest('season', JSON.stringify({ year: 2024, season: 'FALL', page: 2 }));
  assert.match(season.query, /media\(type:ANIME,seasonYear:\$year/);
  assert.deepEqual(season.variables, { year: 2024, season: 'FALL', page: 2 });

  const detail = catalog.buildRequest('detail154', JSON.stringify({ search: 'Frieren' }));
  assert.deepEqual(detail.variables, { search: 'Frieren' });
  assert.match(detail.query, /isAdult:false/);

  const mal = catalog.buildRequest('related', JSON.stringify({ provider: 'mal', id: 52991 }));
  assert.equal(mal.variables.id, 52991);
  assert.match(mal.query, /Media\(idMal:\$id/);

  assert.throws(() => catalog.buildRequest('season', JSON.stringify({ year: 1800, season: 'FALL', page: 1 })));
  assert.throws(() => catalog.buildRequest('season', 'x'.repeat(400)));
  assert.throws(() => catalog.buildRequest('nope', '{}'));

  const batch = catalog.buildRequest('metaBatch154', JSON.stringify({ titles: ['Frieren', 'Dandadan'] }));
  assert.deepEqual(batch.variables, { q0: 'Frieren', q1: 'Dandadan' });
  assert.match(batch.query, /m1:Media\(search:\$q1/);
});

test('progress keys, checkpoints and ranges behave like KuroPlayback561', () => {
  const { core } = tempCore();
  const source = 'miruro';
  const show = 'https://www.miruro.cx/watch/abc';
  const key = core.progressKey(source, show, '3');
  const expected = crypto.createHash('sha256').update(`${source}\n${show}\n3`, 'utf8').digest('hex');
  assert.equal(key, expected);
  assert.equal(core.progressKey('bad source!', show, '3'), '');
  assert.equal(core.progressKey(source, show, 'three'), '');

  assert.equal(core.progress(source, show, '3'), 0);
  core.saveProgress(key, 60_000, 1_440_000);
  assert.equal(core.progress(source, show, '3'), 60_000);

  // A rewind to the start clears the checkpoint (native behaviour).
  core.saveProgress(key, 1_000, 1_440_000);
  assert.equal(core.progress(source, show, '3'), 0);

  core.saveProgress(key, 90_000, 1_440_000);
  assert.equal(core.setRange('intro', source, show, '3', 12, 92), true);
  assert.deepEqual(core.introRange(source, show, '3'), { start: 12, end: 92 });

  const exported = core.checkpointsExport();
  assert.equal(exported[key], 90_000);
  assert.equal(exported[`intro-start:${key}`], 12_000);

  const fresh = tempCore().core;
  assert.equal(fresh.checkpointsMerge(JSON.stringify(exported)), 3);
  assert.equal(fresh.progress(source, show, '3'), 90_000);
  assert.equal(fresh.checkpointsMerge(JSON.stringify(exported)), 0);
  assert.equal(fresh.checkpointsMerge('{'), 0);
});

test('settings, display and diagnostics stay bounded', () => {
  const { core } = tempCore();
  assert.equal(core.siteView(), 'desktop');
  core.applySettings(JSON.stringify({ siteView: 'mobile', external: 'allow' }));
  assert.equal(core.siteView(), 'mobile');
  core.applySettings('x'.repeat(20_000));
  assert.equal(core.siteView(), 'mobile');

  const saved = core.saveDisplay(0, 999, 99, 999);
  assert.equal(saved.uiScale, 135);
  assert.equal(saved.autoNextSec, 20);
  assert.equal(saved.upNextScale, 125);

  const info = core.displayInfo({ width: 1280, height: 800 });
  assert.equal(info.widthDp, 1280);
  assert.equal(info.autoNextEnabled, true);
  assert.match(core.diagnostics(), /Kuro\.tv/);
});

test('asset resolution refuses traversal', () => {
  const { core } = tempCore();
  assert.ok(core.asset('/index.html'));
  assert.ok(core.playerAsset('player.html'));
  assert.equal(core.asset('/../package.json'), null);
  assert.equal(core.asset('/../../etc/passwd'), null);
  assert.equal(core.playerAsset('../src/main.js'), null);
});

test('bridge results are handed out once', () => {
  const { core } = tempCore();
  core.remember('get-1', 'payload');
  assert.equal(core.takeResult('get-1'), 'payload');
  assert.equal(core.takeResult('get-1'), null);
  assert.equal(core.takeResult('never'), null);
});

test('news parser reads RSS, Atom and filters links', () => {
  const rss = `<?xml version="1.0"?><rss version="2.0"><channel>
    <item><title><![CDATA[New season announced]]></title><link>https://animecorner.me/new-season/</link>
    <description><![CDATA[<p>A <b>big</b> announcement</p>]]></description>
    <pubDate>Mon, 08 Dec 2025 10:00:00 +0000</pubDate>
    <guid>https://animecorner.me/?p=1</guid>
    <media:thumbnail url="https://animecorner.me/img.jpg"/></item>
    <item><title>Bad host</title><link>https://evil.example.com/x</link></item>
  </channel></rss>`;
  const items = parseFeed(rss, { id: 'animecorner', label: 'Anime Corner', kind: 'news' });
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'New season announced');
  assert.equal(items[0].summary, 'A big announcement');
  assert.equal(items[0].image, 'https://animecorner.me/img.jpg');
  assert.ok(items[0].published > 0);
  assert.match(items[0].id, /^animecorner:[0-9a-f]{64}$/);

  const atom = `<feed xmlns="http://www.w3.org/2005/Atom">
    <entry><title>Store update</title><link rel="alternate" href="https://tohoanimationstore.us/blogs/news/x"/>
    <id>tag:1</id><published>2025-12-08T09:00:00Z</published><summary>Something</summary></entry>
  </feed>`;
  const entries = parseFeed(atom, { id: 'toho', label: 'TOHO', kind: 'official' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].url, 'https://tohoanimationstore.us/blogs/news/x');

  assert.throws(() => parseFeed('<html><body/></html>', { id: 'x', label: 'x', kind: 'news' }));
  assert.equal(safeLink('javascript:alert(1)'), '');
  assert.equal(safeImage('http://cdn.myanimelist.net/a.jpg'), '');
  assert.equal(plain('<b>Hi</b> &amp; bye', 40), 'Hi & bye');
});

test('store writes atomically and survives corrupt files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kuro-store-'));
  const file = path.join(dir, 'state.json');
  const store = new Store(file);
  store.set('alpha', 1);
  store.flush();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).alpha, 1);

  fs.writeFileSync(file, '{not json');
  const recovered = new Store(file);
  assert.equal(recovered.get('alpha', null), null);
  assert.ok(fs.readdirSync(dir).some((name) => name.includes('corrupt')));
});

test('compactKitsune keeps only verified AniKoto episodes', () => {
  const payload = {
    providers: {
      anikoto: {
        meta: { title: 'Test', malId: 5 },
        episodes: {
          sub: [
            { id: 'watch/anikoto/9/sub/anikoto-1', number: 1, audio: 'sub', title: 'One' },
            { id: 'watch/anikoto/9/sub/anikoto-2', number: 2, audio: 'dub', title: 'Wrong audio' },
          ],
          dub: [],
        },
      },
    },
  };
  const compact = JSON.parse(net.compactKitsune(JSON.stringify(payload)));
  assert.equal(compact.providers.anikoto.episodes.sub.length, 1);
  assert.equal(compact.providers.anikoto.meta.title, 'Test');
});
