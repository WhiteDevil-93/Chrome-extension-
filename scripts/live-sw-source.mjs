// Which build is the live service worker actually running?
//
// An unpacked MV3 extension does not hot-reload: the worker keeps the code it
// evaluated at its last start, so a rebuilt background.js on disk can sit behind a
// running worker indefinitely and every "live" measurement then describes the old
// build. Debugger.getScriptSource returns the text the worker actually loaded,
// which is the only honest way to compare it with the file on disk.
//
//   node scripts/live-sw-source.mjs            # hash the live worker's background.js
// Read-only: it attaches, reads, and detaches. Nothing is reloaded or restarted.
//
// STATUS 2026-12-14: NOT WORKING, kept as the shape of the right answer. On Chrome
// 159 the CDP `Debugger` domain is not available on the MV3 service_worker target:
// `Debugger.getScripts` answers "Debugger wasn't found" both on the worker's own
// webSocketDebuggerUrl and through a flattened `Target.attachToTarget` session. Until
// that changes, the honest question "which build is the live worker running?" has no
// direct answer in this codebase at all — no runtime constant carries a build digest
// (grep for BUILD_INFO/sourceDigest in background.js and lib/ finds nothing; the
// digest exists only in dist/BUILD_INFO.json, written by tor/build.mjs). Which is how
// a rebuilt background.js can sit behind a stale worker and every live measurement
// describes the old code. Use scripts/reload-extension.mjs before trusting a live
// number, and scripts/live-index-audit.mjs to read state out of the right worker.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const PORT = Number(process.env.CDP_PORT || 9224);
const EXT_ID = process.env.EXT_ID || 'gofecpmebnbiioellhdpnfggeedmobgg';

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const sw = targets.find(t => t.type === 'service_worker' && (t.url || '').startsWith(`chrome-extension://${EXT_ID}/`));
if (!sw) throw new Error(`no service_worker target for ${EXT_ID} on ${PORT}`);

// A service-worker target answers the Debugger domain only through a flattened
// session on the browser endpoint; its own /json webSocketDebuggerUrl carries
// Runtime and answers Debugger.getScripts with "wasn't found".
const version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
const ws = new WebSocket(version.webSocketDebuggerUrl);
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
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const mid = ++id;
  waiting.set(mid, { resolve, reject });
  ws.send(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }));
});

const { sessionId } = await send('Target.attachToTarget', { targetId: sw.id, flatten: true });
await send('Debugger.enable', {}, sessionId);
const { scripts } = await send('Debugger.getScripts', {}, sessionId);
const mine = (scripts || []).filter(s => /background\.js$/.test(s.url || ''));
if (mine.length === 0) throw new Error('the live worker has no background.js script handle');
const { scriptSource } = await send('Debugger.getScriptSource', { scriptId: mine[0].scriptId }, sessionId);
await send('Target.detachFromTarget', { sessionId });
ws.close();

const sha = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const disk = readFileSync(new URL('../background.js', import.meta.url), 'utf8');
const head = (() => {
  try {
    return readFileSync(new URL('../background.js.head', import.meta.url), 'utf8');
  } catch (error) {
    return null;
  }
})();

console.log(`live worker script: ${sw.url}`);
console.log(`loaded  sha=${sha(scriptSource)} bytes=${scriptSource.length}`);
console.log(`disk    sha=${sha(disk)} bytes=${disk.length}${sha(scriptSource) === sha(disk) ? '  ← SAME (worker is current)' : '  ← DIFFERENT (worker is stale)'}`);
if (head) console.log(`head    sha=${sha(head)} bytes=${head.length}${sha(scriptSource) === sha(head) ? '  ← worker matches HEAD' : ''}`);
const markers = ['CARD_MEDIA_CLAIM_MIN_WAIT_MS', 'pageOnly', 'CARD_CRAWL_MAX_ALL', 'sicryLinksFor', 'enqueuePagesToHub', 'LISTING_CRAWL_STAGGER_MS'];
console.log('markers loaded/disk:', markers.map(m => `${m}:${(scriptSource.match(new RegExp(m, 'g')) || []).length}/${(disk.match(new RegExp(m, 'g')) || []).length}`).join(' '));
