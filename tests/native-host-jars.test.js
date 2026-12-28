// RT-007: the session jar lives in the profile, not %TEMP%, and is swept by pid.
//
// The jar is the one artifact that holds a live session in clear, so it must be
// readable by the operator and nothing else, and it must not accumulate. Names
// carry the owning pid, so a sweep spares a concurrently running host (a second
// browser profile) instead of deleting its jar mid-download.
'use strict';

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-jars-'));
process.env.LOCALAPPDATA = tmp;
const host = require('../native-host/host.js');

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const dacl = (p) => cp.execFileSync('icacls', [p], { encoding: 'utf8' });
const win = process.platform === 'win32' ? test : test.skip;

win('the jar lands in the profile dir, not %TEMP%', () => {
  const jar = host.writeCookieJar('a=1; b=2', 'https://cdn.example.com/v/x.mp4');
  try {
    expect(jar).toBeTruthy();
    expect(jar.startsWith(tmp)).toBe(true);
    expect(jar).toContain(path.join('Ablierated', 'jars'));
    expect(fs.existsSync(jar)).toBe(true);
    expect(host.jarDir()).toBe(path.dirname(jar));
  } finally {
    host.removeCookieJar(jar);
  }
});

win('the jar directory carries no broad grant', () => {
  host.writeCookieJar('a=1', 'https://x.test/v.mp4');
  const out = dacl(host.jarDir());
  expect(out).not.toContain('Authenticated Users');
  expect(out.replace(/ /g, '')).toContain(process.env.USERNAME + ':');
});

win('the finally removal deletes the jar', () => {
  const jar = host.writeCookieJar('a=1', 'https://x.test/v.mp4');
  expect(fs.existsSync(jar)).toBe(true);
  host.removeCookieJar(jar);
  expect(fs.existsSync(jar)).toBe(false);
});

// Two jobs run concurrently: each owns its jar, so one job's teardown must not
// take the other's session with it, and the names must not collide.
win('concurrent jars are distinct and one removal spares the other', () => {
  const first = host.writeCookieJar('a=1', 'https://x.test/v.mp4');
  const second = host.writeCookieJar('b=2', 'https://x.test/v.mp4');
  try {
    expect(first).not.toBe(second);
    expect(fs.existsSync(first)).toBe(true);
    expect(fs.existsSync(second)).toBe(true);
    expect(path.basename(first)).toContain(`-${process.pid}-`);
    expect(path.basename(first).split('-').pop()).toHaveLength(20); // 16 hex chars + ".txt"

    host.removeCookieJar(first);

    expect(fs.existsSync(first)).toBe(false);
    expect(fs.existsSync(second)).toBe(true);
    expect(fs.readFileSync(second, 'utf8')).toContain('b\t2');
  } finally {
    host.removeCookieJar(first);
    host.removeCookieJar(second);
  }
});

win('the startup sweep drops dead pids and spares a live one', () => {
  const dir = host.ensureJarDir();
  const dead = path.join(dir, 'ablierated-cookies-999999-dead.txt');
  const mine = path.join(dir, `ablierated-cookies-${process.pid}-mine.txt`);
  fs.writeFileSync(dead, 'x');
  fs.writeFileSync(mine, 'x');

  host.sweepStaleCookieJars();

  expect(fs.existsSync(dead)).toBe(false);
  expect(fs.existsSync(mine)).toBe(true);
});

// Portable half: the POSIX side can observe the mode, Windows cannot (chmod is
// a no-op there), so Windows asserts the source keeps asking for 0o600. The
// plant widens that literal, and either branch must notice.
test('the jar is written owner-only', () => {
  const jar = host.writeCookieJar('a=1', 'https://cdn.example.com/v.mp4');
  try {
    if (process.platform === 'win32') {
      const src = fs.readFileSync(path.join(__dirname, '..', 'native-host', 'host.js'), 'utf8');
      expect(src).toContain('mode: 0o600');
    } else {
      const mode = fs.statSync(jar).mode & 0o777;
      expect(mode & 0o077).toBe(0);
      expect(mode & 0o400).toBe(0o400);
    }
  } finally {
    host.removeCookieJar(jar);
  }
});


test('scoped cookie records preserve their Netscape origin and path', () => {
  const expiry = Math.floor(Date.now() / 1000) + 3600;
  const jar = host.writeCookieJar('sid=legacy', 'https://media.test/video/movie.mp4', [
    { name: 'sid', value: 'scoped', domain: 'media.test', path: '/video', hostOnly: true, secure: true, expirationDate: expiry },
    { name: 'sid', value: 'other', domain: 'other.test', path: '/', hostOnly: true },
    { name: 'domain', value: 'wide', domain: '.test', path: '/', hostOnly: false }
  ]);
  try {
    expect(jar).toBeTruthy();
    const text = fs.readFileSync(jar, 'utf8');
    expect(text).toContain(`media.test\tFALSE\t/video\tTRUE\t${expiry}\tsid\tscoped`);
    expect(text).toContain(`.test\tTRUE\t/\tFALSE\t`);
    expect(text).toContain('domain\twide');
    expect(text).not.toContain('other');
    expect(text).not.toContain('legacy');
    expect(host.writeCookieJar('sid=legacy', 'https://media.test/', [
      { name: 'sid', value: 'scoped', domain: 'media.test', path: '/other', hostOnly: true }
    ])).toBeNull();
  } finally {
    host.removeCookieJar(jar);
  }
});
