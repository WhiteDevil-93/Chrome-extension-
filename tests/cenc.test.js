'use strict';

// cenc.js is concatenated into background.js at build time, so it is loaded here
// the same way background-functions.test.js loads that file: as source in a vm
// context with only the globals a service worker actually has.
//
// The decryptor is verified against a synthetic segment where every byte is
// constructed here, so a wrong key, IV layout or subsample offset shows up as a
// byte mismatch rather than as "video looks a bit odd".

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { webcrypto } = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const EXPORTS = [
  'walkBoxes', 'findBox', 'parseInitSegment', 'parseSenc', 'parseTenc',
  'decryptSegment', 'decryptSample', 'keysByKidFromLicense', 'readU32'
];

function loadCenc() {
  const source = fs.readFileSync(path.join(ROOT, 'cenc.js'), 'utf8');
  const sandbox = {
    crypto: webcrypto, Uint8Array, Map, Set, Array, String, Math, Number,
    console: { log() {}, warn() {}, error() {} }
  };
  const context = vm.createContext(sandbox);
  return new vm.Script(`${source}\n;({ ${EXPORTS.join(', ')} });`).runInContext(context);
}

const cenc = loadCenc();

const KID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const KEY = Buffer.from('00112233445566778899aabbccddeeff', 'hex');

const u32 = value => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value >>> 0);
  return buffer;
};
const box = (type, ...parts) => Buffer.concat([
  u32(8 + parts.reduce((sum, part) => sum + part.length, 0)),
  Buffer.from(type, 'latin1'),
  ...parts
]);
// version and flags share one 32-bit word, so they are written as a unit.
const fullBox = (type, version, flags, ...parts) =>
  box(type, u32(((version << 24) | flags) >>> 0), ...parts);

// CENC puts the 8-byte IV in the high half of the counter block and counts in
// the low 64 bits.
const ctrIv = iv => Buffer.concat([iv, Buffer.alloc(8)]);

function buildFixture(plainSamples, ivs) {
  const cipher = plainSamples.map((plain, index) => {
    const out = Buffer.from(plain);
    // Encrypt the whole sample from the IV, then keep only the protected run.
    // The counter advances by BYTE POSITION within the sample, so the protected
    // run starting at offset 5 uses the keystream from byte 5 onward — not a
    // keystream restarted at block 0. Getting this wrong is indistinguishable
    // from a wrong key once it is written to disk.
    const enc = crypto.createCipheriv('aes-128-ctr', KEY, ctrIv(ivs[index]));
    const applied = Buffer.concat([enc.update(plain), enc.final()]);
    applied.subarray(5).copy(out, 5);
    return out;
  });
  const sizes = cipher.map(sample => sample.length);

  const tenc = fullBox('tenc', 0, 0, Buffer.from([0, 0, 1, 8]), Buffer.from(KID, 'hex'));
  const schm = fullBox('schm', 0, 0, Buffer.from('cenc', 'latin1'), u32(0x10000));
  const sinf = box('sinf', schm, box('schi', tenc));
  const sampleEntry = box('encv', Buffer.alloc(78, 0), sinf);
  const stsd = fullBox('stsd', 0, 0, u32(1), sampleEntry);

  // tkhd v0 body: ver/flags(4) creation(4) modification(4) track_ID(4)
  const tkhdBody = Buffer.alloc(80, 0);
  tkhdBody.writeUInt32BE(1, 8);
  const trak = box('trak', fullBox('tkhd', 0, 0, tkhdBody),
    box('mdia', box('minf', box('stbl', stsd))));
  const init = box('moov', trak);

  const tfhd = fullBox('tfhd', 0, 0x020000, u32(1)); // default-base-is-moof
  const sencBody = Buffer.concat([
    u32(cipher.length),
    ...ivs.map((iv, index) => Buffer.concat([
      iv, Buffer.from([0, 1]), Buffer.from([0, 5]), u32(sizes[index] - 5)
    ]))
  ]);
  const senc = fullBox('senc', 0, 0x2, sencBody);

  // Size the moof once without data_offset, then again with it: adding the
  // field grows the box by 4, which shifts the mdat the offset must point at.
  const sizingTrun = fullBox('trun', 0, 0x200, u32(cipher.length), ...sizes.map(u32));
  const sizingMoof = box('moof', box('traf', tfhd, sizingTrun, senc));
  const dataOffset = sizingMoof.length + 4 + 8;

  const trun = fullBox('trun', 0, 0x201, u32(cipher.length), u32(dataOffset), ...sizes.map(u32));
  const moof = box('moof', box('traf', tfhd, trun, senc));
  const segment = Buffer.concat([moof, box('mdat', ...cipher)]);
  return { init, segment, moofLength: moof.length, plainSamples, cipher, tfhd, senc };
}

