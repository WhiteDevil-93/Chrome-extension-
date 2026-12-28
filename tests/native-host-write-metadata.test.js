'use strict';

// The browser download lane never passes through the host's moveFile, so a file
// that landed via chrome.downloads had no .metadata sidecar at all. The worker
// now asks the host, after the file is final, to write the same record the move
// path writes. These assertions pin that contract.

const fs = require('fs');
const os = require('os');
const path = require('path');

const initialRoots = process.env.ABLIERATED_HOST_ROOTS;
process.env.ABLIERATED_HOST_ROOTS = os.tmpdir();
const host = require('../native-host/host.js');

function captureStdout() {
  const captured = [];
  let buf = Buffer.alloc(0);
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, enc, cb) => {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    buf = Buffer.concat([buf, b]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      captured.push(JSON.parse(buf.slice(4, 4 + len).toString('utf8')));
      buf = buf.slice(4 + len);
    }
    if (typeof enc === 'function') enc();
    if (typeof cb === 'function') cb();
    return true;
  };
  return {
    captured,
    restore() { process.stdout.write = orig; }
  };
}

describe('native host writeMetadata', () => {
  let dir;
  beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-meta-')); });
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (initialRoots === undefined) delete process.env.ABLIERATED_HOST_ROOTS;
    else process.env.ABLIERATED_HOST_ROOTS = initialRoots;
  });

  test('writes .metadata/<stem>.json beside the saved file', async () => {
    const out = captureStdout();
    const media = path.join(dir, 'My Clip.mp4');
    fs.writeFileSync(media, 'x');
    await host.handleWriteMetadata({
      requestId: 'm1',
      path: media,
      metadata: { title: 'My Clip', pageUrl: 'https://page.test/watch/1', site: 'page.test' }
    });
    out.restore();

    const sidecar = path.join(dir, '.metadata', 'My Clip.json');
    expect(fs.existsSync(sidecar)).toBe(true);
    const record = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
    expect(record.title).toBe('My Clip');
    expect(record.pageUrl).toBe('https://page.test/watch/1');
    expect(record.savedPath).toBe(media);
    expect(out.captured.some((m) => m.requestId === 'm1' && m.success === true)).toBe(true);
  });

  test('a relative path is refused by confinement', async () => {
    const out = captureStdout();
    await host.handleWriteMetadata({ requestId: 'm2', path: 'relative/clip.mp4', metadata: { title: 'x' } });
    out.restore();
    const reply = out.captured.find((m) => m.requestId === 'm2');
    expect(reply.success).toBe(false);
    expect(reply.error).toMatch(/absolute/);
  });
});
