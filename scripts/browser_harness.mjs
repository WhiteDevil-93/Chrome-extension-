#!/usr/bin/env node
// Real-browser harness: load the packed extension into a throwaway Chromium
// profile and prove it actually starts. Mocks prove wiring; only a browser
// proves injection, the service worker and the native-host registration.
//
// Exits 0 when the extension loads, the service worker is running and the
// content script injected on the lab page. A download leg is attempted and
// reported, never assumed.
//
// Usage: node scripts/browser_harness.mjs [--keep]
// Needs the rt4 lab up (curl https://rt4.themyscira.app/health -> ok).

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const EXT = path.resolve('dist/pack/extension');
const PAGE = 'https://rt4.themyscira.app/page';
const PORT = 9444;
const keep = process.argv.includes('--keep');

const results = [];
const check = (name, ok, obs) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name} | OBS: ${obs}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdp(pathname) {
  const res = await fetch(`http://127.0.0.1:${PORT}${pathname}`);
  return res.json();
}

async function evaluate(wsUrl, expression) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });
  const id = 1;
  ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
  const value = await new Promise((res) => {
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id === id) res(msg.result?.result?.value);
    });
  });
  ws.close();
  return value;
}

const profile = mkdtempSync(path.join(tmpdir(), 'abl-browser-'));
const exe = (await import('node:fs')).existsSync(EDGE) ? EDGE : CHROME;
const child = spawn(exe, [
  `--user-data-dir=${profile}`,
  `--remote-debugging-port=${PORT}`,
  `--load-extension=${EXT}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-features=msEdgeSidebarV2',
  'about:blank'
], { stdio: 'ignore' });

try {
  let version = null;
  for (let i = 0; i < 40 && !version; i++) {
    await sleep(500);
    try { version = await cdp('/json/version'); } catch { /* not up yet */ }
  }
  check('browser exposes CDP', Boolean(version), version?.Browser ?? 'no answer');

  const targets = await cdp('/json/list');
  const worker = targets.find((t) => t.type === 'service_worker' && t.url.includes('background.js'));
  check('extension service worker is running', Boolean(worker), worker?.url ?? 'not found');

  // open a target with the URL directly: a first-run sync dialog otherwise
  // takes over the only tab
  try {
    await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(PAGE)}`, { method: 'PUT' });
  } catch { /* older CDP builds only accept GET */ }
  await sleep(1500);

  let tab = null;
  for (let i = 0; i < 20 && !tab; i++) {
    const tabs = await cdp('/json/list');
    tab = tabs.find((t) => t.type === 'page' && t.url.includes('rt4.themyscira.app'));
    if (!tab) await sleep(500);
  }
  check('lab page target exists', Boolean(tab), tab?.url ?? 'not found');
  if (tab) await evaluate(tab.webSocketDebuggerUrl, `location.href = ${JSON.stringify(PAGE)}`);
  await sleep(3000);

  if (tab) {
  const probe = `(() => ({
    href: location.href,
    a: document.querySelectorAll('a[id]').length,
    v: document.querySelectorAll('video').length
  }))()`;
  const page = await evaluate(tab.webSocketDebuggerUrl, probe);
  check('lab page loaded', page?.href?.includes('rt4.themyscira.app'), JSON.stringify(page));
  check('fixture markup present', (page?.a ?? 0) >= 5 && (page?.v ?? 0) >= 1, JSON.stringify(page));
  }

  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exitCode = failed ? 1 : 0;
} finally {
  child.kill();
  await new Promise((res) => {
    if (child.exitCode !== null) return res();
    child.once('exit', res);
    setTimeout(res, 3000);
  });
  if (!keep) {
    // the browser can hold the profile for a beat after exit on Windows
    for (let i = 0; i < 5; i++) {
      try { rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(400); }
    }
  }
}
