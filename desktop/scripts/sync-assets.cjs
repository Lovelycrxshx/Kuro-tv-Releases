#!/usr/bin/env node
/*
 * Copies the web UI out of the signed Kuro source archive into desktop/assets.
 *
 *   node scripts/sync-assets.cjs           # extract when missing
 *   node scripts/sync-assets.cjs --force   # re-extract over an existing copy
 *   node scripts/sync-assets.cjs --quiet   # silent no-op when already present
 *   node scripts/sync-assets.cjs --version 1.5.8
 *
 * The archive is the one published for the release, and the desktop app is pinned
 * to it: `desktop/desktop.json` holds the version and the SHA-256 of the archive,
 * and the copy in `releases/` (or `$KURO_SOURCE_ZIP`) must match it. A tampered or
 * wrong-version archive stops the build instead of silently shipping other code.
 *
 * Nothing extracted here is committed: `desktop/assets/` is ignored by Git and is
 * rebuilt from `releases/Kuro-tv-<version>-Source.zip` on any machine.
 */
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zip = require('./zip.cjs');

const desktopDir = path.resolve(__dirname, '..');
const assetsDir = path.join(desktopDir, 'assets');
const buildDir = path.join(desktopDir, 'build');
const releaseDir = path.resolve(desktopDir, '..', 'releases');
const manifest = require(path.join(desktopDir, 'desktop.json'));

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((arg) => arg.startsWith('-')));
const quiet = flags.has('--quiet');
const force = flags.has('--force');
const wantVersion = (() => {
  const index = argv.indexOf('--version');
  return index >= 0 ? argv[index + 1] : manifest.version;
})();

function log(...parts) {
  if (!quiet) console.log('[kuro]', ...parts);
}

function fail(message) {
  console.error(`[kuro] ${message}`);
  process.exit(1);
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** The pinned archive for the desktop version, if it ships next to this folder. */
function pinnedArchive() {
  return path.join(releaseDir, `Kuro-tv-${wantVersion}-Source.zip`);
}

function findArchive() {
  const explicit = process.env.KURO_SOURCE_ZIP;
  if (explicit) return path.resolve(explicit);
  if (fs.existsSync(pinnedArchive())) return pinnedArchive();
  return null;
}

function alreadySynced() {
  const index = path.join(assetsDir, 'index.html');
  const stamp = path.join(assetsDir, '.kuro-assets.json');
  if (!fs.existsSync(index) || !fs.existsSync(stamp)) return false;
  try {
    const state = JSON.parse(fs.readFileSync(stamp, 'utf8'));
    return state.version === wantVersion && state.sha256 === manifest.source.sha256;
  } catch (_) {
    return false;
  }
}

function main() {
  if (!force && alreadySynced()) {
    log(`assets for ${wantVersion} already present in desktop/assets`);
    return;
  }

  const archive = findArchive();
  if (!archive || !fs.existsSync(archive)) {
    fail(
      `No source archive found for ${wantVersion}.\n` +
        `       Expected ${path.relative(process.cwd(), pinnedArchive())}\n` +
        '       (the archive is attached to the v' + wantVersion + ' release), or set KURO_SOURCE_ZIP.'
    );
  }

  const digest = sha256(archive);
  if (digest !== manifest.source.sha256) {
    fail(
      `Checksum mismatch for ${path.basename(archive)}.\n` +
        `       expected ${manifest.source.sha256}\n` +
        `       actual   ${digest}\n` +
        '       The desktop app is pinned to the published ' + wantVersion + ' web bundle.'
    );
  }
  log('verified', path.basename(archive), digest.slice(0, 12) + '…');

  const zipped = zip.open(archive);
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.mkdirSync(buildDir, { recursive: true });

  let written = 0;
  let bytes = 0;
  for (const entry of zipped.entries) {
    if (entry.name.endsWith('/')) continue;
    if (entry.name.startsWith('assets/')) {
      const relative = entry.name.slice('assets/'.length);
      if (!relative || relative.startsWith('..')) continue;
      const target = path.join(assetsDir, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const data = zipped.read(entry.name);
      fs.writeFileSync(target, data);
      written += 1;
      bytes += data.length;
    }
  }

  if (!zipped.has('assets/index.html')) fail('the archive has no assets/index.html');

  // An archive that matches the published digest is exactly what the APK ships;
  // this is a guard against extracting a stale directory over a fresh one.
  const index = fs.readFileSync(path.join(assetsDir, 'index.html'), 'utf8');
  for (const required of ['app.js', 'catalog573.js', 'settings560.js']) {
    if (!index.includes(required)) fail(`assets/index.html does not reference ${required}`);
  }

  for (const name of ['hls-1.6.16.min.js', 'player-ad-guard541.js', 'player-ad-hosts541.txt']) {
    if (!fs.existsSync(path.join(assetsDir, name))) fail(`the archive is missing assets/${name}`);
  }

  const iconTarget = path.join(buildDir, 'icon.png');
  if (!fs.existsSync(iconTarget)) {
    for (const candidate of ['res/drawable-nodpi/icon.png', 'res/drawable-nodpi/icon_foreground.png']) {
      if (!zipped.has(candidate)) continue;
      fs.writeFileSync(iconTarget, zipped.read(candidate));
      break;
    }
  }

  fs.writeFileSync(
    path.join(assetsDir, '.kuro-assets.json'),
    `${JSON.stringify(
      {
        version: wantVersion,
        archive: path.basename(archive),
        sha256: digest,
        files: written,
        extractedAt: new Date().toISOString(),
      },
      null,
      2
    )}\n`
  );

  log(`extracted ${written} files (${(bytes / 1048576).toFixed(1)} MiB) into desktop/assets`);
}

main();
