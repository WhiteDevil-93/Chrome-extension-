// Reload the unpacked extension in the operator's OPEN Chrome without restarting
// the browser and without touching their tabs.
//
// Chrome does not pick up edited files for an unpacked MV3 extension until the
// extension is reloaded, so after `node scripts/build-background.mjs` the running
// worker is one build behind whatever the tests just passed. chrome.developerPrivate
// is the only reload handle reachable over plain CDP (the Extensions.* domain has
// loadUnpacked but no reload, and the extension has no "management" permission to
// disable/enable itself), and it lives on a chrome://extensions page.
//
// Side effect, stated honestly: reloading closes the extension's own open pages —
// a popup.html tab — and restarts the service worker. It does not close web tabs,
// does not clear storage, and does not touch Chrome flags or profiles.
//
//   node scripts/reload-extension.mjs            # reload and report
//   node scripts/reload-extension.mjs --open      # open chrome://extensions if none

const PORT = Number(process.env.CDP_PORT || 9224);
const EXT_ID = process.env.EXT_ID || 'gofecpmebnbiioellhdpnfggeedmobgg';
const openPage = process.argv.includes('--open');

async function evaluate(wsUrl, expression, timeoutMs = 30000) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  const waiting = new Map();
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && waiting.has(msg.id)) {
      const { resolve, reject } = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mid = ++id;
    waiting.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  try {
    await send('Runtime.enable');
    const out = await send('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, timeout: timeoutMs
    });
    if (out.exceptionDetails) {
      throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text);
    }
    return out.result.value;
  } finally {
    ws.close();
  }
}

let targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
let page = targets.find(t => t.type === 'page' && /^chrome:\/\/extensions/.test(t.url || ''));
if (!page) {
  if (!openPage) throw new Error('no chrome://extensions tab open (pass --open to create one)');
  const created = await (await fetch(`http://127.0.0.1:${PORT}/json/new?chrome://extensions/`, { method: 'PUT' })).json();
  await new Promise(resolve => setTimeout(resolve, 2000));
  targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  page = targets.find(t => t.id === created.id) || targets.find(t => /^chrome:\/\/extensions/.test(t.url || ''));
}
if (!page) throw new Error('could not find or open a chrome://extensions page');

const has = await evaluate(page.webSocketDebuggerUrl, 'String(typeof chrome.developerPrivate)', 5000);
if (has !== 'object') throw new Error(`chrome://extensions page has no developerPrivate (got ${has})`);

// Chrome 159's handle is getExtensionInfo(id) — there is no getItem on this
// surface, and reload(id, callback) is callback-only.
const result = await evaluate(page.webSocketDebuggerUrl, `(async () => {
  const info = await chrome.developerPrivate.getExtensionInfo(${JSON.stringify(EXT_ID)});
  const peek = (item) => ({
    version: item.version,
    disabled: item.disabled,
    error: (item.lastError && (item.lastError.message || item.lastError.text)) || item.errors0 || null
  });
  const before = peek(info);
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => { if (!settled) { settled = true; resolve(); } };
    const done = chrome.developerPrivate.reload(${JSON.stringify(EXT_ID)}, finish);
    if (done && typeof done.then === 'function') done.then(finish, finish);
    setTimeout(finish, 15000);
  });
  await new Promise(resolve => setTimeout(resolve, 2000));
  const after = peek(await chrome.developerPrivate.getExtensionInfo(${JSON.stringify(EXT_ID)}));
  return JSON.stringify({ before, after });
})()`, 45000);

const parsed = JSON.parse(result);
console.log(`reloaded ${EXT_ID} via ${page.url}`);
console.log(`before: v${parsed.before.version} disabled=${parsed.before.disabled} error=${parsed.before.error}`);
console.log(`after:  v${parsed.after.version} disabled=${parsed.after.disabled} error=${parsed.after.error}`);
if (parsed.after.disabled) throw new Error('the extension came back disabled');
if (parsed.after.error) console.log(`worker error reported: ${parsed.after.error}`);
