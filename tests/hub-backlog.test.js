'use strict';

// The crawl-ahead governor decides whether to hand the hub another URL from the
// hub's own row list, not from the crawler's optimism. The numbers that made it
// necessary, measured 2026-12-14 on the operator's install: 36 hub rows died as
// http-410 with bytesDone 0 at item lifetime min 5.2 / median 6.3 / p90 6.8 /
// max 7.1 min, while 61 rows sat `queued` behind four workers. A crawl that
// queues faster than the token's life manufactures its own expiry, so what the
// counting rule below counts is the difference between throttling and rot.

const TOKEN = 'hub-backlog-token';

function makeChrome(initial) {
  const store = { ...initial };
  return {
    store,
    storage: {
      local: {
        get: async (keys) => {
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const key of list) {
            if (key in store) {
              out[key] = store[key];
            }
          }
          return out;
        },
        set: async (values) => {
          Object.assign(store, values);
        },
        remove: async (key) => {
          delete store[key];
        }
      }
    }
  };
}

function jsonResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => 'application/json' },
    json: async () => body
  };
}

function loadClient() {
  jest.resetModules();
  return require('../lib/hub-client.js');
}

const PAIRED = { useHub: true, hubUrl: 'http://127.0.0.1:18821', hubToken: TOKEN };

describe('hub backlog counting (crawl-ahead governor)', () => {
  afterEach(() => {
    delete global.fetch;
    delete global.chrome;
  });

  test('unfinished rows count, terminal and parked rows do not', () => {
    const { hubActiveBacklog } = loadClient();
    expect(hubActiveBacklog([
      { status: 'queued' },
      { status: 'connecting' },
      { status: 'downloading' },
      { status: 'resuming' },
      { status: 'complete' },
      { status: 'failed' },
      { status: 'paused' },
      { status: 'stopped' },
      {},
      null
    ])).toBe(4);
  });

  test('a stranger answering with an object is not an empty queue', () => {
    const { hubActiveBacklog } = loadClient();
    expect(hubActiveBacklog([])).toBe(0);
    expect(() => hubActiveBacklog({ detail: 'Not Found' })).toThrow(/unexpected body/);
    expect(() => hubActiveBacklog(null)).toThrow(/unexpected body/);
  });

  test('the read is authenticated, uncached, and answers with the hub number', async () => {
    const calls = [];
    global.chrome = makeChrome({ ...PAIRED });
    global.fetch = async (url, init = {}) => {
      const parsed = new URL(url);
      calls.push({ path: parsed.pathname, init });
      if (parsed.pathname === '/health') {
        if (init.headers && init.headers.Authorization !== `Bearer ${TOKEN}`) {
          return jsonResponse(403, { error: 'unauthorized' });
        }
        return jsonResponse(200, { status: 'ok', version: '0.1.0' });
      }
      if (parsed.pathname === '/api/summary') {
        return jsonResponse(200, { total: 742, activeBacklog: 3 });
      }
      if (parsed.pathname === '/api/jobs') {
        return jsonResponse(200, [
          { status: 'queued' }, { status: 'queued' }, { status: 'downloading' }, { status: 'complete' }
        ]);
      }
      throw new Error(`unexpected path ${parsed.pathname}`);
    };

    const { hubQueueBacklog } = loadClient();
    await expect(hubQueueBacklog(PAIRED)).resolves.toBe(3);
    // RT-SUMMARY: the gate reads the aggregate, not the table.
    const summary = calls.find(call => call.path === '/api/summary');
    expect(summary).toBeTruthy();
    expect(summary.init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(summary.init.cache).toBe('no-store');
    expect(calls.some(call => call.path === '/api/jobs')).toBe(false);
  });

  test('a hub without /api/summary falls back to counting rows', async () => {
    const calls = [];
    global.chrome = makeChrome({ ...PAIRED });
    global.fetch = async (url) => {
      const parsed = new URL(url);
      calls.push(parsed.pathname);
      if (parsed.pathname === '/health') {
        return jsonResponse(200, { status: 'ok', version: '0.1.0' });
      }
      if (parsed.pathname === '/api/summary') {
        return jsonResponse(404, { detail: 'Not Found' });
      }
      if (parsed.pathname === '/api/jobs') {
        return jsonResponse(200, [
          { status: 'queued' }, { status: 'downloading' }, { status: 'complete' }, { status: 'expired' }
        ]);
      }
      throw new Error(`unexpected path ${parsed.pathname}`);
    };
    const { hubQueueBacklog } = loadClient();
    await expect(hubQueueBacklog(PAIRED)).resolves.toBe(2);
    expect(calls).toEqual(['/health', '/api/summary', '/api/jobs']);
  });

  test('a 200 summary with no activeBacklog is a stranger, not an empty queue', async () => {
    global.chrome = makeChrome({ ...PAIRED });
    global.fetch = async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/health') {
        return jsonResponse(200, { status: 'ok', version: '0.1.0' });
      }
      return jsonResponse(200, { status: 'ok' });
    };
    const { hubQueueBacklog } = loadClient();
    await expect(hubQueueBacklog(PAIRED)).rejects.toThrow(/summary without activeBacklog/);
  });

  test('a refused read throws instead of reading as an empty queue', async () => {
    global.chrome = makeChrome({ ...PAIRED });
    global.fetch = async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/health') {
        return jsonResponse(200, { status: 'ok', version: '0.1.0' });
      }
      return jsonResponse(500, { detail: 'boom' });
    };
    const { hubQueueBacklog } = loadClient();
    await expect(hubQueueBacklog(PAIRED)).rejects.toThrow(/hub backlog: HTTP 500/);
  });

  test('a 401 drops the cached session so the next read can re-pair', async () => {
    global.chrome = makeChrome({ ...PAIRED });
    let jobsStatus = 401;
    global.fetch = async (url) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/health') {
        return jsonResponse(200, { status: 'ok', version: '0.1.0' });
      }
      if (parsed.pathname === '/api/jobs') {
        return jsonResponse(jobsStatus, jobsStatus === 200 ? [{ status: 'queued' }] : { detail: 'rotated' });
      }
      return jsonResponse(404, { detail: 'Not Found' });
    };
    const { hubQueueBacklog } = loadClient();
    await expect(hubQueueBacklog(PAIRED)).rejects.toThrow(/HTTP 401/);
    // The cached session was dropped, so this call re-reads health and retries
    // the row list through the same session path rather than trusting the cache.
    jobsStatus = 200;
    await expect(hubQueueBacklog(PAIRED)).resolves.toBe(1);
  });

  test('unpaired or hub-off answers null without touching the network', async () => {
    global.chrome = makeChrome({});
    global.fetch = async () => {
      throw new Error('fetch must not run while unpaired');
    };
    const { hubQueueBacklog } = loadClient();
    await expect(hubQueueBacklog({})).resolves.toBeNull();
    await expect(hubQueueBacklog({ hubToken: TOKEN, useHub: false })).resolves.toBeNull();
  });
});

