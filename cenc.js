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
  // Layout, forward from the full box: version/flags(4), reserved(1), and for v1
  // the crypt/skip pattern byte, then isProtected(1), ivSize(1), KID(16), and --
  // when isProtected && ivSize == 0 -- a length-prefixed constant IV. Reading the
  // KID back from the end of the box misreads it whenever a constant IV is
  // present, because that IV is the last 16 bytes and looks exactly like a KID.
  let cursor = 4;
  let pattern = 0;
  if (version === 1) {
    pattern = body[cursor + 1];
    cursor += 2;
  } else {
    // v0 has one reserved byte per spec, but muxers that write two are common
    // enough that the layout is detected instead of assumed. The box length
    // decides when there is no constant IV: one-byte + KID = 19 body bytes past
    // the version/flags word, two-byte = 20. With a constant IV the fields
    // decide, and the spec-conformant one-byte reading is preferred when the
    // fields fit it.
    if (body.length === 23) {
      cursor += 1;
    } else if (body.length === 24) {
      cursor += 2;
    } else {
      const nextProtected = body[cursor + 1];
      const nextIvSize = body[cursor + 2];
      const oneBytePlausible = (nextProtected === 0 || nextProtected === 1) &&
        [0, 8, 16].includes(nextIvSize);
      cursor += oneBytePlausible ? 1 : 2;
    }
  }
  const isProtected = body[cursor];
  let ivSize = body[cursor + 1];
  cursor += 2;
  const kid = body.subarray(cursor, cursor + 16);
  cursor += 16;

  let constantIv = null;
  if (isProtected === 1 && ivSize === 0 && cursor < body.length) {
    const length = body[cursor];
    constantIv = body.subarray(cursor + 1, cursor + 1 + length);
    // ivSize stays 0: with a constant IV, senc carries only the subsample map
  }

  return {
    version,
    ivSize,
    isProtected,
    pattern,
    constantIv,
    kid: Array.from(kid, byte => byte.toString(16).padStart(2, '0')).join('')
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
      tracks.push({
        trackId,
        scheme: scheme || 'cenc',
        ivSize: info.ivSize === undefined ? 8 : info.ivSize,
        pattern: info.pattern || 0,
        constantIv: info.constantIv || null,
        kid: info.kid
      });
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
  // Odd-length hex drops its final nibble; floor instead of letting the
  // constructor truncate so the intent is visible and the length is explicit.
  const out = new Uint8Array(Math.floor(clean.length / 2));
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


// WebCrypto AES-CBC strips PKCS#7 padding from the last block, which is wrong for
// CENC: cbcs encrypts whole 16-byte blocks with no padding at all. A 16-byte-in,
// 16-byte-out block decrypt is required, so the AES-128 core is here (content
// keys are 16 bytes; anything else falls back to WebCrypto).
const AES_SBOX = new Uint8Array(256);
const AES_INV_SBOX = new Uint8Array(256);

function gmul(a, b) {
  let r = 0;
  for (let i = 0; i < 8; i++) {
    if (b & 1) r ^= a;
    const high = a & 0x80;
    a = (a << 1) & 0xff;
    if (high) a ^= 0x1b;
    b >>= 1;
  }
  return r;
}

(() => {
  for (let value = 0; value < 256; value++) {
    let inverse = 0;
    if (value) {
      for (let candidate = 1; candidate < 256; candidate++) {
        if (gmul(value, candidate) === 1) { inverse = candidate; break; }
      }
    }
    const rot = (n) => ((inverse << n) | (inverse >>> (8 - n))) & 0xff;
    AES_SBOX[value] = (inverse ^ rot(1) ^ rot(2) ^ rot(3) ^ rot(4) ^ 0x63) & 0xff;
  }
  for (let i = 0; i < 256; i++) AES_INV_SBOX[AES_SBOX[i]] = i;
})();

function aes128ExpandKey(key) {
  if (key.length !== 16) {
    return null;
  }
  const w = new Uint8Array(176);
  w.set(key);
  let rcon = 1;
  for (let i = 16; i < 176; i += 4) {
    let t0 = w[i - 4], t1 = w[i - 3], t2 = w[i - 2], t3 = w[i - 1];
    if (i % 16 === 0) {
      const tmp = t0;
      t0 = AES_SBOX[t1] ^ rcon; t1 = AES_SBOX[t2]; t2 = AES_SBOX[t3]; t3 = AES_SBOX[tmp];
      rcon = ((rcon << 1) ^ ((rcon & 0x80) ? 0x1b : 0)) & 0xff;
    }
    w[i] = w[i - 16] ^ t0;
    w[i + 1] = w[i - 15] ^ t1;
    w[i + 2] = w[i - 14] ^ t2;
    w[i + 3] = w[i - 13] ^ t3;
  }
  return w;
}

function aes128DecryptBlock(roundKey, input) {
  // state[r][c] = byte r + 4c, as FIPS-197 defines it
  const state = [];
  for (let c = 0; c < 4; c++) {
    state[c] = [];
    for (let r = 0; r < 4; r++) state[c][r] = input[r + 4 * c] ^ roundKey[160 + r + 4 * c];
  }

  for (let round = 9; round >= 1; round--) {
    // InvShiftRows: row r rotates right by r
    const shifted = [];
    for (let c = 0; c < 4; c++) shifted[c] = state[c].slice();
    for (let r = 1; r < 4; r++) {
      for (let c = 0; c < 4; c++) shifted[(c + r) % 4][r] = state[c][r];
    }
    for (let c = 0; c < 4; c++) {
      // InvSubBytes + AddRoundKey
      for (let r = 0; r < 4; r++) state[c][r] = AES_INV_SBOX[shifted[c][r]] ^ roundKey[round * 16 + r + 4 * c];
    }
    // InvMixColumns
    for (let c = 0; c < 4; c++) {
      const a = state[c].slice();
      state[c][0] = gmul(a[0], 14) ^ gmul(a[1], 11) ^ gmul(a[2], 13) ^ gmul(a[3], 9);
      state[c][1] = gmul(a[0], 9) ^ gmul(a[1], 14) ^ gmul(a[2], 11) ^ gmul(a[3], 13);
      state[c][2] = gmul(a[0], 13) ^ gmul(a[1], 9) ^ gmul(a[2], 14) ^ gmul(a[3], 11);
      state[c][3] = gmul(a[0], 11) ^ gmul(a[1], 13) ^ gmul(a[2], 9) ^ gmul(a[3], 14);
    }
  }

  const shifted = [];
  for (let c = 0; c < 4; c++) shifted[c] = state[c].slice();
  for (let r = 1; r < 4; r++) {
    for (let c = 0; c < 4; c++) shifted[(c + r) % 4][r] = state[c][r];
  }
  const out = new Uint8Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) out[r + 4 * c] = AES_INV_SBOX[shifted[c][r]] ^ roundKey[r + 4 * c];
  }
  return out;
}

