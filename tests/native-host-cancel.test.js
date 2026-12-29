'use strict';

// Cancel used to kill the wrapper only. yt-dlp starts ffmpeg for every merge, so
// the encode kept writing the file the user had just cancelled. The mechanism is
// pinned against a mocked execFile (deterministic), the outcome against real
// processes, and the routing covers a helper child that has no job id.

const { EventEmitter } = require('events');

jest.mock('child_process', () => {
  const actual = jest.requireActual('child_process');
  return { ...actual, execFile: jest.fn() };
});

const cp = require('child_process');
const host = require('../native-host/host.js');

const win = process.platform === 'win32' ? test : test.skip;

const realExecFile = (file, args, opts, callback) =>
  jest.requireActual('child_process').execFile(file, args, opts, callback);

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return false;
  }
};

async function waitFor(predicate, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return predicate();
}

const fakeChild = () => {
  const child = new EventEmitter();
  child.pid = 4242;
  child.killed = 0;
  child.kill = () => { child.killed += 1; };
  return child;
};

afterEach(() => {
  cp.execFile.mockReset();
});

describe('killTree mechanism', () => {
  test('control: the tree is requested from taskkill (win) or process-group kill (posix)', () => {
    cp.execFile.mockImplementation((file, args, opts, callback) => callback && callback(null, '', ''));
    const child = fakeChild();

    if (process.platform === 'win32') {
      host.killTree(child);
      expect(cp.execFile).toHaveBeenCalledTimes(1);
      const [file, args] = cp.execFile.mock.calls[0];
      expect(file).toBe('taskkill');
      expect(args).toEqual(['/PID', String(child.pid), '/T', '/F']);
      expect(child.killed).toBe(1);
    } else {
      // POSIX: killTree kills the process group (-pid), not just the wrapper.
      const origKill = process.kill;
      const kills = [];
      process.kill = (pid, sig) => { kills.push([pid, sig]); return true; };
      try {
        host.killTree(child);
      } finally {
        process.kill = origKill;
      }
      expect(kills).toContainEqual([-child.pid, 'SIGKILL']);
    }
  });

  win('the grandchild of a real process dies with it', async () => {
    cp.execFile.mockImplementation(realExecFile);
    const parent = require('child_process').spawn(process.execPath, ['-e', `
      const { spawn } = require('child_process');
      const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
      console.log(child.pid);
      setInterval(()=>{},1000);
    `], { stdio: ['ignore', 'pipe', 'ignore'] });

    const grandchild = await new Promise((resolve) => {
      parent.stdout.once('data', (chunk) => resolve(Number(chunk.toString().trim())));
    });

    try {
      expect(alive(parent.pid)).toBe(true);
      expect(alive(grandchild)).toBe(true);

      host.killTree(parent);

      expect(await waitFor(() => !alive(parent.pid))).toBe(true);
      expect(await waitFor(() => !alive(grandchild))).toBe(true);
    } finally {
      if (alive(parent.pid)) parent.kill();
    }
  });
});

describe('cancel routing', () => {
  let frames;
  let restore;

  beforeEach(() => {
    cp.execFile.mockImplementation((file, args, opts, callback) => callback && callback(null, '', ''));
    frames = [];
    const original = process.stdout.write;
    process.stdout.write = (chunk, callback) => {
      frames.push(JSON.parse(Buffer.from(chunk).subarray(4).toString('utf8')));
      if (typeof callback === 'function') callback();
      return true;
    };
    restore = () => { process.stdout.write = original; };
  });

  afterEach(() => {
    restore();
    host.liveChildren.clear();
  });

  test('a helper child is reached by the request that started it', async () => {
    const child = fakeChild();
    child.pid = 999999;
    host.liveChildren.set('req-9', child);

    await host.handleCancel({ requestId: 'req-9' });

    expect(frames[0].success).toBe(true);
    expect(frames[0].cancelled).toBe(true);
    expect(child.killed).toBe(1);
  });

  test('control: a cancel with nothing behind it still says so', async () => {
    await host.handleCancel({ requestId: 'req-none' });
    expect(frames[0].success).toBe(false);
    expect(frames[0].error).toBe('no such job');
  });
});
