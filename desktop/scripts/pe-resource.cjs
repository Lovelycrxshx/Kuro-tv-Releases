#!/usr/bin/env node
/*
 * Stamps an Electron Windows executable with a product name, version and icon.
 *
 *   node scripts/pe-resource.cjs <electron.exe> <out.exe>
 *
 * Why this exists: `electron-builder --win` needs the Windows runtime, which CI
 * fetches on a Windows runner. The portable path (`npm run portable:win` +
 * `scripts/build-windows-portable.cjs`) assembles the app on any machine, and
 * without this step Task Manager and Explorer would show "Electron" and the
 * stock Electron icon. rcedit/wine are not available there, so this writes the
 * resources itself with plain Node: it appends an `.rsrc` section holding the
 * RT_ICON / RT_GROUP_ICON / RT_VERSION / RT_STRING resources and points the PE
 * data directory at them.
 *
 * The input executable is never modified — a new file is written to <out.exe>.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const RT_ICON = 3;
const RT_GROUP_ICON = 14;
const RT_VERSION = 16;
const RT_STRING = 6;

/* ------------------------------------------------------------------ helpers */

function align(value, boundary) {
  return (value + boundary - 1) & ~(boundary - 1);
}

/** Reads sizes from a PNG file (used for the directory entry, no re-encoding). */
function pngSize(buffer) {
  if (buffer.length < 33 || buffer.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  if (buffer.toString('latin1', 12, 16) !== 'IHDR') throw new Error('not a PNG (no IHDR)');
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (!width || !height) throw new Error('not a PNG (empty image)');
  return { width, height };
}

/**
 * Converts PNG images into an .ico byte stream (PNG-compressed ICO entries are
 * valid on Vista and later). Sizes above 256 px are skipped: Windows cannot render
 * an icon entry larger than that, and Electron's runtime does not care anyway.
 */
function icoFromPngs(images) {
  const entries = images
    .filter((image) => image.width <= 256 && image.height <= 256)
    .sort((a, b) => b.width * b.height - a.width * a.height);
  if (!entries.length) throw new Error('no icon at 256 px or smaller');
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(entries.length, 4);
  const directory = Buffer.alloc(16 * entries.length);
  const payloads = [];
  let offset = header.length + directory.length;
  entries.forEach((entry, index) => {
    const base = index * 16;
    directory.writeUInt8(entry.width >= 256 ? 0 : entry.width, base);
    directory.writeUInt8(entry.height >= 256 ? 0 : entry.height, base + 1);
    directory.writeUInt8(0, base + 2); // palette entries
    directory.writeUInt8(0, base + 3); // reserved
    directory.writeUInt16LE(1, base + 4); // planes
    directory.writeUInt16LE(32, base + 6); // bit count
    directory.writeUInt32LE(entry.bytes.length, base + 8);
    directory.writeUInt32LE(offset, base + 12);
    offset += entry.bytes.length;
    payloads.push(entry.bytes);
  });
  return Buffer.concat([header, directory, ...payloads]);
}

/** Builds RT_GROUP_ICON data for the icons written into RT_ICON. */
function groupIcon(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(entries.length, 4);
  const parts = entries.map((entry, index) => {
    const record = Buffer.alloc(14);
    record.writeUInt8(entry.width >= 256 ? 0 : entry.width, 0);
    record.writeUInt8(entry.height >= 256 ? 0 : entry.height, 1);
    record.writeUInt8(0, 2); // colour count
    record.writeUInt8(0, 3); // reserved
    record.writeUInt16LE(1, 4); // planes
    record.writeUInt16LE(32, 6); // bit count
    record.writeUInt32LE(entry.bytes.length, 8);
    record.writeUInt16LE(index + 1, 12); // resource id of RT_ICON
    return record;
  });
  return Buffer.concat([header, ...parts]);
}

/** VS_VERSIONINFO (fixed file info + StringFileInfo + VarFileInfo). */
function versionResource(info) {
  const utf16 = (text) => Buffer.from(`${text}\0`, 'utf16le');

  function fixedInfo() {
    const fixed = Buffer.alloc(52);
    fixed.writeUInt32LE(0xfeef04bd, 0); // signature
    fixed.writeUInt32LE(0x00010000, 4); // struct version
    const [maj, min, pat] = info.version.split('.').map(Number);
    const ms = (maj << 16) | min;
    const ls = (pat || 0) << 16;
    fixed.writeUInt32LE(ms, 8); // FileVersion MS
    fixed.writeUInt32LE(ls, 12); // FileVersion LS
    fixed.writeUInt32LE(ms, 16); // ProductVersion MS
    fixed.writeUInt32LE(ls, 20); // ProductVersion LS
    fixed.writeUInt32LE(0x3f, 24); // file flags mask
    fixed.writeUInt32LE(0, 28); // file flags
    fixed.writeUInt32LE(0x00040004, 32); // OS: NT / Windows32
    fixed.writeUInt32LE(1, 36); // file type: app
    return fixed;
  }

  /** One VS_VERSIONINFO node: wLength, wValueLength, wType, key, value, children. */
  function node(key, value, children, { binary = false } = {}) {
    const keyBuf = utf16(key);
    const keyOffset = 6;
    const valueOffset = align(keyOffset + keyBuf.length, 4);
    const valueBuf = value === undefined || value === null ? Buffer.alloc(0) : value;
    const childOffset = valueOffset + (binary ? align(valueBuf.length, 4) : valueBuf.length);
    const total = childOffset + children.reduce((sum, child) => sum + child.length, 0);
    const out = Buffer.alloc(total);
    out.writeUInt16LE(total, 0);
    out.writeUInt16LE(binary ? valueBuf.length / 2 : valueBuf.length / 2, 2);
    out.writeUInt16LE(binary ? 0 : 1, 4);
    keyBuf.copy(out, keyOffset);
    valueBuf.copy(out, valueOffset);
    let cursor = childOffset;
    for (const child of children) {
      child.copy(out, cursor);
      cursor += child.length;
    }
    return out;
  }

  const text = (key, value) => node(key, utf16(value), []);
  const translation = Buffer.alloc(4);
  translation.writeUInt16LE(0x0409, 0);
  translation.writeUInt16LE(0x04b0, 2);

  const table = node(
    '040904b0',
    Buffer.alloc(0),
    [
      text('CompanyName', info.company),
      text('FileDescription', info.description),
      text('FileVersion', `${info.version} (${info.build})`),
      text('InternalName', info.internalName),
      text('LegalCopyright', info.copyright),
      text('OriginalFilename', info.originalFilename),
      text('ProductName', info.productName),
      text('ProductVersion', info.version),
    ]
  );

  const stringFileInfo = node('StringFileInfo', Buffer.alloc(0), [table]);
  const varFileInfo = node('VarFileInfo', Buffer.alloc(0), [node('Translation', translation, [], { binary: true })]);
  return node('VS_VERSION_INFO', fixedInfo(), [stringFileInfo, varFileInfo], { binary: true });
}

/** String tables for Explorer's "description" column. */
function stringTable(strings) {
  const blocks = [];
  for (let index = 0; index < 16; index += 1) {
    const value = strings[index] || '';
    const buf = Buffer.from(`${value}\0`, 'utf16le');
    const header = Buffer.alloc(2);
    header.writeUInt16LE(buf.length / 2, 0);
    blocks.push(header, buf);
  }
  return Buffer.concat(blocks);
}

/* ------------------------------------------------------------- resource tree */

function buildResources({ icons, iconGroup, version, strings }) {
  // Leaves: one per (type, id, lang). All resources use lang 0x0409 (en-US).
  const leaves = [];
  for (let index = 0; index < icons.length; index += 1) {
    leaves.push({ type: RT_ICON, id: index + 1, data: icons[index] });
  }
  leaves.push({ type: RT_GROUP_ICON, id: 1, data: iconGroup });
  leaves.push({ type: RT_VERSION, id: 1, data: version });
  leaves.push({ type: RT_STRING, id: 1, data: strings });

  const types = [...new Set(leaves.map((leaf) => leaf.type))].sort((a, b) => a - b);

  // Layout: root (16) + type entries (n*8) + per type [dir (16) + name entries + lang entries]
  // then data entries (16 each) then the payloads (4-byte aligned).
  const rootSize = 16 + 8 * types.length;
  const typeDirSizes = types.map((type) => {
    const count = leaves.filter((leaf) => leaf.type === type).length;
    // name/id directory (16 + 8 per id) plus one 24-byte language directory per id
    return 16 + 8 * count + 24 * count;
  });

  const typeDirsOffset = rootSize;
  let cursor = typeDirsOffset + typeDirSizes.reduce((sum, size) => sum + size, 0);
  const dataEntryOffset = cursor;
  cursor += 16 * leaves.length;

  let payloadCursor = align(cursor, 4);
  const payloadOffsets = leaves.map((leaf) => {
    const offset = payloadCursor;
    payloadCursor = align(payloadCursor + leaf.data.length, 4);
    return offset;
  });
  const totalSize = payloadCursor;

  const out = Buffer.alloc(totalSize);

  // Root directory.
  out.writeUInt16LE(0, 12);
  out.writeUInt16LE(types.length, 14);
  let typeOffset = typeDirsOffset;
  types.forEach((type, typeIndex) => {
    out.writeUInt32LE(type, 16 + typeIndex * 8);
    out.writeUInt32LE((0x80000000 | typeOffset) >>> 0, 16 + typeIndex * 8 + 4);
    typeOffset += typeDirSizes[typeIndex];
  });

  // Per-type directories: a name/id directory list, then a language directory per id.
  let dirCursor = typeDirsOffset;
  types.forEach((type) => {
    const ids = leaves.filter((leaf) => leaf.type === type).map((leaf) => leaf.id).sort((a, b) => a - b);
    const dirStart = dirCursor;
    dirCursor += 16 + 8 * ids.length; // id directory
    out.writeUInt16LE(0, dirStart + 12);
    out.writeUInt16LE(ids.length, dirStart + 14);
    ids.forEach((id, index) => {
      out.writeUInt32LE(id, dirStart + 16 + index * 8);
      out.writeUInt32LE((0x80000000 | dirCursor) >>> 0, dirStart + 16 + index * 8 + 4);
      // language directory for this id
      out.writeUInt16LE(0, dirCursor + 12);
      out.writeUInt16LE(1, dirCursor + 14);
      out.writeUInt32LE(0x0409, dirCursor + 16);
      const leafIndex = leaves.findIndex((leaf) => leaf.type === type && leaf.id === id);
      out.writeUInt32LE(dataEntryOffset + leafIndex * 16, dirCursor + 20);
      dirCursor += 16 + 8;
    });
  });

  // Data entries + payloads.
  leaves.forEach((leaf, index) => {
    const entry = dataEntryOffset + index * 16;
    out.writeUInt32LE(payloadOffsets[index], entry); // OffsetToData is relative to the section start
    out.writeUInt32LE(leaf.data.length, entry + 4);
    out.writeUInt32LE(0, entry + 8); // code page
    out.writeUInt32LE(0, entry + 12); // reserved
    leaf.data.copy(out, payloadOffsets[index]);
  });

  return out;
}

/* ---------------------------------------------------------------------- PE */

function stamp(exePath, outPath, info) {
  const exe = fs.readFileSync(exePath);
  if (exe.readUInt16LE(0) !== 0x5a4d) throw new Error('not a PE executable (no MZ header)');
  const peOffset = exe.readUInt32LE(0x3c);
  if (exe.readUInt32LE(peOffset) !== 0x00004550) throw new Error('not a PE executable (no PE header)');

  const coffOffset = peOffset + 4;
  const sectionsCount = exe.readUInt16LE(coffOffset + 2);
  const optionalSize = exe.readUInt16LE(coffOffset + 16);
  const optionalOffset = coffOffset + 20;
  const magic = exe.readUInt16LE(optionalOffset);
  if (magic !== 0x20b) throw new Error('only 64-bit (PE32+) executables are supported');
  const sizeOfHeaders = exe.readUInt32LE(optionalOffset + 60);
  const dataDirOffset = optionalOffset + 112;
  const resourceDirEntry = dataDirOffset + 2 * 8; // index 2 = resources

  const sections = [];
  for (let index = 0; index < sectionsCount; index += 1) {
    const offset = optionalOffset + optionalSize + index * 40;
    sections.push({
      offset,
      virtualSize: exe.readUInt32LE(offset + 8),
      virtualAddress: exe.readUInt32LE(offset + 12),
      rawSize: exe.readUInt32LE(offset + 16),
      rawPointer: exe.readUInt32LE(offset + 20),
    });
  }

  // Existing resources must be dropped: a stamped exe is built from a clean runtime.
  if (exe.readUInt32LE(resourceDirEntry) !== 0) {
    throw new Error('the input already has resources; stamp before any other edit');
  }

  const last = sections[sections.length - 1];
  const lastRawEnd = last.rawPointer + last.rawSize;
  const newVirtualAddress = align(last.virtualAddress + Math.max(last.virtualSize, last.rawSize), 0x1000);
  const newRawPointer = align(Math.max(lastRawEnd, sizeOfHeaders), 0x200);

  // Icons: keep only entries up to 256 px (Windows caps icon dimensions at 256).
  const icons = info.icons
    .filter((icon) => icon.width <= 256 && icon.height <= 256)
    .sort((a, b) => b.width * b.height - a.width * a.height);
  if (!icons.length) throw new Error('no icon at 256 px or smaller was supplied');

  const resources = buildResources({
    icons: icons.map((icon) => icon.bytes),
    iconGroup: groupIcon(icons),
    version: versionResource(info),
    strings: stringTable(info.strings || []),
  });

  const sectionHeaderOffset = optionalOffset + optionalSize + sectionsCount * 40;
  const headerRoom = sizeOfHeaders - sectionHeaderOffset;
  if (headerRoom < 80) throw new Error('no room for another section header');

  const output = Buffer.alloc(newRawPointer + align(resources.length, 0x200));
  exe.copy(output, 0, 0, Math.min(exe.length, newRawPointer));

  // New .rsrc section header.
  const name = Buffer.from('.rsrc\0\0\0', 'latin1');
  name.copy(output, sectionHeaderOffset);
  // IMAGE_SECTION_HEADER: VirtualSize, VirtualAddress, SizeOfRawData, PointerToRawData,
  // PointerToRelocations, PointerToLinenumbers, NumberOfRelocations, NumberOfLinenumbers, Characteristics.
  output.writeUInt32LE(resources.length, sectionHeaderOffset + 8); // VirtualSize
  output.writeUInt32LE(newVirtualAddress, sectionHeaderOffset + 12); // VirtualAddress
  output.writeUInt32LE(align(resources.length, 0x200), sectionHeaderOffset + 16); // SizeOfRawData
  output.writeUInt32LE(newRawPointer, sectionHeaderOffset + 20); // PointerToRawData
  output.writeUInt32LE(0, sectionHeaderOffset + 24); // PointerToRelocations
  output.writeUInt32LE(0, sectionHeaderOffset + 28); // PointerToLinenumbers
  output.writeUInt16LE(0, sectionHeaderOffset + 32); // NumberOfRelocations
  output.writeUInt16LE(0, sectionHeaderOffset + 34); // NumberOfLinenumbers
  output.writeUInt32LE(0x40000040, sectionHeaderOffset + 36); // initialized data | read

  output.writeUInt16LE(sectionsCount + 1, coffOffset + 2);
  // SizeOfImage must cover the new section: end = .rsrc VA + its rounded size.
  const imageEnd = newVirtualAddress + align(resources.length, 0x1000);
  output.writeUInt32LE(imageEnd, optionalOffset + 56); // SizeOfImage
  output.writeUInt32LE(align(resources.length, 0x200), optionalOffset + 64); // SizeOfInitializedData
  output.writeUInt32LE(newVirtualAddress, resourceDirEntry);
  output.writeUInt32LE(resources.length, resourceDirEntry + 4);

  resources.copy(output, newRawPointer);

  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, output);
  return { bytes: output.length, icons: icons.length, section: { size: resources.length, va: newVirtualAddress, raw: newRawPointer } };
}

