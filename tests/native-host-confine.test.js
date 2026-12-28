// M-83: the old path tests pinned only "relative refused" — the weakest of the
// things confinePath does. These pin the discriminating cases: an escape that
// resolves inside the tree (`..` segments), an absolute path outside the root,
// and a symlink inside the root that points out. The root is set before the
// require because HOST_ROOTS is read once at module load.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-confine-'));
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-outside-'));
process.env.ABLIERATED_HOST_ROOTS = root;

const host = require('../native-host/host.js');

function replyFrom(writes) {
  const bytes = Buffer.concat(writes);
  const length = bytes.readUInt32LE(0);
  return JSON.parse(bytes.subarray(4, 4 + length).toString('utf8'));
}

async function replyFor(handler, message) {
  const writes = [];
  const spy = jest.spyOn(process.stdout, 'write').mockImplementation((chunk, encoding, callback) => {
    writes.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    if (typeof encoding === 'function') encoding();
    if (typeof callback === 'function') callback();
    return true;
  });
  try {
    await handler(message);
  } finally {
    spy.mockRestore();
  }
  return replyFrom(writes);
}

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

describe('confinePath discriminates escapes (M-83)', () => {
  test('a path under the root is accepted', () => {
    const inside = path.join(root, 'Downloads', 'clip.mp4');
    expect(host.confinePath(inside, 'input').ok).toBe(true);
  });

  test('a relative path is refused', () => {
    expect(host.confinePath('Downloads/clip.mp4', 'input').ok).toBe(false);
  });

  test('a .. segment escaping the root is refused', () => {
    const escape = path.join(root, 'Downloads', '..', '..', 'Windows', 'win.ini');
    expect(host.confinePath(escape, 'input').ok).toBe(false);
  });

  test('an absolute path outside the root is refused', () => {
    const stranger = path.join(outside, 'clip.mp4');
    expect(host.confinePath(stranger, 'input').ok).toBe(false);
  });

  test('a symlink inside the root pointing outside is refused', () => {
    const link = path.join(root, 'Downloads', 'link.mp4');
    fs.mkdirSync(path.join(root, 'Downloads'), { recursive: true });
    // The target must exist: confinePath falls back to confining the resolved
    // PARENT when the realpath misses, and a missing target would make the
    // parent the only thing judged — inside the root, correctly.
    fs.writeFileSync(path.join(outside, 'clip.mp4'), Buffer.alloc(16, 0x42));
    try {
      fs.symlinkSync(path.join(outside, 'clip.mp4'), link);
    } catch (error) {
      // Windows without developer mode: the link cannot be made; the refusal of
      // the plain outside path is still pinned above.
      return;
    }
    expect(host.confinePath(link, 'input').ok).toBe(false);
  });
  test('a missing child beneath a symlinked grandparent is judged by its real target', () => {
    const target = path.join(outside, 'actual');
    const link = path.join(root, 'linked');
    fs.mkdirSync(target, { recursive: true });
    try {
      fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      // Windows without symlink permission: the plain outside control above
      // still pins refusal; do not claim this specific link ran.
      return;
    }
    const candidate = path.join(link, 'missing-child', 'clip.mp4');
    expect(host.confinePath(candidate, 'write', { mutating: true }).ok).toBe(false);
  });
});
describe('openFolder: the file-manager opener, confined and answered (UX pass 4)', () => {
  let writes;
  let spawned;
  beforeEach(() => {
    writes = [];
    spawned = [];
    jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    });
    host.setSpawnImpl((cmd, args) => {
      spawned.push([cmd, args]);
      return { unref: () => {} };
    });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    host.setSpawnImpl(null);
  });

  test('a directory under the root spawns the file manager and answers', () => {
    const dir = fs.mkdtempSync(path.join(root, 'library'));
    host.handleOpenFolder({ action: 'openFolder', path: dir, requestId: 7 });
    expect(spawned).toHaveLength(1);
    expect(spawned[0][1]).toEqual([dir]);
    const reply = JSON.parse(Buffer.concat(writes).subarray(4).toString());
    expect(reply.requestId).toBe(7);
    expect(reply.success).toBe(true);
  });

  test('a missing folder answers without spawning', () => {
    host.handleOpenFolder({ action: 'openFolder', path: path.join(root, 'nope'), requestId: 8 });
    expect(spawned).toHaveLength(0);
    expect(JSON.parse(Buffer.concat(writes).subarray(4).toString()).error).toBe('folder does not exist');
  });

  test('a file answers not-a-folder without spawning', () => {
    const file = path.join(root, 'clip.mp4');
    fs.writeFileSync(file, 'x');
    host.handleOpenFolder({ action: 'openFolder', path: file, requestId: 9 });
    expect(spawned).toHaveLength(0);
    expect(JSON.parse(Buffer.concat(writes).subarray(4).toString()).error).toBe('not a folder');
  });

  test('a path outside the roots is refused before anything spawns', () => {
    const dir = fs.mkdtempSync(path.join(outside, 'library'));
    host.handleOpenFolder({ action: 'openFolder', path: dir, requestId: 10 });
    expect(spawned).toHaveLength(0);
    expect(JSON.parse(Buffer.concat(writes).subarray(4).toString()).success).toBe(false);
  });
});

