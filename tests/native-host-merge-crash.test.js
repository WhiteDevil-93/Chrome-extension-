'use strict';

// A host killed mid-merge must not leave an unbounded corpse: the retry has to
// find the output usable and the orphan swept. The pid in the part name is the
// only liveness evidence left once the process is gone.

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

function start(root) {
  const child = spawn(process.execPath, ['native-host/host.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, ABLIERATED_HOST_ROOTS: root },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const state = { child, out: Buffer.alloc(0), pending: new Map() };
  child.stdout.on('data', (chunk) => {
    state.out = Buffer.concat([state.out, chunk]);
    while (state.out.length >= 4) {
      const size = state.out.readUInt32LE(0);
      if (state.out.length < size + 4) return;
      const response = JSON.parse(state.out.subarray(4, size + 4).toString('utf8'));
      state.out = state.out.subarray(size + 4);
      const resolve = state.pending.get(response.requestId);
      if (resolve) {
        state.pending.delete(response.requestId);
        resolve(response);
      }
    }
  });
  state.call = (message, timeout = 15000) => {
    const requestId = String(Math.random());
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('host did not answer')), timeout);
      timer.unref();
      state.pending.set(requestId, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
    });
    child.stdin.write(frame({ ...message, requestId }));
    return done;
  };
  state.stop = () => {
    child.stdin.end();
    child.stdout.removeAllListeners();
    child.kill('SIGKILL');
    child.unref();
  };
  return state;
}

describe('merge crash recovery', () => {
  let root;
  let output;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-merge-crash-'));
    output = path.join(root, 'out.mp4');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('a part orphaned by a killed host is swept by the next merge', async () => {
    const first = start(root);
    const begun = await first.call({ action: 'mergeStart', output });
    if (!begun.success) console.log('start refused:', begun.error);
    expect(begun.success).toBe(true);
    await first.call({ action: 'mergeAppend', mergeId: begun.mergeId, base64: Buffer.from('abc').toString('base64') });
    first.stop();

    const parts = fs.readdirSync(root).filter((f) => f.includes('.part-'));
    expect(parts.length).toBe(1);

    // give the OS a moment to reap the pid so the liveness probe is honest
    await new Promise((r) => setTimeout(r, 300));

    const second = start(root);
    try {
      const again = await second.call({ action: 'mergeStart', output });
      expect(again.success).toBe(true);
      await second.call({ action: 'mergeAppend', mergeId: again.mergeId, base64: Buffer.from('xyz').toString('base64') });
      await second.call({ action: 'mergeFinish', mergeId: again.mergeId });
      const committed = await second.call({ action: 'mergeCommit', mergeId: again.mergeId });

      expect(committed.success).toBe(true);
      const left = fs.readdirSync(root).filter((f) => f.includes('.part-'));
      expect(left).toEqual([]);
      expect(fs.readFileSync(output, 'utf8')).toBe('xyz');
    } finally {
      second.stop();
    }
  });
});
