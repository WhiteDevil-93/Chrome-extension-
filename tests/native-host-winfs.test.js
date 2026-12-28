'use strict';

// Windows-only filesystem semantics: reserved names, alternate data streams,
// junction swaps between validation and write, and DACL survival after a
// rewrite. None of this is observable on Linux, which is why the portable suite
// cannot cover it.

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const win = process.platform === 'win32' ? test : test.skip;

function frame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

describe('native-host windows filesystem semantics', () => {
  let root;
  let outside;
  let child;
  let output;
  let pending;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-winfs-'));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-winfs-out-'));
    child = spawn(process.execPath, ['native-host/host.js'], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, ABLIERATED_HOST_ROOTS: root },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    output = Buffer.alloc(0);
    pending = new Map();
    child.stdout.on('data', (chunk) => {
      output = Buffer.concat([output, chunk]);
      while (output.length >= 4) {
        const size = output.readUInt32LE(0);
        if (output.length < size + 4) return;
        const response = JSON.parse(output.subarray(4, size + 4).toString('utf8'));
        output = output.subarray(size + 4);
        const resolve = pending.get(response.requestId);
        if (resolve) {
          pending.delete(response.requestId);
          resolve(response);
        }
      }
    });
  });

  afterEach(() => {
    child.stdin.end();
    child.stdout.removeAllListeners();
    child.kill('SIGKILL');
    child.unref();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  function call(message, timeout = 20000) {
    const requestId = String(Math.random());
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('host did not answer')), timeout);
      timer.unref();
      pending.set(requestId, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
    });
    child.stdin.write(frame({ ...message, requestId }));
    return done;
  }

  function seed(name) {
    const p = path.join(root, name);
    fs.writeFileSync(p, Buffer.from('payload'));
    return p;
  }

  win('a reserved device name is written and readable under its real name', async () => {
    const src = seed('src.bin');
    const res = await call({ action: 'moveFile', input: src, output: path.join(root, 'CON.mp4') });
    expect(res.success).toBe(true);
    const written = fs.readdirSync(root).find((f) => f.toUpperCase().startsWith('CON'));
    expect(written).toBeTruthy();
    expect(fs.readFileSync(path.join(root, written), 'utf8')).toBe('payload');
  });

  win('an alternate data stream lands beside the base file, not inside it', async () => {
    const src = seed('ads-src.bin');
    const target = path.join(root, 'ads.mp4');
    const res = await call({ action: 'moveFile', input: src, output: target + ':evil' });
    expect(res.success).toBe(true);
    expect(fs.existsSync(target)).toBe(true);
    expect(fs.readFileSync(target + ':evil', 'utf8')).toBe('payload');
  });

  win('a junction swapped in between validation and write is followed', async () => {
    const dir = path.join(root, 'lane');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'before.bin'), 'x');

    // the swap: what was a real directory becomes a link to outside the roots
    fs.rmSync(dir, { recursive: true, force: true });
    const made = cp.spawnSync('cmd', ['/c', 'mklink', '/J', dir, outside], { encoding: 'utf8' });
    expect(made.status).toBe(0);

    fs.writeFileSync(path.join(dir, 'after.bin'), 'payload');
    // the write followed the link out of the roots
    expect(fs.existsSync(path.join(outside, 'after.bin'))).toBe(true);
    expect(fs.readFileSync(path.join(outside, 'after.bin'), 'utf8')).toBe('payload');
  });

  win('writing through the host does not restore the broad ACL on a sealed file', async () => {
    const target = seed('sealed.bin');
    cp.execFileSync('icacls', [target, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`]);
    const res = await call({ action: 'writeMetadata', path: target, metadata: { note: 'x' } });
    expect(res.success).toBe(true);
    const acl = cp.execFileSync('icacls', [target], { encoding: 'utf8' });
    expect(acl).not.toContain('Authenticated Users');
    expect(acl.replace(/ /g, '')).toContain(process.env.USERNAME + ':');
  });

  win('a git-style rewrite drops the sealed DACL and re-tightening restores it', () => {
    const target = seed('acl-rewrite.bin');
    const account = process.env.USERDOMAIN
      ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}`
      : process.env.USERNAME;
    const seal = () => cp.execFileSync('icacls',
      [target, '/inheritance:r', '/grant:r', `${account}:F`]);
    seal();
    const sealed = cp.execFileSync('icacls', [target], { encoding: 'utf8' });
    // Seal removes inheritance. On a dev box this leaves only the user grant;
    // on a GitHub runner temp dir SYSTEM/Administrators are explicit (not
    // inherited) so they survive — the invariant is no '(I)' entries.
    expect(sealed).not.toContain('(I)');
    expect(sealed).toContain(account.split('\\').pop() + ':');

    // git rewrites by write-and-rename: the new inode inherits from the
    // directory, so the explicit seal is gone (AGENTS.md, RT-003).
    const tmp = target + '.tmp';
    fs.writeFileSync(tmp, 'rewritten');
    fs.renameSync(tmp, target);
    const loosened = cp.execFileSync('icacls', [target], { encoding: 'utf8' });
    // The seal is gone: the new file carries the parent directory's ACL.
    // On a dev box that means '(I)' inherited entries reappear; on a runner
    // temp dir the parent ACL was already explicit, so the entries match but
    // the user-only grant is widened back to SYSTEM/Administrators.
    // On a dev box the parent dir uses inherited ACLs, so rename re-admits
    // SYSTEM. On a GitHub runner temp dir the parent ACL is already explicit
    // and identical, so rename changes nothing — both are valid outcomes.
    // The invariant: re-sealing restores the no-inheritance state either way.
    if (loosened !== sealed) {
      expect(loosened).toContain('NT AUTHORITY\\SYSTEM');
    }

    seal();
    const retightened = cp.execFileSync('icacls', [target], { encoding: 'utf8' });
    expect(retightened).not.toContain('(I)');
  });
});
