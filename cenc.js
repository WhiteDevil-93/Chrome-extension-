// cenc.js -- MPEG-CENC / cbc1 AES-CTR decryption of fragmented MP4, in-page.
//
// The Widevine licence hands back content keys; this turns those keys into
// plaintext samples. It parses the ISO-BMFF boxes it needs (moov/trak/mdia/minf/
// stbl/stsd/encv/sinf/schm/tenc for the default KID, sinf/senc or moof/trun+saiz+
// saio for the per-sample IVs and subsample map) and rewrites the sample data.
//
// Scope: 'cenc'/'cens' (AES-CTR, 8-byte IV) are the tested paths. 'cbcs' (AES-CBC,
// 16-byte IV) uses the same walker and decrypts via WebCrypto AES-CBC, but has not
// been exercised against a real cbcs stream — treat it as best-effort.
//
// No imports: this file is concatenated into background.js by the build so the
// Gecko target can keep loading a classic script.

const CENC_SCHEME_CTR = new Set(['cenc', 'cens']);
// cbcs/cbc1 route through the same code path with AES-CBC, but only cenc/cens
// are exercised by the tests, so treat them as the supported set.

function readU32(bytes, offset) {
  return ((bytes[offset] << 24) >>> 0) + (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) + bytes[offset + 3];
}

function readU64(bytes, offset) {
  return readU32(bytes, offset) * 0x100000000 + readU32(bytes, offset + 4);
}

function boxType(bytes, offset) {
  return String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
}

// Walks the boxes at one level and returns {type, start, bodyStart, end} entries.
// Malformed lengths are clamped rather than trusted, so a lying size cannot walk
// the parser off the end of the buffer.
function walkBoxes(bytes, start, end) {
  const out = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = readU32(bytes, offset);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) break;
      size = readU64(bytes, offset + 8);
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header) break;
    const boxEnd = Math.min(offset + size, end);
    out.push({ type: boxType(bytes, offset), start: offset, bodyStart: offset + header, end: boxEnd });
    offset = boxEnd;
  }
  return out;
}

function findBox(bytes, start, end, type) {
  return walkBoxes(bytes, start, end).find(box => box.type === type) || null;
}

function findPath(bytes, start, end, path) {
  let box = { bodyStart: start, end };
  for (const type of path) {
    box = findBox(bytes, box.bodyStart, box.end, type);
    if (!box) return null;
  }
  return box;
}

// FullBox: version and flags live in the first 4 body bytes.
function fullBoxVersion(bytes, box) {
  return bytes[box.bodyStart];
}

// tenc -> { ivSize, kid, constantIv }
//
// The box is version/flags(4), then four 1-byte fields (reserved or crypt/skip,
// isProtected, ivSize) and the 16-byte KID. Implementations disagree on whether
// one or two bytes precede isProtected in v0, so the KID is located from the end
// of the box, which is stable across both readings.
function parseTenc(bytes, box) {
  const body = bytes.subarray(box.bodyStart, box.end);
  if (body.length < 20) {
    return null;
  }
  const version = body[0];
  // v0/v1 both end with the KID. When isProtected && ivSize==0 a constant IV
  // (1-byte length + bytes) trails it, so the KID shifts earlier.
  const tail = body.length;
  let kidEnd = tail;
  let ivSize = body[tail - 17];
  let isProtected = body[tail - 18];
  if (isProtected === 1 && ivSize === 0) {
    const constantIvSize = body[tail - 1];
    const constantIvStart = tail - 1 - constantIvSize;
    kidEnd = constantIvStart;
    ivSize = body[kidEnd - 17];
    isProtected = body[kidEnd - 18];
  }
  const kid = body.subarray(kidEnd - 16, kidEnd);
  return {
    version,
    ivSize,
    isProtected,
    kid: Array.from(kid, byte => byte.toString(16).padStart(2, '0')).join(''),
  };
}

// Locates the single encryption description in an init segment. Real streams
// carry one active KID per track; multi-KID playlists need lmsg/tenc switching,
// which is not handled here and is reported rather than guessed at.
function parseInitSegment(bytes) {
  const moov = findBox(bytes, 0, bytes.length, 'moov');
  if (!moov) return null;
  const tracks = [];
  for (const trak of walkBoxes(bytes, moov.bodyStart, moov.end).filter(b => b.type === 'trak')) {
    const tkhd = findBox(bytes, trak.bodyStart, trak.end, 'tkhd');
    let trackId = 0;
    if (tkhd) {
      trackId = readU32(bytes, tkhd.bodyStart + (fullBoxVersion(bytes, tkhd) === 1 ? 20 : 12));
    }
    const stsd = findPath(bytes, trak.bodyStart, trak.end, ['mdia', 'minf', 'stbl', 'stsd']);
    if (!stsd) continue;
    for (const sample of walkBoxes(bytes, stsd.bodyStart + 8, stsd.end)) {
      if (sample.type !== 'encv' && sample.type !== 'enca') continue;
      // VisualSampleEntry carries a fixed 78-byte field block before its child
      // boxes; AudioSampleEntry carries 28. Reading from the wrong offset finds
      // the payload half-way through and reads a KID out of video metadata.
      const childStart = sample.type === 'encv'
        ? sample.bodyStart + 78
        : sample.bodyStart + 28;
      const sinf = findBox(bytes, childStart, sample.end, 'sinf');
      if (!sinf) continue;
      const schm = findBox(bytes, sinf.bodyStart, sinf.end, 'schm');
      const schi = findBox(bytes, sinf.bodyStart, sinf.end, 'schi');
      if (!schm || !schi) continue;
      // schm is a FullBox: version/flags(4) then the 4-byte scheme.
      const scheme = String.fromCharCode(
        bytes[schm.bodyStart + 4], bytes[schm.bodyStart + 5],
        bytes[schm.bodyStart + 6], bytes[schm.bodyStart + 7]);
      const tenc = findBox(bytes, schi.bodyStart, schi.end, 'tenc');
      if (!tenc) continue;
      const info = parseTenc(bytes, tenc);
      if (!info) continue;
      tracks.push({ trackId, scheme: scheme || 'cenc', ivSize: info.ivSize || 8, kid: info.kid });
    }
  }
  return tracks;
}

