/*
 * Tiny, dependency-free ZIP reader.
 *
 * The desktop build ships no copy of Kuro's web assets in Git: they live in the
 * signed source archive that already sits in ../releases. This module opens that
 * archive with Node's own zlib, so `npm run sync-assets` works on Windows, macOS
 * and Linux without `unzip`, Python or any package download.
 */
'use strict';

const fs = require('node:fs');
const zlib = require('node:zlib');

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

function findEOCD(buffer) {
  const min = Math.max(0, buffer.length - 66 * 1024);
  for (let i = buffer.length - 22; i >= min; i -= 1) {
    if (buffer.readUInt32LE(i) === EOCD) return i;
  }
  return -1;
}

/** Returns [{ name, method, compressedSize, size, offset }] for every entry. */
function list(buffer) {
  const eocd = findEOCD(buffer);
  if (eocd < 0) throw new Error('Not a ZIP archive (no end-of-central-directory record).');
  const count = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(cursor) !== CENTRAL) break;
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const size = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const offset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    entries.push({ name, method, compressedSize, size, offset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Extracts one entry to a Buffer. */
function read(buffer, entry) {
  const local = entry.offset;
  if (buffer.readUInt32LE(local) !== LOCAL) throw new Error(`Unreadable ZIP entry: ${entry.name}`);
  const nameLength = buffer.readUInt16LE(local + 26);
  const extraLength = buffer.readUInt16LE(local + 28);
  const start = local + 30 + nameLength + extraLength;
  const raw = buffer.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return Buffer.from(raw);
  if (entry.method === 8) return zlib.inflateRawSync(raw);
  throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
}

function open(file) {
  const buffer = fs.readFileSync(file);
  const entries = list(buffer);
  return {
    entries,
    has: (name) => entries.some((entry) => entry.name === name),
    read: (name) => {
      const entry = entries.find((item) => item.name === name);
      if (!entry) throw new Error(`Missing ZIP entry: ${name}`);
      return read(buffer, entry);
    },
  };
}

module.exports = { open, list, read };
