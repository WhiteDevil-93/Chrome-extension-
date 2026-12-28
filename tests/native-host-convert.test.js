'use strict';

// The two VDH-shape conversion handlers added to the native host: a general
// container convert (MP4/MKV/WebM) and audio-to-MP3 extraction. They spawn
// ffmpeg, so the test stubs the spawner (setSpawnImpl) and captures the host's
// framed stdout reply (sendMessage) to assert the ffmpeg argument shape and the
// success/error contract — without ever running ffmpeg.
//
// forceExit: the host's runProcess arms a PROCESS_TIMEOUT_MS timer per spawn.
// With a stubbed child that exits immediately the timer is left pending, which
// would keep the Jest worker alive past the suite; forceExit cuts that off.
jest.setTimeout(20000);

const fs = require('fs');
const os = require('os');
const path = require('path');

const initialRoots = process.env.ABLIERATED_HOST_ROOTS;
process.env.ABLIERATED_HOST_ROOTS = os.tmpdir();
const host = require('../native-host/host.js');

// Capture the host's stdout writes (4-byte LE length + JSON) as parsed messages.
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
      try {
        captured.push(JSON.parse(buf.slice(4, 4 + len).toString('utf8')));
      } catch (e) {
        // Not a framed host message (e.g. a stray log); skip the header.
        buf = buf.slice(1);
        continue;
      }
      buf = buf.slice(4 + len);
    }
    if (typeof enc === 'function') enc();
    else if (typeof cb === 'function') cb();
    return true;
  };
  return {
    captured,
    restore() { process.stdout.write = orig; }
  };
}

function spawnStub(overrides) {
  // Returns a fake child: stdout/stderr are no-op streams that emit the configured
  // text, then exit with the configured code so runProcess settles. The emit and
  // the exit are deferred one tick so runProcess has attached its real handlers
  // before the data lands (the stream's 'data' handler and the onLine callback
  // must see the same text, or runProcess' pending-line buffer never clears).
  return (tool, args, onLine) => {
    overrides.calls.push({ tool, args });
    const listeners = {};
    const child = {
      stdout: { on: (ev, fn) => { listeners['stdout:data'] = fn; } },
      stderr: { on: (ev, fn) => { listeners['stderr:data'] = fn; } },
      on: (ev, fn) => { listeners[ev] = fn; },
      kill: () => {}
    };
    // Emit on a later tick: runProcess registers stdout.on('data') synchronously
    // right after spawn, but the onLine call must match what the stream handler
    // receives, so both are driven from the same deferred step.
    setTimeout(() => {
      if (overrides.stdout) {
        if (listeners['stdout:data']) listeners['stdout:data'](Buffer.from(overrides.stdout));
        if (onLine) onLine(overrides.stdout);
      }
      if (overrides.stderr) {
        if (listeners['stderr:data']) listeners['stderr:data'](Buffer.from(overrides.stderr));
      }
      if (listeners.exit) listeners.exit(overrides.code, null);
      if (listeners.close) listeners.close(overrides.code, null);
    }, 1);
    return child;
  };
}

describe('native host convert / extractAudio', () => {
  let dir;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-convert-'));
  });
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (initialRoots === undefined) delete process.env.ABLIERATED_HOST_ROOTS;
    else process.env.ABLIERATED_HOST_ROOTS = initialRoots;
  });

  test('convert to mp4 stream-copies and replies success', async () => {
    const out = captureStdout();
    const calls = [];
    const code = 0;
    host.setSpawnImpl(spawnStub({ calls, code }));
    const input = path.join(dir, 'in.ts');
    const output = path.join(dir, 'in.mp4');
    fs.writeFileSync(input, 'x');
    await host.handleConvert({ requestId: 'r-conv', input, output, format: 'mp4', deleteSource: false });
    out.restore();
    host.setSpawnImpl(require('child_process').spawn);
    expect(calls.length).toBe(1);
    expect(calls[0].args).toContain('-c:v');
    expect(calls[0].args[calls[0].args.indexOf('-c:v') + 1]).toBe('copy');
    expect(calls[0].args).toContain('+faststart');
    const reply = out.captured.find(m => m.requestId === 'r-conv');
    expect(reply && reply.success).toBe(true);
    expect(reply.output).toBe(output);
  });

  test('convert to webm stream-copies instead of transcoding to VP9/Opus', async () => {
    const out = captureStdout();
    const calls = [];
    host.setSpawnImpl(spawnStub({ calls, code: 0 }));
    const input = path.join(dir, 'w.mp4');
    const output = path.join(dir, 'w.webm');
    fs.writeFileSync(input, 'x');
    await host.handleConvert({ requestId: 'r-webm', input, output, format: 'webm', deleteSource: false });
    out.restore();
    host.setSpawnImpl(require('child_process').spawn);
    expect(calls[0].args[calls[0].args.indexOf('-c:v') + 1]).toBe('copy');
    expect(calls[0].args[calls[0].args.indexOf('-c:a') + 1]).toBe('copy');
    expect(calls[0].args).not.toContain('libvpx-vp9');
    expect(calls[0].args).not.toContain('libopus');
    expect(out.captured.find(m => m.requestId === 'r-webm').success).toBe(true);
  });

  test('convert rejects an unknown format', async () => {
    const out = captureStdout();
    await host.handleConvert({ requestId: 'r-bad', input: 'a', output: 'b', format: 'avi' });
    out.restore();
    const reply = out.captured.find(m => m.requestId === 'r-bad');
    expect(reply.success).toBe(false);
    expect(reply.error).toMatch(/Unknown convert format/);
  });

  test('extractAudio stream-copies the first audio stream instead of transcoding', async () => {
    const out = captureStdout();
    const calls = [];
    host.setSpawnImpl(spawnStub({ calls, code: 0 }));
    const input = path.join(dir, 'vid.mp4');
    const output = path.join(dir, 'vid.mp3');
    fs.writeFileSync(input, 'x');
    await host.handleExtractAudio({ requestId: 'r-aud', input, output, deleteSource: false });
    out.restore();
    host.setSpawnImpl(require('child_process').spawn);
    const args = calls[0].args;
    expect(args).toContain('-vn');
    expect(args[args.indexOf('-c:a') + 1]).toBe('copy');
    expect(args).not.toContain('libmp3lame');
    expect(args[args.indexOf('-map') + 1]).toBe('0:a:0?');
    expect(out.captured.find(m => m.requestId === 'r-aud').success).toBe(true);
  });

  test('extractAudio reports noAudio when the file has no track', async () => {
    const out = captureStdout();
    const calls = [];
    host.setSpawnImpl(spawnStub({
      calls,
      code: 1,
      stderr: 'Output file is empty, nothing was encoded'
    }));
    const input = path.join(dir, 'silent.mp4');
    const output = path.join(dir, 'silent.mp3');
    fs.writeFileSync(input, 'x');
    await host.handleExtractAudio({ requestId: 'r-no', input, output, deleteSource: false });
    out.restore();
    host.setSpawnImpl(require('child_process').spawn);
    const reply = out.captured.find(m => m.requestId === 'r-no');
    expect(reply.success).toBe(false);
    expect(reply.noAudio).toBe(true);
  });
});
