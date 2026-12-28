#!/usr/bin/env node
// Corpus runner for the rt4 lab (RT-2026-014 lanes). Every lane starts with a
// positive control; a lane whose control fails is recorded INCONCLUSIVE and its
// cases are not counted. Each case writes one JSONL row with status, selected
// headers and byte count, so a "blocked" claim has a control and a quote beside
// it instead of a memory.
//
// Usage: node scripts/fuzz_lab.mjs [--base <url>] [--out <file>] [--only <lane>]
// Needs the lab up; credentials come from LAB_USER / LAB_PASS when the base is
// the gated host.

import fs from 'node:fs';
import https from 'node:https';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};

const BASE = new URL(arg('base', 'https://rt4.themyscira.app'));
const OUT = arg('out', `fuzz-${new Date().toISOString().slice(0, 10)}.jsonl`);
const ONLY = arg('only', null);
const USER = process.env.LAB_USER || '';
const PASS = process.env.LAB_PASS || '';
const AUTH = USER ? `Basic ${Buffer.from(`${USER}:${PASS}`).toString('base64')}` : null;

const rows = fs.createWriteStream(OUT, { flags: 'a' });
const record = (row) => rows.write(`${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`);

function request({ method = 'GET', path = '/', headers = {}, rawPath = null, body = null }) {
  return new Promise((resolve) => {
    const req = https.request({
      host: BASE.hostname,
      port: BASE.port || 443,
      servername: BASE.hostname,
      rejectUnauthorized: false,
      method,
      path: rawPath || path,
      headers: { ...headers, ...(AUTH ? { authorization: AUTH } : {}) },
      timeout: 15000
    }, (res) => {
      let bytes = 0;
      res.on('data', (chunk) => { bytes += chunk.length; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (error) => resolve({ status: 0, error: error.code || error.message, headers: {}, bytes: 0 }));
    if (body) req.write(body);
    req.end();
  });
}

const KEEP = ['content-type', 'location', 'content-length', 'set-cookie', 'allow', 'server', 'via', 'x-content-type-options'];
const interesting = (headers) => Object.fromEntries(Object.entries(headers)
  .filter(([key]) => KEEP.includes(key))
  .map(([key, value]) => [key, Array.isArray(value) ? value.join(' | ') : String(value).slice(0, 120)]));

async function lane(name, control, cases) {
  if (ONLY && ONLY !== name) return;
  let ctl;
  try {
    ctl = await control();
  } catch (error) {
    ctl = { status: 0, error: error.code || error.message, headers: {}, bytes: 0 };
  }
  const ok = ctl.status === 200;
  record({ lane: name, case: 'CONTROL', status: ctl.status, headers: interesting(ctl.headers), bytes: ctl.bytes, error: ctl.error, verdict: ok ? 'PASS' : 'FAIL' });
  console.log(`lane ${name}: control ${ctl.status} ${ok ? 'PASS' : 'FAIL'}`);
  if (!ok) {
    record({ lane: name, case: '(lane)', verdict: 'INCONCLUSIVE', reason: `control status ${ctl.status}` });
    process.exitCode = 1;
    return;
  }
  for (const [label, spec] of cases) {
    let res;
    try {
      res = await spec();
    } catch (error) {
      // A malformed case is evidence, not a reason to lose the rest of the lane.
      res = { status: 0, error: error.code || error.message, headers: {}, bytes: 0 };
    }
    // 2xx-3xx reached the app; 401/403 is the gate answering, also reached.
    const verdict = res.status === 0 ? 'TRANSPORT'
      : (res.status >= 500 ? '5XX' : (res.status === 404 ? 'NOT-FOUND' : 'REACHED'));
    record({ lane: name, case: label, status: res.status, headers: interesting(res.headers), bytes: res.bytes, error: res.error, verdict });
    console.log(`  ${label}: ${res.status} ${verdict}`);
  }
}

const P = BASE.pathname === '/' ? '/page' : BASE.pathname;

await lane('path', () => request({ path: P }), [
  ['dotdot-win', () => request({ path: `${P}/..%5C..%5CWindows%5Cwin.ini` })],
  ['dotdot-unix', () => request({ path: `${P}/../../../etc/passwd` })],
  ['sep-mixed', () => request({ path: `${P}/..%5C../..%5CWindows%5Cwin.ini` })],
  ['double-slash', () => request({ path: `//${BASE.hostname}${P}` })],
  ['trailing-dot', () => request({ path: `${P}.` })],
  ['space', () => request({ path: `${P} /x` })],
  ['pct-space', () => request({ path: `${P}%20/x` })],
  ['semicolon', () => request({ path: `${P};x=1` })],
  ['null-suffix', () => request({ path: `${P}%00.mp4` })],
  ['encoded-slash', () => request({ path: `${P}%2f..%2fhealth` })],
  ['backslash', () => request({ path: `${P}\\x` })],
  ['tilde', () => request({ path: `${P}/~x` })],
  ['long-300', () => request({ path: `${P}/${'a'.repeat(300)}` })],
  ['dot-segment', () => request({ path: `${P}/./${'./'.repeat(20)}` })]
]);

await lane('headers', () => request({ path: P }), [
  ['crlf-value', () => request({ path: P, headers: { 'x-probe': 'a\r\nb' } })],
  ['long-value', () => request({ path: P, headers: { 'x-probe': 'v'.repeat(8000) } })],
  ['dup-header', () => request({ path: P, headers: { 'x-probe': ['one', 'two'] } })],
  ['host-dup', () => request({ path: P, headers: { host: ['a.test', BASE.hostname] } })],
  ['cookie-semicolon', () => request({ path: P, headers: { cookie: 'a=1; b=2; c=3' } })],
  ['cookie-quote', () => request({ path: P, headers: { cookie: 'a="b;c"' } })],
  ['header-like-flag', () => request({ path: P, headers: { 'x-flag': '--exec=x' } })],
  ['accept-weird', () => request({ path: P, headers: { accept: '*/*;q=0.1, text/html;q=0' } })],
  ['te-chunked', () => request({ path: P, headers: { 'transfer-encoding': 'chunked' } })]
]);

await lane('scheme', () => request({ path: P }), [
  ['absolute-form', () => request({ rawPath: `${BASE.origin}${P}` })],
  ['absolute-file', () => request({ rawPath: 'file:///C:/Windows/win.ini' })],
  ['uppercase-scheme', () => request({ rawPath: `HTTPS://${BASE.hostname}${P}` })],
  ['userinfo', () => request({ rawPath: `https://u:p@${BASE.hostname}${P}` })],
  ['with-fragment', () => request({ rawPath: `${P}#frag` })],
  ['query-ticket', () => request({ rawPath: `${P}?token=abc` })]
]);

await lane('framing', () => request({ path: P }), [
  ['post-empty', () => request({ method: 'POST', path: '/pair', headers: { 'content-type': 'application/json', 'content-length': 0 } })],
  ['short-length', () => request({ method: 'POST', path: '/pair', headers: { 'content-type': 'application/json', 'content-length': 2 }, body: '{}' })],
  ['dup-content-length', () => request({ method: 'POST', path: '/pair', headers: { 'content-type': 'application/json', 'content-length': [2, 2] }, body: '{}' })],
  ['json-array', () => request({ method: 'POST', path: '/pair', headers: { 'content-type': 'application/json' }, body: '[]' })],
  ['json-scalar', () => request({ method: 'POST', path: '/pair', headers: { 'content-type': 'application/json' }, body: '5' })],
  ['json-dupkeys', () => request({ method: 'POST', path: '/pair', headers: { 'content-type': 'application/json' }, body: '{"a":1,"a":2}' })],
  ['no-content-type', () => request({ method: 'POST', path: '/pair', body: '{}' })]
]);

rows.end();
console.log(`rows: ${OUT}`);