// Two truns exercise both cross-trun senc indexing and the versioned
// composition-offset width. The first trun has two samples, so a v1 reader
// that skips four rather than eight bytes misreads the second sample size.
function buildTrunVariant(fixture, version) {
  const groups = [[0, 1], [2]];
  const makeTruns = offsets => groups.map((group, groupIndex) => {
    const parts = [u32(group.length), u32(offsets ? offsets[groupIndex] : 0)];
    for (const index of group) {
      parts.push(u32(fixture.plainSamples[index].length));
      parts.push(Buffer.alloc(version === 1 ? 8 : 4, 0));
    }
    return fullBox('trun', version, 0xa01, ...parts);
  });
  const sizingMoof = box('moof', box('traf', fixture.tfhd, ...makeTruns(null), fixture.senc));
  const offsets = [];
  let dataOffset = sizingMoof.length + 8; // moof followed by mdat header
  for (const group of groups) {
    offsets.push(dataOffset);
    dataOffset += group.reduce((sum, index) => sum + fixture.plainSamples[index].length, 0);
  }
  const moof = box('moof', box('traf', fixture.tfhd, ...makeTruns(offsets), fixture.senc));
  return {
    init: fixture.init,
    segment: Buffer.concat([moof, box('mdat', ...fixture.cipher)]),
    moofLength: moof.length,
    plainSamples: fixture.plainSamples
  };
}

const toU8 = buffer => new Uint8Array(buffer.buffer.slice(
  buffer.byteOffset, buffer.byteOffset + buffer.length));

describe('CENC container parsing', () => {
  test('the init segment yields the track id, scheme, IV size and KID', () => {
    const { init } = buildFixture([Buffer.alloc(40, 1)], [Buffer.alloc(8, 2)]);
    const tracks = cenc.parseInitSegment(toU8(init));
    expect(tracks).toHaveLength(1);
    expect(tracks[0]).toMatchObject({ trackId: 1, scheme: 'cenc', ivSize: 8, kid: KID });
  });

  test('a truncated buffer is walked without throwing', () => {
    const { init } = buildFixture([Buffer.alloc(40, 1)], [Buffer.alloc(8, 2)]);
    const truncated = toU8(init.subarray(0, 26));
    expect(() => cenc.walkBoxes(truncated, 0, truncated.length)).not.toThrow();
  });

  test('a zero-size box is read as running to the end of its parent', () => {
    const inner = Buffer.concat([u32(0), Buffer.from('free', 'latin1'), Buffer.alloc(8, 0)]);
    const outer = Buffer.concat([u32(8 + inner.length), Buffer.from('moov', 'latin1'), inner]);
    const boxes = cenc.walkBoxes(toU8(outer), 0, outer.length);
    expect(boxes.map(entry => entry.type)).toEqual(['moov']);
  });

  test('a box claiming more bytes than exist is clamped, not honoured', () => {
    const liar = Buffer.concat([u32(9999), Buffer.from('trak', 'latin1'), Buffer.alloc(4)]);
    const boxes = cenc.walkBoxes(toU8(liar), 0, liar.length);
    expect(boxes[0].end).toBe(liar.length);
  });
});

