#!/usr/bin/env node
/*
 * Builds a runnable Windows build of Kuro TV on any machine — no Windows, no wine,
 * no cross-compiler.
 *
 *   node scripts/build-windows-portable.cjs                # portable folder + ZIP
 *   node scripts/build-windows-portable.cjs --electron-zip /path/electron-v33.2.1-win32-x64.zip
 *
 * How: Electron publishes the Windows runtime as a ZIP (electron.exe + its DLLs).
 * With the runtime at hand this script
 *
 *   1. verifies the web bundle (desktop/assets must be the pinned 1.5.8 extraction),
 *   2. unpacks the runtime and installs src/ + assets/ into resources/app,
 *   3. stamps electron.exe with the Kuro TV name, version and icon
 *      (scripts/pe-resource.cjs — no rcedit, no wine),
 *   4. zips the folder into Kuro-TV-<version>-win<arch>-portable.zip
 *      (unzip, then run "Kuro TV.exe" — the .exe needs the DLLs beside it).
 *
 * A *single-file* .exe and an NSIS installer need Windows tooling, so those are
 * built by electron-builder on the windows-latest CI runner
 * (.github/workflows/build-desktop-windows.yml).
 *
 * The runtime download is the only network access, and it is cached locally
 * (desktop/.cache/electron-<version>-win32-<arch>.zip), so later builds are offline.
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { stamp, readIcon } = require('./pe-resource.cjs');
const zip = require('./zip.cjs');

const DESKTOP = path.resolve(__dirname, '..');
const MANIFEST = require(path.join(DESKTOP, 'desktop.json'));
const PKG = require(path.join(DESKTOP, 'package.json'));

const argv = process.argv.slice(2);
const option = (flag, fallback) => {
  const index = argv.indexOf(flag);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};

const ARCH = option('--arch', 'x64');
const ELECTRON_VERSION = option('--electron-version', MANIFEST.electron);
const NAME = 'Kuro TV';
const VERSION = MANIFEST.version;
const OUT = path.join(DESKTOP, 'release');
const WORK = path.join(OUT, 'windows-portable');
const PAYLOAD = path.join(WORK, NAME);
const CACHE = path.join(DESKTOP, '.cache');
const ZIP_OUT = path.join(OUT, `Kuro-TV-${VERSION}-win-${ARCH}-portable.zip`);

function say(...parts) {
  console.log('[kuro]', ...parts);
}

function die(message) {
  console.error(`[kuro] ${message}`);
  process.exit(1);
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/* ------------------------------------------------------------- preconditions */

function verifyBundle() {
  const stampPath = path.join(DESKTOP, 'assets', '.kuro-assets.json');
  if (!fs.existsSync(path.join(DESKTOP, 'assets', 'index.html'))) {
    die('desktop/assets is missing — run `npm run sync-assets` first.');
  }
  if (fs.existsSync(stampPath)) {
    const state = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
    if (state.version !== VERSION || state.sha256 !== MANIFEST.source.sha256) {
      die(
        `desktop/assets was extracted from ${state.version} (${String(state.sha256).slice(0, 12)}…), ` +
          `but this build is pinned to ${VERSION} (${MANIFEST.source.sha256.slice(0, 12)}…).\n` +
          '       Run `npm run sync-assets -- --force`.'
      );
    }
    say(`web bundle verified: ${VERSION}, ${state.files} files`);
  } else {
    say('web bundle has no extraction record — run `npm run sync-assets` to verify it');
  }
  if (PKG.version !== VERSION) die('package.json and desktop.json disagree about the version');
}

/* ------------------------------------------------------------- electron zip */

async function electronZip() {
  const explicit = option('--electron-zip', '');
  if (explicit) return path.resolve(explicit);

  const cached = path.join(CACHE, `electron-v${ELECTRON_VERSION}-win32-${ARCH}.zip`);
  if (fs.existsSync(cached) && fs.statSync(cached).size > 50 * 1024 * 1024) return cached;

  fs.mkdirSync(CACHE, { recursive: true });
  const url = `https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}/electron-v${ELECTRON_VERSION}-win32-${ARCH}.zip`;
  say(`downloading the Windows runtime (${ELECTRON_VERSION}, ${ARCH}, about 110 MB)…`);
  let response;
  try {
    response = await fetch(url, { redirect: 'follow' });
  } catch (error) {
    die(
      `could not reach GitHub to download the Electron runtime (${error.message}).\n` +
        '       Download it on any machine with internet access:\n' +
        `         ${url}\n` +
        '       then run: node scripts/build-windows-portable.cjs --electron-zip <file>\n' +
        '       (the CI workflow in .github/workflows/build-desktop-windows.yml does this on Windows)'
    );
  }
  if (!response.ok) {
    die(
      `could not download the Electron runtime (HTTP ${response.status}).\n` +
        '       On a machine without access to GitHub release downloads, fetch\n' +
        `         ${url}\n` +
        '       and pass it with --electron-zip <file>. The GitHub Actions workflow does this for you.'
    );
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  fs.writeFileSync(`${cached}.part`, buffer);
  fs.renameSync(`${cached}.part`, cached);
  return cached;
}

/* ------------------------------------------------------------------ payload */

function extractRuntime(runtimeZip) {
  say('unpacking the runtime…');
  fs.rmSync(PAYLOAD, { recursive: true, force: true });
  fs.mkdirSync(PAYLOAD, { recursive: true });
  const archive = zip.open(runtimeZip);
  for (const entry of archive.entries) {
    if (entry.name.endsWith('/')) continue;
    const target = path.join(PAYLOAD, entry.name);
    if (!path.resolve(target).startsWith(path.resolve(PAYLOAD) + path.sep)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, archive.read(entry.name));
  }
  if (!fs.existsSync(path.join(PAYLOAD, 'electron.exe'))) die('electron.exe is missing from the runtime');
}

function installApp() {
  say('installing the app into resources/app…');
  const app = path.join(PAYLOAD, 'resources', 'app');
  fs.mkdirSync(app, { recursive: true });
  fs.rmSync(path.join(PAYLOAD, 'resources', 'default_app.asar'), { force: true });

  const copyTree = (from, to) => {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const source = path.join(from, entry.name);
      const target = path.join(to, entry.name);
      if (entry.isDirectory()) copyTree(source, target);
      else if (entry.isFile()) fs.copyFileSync(source, target);
    }
  };
  copyTree(path.join(DESKTOP, 'src'), path.join(app, 'src'));
  copyTree(path.join(DESKTOP, 'assets'), path.join(app, 'assets'));
  fs.mkdirSync(path.join(app, 'build'), { recursive: true });
  fs.copyFileSync(path.join(DESKTOP, 'build', 'icon.png'), path.join(app, 'build', 'icon.png'));

  // Only what Electron needs to start the app; dev dependencies are not shipped.
  const shipped = {
    name: PKG.name,
    productName: PKG.productName,
    version: PKG.version,
    description: PKG.description,
    license: PKG.license,
    author: PKG.author,
    homepage: PKG.homepage,
    main: PKG.main,
    private: true,
  };
  fs.writeFileSync(path.join(app, 'package.json'), `${JSON.stringify(shipped, null, 2)}\n`);

  // Trim what a shipped app does not need; the runtime itself stays untouched.
  fs.rmSync(path.join(PAYLOAD, 'resources', 'inspector'), { recursive: true, force: true });
  const locales = path.join(PAYLOAD, 'locales');
  if (fs.existsSync(locales)) {
    for (const file of fs.readdirSync(locales)) {
      if (file !== 'en-US.pak') fs.rmSync(path.join(locales, file), { force: true });
    }
  }
  for (const file of fs.readdirSync(PAYLOAD)) {
    if (file.endsWith('.pdb')) fs.rmSync(path.join(PAYLOAD, file), { force: true });
  }
}

