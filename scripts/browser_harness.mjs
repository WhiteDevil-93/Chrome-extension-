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
// Needs the rt4 lab up (curl https://rt4.themyscira.app/health -> ok), or set
// ABLIERATED_BROWSER_PAGE to a controlled page with five id-bearing links and a video.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const EXT = path.resolve('dist/pack/extension');
const PAGE = process.env.ABLIERATED_BROWSER_PAGE || 'https://rt4.themyscira.app/page';
const PAGE_HOST = new URL(PAGE).hostname;
const PORT = 9444;
const keep = process.argv.includes('--keep');
const headless = process.argv.includes('--headless');
const scope = process.env.ABLIERATED_BROWSER_SCOPE || '';

const results = [];
const check = (name, ok, obs) => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name} | OBS: ${obs}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdp(pathname) {
  let lastError;
  for (let i = 0; i < 20; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}${pathname}`);
      return await res.json();
    } catch (error) {
      lastError = error;
      await sleep(250);
    }
  }
  throw lastError;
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

async function call(wsUrl, method, params = {}) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
  });
  ws.send(JSON.stringify({ id: 1, method, params }));
  const message = await new Promise((resolve) => {
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id === 1) resolve(msg);
    });
  });
  ws.close();
  if (message.error) throw new Error(`${method}: ${message.error.message}`);
  return message.result;
}

// Off-store unpacked extensions stay disabled while Chrome's Developer mode
// is off. The toggle is disabled by the extensions WebUI until that mode is
// on, so loadUnpacked alone is not a positive control for popup pages.
async function enableDeveloperMode(id) {
  try {
    await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent('chrome://extensions')}`, { method: 'PUT' });
  } catch { /* older CDP builds only accept GET */ }
  let page = null;
  for (let i = 0; i < 20 && !page; i += 1) {
    const targets = await cdp('/json/list');
    page = targets.find((t) => t.type === 'page' && t.url.startsWith('chrome://extensions'));
    if (!page) await sleep(250);
  }
  if (!page) return { ok: false, obs: 'chrome://extensions target not found' };
  let state = null;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    state = await evaluate(page.webSocketDebuggerUrl, `(() => {
      const find = (root, wanted) => {
        if (!root) return null;
        for (const el of root.querySelectorAll('*')) {
          if (el.id === wanted) return el;
          if (el.shadowRoot) {
            const found = find(el.shadowRoot, wanted);
            if (found) return found;
          }
        }
        return null;
      };
      const dev = find(document.documentElement, 'devMode');
      if (!dev) return { ready: false };
      if (!dev.checked) dev.click();
      const item = find(document.documentElement, ${JSON.stringify(id)});
      const toggle = item?.shadowRoot?.querySelector('#enableToggle');
      if (toggle && !toggle.checked && !toggle.disabled) toggle.click();
      return {
        ready: true,
        dev: dev.checked,
        item: item?.shadowRoot?.querySelector('#card')?.className ?? '',
        checked: toggle?.checked ?? false,
        disabled: toggle?.disabled ?? true
      };
    })()`);
    const enabled = /(?:^|\s)enabled(?:\s|$)/.test(state?.item || '');
    if (state?.ready && state?.checked && !state?.disabled && enabled) {
      return { ok: true, obs: JSON.stringify(state) };
    }
    await sleep(500);
  }
  return { ok: false, obs: JSON.stringify(state) };
}

async function closeBrowser() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
    const version = await res.json();
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
    await sleep(750);
    ws.close();
  } catch { /* the browser already exited */ }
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
  // Load only through CDP below. A command-line copy also injects content
  // scripts under a path-derived id, splitting detections from the popup.
  ...(headless ? ['--headless=new'] : []),
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-features=msEdgeSidebarV2',
  'about:blank'
], { stdio: 'ignore' });
child.on('exit', (code, signal) => console.log(`browser exit code=${code} signal=${signal}`));