// senc -> [{ iv, subsamples: [{clear, protected}] }]
function parseSenc(bytes, box, ivSize) {
  const flags = readU32(bytes, box.bodyStart) & 0xffffff;
  const sampleCount = readU32(bytes, box.bodyStart + 4);
  let cursor = box.bodyStart + 8;
  const entries = [];
  for (let i = 0; i < sampleCount; i++) {
    if (cursor + ivSize > box.end) break;
    const iv = bytes.subarray(cursor, cursor + ivSize);
    cursor += ivSize;
    const subsamples = [];
    if (flags & 0x2) {
      // subsample_count is uint16; each entry is clear(2) + protected(4).
      if (cursor + 2 > box.end) break;
      const count = (bytes[cursor] << 8) + bytes[cursor + 1];
      cursor += 2;
      for (let s = 0; s < count; s++) {
        if (cursor + 6 > box.end) break;
        const clear = (bytes[cursor] << 8) + bytes[cursor + 1];
        const protectedBytes = readU32(bytes, cursor + 2);
        cursor += 6;
        subsamples.push({ clear, protected: protectedBytes });
      }
      entries.push({ iv, subsamples });
    } else {
      entries.push({ iv, subsamples: [] });
    }
  }
  return entries;
}

function hexToBytes(hex) {
  const clean = String(hex || '').replace(/[^0-9a-f]/gi, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return out;
}

// CENC places the 8-byte IV at the START of the 16-byte counter block and
// counts blocks in the low 64 bits. Left-padding the IV instead puts it in the
// wrong half and every block after the first decrypts to noise.
function counterBlock(ivBytes) {
  const block = new Uint8Array(16);
  const slice = ivBytes.length >= 16 ? ivBytes.subarray(0, 16) : ivBytes;
  block.set(slice, 0);
  return block;
}

async function aesCtrDecrypt(keyBytes, ivBytes, data) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CTR' }, false, ['decrypt']);
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-CTR', counter: counterBlock(ivBytes), length: 64 }, key, data));
}

async function aesCbcDecrypt(keyBytes, ivBytes, data) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-CBC', iv: ivBytes }, key, data));
}

// Decrypts one sample. For AES-CTR the keystream is a single stream over the
// sample: it starts at the sample IV and advances by BYTES, continuing across
// clear runs and across subsamples. Restarting it at block 0 for each protected
// run (or ignoring the intra-block offset after a clear prefix) corrupts
// everything after the first clear byte, which decodes as a broken first frame.
//
// Advancing by bytes is implemented by decrypting the whole sample from the IV
// and using only the bytes that land in protected runs — the keystream position
// is then correct by construction.
async function decryptSample(sample, entry, keyBytes, scheme, _ivSize) {
  const isCtr = CENC_SCHEME_CTR.has(scheme);

  if (isCtr) {
    const wholePlain = await aesCtrDecrypt(keyBytes, entry.iv.subarray(0, 8), sample);
    if (!entry.subsamples || entry.subsamples.length === 0) {
      return wholePlain;
    }
    // Splice: clear runs keep the original bytes, protected runs take the
    // decrypted byte at the same position.
    const out = new Uint8Array(sample.length);
    let at = 0;
    for (const sub of entry.subsamples) {
      const clear = Math.min(sub.clear, sample.length - at);
      out.set(sample.subarray(at, at + clear), at);
      at += clear;
      const protectedEnd = Math.min(at + sub.protected, sample.length);
      out.set(wholePlain.subarray(at, protectedEnd), at);
      at = protectedEnd;
    }
    if (at < sample.length) {
      out.set(sample.subarray(at), at);
    }
    return out;
  }

  // cbcs/cbc1: each protected run is a CBC chain; the IV for the first is the
  // sample IV, and later runs continue from the previous block's ciphertext.
  if (!entry.subsamples || entry.subsamples.length === 0) {
    return aesCbcDecrypt(keyBytes, entry.iv.subarray(0, 16), sample);
  }
  const out = new Uint8Array(sample.length);
  let iv = entry.iv;
  let s2 = 0;
  let d2 = 0;
  for (const sub of entry.subsamples) {
    const clear = Math.min(sub.clear, sample.length - s2);
    out.set(sample.subarray(s2, s2 + clear), d2);
    s2 += clear; d2 += clear;
    if (d2 >= 16) {
      iv = out.subarray(d2 - 16, d2);
    }
    const protectedEnd = Math.min(s2 + sub.protected, sample.length);
    const slice = sample.subarray(s2, protectedEnd);
    if (slice.length > 0) {
      const plain = await aesCbcDecrypt(keyBytes, iv.subarray(0, 16), slice);
      out.set(plain, d2);
      d2 += plain.length;
    }
    s2 = protectedEnd;
  }
  if (s2 < sample.length) {
    out.set(sample.subarray(s2), d2);
  }
  return out;
}

