'use strict';

// An abort happens after bytes exist. The part must go, or every abandoned
// transfer leaves debris beside the real target.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

function frame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

describe('merge abort cleanup', () => {
  let root;
  let child;
  let out;
  let pending;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-merge-abort-'));
    child = spawn(process.execPath, ['native-host/host.js'], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, ABLIERATED_HOST_ROOTS: root },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    out = Buffer.alloc(0);
    pending = new Map();
    child.stdout.on('data', (chunk) => {
      out = Buffer.concat([out, chunk]);
      while (out.length >= 4) {
        const size = out.readUInt32LE(0);
        if (out.length < size + 4) return;
        const response = JSON.parse(out.subarray(4, size + 4).toString('utf8'));
        out = out.subarray(size + 4);
        const resolve = pending.get(response.requestId);
        if (resolve) {
          pending.delete(response.requestId);
          resolve(response);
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
    const requestId = String(Math.random());
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('host did not answer')), 15000);
      timer.unref();
      pending.set(requestId, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
    });
    child.stdin.write(frame({ ...message, requestId }));
    return done;
  }

  test('abort removes the part it had already written', async () => {
    const begun = await call({ action: 'mergeStart', output: path.join(root, 'x.mp4') });
    expect(begun.success).toBe(true);
    await call({ action: 'mergeAppend', mergeId: begun.mergeId, base64: Buffer.from('abcd').toString('base64') });
    expect(fs.readdirSync(root).filter((f) => f.includes('.part-')).length).toBe(1);

    const aborted = await call({ action: 'mergeAbort', mergeId: begun.mergeId });
    expect(aborted.success).toBe(true);
    expect(fs.readdirSync(root).filter((f) => f.includes('.part-'))).toEqual([]);
    expect(fs.existsSync(path.join(root, 'x.mp4'))).toBe(false);
  });
});
