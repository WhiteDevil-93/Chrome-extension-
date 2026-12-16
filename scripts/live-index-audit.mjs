#!/usr/bin/env node
/* Live dedupe-index audit over CDP.
 *
 * Reads chrome.storage.local.recentDownloads inside the running service worker and
 * prints the census that decides whether the dedupe escalation is doing anything:
 * status histogram, path-less complete claims, size histogram against the 1 MiB
 * preview floor, and how many entries now carry unbackedClaim / escalatedAt.
 *
 *   node scripts/live-index-audit.mjs            # census
 *   node scripts/live-index-audit.mjs --sample   # + 10 escalated/path-less examples
 *
 * Read-only: Runtime.evaluate on a chrome.storage.get. Nothing is written.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const PORT = Number(process.env.CDP_PORT || 9224);
const wantSample = process.argv.includes('--sample');
const wantPending = process.argv.includes('--pending');
async function findWorker(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  const targets = JSON.parse(await res.text());
  const extId = process.env.EXT_ID || 'gofecpmebnbiioellhdpnfggeedmobgg';
  const all = targets.filter((t) => t.type === 'service_worker' && /chrome-extension/.test(t.url || ''));
  // Other MV3 extensions are live in this profile (Adblock Plus answers
  // cfhdojbkjhnklbpkdaibdccddilifddb), so pin ours by id rather than taking the first.
  const sw = all.filter((t) => (t.url || '').includes(extId));
  if (!sw.length) {
    throw new Error(`no service_worker for ${extId} on :${port} (saw: ` +
      all.map((t) => (t.url || '').replace(/^chrome-extension:\/\//, '').slice(0, 28)).join(', ') + ')');
  }
  return sw[0];
}

function evaluate(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* already closed */ }
      reject(new Error('CDP evaluate timed out'));
    }, 25000);
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.enable' }));
      ws.send(JSON.stringify({
        id: 2,
        method: 'Runtime.evaluate',
        params: { expression, awaitPromise: true, returnByValue: true }
      }));
    });
    ws.addEventListener('message', (evt) => {
      let msg;
      try { msg = JSON.parse(String(evt.data)); } catch { return; }
      if (msg.id !== 2) return;
      clearTimeout(timer);
      try { ws.close(); } catch { /* already closed */ }
      if (msg.error) return reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      const result = msg.result && msg.result.result;
      if (msg.result && msg.result.exceptionDetails) {
        return reject(new Error('page exception: ' +
          JSON.stringify(msg.result.exceptionDetails).slice(0, 240)));
      }
      resolve(result && result.value);
    });
    ws.addEventListener('error', (e) => { clearTimeout(timer); reject(new Error('ws error: ' + (e.message || 'unknown'))); });
  });
}

const FLOOR = 1024 * 1024;
// --pending: pull the unsettled rows out and let Node answer what actually
// reached the disk. The worker has no fs, and reconcileHubRows() only settles
// hub-backed rows, so a non-hub 'pending' entry never closes and keeps claiming
// the URL is in the library.
const pendingExpression = `(async () => {
  const out = await chrome.storage.local.get('recentDownloads');
  const idx = (out && out.recentDownloads) || {};
  const rows = [];
  for (const [key, e] of Object.entries(idx)) {
    if (!e || typeof e !== 'object') continue;
    if (e.status !== 'pending' && e.status !== 'downloading') continue;
    rows.push({ key: key.slice(0, 56), status: e.status, path: e.path || null,
      size: typeof e.size === 'number' ? e.size : null,
      at: e.at || e.ts || e.when || 0,
      url: typeof e.url === 'string' ? e.url.slice(0, 84) : null });
  }
  return JSON.stringify(rows);
})()`;
const expression = `(async () => {
  const out = await chrome.storage.local.get('recentDownloads');
  const idx = (out && out.recentDownloads) || {};
  const vals = Object.values(idx);
  const now = Date.now();
  const hist = {};
  let noPath = 0, noPathComplete = 0, unbacked = 0, escalated = 0;
  let underFloor = 0, overFloor = 0, sizeUnknown = 0, young = 0;
  const samples = [];
  for (const [key, e] of Object.entries(idx)) {
    if (!e || typeof e !== 'object') continue;
    hist[e.status] = (hist[e.status] || 0) + 1;
    if (!e.path) { noPath++; if (e.status === 'complete') noPathComplete++; }
    if (e.unbackedClaim) unbacked++;
    if (e.escalatedAt) { escalated++; if (samples.length < 10) samples.push({ why: 'escalated', key: key.slice(0, 46), status: e.status, size: e.size === undefined ? null : e.size }); }
    const s = typeof e.size === 'number' ? e.size : null;
    if (s === null) sizeUnknown++;
    else if (s < ${FLOOR}) underFloor++;
    else overFloor++;
    const ageMin = (now - (e.at || e.ts || e.when || 0)) / 60000;
    if (ageMin < 60) young++;
  }
  return JSON.stringify({ entries: vals.length, hist, noPath, noPathComplete, unbacked, escalated,
    underFloor, overFloor, sizeUnknown, youngLast60min: young,
    build: (typeof globalThis !== 'undefined' && globalThis.ABLIERATED_BUILD) || null,
    floorBytes: ${FLOOR}, samples: ${wantSample ? 'samples' : '[]' } });
})()`;

