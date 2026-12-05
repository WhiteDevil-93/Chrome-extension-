// lib/widevine-web.js -- the Widevine L3 exchange, entirely in the worker.
//
// The native host does this today (native-host/widevine.py) and does it well.
// Gecko builds refuse every native path, so on Tor there was no licence
// exchange at all and every DRM stream was "unplayable". This is the same
// protocol translated: parse the .wvd, build and sign the challenge, unwrap the
// session key, verify the licence, unwrap the content keys.
//
// What it cannot do, stated once: L3 only. An L1 device blob will parse and
// then produce keys no CDM will accept, exactly as on the native path.

// The AES core is inlined beside this file in the worker and require()d in
// tests; there is no import in either context.
const AES = (typeof module !== 'undefined' && module.exports)
  ? require('./aes-ecb.js')
  : { aesExpandKey, aesEncryptBlock, aesDecryptBlock };

const WV_STREAMING = 1;
const WV_LICENSE = 2;
// The SignedMessage type for the outgoing license challenge is what pywidevine
// and the native host build (LICENSE_REQUEST = 1); WV_LICENSE is only for the
// incoming licence parse. They are the same varint as values, different roles.
const LICENSE_REQUEST = 1;

// ---- protobuf ------------------------------------------------------------

function varint(value) {
  const out = [];
  let v = value >>> 0;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Uint8Array.from(out);
}

function tag(field, wire) {
  return varint((field << 3) | wire);
}

function encBytes(field, payload) {
  return concat(tag(field, 2), varint(payload.length), payload);
}

function encInt(field, value) {
  return concat(tag(field, 0), varint(value));
}

function concat(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

// { field: [values] } — values are Uint8Array for wire 2, numbers for wire 0.
function decodeMessage(buf) {
  const fields = {};
  let at = 0;
  while (at < buf.length) {
    let [key, next] = readVarint(buf, at);
    if (next === null) break;
    at = next;
    const field = key >>> 3;
    const wire = key & 7;
    if (wire === 0) {
      const [value, after] = readVarint(buf, at);
      if (after === null) break;
      at = after;
      (fields[field] = fields[field] || []).push(value);
    } else if (wire === 2) {
      const [len, after] = readVarint(buf, at);
      if (after === null || after + len > buf.length) break;
      at = after;
      (fields[field] = fields[field] || []).push(buf.subarray(at, at + len));
      at += len;
    } else if (wire === 5) {
      at += 4;
    } else if (wire === 1) {
      at += 8;
    } else {
      break;
    }
  }
  return fields;
}

function readVarint(buf, at) {
  let value = 0;
  let shift = 0;
  let pos = at;
  while (pos < buf.length) {
    const byte = buf[pos++];
    value += (byte & 0x7f) * Math.pow(2, shift);
    if (!(byte & 0x80)) return [value, pos];
    shift += 7;
    if (shift > 56) break;
  }
  return [0, null];
}

function first(buf, field) {
  const list = decodeMessage(buf)[field];
  return list && list.length ? list[0] : null;
}

function firstBytes(buf, field) {
  const value = first(buf, field);
  return value instanceof Uint8Array ? value : new Uint8Array(0);
}

function firstInt(buf, field) {
  const value = first(buf, field);
  return typeof value === 'number' ? value : 0;
}

// ---- device blob ---------------------------------------------------------

function parseDevice(raw) {
  const bytes = new Uint8Array(raw);
  if (bytes.length < 8 || bytes[0] !== 0x57 || bytes[1] !== 0x56 || bytes[2] !== 0x44) {
    throw new Error('not a WVD device file');
  }
  const version = bytes[3];
  if (version !== 1 && version !== 2) {
    throw new Error(`unsupported WVD version ${version}`);
  }
  let at = 7;
  const keyLen = (bytes[at] << 8) | bytes[at + 1];
  at += 2;
  const der = bytes.slice(at, at + keyLen);
  at += keyLen;
  const clientLen = (bytes[at] << 8) | bytes[at + 1];
  at += 2;
  const clientId = bytes.slice(at, at + clientLen);
  return { type: bytes[4], level: bytes[5], der, clientId };
}

// PKCS#1 -> PKCS#8, so WebCrypto will import it.
const RSA_ALGORITHM_ID = Uint8Array.from([
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00
]);

function derLength(length) {
  if (length < 0x80) return Uint8Array.from([length]);
  const bytes = [];
  let v = length;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v >>>= 8;
  }
  return Uint8Array.from([0x80 | bytes.length, ...bytes]);
}

