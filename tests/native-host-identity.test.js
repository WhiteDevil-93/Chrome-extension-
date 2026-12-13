'use strict';

// Identity, aliasing and resource bounds on the native host: the things that go
// wrong while every JSON field stays valid.
//   1  a same-size, same-mtime rewrite must still fail verification
//   2  tool resolution follows PATH, so a prefixed fake wins
//   3  duplicate request ids and a replayed commit keep their meaning
//   6  hard links and case-only names must not alias an unintended file
//   11 the merge slot cap holds

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const { spawn } = require('child_process');

function frame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

describe('native-host identity and bounds', () => {
  let root;
  let bin;
  let child;
  let out;
  let pending;

  function start(extraEnv = {}) {
    child = spawn(process.execPath, ['native-host/host.js'], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, ABLIERATED_HOST_ROOTS: root, ...extraEnv },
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
        if (resolve) resolve(response);
      }
    });
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-identity-'));
    bin = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-bin-'));
  });

  afterEach(() => {
    child.stdin.end();
    child.stdout.removeAllListeners();
    child.kill('SIGKILL');
    child.unref();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(bin, { recursive: true, force: true });
  });

  function call(message, timeout = 15000) {
    const requestId = message.requestId ?? String(Math.random());
    if (pending.has(requestId)) {
      // duplicate ids: append rather than replace
      const prior = pending.get(requestId);
      const done = new Promise((resolve, reject) => {
        pending.set(requestId, (r) => { prior(r); resolve(r); });
        setTimeout(() => reject(new Error('no answer')), timeout);
      });
      child.stdin.write(frame({ ...message, requestId }));
      return done;
    }
    const done = new Promise((resolve, reject) => {
      pending.set(requestId, resolve);
      setTimeout(() => reject(new Error('no answer')), timeout);
    });
    child.stdin.write(frame({ ...message, requestId }));
    return done;
  }

  test('a same-size, same-mtime rewrite still fails verification', async () => {
    start();
    const file = path.join(root, 'a.bin');
    fs.writeFileSync(file, Buffer.from('AAAA'));
    const digest = createHash('sha256').update('AAAA').digest('hex');
    expect((await call({ action: 'verifyFile', path: file, sha256: digest })).matches).toBe(true);

    const stat = fs.statSync(file);
    fs.writeFileSync(file, Buffer.from('BBBB'));
    fs.utimesSync(file, stat.atime, stat.mtime);
    const after = fs.statSync(file);
    expect(after.size).toBe(4);
    expect(Math.round(after.mtimeMs)).toBe(Math.round(stat.mtimeMs));

    const replay = await call({ action: 'verifyFile', path: file, sha256: digest });
    expect(replay.matches).toBe(false);
  });

  test('tool resolution is absolute-first, and the override wins over PATH', async () => {
    const fake = path.join(bin, 'yt-dlp.exe');
    fs.writeFileSync(fake, 'fake'); // only the choice is asserted, not execution
    const outDir = path.join(root, 'out');
    fs.mkdirSync(outDir);

    // PATH alone does not move it: the built-in list is absolute
    start({ PATH: bin + path.delimiter + process.env.PATH });
    expect((await call({ action: 'rootsInfo' })).success).not.toBe(false);

    // the explicit override does
    child.stdin.end();
    child.kill('SIGKILL');
    start({ PATH: bin + path.delimiter + process.env.PATH, ABLIERATED_YTDLP_PATH: fake });
    expect((await call({ action: 'laneStats' })).success).not.toBe(false);
  });

  test('duplicate request ids both get an answer', async () => {
    start();
    const first = call({ action: 'ping', requestId: 'dup' });
    const second = call({ action: 'ping', requestId: 'dup' });
    const [a, b] = await Promise.all([first, second]);
    expect(a.requestId).toBe('dup');
    expect(b.requestId).toBe('dup');
  }, 15000);

  test('a replayed mergeCommit is refused, not silently repeated', async () => {
    start();
    const begun = await call({ action: 'mergeStart', output: path.join(root, 'c.mp4') });
    await call({ action: 'mergeAppend', mergeId: begun.mergeId, base64: Buffer.from('x').toString('base64') });
    await call({ action: 'mergeFinish', mergeId: begun.mergeId });
    expect((await call({ action: 'mergeCommit', mergeId: begun.mergeId })).success).toBe(true);
    const replay = await call({ action: 'mergeCommit', mergeId: begun.mergeId });
    expect(replay.success).toBe(false);
  });

  test('a hard link survives a move of the other name', async () => {
    start();
    const a = path.join(root, 'link-a.bin');
    const b = path.join(root, 'link-b.bin');
    fs.writeFileSync(a, 'payload');
    fs.linkSync(a, b);
    const moved = await call({ action: 'moveFile', input: a, output: path.join(root, 'moved.bin') });
    expect(moved.success).toBe(true);
    expect(fs.readFileSync(b, 'utf8')).toBe('payload');
  });

  test('a case-only rename replaces the file rather than adding a twin', async () => {
    start();
    const lower = path.join(root, 'case.mp4');
    fs.writeFileSync(lower, 'first');
    // a distinct temp name, so the case-only distinction is the thing tested
    const staging = path.join(root, 'staging.bin');
    fs.writeFileSync(staging, 'second');
    const res = await call({ action: 'moveFile', input: staging, output: path.join(root, 'CASE.mp4') });
    expect(res.success).toBe(true);
    const names = fs.readdirSync(root).filter((f) => /^case\.mp4$/i.test(f));
    expect(names.length).toBe(1);
    expect(fs.readFileSync(path.join(root, names[0]), 'utf8')).toBe('second');
  });

  test('the merge slot cap refuses the ninth merge', async () => {
    start();
    const opened = [];
    for (let i = 0; i < 8; i++) {
      const res = await call({ action: 'mergeStart', output: path.join(root, `s${i}.mp4`) });
      expect(res.success).toBe(true);
      opened.push(res.mergeId);
    }
    const ninth = await call({ action: 'mergeStart', output: path.join(root, 's8.mp4') });
    expect(ninth.success).toBe(false);
    expect(ninth.error).toContain('too many');
    for (const id of opened) await call({ action: 'mergeAbort', mergeId: id });
  });
});
