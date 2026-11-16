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

const host = require('../native-host/host.js');

describe('output directory resolution', () => {
  test('an absolute directory is kept and normalised', () => {
    const absolute = path.join(os.tmpdir(), 'dl', 'nested', '..', 'out');
    expect(host.resolveOutputDir(absolute)).toBe(path.join(os.tmpdir(), 'dl', 'out'));
  });

  test('a relative directory falls back to Downloads rather than the CWD', () => {
    const resolved = host.resolveOutputDir('relative/dir');
    expect(path.isAbsolute(resolved)).toBe(true);
    expect(resolved).toBe(path.join(process.env.USERPROFILE || '.', 'Downloads'));
  });

  test('a missing directory falls back to Downloads', () => {
    expect(host.resolveOutputDir(undefined)).toBe(
      path.join(process.env.USERPROFILE || '.', 'Downloads')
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

  test('the generic extractor is told to impersonate a browser', () => {
    // Cloudflare answers a plain TLS fingerprint with 403; this is the switch
    // that makes yt-dlp go through curl_cffi instead.
    const args = [];
    host.addExtractorRuntimeArgs(args);
    expect(args).toEqual(expect.arrayContaining(['--extractor-args', 'generic:impersonate']));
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
});

describe('metadata flags', () => {
  test('tags and a jpg cover are embedded when ffmpeg is present', () => {
    expect(host.metadataArgs({ hasFfmpeg: true, format: null, wanted: true }))
      .toEqual(['--add-metadata', '--embed-thumbnail', '--convert-thumbnails', 'jpg']);
  });

  test('webm gets tags but no cover', () => {
    expect(host.metadataArgs({ hasFfmpeg: true, format: 'bv*[ext=webm]', wanted: true }))
      .toEqual(['--add-metadata']);
  });

  test('switching it off drops both, and no ffmpeg drops both', () => {
    expect(host.metadataArgs({ hasFfmpeg: true, format: null, wanted: false })).toEqual([]);
    expect(host.metadataArgs({ hasFfmpeg: false, format: null, wanted: true })).toEqual([]);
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
    expect(Number(fields[3])).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(fields[4]).toBe('sid');
    expect(fields[5]).toBe('abc123');
    host.removeCookieJar(jar);
    expect(fs.existsSync(jar)).toBe(false);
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
  test('the file lands in the target and the source disappears', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-move-'));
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

  test('the target folder is created on demand', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-move-'));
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
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-move-'));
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
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-move-'));
    const only = path.join(root, 'a.mp4');
    fs.writeFileSync(only, 'bytes');
    // Windows answers case-insensitively and mixes separators, which is why a
    // string compare would wrongly treat this pair as two files and move one onto
    // the other.
    await host.handleMoveFile({
      requestId: 'r-same',
      input: only,
      output: path.join(root, 'A.MP4')
    });
    expect(fs.existsSync(only)).toBe(true);
    expect(fs.statSync(only).size).toBe(5);
  });
});
