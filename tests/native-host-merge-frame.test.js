'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createHash, randomUUID } = require('crypto');

function frame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

describe('real native-host streaming merge', () => {
  let root;
  let child;
  let output;
  let pending;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-merge-frame-'));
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

  afterEach(async () => {
    child.stdin.end();
    await Promise.race([
      new Promise(resolve => child.once('exit', resolve)),
      new Promise(resolve => setTimeout(resolve, 5000).unref())
    ]);
    if (child.exitCode === null) child.kill();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('frames stream into one byte-exact file with a verified digest', async () => {
    const request = (action, fields = {}) => new Promise((resolve, reject) => {
      const requestId = randomUUID();
      pending.set(requestId, resolve);
      child.stdin.write(frame({ action, requestId, ...fields }), error => {
        if (error) reject(error);
      });
    });
    const target = path.join(root, 'streamed.bin');
    const first = Buffer.alloc(1024 * 1024, 7);
    const second = Buffer.from('final-chunk');

    const started = await request('mergeStart', { output: target });
    expect(started.success).toBe(true);
    for (const bytes of [first, second]) {
      const appended = await request('mergeAppend', {
        mergeId: started.mergeId,
        base64: bytes.toString('base64')
      });
      expect(appended.success).toBe(true);
    }
    const finished = await request('mergeFinish', { mergeId: started.mergeId });
    expect(finished.success).toBe(true);
    expect(finished.size).toBe(first.length + second.length);
    expect(finished.sha256).toBe(createHash('sha256').update(Buffer.concat([first, second])).digest('hex'));
    expect(fs.readFileSync(target).equals(Buffer.concat([first, second]))).toBe(true);
    const committed = await request('mergeCommit', { mergeId: started.mergeId });
    expect(committed.success).toBe(true);
  }, 20000);
});