describe('yt-dlp progress grammar (UX pass 5: the chain was there, unpinned)', () => {
  test('a percent line carries percent, speed and eta', () => {
    expect(host.parseYtDlpProgressLine('[download]  45.2% of 10.00MiB at 1.23MiB/s ETA 00:04'))
      .toEqual({ state: 'downloading', percent: 45, speed: '1.23MiB/s', eta: '00:04' });
  });

  test('a percent line without speed or eta keeps its percent', () => {
    expect(host.parseYtDlpProgressLine('[download]   7.0% of ~ 2.10MiB'))
      .toEqual({ state: 'downloading', percent: 7, speed: null, eta: null });
  });

  test('an item header and a destination line are their own events', () => {
    expect(host.parseYtDlpProgressLine('[download] Downloading item 2 of 3: Some Clip'))
      .toEqual({ state: 'item', index: 2, total: 3, title: 'Some Clip' });
    expect(host.parseYtDlpProgressLine('[download] Destination: C:\\Media\\Some Clip.mp4'))
      .toEqual({ state: 'file', file: 'C:\\Media\\Some Clip.mp4' });
  });

  test('everything else is noise to the bar', () => {
    expect(host.parseYtDlpProgressLine('[info] Extracting URL: https://x.test/v')).toBeNull();
    expect(host.parseYtDlpProgressLine('[youtube] nsig extraction: done')).toBeNull();
  });
});

