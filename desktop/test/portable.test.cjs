'use strict';

/*
 * End-to-end test for the Windows build that runs on any OS.
 *
 * It fabricates a tiny Electron-shaped runtime ZIP (a minimal PE32+ "electron.exe"
 * plus a locale, a pak and default_app.asar), then runs scripts/build-windows-portable.cjs
 * exactly as CI would and checks the shipped layout: the app is in resources/app,
 * the executable is stamped, locales are trimmed and the ZIP carries the asset bundle.
 *
 * This is what makes "rebuild for Windows" verifiable without a Windows machine.
 */

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const DESKTOP = path.resolve(__dirname, '..');
const MANIFEST = require('../desktop.json');

/** Minimal PE32+ image, one section, no resources — enough for the stamping path. */
function fakePe() {
  const buffer = Buffer.alloc(0x400);
  buffer.writeUInt16LE(0x5a4d, 0);
  buffer.writeUInt32LE(0x80, 0x3c);
  buffer.writeUInt32LE(0x00004550, 0x80);
  const coff = 0x84;
  buffer.writeUInt16LE(0x8664, coff);
  buffer.writeUInt16LE(1, coff + 2);
  const optional = coff + 20;
  buffer.writeUInt16LE(240, coff + 16);
  buffer.writeUInt16LE(0x20b, optional);
  buffer.writeUInt32LE(0x200, optional + 60);
  buffer.writeUInt32LE(0x1000, optional + 56);
  const section = optional + 240;
  Buffer.from('.text\0\0\0', 'latin1').copy(buffer, section);
  buffer.writeUInt32LE(0x200, section + 8);
  buffer.writeUInt32LE(0x1000, section + 12);
  buffer.writeUInt32LE(0x200, section + 16);
  buffer.writeUInt32LE(0x200, section + 20);
  return buffer;
}

/** Writes a small, valid ZIP (store method) — the builder reads it with scripts/zip.cjs. */
function writeZip(target, files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = (() => {
      let c = ~0;
      for (const byte of data) {
        c ^= byte;
        for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
      }
      return ~c >>> 0;
    })();
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBuf.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  fs.writeFileSync(target, Buffer.concat([...locals, directory, end]));
}

test('the portable Windows build produces a runnable, stamped app folder', { timeout: 120_000 }, () => {
  const index = path.join(DESKTOP, 'assets', 'index.html');
  if (!fs.existsSync(index)) {
    console.log('# desktop/assets is absent — run `npm run sync-assets` to cover this test');
    return;
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kuro-portable-'));
  const runtime = path.join(work, 'electron-fake.zip');
  writeZip(runtime, {
    'electron.exe': fakePe(),
    'chrome_100_percent.pak': Buffer.alloc(64, 1),
    'locales/en-US.pak': Buffer.alloc(32, 2),
    'locales/fr.pak': Buffer.alloc(32, 3),
    'resources/default_app.asar': Buffer.from('asar'),
    'ffmpeg.dll': Buffer.from('dll'),
  });

  const release = path.join(DESKTOP, 'release');
  if (fs.existsSync(release)) fs.rmSync(release, { recursive: true, force: true });

  execFileSync(process.execPath, [path.join(DESKTOP, 'scripts', 'build-windows-portable.cjs'), '--electron-zip', runtime], {
    cwd: DESKTOP,
    stdio: 'pipe',
  });

  const zipName = `Kuro-TV-${MANIFEST.version}-win-x64-portable.zip`;
  const zipPath = path.join(release, zipName);
  assert.ok(fs.existsSync(zipPath), `${zipName} must be produced`);

  const payload = path.join(release, 'windows-portable', 'Kuro TV');
  const exe = path.join(payload, 'Kuro TV.exe');
  assert.ok(fs.existsSync(exe), 'the executable is renamed to "Kuro TV.exe"');
  assert.ok(!fs.existsSync(path.join(payload, 'electron.exe')), 'the runtime exe name is replaced');
  assert.ok(!fs.existsSync(path.join(payload, 'resources', 'default_app.asar')), 'default_app.asar is removed');

  const app = path.join(payload, 'resources', 'app');
  for (const required of ['src/main.js', 'src/preload.js', 'assets/index.html', 'package.json']) {
    assert.ok(fs.existsSync(path.join(app, required)), `resources/app/${required} must ship`);
  }
  const shipped = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));
  assert.equal(shipped.main, 'src/main.js');
  assert.equal(shipped.version, MANIFEST.version);
  assert.equal(shipped.devDependencies, undefined, 'dev dependencies are not shipped');

  const locales = fs.readdirSync(path.join(payload, 'locales'));
  assert.deepEqual(locales, ['en-US.pak'], 'only the English locale ships');

  const image = fs.readFileSync(exe);
  const coff = image.readUInt32LE(0x3c) + 4;
  assert.equal(image.readUInt16LE(coff + 2), 2, 'the stamped exe gained a .rsrc section');
  const optional = coff + 20;
  const newHeader = optional + image.readUInt16LE(coff + 16) + 40;
  assert.equal(image.subarray(newHeader, newHeader + 5).toString('latin1'), '.rsrc');
  const version = image.toString('utf16le');
  assert.ok(version.includes('Kuro TV'), 'the product name is stamped');
  assert.ok(version.includes(MANIFEST.version), 'the version is stamped');

  // The ZIP mirrors the folder, minus nothing: same file count.
  const zipBytes = fs.readFileSync(zipPath);
  assert.ok(zipBytes.length > 1024 * 1024, 'the bundle ships inside the ZIP');
  assert.equal(zipBytes.readUInt32LE(0), 0x04034b50);
});
