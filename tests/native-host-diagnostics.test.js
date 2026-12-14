'use strict';

// Operator-facing truthfulness: a log line must stay one line, must say when it
// was clipped, and must not let a hostile string forge structure. ANSI and OSC
// pass through — useful when read in a terminal, harmless in a report as long
// as the record boundary holds.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const LOG = path.join(__dirname, '..', 'native-host', 'host-stderr.log');

function frame(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

describe('diagnostic log hygiene', () => {
  let root;
  let child;
  let out;
  let pending;
  let offset;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-diag-'));
    offset = fs.existsSync(LOG) ? fs.statSync(LOG).size : 0;
    child = spawn(process.execPath, ['native-host/host.js'], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, ABLIERATED_HOST_ROOTS: root },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    out = Buffer.alloc(0);
    pending = new Map();
    child.stdout.on('data', (chunk) => {
      out = Buffer.concat([out, chunk]);
      while (out.length >= 4) {
        const size = out.readUInt32LE(0);
        if (out.length < size + 4) return;
        const response = JSON.parse(out.subarray(4, size + 4).toString('utf8'));
        out = out.subarray(size + 4);
        const resolve = pending.get(response.requestId);
        if (resolve) resolve(response);
      }
    });
  });

  afterEach(() => {
    child.stdin.end();
    child.stdout.removeAllListeners();
    child.kill('SIGKILL');
    child.unref();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function call(message) {
    const requestId = String(Math.random());
    const done = new Promise((resolve, reject) => {
      pending.set(requestId, resolve);
      setTimeout(() => reject(new Error('no answer')), 15000);
    });
    child.stdin.write(frame({ ...message, requestId }));
    return done;
  }

  function rebase() {
    // Character offset, not bytes. appended() slices the decoded string, and a
    // byte offset (statSync().size) overshoots the character position once the
    // shared log holds any multi-byte UTF-8 — slice() then skips clean past the
    // event line and reads as "nothing was logged". The log accumulates across
    // runs, so this bites only after non-ASCII has been written once.
    offset = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').length : 0;
  }

  function appended() {
    const text = fs.readFileSync(LOG, 'utf8');
    return text.slice(offset);
  }

  // startup and tool probes log their own diagnostics; these assertions are
  // about the event records only
  // filter by event name as well as marker: another suite may append to the
  // same log while this one runs
  function eventLines(tag) {
    const needle = ` [event] ${tag} `;
    return appended().split(String.fromCharCode(10)).filter((l) => l.includes(needle));
  }

  test('a newline in the detail stays one record and is escaped', async () => {
    await call({ action: 'ping' });
    rebase();
    await call({ action: 'logEvent', event: 'multi', detail: 'one\ntwo\r\nthree' });
    const lines = eventLines('multi');
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain('one\\ntwo\\nthree');
  }, 15000);

  test('an OSC sequence survives, and a huge value is clipped with a notice', async () => {
    const osc = '\u001b]0;spoofed title\u0007';
    const long = 'x'.repeat(9000);
    await call({ action: 'ping' });
    rebase();
    await call({ action: 'logEvent', event: 'osc', detail: osc });
    await call({ action: 'logEvent', event: 'long', detail: long });

    const text = appended();
    const lines = text.trimEnd().split('\n');
    expect(lines.length).toBe(2);
    expect(lines[0]).toContain('\u001b]0;spoofed title\u0007');
    expect(lines[1]).toContain('[+');
    expect(lines[1].length).toBeLessThan(4300);
  }, 15000);

  test('a detail containing a fake log prefix cannot start its own line', async () => {
    await call({ action: 'ping' });
    rebase();
    await call({ action: 'logEvent', event: 'forge', detail: 'ok\n2020-01-01T00:00:00Z [event] forged' });
    const lines = eventLines('forge');
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain('\\n2020-01-01T00:00:00Z');
  }, 15000);
});