describe('RT-001/RT-002: writers are confined, override is explicit, unset roots fail closed', () => {
  test('a download outputDir outside the roots is refused', async () => {
    const writes = [];
    const spawned = [];
    jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    });
    host.setSpawnImpl((cmd, args) => { spawned.push([cmd, args]); return { unref: () => {} }; });
    await host.handleDownload({
      action: 'download', jobId: 'rt001-deny', url: 'http://127.0.0.1:1/x.mp4',
      outputDir: path.join(outside, 'rt001-deny')
    });
    jest.restoreAllMocks();
    host.setSpawnImpl(null);
    expect(spawned).toHaveLength(0);
    const reply = JSON.parse(Buffer.concat(writes).subarray(4).toString());
    expect(reply.success).toBe(false);
    expect(reply.error).toMatch(/outside configured roots/);
  });

  test('the widening is an operator grant: the message flag is inert, the env grants work', () => {
    // RT-001 residual closure: the sender's flag widens nothing.
    const refused = host.confinePath(path.join(outside, 'clip.mp4'), 'download outputDir',
      { mutating: true, allowOutside: true });
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/ABLIERATED_HOST_EXTRA_ROOTS/);

    jest.resetModules();
    const saved = {
      ABLIERATED_HOST_ROOTS: process.env.ABLIERATED_HOST_ROOTS,
      ABLIERATED_HOST_EXTRA_ROOTS: process.env.ABLIERATED_HOST_EXTRA_ROOTS,
      ABLIERATED_HOST_ALLOW_OUTSIDE: process.env.ABLIERATED_HOST_ALLOW_OUTSIDE
    };
    const extra = fs.mkdtempSync(path.join(outside, 'extra'));
    const outsidePath = path.join(outside, 'clip.mp4');
    try {
      process.env.ABLIERATED_HOST_EXTRA_ROOTS = extra;
      jest.resetModules();
      delete require.cache[require.resolve('../native-host/host.js')];
      const granted = require('../native-host/host.js');
      expect(granted.confinePath(path.join(extra, 'x.mp4'), 'download outputDir',
        { mutating: true }).ok).toBe(true);
      expect(granted.confinePath(outsidePath, 'download outputDir',
        { mutating: true }).ok).toBe(false);

      process.env.ABLIERATED_HOST_ALLOW_OUTSIDE = '1';
      delete require.cache[require.resolve('../native-host/host.js')];
      // jest keeps its own module registry: delete require.cache alone does
      // not evict it, so every fresh-env require needs a reset first.
      jest.resetModules();
      delete require.cache[require.resolve('../native-host/host.js')];
      const blunt = require('../native-host/host.js');
      expect(blunt.confinePath(outsidePath, 'download outputDir',
        { mutating: true }).ok).toBe(true);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      delete require.cache[require.resolve('../native-host/host.js')];
      require('../native-host/host.js');
    }
  });

  test('roots unset: a writing action is refused, a read still answers', () => {
    jest.resetModules();
    const saved = process.env.ABLIERATED_HOST_ROOTS;
    delete process.env.ABLIERATED_HOST_ROOTS;
    delete require.cache[require.resolve('../native-host/host.js')];
    const bare = require('../native-host/host.js');
    const outsidePath = path.join(outside, 'clip.mp4');
    expect(bare.confinePath(outsidePath, 'download outputDir', { mutating: true }).ok).toBe(false);
    expect(bare.confinePath(outsidePath, 'statFile').ok).toBe(true);
    process.env.ABLIERATED_HOST_ROOTS = saved;
    delete require.cache[require.resolve('../native-host/host.js')];
  });

  // RT-001's other half: handleWidevine confines message.device. The download
  // tests above pin handleDownload; these pin the widevine device path.
  test('a widevine device path outside the roots is refused (RT-001 widevine half)', async () => {
    const writes = [];
    const spawned = [];
    jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    });
    host.setSpawnImpl((cmd, args) => { spawned.push([cmd, args]); return { unref: () => {} }; });
    await host.handleWidevine({
      action: 'widevine', requestId: 21,
      device: path.join(outside, 'device.wvd'),
      pssh: 'AAEC', licenseUrl: 'http://127.0.0.1:1/lic', manifestUrl: 'http://127.0.0.1:1/m.mpd'
    });
    jest.restoreAllMocks();
    host.setSpawnImpl(null);
    expect(spawned).toHaveLength(0);
    const reply = JSON.parse(Buffer.concat(writes).subarray(4).toString());
    expect(reply.requestId).toBe(21);
    expect(reply.success).toBe(false);
    expect(reply.error).toMatch(/outside configured roots/);
  });

  test('widevine device has no override: allowOutside in the message is ignored', async () => {
    const writes = [];
    jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    });
    host.setSpawnImpl(() => { throw new Error('must not spawn'); });
    await host.handleWidevine({
      action: 'widevine', requestId: 22,
      device: path.join(outside, 'device.wvd'), allowOutside: true,
      pssh: 'AAEC', licenseUrl: 'http://127.0.0.1:1/lic', manifestUrl: 'http://127.0.0.1:1/m.mpd'
    });
    jest.restoreAllMocks();
    host.setSpawnImpl(null);
    const reply = JSON.parse(Buffer.concat(writes).subarray(4).toString());
    expect(reply.success).toBe(false);
    expect(reply.error).toMatch(/outside configured roots/);
  });

  test('roots unset: the widevine device confinement is a read and passes (RT-002 rule)', () => {
    jest.resetModules();
    const saved = process.env.ABLIERATED_HOST_ROOTS;
    delete process.env.ABLIERATED_HOST_ROOTS;
    delete require.cache[require.resolve('../native-host/host.js')];
    const bare = require('../native-host/host.js');
    const devicePath = path.join(outside, 'device.wvd');
    // handleWidevine calls confinePath(device, 'widevine device') with NO mutating
    // flag, so under unset roots it follows the read-passes rule (RT-002). A
    // mutating action under the same conditions is refused (pinned above). Pinning
    // both directions documents that the device path is currently a read; making it
    // fail closed would be a one-word change ({ mutating: true }) — a follow-up,
    // not shipped here.
    expect(bare.confinePath(devicePath, 'widevine device').ok).toBe(true);
    expect(bare.confinePath(devicePath, 'widevine device', { mutating: true }).ok).toBe(false);
    process.env.ABLIERATED_HOST_ROOTS = saved;
    delete require.cache[require.resolve('../native-host/host.js')];
  });
});

