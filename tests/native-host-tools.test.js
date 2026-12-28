'use strict';

// A tool that resolves to a bare name is re-resolved by the OS against whatever
// PATH the child inherits, so a hijacked entry wins silently. Resolution returns
// absolute, and startup verification turns "did it actually run" into a log line
// instead of a failed download minutes later.

const fs = require('fs');
const os = require('os');
const path = require('path');

const host = require('../native-host/host.js');

describe('tool resolution', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-tool-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('control: an absolute existing candidate is returned absolute', () => {
    const resolved = host.resolveTool('ABLIERATED_TEST_TOOL', [process.execPath], 'node');
    expect(path.isAbsolute(resolved)).toBe(true);
    expect(resolved).toBe(path.resolve(process.execPath));
  });

  test('a relative candidate is made absolute', () => {
    const relative = path.relative(process.cwd(), process.execPath);
    const resolved = host.resolveTool('ABLIERATED_TEST_TOOL', [relative], 'node');
    expect(path.isAbsolute(resolved)).toBe(true);
    expect(resolved).toBe(path.resolve(relative));
  });

  // PATH walk tries .exe/.cmd/.bat on Windows only; Linux has no extension.
  (process.platform === 'win32' ? test : test.skip)('a PATH hit is made absolute', () => {
    const fake = path.join(dir, 'zz-abl-fake-tool.exe');
    fs.writeFileSync(fake, 'x');
    const previous = process.env.PATH;
    process.env.PATH = dir;
    try {
      const resolved = host.resolveTool('ABLIERATED_TEST_TOOL', [], 'zz-abl-fake-tool');
      expect(resolved).toBe(path.resolve(fake));
    } finally {
      process.env.PATH = previous;
    }
  });

  test('an unresolved bare name stays bare, so the OS can still try', () => {
    expect(host.resolveTool('ABLIERATED_TEST_TOOL', [], 'zz-nothing-here')).toBe('zz-nothing-here');
  });
});

describe('startup verification', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-verify-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('control: a real binary passes and reports its version', async () => {
    const result = await host.verifyTool(process.execPath, 'node', ['--version']);
    expect(result.ok).toBe(true);
    expect(result.version).toMatch(/^v\d+/);
  });

  test('a bare name is flagged, not trusted', async () => {
    const result = await host.verifyTool('node', 'node', ['--version']);
    expect(result.ok).toBe(false);
    expect(result.bare).toBe(true);
  });

  test('a missing file fails with the path in the message', async () => {
    const missing = path.join(dir, 'nope.exe');
    const result = await host.verifyTool(missing, 'yt-dlp', ['--version']);
    expect(result.ok).toBe(false);
    expect(result.error).toContain(missing);
  });

  test('a pinned name with different bytes reports a hash mismatch and still passes', async () => {
    // The pin file keys by basename; a copy of node under the pinned name has
    // the right shape and the wrong bytes.
    const impostor = path.join(dir, 'yt-dlp.exe');
    fs.copyFileSync(process.execPath, impostor);
    const result = await host.verifyTool(impostor, 'yt-dlp', ['--version']);
    expect(result.ok).toBe(true);
    expect(result.hashMatch).toBe(false);
    expect(result.expected).toMatch(/^[0-9a-f]{64}$/);
    expect(result.actual).toMatch(/^[0-9a-f]{64}$/);
    expect(result.actual).not.toBe(result.expected);
  });

  test('a file that cannot run fails after the retry, not at the first try', async () => {
    const inert = path.join(dir, 'inert.exe');
    fs.writeFileSync(inert, 'not a program');
    const result = await host.verifyTool(inert, 'ffmpeg', ['-version']);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/did not run/);
  });

  // The suite turns startup verification off for speed (tests/setup-env.js);
  // this is the switch being on, proven by the line it writes.
  test('a launched host records the verification result when enabled', async () => {
    const { spawn } = require('child_process');
    const log = path.join(__dirname, '..', 'native-host', 'host-stderr.log');
    const offset = fs.existsSync(log) ? fs.statSync(log).size : 0;
    const child = spawn(process.execPath, ['native-host/host.js'], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, ABLIERATED_HOST_ROOTS: dir, ABLIERATED_TOOL_VERIFY: '1' },
      stdio: ['pipe', 'pipe', 'ignore']
    });
    try {
      const until = Date.now() + 15000;
      let line = '';
      while (Date.now() < until && !/tool-verify/.test(line)) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        line = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').slice(offset) : '';
      }
      expect(line).toMatch(/tool-verify/);
    } finally {
      child.stdin.end();
      child.kill('SIGKILL');
      child.unref();
    }
  }, 20000);
});