// --- what the gate's own numbers mean --------------------------------------
// MAX_WORKERS is 4 (hub/app.py:1025) and a queued row has ~6 min of token life,
// so the cap the crawler is held to is workers-plus-two = 6. These pin the two
// pure halves of that decision — the depth rule, and the accounting the operator
// actually reads in the popup and the JSONL row.
describe('gate decisions and gate accounting', () => {
  test('depth under the cap goes, at the cap waits, at the cap past the wait budget gives up', () => {
    const { hubGateDecision } = loadClient();
    expect(hubGateDecision(0, 6, 0, 1200000)).toBe('go');
    expect(hubGateDecision(5, 6, 0, 1200000)).toBe('go');
    expect(hubGateDecision(6, 6, 15000, 1200000)).toBe('wait');
    expect(hubGateDecision(44, 6, 15000, 1200000)).toBe('wait');
    expect(hubGateDecision(44, 6, 1200000, 1200000)).toBe('gave-up');
    // A full queue past the budget must still hand the URL over rather than hold
    // the crawl open forever, so 'gave-up' only wins once the clock says so.
    expect(hubGateDecision(44, 6, 1199999, 1200000)).toBe('wait');
  });

  test('an empty queue is a check, not a wait', () => {
    // Regression for live proof descend-2 (2026-12-14): 12 checks reported 12
    // waits against peak depth 0, because the counter keyed off elapsed time and
    // every check pays for one HTTP read of /api/jobs.
    const { hubGateRecord, hubGateAccount } = loadClient();
    const gate = hubGateRecord();
    hubGateAccount(gate, { polls: 1, depth: 0, deferred: false, gaveUp: false, ms: 165 });
    expect(gate).toEqual({
      checks: 1, polls: 1, waits: 0, ms: 165, peak: 0, gaveUp: 0, lastDepth: 0, cap: null
    });
  });

  test('one deferred check is one wait however many times it polled', () => {
    const { hubGateRecord, hubGateAccount } = loadClient();
    const gate = hubGateRecord();
    hubGateAccount(gate, { polls: 4, depth: 9, deferred: true, gaveUp: false, ms: 45120 });
    hubGateAccount(gate, { polls: 1, depth: 2, deferred: false, gaveUp: false, ms: 140 });
    expect(gate.checks).toBe(2);
    expect(gate.polls).toBe(5);
    expect(gate.waits).toBe(1);
    expect(gate.peak).toBe(9);
    expect(gate.lastDepth).toBe(2);
    expect(gate.ms).toBe(45260);
  });

  test('giving up is counted separately from waiting', () => {
    const { hubGateRecord, hubGateAccount } = loadClient();
    const gate = hubGateRecord();
    hubGateAccount(gate, { polls: 81, depth: 44, deferred: true, gaveUp: true, ms: 1200004 });
    expect(gate.waits).toBe(1);
    expect(gate.gaveUp).toBe(1);
    expect(gate.peak).toBe(44);
  });

  test('a gate record folds junk without throwing', () => {
    const { hubGateRecord, hubGateAccount } = loadClient();
    const gate = hubGateRecord();
    expect(hubGateAccount(gate, null)).toBe(gate);
    expect(hubGateAccount(null, { polls: 1 })).toBeNull();
    hubGateAccount(gate, { polls: 'x', depth: null, ms: undefined });
    expect(gate.checks).toBe(1);
    expect(gate.polls).toBe(0);
    expect(gate.ms).toBe(0);
    expect(gate.lastDepth).toBeNull();
  });
});
