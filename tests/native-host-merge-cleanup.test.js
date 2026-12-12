'use strict';

// E10 — a failed merge leaves no partial output behind.
// The merge lane writes then renames; a failure between those must clean up,
// otherwise the next attempt collides with a corpse and the library lies.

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

describe('native-host merge cleanup on failure', () => {
  let root;
  let child;
  let output;
  let pending;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-merge-clean-'));
    child = spawn(process.execPath, ['native-host/host.js'], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, ABLIERATED_HOST_ROOTS: root },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    output = Buffer.alloc(0);
    pending = new Map();
    child.stdout.on('data', (chunk) => {
      output = Buffer.concat([output, chunk]);
      while (output.length >= 4) {
        const size = output.readUInt32LE(0);
        if (output.length < size + 4) return;
        const response = JSON.parse(output.subarray(4, size + 4).toString('utf8'));
        output = output.subarray(size + 4);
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

  function call(message, timeout = 20000) {
    const requestId = String(Math.random());
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('host did not answer')), timeout);
      timer.unref();
      pending.set(requestId, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
    });
    child.stdin.write(frame({ ...message, requestId }));
    return done;
  }

  test('a merge with a missing input leaves no file behind', async () => {
    const before = fs.readdirSync(root);
    const res = await call({
      action: 'merge',
      input: path.join(root, 'nope.mp4'),
      output: path.join(root, 'merged.mp4')
    });
    expect(res.success).toBe(false);
    expect(fs.readdirSync(root)).toEqual(before);
  });

  test('a merge into a missing directory leaves no partial in the root', async () => {
    const input = path.join(root, 'in.mp4');
    fs.writeFileSync(input, Buffer.alloc(2048, 1));
    const res = await call({
      action: 'merge',
      input,
      output: path.join(root, 'missing-dir', 'merged.mp4')
    });
    expect(res.success).toBe(false);
    const left = fs.readdirSync(root).filter((f) => f !== 'in.mp4');
    expect(left).toEqual([]);
  });
});
