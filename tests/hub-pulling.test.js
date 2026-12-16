'use strict';

// RT-PULLING. A row the hub handed off keeps the status the extension stamped at handoff
// ('queued' / 'hub-queued') for its whole life, so the panel cannot tell a row waiting for a
// worker slot from a row a worker is pulling right now. Measured before the fix:
// reconcileHubRows returned { checked, settled } only — the hub's own non-terminal state
// ('connecting' | 'downloading' | 'resuming' per hub/hub/protocol.py ItemState) arrived in the
// same events the reconcile pass already fetched and was thrown away unless it was terminal.
// So a queue being pulled at width 4 drew "Active 0" (the Active tile sums only the local
// 'downloading' status, sidepanel.js renderSummary) while bytes were moving.
//
// The fix counts the in-flight rows where the events are already in hand and hands the number
// to the pill, which already states hub facts; no new request, no new tile.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const background = read('background.js');
const panel = read('sidepanel.js');

function extract(name) {
  const start = background.indexOf(`async function ${name}(`);
  if (start < 0) throw new Error(`${name} not found in background.js`);
  // The outer brace is the only one at column 0 inside this span.
  const end = background.indexOf('\n}', start);
  if (end < 0) throw new Error(`${name} has no closing brace at column 0`);
  return background.slice(start, end + 2);
}

function build(stubs) {
  const deps = {
    downloadEngine: { storage: { getAllDownloads: async () => stubs.rows || [] } },
    chrome: { storage: { local: { get: async () => stubs.settings === undefined ? { useHub: true } : stubs.settings } } },
    hubItemStates: async (ids) => { stubs.asked = ids; return stubs.events === undefined ? [] : stubs.events; },
    settleHubDownload: async (id) => { (stubs.settledIds = stubs.settledIds || []).push(id); },
    handleHubStatusUpdate: async (event) => { (stubs.handled = stubs.handled || []).push(event.state); }
  };
  const names = Object.keys(deps);
  const factory = new Function(...names, `${extract('reconcileHubRows')}; return reconcileHubRows;`);
  const reconcile = factory(...names.map((n) => deps[n]));
  return { reconcile, deps };
}

const parkedRows = [
  { id: 1, status: 'hub-queued', hubJobId: 'job-1' },
  { id: 2, status: 'queued', hubHandoffItem: 'item-hand-2' },
  { id: 3, status: 'queued', hubHandoffItem: 'item-hand-3' },
  { id: 4, status: 'queued', hubHandoffItem: 'item-hand-4' }
];

const ev = (itemId, state) => ({ itemId, state });

describe('RT-PULLING control: the lift is real and the empty path answers the whole shape', () => {
  test('reconcileHubRows lifts and runs against stubs', async () => {
    const { reconcile, deps } = build({ rows: parkedRows });
    expect(typeof reconcile).toBe('function');
    const result = await reconcile();
    // A stranger function, or a stub that never got called, cannot produce checked === 4.
    expect(result.checked).toBe(4);
    expect(deps.chrome).toBeTruthy();
  });

  test('the hub ids asked for are the parked rows own ids, handoff included', async () => {
    const stubs = { rows: parkedRows, events: [] };
    const { reconcile } = build(stubs);
    await reconcile();
    expect(stubs.asked).toEqual(['item-1', 'item-hand-2', 'item-hand-3', 'item-hand-4']);
  });

  test('nothing parked answers the full shape, pulling included', async () => {
    const { reconcile } = build({ rows: [] });
    expect(await reconcile()).toEqual({ checked: 0, settled: 0, pulling: 0 });
  });
});

describe('RT-PULLING: the hub state decides waiting vs pulling', () => {
  test('a pulled row is counted, a waiting row is not, a terminal row settles', async () => {
    const { reconcile } = build({
      rows: parkedRows,
      events: [ev('item-1', 'downloading'), ev('item-hand-2', 'queued'), ev('item-hand-3', 'complete')]
      // item-hand-4 has no event: the unknown-row path must settle it, not call it pulling.
    });
    const result = await reconcile();
    expect(result.checked).toBe(4);
    expect(result.pulling).toBe(1);
    expect(result.settled).toBe(2);
  });

  test('connecting and resuming are pulling too — the hub took the row either way', async () => {
    const { reconcile } = build({
      rows: parkedRows.slice(0, 2),
      events: [ev('item-1', 'connecting'), ev('item-hand-2', 'resuming')]
    });
    expect((await reconcile()).pulling).toBe(2);
  });

  test('a queue that is entirely waiting reports pulling 0, not undefined', async () => {
    const { reconcile } = build({
      rows: parkedRows.slice(0, 2),
      events: [ev('item-1', 'queued'), ev('item-hand-2', 'queued')]
    });
    const result = await reconcile();
    expect(result.pulling).toBe(0);
    expect(result.settled).toBe(0);
  });

  test('hub unreachable still answers a number — the panel may not have to guess', async () => {
    const { reconcile } = build({ rows: parkedRows, events: null });
    const result = await reconcile();
    expect(result.reason).toBe('hub-unreachable');
    expect(typeof result.pulling).toBe('number');
    expect(result.pulling).toBe(0);
  });

  test('hub off still answers a number', async () => {
    const { reconcile } = build({ rows: parkedRows, settings: { useHub: false } });
    const result = await reconcile();
    expect(result.reason).toBe('hub-off');
    expect(result.pulling).toBe(0);
  });

  test('a paused row is not pulling — the hub did not take a slot', async () => {
    const { reconcile } = build({ rows: parkedRows.slice(0, 1), events: [ev('item-1', 'paused')] });
    expect((await reconcile()).pulling).toBe(0);
  });
});

describe('RT-PULLING: the panel names the lane instead of inventing a tile', () => {
  test('renderHub reads pulling as a number and only paints it above zero', () => {
    const render = /function renderHub\(useHub, reconcile\) \{[\s\S]*?\n\}/.exec(panel);
    expect(render).not.toBeNull();
    expect(render[0]).toMatch(/const pulling = reconcile && typeof reconcile\.pulling === 'number' \? reconcile\.pulling : 0;/);
    expect(render[0]).toMatch(/if \(useHub && pulling > 0\) \{\s*\n\s*text = `\$\{text\} · \$\{pulling\} pulling`;/);
    expect(render[0]).toMatch(/being pulled now/);
  });

  test('the Active tile still sums only the local downloading status', () => {
    // If the fix had been made by moving statuses between tiles, this is where it would show.
    expect(panel).toMatch(/getElementById\('countActive'\)\.textContent = sum\('downloading'\);/);
  });
});
