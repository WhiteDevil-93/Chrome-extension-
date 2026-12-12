'use strict';

// The widepipe action has two layers worth pinning separately:
//   - the host's pure argv builder / exit classifier (require'd directly),
//   - the worker's allowlist gate and job marshalling (loaded in a vm with a
//     fake native port, exactly as a mocked host would answer).
// The discrimination test is the allowlist one: without the entry the UI
// target resolution must be null, so the panel hides the affordance.

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const host = require(path.join(ROOT, 'native-host', 'host.js'));

describe('host argv construction', () => {
  test('dry run stays the CLI default: no --no-dry-run unless explicitly overridden', () => {
    const args = host.buildWidepipeArgs({ manifestUrl: 'http://127.0.0.1:1/m.mpd' });
    expect(args).not.toContain('--no-dry-run');
    expect(args).toContain('--emit-keys');
    expect(args.slice(0, 4)).toEqual(['-m', 'widepipe', 'acquire', 'http://127.0.0.1:1/m.mpd']);
  });

  test('dryRun:false adds the override flag', () => {
    const args = host.buildWidepipeArgs({ manifestUrl: 'http://x/m.mpd', dryRun: false });
    expect(args).toContain('--no-dry-run');
  });

  test('pssh, licence URL and headers ride as their own flags', () => {
    const args = host.buildWidepipeArgs({
      manifestUrl: 'http://x/m.mpd', pssh: 'AAAA', licenceUrl: 'http://x/lic',
      headers: ['Cookie: sid=1']
    });
    expect(args.join(' ')).toContain('--pssh-base64 AAAA');
    expect(args.join(' ')).toContain('--licence-url http://x/lic');
    expect(args.join(' ')).toContain('--header Cookie: sid=1');
  });
});

describe('host exit classification', () => {
  test('exit 3 is a seam miss and carries the CLI error', () => {
    const result = host.interpretWidepipeResult(3, '', '',
      JSON.stringify({ ok: false, seam: 'NoDeviceConfigured', error: 'no device' }));
    expect(result.classified).toBe('seam-miss');
    expect(result.error).toBe('no device');
  });

  test('a 429 reason is the rate-limit class', () => {
    const result = host.interpretWidepipeResult(1, '', 'licence endpoint returned 429', '');
    expect(result.classified).toBe('rate-limited');
  });

  test('a plain refusal stays refused', () => {
    const result = host.interpretWidepipeResult(1, '', '', JSON.stringify({ ok: false, reason: 'nope' }));
    expect(result.classified).toBe('refused');
    expect(result.error).toBe('nope');
  });

  test('exit 0 with an ok payload is done and carries keys', () => {
    const payload = JSON.stringify({ ok: true, keys: [{ kid: 'a', key: 'b' }], content_keys: ['b'] });
    const result = host.interpretWidepipeResult(0, payload, '', payload);
    expect(result.state).toBe('done');
    expect(result.contentKeys).toEqual(['b']);
  });
});

// ---- worker side -----------------------------------------------------------

function deepStub() {
  const stub = new Proxy(function () {}, {
    get(target, key) {
      if (key === 'then') return undefined;
      if (Object.prototype.hasOwnProperty.call(target, key)) return target[key];
      if (typeof key === 'string') return deepStub();
      return undefined;
    },
    set(target, key, value) { target[key] = value; return true; },
    apply() { return Promise.resolve([]); }
  });
  return stub;
}

const EXPORT_NAMES = ['handleMessage', 'widepipeTargetFor', 'startWidepipeAcquire'];

function loadBackground(chromeOverrides = {}) {
  const source = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
  const chrome = deepStub();
  chrome.runtime.getManifest = () => ({ version: 'test' });
  Object.assign(chrome, chromeOverrides);
  chrome.runtime = Object.assign(deepStub(), chromeOverrides.runtime || {});
  chrome.runtime.getManifest = () => ({ version: 'test' });
  chrome.runtime.getURL = (p) => `chrome-extension://test/${p}`;
  const sandbox = {
    console: { log() {}, debug() {}, info() {}, warn() {}, error() {} },
    setTimeout: (fn) => { if (typeof fn === 'function') Promise.resolve().then(fn); return 1; },
    setInterval: () => 1,
    clearTimeout() {},
    clearInterval() {},
    crypto: require('node:crypto').webcrypto,
    atob, btoa, URL, Blob, TextDecoder, AbortController,
    fetch: () => Promise.resolve({ ok: false, text: () => '', json: () => ({}) }),
    chrome,
    indexedDB: deepStub()
  };
  const context = vm.createContext(sandbox);
  const script = new vm.Script(`${source}\n;({ ${EXPORT_NAMES.join(', ')} });`);
  return { ...script.runInContext(context), chrome };
}