function pkcs1ToPkcs8(pkcs1) {
  const version = Uint8Array.from([0x02, 0x01, 0x00]);
  const privateKey = concat(Uint8Array.from([0x04]), derLength(pkcs1.length), pkcs1);
  const body = concat(version, RSA_ALGORITHM_ID, privateKey);
  return concat(Uint8Array.from([0x30]), derLength(body.length), body);
}

async function importDeviceKeys(der) {
  const pkcs8 = pkcs1ToPkcs8(der);
  const unwrap = await crypto.subtle.importKey(
    'pkcs8', pkcs8, { name: 'RSA-OAEP', hash: 'SHA-1' }, false, ['decrypt']);
  const signer = await crypto.subtle.importKey(
    'pkcs8', pkcs8, { name: 'RSA-PSS', hash: 'SHA-1' }, false, ['sign']);
  return { unwrap, signer };
}

// ---- challenge -----------------------------------------------------------

function contextFor(message, label, bits) {
  const tail = new Uint8Array(4);
  new DataView(tail.buffer).setUint32(0, bits, false);
  return concat(ascii(label), Uint8Array.from([0]), message, tail);
}

function ascii(text) {
  return Uint8Array.from([...text].map((c) => c.charCodeAt(0) & 0xff));
}

async function buildChallenge(device, psshData, keys, requestId) {
  const nowSec = Math.floor(Date.now() / 1000);
  const nonce = Math.floor(Math.random() * 0x7ffffffe) + 1;

  const psshBlock = concat(
    encBytes(1, psshData),
    encInt(2, WV_STREAMING),
    encBytes(3, requestId));
  const contentId = encBytes(1, psshBlock);

  const clientIdBlock = encBytes(1, device.clientId);

  // key_control_nonce is a varint field (5), not a length-delimited one.
  const request = concat(
    contentId,
    encInt(2, 1),
    encInt(3, nowSec),
    encInt(4, 1),
    encInt(5, nonce),
    encBytes(6, clientIdBlock));

  const encContext = contextFor(request, 'ENCRYPTION', 128);
  const macContext = contextFor(request, 'AUTHENTICATION', 512);

  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: 'RSA-PSS', saltLength: 20 }, keys.signer, request));

  const signed = concat(
    encInt(1, LICENSE_REQUEST),
    encBytes(2, request),
    encBytes(3, signature));

  return { body: signed, encContext, macContext, requestId };
}

// ---- licence -------------------------------------------------------------

function blockEncrypt(schedule, block) {
  return AES.aesEncryptBlock(schedule, block);
}

function dbl(block) {
  const out = new Uint8Array(16);
  let carry = 0;
  for (let i = 15; i >= 0; i--) {
    out[i] = ((block[i] << 1) | carry) & 0xff;
    carry = block[i] >> 7;
  }
  if (carry) out[15] ^= 0x87;
  return out;
}

async function cmac(key, data) {
  const schedule = AES.aesExpandKey(key);
  const zero = new Uint8Array(16);
  const k1 = dbl(blockEncrypt(schedule, zero));
  const k2 = dbl(k1);

  const blocks = Math.max(1, Math.ceil(data.length / 16));
  const lastComplete = data.length % 16 === 0 && data.length > 0;
  let state = new Uint8Array(16);
  for (let i = 0; i < blocks; i++) {
    const block = new Uint8Array(16);
    const start = i * 16;
    const slice = data.subarray(start, Math.min(start + 16, data.length));
    block.set(slice);
    if (i === blocks - 1) {
      if (lastComplete) {
        for (let j = 0; j < 16; j++) block[j] ^= k1[j];
      } else {
        block[slice.length] = 0x80;
        for (let j = 0; j < 16; j++) block[j] ^= k2[j];
      }
    }
    for (let j = 0; j < 16; j++) state[j] ^= block[j];
    state = blockEncrypt(schedule, state);
  }
  return state;
}

async function deriveKeys(encContext, macContext, sessionKey) {
  const one = Uint8Array.from([1]);
  const two = Uint8Array.from([2]);
  const encKey = await cmac(sessionKey, concat(one, encContext));
  const macKey = concat(
    await cmac(sessionKey, concat(one, macContext)),
    await cmac(sessionKey, concat(two, macContext)));
  return { encKey, macKey };
}

