'use strict';

// native-host/host.js is the most privileged part of the extension: the browser
// hands it URLs and paths, and it spawns yt-dlp/ffmpeg and the Python helpers.
// These assertions cover the argument-building and path-resolution surface —
// everything that decides what a hostile page can make the host touch.
// handleMessage() itself needs a live native port, so the helpers are tested
// directly; the module only wires stdin when it is the main module.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const { EventEmitter } = require('events');

const initialRoots = process.env.ABLIERATED_HOST_ROOTS;
// The move handlers are mutating by contract; give this file a real root rather
// than relying on the old roots-unset read/write ambiguity.
process.env.ABLIERATED_HOST_ROOTS = os.tmpdir();
const host = require('../native-host/host.js');

afterAll(() => {
  if (initialRoots === undefined) delete process.env.ABLIERATED_HOST_ROOTS;
  else process.env.ABLIERATED_HOST_ROOTS = initialRoots;
});

describe('output directory resolution', () => {
  test('an absolute directory is kept and normalised', () => {
    const absolute = path.join(os.tmpdir(), 'dl', 'nested', '..', 'out');
    expect(host.resolveOutputDir(absolute)).toBe(path.join(os.tmpdir(), 'dl', 'out'));
  });

  test('a relative directory falls back to Downloads rather than the CWD', () => {
    const resolved = host.resolveOutputDir('relative/dir');
    expect(path.isAbsolute(resolved)).toBe(true);
    expect(resolved).toBe(path.join(process.env.USERPROFILE || os.homedir(), 'Downloads'));
  });

  test('a missing directory falls back to Downloads', () => {
    expect(host.resolveOutputDir(undefined)).toBe(
      path.join(process.env.USERPROFILE || os.homedir(), 'Downloads')
    );
  });
});

describe('naming template confinement', () => {
  const outputDir = path.join(os.tmpdir(), 'host-template-test');

  test('a plain template is resolved inside the output directory', () => {
    expect(host.resolveTemplate(outputDir, '%(title)s.%(ext)s')).toBe(
      path.join(outputDir, '%(title)s.%(ext)s')
    );
  });

  test('a subdirectory template stays inside', () => {
    expect(host.resolveTemplate(outputDir, '%(uploader)s/%(title)s.%(ext)s')).toBe(
      path.join(outputDir, '%(uploader)s', '%(title)s.%(ext)s')
    );
  });

  test('a template that climbs out falls back to the default', () => {
    const fallback = path.join(outputDir, host.DEFAULT_TEMPLATE);
    expect(host.resolveTemplate(outputDir, '../../escape/%(title)s.%(ext)s')).toBe(fallback);
  });

  test('an absolute template outside the output directory falls back', () => {
    const outside = path.join(os.tmpdir(), 'elsewhere', '%(title)s.%(ext)s');
    expect(host.resolveTemplate(outputDir, outside)).toBe(
      path.join(outputDir, host.DEFAULT_TEMPLATE)
    );
  });
});

describe('free output filename', () => {
  let dir;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-output-'));
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a free name is returned untouched', () => {
    const target = path.join(dir, 'free.mp4');
    expect(host.availableOutputPath(target)).toBe(target);
  });

  test('an existing name gains a counter instead of overwriting', () => {
    const target = path.join(dir, 'taken.mp4');
    fs.writeFileSync(target, 'x');
    expect(host.availableOutputPath(target)).toBe(path.join(dir, 'taken (1).mp4'));

    fs.writeFileSync(path.join(dir, 'taken (1).mp4'), 'x');
    expect(host.availableOutputPath(target)).toBe(path.join(dir, 'taken (2).mp4'));
  });
});

