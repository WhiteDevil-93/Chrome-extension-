#!/usr/bin/env node
// Real-browser harness: load the packed extension into a throwaway Chromium
// profile and prove it actually starts. Mocks prove wiring; only a browser
// proves injection, the service worker and the native-host registration.
//
// Exits 0 when the extension loads, the service worker is running and the
// content script injected on the lab page. A download leg is attempted and
// reported, never assumed.
//
// Usage: node scripts/package.mjs --allow-dirty --stage-only && node scripts/browser_harness.mjs [--keep]
// (the harness loads dist/pack, so the stage must be current)
// Needs the rt4 lab up (curl https://rt4.themyscira.app/health -> ok).

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
  // awaitPromise: page APIs return promises; without it the value serialises as {}.
  ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: `Promise.resolve(${expression})`, returnByValue: true, awaitPromise: true } }));
  const value = await new Promise((res) => {
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id === id) res(msg.result?.result?.value);
    });
  });
  ws.close();
  return value;
}

async function send(wsUrl, method, params = {}) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });
  ws.send(JSON.stringify({ id: 1, method, params }));
  await new Promise((res) => {
    ws.addEventListener('message', (event) => {
      if (JSON.parse(event.data).id === 1) res();
    });
  });
  ws.close();
}

const profile = mkdtempSync(path.join(tmpdir(), 'abl-browser-'));
// Chrome first: Edge also auto-launches at logon, so an Edge run is ambiguous.
const exe = (await import('node:fs')).existsSync(CHROME) ? CHROME : EDGE;

// Chrome derives the extension id from manifest.key; the path-derived id that
// the service worker target reports does not serve pages (measured).
const extensionId = () => {
  const manifest = JSON.parse(readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
  const digest = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex').slice(0, 32);
  return digest.replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
};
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

  // Registration is racy; poll, and match on the script only: the target can
  // report the path-derived id while pages serve the key-derived one.
  let worker = null;
  for (let i = 0; i < 20 && !worker; i += 1) {
    const targets = await cdp('/json/list');
    worker = targets.find((t) => t.type.includes('worker') && t.url.endsWith('/background.js'));
    if (!worker) await sleep(300);
  }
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

  // The popup surface. Opened through chrome.windows.create into the SAME window
  // as the lab tab: the popup resolves the active tab within currentWindow, so a
  // popup in its own window would see none. Control: rows must render first.
  let popup = null;
  await evaluate(worker.webSocketDebuggerUrl,
    `chrome.windows.create({ url: [${JSON.stringify(PAGE)}, ${JSON.stringify(`chrome-extension://${extensionId()}/popup.html`)}], type: 'popup', width: 460, height: 900 })`);
  for (let i = 0; i < 24 && !popup; i++) {
    await sleep(500);
    const targets = await cdp('/json/list');
    popup = targets.find((t) => t.type === 'page' && t.url.endsWith('popup.html'));
  }
  check('popup target opens', Boolean(popup), popup?.url ?? 'not found');

  if (popup) {
    await sleep(3000);
    const countRows = () => evaluate(popup.webSocketDebuggerUrl,
      `document.querySelectorAll('[data-action="download"], .detected-item, .media-item').length`);
    let rows = await countRows();
    if ((rows ?? 0) === 0 && tab) {
      // The popup resolves the active tab; make the lab strip active and reload
      // the popup, the way a user reopens it after switching back.
      await send(tab.webSocketDebuggerUrl, 'Page.bringToFront');
      await send(popup.webSocketDebuggerUrl, 'Page.reload');
      await sleep(2500);
      rows = await countRows();
    }
    const strip = await evaluate(popup.webSocketDebuggerUrl,
      `new Promise((r) => chrome.tabs.query({ currentWindow: true }, (tabs) => r(tabs.map((t) => (t.url || '').slice(0, 30)))))`);
    check('popup renders detected rows', (rows ?? 0) > 0, `rows=${rows} strip=${JSON.stringify(strip)}`);

    if ((rows ?? 0) > 0) {
      const before = await evaluate(popup.webSocketDebuggerUrl,
        `new Promise((r) => chrome.downloads.search({}, (d) => r(d.length)))`);
      await evaluate(popup.webSocketDebuggerUrl,
        `(() => { const b = document.querySelector('[data-action="download"], .detected-item, .media-item'); b.click(); return b.className; })()`);
      let after = before;
      for (let i = 0; i < 24 && after <= before; i++) {
        await sleep(500);
        after = await evaluate(popup.webSocketDebuggerUrl,
          `new Promise((r) => chrome.downloads.search({}, (d) => r(d.length)))`);
      }
      check('popup click produces a chrome.downloads entry', after > before, `before=${before} after=${after}`);
    }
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