async function aesCbcDecrypt(keyBytes, ivBytes, data) {
  const roundKey = aes128ExpandKey(keyBytes);
  if (!roundKey) {
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
    return new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-CBC', iv: ivBytes }, key, data));
  }
  const out = new Uint8Array(data.length);
  let previous = ivBytes.subarray(0, 16);
  const block = new Uint8Array(16);
  const blocks = Math.floor(data.length / 16);
  for (let index = 0; index < blocks; index++) {
    const start = index * 16;
    block.set(data.subarray(start, start + 16));
    const plain = aes128DecryptBlock(roundKey, block);
    for (let i = 0; i < 16; i++) out[start + i] = plain[i] ^ previous[i];
    previous = data.subarray(start, start + 16);
  }
  if (data.length % 16) out.set(data.subarray(blocks * 16), blocks * 16);
  return out;
}


// cbcs pattern: only `crypt` of every `crypt + skip` 16-byte blocks are
// encrypted; the rest travel in the clear. Each encrypted block chains from the
// previous one, starting at the constant IV, so the chain is per sample.
async function cbcPatternDecrypt(keyBytes, iv, data, crypt, skip) {
  if (!crypt || !skip) {
    return aesCbcDecrypt(keyBytes, iv.subarray(0, 16), data);
  }
  const out = new Uint8Array(data);
  const blocks = Math.floor(data.length / 16);
  let chain = iv.subarray(0, 16);
  for (let block = 0; block < blocks; block++) {
    if (block % (crypt + skip) >= crypt) {
      continue;
    }
    const slice = data.subarray(block * 16, block * 16 + 16);
    out.set(await aesCbcDecrypt(keyBytes, chain, slice), block * 16);
    chain = slice;
  }
  return out;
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
async function decryptSample(sample, entry, keyBytes, scheme, _ivSize, track) {
  const isCtr = CENC_SCHEME_CTR.has(scheme);

  if (isCtr) {
    // tenc's constant IV is the default when senc carries no per-sample IV
    // (ivSize == 0). A present per-sample IV still wins.
    const constantIv = track && track.constantIv ? track.constantIv : null;
    const sampleIv = (entry && entry.iv && entry.iv.length)
      ? entry.iv
      : (constantIv || new Uint8Array(8));
    const wholePlain = await aesCtrDecrypt(keyBytes, sampleIv.subarray(0, 8), sample);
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
  const constantIv = track && track.constantIv ? track.constantIv : null;
  const pattern = (track && track.pattern) || 0;
  const crypt = pattern >> 4;
  const skip = pattern & 0x0f;
  const sampleIv = (entry && entry.iv && entry.iv.length >= 16)
    ? entry.iv
    : (constantIv || new Uint8Array(16));

  if (!entry.subsamples || entry.subsamples.length === 0) {
    return cbcPatternDecrypt(keyBytes, sampleIv, sample, crypt, skip);
  }
  const out = new Uint8Array(sample.length);
  let iv = sampleIv;
  let s2 = 0;
  let d2 = 0;
  for (const sub of entry.subsamples) {
    const clear = Math.min(sub.clear, sample.length - s2);
    out.set(sample.subarray(s2, s2 + clear), d2);
    s2 += clear; d2 += clear;
    const protectedEnd = Math.min(s2 + sub.protected, sample.length);
    const slice = sample.subarray(s2, protectedEnd);
    if (slice.length > 0) {
      const plain = await cbcPatternDecrypt(keyBytes, iv, slice, crypt, skip);
      out.set(plain, d2);
      d2 += plain.length;
      // The next run chains from this run's last CIPHERTEXT block. Reading it
      // out of `out` took the plaintext, which decrypts the next run wrongly.
      // Only take the last 16 bytes when the run actually carries them: a short
      // run's last 16 bytes ending at protectedEnd would include clear-run bytes.
      if (slice.length >= 16) {
        iv = sample.subarray(protectedEnd - 16, protectedEnd);
      }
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

      const senc = findBox(bytes, traf.bodyStart, traf.end, 'senc');
      if (!senc) continue;
      const entries = parseSenc(bytes, senc, track.ivSize ?? 8);
      const truns = walkBoxes(bytes, traf.bodyStart, traf.end).filter(b => b.type === 'trun');
      if (!truns.length) continue;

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

      // senc entries are ordered across the whole traf, not restarted for each
      // trun. Each trun has its own data_offset and its own FullBox version.
      let entryIndex = 0;
      for (const trun of truns) {
        const trVersion = fullBoxVersion(bytes, trun);
        const trFlags = readU32(bytes, trun.bodyStart) & 0xffffff;
        const sampleCount = readU32(bytes, trun.bodyStart + 4);
        let pos = trun.bodyStart + 8;
        let baseDataOffset = (tfFlags & 0x1) ? readU64(bytes, tfhd.bodyStart + 8) : moof.start;
        if (trFlags & 0x1) {
          // Signed offset from baseDataOffset; a negative value is legal.
          const raw = readU32(bytes, pos);
          const signed = raw & 0x80000000 ? raw - 0x100000000 : raw;
          baseDataOffset += signed;
          pos += 4;
        }
        if (trFlags & 0x4) pos += 4;  // first_sample_flags

        let dataPos = baseDataOffset;
        for (let i = 0; i < sampleCount && entryIndex < entries.length; i++) {
          const entry = entries[entryIndex++];
          let size = defaultSize;
          if (trFlags & 0x100) { pos += 4; }             // sample_duration
          if (trFlags & 0x200) { size = readU32(bytes, pos); pos += 4; }
          if (trFlags & 0x400) { pos += 4; }             // sample_flags
          if (trFlags & 0x800) {
            // v0 carries a signed 32-bit composition offset; v1 carries a
            // signed 64-bit offset. It affects timing, not the byte position,
            // but its width still has to be skipped correctly.
            pos += trVersion === 1 ? 8 : 4;
          }
          if (size === undefined) break;
          const end = Math.min(dataPos + size, bytes.length);
          if (end <= dataPos) break;
          const plain = await decryptSample(
            bytes.subarray(dataPos, end), entry, key, track.scheme, track.ivSize, track);
          // M-32: a truncated or mis-sized sample used to surface as a bare
          // RangeError from output.set. Name the failure at the sample instead.
          if (dataPos + plain.length > output.length) {
            throw new RangeError(
              `sample at ${dataPos} decrypts to ${plain.length} bytes but only ` +
              `${output.length - dataPos} remain in the output buffer`);
          }
          output.set(plain, dataPos);
          written += plain.length;
          dataPos = end;
        }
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
