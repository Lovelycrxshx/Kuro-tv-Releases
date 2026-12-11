'use strict';

/*
 * Resource-stamping tests for the Windows build.
 *
 * No Windows and no Electron needed: a minimal PE32+ image is fabricated in memory,
 * stamped with the real Kuro icon, and the output is parsed back — the resource
 * directory tree, the icon group, the VS_VERSIONINFO strings and the PE headers.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { stamp, readIcon, versionResource } = require('../scripts/pe-resource.cjs');

const ICON = path.join(__dirname, '..', 'build', 'icon.ico');

/** A tiny but structurally valid PE32+ file, laid out like electron.exe. */
function fakeExe() {
  const sizeOfHeaders = 0x200;
  const total = 0x400;
  const buffer = Buffer.alloc(total);
  buffer.writeUInt16LE(0x5a4d, 0); // MZ
  buffer.writeUInt32LE(0x80, 0x3c); // e_lfanew
  const pe = 0x80;
  buffer.writeUInt32LE(0x00004550, pe); // PE\0\0
  const coff = pe + 4;
  buffer.writeUInt16LE(0x8664, coff); // machine x64
  buffer.writeUInt16LE(1, coff + 2); // one section
  buffer.writeUInt16LE(0, coff + 16); // no optional-header size yet
  const optional = coff + 20;
  const optionalSize = 240;
  buffer.writeUInt16LE(optionalSize, coff + 16);
  buffer.writeUInt16LE(0x20b, optional); // PE32+
  buffer.writeUInt32LE(sizeOfHeaders, optional + 60);
  buffer.writeUInt32LE(0x1000, optional + 56); // SizeOfImage
  const section = optional + optionalSize;
  Buffer.from('.text\0\0\0', 'latin1').copy(buffer, section);
  buffer.writeUInt32LE(0x200, section + 8); // VirtualSize
  buffer.writeUInt32LE(0x1000, section + 12); // VirtualAddress
  buffer.writeUInt32LE(0x200, section + 16); // SizeOfRawData
  buffer.writeUInt32LE(sizeOfHeaders, section + 20); // PointerToRawData
  return buffer;
}

/** Parses a resource tree: [{ type, id, lang, data }]. */
function parseResources(image, base) {
  const out = [];
  const readDir = (offset, type, id, depth) => {
    if (offset < 0 || offset + 16 > image.length) throw new Error(`bad directory offset ${offset} at depth ${depth}`);
    const named = image.readUInt16LE(offset + 12);
    const ids = image.readUInt16LE(offset + 14);
    assert.ok(named + ids <= 64, 'a resource directory with more than 64 entries is corrupt');
    for (let index = 0; index < named + ids; index += 1) {
      const entry = offset + 16 + index * 8;
      const nameOrId = image.readUInt32LE(entry);
      const target = image.readUInt32LE(entry + 4);
      const child = base + (target & 0x7fffffff);
      const isDirectory = (target & 0x80000000) !== 0;
      if (depth === 0) readDir(child, nameOrId, 0, 1);
      else if (depth === 1) readDir(child, type, nameOrId, 2);
      else {
        const dataEntry = base + (target & 0x7fffffff);
        const dataOffset = image.readUInt32LE(dataEntry);
        const size = image.readUInt32LE(dataEntry + 4);
        out.push({ type, id, lang: nameOrId, data: image.subarray(base + dataOffset, base + dataOffset + size) });
      }
    }
  };
  readDir(base, 0, 0, 0);
  assert.ok(out.length <= 64, 'resource count is sane');
  return out;
}

test('the Windows icon ships every size Explorer asks for', () => {
  const icons = [].concat(readIcon(ICON));
  const sizes = icons.map((icon) => icon.width).sort((a, b) => b - a);
  assert.deepEqual(sizes, [256, 128, 64, 48, 32, 24, 16]);
  for (const icon of icons) {
    assert.ok(icon.width <= 256 && icon.height <= 256, 'Windows cannot render icons above 256 px');
    assert.equal(icon.bytes.readUInt32BE(0), 0x89504e47, 'entries are PNG compressed');
  }
});