const TARGETS = {
  loopback: ['127.0.0.1', 'localhost'],
  dev: [{ host: 'ops.example', name: 'Ops staging' }],
  deny: ['blocked.example']
};

describe('worker allowlist gate', () => {
  test('a dev entry resolves to its configured name', () => {
    const bg = loadBackground();
    expect(bg.widepipeTargetFor('https://ops.example/manifest.mpd', TARGETS)).toBe('Ops staging');
  });

  test('an FQDN trailing dot resolves to the same configured target', () => {
    const bg = loadBackground();
    expect(bg.widepipeTargetFor('https://WWW.Ops.Example.:443/manifest.mpd', {
      ...TARGETS,
      dev: [{ host: 'WWW.Ops.Example.', name: 'Ops staging' }]
    })).toBe('Ops staging');
  });

  test('loopback resolves to the host', () => {
    const bg = loadBackground();
    expect(bg.widepipeTargetFor('http://127.0.0.1:9/m.mpd', TARGETS)).toBe('127.0.0.1');
  });

  test('deny beats everything', () => {
    const bg = loadBackground();
    const targets = { ...TARGETS, dev: [...TARGETS.dev, { host: 'blocked.example', name: 'B' }] };
    expect(bg.widepipeTargetFor('https://blocked.example/x', targets)).toBeNull();
  });

  test('DISCRIMINATION: without an entry there is no target, so the UI hides', () => {
    const bg = loadBackground();
    expect(bg.widepipeTargetFor('https://unknown.example/x', TARGETS)).toBeNull();
  });

  test('no targets at all (host down) resolves nothing', () => {
    const bg = loadBackground();
    expect(bg.widepipeTargetFor('http://127.0.0.1:9/m.mpd', null)).toBeNull();
  });
});

function fakePort(responder) {
  const posted = [];
  const listeners = [];
  const deliver = (message) => {
    for (const fn of listeners) fn(message);
  };
  const port = {
    posted,
    listeners,
    postMessage(message) {
      posted.push(message);
      if (responder) Promise.resolve().then(() => responder(message, deliver));
    },
    onMessage: { addListener(fn) { listeners.push(fn); } },
    onDisconnect: { addListener() {} }
  };
  return port;
}

describe('worker job marshalling', () => {
  test('acquireWithWidepipe posts one widepipe-acquire job with the manifest URL', async () => {
    const port = fakePort();
    const bg = loadBackground({ runtime: { connectNative: () => port } });
    const response = await new Promise((resolve) => {
      bg.handleMessage({ action: 'acquireWithWidepipe', manifestUrl: 'http://127.0.0.1:9/m.mpd' },
        {}, resolve);
    });
    expect(response.success).toBe(true);
    const acquire = port.posted.find((m) => m.action === 'widepipe-acquire');
    expect(acquire).toBeTruthy();
    expect(acquire.manifestUrl).toBe('http://127.0.0.1:9/m.mpd');
    // No explicit override: the host applies the dry-run default.
    expect(acquire.dryRun).toBeUndefined();
  });

  test('acquireWithWidepipe requires a manifest URL', async () => {
    const bg = loadBackground({ runtime: { connectNative: () => fakePort() } });
    const response = await new Promise((resolve) => {
      bg.handleMessage({ action: 'acquireWithWidepipe' }, {}, resolve);
    });
    expect(response.success).toBe(false);
    expect(response.error).toMatch(/manifestUrl/);
  });

  test('widepipeTargets answers the resolved target for a URL', async () => {
    const port = fakePort((message, deliver) => {
      deliver({ requestId: message.requestId, success: true, ...TARGETS });
    });
    const bg = loadBackground({ runtime: { connectNative: () => port } });
    const response = await new Promise((resolve) => {
      bg.handleMessage({ action: 'widepipeTargets', url: 'https://ops.example/m.mpd' }, {}, resolve);
    });
    expect(response.success).toBe(true);
    expect(response.target).toBe('Ops staging');
    expect(port.posted.some((m) => m.action === 'widepipe-targets')).toBe(true);
  });

  test('a panel progress listener receives the job events the worker forwards', async () => {
    const port = fakePort();
    const bg = loadBackground({ runtime: { connectNative: () => port } });
    const forwarded = [];
    bg.chrome.runtime.sendMessage = (message) => {
      forwarded.push(message);
      return Promise.resolve();
    };
    await bg.startWidepipeAcquire({ manifestUrl: 'http://127.0.0.1:9/m.mpd' });
    const jobId = port.posted.find((m) => m.action === 'widepipe-acquire').jobId;
    // The host answers through the port; handleNativeMessage routes by jobId.
    port.listeners[0]({ action: 'job', jobId, state: 'progress', line: 'kids-extracted:1' });
    expect(forwarded[0]).toMatchObject({
      action: 'widepipeProgress', jobId, state: 'progress', line: 'kids-extracted:1'
    });
  });
});
