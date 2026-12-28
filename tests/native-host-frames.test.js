'use strict';

// A frame is JSON, so any shape arrives for any field. Values cross into argv,
// paths and boundary flags; `Boolean("false")` being true is the reason this
// exists. Coercion is one place, returns a structured refusal, and never runs a
// handler on a shape the handler did not ask for.

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const host = require('../native-host/host.js');

describe('frame coercion', () => {
  const coerce = (message) => host.coerceMessage(message);

  test('control: a well-formed frame passes through', () => {
    const result = coerce({ action: 'statFile', path: 'D:/x.mp4', requestId: 'r1' });
    expect(result.ok).toBe(true);
    expect(result.message).toEqual({ action: 'statFile', path: 'D:/x.mp4', requestId: 'r1' });
  });

  test('a number or boolean in a string field becomes its text', () => {
    const result = coerce({ action: 'download', url: 1234, requestId: 7 });
    expect(result.ok).toBe(true);
    expect(result.message.url).toBe('1234');
    expect(result.message.requestId).toBe('7');
  });

  test('an object in a string field is refused', () => {
    const result = coerce({ action: 'download', url: { href: 'x' } });
    expect(result.ok).toBe(false);
    expect(result.field).toBe('url');
    expect(result.error).toMatch(/must be a string/);
  });

  test('the string forms of a boolean are converted, not trusted', () => {
    expect(coerce({ action: 'x', playlist: 'false' }).message.playlist).toBe(false);
    expect(coerce({ action: 'x', playlist: 'true' }).message.playlist).toBe(true);
    expect(coerce({ action: 'x', playlist: 0 }).message.playlist).toBe(false);
    expect(coerce({ action: 'x', playlist: 1 }).message.playlist).toBe(true);
  });

  test('a boolean-shaped word that is not true/false is refused', () => {
    for (const value of ['yes', 'no', 2, {}]) {
      const result = coerce({ action: 'x', embedMetadata: value });
      expect(result.ok).toBe(false);
      expect(result.field).toBe('embedMetadata');
    }
  });

  test('a scalar where an array belongs is refused, with the index named for elements', () => {
    expect(coerce({ action: 'download', urls: 'https://x.test/a' }).ok).toBe(false);
    const inner = coerce({ action: 'download', urls: ['https://x.test/a', { u: 1 }] });
    expect(inner.ok).toBe(false);
    expect(inner.field).toBe('urls[1]');
  });

  test('array elements of scalar type are stringified', () => {
    const result = coerce({ action: 'download', urls: [1, true] });
    expect(result.ok).toBe(true);
    expect(result.message.urls).toEqual(['1', 'true']);
  });

  test('metadata must be an object, not an array', () => {
    expect(coerce({ action: 'writeMetadata', metadata: [] }).ok).toBe(false);
    expect(coerce({ action: 'writeMetadata', metadata: { title: 'x' } }).ok).toBe(true);
  });

  test('a missing or empty action is refused', () => {
    expect(coerce({}).field).toBe('action');
    expect(coerce({ action: '' }).ok).toBe(false);
    expect(coerce({ action: 5 }).ok).toBe(false);
  });

  test('a frame that is not an object is refused', () => {
    expect(coerce(null).ok).toBe(false);
    expect(coerce([]).ok).toBe(false);
    expect(coerce('ping').ok).toBe(false);
  });
});

// The unit above proves the rule; this proves the wire applies it before a
// handler runs and answers in a shape the sender can branch on.
describe('frame coercion on the wire', () => {
  let root;
  let child;
  let buffer;
  let pending;

  function frame(message) {
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    return Buffer.concat([header, body]);
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-frame-'));
    buffer = Buffer.alloc(0);
    pending = null;
    child = spawn(process.execPath, ['native-host/host.js'], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, ABLIERATED_HOST_ROOTS: root },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    child.stdout.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const size = buffer.readUInt32LE(0);
        if (buffer.length < size + 4) return;
        const response = JSON.parse(buffer.subarray(4, size + 4).toString('utf8'));
        buffer = buffer.subarray(size + 4);
        if (pending && (!pending.requestId || response.requestId === pending.requestId)) {
          pending.resolve(response);
          pending = null;
        }
      }
    });
  });

  afterEach(() => {
    child.stdin.end();
    child.stdout.removeAllListeners();
    child.kill('SIGKILL');
    child.unref();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function call(message) {
    return new Promise((resolve) => {
      pending = { requestId: message.requestId, resolve };
      child.stdin.write(frame(message));
    });
  }

  test('control: ping answers success', async () => {
    const response = await call({ action: 'ping', requestId: 'ctl' });
    expect(response.success).toBe(true);
  }, 15000);

  test('a string where urls belongs is refused before the handler runs', async () => {
    const response = await call({
      action: 'download',
      requestId: 'bad-urls',
      url: 'https://x.test/a.mp4',
      urls: 'not-an-array'
    });
    expect(response.success).toBe(false);
    expect(response.code).toBe('bad-request');
    expect(response.field).toBe('urls');
    expect(response.error).toMatch(/array of strings/);
  }, 15000);

  test('an unknown action still reaches the dispatcher and says so', async () => {
    const response = await call({ action: 'nope', requestId: 'unknown' });
    expect(response.success).toBe(false);
    expect(response.error).toMatch(/Unknown action/);
  }, 15000);

  test('an oversized frame is refused and the host closes', async () => {
    const closed = new Promise((resolve) => child.once('close', resolve));
    const answer = new Promise((resolve) => { pending = { requestId: null, resolve }; });
    const header = Buffer.alloc(4);
    header.writeUInt32LE(4 * 1024 * 1024 + 1);
    child.stdin.write(header);
    const response = await answer;
    expect(response.success).toBe(false);
    expect(response.error).toMatch(/exceeds the 4194304-byte cap/);
    let timer;
    try {
      const code = await Promise.race([
        closed,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('host did not close after oversized frame')), 2000);
        })
      ]);
      expect(code).toBe(0);
    } finally {
      clearTimeout(timer);
    }
  }, 15000);
});
