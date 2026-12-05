// Shared XPI/zip packing. Firefox's about:addons "Install Add-on From File" expects the
// manifest at the archive root with no wrapping folder, which is what this produces.
//
// Implemented directly on node:zlib so the build has no packaging dependency.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

let crcTable = null;
function crc32(buf) {
  if (!crcTable) {
    crcTable = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c;
    }
  }
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ buf[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

// readdirSync hands back whatever order the filesystem keeps — NTFS and ext4 do
// not agree — and the archive's bytes depend on that order. Sorting makes the
// package a function of its contents, which is what lets a CI job on Linux compare
// a freshly built archive against the one committed from Windows.
function collect(dir, prefix, out) {
  const items = fs.readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const item of items) {
    const full = path.join(dir, item.name);
    const name = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isSymbolicLink()) {
      // M-89: a symlinked entry reads through to whatever the link points at.
      // An archive is a statement about these bytes, not about a path.
      console.warn(`xpi: skipping symlink ${name}`);
      continue;
    }
    if (item.isDirectory()) collect(full, name, out);
    else out.push({ full, name });
  }
  return out;
}

export function packXpi(srcDir, outXpi) {
  // M-89: verify the archive is an extension before packing one. A missing or
  // malformed manifest at the root produces an xpi nothing will install, and
  // the failure is cheaper here than in a store review.
  const manifestPath = path.join(srcDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`xpi: ${srcDir} has no manifest.json at the archive root`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  for (const field of ['name', 'version', 'manifest_version']) {
    if (manifest[field] === undefined) {
      throw new Error(`xpi: manifest.json is missing "${field}"`);
    }
  }
  const background = manifest.background || {};
  const scripts = [
    ...(Array.isArray(background.scripts) ? background.scripts : []),
    ...(background.service_worker ? [background.service_worker] : [])
  ];
  for (const script of scripts) {
    if (!fs.existsSync(path.join(srcDir, script))) {
      throw new Error(`xpi: manifest names ${script} but it is not in ${srcDir}`);
    }
  }
  const entries = collect(srcDir, '', []);
  // M-143: every entry is read whole into memory and deflated. A ceiling on
  // count and bytes keeps a misconfigured source dir from turning a pack into
  // an OOM; the xpi is an extension, not a disk image.
  const MAX_ENTRIES = 2048;
  const MAX_ENTRY_BYTES = 256 * 1024 * 1024;
  const MAX_TOTAL_BYTES = 512 * 1024 * 1024;
  if (entries.length > MAX_ENTRIES) {
    throw new Error(`xpi: ${entries.length} entries exceeds the ${MAX_ENTRIES} ceiling`);
  }
  let totalBytes = 0;
  for (const e of entries) {
    const size = fs.statSync(e.full).size;
    if (size > MAX_ENTRY_BYTES) {
      throw new Error(`xpi: ${e.name} is ${size} bytes; over the ${MAX_ENTRY_BYTES} per-file ceiling`);
    }
    totalBytes += size;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new Error(`xpi: source tree exceeds the ${MAX_TOTAL_BYTES} total ceiling`);
    }
  }
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const e of entries) {
    const data = fs.readFileSync(e.full);
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const nameBuf = Buffer.from(e.name, 'utf8');
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);   // UTF-8 filename
    local.writeUInt16LE(8, 8);        // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);    // 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(deflated.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, deflated);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(deflated.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + deflated.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);

  fs.mkdirSync(path.dirname(outXpi), { recursive: true });
  fs.writeFileSync(outXpi, Buffer.concat([...locals, centralBuf, end]));

  return { entryCount: entries.length };
}
