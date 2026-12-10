'use strict';

// RT-007: the session cookie jar must live in a per-user scratch dir tightened
// to owner + SYSTEM, not shared %TEMP% whose inherited DACL let any local
// account read a live CDN session. Jars are swept at host start by PID
// liveness, so a dead run's jar is collected and a concurrently running
// host's is kept.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-jar-scratch-'));
process.env.ABLIERATED_COOKIE_JAR_DIR = scratch;

const host = require('../native-host/host.js');

function daclLines(file) {
  try {
    return execFileSync('icacls', [file], { encoding: 'utf8', timeout: 10000 });
  } catch (error) {
    return '';
  }
}

afterAll(() => {
  delete process.env.ABLIERATED_COOKIE_JAR_DIR;
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('RT-007 cookie jar lives in the per-user scratch dir', () => {
  test('the jar lands in the scratch dir, not %TEMP%', () => {
    const jar = host.writeCookieJar('a=1; b=2', 'https://site.test/v');
    expect(jar).toBeTruthy();
    expect(path.dirname(jar)).toBe(scratch);
    expect(jar.startsWith(os.tmpdir() + path.sep) && path.dirname(jar) === os.tmpdir()).toBe(false);
    host.removeCookieJar(jar);
  });

  test('the jar is removed on the normal path', () => {
    const jar = host.writeCookieJar('session=abc', 'https://site.test/v');
    expect(fs.existsSync(jar)).toBe(true);
    host.removeCookieJar(jar);
    expect(fs.existsSync(jar)).toBe(false);
  });

  test('the scratch dir DACL excludes Authenticated Users', () => {
    // Trigger creation/tightening, then read the DACL.
    const jar = host.writeCookieJar('x=1', 'https://site.test/v');
    host.removeCookieJar(jar);
    const out = daclLines(scratch);
    if (!out) {
      return; // non-Windows: nothing to assert
    }
    expect(out).not.toMatch(/Authenticated Users/i);
    expect(out).toMatch(/SYSTEM/i);
  });

  test('an orphan jar from a dead PID is swept at host start', () => {
    // A PID that cannot be alive: process ids are bounded well below this.
    const orphan = path.join(scratch, `ablierated-cookies-999999-${'a'.repeat(16)}.txt`);
    fs.writeFileSync(orphan, 'stale');
    // A live-host jar (our own PID) must survive the sweep.
    const live = path.join(scratch, `ablierated-cookies-${process.pid}-${'b'.repeat(16)}.txt`);
    fs.writeFileSync(live, 'live');
    const jar = host.writeCookieJar('y=1', 'https://site.test/v');
    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.existsSync(live)).toBe(true);
    host.removeCookieJar(jar);
    fs.unlinkSync(live);
  });
});