function stampExecutable() {
  const source = path.join(PAYLOAD, 'electron.exe');
  // The .ico carries every size Explorer asks for (256…16 px); build it from the
  // APK launcher icon when it is missing or older than the PNG.
  const png = path.join(DESKTOP, 'build', 'icon.png');
  const ico = path.join(DESKTOP, 'build', 'icon.ico');
  if (!fs.existsSync(ico) || fs.statSync(ico).mtimeMs < fs.statSync(png).mtimeMs) {
    execFileSync(process.execPath, [path.join(__dirname, 'make-ico.cjs'), png, ico], { stdio: 'inherit' });
  }
  const icon = readIcon(ico);
  say('stamping version info and the icon into the executable…');
  const result = stamp(source, source, {
    icons: [].concat(icon),
    version: VERSION,
    company: 'Kuro',
    description: 'Kuro TV — desktop',
    internalName: 'KuroTV',
    copyright: 'GPL-3.0 · Kuro',
    originalFilename: `${NAME}.exe`,
    productName: NAME,
    build: 'desktop',
    strings: [NAME, 'Kuro TV desktop'],
  });
  fs.renameSync(source, path.join(PAYLOAD, `${NAME}.exe`));
  say(`stamped (${result.icons} icon size${result.icons === 1 ? '' : 's'})`);
}

/* ----------------------------------------------------------------------- zip */

function writeZip() {
  say(`packing ${path.basename(ZIP_OUT)} …`);
  const files = [];
  const collect = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) collect(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  collect(PAYLOAD);

  const parts = [];
  const central = [];
  let offset = 0;
  const u16 = (value) => {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(value);
    return b;
  };
  const u32 = (value) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(value >>> 0);
    return b;
  };

  for (const file of files) {
    const name = path.relative(WORK, file).split(path.sep).join('/');
    const nameBuf = Buffer.from(name, 'utf8');
    const data = fs.readFileSync(file);
    const crc = (() => {
      let c = ~0;
      for (const byte of data) {
        c ^= byte;
        for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
      }
      return ~c >>> 0;
    })();
    const local = Buffer.concat([
      u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(0), u16(0),
      u32(crc), u32(data.length), u32(data.length), u16(nameBuf.length), u16(0), nameBuf,
    ]);
    parts.push(local, data);
    central.push(
      Buffer.concat([
        u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(0), u16(0),
        u32(crc), u32(data.length), u32(data.length), u16(nameBuf.length), u16(0), u16(0),
        u16(0), u16(0), u32(0), u32(offset), nameBuf,
      ])
    );
    offset += local.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length),
    u32(directory.length), u32(offset), u16(0),
  ]);
  fs.writeFileSync(ZIP_OUT, Buffer.concat([...parts, directory, end]));
}

/* ---------------------------------------------------------------------- main */

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  verifyBundle();

  const runtime = await electronZip();
  extractRuntime(runtime);
  installApp();
  stampExecutable();
  writeZip();

  const exe = path.join(PAYLOAD, `${NAME}.exe`);
  const listing = fs
    .readdirSync(OUT)
    .filter((file) => file.endsWith('.zip'))
    .map((file) => `  ${file}  ${(fs.statSync(path.join(OUT, file)).size / 1048576).toFixed(1)} MB`);
  say(`app executable: ${exe} (${(fs.statSync(exe).size / 1048576).toFixed(1)} MB, stamped)`);
  say('done:\n' + listing.join('\n'));
  say('On Windows: unzip, then run "Kuro TV\\Kuro TV.exe".');
  say('Unsigned build: SmartScreen shows "Windows protected your PC" ("More info" -> "Run anyway").');
})().catch((error) => die(error.stack || error.message));
