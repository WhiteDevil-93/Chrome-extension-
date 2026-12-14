// Shared CDP handle for the extension's own service worker.
//
// Extracted from scripts/live-index-audit.mjs, which grew the same twenty lines
// of target-pinning and Runtime.evaluate plumbing that scripts/sw-probe.mjs also
// needs. Two rules are carried over unchanged because they are the reason the
// probe is trustworthy: the worker is pinned by OUR extension id (other MV3
// extensions are live in this profile), and evaluate() rejects on exceptionDetails
// so a throwing expression is an error, never an undefined that reads like a
// zero.
const EXT_ID = process.env.EXT_ID || 'gofecpmebnbiioellhdpnfggeedmobgg';

export async function findWorker(port = Number(process.env.CDP_PORT || 9224)) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  const targets = JSON.parse(await res.text());
  const all = targets.filter((t) => t.type === 'service_worker' && /chrome-extension/.test(t.url || ''));
  const sw = all.filter((t) => (t.url || '').includes(EXT_ID));
  if (!sw.length) {
    throw new Error(`no service_worker for ${EXT_ID} on :${port} (saw: ` +
      all.map((t) => (t.url || '').replace(/^chrome-extension:\/\//, '').slice(0, 28)).join(', ') + ')');
  }
  return sw[0];
}

export function evaluate(wsUrl, expression, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* already gone */ }
      reject(new Error(`CDP evaluate timed out after ${timeoutMs} ms`));
    }, timeoutMs);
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
      try { ws.close(); } catch { /* already gone */ }
      if (msg.error) return reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      if (msg.result && msg.result.exceptionDetails) {
        return reject(new Error('worker exception: ' +
          JSON.stringify(msg.result.exceptionDetails).slice(0, 240)));
      }
      resolve(msg.result && msg.result.result && msg.result.result.value);
    });
    ws.addEventListener('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`ws error: ${(e && e.message) || 'unknown'}`));
    });
  });
}
