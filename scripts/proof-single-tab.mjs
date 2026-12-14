// One-tab proof run against the operator's OPEN Chrome over CDP (port 9224).
//
// Question it answers, in the operator's words: "IS 2 DOWNLOADS 60 or 178 DOWNLOADS?"
// A single listing tab is handed to crawlCardsAcrossTabs with an explicit tabIds
// whitelist (never the default: that would sweep all ~40 of the operator's tabs),
// a bounded max so the run cannot fill the disk, and a small stagger. The row it
// returns separates "links the page had" (pageLinks) from "cards we opened" (links)
// and says CAPPED when those differ.
//
// It attaches to whatever extension page is already open, or opens popup.html as a
// tab and closes only that tab on the way out. It never reloads or restarts Chrome.
//
//   node scripts/proof-single-tab.mjs [--url-match trending-recent] [--max 12]
//                                     [--stagger 1000] [--job proof-1] [--dry]

import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const PORT = Number(process.env.CDP_PORT || 9224);
const EXT_ID = process.env.EXT_ID || 'gofecpmebnbiioellhdpnfggeedmobgg';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const next = process.argv[i + 1];
  return next === undefined || next.startsWith('--') ? true : next;
}

const urlMatch = String(arg('url-match', 'trending-recent'));
// Exact URL selection. `--url-match "/playlists"` cannot name the directory page
// on a browser that also has /playlists/2512-173/watch/<slug> open, because the
// filter is a substring test and the first match wins — which is how a descent
// proof silently became a watch-page proof.
const urlEquals = String(arg('url-equals', ''));
const descend = arg('descend', true) !== false && String(arg('descend', true)) !== 'false';
const max = Number(arg('max', 12));
const staggerMs = Number(arg('stagger', 1000));
const jobId = String(arg('job', `proof-${Date.now()}`));
const dry = Boolean(arg('dry', false));

async function cdp(url, fn) {
  const ws = new WebSocket(url);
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
      if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
      else resolve(msg.result);
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const mid = ++id;
    waiting.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params }));
  });
  try {
    return await fn(send);
  } finally {
    ws.close();
  }
}

async function listTargets() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json`);
  if (!res.ok) throw new Error(`CDP /json answered ${res.status}`);
  return res.json();
}

async function evaluate(wsUrl, expression, timeoutMs) {
  return cdp(wsUrl, async (send) => {
    await send('Runtime.enable');
    const out = await Promise.race([
      send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        timeout: timeoutMs
      }),
      sleep(timeoutMs + 5000).then(() => { throw new Error(`Runtime.evaluate timed out after ${timeoutMs}ms`); })
    ]);
    if (out.exceptionDetails) {
      throw new Error(`page threw: ${out.exceptionDetails.exception?.description || out.exceptionDetails.text}`);
    }
    return out.result.value;
  });
}

const version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
console.log(`CDP ${PORT} · ${version.Browser}`);

// A page in the extension's own origin is the only place chrome.runtime.sendMessage
// reaches the worker: the worker cannot message itself.
let targets = await listTargets();
let page = targets.find(t => t.type === 'page' && (t.url || '').startsWith(`chrome-extension://${EXT_ID}/`));
let openedTabId = null;
if (!page) {
  const created = await fetch(`http://127.0.0.1:${PORT}/json/new?chrome-extension://${EXT_ID}/popup.html`, { method: 'PUT' });
  if (!created.ok) throw new Error(`/json/new answered ${created.status}`);
  const createdBody = await created.json();
  openedTabId = createdBody.id;
  await sleep(1500);
  targets = await listTargets();
  page = targets.find(t => t.id === createdBody.id) || targets.find(t => (t.url || '').startsWith(`chrome-extension://${EXT_ID}/`));
  if (!page) throw new Error('opened the extension page but CDP does not list it yet');
}
console.log(`driver page: ${page.url} (${page.id.slice(0, 8)})${openedTabId ? ' [opened by this script]' : ' [reused]'}`);

// Resolve the Chrome tabId for the listing tab from inside the extension, then run
// the sweep against exactly that tab. rescrape:true ignores the ledger so a repeat
// proof run on the same tab is a real run, not a "no unscrapped tabs" no-op.
const probe = `(async () => {
  const tabs = (await chrome.tabs.query({})).filter(t => t.url && ${urlEquals
    ? `t.url === ${JSON.stringify(urlEquals)}`
    : `t.url.includes(${JSON.stringify(urlMatch)})`});
  return JSON.stringify(tabs.map(t => ({ id: t.id, url: t.url, groupId: t.groupId })));
})()`;
const found = JSON.parse(await evaluate(page.webSocketDebuggerUrl, probe, 20000));
console.log(`tabs matching ${urlEquals ? JSON.stringify(urlEquals) : JSON.stringify(urlMatch)}:`, JSON.stringify(found));
if (found.length === 0) throw new Error(`no open tab matches ${urlEquals || urlMatch}`);
const target = found[0];
if (dry) {
  console.log('--dry: nothing sent to the worker.');
  if (openedTabId) await fetch(`http://127.0.0.1:${PORT}/json/close/${openedTabId}`);
  process.exit(0);
}

