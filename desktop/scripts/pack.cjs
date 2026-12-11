#!/usr/bin/env node
/*
 * Builds a shareable ZIP of the desktop app.
 *
 *   node scripts/pack.cjs              # release/Kuro-TV-desktop-<version>.zip
 *   node scripts/pack.cjs --no-assets  # sources only (assets rebuilt on first run)
 *   node scripts/pack.cjs --out x.zip  # explicit destination
 *
 * Written with Node's own zlib, so it runs on Windows, macOS and Linux with no
 * `zip` binary and no dependencies. `assets/` is included by default so the
 * extracted folder starts with `npm install && npm start` even on a machine that
 * has no copy of the release archive.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const desktopDir = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const withAssets = !args.includes('--no-assets');
const outIndex = args.indexOf('--out');

const pkg = JSON.parse(fs.readFileSync(path.join(desktopDir, 'package.json'), 'utf8'));

const ROOTS = ['src', 'scripts', 'test', 'dev', 'build', 'assets'];
const FILES = [
  'package.json',
  'package-lock.json',
  'README.md',
  'devserver.js',
  'build-windows.cmd',
  'run-windows.cmd',
];
const SKIP = new Set(['node_modules', 'release', '.cache', '.git', '.DS_Store', 'Thumbs.db']);

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function dosStamp(date) {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function collect(relative, into) {
  const absolute = path.join(desktopDir, relative);
  if (!fs.existsSync(absolute)) return;
  const stat = fs.statSync(absolute);
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(absolute).sort()) {
      if (SKIP.has(name)) continue;
      collect(path.join(relative, name), into);
    }
    return;
  }
  if (!stat.isFile()) return;
  if (!withAssets && relative.startsWith(`assets${path.sep}`)) return;
  into.push({ name: relative.split(path.sep).join('/'), absolute, stat });
}

function build(entries) {
  const locals = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = fs.readFileSync(entry.absolute);
    const packed = zlib.deflateRawSync(raw, { level: 9 });
    const stored = packed.length >= raw.length;
    const body = stored ? raw : packed;
    const method = stored ? 0 : 8;
    const crc = crc32(raw);
    const { time, date } = dosStamp(entry.stat.mtime);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(0x031e, 4); // made by: unix, zip 3.0
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(method, 10);
    header.writeUInt16LE(time, 12);
    header.writeUInt16LE(date, 14);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(body.length, 20);
    header.writeUInt32LE(raw.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file, rw-r--r--
    header.writeUInt32LE(offset, 42);
    central.push(header, name);

    offset += local.length + name.length + body.length;
  }

  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);

  return { buffer: Buffer.concat([...locals, directory, end]), bytes: offset + directory.length + end.length };
}

function main() {
  const entries = [];
  for (const file of FILES) collect(file, entries);
  for (const root of ROOTS) collect(root, entries);

  if (!entries.some((entry) => entry.name === 'src/main.js')) {
    console.error('[kuro] src/main.js missing — run this from the desktop folder.');
    process.exit(1);
  }
  if (withAssets && !entries.some((entry) => entry.name === 'assets/index.html')) {
    console.error('[kuro] assets/ is empty — run `npm run sync-assets` first, or pass --no-assets.');
    process.exit(1);
  }

  const target =
    outIndex >= 0
      ? path.resolve(process.cwd(), args[outIndex + 1] || '')
      : path.join(desktopDir, 'release', `Kuro-TV-desktop-${pkg.version}.zip`);
  fs.mkdirSync(path.dirname(target), { recursive: true });

  const { buffer, bytes } = build(entries);
  fs.writeFileSync(target, buffer);

  const raw = entries.reduce((sum, entry) => sum + entry.stat.size, 0);
  const label = path.relative(process.cwd(), target) || target;
  console.log(
    `[kuro] wrote ${label}\n` +
      `       ${entries.length} files, ${(bytes / 1048576).toFixed(2)} MiB compressed ` +
      `(${(raw / 1048576).toFixed(1)} MiB raw)`
  );
  if (!withAssets) console.log('[kuro] assets/ excluded — the first `npm start` extracts them');
}

main();