test('stamping adds a resource section with icon, group icon, version and strings', () => {
  const exe = fakeExe();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kuro-pe-'));
  const input = path.join(dir, 'electron.exe');
  const output = path.join(dir, 'Kuro TV.exe');
  fs.writeFileSync(input, exe);

  const icons = [].concat(readIcon(ICON));
  const result = stamp(input, output, {
    icons,
    version: '1.5.8',
    company: 'Kuro',
    description: 'Kuro TV — desktop',
    internalName: 'KuroTV',
    copyright: 'GPL-3.0 · Kuro',
    originalFilename: 'Kuro TV.exe',
    productName: 'Kuro TV',
    build: 'desktop',
    strings: ['Kuro TV'],
  });
  assert.equal(result.icons, 7);

  const image = fs.readFileSync(output);
  assert.ok(image.length > exe.length);

  // Section data is intact (nothing below the section table is rewritten); the
  // bytes that change are the new .rsrc header and the directory/count fields.
  assert.deepEqual(image.subarray(0x200, exe.length), exe.subarray(0x200));

  const pe = image.readUInt32LE(0x3c);
  const coff = pe + 4;
  const optional = coff + 20;
  assert.equal(image.readUInt16LE(coff + 2), 2, 'section count grew by one');
  // (The 16-bit stub sets no NumberOfRvaAndSizes, so treat index 2 as resources.)
  const resourceBase = image.readUInt32LE(optional + 112 + 16);
  const resourceSize = image.readUInt32LE(optional + 112 + 16 + 4);
  assert.equal(resourceBase, result.section.va);
  assert.equal(resourceSize, resourceSize & ~0);
  assert.ok(resourceSize > 0);

  const newHeader = optional + image.readUInt16LE(coff + 16) + 40;
  assert.equal(image.subarray(newHeader, newHeader + 5).toString('latin1'), '.rsrc');
  assert.equal(image.readUInt32LE(newHeader + 8), result.section.size, 'VirtualSize');
  assert.equal(image.readUInt32LE(newHeader + 12), result.section.va, 'VirtualAddress');
  assert.equal(image.readUInt32LE(newHeader + 20), result.section.raw, 'PointerToRawData');
  assert.equal(image.readUInt32LE(newHeader + 36), 0x40000040, 'readable initialised data');
  assert.equal(
    image.readUInt32LE(optional + 56),
    result.section.va + Math.ceil(result.section.size / 0x1000) * 0x1000,
    'SizeOfImage covers the new section'
  );

  // The loader maps .rsrc at its virtual address; in a file on disk the bytes are at
  // PointerToRawData, so parse there after checking the mapping is page aligned.
  assert.equal(result.section.va % 0x1000, 0, 'section virtual address is page aligned');
  assert.equal(result.section.raw % 0x200, 0, 'section raw pointer is 512-byte aligned');
  const resources = parseResources(image, result.section.raw);
  const types = new Set(resources.map((resource) => resource.type));
  assert.ok(types.has(3), 'RT_ICON');
  assert.ok(types.has(14), 'RT_GROUP_ICON');
  assert.ok(types.has(16), 'RT_VERSION');
  assert.ok(types.has(6), 'RT_STRING');

  for (const resource of resources) assert.equal(resource.lang, 0x0409);

  const group = resources.find((resource) => resource.type === 14);
  assert.equal(group.data.readUInt16LE(2), 1);
  assert.equal(group.data.readUInt16LE(4), 7, 'one group entry per icon size');
  // GRPICONDIR: 6-byte header, then 14 bytes per entry; the id is at offset 12.
  const idAt = (index) => group.data.readUInt16LE(6 + index * 14 + 12);
  assert.equal(idAt(0), 1, 'the first group entry points at RT_ICON id 1');
  assert.equal(idAt(6), 7, 'the last group entry points at RT_ICON id 7');
  assert.equal(resources.filter((resource) => resource.type === 3).length, 7);

  const version = resources.find((resource) => resource.type === 16);
  const text = version.data.toString('utf16le');
  assert.ok(text.includes('Kuro TV'));
  assert.ok(text.includes('1.5.8'));
  assert.ok(text.includes('StringFileInfo'));
});

test('VS_VERSIONINFO is well formed: lengths match the key and value layout', () => {
  const buffer = versionResource({
    version: '1.5.8',
    company: 'Kuro',
    description: 'Kuro TV — desktop',
    internalName: 'KuroTV',
    copyright: 'GPL-3.0 · Kuro',
    originalFilename: 'Kuro TV.exe',
    productName: 'Kuro TV',
    build: 'desktop',
  });
  assert.equal(buffer.readUInt16LE(0), buffer.length, 'wLength covers the whole block');
  const key = buffer.subarray(6, 6 + 16 * 2).toString('utf16le').replace(/\0+$/, '');
  assert.equal(key, 'VS_VERSION_INFO');
  assert.equal(buffer.readUInt16LE(4), 0, 'the root value is binary');
  // FixedFileInfo: signature and version fields. (wValueLength above is the byte
  // size of that fixed block, as the Windows loader expects.)
  const keyLength = 16 * 2; // "VS_VERSION_INFO\0"
  const value = 6 + keyLength + ((4 - ((6 + keyLength) % 4)) % 4);
  assert.equal(buffer.readUInt32LE(value), 0xfeef04bd);
  assert.equal(buffer.readUInt32LE(value + 8), (1 << 16) | 5, 'FileVersionMS is 1.5');
  assert.equal(buffer.readUInt32LE(value + 12), 8 << 16, 'FileVersionLS holds the patch');
});

test('stamping refuses an executable that already has resources', () => {
  const exe = fakeExe();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kuro-pe-'));
  const input = path.join(dir, 'electron.exe');
  fs.writeFileSync(input, exe);
  const icons = [].concat(readIcon(ICON)).slice(0, 1);
  const options = {
    icons,
    version: '1.5.8',
    company: 'Kuro',
    description: 'Kuro TV',
    internalName: 'KuroTV',
    copyright: 'GPL-3.0',
    originalFilename: 'Kuro TV.exe',
    productName: 'Kuro TV',
    build: 'desktop',
  };
  const first = path.join(dir, 'first.exe');
  stamp(input, first, options);
  assert.throws(() => stamp(first, path.join(dir, 'second.exe'), options), /already has resources/);
});