const run = `(async () => {
  const t0 = Date.now();
  const res = await chrome.runtime.sendMessage({
    action: 'crawlCardsAcrossTabs',
    tabIds: [${target.id}],
    max: ${max},
    staggerMs: ${staggerMs},
    rescrape: true,
    descend: ${descend ? 'true' : 'false'},
    jobId: ${JSON.stringify(jobId)}
  });
  return JSON.stringify({ wallMs: Date.now() - t0, res });
})()`;
console.log(`sending crawlCardsAcrossTabs {tabIds:[${target.id}], max:${max}, staggerMs:${staggerMs}, descend:${descend}, jobId:"${jobId}"}`);
// The driver waits on the worker's reply, so its CDP timeout has to outlast the
// crawl itself. Budget the same shape the worker uses - a floor plus a per-card
// allowance - because the 420 s default was sized for a 12-card proof and an
// uncapped 178-card crawl answers in ~10 min at the measured 3 s/card.
const evalTimeoutMs = Number(arg('eval-ms', Math.max(420000,
  (max > 0 ? max : 500) * 15000)));
console.log(`driver will wait up to ${evalTimeoutMs} ms for the worker's reply`);
const payload = JSON.parse(await evaluate(page.webSocketDebuggerUrl, run, evalTimeoutMs));

const row = (payload.res && Array.isArray(payload.res.tabs) ? payload.res.tabs[0] : null) || null;
console.log(`worker answered after ${payload.wallMs} ms`);
console.log('totals:', JSON.stringify(payload.res && payload.res.totals));
if (row) {
  console.log('row:', JSON.stringify({
    pageUrl: row.pageUrl, links: row.links, pageLinks: row.pageLinks, capped: row.capped,
    truncated: row.truncated, done: row.done, total: row.total, queued: row.queued,
    verdict: row.verdict, moved: row.moved, budgetMs: row.budgetMs, ms: row.ms, error: row.error,
    descendPages: row.descendPages, gate: row.gate
  }));
  console.log('itemIds:', (row.itemIds || []).length);
  if (Array.isArray(row.cards) && row.cards.length) {
    console.log('cards sample:', JSON.stringify(row.cards.slice(-4)));
  }
  // Per-card evidence, one JSON object per line. The 4-card sample above cannot
  // answer the operator's actual question ("how many videos are on this page, and
  // did each one get queued?"); 178 lines can.
  const jsonlPath = String(arg('jsonl', ''));
  if (jsonlPath && Array.isArray(row.cards)) {
    const lines = row.cards.map((c) => JSON.stringify({
      job: jobId,
      pageUrl: row.pageUrl,
      cardUrl: c.pageUrl,
      sniffed: c.sniffed,
      downloadable: c.downloadable,
      manifests: c.manifests,
      sizes: c.sizes,
      reasons: c.reasons,
      queued: c.queued,
      ids: c.ids
    }));
    writeFileSync(jsonlPath, lines.join('\n') + '\n', 'utf8');
    const totals = lines.length;
    const withMedia = row.cards.filter((c) => (c.downloadable || 0) > 0).length;
    const queuedCards = row.cards.filter((c) => (c.queued || 0) > 0).length;
    const refused = row.cards.filter((c) => (c.downloadable || 0) > 0 && (c.queued || 0) === 0).length;
    console.log(`cards written: ${totals} -> ${jsonlPath}`);
    console.log(`coverage: ${totals} cards | ${withMedia} with downloadable media | ` +
      `${queuedCards} queued something | ${refused} had media but queued nothing`);
  }
} else {
  console.log('raw response:', JSON.stringify(payload.res).slice(0, 1200));
}

if (openedTabId) {
  await fetch(`http://127.0.0.1:${PORT}/json/close/${openedTabId}`);
  console.log('closed the tab this script opened; nothing else touched.');
}

// Exit loudly. The CDP WebSocket for the page we just closed does not always get
// its close handshake - the target is gone, so node keeps an open socket and the
// process idles forever after printing everything it had to say. Measured: the
// worker answered a 12-card crawl in 36,339 ms and the driver then sat there for
// 14 minutes. Any caller piping into tail loses the output to that idle.
process.exit(0);
