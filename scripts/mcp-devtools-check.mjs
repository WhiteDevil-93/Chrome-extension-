// scripts/mcp-devtools-check.mjs -- drive the chrome-devtools MCP server over
// stdio without a pi session: launch the dedicated debug Chrome (extension
// loaded), list targets, and inspect the extension service worker.
//
// Usage: node scripts/mcp-devtools-check.mjs [steps...]
//   (no args)  pages, sw-state, sw-console
//   pages      list browser targets (also launches the browser)
//   open <url> open a page in the debug browser
//   open <url> eval <js> open the page, then evaluate <js> in its service worker
//   sw-state   chrome.storage.local keys of interest (values redacted where sensitive)
//   sw-console recent service-worker console messages
//   eval <js>  evaluate a JS expression string in the service worker
//   wire [p]   store keys/*.wvd (p, or the newest one) as the device blob in
//              both shapes: the path for the native host, base64 for web/Tor
//
// Debris note: this launches a visible Chrome window on first use; the profile
// persists at the server's default cache dir.

import { spawn, execSync, execFileSync } from 'node:child_process';
import readline from 'node:readline';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Load the staged runtime folder, never the repo root: the root also holds
// keys/ and the tool dumps, and Chrome refuses to load it (the reserved `nul`
// name) or warns that it carries key material. The stage is rewritten on every
// launch so the debug browser always runs the bundle the last build produced.
const STAGE = path.join(ROOT, 'dist', 'pack', 'extension');
execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'package.mjs'), '--stage-only'],
  { stdio: 'ignore' });

