// Live router probe: prove what the RUNNING service worker answers, not what disk says.
//
//   node scripts/live-router-probe.mjs [--port 9224] [--actions a,b,c]
//
// An unpacked MV3 service worker does not hot-reload and its handlers live in module
// scope, so CDP `typeof handleMsgX` on the worker target is always "undefined" and
// proves nothing. The only honest question is what chrome.runtime.sendMessage gets
// back. This opens the extension's own popup.html in a NEW background tab, sends one
// message per action from that page (read-only actions only), prints each reply, and
// closes the tab it opened. Nothing else in the browser is touched.
//
// A reply of {success:false, error:'Unknown action: X'} is a positive control: the
// router answered, so the connection is live and X is simply absent from the running
// bytes. A rejected promise ("Receiving end does not exist") means the worker was
// asleep or the extension id is wrong — a different failure, and not evidence
// about the action.
import { setTimeout as sleep } from 'node:timers/promises';

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const PORT = Number(arg('port', process.env.CDP_PORT || 9224));
const EXT_ID = arg('ext', process.env.EXT_ID || 'gofecpmebnbiioellhdpnfggeedmobgg');
const DEFAULT_ACTIONS = 'crawlCardsLedger,crawlCardsAcrossTabs,definitelyNotAnActionProbe';
const ACTIONS = arg('actions', DEFAULT_ACTIONS).split(',').filter(Boolean);

const targets = async () => (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json());

// Must be a page OF this extension, not a chrome:// page that merely names it in a query string.
let page = (await targets()).find((t) => t.type === 'page' && (t.url || '').startsWith(`chrome-extension://${EXT_ID}/`));
let openedHere = false;
if (!page) {
  // Chrome 111+ requires PUT on /json/new; GET is kept as a fallback for older builds.
  const newUrl = `http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(`chrome-extension://${EXT_ID}/popup.html`)}`;
  let created = await (await fetch(newUrl, { method: 'PUT' })).json();
  if (!created || created.id === undefined) {
    created = await (await fetch(newUrl)).json();
  }
  openedHere = true;
  await sleep(1500);
  page = (await targets()).find((t) => t.id === created.id);
  if (!page) { console.log(JSON.stringify({ error: 'popup tab did not appear', created })); process.exit(2); }
}

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let nextId = 1;
const waiting = new Map();
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && waiting.has(msg.id)) {
    waiting.get(msg.id)(msg);
    waiting.delete(msg.id);
  }
});
const send = (method, params, timeoutMs = 10000) => new Promise((res) => {
  const id = nextId++;
  const timer = setTimeout(() => {
    waiting.delete(id);
    res({ timeout: true, method, ms: timeoutMs });
  }, timeoutMs);
  waiting.set(id, (msg) => { clearTimeout(timer); res(msg); });
  ws.send(JSON.stringify({ id, method, params }));
});

// Runtime.evaluate on a page target only answers once the Runtime domain is enabled:
// without it the message is accepted and never answered, which looks exactly like a
// hung worker. This cost a 40 s timeout to learn.
await send('Runtime.enable', {});

const out = [];
for (const action of ACTIONS) {
  // Decided in node, not in the page: the evaluated expression has no `action` binding.
  const dryRun = /^crawlCards/.test(action);
  const expression = `(async () => {
    try {
      const payload = { action: ${JSON.stringify(action)}, limit: 1 };
      if (${dryRun}) { payload.tabIds = [999999999]; payload.staggerMs = 0; }
      const r = await chrome.runtime.sendMessage(payload);
      return { ok: true, keys: r && typeof r === 'object' ? Object.keys(r).slice(0, 8) : typeof r,
               success: r && r.success, skipped: r && r.skipped ? String(r.skipped).slice(0, 60) : null,
               error: r && r.error ? String(r.error).slice(0, 120) : null };
    } catch (error) { return { ok: false, error: String((error && error.message) || error).slice(0, 120) }; }
  })()`;
  const reply = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  out.push({ action, answer: reply?.result?.result?.value ?? reply?.result?.exceptionDetails ?? null });
}

const build = await send('Runtime.evaluate', {
  expression: `(async () => { try { return chrome.runtime.getManifest ? chrome.runtime.getManifest().version : null; } catch (e) { return String(e); } })()`,
  returnByValue: true
});

{
  const closed = await send('Target/closeTarget', { targetId: page.id });
  if (!closed?.result?.success) await send('Runtime.evaluate', { expression: 'window.close()', returnByValue: true });
}
ws.close();
const strays = (await targets()).filter((t) => t.type === 'page' && (t.url || '').startsWith(`chrome-extension://${EXT_ID}/popup.html`)).length;
console.log(JSON.stringify({
  port: PORT, extId: EXT_ID, popupTab: openedHere ? 'opened and closed by this probe' : 'reused existing extension page',
  manifestVersion: build?.result?.result?.value ?? null, replies: out, leftoverPopupTabs: strays
}, null, 2));
