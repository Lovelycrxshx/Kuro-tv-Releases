#!/usr/bin/env node
/*
 * Turns build/icon.png (the APK launcher icon) into build/icon.ico.
 *
 *   node scripts/make-ico.cjs [source.png] [output.ico]
 *
 * Windows cannot render an icon entry larger than 256 px, and the runtime icon is
 * 1024 px, so the icon is resampled to 256/128/64/48/32/24/16 px here. Everything
 * is done with Node's own zlib — no sharp, no ImageMagick, no network — so the
 * Windows build works on any machine.
 *
 * Supports 8-bit non-interlaced PNG in RGBA (colour type 6) or RGB (2), which is
 * what the launcher icon is. Anything else is reported rather than guessed at.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const SIZES = [256, 128, 64, 48, 32, 24, 16];

/* -------------------------------------------------------------------- CRC32 */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = ~0;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

/* ---------------------------------------------------------------- PNG codec */

function readChunks(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  const chunks = [];
  let offset = 8;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    chunks.push({ type, data });
    offset += 12 + length;
    if (type === 'IEND') break;
  }
  return chunks;
}

function decodePng(buffer) {
  const chunks = readChunks(buffer);
  const ihdr = chunks.find((chunk) => chunk.type === 'IHDR');
  if (!ihdr) throw new Error('not a PNG (no IHDR)');
  const width = ihdr.data.readUInt32BE(0);
  const height = ihdr.data.readUInt32BE(4);
  const depth = ihdr.data.readUInt8(8);
  const colour = ihdr.data.readUInt8(9);
  const interlace = ihdr.data.readUInt8(12);
  if (depth !== 8 || interlace !== 0 || (colour !== 6 && colour !== 2)) {
    throw new Error(`unsupported PNG (depth ${depth}, colour type ${colour}, interlace ${interlace})`);
  }
  const channels = colour === 6 ? 4 : 3;
  const stride = width * channels;
  const raw = zlib.inflateSync(Buffer.concat(chunks.filter((chunk) => chunk.type === 'IDAT').map((chunk) => chunk.data)));

  const pixels = Buffer.alloc(width * height * channels);
  const previous = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? out[x - channels] : 0;
      const b = previous[x];
      const c = x >= channels ? previous[x - channels] : 0;
      let value = row[x];
      switch (filter) {
        case 0:
          break;
        case 1:
          value += a;
          break;
        case 2:
          value += b;
          break;
        case 3:
          value += (a + b) >> 1;
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          break;
        }
        default:
          throw new Error(`unsupported PNG filter ${filter}`);
      }
      out[x] = value & 0xff;
    }
    out.copy(previous);
  }
  return { width, height, channels, pixels };
}

function encodePng({ width, height, pixels }) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const chunk = (type, data) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(data.length, 0);
    header.write(type, 4, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])), 0);
    return Buffer.concat([header, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8); // bit depth
  ihdr.writeUInt8(6, 9); // RGBA
  ihdr.writeUInt8(0, 10);
  ihdr.writeUInt8(0, 11);
  ihdr.writeUInt8(0, 12);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ------------------------------------------------------------------ resample */

/** Box-filter downscale to size×size RGBA. Good enough for icons, no dependencies. */
function resize(image, size) {
  const { width, height, channels, pixels } = image;
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    const y0 = Math.floor((y * height) / size);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / size));
    for (let x = 0; x < size; x += 1) {
      const x0 = Math.floor((x * width) / size);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / size));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let count = 0;
      for (let sy = y0; sy < y1; sy += 1) {
        for (let sx = x0; sx < x1; sx += 1) {
          const index = (sy * width + sx) * channels;
          const alpha = channels === 4 ? pixels[index + 3] : 255;
          // Premultiply so transparent pixels do not darken the edges.
          r += pixels[index] * alpha;
          g += pixels[index + 1] * alpha;
          b += pixels[index + 2] * alpha;
          a += alpha;
          count += 1;
        }
      }
      const target = (y * size + x) * 4;
      if (a === 0) {
        out[target] = 0;
        out[target + 1] = 0;
        out[target + 2] = 0;
        out[target + 3] = 0;
      } else {
        out[target] = Math.round(r / a);
        out[target + 1] = Math.round(g / a);
        out[target + 2] = Math.round(b / a);
        out[target + 3] = Math.round(a / count);
      }
    }
  }
  return { width: size, height: size, pixels: out };
}

/* ---------------------------------------------------------------------- ICO */

function buildIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);
  const directory = Buffer.alloc(16 * entries.length);
  let offset = header.length + directory.length;
  entries.forEach((entry, index) => {
    const base = index * 16;
    directory.writeUInt8(entry.width >= 256 ? 0 : entry.width, base);
    directory.writeUInt8(entry.height >= 256 ? 0 : entry.height, base + 1);
    directory.writeUInt8(0, base + 2);
    directory.writeUInt8(0, base + 3);
    directory.writeUInt16LE(1, base + 4);
    directory.writeUInt16LE(32, base + 6);
    directory.writeUInt32LE(entry.png.length, base + 8);
    directory.writeUInt32LE(offset, base + 12);
    offset += entry.png.length;
  });
  return Buffer.concat([header, directory, ...entries.map((entry) => entry.png)]);
}

function main() {
  const desktop = path.resolve(__dirname, '..');
  const source = path.resolve(process.argv[2] || path.join(desktop, 'build', 'icon.png'));
  const target = path.resolve(process.argv[3] || path.join(desktop, 'build', 'icon.ico'));

  const image = decodePng(fs.readFileSync(source));
  const entries = SIZES.map((size) => {
    const small = resize(image, size);
    return { width: size, height: size, png: encodePng(small) };
  });
  const ico = buildIco(entries);
  fs.writeFileSync(target, ico);
  console.log(
    `[kuro] ${path.basename(target)}: ${entries.map((entry) => entry.width).join(', ')} px ` +
      `(${(ico.length / 1024).toFixed(1)} KiB, from ${image.width}×${image.height})`
  );
}

module.exports = { decodePng, encodePng, resize, buildIco, crc32 };

if (require.main === module) main();