describe('CENC sample decryption', () => {
  const ivs = [
    Buffer.from('1020304050607080', 'hex'),
    Buffer.from('a0b0c0d0e0f00102', 'hex'),
    Buffer.from('ffeeddccbbaa9988', 'hex')
  ];
  const plains = [300, 337, 374].map((length, index) => {
    const sample = Buffer.alloc(length);
    for (let i = 0; i < length; i++) sample[i] = (index * 31 + i * 7) & 0xff;
    return sample;
  });

  test('every sample round-trips byte-for-byte, clear and protected runs alike', async () => {
    const fixture = buildFixture(plains, ivs);
    const segment = toU8(fixture.segment);
    const tracks = cenc.parseInitSegment(toU8(fixture.init));
    const keys = cenc.keysByKidFromLicense([{ type: 'CONTENT', kid: KID, key: KEY.toString('hex') }]);

    const result = await cenc.decryptSegment(segment, tracks, keys);
    const out = Buffer.from(result.bytes);

    expect(result.written).toBe(plains.reduce((sum, sample) => sum + sample.length, 0));

    let cursor = fixture.moofLength + 8;
    for (const plain of plains) {
      const actual = out.subarray(cursor, cursor + plain.length);
      expect(actual.equals(plain)).toBe(true);
      // The 5 clear bytes must be untouched ciphertext-to-clear.
      expect(actual.subarray(0, 5).equals(plain.subarray(0, 5))).toBe(true);
      cursor += plain.length;
    }
  });

  test('the wrong KID leaves the segment untouched instead of corrupting it', async () => {
    const fixture = buildFixture(plains, ivs);
    const segment = toU8(fixture.segment);
    const tracks = cenc.parseInitSegment(toU8(fixture.init));
    const keys = cenc.keysByKidFromLicense([
      { type: 'CONTENT', kid: 'ffffffffffffffffffffffffffffffff', key: KEY.toString('hex') }
    ]);

    const result = await cenc.decryptSegment(segment, tracks, keys);
    expect(result.written).toBe(0);
    expect(Buffer.from(result.bytes).equals(Buffer.from(segment))).toBe(true);
  });

  test('the wrong key produces different plaintext, never a throw', async () => {
    const fixture = buildFixture(plains, ivs);
    const segment = toU8(fixture.segment);
    const tracks = cenc.parseInitSegment(toU8(fixture.init));
    const keys = cenc.keysByKidFromLicense([
      { type: 'CONTENT', kid: KID, key: 'ffeeddccbbaa99887766554433221100' }
    ]);

    const result = await cenc.decryptSegment(segment, tracks, keys);
    const out = Buffer.from(result.bytes);
    const first = out.subarray(fixture.moofLength + 8, fixture.moofLength + 8 + 16);
    expect(first.equals(plains[0].subarray(0, 16))).toBe(false);
  });

  test('only CONTENT keys are used, so a signing key cannot be mistaken for one', () => {
    const keys = cenc.keysByKidFromLicense([
      { type: 'SIGNING', kid: 'aa'.repeat(16), key: '11'.repeat(16) },
      { type: 'CONTENT', kid: KID, key: '22'.repeat(16) }
    ]);
    expect(keys.size).toBe(1);
    expect(keys.has(KID)).toBe(true);
  });

  test('the counter advances by byte position, not per subsample', async () => {
    // A sample whose protected run starts at a non-block offset. Restarting the
    // keystream at block 0 for the run leaves everything past the clear prefix
    // corrupt, which decodes as a slightly broken first frame rather than an
    // obvious failure.
    const plain = Buffer.alloc(64);
    for (let i = 0; i < plain.length; i++) plain[i] = (i * 5) & 0xff;
    const iv = Buffer.from('0f0e0d0c0b0a0908', 'hex');

    // Encrypt from the IV across the whole sample, keep bytes 19..end protected.
    const enc = crypto.createCipheriv('aes-128-ctr', KEY, ctrIv(iv));
    const applied = Buffer.concat([enc.update(plain), enc.final()]);
    const cipherSample = Buffer.from(plain);
    applied.subarray(19).copy(cipherSample, 19);

    const fixture = { iv, cipherSample };
    const out = await cenc.decryptSample(
      toU8(fixture.cipherSample),
      { iv: new Uint8Array(iv), subsamples: [{ clear: 19, protected: 45 }] },
      new Uint8Array(KEY), 'cenc', 8);

    expect(Buffer.from(out).equals(plain)).toBe(true);
  });

  test('clear bytes are copied through untouched', async () => {
    const plain = Buffer.alloc(32, 0x41);
    const iv = Buffer.alloc(8, 0x22);
    const enc = crypto.createCipheriv('aes-128-ctr', KEY, ctrIv(iv));
    const applied = Buffer.concat([enc.update(plain), enc.final()]);
    const cipherSample = Buffer.from(plain);
    applied.subarray(8).copy(cipherSample, 8);

    const out = await cenc.decryptSample(
      toU8(cipherSample),
      { iv: new Uint8Array(iv), subsamples: [{ clear: 8, protected: 24 }] },
      new Uint8Array(KEY), 'cenc', 8);

    expect(Buffer.from(out).subarray(0, 8).equals(plain.subarray(0, 8))).toBe(true);
  });

  test('a sample shorter than its declared clear prefix is not over-read', async () => {
    const short = [Buffer.alloc(3, 9)];
    const fixture = buildFixture(short, [Buffer.alloc(8, 4)]);
    const segment = toU8(fixture.segment);
    const tracks = cenc.parseInitSegment(toU8(fixture.init));
    const keys = cenc.keysByKidFromLicense([{ type: 'CONTENT', kid: KID, key: KEY.toString('hex') }]);
    const result = await cenc.decryptSegment(segment, tracks, keys);
    expect(result.bytes.length).toBe(segment.length);
  });

  // Geometry lifted from a live Bitmovin segment: 100 samples, a moof of 4705
  // bytes, data starting 4713 in, and a first sample whose clear/protected runs
  // are 18/736 then 6/1136 (clear 18 is not block-aligned). This is the shape
  // that exposed the counter-offset bug; synthetic fixtures had missed it.
  test('real-world subsample geometry (18/736, 6/1136) round-trips exactly', async () => {
    const realEntry = {
      iv: Buffer.from('660a27a389be8cd8', 'hex'),
      subsamples: [{ clear: 18, protected: 736 }, { clear: 6, protected: 1136 }]
    };
    const total = 18 + 736 + 6 + 1136;
    const plain = Buffer.alloc(total);
    for (let i = 0; i < total; i++) plain[i] = (i * 11 + 7) & 0xff;

    const enc = crypto.createCipheriv('aes-128-ctr', KEY, ctrIv(realEntry.iv));
    const applied = Buffer.concat([enc.update(plain), enc.final()]);
    const cipherSample = Buffer.from(plain);
    let at = 0;
    for (const sub of realEntry.subsamples) {
      at += sub.clear;
      applied.subarray(at, at + sub.protected).copy(cipherSample, at);
      at += sub.protected;
    }

    const out = await cenc.decryptSample(
      toU8(cipherSample), { iv: new Uint8Array(realEntry.iv), subsamples: realEntry.subsamples },
      new Uint8Array(KEY), 'cenc', 8);

    expect(Buffer.from(out).equals(plain)).toBe(true);
  });
});

