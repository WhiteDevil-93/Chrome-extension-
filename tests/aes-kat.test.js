'use strict';

// M-32: the pure-JS AES-128 block core ships behind two entry points
// (lib/aes-ecb.js directly, lib/widevine-web.js re-exported) and had no
// known-answer test. The FIPS-197 Appendix B vector pins both, so a refactor
// of either entry cannot drift the other's contract silently. cenc.js's AES
// route is WebCrypto (crypto.subtle); a KAT there would pin the browser's
// crypto library, not this repo's code — tests/cenc.test.js owns that path.
const ecbCore = require('../lib/aes-ecb.js');
const widevineCore = require('../lib/widevine-web.js');

const KEY = Uint8Array.from([
  0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07,
  0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f
]);
const PLAIN = Uint8Array.from([
  0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77,
  0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff
]);
const CIPHER = Uint8Array.from([
  0x69, 0xc4, 0xe0, 0xd8, 0x6a, 0x7b, 0x04, 0x30,
  0xd8, 0xcd, 0xb7, 0x80, 0x70, 0xb4, 0xc5, 0x5a
]);

describe('lib/aes-ecb.js AES-128 block core', () => {
  test('encryptBlock matches the FIPS-197 vector', () => {
    const w = ecbCore.aesExpandKey(KEY);
    expect(Array.from(ecbCore.aesEncryptBlock(w, PLAIN))).toEqual(Array.from(CIPHER));
  });

  test('decryptBlock inverts the published ciphertext', () => {
    const w = ecbCore.aesExpandKey(KEY);
    expect(Array.from(ecbCore.aesDecryptBlock(w, CIPHER))).toEqual(Array.from(PLAIN));
  });
});

describe('lib/widevine-web.js AES core through its own surface', () => {
  test('cmac matches the RFC 4493 vector (same AES core underneath)', async () => {
    // RFC 4493 §4: K=2b7e...4f3c over the 16-byte example message.
    const rfcKey = Uint8Array.from([
      0x2b, 0x7e, 0x15, 0x16, 0x28, 0xae, 0xd2, 0xa6,
      0xab, 0xf7, 0x15, 0x88, 0x09, 0xcf, 0x4f, 0x3c
    ]);
    const message = Uint8Array.from([
      0x6b, 0xc1, 0xbe, 0xe2, 0x2e, 0x40, 0x9f, 0x96,
      0xe9, 0x3d, 0x7e, 0x11, 0x73, 0x93, 0x17, 0x2a
    ]);
    const expected = [
      0x07, 0x0a, 0x16, 0xb4, 0x6b, 0x4d, 0x41, 0x44,
      0xf7, 0x9b, 0xdd, 0x9d, 0xd0, 0x4a, 0x28, 0x7c
    ];
    const tag = await widevineCore.cmac(rfcKey, message);
    expect(Array.from(tag)).toEqual(expected);
  });
});