describe('D26 write-handler roots-unset matrix', () => {
  test('every write handler fails closed before touching a tool or file', async () => {
    jest.resetModules();
    const saved = process.env.ABLIERATED_HOST_ROOTS;
    delete process.env.ABLIERATED_HOST_ROOTS;
    delete require.cache[require.resolve('../native-host/host.js')];
    const bare = require('../native-host/host.js');
    const target = path.join(outside, 'matrix.mp4');
    const gifInput = path.join(outside, 'matrix.webp');
    const gifOutput = path.join(outside, 'matrix.gif');
    const cases = [
      ['remux', bare.handleRemux, { input: target, output: target }],
      ['convertGif', bare.handleConvertGif, { input: gifInput, output: gifOutput }],
      ['moveFile', bare.handleMoveFile, { input: target, output: target }],
      ['mux', bare.handleMux, { inputs: [target, target], output: target }],
      ['writeMetadata', bare.handleWriteMetadata, { path: target, metadata: {} }],
      ['convert', bare.handleConvert, { input: target, output: target, format: 'mp4' }],
      ['extractAudio', bare.handleExtractAudio, { input: target, output: target }],
      ['mergeStart', bare.handleMergeStart, { output: target }],
      ['download', bare.handleDownload, { url: 'http://127.0.0.1:1/x.mp4', outputDir: outside }]
    ];
    try {
      for (const [name, handler, message] of cases) {
        const reply = await replyFor(handler, { ...message, requestId: name });
        expect(reply.success).toBe(false);
        expect(reply.error).toMatch(/roots unconfigured/);
      }
    } finally {
      if (saved === undefined) delete process.env.ABLIERATED_HOST_ROOTS;
      else process.env.ABLIERATED_HOST_ROOTS = saved;
      jest.resetModules();
      delete require.cache[require.resolve('../native-host/host.js')];
    }
  });
});

describe('D11 remux uses temporary sibling output', () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(root, 'remux-'));
  });
  afterEach(() => {
    host.setSpawnImpl(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function installProcess(code, bytes) {
    host.setSpawnImpl((tool, args) => {
      const child = new EventEmitter();
      child.pid = 4242;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => {
        if (bytes !== null) fs.writeFileSync(args[args.length - 1], bytes);
        child.emit('exit', code);
        child.emit('close', code);
      });
      return child;
    });
  }

  test('nonzero same-path remux preserves the source and removes only temporary output', async () => {
    installProcess(1, null);
    const media = path.join(dir, 'same.mp4');
    fs.writeFileSync(media, 'original');
    const reply = await replyFor(host.handleRemux, {
      requestId: 'remux-fail', input: media, output: media
    });
    expect(reply.success).toBe(false);
    expect(fs.readFileSync(media, 'utf8')).toBe('original');
    expect(fs.readdirSync(dir).filter((name) => name.includes('.remux-'))).toEqual([]);
  });

  test('successful same-path remux replaces output without deleting it as source', async () => {
    installProcess(0, 'remuxed');
    const media = path.join(dir, 'same.mp4');
    fs.writeFileSync(media, 'original');
    const reply = await replyFor(host.handleRemux, {
      requestId: 'remux-ok', input: media, output: media, deleteSource: true
    });
    expect(reply.success).toBe(true);
    expect(fs.readFileSync(media, 'utf8')).toBe('remuxed');
    expect(fs.readdirSync(dir).filter((name) => name.includes('.remux-'))).toEqual([]);
  });
});