/* --------------------------------------------------------------------- main */

function readIcon(file) {
  const bytes = fs.readFileSync(file);
  const ext = path.extname(file).toLowerCase();
  if (ext === '.png') {
    const { width, height } = pngSize(bytes);
    return { bytes, width, height };
  }
  if (ext === '.ico' && bytes.readUInt16LE(0) === 0 && bytes.readUInt16LE(2) === 1) {
    const count = bytes.readUInt16LE(4);
    const out = [];
    for (let index = 0; index < count; index += 1) {
      const entry = 6 + index * 16;
      const size = bytes.readUInt32LE(entry + 8);
      const offset = bytes.readUInt32LE(entry + 12);
      const width = bytes.readUInt8(entry) || 256;
      const height = bytes.readUInt8(entry + 1) || 256;
      out.push({ bytes: bytes.subarray(offset, offset + size), width, height });
    }
    return out;
  }
  throw new Error(`unsupported icon format: ${file} (use .png or .ico)`);
}

module.exports = { stamp, readIcon, pngSize, icoFromPngs, versionResource, buildResources };

if (require.main === module) {
  const [, , input, output, iconArg, versionArg, nameArg] = process.argv;
  if (!input || !output) {
    console.error('usage: node scripts/pe-resource.cjs <electron.exe> <out.exe> [icon.png] [version] [productName]');
    process.exit(2);
  }
  const icons = iconArg ? [].concat(readIcon(iconArg)) : [];
  if (!icons.length) {
    console.error('an icon (.png or .ico) is required');
    process.exit(2);
  }
  const version = versionArg || '1.5.8';
  const productName = nameArg || 'Kuro TV';
  const result = stamp(input, output, {
    icons,
    version,
    company: 'Kuro',
    description: `${productName} — desktop`,
    internalName: 'KuroTV',
    copyright: 'GPL-3.0 · Kuro',
    originalFilename: 'Kuro TV.exe',
    productName,
    build: 'desktop',
    strings: ['Kuro TV', 'Kuro TV desktop', '', '', '', '', '', '', '', '', '', '', '', '', '', ''],
  });
  console.log(`[kuro] stamped ${path.basename(output)} (${(result.bytes / 1048576).toFixed(1)} MiB, ${result.icons} icons)`);
}