async function hmacSha256(key, ...parts) {
  const imported = await crypto.subtle.importKey(
    'raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const data = concat(...parts);
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, data));
}

function equal(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// CMS-style AES-ECB unwrap: the last block is the wrapping IV, not key material.
// WebCrypto has no ECB, so each block is decrypted as a one-block CBC. A
// one-block CBC call would return nothing (the whole block is read as padding),
// so each call is handed the block plus a zero block and keeps the first half.
async function unwrapKey(encKey, wrapped) {
  if (wrapped.length < 32 || wrapped.length % 16 !== 0) {
    throw new Error('wrapped key length is not a multiple of 16');
  }
  const schedule = AES.aesExpandKey(encKey);
  const plain = new Uint8Array(wrapped.length - 16);
  for (let at = 0; at + 16 <= plain.length; at += 16) {
    plain.set(AES.aesDecryptBlock(schedule, wrapped.subarray(at, at + 16)), at);
  }
  return plain;
}

async function parseLicense(licenseBytes, keys, encContext, macContext, requestId) {
  const signed = decodeMessage(licenseBytes);
  if (firstInt(licenseBytes, 1) !== WV_LICENSE) {
    throw new Error('licence response is not a LICENSE message');
  }
  const payload = firstBytes(licenseBytes, 2);
  const signature = firstBytes(licenseBytes, 3);
  const wrappedSession = firstBytes(licenseBytes, 4);
  const signedBody = firstBytes(licenseBytes, 5);

  let sessionKey;
  try {
    sessionKey = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'RSA-OAEP', hash: 'SHA-1' }, keys.unwrap, wrappedSession));
  } catch (e) {
    // M-64: the wrapped session's byte prefix is key material; lengths alone
    // say everything a diagnosis needs.
    console.log('DBG wrapped', wrappedSession.length,
      'payload', payload.length, 'sig', signature.length);
    throw e;
  }

  const { encKey, macKey } = await deriveKeys(encContext, macContext, sessionKey);

  const expected = await hmacSha256(macKey, signedBody, payload);
  if (!equal(expected, signature)) {
    throw new Error('licence signature mismatch');
  }

  const echoed = firstBytes(firstBytes(payload, 1), 3) || new Uint8Array(0);
  if (requestId && echoed.length && !equal(echoed, requestId)) {
    throw new Error('licence request_id does not match this challenge');
  }

  const out = [];
  for (const container of decodeMessage(payload)[3] || []) {
    const kid = firstBytes(container, 1);
    const type = firstInt(container, 4);
    const raw = firstBytes(container, 3);
    if (!raw.length) continue;
    out.push({
      type: { 1: 'SIGNING', 2: 'CONTENT', 3: 'KEY_CONTROL', 4: 'OPERATOR_SESSION',
        5: 'ENTITLEMENT', 6: 'OEM_CONTENT' }[type] || String(type),
      kid: toHex(kid),
      key: toHex(await unwrapKey(encKey, raw))
    });
  }
  void signed;
  return out;
}

function toHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomRequestId(deviceType) {
  const id = new Uint8Array(16);
  crypto.getRandomValues(id);
  if (deviceType === 2) {
    const counter = new Uint8Array(8);
    return ascii(toHex(concat(id.subarray(0, 4), new Uint8Array(4), counter)).toUpperCase());
  }
  return id;
}

async function licenseKeys({ deviceBlob, psshBase64, licenseUrl, headers }) {
  const raw = typeof deviceBlob === 'string' ? base64ToBytes(deviceBlob) : deviceBlob;
  const device = parseDevice(raw);
  const keys = await importDeviceKeys(device.der);
  const pssh = base64ToBytes(psshBase64);
  const requestId = randomRequestId(device.type);
  const challenge = await buildChallenge(device, pssh, keys, requestId);
  return {
    challenge,
    requestId,
    parse: (licenseBytes) => parseLicense(
      licenseBytes, keys, challenge.encContext, challenge.macContext, requestId),
    licenseUrl,
    headers
  };
}

function base64ToBytes(value) {
  const bin = atob(String(value || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    parseDevice, pkcs1ToPkcs8, buildChallenge, parseLicense, licenseKeys,
    decodeMessage, encBytes, encInt, cmac, deriveKeys, toHex, bytesToBase64, base64ToBytes,
    importDeviceKeys, contextFor, randomRequestId
  };
}
