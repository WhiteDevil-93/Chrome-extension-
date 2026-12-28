'use strict';

// The direct fallback is a judgement made on text the remote site wrote. Two
// things must hold: the decision is reversible evidence (which line matched), and
// a job that already had to go direct stays direct instead of re-deciding.
//
// Control first: a clean run must show no fallback at all.

// The 403 fixtures below trip host.js's hard-failure branch, which hands the
// target to the Defence Transition Engine. The engine lives outside this repo
// and its dynamic import has no callback in jest's VM, so the bridge is mocked
// to a BLOCKED verdict: the hard branch falls through to the ordinary failure
// record, exactly the behaviour these tests pinned before the branch existed.
jest.mock('../lib/defence.js', () => ({
  verified: async () => ({ status: 'BLOCKED', decisive: false, blocked: 'test-mock' }),
  identityPort: () => null
}));

const { EventEmitter } = require('events');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

function fakeChild(plan) {
  const child = new EventEmitter();
  child.pid = 4000 + plan.length;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = 0;
  child.kill = () => { child.killed += 1; };
  return child;
}

describe('proxy-blocked fallback', () => {
  let root;
  let host;
  let output;
  let frames;
  let spawns;
  let queue;
  let socks;
  let socksUrl;

  // Host reads roots once at load, so each case gets a fresh module.
  function load() {
    jest.resetModules();
    process.env.ABLIERATED_HOST_ROOTS = root;
    return require('../native-host/host.js');
  }

  function capture() {
    frames = [];
    const original = process.stdout.write;
    process.stdout.write = (chunk, callback) => {
      frames.push(JSON.parse(Buffer.from(chunk).subarray(4).toString('utf8')));
      if (typeof callback === 'function') callback();
      return true;
    };
    return () => { process.stdout.write = original; };
  }

  // Every spawn takes the next scripted outcome and drives it to completion.
  function installSpawn() {
    spawns = [];
    host.setSpawnImpl((tool, args) => {
      const script = queue.shift();
      expect(script).toBeDefined();
      spawns.push(args.slice());
      const child = fakeChild(spawns);
      setImmediate(() => {
        if (script.destination) {
          fs.writeFileSync(script.destination, script.bytes || 'video-bytes');
          child.stdout.emit('data', `[download] Destination: ${script.destination}\n`);
        }
        if (script.stderr) {
          child.stderr.emit('data', script.stderr);
        }
        child.emit('exit', script.code);
        child.emit('close', script.code);
      });
      return child;
    });
  }

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-fb-'));
    host = load();
    output = path.join(root, 'out');
    fs.mkdirSync(output, { recursive: true });
    queue = [];
    installSpawn();
    // The default Tor fallback points at a real daemon on dev boxes (9150), so
    // "without a proxy" only means without one when the fallback is dead. Pin
    // it to a refused endpoint; jobs that pass torSocks win over this env.
    process.env.ABLIERATED_TOR_SOCKS = 'socks5h://127.0.0.1:1';
    // resolveProxy proves the endpoint with a SOCKS5 greeting and CONNECT.
    // Answer both stages so the control is a real proxy, not a bare listener.
    socks = net.createServer((socket) => {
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
    await new Promise((resolve) => socks.listen(0, '127.0.0.1', resolve));
    socksUrl = `socks5://127.0.0.1:${socks.address().port}`;
  });

  afterEach(async () => {
    host.setSpawnImpl(null);
    await new Promise((resolve) => socks.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
    delete process.env.ABLIERATED_HOST_ROOTS;
    delete process.env.ABLIERATED_TOR_SOCKS;
  });

  function job() {
    return {
      url: 'https://site.test/v/1',
      outputDir: output,
      jobId: 'j-fb',
      torSocks: socksUrl
    };
  }

  const hasProxy = (argv) => argv.includes('--proxy');
  const states = () => frames.map((frame) => frame.state);

  test('control: a clean run spawns once, with the proxy, and reports direct:false', async () => {
    const restore = capture();
    queue = [{ code: 0, destination: path.join(output, 'a.mp4') }];
    try {
      await host.handleDownload(job());
    } finally {
      restore();
    }

    expect(spawns).toHaveLength(1);
    expect(hasProxy(spawns[0])).toBe(true);
    expect(states()).toContain('done');
    expect(states()).not.toContain('retry');
    const done = frames.find((frame) => frame.state === 'done');
    expect(done.direct).toBe(false);
    expect(done.directReason).toBeNull();
  });

  test('a blocked exit falls back exactly once, names the line, and drops --proxy', async () => {
    const restore = capture();
    queue = [
      { code: 1, stderr: 'ERROR: HTTP Error 403: Forbidden\n' },
      { code: 0, destination: path.join(output, 'a.mp4') }
    ];
    try {
      await host.handleDownload(job());
    } finally {
      restore();
    }

    expect(spawns).toHaveLength(2);
    expect(hasProxy(spawns[1])).toBe(false);
    const retry = frames.find((frame) => frame.state === 'retry');
    expect(retry).toBeDefined();
    expect(retry.direct).toBe(true);
    expect(retry.matched).toContain('403');
    const done = frames.find((frame) => frame.state === 'done');
    expect(done.direct).toBe(true);
    expect(done.directReason).toBe('proxy-blocked');
    expect(done.directMatched).toContain('403');
  });

  test('a failure with no matching line keeps the proxy and reports no fallback', async () => {
    const restore = capture();
    queue = [{ code: 1, stderr: 'ERROR: Video unavailable\n' }];
    try {
      await host.handleDownload(job());
    } finally {
      restore();
    }

    expect(spawns).toHaveLength(1);
    expect(states()).not.toContain('retry');
    const failed = frames.find((frame) => frame.state === 'failed');
    expect(failed.direct).toBe(false);
    expect(failed.directReason).toBeNull();
  });

  test('when the direct retry also fails, there is no second retry and the record still says direct', async () => {
    const restore = capture();
    queue = [
      { code: 1, stderr: 'ERROR: HTTP Error 403: Forbidden\n' },
      { code: 1, stderr: 'ERROR: HTTP Error 403: Forbidden\n' }
    ];
    try {
      await host.handleDownload(job());
    } finally {
      restore();
    }

    expect(spawns).toHaveLength(2);
    expect(states().filter((state) => state === 'retry')).toHaveLength(1);
    const failed = frames.find((frame) => frame.state === 'failed');
    expect(failed.direct).toBe(true);
    expect(failed.directMatched).toContain('403');
  });

  test('the job promise waits for asynchronous verification', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    // load() resets modules in beforeEach; spy on the instance the host just loaded.
    const defence = require('../lib/defence.js');
    const spy = jest.spyOn(defence, 'verified').mockImplementation(() => gate);
    const restore = capture();
    queue = [
      { code: 1, stderr: 'ERROR: HTTP Error 403: Forbidden\n' },
      { code: 1, stderr: 'ERROR: HTTP Error 403: Forbidden\n' }
    ];
    let settled = false;
    const pending = host.handleDownload({
      url: 'https://site.test/v/1', outputDir: output, jobId: 'j-verify'
    }).then(() => { settled = true; });
    try {
      for (let i = 0; i < 20 && spy.mock.calls.length === 0; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(spy).toHaveBeenCalled();
      expect(settled).toBe(false);
    } finally {
      release({ status: 'BLOCKED', decisive: false });
      await pending;
      spy.mockRestore();
      restore();
    }
    expect(settled).toBe(true);
  });

  test('a retry is not attempted at all without a proxy', async () => {
    const restore = capture();
    queue = [{ code: 1, stderr: 'ERROR: HTTP Error 403: Forbidden\n' }];
    try {
      await host.handleDownload({ url: 'https://site.test/v/1', outputDir: output, jobId: 'j-np' });
    } finally {
      restore();
    }

    expect(spawns).toHaveLength(1);
    expect(hasProxy(spawns[0])).toBe(false);
    expect(states()).not.toContain('retry');
  });
});
