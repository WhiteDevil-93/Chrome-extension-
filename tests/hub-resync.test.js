'use strict';

// The SSE stream is the only way a hub-run row settles at the worker, and a
// stream that drops mid-batch misses terminal events: the rows it should have
// settled stay parked until something asks the hub what became of them.
// These pins cover the two resync channels the audit found missing (P4-1,
// P4-4): every stream open fires the caller's resync hook, and the hub's
// telemetry-gap mark is read instead of dropped.

const TOKEN = 'hub-test-token';

function makeChrome() {
  const store = { useHub: true, hubUrl: 'http://127.0.0.1:18821', hubNonce: 'good-nonce' };
  return {
    storage: {
      local: {
        get: async (keys) => {
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const key of list) {
            if (key in store) out[key] = store[key];
          }
          return out;
        },
        set: async (values) => { Object.assign(store, values); },
        remove: async (key) => { delete store[key]; }
      }
    }
  };
}

function hubFetch() {
  return async (url) => {
    const parsed = new URL(url);
    const json = (status, body) => ({
      status,
      ok: status >= 200 && status < 300,
      headers: { get: () => 'application/json' },
      json: async () => body
    });
    if (parsed.pathname === '/pair') return json(200, { token: TOKEN, port: Number(parsed.port) });
    if (parsed.pathname === '/health') return json(200, { status: 'ok', version: '0.1.0' });
    return json(404, { detail: 'Not Found' });
  };
}

// One FakeEventSource per open, so the test can fire lifecycle callbacks.
function eventSourceHarness() {
  const instances = [];
  global.EventSource = class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.closed = false;
      instances.push(this);
    }
    close() { this.closed = true; }
    emit(type, data) {
      if (type === 'open' && this.onopen) this.onopen();
      if (type === 'error' && this.onerror) this.onerror();
      if (type === 'message' && this.onmessage) this.onmessage({ data: JSON.stringify(data) });
    }
  };
  return instances;
}

function loadClient() {
  jest.resetModules();
  return require('../lib/hub-client.js');
}

describe('hub event stream resyncs when it (re)opens', () => {
  afterEach(() => {
    delete global.fetch;
    delete global.chrome;
    delete global.EventSource;
    jest.useRealTimers();
  });

  test('every stream open fires onReconnected, so a mid-batch drop resyncs parked rows', async () => {
    global.chrome = makeChrome();
    global.fetch = hubFetch();
    const instances = eventSourceHarness();

    const { hubConnectEvents, hubCloseEvents } = loadClient();
    const resyncs = [];
    await hubConnectEvents({ onReconnected: () => resyncs.push('first') });

    // The first open already counts: a hub that comes up after the worker did
    // still settles its rows on the first stream, not only after a drop.
    instances[0].emit('open');
    expect(resyncs).toEqual(['first']);

    // The field failure the audit pinned: the stream dies mid-batch, the
    // worker reconnects, and the rows that settled while it was down are
    // parked. The reopen must ask again — not wait for the next restart.
    instances[0].emit('error');
    await hubConnectEvents({ onReconnected: () => resyncs.push('reconnect') });
    expect(instances).toHaveLength(2);
    instances[1].emit('open');
    expect(resyncs).toEqual(['first', 'reconnect']);
    hubCloseEvents();
  });

  test('a throwing resync handler never breaks the stream', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    global.chrome = makeChrome();
    global.fetch = hubFetch();
    const instances = eventSourceHarness();

    const { hubConnectEvents, hubCloseEvents } = loadClient();
    await hubConnectEvents({
      onReconnected: () => { throw new Error('resync boom'); }
    });
    instances[0].emit('open');
    expect(warn.mock.calls.map(String).some((line) => line.includes('resync boom'))).toBe(true);
    hubCloseEvents();
    warn.mockRestore();
  });

  test('telemetry-gap reaches the caller with the seq, named in the log', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    global.chrome = makeChrome();
    global.fetch = hubFetch();
    const instances = eventSourceHarness();

    const { hubConnectEvents, hubCloseEvents } = loadClient();
    const gaps = [];
    const statuses = [];
    await hubConnectEvents({
      onStatus: (data) => statuses.push(data),
      onGap: (data) => gaps.push(data)
    });

    instances[0].emit('message', { type: 'telemetry-gap', seq: 77, from: 77, gap: true });
    expect(gaps).toEqual([{ type: 'telemetry-gap', seq: 77, from: 77, gap: true }]);
    expect(statuses).toHaveLength(0);
    const gapLines = warn.mock.calls.map(String).filter((line) => line.includes('dropped events'));
    expect(gapLines).toHaveLength(1);
    expect(gapLines[0]).toContain('77');

    // A status event still rides the same stream untouched.
    instances[0].emit('message', { type: 'status', itemId: 'item-1', state: 'complete' });
    expect(statuses).toHaveLength(1);
    hubCloseEvents();
    warn.mockRestore();
  });

  test('the worker wires the gap and reconnect hooks to the parked-row reconcile', () => {
    // The transport only helps if the worker answers it. connectHubEvents in
    // the bundle must pass onGap/onReconnected, and handleHubEventGap must
    // exist as the named path a gap lands on.
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
    expect(source).toMatch(/onGap: handleHubEventGap/);
    expect(source).toMatch(/onReconnected: \(\) => reconcileHubRows\(\)/);
    expect(source).toMatch(/function handleHubEventGap\(data\)/);
  });
});