(async () => {
  const target = await findWorker(PORT);
  const raw = await evaluate(target.webSocketDebuggerUrl, expression);
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  console.log('worker target:', target.url.slice(0, 78));

  // Which bytes is that worker running? Ask it, then ask the file. --check is the
  // authority on the file because it owns the stamp rule; parsing its own output
  // beats re-implementing the strip here and drifting from it.
  const repoRoot = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const check = spawnSync(process.execPath, ['scripts/build-background.mjs', '--check'],
    { cwd: repoRoot, encoding: 'utf8' });
  const out = `${check.stdout || ''}${check.stderr || ''}`;
  const diskDigest = (out.match(/digest ([0-9a-f]{16})/) || out.match(/bytes ([0-9a-f]{16})/) || [])[1] || null;
  const workerDigest = data.build && data.build.digest ? data.build.digest : null;
  if (!workerDigest) {
    console.log('build identity   NONE — this worker predates the build stamp. Reload the extension, then ask again.');
  } else {
    console.log('build identity   ', workerDigest, 'in worker vs', diskDigest || 'unknown', 'on disk →',
      diskDigest ? (workerDigest === diskDigest ? 'CURRENT' : 'STALE: reload the extension') : 'UNKNOWN (--check did not answer)');
  }

  console.log('entries           ', data.entries);
  console.log('status histogram  ', JSON.stringify(data.hist, Object.keys(data.hist).sort()));
  console.log('path-less         ', data.noPath, '| of which complete:', data.noPathComplete);
  console.log('unbackedClaim     ', data.unbacked);
  console.log('escalatedAt       ', data.escalated);
  console.log('size vs', data.floorBytes, 'B floor: under', data.underFloor, '| at-or-over', data.overFloor, '| unknown', data.sizeUnknown);
  console.log('touched last 60min', data.youngLast60min);
  if (data.samples && data.samples.length) {
    console.log('escalated samples:');
    for (const s of data.samples) console.log('  ', JSON.stringify(s));
  }

  if (wantPending) {
    const rows = JSON.parse(String(await evaluate(target.webSocketDebuggerUrl, pendingExpression)));
    const bucket = { rows: rows.length, noPath: 0, missing: 0, zeroBytes: 0,
      underFloor: 0, atOrOverFloor: 0, statError: 0 };
    const ages = [];
    const examples = [];
    const now = Date.now();
    for (const row of rows) {
      if (row.at) ages.push((now - row.at) / 3600000);
      if (!row.path) { bucket.noPath++; continue; }
      let st = null;
      try {
        st = fs.statSync(row.path);
      } catch (err) {
        if (err && err.code === 'ENOENT') bucket.missing++;
        else bucket.statError++;
        continue;
      }
      if (!st.size) bucket.zeroBytes++;
      else if (st.size < FLOOR) bucket.underFloor++;
      else bucket.atOrOverFloor++;
      if (examples.length < 8) {
        examples.push({ st: row.status, bytes: st.size, path: String(row.path).slice(-56) });
      }
    }
    ages.sort((a, b) => a - b);
    console.log('--pending rows    ', JSON.stringify(bucket));
    console.log('age (h) min/med/max', ages.length
      ? `${ages[0].toFixed(1)} / ${ages[Math.floor(ages.length / 2)].toFixed(1)} / ${ages[ages.length - 1].toFixed(1)}`
      : 'no timestamps');
    for (const ex of examples) console.log('   ', JSON.stringify(ex));
    const settled = bucket.atOrOverFloor;
    console.log('settle verdict    :', settled, 'of', rows.length,
      'already have a file at/over the floor (settle to complete);',
      bucket.missing + bucket.noPath + bucket.zeroBytes,
      'have nothing on disk (drop the claim or the URL stays falsely in-library)');
  }
})().catch((err) => { console.error('AUDIT FAILED:', err.message); process.exitCode = 1; });