// The newest blob is the one the operator last dumped; keys/ is gitignored, so
// "newest" only ever picks from what this machine holds, and the choice is
// printed before anything is stored.
function newestWvd() {
  const dir = path.resolve('keys');
  const blobs = readdirSync(dir).filter((name) => name.endsWith('.wvd'));
  if (blobs.length === 0) throw new Error('no .wvd device blobs in keys/');
  const newest = blobs
    .map((name) => ({ name, mtime: statSync(path.join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)[0];
  return path.join(dir, newest.name);
}

// A killed MCP server can orphan its browser; the next launch then attaches to
// that stale instance and runs yesterday's extension. Sweep only the debug
// Chromium (path-filtered, never the user's real browser) before launching.
if (process.platform === 'win32') {
  try {
    execSync(
      'powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name=\'chrome.exe\'\\" | Where-Object { $_.ExecutablePath -like \'*ms-playwright*\' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"',
      { stdio: 'ignore', timeout: 20000 }
    );
  } catch (error) {
    // M-56: a refused sweep means the launch below may attach to yesterday's
    // debug Chromium. That is worth one line, not silence.
    console.warn(`sweep refused (${error && error.message}); the launch may attach to a stale debug Chromium`);
  }
}

const SERVER = [
  '-y', 'chrome-devtools-mcp@1.14.0',
  '--usageStatistics=false',
  '--experimentalIncludeAllPages',
  '--categoryExtensions',
  '--executablePath=C:/Users/anon3/AppData/Local/ms-playwright/chromium-1248/chrome-win64/chrome.exe',
  `--chromeArg=--load-extension=${STAGE.replace(/\\/g, '/')}`
];

const npx = process.platform === 'win32' ? 'npx' : 'npx';
// Windows refuses to spawn npx's .cmd shim with piped stdio; a shell wraps it.
const child = spawn(npx, SERVER, { stdio: ['pipe', 'pipe', 'inherit'], shell: process.platform === 'win32' });
const lines = readline.createInterface({ input: child.stdout });

let nextId = 1;
const pending = new Map();
lines.on('line', (line) => {
  let message = null;
  try { message = JSON.parse(line); } catch { return; }
  if (message && message.id && pending.has(message.id)) {
    pending.get(message.id)(message);
    pending.delete(message.id);
  }
});

function call(method, params, timeoutMs = 90000) {
  const id = nextId++;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${method} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    pending.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
  });
}

async function tool(name, args = {}, timeoutMs) {
  const response = await call('tools/call', { name, arguments: args }, timeoutMs);
  if (response.error) throw new Error(`${name}: ${response.error.message}`);
  const result = response.result || {};
  const text = (result.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
  if (result.isError) throw new Error(`${name}: ${text || 'tool error'}`);
  return { text, structured: result.structuredContent || null };
}

function parsePageList(text) {
  // list_pages prints "1: about:blank [selected]" and, with the extensions
  // category, a separate section of "sw-1: chrome-extension://<id>/background.js".
  const pages = [];
  const workers = [];
  for (const line of String(text).split('\n')) {
    const page = line.match(/^\s*(\d+):\s*(\S.*)$/);
    if (page) pages.push({ id: Number(page[1]), desc: page[2].trim() });
    const worker = line.match(/^\s*(sw-\d+):\s*(\S.*)$/);
    if (worker) workers.push({ id: worker[1], desc: worker[2].trim() });
  }
  return { pages, workers };
}

async function main() {
  let steps = process.argv.slice(2);
  await call('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'abl-devtools-check', version: '1.0' }
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  // The MV3 worker takes a few seconds to register after the browser launches;
  // poll rather than racing it.
  let pagesResult = null;
  let parsed = { pages: [], workers: [] };
  for (let attempt = 0; attempt < 10; attempt++) {
    pagesResult = await tool('list_pages', {}, 120000);
    parsed = parsePageList(pagesResult.text);
    if (parsed.workers.length > 0 || attempt === 9) break;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  const { pages, workers } = parsed;
  console.log('== pages ==');
  console.log(pagesResult.text.trim() || '(none)');

  if (steps[0] === 'pages') return;

  if (steps[0] === 'open') {
    await tool('new_page', { url: steps[1] }, 60000);
    console.log(`opened ${steps[1]}`);
    if (steps[2] !== 'eval') return;
    steps = steps.slice(2);
  }

  if (workers.length > 0) {
    const sw = workers[0];
    console.log(`\n== service worker: ${sw.desc} ==`);
    if (steps[0] === 'wire') {
      const chosen = steps[1] || newestWvd();
      const raw = readFileSync(chosen);
      const b64 = raw.toString('base64');
      console.log(`device blob: ${chosen} (${raw.length} bytes, ${b64.length} base64)`);
      const wired = await tool('evaluate_script', {
        serviceWorkerId: sw.id,
        function: `async () => {
          const keys = ['useHub', 'hubUrl', 'hubToken', 'useYtDlp', 'widevineDevice', 'widevineDeviceB64', 'widevineLicenseUrl'];
          await chrome.storage.local.set({
            widevineDevice: ${JSON.stringify(chosen)},
            widevineDeviceB64: ${JSON.stringify(b64)}
          });
          // A stored false predates the default-on flip and outranks it.
          await chrome.storage.local.remove('useHub');
          const stored = await chrome.storage.local.get(keys);
          return {
            manifest: chrome.runtime.getManifest().version,
            widevineDevice: stored.widevineDevice ?? null,
            deviceBytes: stored.widevineDeviceB64 ? Math.round(String(stored.widevineDeviceB64).length * 3 / 4) : null,
            widevineLicenseUrl: stored.widevineLicenseUrl || '(unset: discovered per page)',
            useHub: stored.useHub ?? 'default (on)'
          };
        }`
      });
      console.log('== wired ==');
      console.log(wired.text);
      return;
    }
    if (steps[0] === 'eval') {
      // M-56: arbitrary expression evaluation in the worker is a dev surface;
      // it stays shut unless the operator opens it by env, so a stray argument
      // list never becomes code in the worker.
      if (process.env.ABLIERATED_DEV_EVAL !== '1') {
        console.warn('eval is gated: set ABLIERATED_DEV_EVAL=1 to evaluate expressions in the worker');
        return;
      }
      const expr = steps.slice(1).join(' ');
      const out = await tool('evaluate_script', { serviceWorkerId: sw.id, function: `async () => (${expr})` });
      console.log(out.text);
      return;
    }
    const state = await tool('evaluate_script', {
      serviceWorkerId: sw.id,
      function: `async () => {
        const keys = ['useHub', 'hubUrl', 'hubToken', 'useYtDlp', 'widevineDeviceB64'];
        const stored = await chrome.storage.local.get(keys);
        return {
          manifest: chrome.runtime.getManifest().version,
          id: chrome.runtime.id,
          useHub: stored.useHub ?? null,
          hubUrl: stored.hubUrl ?? null,
          hubToken: stored.hubToken ? 'set (' + String(stored.hubToken).length + ' chars)' : null,
          useYtDlp: stored.useYtDlp ?? null,
          widevineDevice: stored.widevineDeviceB64 ? 'loaded' : null
        };
      }`
    });
    console.log('== extension state ==');
    console.log(state.text);
    const console_ = await tool('list_console_messages', { serviceWorkerId: sw.id, pageSize: 50 })
      .catch((error) => ({ text: `(console unavailable for worker target: ${error.message})` }));
    console.log('== service worker console ==');
    console.log(console_.text.trim() || '(no messages)');
    return;
  }

  let sw = pages.find((p) => /chrome-extension:\/\//.test(p.desc));
  if (!sw) {
    // The MV3 worker suspends when idle and drops off the target list. Opening
    // the popup page both proves the extension is installed (an unknown id
    // yields an error page) and gives a chrome-extension:// target that shares
    // the same storage and runtime.
    const extId = 'gofecpmebnbiioellhdpnfggeedmobgg';
    try {
      await tool('new_page', { url: `chrome-extension://${extId}/popup.html` }, 30000);
    } catch (error) {
      console.log(`\n== service worker ==\nnot listed, and opening the popup failed: ${error.message}`);
      return;
    }
    const relisted = parsePageList((await tool('list_pages')).text);
    sw = relisted.find((p) => p.desc.includes(`chrome-extension://${extId}`));
    if (!sw) {
      console.log('\n== service worker ==\nnot listed, and no extension page appeared after opening the popup — the extension did not load in the debug browser.');
      return;
    }
  }
  await tool('select_page', { pageId: sw.id });
  console.log(`\n== service worker: ${sw.desc} ==`);

  if (steps[0] === 'eval') {
    // M-56: same gate as the worker-scoped eval above.
    if (process.env.ABLIERATED_DEV_EVAL !== '1') {
      console.warn('eval is gated: set ABLIERATED_DEV_EVAL=1 to evaluate expressions in the worker');
      return;
    }
    const expr = steps.slice(1).join(' ');
    const out = await tool('evaluate_script', { function: `() => (${expr})` });
    console.log(out.text);
    return;
  }

  const state = await tool('evaluate_script', {
    function: `async () => {
      const keys = ['useHub', 'hubUrl', 'hubToken', 'useYtDlp', 'widevineDeviceB64'];
      const stored = await chrome.storage.local.get(keys);
      return {
        manifest: chrome.runtime.getManifest().version,
        id: chrome.runtime.id,
        useHub: stored.useHub ?? null,
        hubUrl: stored.hubUrl ?? null,
        hubToken: stored.hubToken ? 'set (' + String(stored.hubToken).length + ' chars)' : null,
        useYtDlp: stored.useYtDlp ?? null,
        widevineDevice: stored.widevineDeviceB64 ? 'loaded' : null
      };
    }`
  });
  console.log('== extension state ==');
  console.log(state.text);

  const console_ = await tool('list_console_messages', { pageSize: 50 });
  console.log('== service worker console ==');
  console.log(console_.text.trim() || '(no messages)');
}

main()
  .catch((error) => {
    console.error('check failed:', error.message);
    process.exitCode = 1;
  })
  .finally(() => {
    child.kill();
    process.exit(process.exitCode || 0);
  });
