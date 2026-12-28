#!/usr/bin/env node
// tor-browse.mjs — drive a headless Edge over CDP through the repo's Tor
// SOCKS5 daemon (127.0.0.1:9055) and dump rendered pages.
//
// Usage:
//   node scripts/tor-browse.mjs <url> [outfile] [--wait ms] [--eval js]
//
// The queue/challenge pages on onion services (e.g. Dread's access queue)
// need a real browser; curl/requests get dropped. This is the escape hatch.
// Exits 0 on success, prints the saved path.

import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PORT = 9333;
const SOCKS = `socks5://127.0.0.1:${process.env.TOR_SOCKS_PORT || '9055'}`;

const args = process.argv.slice(2);
const url = args[0];
if (!url) { console.error('usage: tor-browse.mjs <url> [outfile] [--wait ms] [--eval js]'); process.exit(2); }
const outfile = args[1] && !args[1].startsWith('--') ? args[1] : null;
const waitMs = (() => { const i = args.indexOf('--wait'); return i >= 0 ? Number(args[i + 1]) : 12000; })();
const evalJs = (() => { const i = args.indexOf('--eval'); return i >= 0 ? args[i + 1] : null; })();

const profile = mkdtempSync(path.join(tmpdir(), 'torbrowse-'));
const edge = spawn(EDGE, [
  '--headless=new',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${profile}`,
  `--proxy-server=${SOCKS}`,
  '--proxy-bypass-list=<-loopback>',
  '--no-first-run', '--no-default-browser-check',
  '--disable-gpu', '--disable-extensions',
  '--ignore-certificate-errors',
  'about:blank',
], { stdio: 'ignore', detached: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdp(pathname) {
  const res = await fetch(`http://127.0.0.1:${PORT}${pathname}`);
  return res.json();
}

async function main() {
  let ws = null;
  for (let i = 0; i < 30; i++) {
    try { await cdp('/json/version'); break; } catch { await sleep(500); }
  }
  let target = (await cdp('/json/list')).find((t) => t.type === 'page');
  if (!target) {
    const res = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' });
    target = await res.json();
  }
  ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  const send = (method, params = {}) => new Promise((resolve) => {
    const mid = ++id;
    pending.set(mid, resolve);
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  await new Promise((r) => { ws.onopen = r; });
  await send('Page.enable');
  await send('Page.navigate', { url });
  await sleep(waitMs);
  if (evalJs) {
    const r = await send('Runtime.evaluate', { expression: evalJs, returnByValue: true });
    console.log('EVAL:', JSON.stringify(r.result?.result?.value ?? r.result, null, 2).slice(0, 4000));
  }
  const snap = await send('Runtime.evaluate', {
    expression: 'document.documentElement.outerHTML', returnByValue: true,
  });
  const html = snap.result?.result?.value ?? '';
  const title = await send('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
  console.log('TITLE:', title.result?.result?.value);
  console.log('BYTES:', html.length);
  if (outfile) { writeFileSync(outfile, html); console.log('SAVED:', outfile); }
  else console.log(html.slice(0, 3000));
  ws.close();
  edge.kill('SIGKILL');
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* Best-effort cleanup; the probe is already exiting. */ }
  process.exit(0);
}

main().catch((e) => { console.error('FAIL:', e); edge.kill('SIGKILL'); process.exit(1); });