describe('SOCKS endpoint', () => {
  test('the message value wins over the environment', () => {
    expect(host.torSocksUrl({ torSocks: 'socks5://127.0.0.1:9150' }))
      .toBe('socks5://127.0.0.1:9150');
  });

  test('the environment is the fallback', () => {
    const previous = process.env.ABLIERATED_TOR_SOCKS;
    process.env.ABLIERATED_TOR_SOCKS = 'socks5://127.0.0.1:9050';
    try {
      expect(host.torSocksUrl({})).toBe('socks5://127.0.0.1:9050');
    } finally {
      if (previous === undefined) {
        delete process.env.ABLIERATED_TOR_SOCKS;
      } else {
        process.env.ABLIERATED_TOR_SOCKS = previous;
      }
    }
  });

  test('a SOCKS5 endpoint must answer the greeting and CONNECT', async () => {
    const server = net.createServer((socket) => {
      let buffer = Buffer.alloc(0);
      let greeted = false;
      let connected = false;
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (!greeted && buffer.length >= 3) {
          socket.write(Buffer.from([5, 0]));
          greeted = true;
          buffer = buffer.subarray(3);
        }
        if (greeted && !connected && buffer.length >= 17) {
          connected = true;
          socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 80]));
        }
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const result = await host.checkTorSocks(`socks5://127.0.0.1:${server.address().port}`, 1000);
      expect(result.ok).toBe(true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('proxy parsing handles IPv6, scheme casing, and unknown schemes', () => {
    expect(host.parseProxyAddress('socks5h://[::1]:9150')).toMatchObject({
      scheme: 'socks5h', host: '::1', port: 9150
    });
    expect(host.parseProxyAddress('HTTP://user:pass@[::1]:8080')).toMatchObject({
      scheme: 'http', host: '::1', port: 8080
    });
    expect(host.parseProxyAddress('gopher://127.0.0.1:70').error).toMatch(/unsupported proxy scheme/);
  });

  test('a SOCKS4 endpoint answers its protocol greeting', async () => {
    let request = Buffer.alloc(0);
    const server = net.createServer((socket) => {
      socket.on('data', (chunk) => {
        request = Buffer.concat([request, chunk]);
        socket.write(Buffer.from([0, 90, 0, 80, 0, 0, 0, 1]));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const result = await host.checkTorSocks(`socks4://127.0.0.1:${server.address().port}`, 1000);
      expect(result.ok).toBe(true);
      expect(request[0]).toBe(4);
      expect(request.length).toBeGreaterThan(9);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('an HTTP proxy answers CONNECT rather than a bare TCP success', async () => {
    let request = '';
    const server = net.createServer((socket) => {
      socket.on('data', (chunk) => {
        request += chunk.toString('latin1');
        if (request.includes('\r\n\r\n')) {
          socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
        }
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const result = await host.checkTorSocks(`http://127.0.0.1:${server.address().port}`, 1000);
      expect(result.ok).toBe(true);
      expect(request.startsWith('CONNECT example.com:80 HTTP/1.1')).toBe(true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test('a listener that only accepts TCP is not a working Tor proxy', async () => {
    const server = net.createServer((socket) => socket.destroy());
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const result = await host.checkTorSocks(`socks5://127.0.0.1:${server.address().port}`, 100);
      expect(result.ok).toBe(false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('destination scraping', () => {
  test('yt-dlp destination lines are picked out, other lines ignored', () => {
    const found = new Set();
    host.rememberDestination(found, '[download] Destination: D:\\DWhelper\\clip.mp4');
    host.rememberDestination(found, '[Merger] Merging formats into "D:\\DWhelper\\merged.mp4"');
    host.rememberDestination(found, '[download] 12.5% of 4.00MiB at 1.00MiB/s');
    host.rememberDestination(found, '[download] D:\\DWhelper\\already.mp4 has already been downloaded');

    expect([...found]).toEqual([
      'D:\\DWhelper\\clip.mp4',
      'D:\\DWhelper\\merged.mp4',
      'D:\\DWhelper\\already.mp4'
    ]);
  });
});

describe('process runner', () => {
  test('stdout is captured line by line and the exit code returned', async () => {
    const lines = [];
    const result = await host.runProcess(
      process.execPath,
      ['-e', 'console.log("one"); console.log("two")'],
      (line) => lines.push(line)
    );

    expect(result.code).toBe(0);
    expect(lines).toEqual(['one', 'two']);
  });

  test('exit-first still drains stdout emitted before close', async () => {
    host.setSpawnImpl(() => {
      const child = new EventEmitter();
      child.pid = 4242;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => {
        child.emit('exit', 0);
        child.stdout.emit('data', 'late-stdout\n');
        child.emit('close', 0);
      });
      return child;
    });
    try {
      const result = await host.runProcess('fake-tool', []);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe('late-stdout\n');
    } finally {
      host.setSpawnImpl(null);
    }
  });

  test('a non-zero exit is reported, not thrown', async () => {
    const result = await host.runProcess(process.execPath, ['-e', 'process.exit(3)']);
    expect(result.code).toBe(3);
  });

  test('a missing binary resolves with code -1 and the spawn error', async () => {
    const result = await host.runProcess('definitely-not-a-real-binary-xyz', []);
    expect(result.code).toBe(-1);
    expect(result.stderr).toMatch(/Failed to start/);
  });

  test('stderr is captured for the caller to report', async () => {
    const result = await host.runProcess(
      process.execPath,
      ['-e', 'console.error("boom")']
    );
    expect(result.stderr).toContain('boom');
  });
});

describe('retry arguments', () => {
  test('retry flags are appended', () => {
    const args = [];
    host.addExtractorRuntimeArgs(args);
    expect(args).toEqual(expect.arrayContaining(['--retries', '10', '--fragment-retries', '10']));
  });

  test('multi-video runs are paced so tube sites do not answer 429', () => {
    const args = [];
    host.addExtractorRuntimeArgs(args);
    expect(args).toEqual(expect.arrayContaining(['--sleep-requests', '1', '--sleep-interval', '1']));
  });

  test('browser impersonation is opt-in, not forced on every transport', () => {
    const previous = process.env.ABLIERATED_YTDLP_IMPERSONATE;
    delete process.env.ABLIERATED_YTDLP_IMPERSONATE;
    const plain = [];
    host.addExtractorRuntimeArgs(plain);
    expect(plain).not.toContain('--extractor-args');

    process.env.ABLIERATED_YTDLP_IMPERSONATE = 'chrome';
    const impersonated = [];
    host.addExtractorRuntimeArgs(impersonated);
    expect(impersonated).toEqual(expect.arrayContaining(['--extractor-args', 'generic:impersonate=chrome']));
    if (previous === undefined) delete process.env.ABLIERATED_YTDLP_IMPERSONATE;
    else process.env.ABLIERATED_YTDLP_IMPERSONATE = previous;
  });
});

describe('media extension matcher', () => {
  test('known media extensions match and others do not', () => {
    expect(host.MEDIA_EXTENSIONS.test('clip.mp4')).toBe(true);
    expect(host.MEDIA_EXTENSIONS.test('clip.m4a')).toBe(true);
    expect(host.MEDIA_EXTENSIONS.test('notes.txt')).toBe(false);
    expect(host.MEDIA_EXTENSIONS.test('page.html')).toBe(false);
  });
});

describe('empty output handling', () => {
  test('a zero-byte file is not counted as a result', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-empty-'));
    const full = path.join(dir, 'clip.mp4');
    const empty = path.join(dir, 'clip.ts');
    fs.writeFileSync(full, 'x');
    fs.writeFileSync(empty, '');
    try {
      expect(host.nonEmptyFiles([full, empty])).toEqual([full]);
      expect(host.nonEmptyFiles([path.join(dir, 'gone.mp4')])).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('download request rejection', () => {
  function captureOutput() {
    const frames = [];
    const original = process.stdout.write;
    process.stdout.write = (chunk, callback) => {
      frames.push(Buffer.from(chunk));
      if (typeof callback === 'function') {
        callback();
      }
      return true;
    };
    return {
      frames,
      restore: () => { process.stdout.write = original; }
    };
  }

  // Frames are a 4-byte little-endian length followed by JSON, the native
  // messaging wire format.
  function decode(frames) {
    return frames.map((frame) => JSON.parse(frame.subarray(4).toString('utf8')));
  }

  test('a non-http url is refused before any process starts', async () => {
    const output = captureOutput();
    try {
      // No roots in this file: the URL checks return before confinement, so
      // the path lane can never mask a URL assertion. (The sender-side
      // allowOutside flag is inert since the RT-001 residual fix, so there is
      // nothing to pass.)
      await host.handleDownload({ url: '-not-a-url', jobId: 'job-bad' });
    } finally {
      output.restore();
    }

    const failure = decode(output.frames).find((event) => event.state === 'failed');
    expect(failure).toBeDefined();
    expect(failure.error).toMatch(/not an http\(s\) url/);
  });

  test('a multi-page list of non-http urls is refused too, not passed to yt-dlp', async () => {
    const output = captureOutput();
    try {
      await host.handleDownload({
        url: 'https://example.com/watch',
        urls: ['javascript:void(0)', '#playlist', 'mailto:a@b'],
        jobId: 'job-bad-list'
      });
    } finally {
      output.restore();
    }

    const frames = decode(output.frames);
    const failure = frames.find((event) => event.state === 'failed');
    expect(failure).toBeDefined();
    expect(failure.error).toMatch(/no http\(s\) urls/);
  });

  test('the complete browser User-Agent reaches yt-dlp unchanged', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-ua-'));
    const file = path.join(dir, 'clip.mp4');
    const output = captureOutput();
    let capturedArgs = [];
    host.setSpawnImpl((tool, args) => {
      capturedArgs = args;
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => {
        fs.writeFileSync(file, 'video');
        child.stdout.emit('data', Buffer.from(`[download] Destination: ${file}\n`));
        child.emit('close', 0);
      });
      return child;
    });
    try {
      await host.handleDownload({
        url: 'https://example.com/watch',
        outputDir: dir,
        torSocks: 'invalid',
        userAgent: 'Complete Browser UA/159.0',
        jobId: 'job-ua'
      });
    } finally {
      host.setSpawnImpl(null);
      output.restore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const index = capturedArgs.indexOf('--user-agent');
    expect(index).toBeGreaterThanOrEqual(0);
    expect(capturedArgs[index + 1]).toBe('Complete Browser UA/159.0');
    expect(decode(output.frames).some(event => event.state === 'done')).toBe(true);
  });

  test('the host holds yt-dlp to two jobs until a terminal event', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-lane-'));
    const output = captureOutput();
    const children = [];
    const flush = async () => {
      for (let i = 0; i < 8; i += 1) await new Promise(resolve => setImmediate(resolve));
    };
    host.setSpawnImpl(() => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      const file = path.join(dir, `clip-${children.length}.mp4`);
      fs.writeFileSync(file, 'video');
      children.push({ child, file });
      setImmediate(() => child.stdout.emit('data', Buffer.from(`[download] Destination: ${file}\n`)));
      return child;
    });
    const jobs = [0, 1, 2].map(index => host.handleDownload({
      url: `https://example.com/watch/${index}`,
      outputDir: dir,
      torSocks: 'invalid',
      concurrency: 2,
      jobId: `job-lane-${index}`
    }));
    try {
      await flush();
      expect(children).toHaveLength(2);
      children[0].child.emit('close', 0);
      await jobs[0];
      await flush();
      expect(children).toHaveLength(3);
      children.slice(1).forEach(({ child }) => child.emit('close', 0));
      await Promise.all(jobs.slice(1));
    } finally {
      children.forEach(({ child }) => child.emit('close', 0));
      await Promise.allSettled(jobs);
      host.setSpawnImpl(null);
      output.restore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('library target and diagnostics', () => {
  function captureOutput() {
    const frames = [];
    const original = process.stdout.write;
    process.stdout.write = (chunk, callback) => {
      frames.push(Buffer.from(chunk));
      if (typeof callback === 'function') {
        callback();
      }
      return true;
    };
    return {
      frames,
      restore: () => { process.stdout.write = original; }
    };
  }

  function decode(frames) {
    return frames.map((frame) => JSON.parse(frame.subarray(4).toString('utf8')));
  }

  // handleMessage is not exported (it owns the stdin loop), so the tests call the
  // handler the switch would have chosen.
  function replyFor(handler, message) {
    const output = captureOutput();
    try {
      handler(message);
    } finally {
      output.restore();
    }
    return decode(output.frames)[0];
  }

  test('a mapped file or a missing folder is not a usable target', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-target-'));
    try {
      const file = path.join(dir, 'not-a-folder.txt');
      fs.writeFileSync(file, 'x');
      expect(host.writableDirectory(file)).toBe(null);
      expect(host.writableDirectory(path.join(dir, 'never-mounted'))).toBe(null);
      expect(host.writableDirectory(dir)).toBe(dir);
      // The writability check writes a probe file, so it must not leave litter in the
      // library folder it is checking.
      expect(fs.readdirSync(dir)).toEqual(['not-a-folder.txt']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the configured target is reported with its path', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-lib-'));
    process.env.ABLIERATED_LIBRARY_TARGET = dir;
    try {
      const reply = replyFor(host.handleLibraryTarget, { action: 'libraryTarget', requestId: 'lt-1' });
      expect(reply.success).toBe(true);
      expect(reply.path).toBe(dir);
      expect(reply.writable).toBe(true);
    } finally {
      delete process.env.ABLIERATED_LIBRARY_TARGET;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an unmounted share answers with a fact, not an error', () => {
    // A laptop with no library mount must not look broken: path:null is the normal
    // "keep it in the browser folder" state. Both sources are pointed at nothing, so
    // the machine's real library-target.txt cannot decide the outcome.
    process.env.ABLIERATED_LIBRARY_TARGET = path.join(os.tmpdir(), 'definitely-not-mounted');
    process.env.ABLIERATED_LIBRARY_TARGET_FILE = path.join(os.tmpdir(), 'definitely-not-mounted.txt');
    try {
      const reply = replyFor(host.handleLibraryTarget, { action: 'libraryTarget', requestId: 'lt-2' });
      expect(reply.success).toBe(true);
      expect(reply.path).toBe(null);
      expect(reply.writable).toBe(false);
      expect(reply.reason).toMatch(/configured targets is writable/);
    } finally {
      delete process.env.ABLIERATED_LIBRARY_TARGET;
      delete process.env.ABLIERATED_LIBRARY_TARGET_FILE;
    }
  });

  test('a configured file is the fallback when the environment target is gone', () => {
    // The two-machine case: the env override belongs to one shell, the file to the
    // install. Losing the first must not lose the share.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-lib-file-'));
    const file = path.join(dir, 'library-target.txt');
    fs.writeFileSync(file, `${dir}\n`);
    process.env.ABLIERATED_LIBRARY_TARGET = path.join(os.tmpdir(), 'not-mounted');
    process.env.ABLIERATED_LIBRARY_TARGET_FILE = file;
    try {
      const reply = replyFor(host.handleLibraryTarget, { action: 'libraryTarget', requestId: 'lt-3' });
      expect(reply.path).toBe(dir);
      expect(reply.writable).toBe(true);
    } finally {
      delete process.env.ABLIERATED_LIBRARY_TARGET;
      delete process.env.ABLIERATED_LIBRARY_TARGET_FILE;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('logEvent acknowledges without touching the download', () => {
    const reply = replyFor(host.handleLogEvent, {
      action: 'logEvent',
      requestId: 'ev-1',
      event: 'test-log-event',
      detail: { scanned: 3, found: 1, partial: false }
    });
    expect(reply).toEqual({ requestId: 'ev-1', success: true });
  });

  test('laneStats reads the host lane memory without running the ladder', () => {
    // The extension consults what bypass.py learned; the memory file is the
    // source, and a missing file is a fact (empty memory), not an error.
    const fakeAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-lanestats-'));
    const previous = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = fakeAppData;
    try {
      const missing = replyFor(host.handleLaneStats, { action: 'laneStats', requestId: 'ls-1' });
      expect(missing).toEqual({ requestId: 'ls-1', success: true, memory: {} });

      const memoryDir = path.join(fakeAppData, 'Ablierated');
      fs.mkdirSync(memoryDir, { recursive: true });
      const memoryPath = path.join(memoryDir, 'lane-memory.json');
      const memory = { 'example.com': { amp: { ok: 2, fail: 0, ts: 1 } } };
      fs.writeFileSync(memoryPath, JSON.stringify(memory));
      expect(host.laneMemoryPath()).toBe(memoryPath);
      const reply = replyFor(host.handleLaneStats, { action: 'laneStats', requestId: 'ls-2' });
      expect(reply.success).toBe(true);
      expect(reply.memory).toEqual(memory);

      fs.writeFileSync(memoryPath, 'not json');
      const broken = replyFor(host.handleLaneStats, { action: 'laneStats', requestId: 'ls-3' });
      expect(broken).toEqual({ requestId: 'ls-3', success: true, memory: {} });
    } finally {
      if (previous === undefined) {
        delete process.env.LOCALAPPDATA;
      } else {
        process.env.LOCALAPPDATA = previous;
      }
      fs.rmSync(fakeAppData, { recursive: true, force: true });
    }
  });
});

describe('tool locations come from the machine, not the environment', () => {
  // Chrome spawns the host with a PATH that carries only the system directories, so a
  // tool installed anywhere else has to be named in writing. These tests pin that
  // precedence: environment variable, then tool-paths.txt, then the hardcoded list.
  function withEnvironment(name, value, run) {
    const previous = process.env[name];
    if (value === null) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
    try {
      run();
    } finally {
      if (previous === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previous;
      }
    }
  }

  test('tool-paths.txt names a tool that PATH does not carry', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-tools-'));
    try {
      const tool = path.join(dir, 'ffmpeg.exe');
      fs.writeFileSync(tool, 'x');
      const config = path.join(dir, 'tool-paths.txt');
      fs.writeFileSync(config, `# comment\r\nffmpeg=${tool}\r\nnot-a-pair\r\n  =ignored\r\n`);
      withEnvironment('ABLIERATED_TOOL_PATH_FILE', config, () => {
        // 'ffmpeg' as a candidate is the bare name, which resolveTool skips, so the
        // only way this can resolve is through the config file.
        expect(host.resolveTool(null, ['ffmpeg'], 'ffmpeg')).toBe(tool);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the environment variable still outranks the file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-tools-env-'));
    try {
      const fromFile = path.join(dir, 'file-ffmpeg.exe');
      const fromEnv = path.join(dir, 'env-ffmpeg.exe');
      fs.writeFileSync(fromFile, 'x');
      fs.writeFileSync(fromEnv, 'x');
      const config = path.join(dir, 'tool-paths.txt');
      fs.writeFileSync(config, `ffmpeg=${fromFile}\n`);
      withEnvironment('ABLIERATED_TOOL_PATH_FILE', config, () => {
        withEnvironment('ABLIERATED_FFMPEG_PATH', fromEnv, () => {
          expect(host.resolveTool('ABLIERATED_FFMPEG_PATH', [fromFile], 'ffmpeg')).toBe(fromEnv);
        });
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a missing config file is normal and leaves the candidates in charge', () => {
    withEnvironment('ABLIERATED_TOOL_PATH_FILE', path.join(os.tmpdir(), 'abl-no-such-file.txt'), () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-tools-candidates-'));
      try {
        const tool = path.join(dir, 'ffmpeg.exe');
        fs.writeFileSync(tool, 'x');
        expect(host.resolveTool(null, [tool], 'ffmpeg')).toBe(tool);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

describe('metadata flags', () => {
  test('tags and a jpg cover are embedded when ffmpeg is present', () => {
    expect(host.metadataArgs({ hasFfmpeg: true, format: null, wanted: true }))
      .toEqual(['--write-info-json', '--add-metadata', '--embed-thumbnail', '--convert-thumbnails', 'jpg']);
  });

  test('webm gets tags but no cover', () => {
    expect(host.metadataArgs({ hasFfmpeg: true, format: 'bv*[ext=webm]', wanted: true }))
      .toEqual(['--write-info-json', '--add-metadata']);
  });

  test('the sidecar survives without ffmpeg, the embedded tags do not', () => {
    // The info.json is yt-dlp's own artifact and needs no ffmpeg, so a box without
    // one still gets a readable record beside the file.
    expect(host.metadataArgs({ hasFfmpeg: false, format: null, wanted: true }))
      .toEqual(['--write-info-json']);
  });

  test('switching it off writes nothing at all', () => {
    expect(host.metadataArgs({ hasFfmpeg: true, format: null, wanted: false })).toEqual([]);
    expect(host.metadataArgs({ hasFfmpeg: false, format: null, wanted: false })).toEqual([]);
  });
});

describe('session cookie jar', () => {
  test('a header becomes a Netscape jar the cookie readers accept', () => {
    const jar = host.writeCookieJar(
      'sid=abc123; consent=yes',
      'https://example.com/watch?v=1'
    );
    expect(jar).toBeTruthy();
    const body = fs.readFileSync(jar, 'utf8').split('\n');
    expect(body[0]).toBe('# Netscape HTTP Cookie File');
    const record = body.find((line) => line.startsWith('.example.com'));
    expect(record).toBeTruthy();
    const fields = record.split('\t');
    expect(fields[0]).toBe('.example.com');
    expect(fields[1]).toBe('TRUE');
    expect(fields[2]).toBe('/');
    expect(fields).toHaveLength(7);
    expect(fields[3]).toBe('FALSE');
    expect(Number(fields[4])).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(fields[5]).toBe('sid');
    expect(fields[6]).toBe('abc123');
    host.removeCookieJar(jar);
    expect(fs.existsSync(jar)).toBe(false);
  });

  test('the jar handed to yt-dlp preserves a quoted semicolon in its value', () => {
    const jar = host.writeCookieJar(
      'sid=abc123; preference="left;right"; consent=yes',
      'https://WWW.Example.COM./watch?v=1'
    );
    expect(jar).toBeTruthy();
    try {
      const body = fs.readFileSync(jar, 'utf8').split('\n');
      const preference = body.find((line) => line.includes('\tpreference\t'));
      expect(preference).toBeTruthy();
      expect(preference.split('\t')[6]).toBe('"left;right"');
      expect(preference.startsWith('.example.com\t')).toBe(true);
      expect(body.some((line) => line.includes('\tright"\t'))).toBe(false);
    } finally {
      host.removeCookieJar(jar);
    }
  });

  test('a header that cannot be expressed safely returns null', () => {
    expect(host.writeCookieJar('', 'https://example.com')).toBe(null);
    expect(host.writeCookieJar('sid=has\ttab', 'https://example.com')).toBe(null);
    expect(host.writeCookieJar('not-a-pair', 'https://example.com')).toBe(null);
    expect(host.writeCookieJar('sid=x', 'not a url')).toBe(null);
  });
});

// Neither engine can write outside the browser's download folder, so the host is the
// only thing that can put a file in an indexer's watch folder. These tests use the real
// file system because the promise is exactly that: bytes end up somewhere else.
describe('a finished download can be handed to a folder outside the browser', () => {
  const roots = [];
  const mktmp = (prefix) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    roots.push(root);
    return root;
  };
  afterAll(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  test('the file lands in the target and the source disappears', async () => {
    const root = mktmp('abl-move-');
    const downloads = path.join(root, 'Downloads');
    const target = path.join(root, 'Media', 'Video');
    fs.mkdirSync(downloads);
    const source = path.join(downloads, 'ASS - Playlist.mp4');
    fs.writeFileSync(source, Buffer.alloc(2048, 0x41));

    await host.handleMoveFile({
      requestId: 'r-move',
      input: source,
      output: path.join(target, 'ASS - Playlist.mp4')
    });

    expect(fs.existsSync(source)).toBe(false);
    const landed = path.join(target, 'ASS - Playlist.mp4');
    expect(fs.existsSync(landed)).toBe(true);
    expect(fs.statSync(landed).size).toBe(2048);
  });

  test('the scraped record travels with the file as a sidecar', async () => {
    // The chunk engine fetches bytes itself, so the title, the page and the site
    // exist only in the browser's IndexedDB. A move is the last moment they can be
    // written down where the library can read them after the browser forgets.
    const root = mktmp('abl-side-');
    const source = path.join(root, 'Title [abc].mp4');
    fs.writeFileSync(source, 'bytes');
    await host.handleMoveFile({
      requestId: 'r-side',
      input: source,
      output: path.join(root, 'Library', 'Title [abc].mp4'),
      metadata: {
        title: 'Title',
        site: 'example',
        pageUrl: 'https://example.com/p',
        tags: ['one', 'two']
      }
    });

    const sidecar = path.join(root, 'Library', '.metadata', 'Title [abc].json');
    expect(fs.existsSync(sidecar)).toBe(true);
    const record = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
    expect(record.title).toBe('Title');
    expect(record.tags).toEqual(['one', 'two']);
    expect(record.savedPath).toBe(path.join(root, 'Library', 'Title [abc].mp4'));
    expect(record.savedAt).toBeTruthy();
    // Same stem as the media file, so a name index lists the pair together and a
    // media-only dedupe pass still counts one item per download.
    expect(path.basename(sidecar)).toBe('Title [abc].json');
  });

  test('a move with no metadata writes no sidecar', async () => {
    const root = mktmp('abl-side-');
    const source = path.join(root, 'plain.mp4');
    fs.writeFileSync(source, 'bytes');
    await host.handleMoveFile({
      requestId: 'r-noside',
      input: source,
      output: path.join(root, 'Library', 'plain.mp4')
    });
    expect(fs.existsSync(path.join(root, 'Library', 'plain.mp4'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'Library', 'plain.json'))).toBe(false);
  });

  test('the target folder is created on demand', async () => {
    const root = mktmp('abl-move-');
    const source = path.join(root, 'a.mp4');
    fs.writeFileSync(source, 'bytes');
    const nested = path.join(root, 'deep', 'darker', 'still');
    await host.handleMoveFile({
      requestId: 'r-mkdir',
      input: source,
      output: path.join(nested, 'a.mp4')
    });
    expect(fs.statSync(path.join(nested, 'a.mp4')).size).toBe(5);
  });

  test('a missing source leaves nothing behind and does not throw', async () => {
    const root = mktmp('abl-move-');
    await host.handleMoveFile({
      requestId: 'r-gone',
      input: path.join(root, 'gone.mp4'),
      output: path.join(root, 'Media', 'gone.mp4')
    });
    expect(fs.existsSync(path.join(root, 'Media'))).toBe(false);
  });

  test('relative paths are refused, not resolved against the host working directory', async () => {
    const before = fs.existsSync(path.join(process.cwd(), 'Media'));
    await host.handleMoveFile({ requestId: 'r-rel', input: 'a.mp4', output: 'Media/a.mp4' });
    expect(fs.existsSync(path.join(process.cwd(), 'Media'))).toBe(before);
  });

  test('a file already in the right place is a no-op, not a deletion', async () => {
    const root = mktmp('abl-move-');
    const only = path.join(root, 'a.mp4');
    fs.writeFileSync(only, 'bytes');
    // Windows answers case-insensitively and mixes separators, which is why a
    // string compare would wrongly treat this pair as two files and move one onto
    // the other. POSIX filesystems do not alias case at all — there a case variant
    // is a genuine second name — so the pair that denotes one file is the
    // identical path on those platforms.
    const twin = process.platform === 'win32' ? path.join(root, 'A.MP4') : only;
    await host.handleMoveFile({
      requestId: 'r-same',
      input: only,
      output: twin
    });
    expect(fs.existsSync(only)).toBe(true);
    expect(fs.statSync(only).size).toBe(5);
  });
});

describe('the stat that verifies a dedup claim', () => {
  function captureOutput() {
    const frames = [];
    const original = process.stdout.write;
    process.stdout.write = (chunk, callback) => {
      frames.push(Buffer.from(chunk));
      if (typeof callback === 'function') {
        callback();
      }
      return true;
    };
    return {
      frames,
      restore: () => { process.stdout.write = original; }
    };
  }

  function replyFor(handler, message) {
    const output = captureOutput();
    try {
      handler(message);
    } finally {
      output.restore();
    }
    return JSON.parse(output.frames[0].subarray(4).toString('utf8'));
  }

  async function asyncReplyFor(handler, message) {
    const output = captureOutput();
    try {
      await handler(message);
    } finally {
      output.restore();
    }
    return JSON.parse(output.frames[0].subarray(4).toString('utf8'));
  }

  let root;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-stat-'));
    fs.writeFileSync(path.join(root, 'Babe Blonde Boobs.m4s.mp4'), 'bytes');
    fs.mkdirSync(path.join(root, 'Mobile Devices'));
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('a real artifact is reported with its size', () => {
    const reply = replyFor(host.handleStatFile, {
      action: 'statFile',
      requestId: 'st-1',
      path: path.join(root, 'Babe Blonde Boobs.m4s.mp4')
    });
    expect(reply.success).toBe(true);
    expect(reply.exists).toBe(true);
    expect(reply.size).toBe(5);
    expect(typeof reply.modifiedAt).toBe('number');
  });

  test('a missing file is a fact, not a host failure', () => {
    // The worker has to tell "the library does not have this" from "this machine
    // has no host", because the first answer re-queues and the second must not.
    const reply = replyFor(host.handleStatFile, {
      action: 'statFile',
      requestId: 'st-2',
      path: path.join(root, 'Deleted By Hand.mp4')
    });
    expect(reply.success).toBe(true);
    expect(reply.exists).toBe(false);
    expect(reply.size).toBe(null);
  });

  test('a folder wearing the claimed name does not count as the artifact', () => {
    const reply = replyFor(host.handleStatFile, {
      action: 'statFile',
      requestId: 'st-3',
      path: path.join(root, 'Mobile Devices')
    });
    expect(reply.success).toBe(true);
    expect(reply.exists).toBe(false);
  });

  test('a relative path is refused rather than resolved against the host cwd', () => {
    const reply = replyFor(host.handleStatFile, {
      action: 'statFile',
      requestId: 'st-4',
      path: 'Downloads/Title.mp4'
    });
    expect(reply.success).toBe(false);
    expect(reply.error).toContain('absolute');
  });

  test('verifyFile streams the artifact and compares its SHA-256', async () => {
    const sha256 = crypto.createHash('sha256').update('bytes').digest('hex');
    const reply = await asyncReplyFor(host.handleVerifyFile, {
      action: 'verifyFile',
      requestId: 'vf-1',
      path: path.join(root, 'Babe Blonde Boobs.m4s.mp4'),
      sha256
    });
    expect(reply).toEqual(expect.objectContaining({
      success: true,
      exists: true,
      size: 5,
      sha256,
      matches: true
    }));
  });

  test('verifyFile identifies modified content instead of accepting the path', async () => {
    const reply = await asyncReplyFor(host.handleVerifyFile, {
      action: 'verifyFile',
      requestId: 'vf-2',
      path: path.join(root, 'Babe Blonde Boobs.m4s.mp4'),
      sha256: '0'.repeat(64)
    });
    expect(reply.success).toBe(true);
    expect(reply.exists).toBe(true);
    expect(reply.matches).toBe(false);
  });

  test('verifyFile keeps a missing artifact distinct from a host failure', async () => {
    const reply = await asyncReplyFor(host.handleVerifyFile, {
      action: 'verifyFile',
      requestId: 'vf-3',
      path: path.join(root, 'Deleted By Hand.mp4'),
      sha256: '0'.repeat(64)
    });
    expect(reply).toEqual(expect.objectContaining({ success: true, exists: false, matches: false }));
  });
});

describe('ffmpeg refusals are classified, not just reported', () => {
  // The live failure that started this: "@Shark's profile_1 [...].ts" was a
  // fragmented MP4 segment with no init segment. ffmpeg said so exactly, the
  // extension logged it as a remux failure, and the retry loop kept asking.
  test('an input that cannot be opened at all is unplayable', () => {
    expect(host.remuxUnplayable(
      '[mov,mp4,m4a,3gp,3g2,mj2 @ 0000] trun track id unknown, no tfhd was found')).toBe(true);
    expect(host.remuxUnplayable('Error opening input: Invalid data found when processing input')).toBe(true);
    expect(host.remuxUnplayable('moov atom not found')).toBe(true);
  });

  test('a conversion failure is not mistaken for an unplayable file', () => {
    expect(host.remuxUnplayable('Unknown encoder h264_nvenc')).toBe(false);
    expect(host.remuxUnplayable('No space left on device')).toBe(false);
    expect(host.remuxUnplayable('')).toBe(false);
    expect(host.remuxUnplayable(null)).toBe(false);
  });
});

describe('RT-016: an artifact outranks a non-zero exit', () => {
  test('a postprocess failure over a real file reports done with a warning', () => {
    expect(host.terminalOutcome(1, ['C:\\a.mp4']))
      .toEqual({ state: 'done', warning: 'postprocess failed (exit 1)' });
  });

  test('a non-zero exit with no file is still a failure', () => {
    expect(host.terminalOutcome(1, [])).toEqual({ state: 'failed' });
  });

  test('a clean exit is done and carries no warning', () => {
    expect(host.terminalOutcome(0, ['C:\\a.mp4'])).toEqual({ state: 'done', warning: null });
  });
});

describe('RT-013: a detail with newlines cannot forge log lines', () => {
  test('breaks are escaped, not deleted', () => {
    // A unique marker proves THIS call appended: an older rt013 line from
    // a previous run would satisfy a bare contains-check vacuously. The
    // size growth this replaces was a rotation race - rotateDiagLog
    // truncates the shared log every 500 appends and any suite can cross
    // that line mid-test, which reads as "the log shrank".
    const marker = `rt013-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    host.logDiag('rt013', `first\nsecond\r\nthird ${marker}`);
    const log = path.join(__dirname, '..', 'native-host', 'host-stderr.log');
    const text = fs.readFileSync(log, 'utf8');
    // Find THIS call's line by its marker, not .pop(): the log is
    // shared and jest runs suites in parallel workers, so another
    // suite's host can append after us and steal "the last line".
    const line = text.split('\n').find((l) => l.includes(marker));
    expect(line).toBeDefined();
    expect(line).toContain('first\\nsecond\\nthird');
    expect(line).toContain(marker);
  });
});

describe('native streaming merge protocol', () => {
  let root;
  let host;
  let previousRoots;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-merge-'));
    previousRoots = process.env.ABLIERATED_HOST_ROOTS;
    process.env.ABLIERATED_HOST_ROOTS = root;
    jest.resetModules();
    host = require('../native-host/host.js');
  });

  afterEach(() => {
    if (previousRoots === undefined) delete process.env.ABLIERATED_HOST_ROOTS;
    else process.env.ABLIERATED_HOST_ROOTS = previousRoots;
    jest.resetModules();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function call(handler, message) {
    const frames = [];
    const original = process.stdout.write;
    process.stdout.write = (chunk, callback) => {
      frames.push(Buffer.from(chunk));
      if (typeof callback === 'function') callback();
      return true;
    };
    try {
      handler(message);
    } finally {
      process.stdout.write = original;
    }
    return JSON.parse(frames[0].subarray(4).toString('utf8'));
  }

  function start(name = 'merged.bin') {
    const reply = call(host.handleMergeStart, {
      action: 'mergeStart', requestId: crypto.randomUUID(), output: path.join(root, name)
    });
    expect(reply.success).toBe(true);
    return reply.mergeId;
  }

  function append(mergeId, data) {
    return call(host.handleMergeAppend, {
      action: 'mergeAppend', requestId: crypto.randomUUID(), mergeId,
      base64: Buffer.from(data).toString('base64')
    });
  }

  test('bounded appends produce the exact bytes and streaming SHA-256', () => {
    const mergeId = start();
    expect(append(mergeId, 'hello ').success).toBe(true);
    expect(append(mergeId, 'world').success).toBe(true);
    const finished = call(host.handleMergeFinish, {
      action: 'mergeFinish', requestId: 'finish-1', mergeId
    });
    expect(finished.success).toBe(true);
    expect(finished.size).toBe(11);
    expect(finished.sha256).toBe(crypto.createHash('sha256').update('hello world').digest('hex'));
    expect(fs.readFileSync(finished.output, 'utf8')).toBe('hello world');
    const committed = call(host.handleMergeCommit, {
      action: 'mergeCommit', requestId: 'commit-1', mergeId
    });
    expect(committed.success).toBe(true);
    expect(fs.existsSync(finished.output)).toBe(true);
  });

  test('an oversized append is refused without reaching the output', () => {
    const mergeId = start();
    const reply = call(host.handleMergeAppend, {
      action: 'mergeAppend', requestId: 'too-large', mergeId,
      base64: Buffer.alloc(1024 * 1024 + 1).toString('base64')
    });
    expect(reply.success).toBe(false);
    expect(reply.error).toMatch(/chunk cap/);
    call(host.handleMergeAbort, { action: 'mergeAbort', requestId: 'abort-1', mergeId });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  test('abort after finish removes a duplicate output', () => {
    const mergeId = start('duplicate.bin');
    append(mergeId, 'duplicate');
    const finished = call(host.handleMergeFinish, {
      action: 'mergeFinish', requestId: 'finish-2', mergeId
    });
    expect(fs.existsSync(finished.output)).toBe(true);
    const aborted = call(host.handleMergeAbort, {
      action: 'mergeAbort', requestId: 'abort-2', mergeId
    });
    expect(aborted.success).toBe(true);
    expect(fs.existsSync(finished.output)).toBe(false);
  });

  test('commit refuses an unfinished merge and an unknown id is named', () => {
    const mergeId = start('unfinished.bin');
    expect(call(host.handleMergeCommit, {
      action: 'mergeCommit', requestId: 'commit-open', mergeId
    })).toEqual(expect.objectContaining({ success: false, error: 'merge is not finished' }));
    call(host.handleMergeAbort, { action: 'mergeAbort', requestId: 'abort-open', mergeId });
    expect(call(host.handleMergeCommit, {
      action: 'mergeCommit', requestId: 'commit-missing', mergeId: 'missing'
    })).toEqual(expect.objectContaining({ success: false, error: 'unknown merge id' }));
  });
});

describe('RT-019: a semicolon inside a cookie value stays inside it', () => {
  test('a quoted value containing a raw semicolon stays one record', () => {
    // The old split turned this into three cookies, so the jar carried a cookie
    // the site never sent.
    expect(host.splitCookieHeader('a=1; b="a;b"; c=3')).toEqual(['a=1', 'b="a;b"', 'c=3']);
  });

  test('a backslash outside quotes is value, not an escape', () => {
    // RFC 6265 has no backslash escape; a trailing backslash is part of the
    // value and the semicolon after it is a real separator.
    expect(host.splitCookieHeader('a=1; b="quoted"\\; c=trailing'))
      .toEqual(['a=1', 'b="quoted"\\', 'c=trailing']);
  });

  test('a plain header still splits on every semicolon', () => {
    expect(host.splitCookieHeader('a=1; b=2; c=3')).toEqual(['a=1', 'b=2', 'c=3']);
  });

  test('an unquoted semicolon still splits', () => {
    expect(host.splitCookieHeader('a=1;b=2')).toEqual(['a=1', 'b=2']);
  });
});

describe('RT-016 cause: a non-media body is not asked for ffmpeg embedding', () => {
  test('a launcher or text body is not media', () => {
    for (const url of ['http://x.test/p.cmd', 'http://x.test/p.js', 'http://x.test/p.txt',
                       'http://x.test/p.html']) {
      expect(host.bodyIsMedia(url)).toBe(false);
    }
  });

  test('a media body is still embedded', () => {
    for (const url of ['http://x.test/v.mp4', 'http://x.test/v.m3u8', 'http://x.test/v.wav']) {
      expect(host.bodyIsMedia(url)).toBe(true);
    }
  });

  test('an unknown or extensionless body keeps today behaviour', () => {
    expect(host.bodyIsMedia('http://x.test/stream')).toBe(true);
    expect(host.bodyIsMedia('http://x.test/v.mkv?token=1')).toBe(true);
  });
});

// RT-001 residual closure: the widening is an operator grant read from the
// environment at host start, logged once, and the sender's allowOutside
// message flag is inert. These tests pin all three directions: the extra
// root works, the message flag does not, the blunt grant works, and
// handleDownload refuses an outside outputDir even with the flag set.

describe('RT-001 residual: the widening is an operator grant, not a message flag', () => {
  function captureOutput() {
    const frames = [];
    const original = process.stdout.write;
    process.stdout.write = (chunk, callback) => {
      frames.push(Buffer.from(chunk));
      if (typeof callback === 'function') {
        callback();
      }
      return true;
    };
    return {
      frames,
      restore: () => { process.stdout.write = original; }
    };
  }

  // Frames are a 4-byte little-endian length followed by JSON, the native
  // messaging wire format.
  function decode(frames) {
    return frames.map((frame) => JSON.parse(frame.subarray(4).toString('utf8')));
  }

  // host.js reads its environment once at module load, so each case needs a
  // fresh module with its own env.
  function loadHostWithEnv(env) {
    jest.resetModules();
    const keys = ['ABLIERATED_HOST_ROOTS', 'ABLIERATED_HOST_EXTRA_ROOTS',
      'ABLIERATED_HOST_ALLOW_OUTSIDE'];
    const previous = {};
    for (const key of keys) {
      previous[key] = process.env[key];
      if (env[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = env[key];
      }
    }
    const mod = require('../native-host/host.js');
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    return mod;
  }

  function tempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'abl-rt001-'));
  }

  test('an extra root from the environment is honoured', () => {
    const roots = tempDir();
    const extra = tempDir();
    try {
      const mod = loadHostWithEnv({
        ABLIERATED_HOST_ROOTS: roots,
        ABLIERATED_HOST_EXTRA_ROOTS: extra
      });
      const res = mod.confinePath(path.join(extra, 'x.mp4'), 'test', { mutating: true });
      expect(res.ok).toBe(true);
    } finally {
      fs.rmSync(roots, { recursive: true, force: true });
      fs.rmSync(extra, { recursive: true, force: true });
    }
  });

  test('a message-level allowOutside is inert, and the refusal names the remedy', () => {
    const roots = tempDir();
    const outside = tempDir();
    try {
      const mod = loadHostWithEnv({ ABLIERATED_HOST_ROOTS: roots });
      const res = mod.confinePath(path.join(outside, 'x.mp4'), 'test',
        { mutating: true, allowOutside: true });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/ABLIERATED_HOST_EXTRA_ROOTS/);
    } finally {
      fs.rmSync(roots, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test('the blunt grant accepts any absolute path', () => {
    const roots = tempDir();
    try {
      const mod = loadHostWithEnv({
        ABLIERATED_HOST_ROOTS: roots,
        ABLIERATED_HOST_ALLOW_OUTSIDE: '1'
      });
      const res = mod.confinePath(path.join(os.tmpdir(), 'elsewhere.mp4'), 'test',
        { mutating: true });
      expect(res.ok).toBe(true);
    } finally {
      fs.rmSync(roots, { recursive: true, force: true });
    }
  });

  test('handleDownload refuses an outside outputDir even with the message flag', async () => {
    const roots = tempDir();
    const outside = tempDir();
    const output = captureOutput();
    try {
      const mod = loadHostWithEnv({ ABLIERATED_HOST_ROOTS: roots });
      await mod.handleDownload({
        url: 'https://example.test/a.mp4',
        jobId: 'j-rt001-residual',
        outputDir: outside,
        allowOutside: true
      });
    } finally {
      output.restore();
      fs.rmSync(roots, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
    const failure = decode(output.frames).find((event) => event.state === 'failed');
    expect(failure).toBeDefined();
    expect(failure.error).toMatch(/outside configured roots/);
  });
});