try {
  let version = null;
  for (let i = 0; i < 40 && !version; i++) {
    await sleep(500);
    try { version = await cdp('/json/version'); } catch { /* not up yet */ }
  }
  check('browser exposes CDP', Boolean(version), version?.Browser ?? 'no answer');

  // Branded Chrome 159 ignores --load-extension. Load the same packed folder
  // through the browser CDP endpoint so the service worker is actually started.
  if (version?.webSocketDebuggerUrl) {
    const loaded = await call(version.webSocketDebuggerUrl, 'Extensions.loadUnpacked', { path: EXT });
    console.log('loadUnpacked', JSON.stringify(loaded));
    const devMode = await enableDeveloperMode(extensionId());
    check('developer mode enables unpacked extension', devMode.ok, devMode.obs);
  }

  // Registration is racy; poll, and match on the script only: the target can
  // report the path-derived id while pages serve the key-derived one.
  let worker = null;
  for (let i = 0; i < 20 && !worker; i += 1) {
    const targets = await cdp('/json/list');
    worker = targets.find((t) => t.type.includes('worker') && t.url === `chrome-extension://${extensionId()}/background.js`)
      ?? targets.find((t) => t.type.includes('worker') && t.url.endsWith('/background.js'));
    if (!worker) await sleep(300);
  }
  check('extension service worker is running', Boolean(worker), worker?.url ?? 'not found');

  if (worker) {
    let native = null;
    // Enabling developer mode can reload the worker after its target appears.
    // Reacquire that target and retry only context-lifecycle failures; a real
    // native-host refusal must remain visible instead of being retried away.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const targets = await cdp('/json/list');
      worker = targets.find((t) => t.type.includes('worker') && t.url === `chrome-extension://${extensionId()}/background.js`)
        ?? targets.find((t) => t.type.includes('worker') && t.url.endsWith('/background.js'))
        ?? worker;
      native = await evaluate(worker.webSocketDebuggerUrl, `(async () => {
        return await new Promise((resolve) => {
          let finished = false;
          const finish = (value) => { if (!finished) { finished = true; resolve(value); } };
          try {
            const port = chrome.runtime.connectNative('com.ablierated.media_downloader');
            const timer = setTimeout(() => {
              try { port.disconnect(); } catch { /* already closed */ }
              finish({ success: false, error: 'native host ping timeout' });
            }, 20000);
            port.onMessage.addListener((message) => {
              clearTimeout(timer);
              finish(message);
              port.disconnect();
            });
            port.onDisconnect.addListener(() => {
              clearTimeout(timer);
              finish({ success: false, error: chrome.runtime.lastError?.message || 'native host disconnected' });
            });
            port.postMessage({ action: 'ping', requestId: 'release-headless-smoke' });
          } catch (error) {
            finish({ success: false, error: error.message });
          }
        });
      })()`);
      const lifecycleFailure = /chrome is not defined|context invalidated|navigated or closed|native host disconnected/i
        .test(native?.error || '');
      if (native?.success === true || !lifecycleFailure) break;
      await sleep(500);
    }
    check('native host ping', native?.success === true, JSON.stringify(native));
  }

  // open a target with the URL directly: a first-run sync dialog otherwise
  // takes over the only tab
  try {
    await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(PAGE)}`, { method: 'PUT' });
  } catch { /* older CDP builds only accept GET */ }
  await sleep(1500);

  let tab = null;
  for (let i = 0; i < 20 && !tab; i++) {
    const tabs = await cdp('/json/list');
    tab = tabs.find((t) => t.type === 'page' && t.url.includes(PAGE_HOST));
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
  check('lab page loaded', page?.href?.includes(PAGE_HOST), JSON.stringify(page));
  check('fixture markup present', (page?.a ?? 0) >= 5 && (page?.v ?? 0) >= 1, JSON.stringify(page));
  }

  if (!worker) {
    const targets = await cdp('/json/list');
    console.log('worker targets', JSON.stringify(targets.map((t) => ({ type: t.type, url: t.url }))));
    throw new Error('extension service worker did not start after Extensions.loadUnpacked');
  }

  // The popup surface. Opened through chrome.windows.create into the SAME window
  // as the lab tab: the popup resolves the active tab within currentWindow, so a
  // popup in its own window would see none. Control: rows must render first.
  let popup = null;
  await evaluate(worker.webSocketDebuggerUrl,
    `(chrome.windows.create({ url: [${JSON.stringify(PAGE)}, ${JSON.stringify(`chrome-extension://${extensionId()}/popup.html`)}], type: 'popup', width: 460, height: 900 }), true)`);
  for (let i = 0; i < 24 && !popup; i++) {
    await sleep(500);
    const targets = await cdp('/json/list');
    popup = targets.find((t) => t.type === 'page' && t.url.endsWith('popup.html'));
  }
  check('popup target opens', Boolean(popup), popup?.url ?? 'not found');

  if (popup) {
    await sleep(3000);
    if (scope) {
      await evaluate(popup.webSocketDebuggerUrl,
        `(() => { const button = document.querySelector('[data-scope="${scope}"]'); if (button) button.click(); return Boolean(button); })()`);
    }
    const countRows = () => evaluate(popup.webSocketDebuggerUrl,
      `document.querySelectorAll('[data-action="download"], .detected-item, .media-item, .detected-media-item').length`);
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
      `new Promise((r) => chrome.tabs.query({ currentWindow: true }, (tabs) => r(tabs.map((t) => ({ id: t.id, url: (t.url || '').slice(0, 60), active: t.active })))))`);
    const contentState = tab ? await evaluate(worker.webSocketDebuggerUrl,
      `(async () => {
        const tabs = await chrome.tabs.query({});
        const target = tabs.find((t) => (t.url || '').includes(${JSON.stringify(PAGE_HOST)}));
        if (!target) return { error: 'lab tab not found through chrome.tabs' };
        const [injection] = await chrome.scripting.executeScript({
          target: { tabId: target.id },
          func: () => ({
            loaded: window.__ablieratedContentLoaded === true,
            detector: typeof MediaDetector,
            videos: document.querySelectorAll('video').length
          })
        });
        return injection?.result;
      })()`) : null;
    check('content script injected', contentState?.loaded === true && contentState?.detector === 'function',
      JSON.stringify(contentState));
    const detectedByTab = await evaluate(popup.webSocketDebuggerUrl,
      `(async () => { const tabs = await chrome.tabs.query({ currentWindow: true }); const out = []; for (const t of tabs) { if (!/^https?:/i.test(t.url || '')) continue; try { out.push({ tab: { id: t.id, url: t.url, active: t.active }, response: await chrome.runtime.sendMessage({ action: 'getDetectedMedia', tabId: t.id }) }); } catch (error) { out.push({ tab: { id: t.id, url: t.url }, error: error.message }); } } return out; })()`);
    console.log('content-state', JSON.stringify(contentState));
    console.log('popup-strip', JSON.stringify(strip));
    console.log('detected-by-tab', JSON.stringify(detectedByTab));
    check('popup renders detected rows', (rows ?? 0) > 0, `rows=${rows} strip=${JSON.stringify(strip)}`);

    if ((rows ?? 0) > 0) {
      const before = await evaluate(popup.webSocketDebuggerUrl,
        `new Promise((r) => chrome.downloads.search({}, (d) => r(d.length)))`);
      const beforeClickText = await evaluate(popup.webSocketDebuggerUrl, `document.body.innerText`);
      await evaluate(popup.webSocketDebuggerUrl,
        `(() => { const b = document.querySelector(${JSON.stringify(scope ? '#downloadPrimary' : '.detected-media-item .action-btn, [data-action="download"], .detected-item, .media-item')}); b.click(); return b.className; })()`);
      let after = before;
      for (let i = 0; i < 24 && after <= before; i++) {
        await sleep(500);
        after = await evaluate(popup.webSocketDebuggerUrl,
          `new Promise((r) => chrome.downloads.search({}, (d) => r(d.length)))`);
      }
      const clickState = await evaluate(popup.webSocketDebuggerUrl,
        `(async () => ({ text: document.body.innerText.slice(-2500), downloads: await chrome.downloads.search({}) }))()`);
      const failureLog = await evaluate(popup.webSocketDebuggerUrl,
        `chrome.runtime.sendMessage({ action: 'getFailureLog' })`);
      console.log('click-state', JSON.stringify(clickState));
      console.log('failure-log', JSON.stringify(failureLog));
      const nativeOutcome = clickState?.text !== beforeClickText
        && /Already in library|RECENTLY FINISHED|done/i.test(clickState?.text || '');
      check('popup click produces a download outcome', after > before || nativeOutcome,
        `before=${before} after=${after} nativeOutcome=${nativeOutcome}`);

      if (scope) {
        let chase = null;
        for (let i = 0; i < 60; i += 1) {
          chase = await evaluate(popup.webSocketDebuggerUrl,
            `(async () => {
              const library = await chrome.runtime.sendMessage({ action: 'getLibraryDownloads' });
              const tabs = await chrome.tabs.query({});
              const source = tabs.find(tab => (tab.url || '').includes(${JSON.stringify(PAGE_HOST)}));
              const status = source ? await chrome.runtime.sendMessage({ action: 'chaseStatus', tabId: source.id }) : null;
              return {
                text: document.body.innerText,
                records: (library && library.downloads) || [],
                tabs: tabs.map(tab => ({ id: tab.id, url: tab.url || '' })),
                status
              };
            })()`);
          if (chase?.status?.run && chase.status.run.active === false) break;
          await sleep(500);
        }
        console.log('chase-status', JSON.stringify(chase?.status));
        const finalText = await evaluate(popup.webSocketDebuggerUrl, 'document.body.innerText');
        const records = chase?.records || [];
        const yielded = records.filter(record => record.origin === 'chased' && record.chaseDepth === 1 && !record.dropClass);
        const dead = records.filter(record => record.dropClass === 'chase-no-video-found');
        const detailTabs = (chase?.tabs || []).filter(tab => /\/watch\?v=/.test(tab.url));
        check('chase yields one full destination video with destination naming',
          yielded.length === 1 && (yielded[0].title || '').includes('Destination 1000'), JSON.stringify(yielded));
        check('popup candidate count is unique full videos, not raw pointers',
          chase?.status?.run?.displayCount === 2 && /Full videos obtainable: 2/.test(finalText || ''),
          JSON.stringify(chase?.status?.run));
        check('chase dead-end has Retry chase and Open link actions',
          dead.length === 1 && /Retry chase/.test(finalText || '') && /Open link/.test(finalText || ''),
          JSON.stringify(dead));
        check('chase depth stops at one hop',
          !records.some(record => String(record.chaseUrl || '').includes('v=1002')), JSON.stringify(records.map(record => record.chaseUrl)));
        check('chase contexts close immediately', detailTabs.length === 0, JSON.stringify(detailTabs));
      }
    }
  }

  const failed = results.filter((r) => !r).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exitCode = failed ? 1 : 0;
} finally {
  await closeBrowser();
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