describe('cbcs cross-subsample chaining', () => {
  // AES-CBC chains from the previous CIPHERTEXT block. A protected run that
  // follows another one must continue from the first run's last ciphertext
  // block; plaintext there decrypts the second run with the wrong IV.
  const zeroIv = Buffer.alloc(16);

  function encrypt(plain, iv, key) {
    const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
    cipher.setAutoPadding(false);
    return Buffer.concat([cipher.update(plain), cipher.final()]);
  }

  test('two protected runs in one sample each decrypt with their own chain', async () => {
    const rawA = Buffer.alloc(32, 0x11);
    const rawB = Buffer.alloc(32, 0x22);
    const encryptA = encrypt(rawA, zeroIv, KEY);
    const encryptB = encrypt(rawB, encryptA.subarray(16), KEY);
    const cipherSample = Buffer.concat([encryptA, encryptB]);

    const out = await cenc.decryptSample(
      new Uint8Array(cipherSample),
      { iv: new Uint8Array(zeroIv), subsamples: [{ clear: 0, protected: 32 }, { clear: 0, protected: 32 }] },
      new Uint8Array(KEY), 'cbcs', 16, { pattern: 0x10 }
    );

    expect(Buffer.from(out).equals(Buffer.concat([rawA, rawB]))).toBe(true);
  });

  test('v0/v1 composition widths and multiple truns preserve every sample', async () => {
    const plains = [Buffer.alloc(40, 1), Buffer.alloc(48, 2), Buffer.alloc(56, 3)];
    const ivs = [Buffer.alloc(8, 4), Buffer.alloc(8, 5), Buffer.alloc(8, 6)];
    for (const version of [0, 1]) {
      const fixture = buildTrunVariant(buildFixture(plains, ivs), version);
      const tracks = cenc.parseInitSegment(toU8(fixture.init));
      const keys = cenc.keysByKidFromLicense([{ type: 'CONTENT', kid: KID, key: KEY.toString('hex') }]);
      const result = await cenc.decryptSegment(toU8(fixture.segment), tracks, keys);
      const out = Buffer.from(result.bytes);
      expect(result.written).toBe(plains.reduce((sum, sample) => sum + sample.length, 0));
      let cursor = fixture.moofLength + 8;
      for (const plain of plains) {
        expect(out.subarray(cursor, cursor + plain.length).equals(plain)).toBe(true);
        cursor += plain.length;
      }
    }
  });

  test('constant IV is used when senc has no per-sample IV', async () => {
    const plain = Buffer.from('constant-iv-payload');
    const constantIv = Buffer.from('1020304050607080', 'hex');
    const cipher = crypto.createCipheriv('aes-128-ctr', KEY, ctrIv(constantIv));
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    const out = await cenc.decryptSample(
      new Uint8Array(encrypted),
      { iv: new Uint8Array(0), subsamples: [] },
      new Uint8Array(KEY), 'cenc', 0, { constantIv: new Uint8Array(constantIv) });
    expect(Buffer.from(out).equals(plain)).toBe(true);
  });
});