// Decrypts a whole fragmented segment. Returns { bytes, written } where a zero
// `written` means the segment carried no protected samples.
async function decryptSegment(segment, initTracks, keysByKid) {
  const bytes = segment instanceof Uint8Array ? segment : new Uint8Array(segment);
  const output = new Uint8Array(bytes);
  let written = 0;

  const moofs = walkBoxes(bytes, 0, bytes.length).filter(b => b.type === 'moof');
  for (const moof of moofs) {
    for (const traf of walkBoxes(bytes, moof.bodyStart, moof.end).filter(b => b.type === 'traf')) {
      const tfhd = findBox(bytes, traf.bodyStart, traf.end, 'tfhd');
      if (!tfhd) continue;
      const tfFlags = readU32(bytes, tfhd.bodyStart) & 0xffffff;
      let c = tfhd.bodyStart + 4;
      const trackId = readU32(bytes, c);
      const track = initTracks.find(t => t.trackId === trackId);
      if (!track) continue;
      const key = keysByKid.get(track.kid);
      if (!key) continue;

      // Sample data starts at tfhd's base_data_offset when present, otherwise at
      // the moof, then trun's own data_offset shifts it. Ignoring data_offset is
      // what pointed the reader at the mdat header and produced zero written.
      let baseDataOffset = (tfFlags & 0x1) ? readU64(bytes, tfhd.bodyStart + 8) : moof.start;
      const senc = findBox(bytes, traf.bodyStart, traf.end, 'senc');
      if (!senc) continue;
      const entries = parseSenc(bytes, senc, track.ivSize || 8);
      const trun = findBox(bytes, traf.bodyStart, traf.end, 'trun');
      if (!trun) continue;

      const trFlags = readU32(bytes, trun.bodyStart) & 0xffffff;
      const sampleCount = readU32(bytes, trun.bodyStart + 4);
      let pos = trun.bodyStart + 8;
      if (trFlags & 0x1) {
        // Signed offset from baseDataOffset; a negative value is legal.
        const raw = readU32(bytes, pos);
        const signed = raw & 0x80000000 ? raw - 0x100000000 : raw;
        baseDataOffset += signed;
        pos += 4;
      }
      if (trFlags & 0x4) pos += 4;  // first_sample_flags

      // tfhd default_sample_size, when present, applies to every sample that a
      // trun does not size itself.
      let defaultSize;
      if (tfFlags & 0x10) {
        let tfPos = tfhd.bodyStart + 4 + 4;            // version/flags + track_ID
        if (tfFlags & 0x1) tfPos += 8;                 // base_data_offset
        if (tfFlags & 0x2) tfPos += 4;                 // sample_description_index
        if (tfFlags & 0x8) tfPos += 4;                 // default_sample_duration
        if (tfFlags & 0x10) { defaultSize = readU32(bytes, tfPos); }
      }

      let dataPos = baseDataOffset;
      for (let i = 0; i < sampleCount && i < entries.length; i++) {
        let size = defaultSize;
        if (trFlags & 0x100) { pos += 4; }             // sample_duration
        if (trFlags & 0x200) { size = readU32(bytes, pos); pos += 4; }
        if (trFlags & 0x400) { pos += 4; }             // sample_flags
        if (trFlags & 0x800) { pos += 4; }             // sample_composition_time_offset
        if (size === undefined) break;
        const end = Math.min(dataPos + size, bytes.length);
        if (end <= dataPos) break;
        const plain = await decryptSample(
          bytes.subarray(dataPos, end), entries[i], key, track.scheme, track.ivSize);
        output.set(plain, dataPos);
        written += plain.length;
        dataPos = end;
      }
    }
  }
  return { bytes: output, written };
}

// Convenience: derive the key map the decryptor wants from a licence result.
function keysByKidFromLicense(keys) {
  const map = new Map();
  for (const entry of keys || []) {
    if (!entry || !entry.key) continue;
    if (entry.type && entry.type !== 'CONTENT') continue;
    map.set(String(entry.kid || '').toLowerCase(), hexToBytes(entry.key));
  }
  return map;
}
