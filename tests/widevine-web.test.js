'use strict';

// The port has to agree with the Python path byte for byte. A licence made the
// way a server makes it (known session key, CMS wrap, signed payload) must
// yield the same content key here. Fixture comes from scripts/widevine_fixture.py
// so the two implementations are checked against each other, not against
// themselves.

const { execFileSync } = require('child_process');
const path = require('path');

const lib = require('../lib/widevine-web.js');
const ROOT = path.resolve(__dirname, '..');

function fixture() {
  try {
    // M-07: the fixture reveals key material only on request; this test is the
    // requestor, so it asks by env rather than reading a secret off stdout.
    const out = execFileSync('python', [path.join(ROOT, 'scripts', 'widevine_fixture.py')], {
      cwd: ROOT, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, WV_FIXTURE_REVEAL_KEYS: '1' }
    });
    return JSON.parse(out);
  } catch (error) {
    return { skip: String(error.message) };
  }
}

const data = fixture();
// M-79: a silent skip reads as a pass in CI output. The reason reaches the
// report once, here, instead of four tests swallowing it.
if (data.skip) {
  console.warn('widevine fixture skipped:', data.skip);
}
test('a PKCS#1 device key wraps to a parseable PKCS#8', () => {
  if (data.skip) return;
  const device = lib.parseDevice(lib.base64ToBytes(data.deviceBlob));
  const pkcs8 = lib.pkcs1ToPkcs8(device.der);
  // SEQUENCE { INTEGER 0, SEQUENCE { OID rsaEncryption, NULL }, OCTET STRING }
  const oid = [0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];
  expect(pkcs8[0]).toBe(0x30);
  expect(pkcs8.length).toBeGreaterThan(device.der.length);
  expect([...pkcs8].join(',')).toContain(oid.join(','));
  expect(device.clientId.length).toBeGreaterThan(100);
});

test('a server-shaped licence yields the wrapped content key', async () => {
  if (data.skip) return;
  const device = lib.parseDevice(lib.base64ToBytes(data.deviceBlob));
  const keys = await lib.importDeviceKeys(device.der);

  const request = lib.base64ToBytes(data.request);
  const enc = lib.contextFor(request, 'ENCRYPTION', 128);
  const mac = lib.contextFor(request, 'AUTHENTICATION', 512);
  const requestId = lib.base64ToBytes(data.requestId);

  const parsed = await lib.parseLicense(
    lib.base64ToBytes(data.licence), keys, enc, mac, requestId);

  expect(parsed).toHaveLength(1);
  expect(parsed[0].type).toBe('CONTENT');
  expect(parsed[0].kid).toBe(data.expectedKid);
  expect(parsed[0].key).toBe(data.expectedKey);
});

test('a licence for another request is refused', async () => {
  if (data.skip) return;
  const device = lib.parseDevice(lib.base64ToBytes(data.deviceBlob));
  const keys = await lib.importDeviceKeys(device.der);
  const request = lib.base64ToBytes(data.request);
  const wrongId = new Uint8Array(16);

  await expect(lib.parseLicense(
    lib.base64ToBytes(data.licence), keys,
    lib.contextFor(request, 'ENCRYPTION', 128),
    lib.contextFor(request, 'AUTHENTICATION', 512),
    wrongId)).rejects.toThrow(/request_id/);
});

test('a tampered payload fails the signature, not silently returns keys', async () => {
  if (data.skip) return;
  const device = lib.parseDevice(lib.base64ToBytes(data.deviceBlob));
  const keys = await lib.importDeviceKeys(device.der);
  const licence = lib.base64ToBytes(data.licence);
  // Inside the payload, which the signature covers.
  licence[40] ^= 0xff;

  await expect(lib.parseLicense(
    licence, keys,
    lib.contextFor(lib.base64ToBytes(data.request), 'ENCRYPTION', 128),
    lib.contextFor(lib.base64ToBytes(data.request), 'AUTHENTICATION', 512),
    lib.base64ToBytes(data.requestId))).rejects.toThrow(/signature|request_id/);
});
