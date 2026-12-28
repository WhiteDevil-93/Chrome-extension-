'use strict';

// RT-PANELQUEUEDRATE. paintProgress had one gate that still predated the hub-handoff row:
//
//   if (download.status !== 'downloading' && !(download.status === 'hub-queued' && tick)) { ...waiting... }
//
// A `queued` handoff row failed that gate, so it took the waiting branch and wrote
// WAITING_TEXT['queued'] || '' — and WAITING_TEXT had no `queued` key at all, so the row's rate
// slot rendered an EMPTY string. Measured pre-fix through the extracted painter: a queued row with
// a live tick (speed 2.1 MB/s, eta present) still read '' where a hub-queued row read
// "2.1 MB/s · 00:31 left". Bytes were moving and the panel said nothing.
//
// (The ticks themselves only began arriving at all after RT-HUBMERGEID 36ee744 resolved the
// handoff item id, which is why this gate went unnoticed: there was never a tick to reject.)
//
// House style: sidepanel.js is a browser script with no module boundary and jest here runs the node
// environment (no jsdom), so the painter is lifted out with the helpers it calls and executed
// against a fake `parts`, the way tests/popup-ytdlp-fallback.test.js lifts popup functions.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const js = fs.readFileSync(path.join(ROOT, 'sidepanel.js'), 'utf8');

function extractFn(source, name) {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`sidepanel.js: no function ${name}`);
  let depth = 0;
  let i = source.indexOf('{', start);
  const from = i;
  for (; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  return source.slice(start, from + (i - from) + 1);
}

function extractBlock(source, marker) {
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`sidepanel.js: no ${marker}`);
  let depth = 0;
  let i = source.indexOf('{', start);
  const from = i;
  for (; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  return `${source.slice(start, from + (i - from) + 1)};`;
}

// The painter, with only the module internals it actually touches.
function loadPainter() {
  const src = [
    'const ticks = new Map();',
    extractBlock(js, 'const WAITING_TEXT = {'),
    extractFn(js, 'formatBytes'),
    extractFn(js, 'percentOf'),
    extractFn(js, 'paintProgress'),
    'return { paintProgress, ticks, WAITING_TEXT };'
  ].join('\n');
  // eslint-disable-next-line no-new-func
  return new Function(src)();
}

const nodeStub = () => ({ textContent: '', style: {}, setAttribute() {} });
const partsStub = () => ({
  percent: nodeStub(), bar: nodeStub(), track: nodeStub(), bytes: nodeStub(), rate: nodeStub()
});

const statusList = (marker) => {
  const m = new RegExp(`${marker} \\[([^\\]]*)\\]`).exec(js) || new RegExp(`${marker} = \\[([^\\]]*)\\]`).exec(js);
  if (!m) throw new Error(`sidepanel.js: no ${marker} list`);
  return m[1].split(',').map((s) => s.trim().replace(/'/g, '')).filter(Boolean);
};

describe('a hub-handoff row shows its rate in the side panel (RT-PANELQUEUEDRATE)', () => {
  test('CONTROL: the painter runs and a plain downloading row behaves as before', () => {
    const { paintProgress, ticks } = loadPainter();
    const parts = partsStub();
    ticks.set('a', { progress: 40, bytesDone: 4096, totalBytes: 10240, speed: 2202009, eta: '00:31' });
    paintProgress({ download: { id: 'a', status: 'downloading' }, parts });
    expect(parts.percent.textContent).toBe('40%');
    expect(parts.bar.style.width).toBe('40.0%');
    expect(parts.bytes.textContent).toBe('4 KB / 10 KB');
    expect(parts.rate.textContent).toContain('2.1 MB/s');
    expect(parts.rate.textContent).toContain('00:31 left');
  });

  test('a queued handoff row with a live tick shows speed and ETA, not a blank', () => {
    const { paintProgress, ticks } = loadPainter();
    const parts = partsStub();
    ticks.set('h', { progress: 25, bytesDone: 512 * 1024, totalBytes: 2097152, speed: 2202009, eta: '00:31' });
    paintProgress({ download: { id: 'h', status: 'queued' }, parts });
    // Pre-fix this was '' — the waiting branch, with no WAITING_TEXT entry to fall back on.
    expect(parts.rate.textContent).toBe('2.1 MB/s · 00:31 left');
    expect(parts.percent.textContent).toBe('25%');
    expect(parts.bytes.textContent).toBe('512 KB / 2.0 MB');
  });

  test('a queued handoff row with no tick yet says who holds it', () => {
    const { paintProgress, WAITING_TEXT } = loadPainter();
    const parts = partsStub();
    paintProgress({ download: { id: 'q', status: 'queued' }, parts });
    expect(parts.rate.textContent).toBe('Queued on hub');
    // The popup's wording for the same lane, so the two views do not name one lane two ways.
    expect(WAITING_TEXT.queued).toBe(WAITING_TEXT['hub-queued']);
  });

  test('hub-queued behaviour is unchanged, with or without a tick', () => {
    const { paintProgress, ticks } = loadPainter();
    const withTick = partsStub();
    ticks.set('p', { progress: 10, speed: 1048576 });
    paintProgress({ download: { id: 'p', status: 'hub-queued' }, parts: withTick });
    expect(withTick.rate.textContent).toBe('1.0 MB/s');

    const noTick = partsStub();
    paintProgress({ download: { id: 'p2', status: 'hub-queued' }, parts: noTick });
    expect(noTick.rate.textContent).toBe('Queued on hub');
  });

  test('no live status can wait without a word: WAITING_TEXT covers the IN_PROGRESS list', () => {
    const { WAITING_TEXT } = loadPainter();
    const live = statusList('const IN_PROGRESS =').filter((s) => s !== 'downloading');
    const missing = live.filter((s) => !WAITING_TEXT[s]);
    // This is the drift guard: `queued` was the status that slipped through it.
    expect(missing).toEqual([]);
    expect(live).toContain('queued');
  });

  test('the gate is one hub-lane test, not a status pile-up', () => {
    expect(js).toMatch(/const parkedOnHub = download\.status === 'hub-queued' \|\| download\.status === 'queued';/);
    expect(js).toMatch(/if \(download\.status !== 'downloading' && !\(parkedOnHub && tick\)\) \{/);
    expect(js).not.toMatch(/!\(download\.status === 'hub-queued' && tick\)/);
  });
});


test('unknown totals render as unknown, not a fabricated zero percent', () => {
  const { paintProgress } = loadPainter();
  const parts = partsStub();
  const attributes = {};
  parts.track.setAttribute = (name, value) => { attributes[name] = value; };
  paintProgress({ download: { id: 'unknown', status: 'downloading' }, parts });
  expect(parts.percent.textContent).toBe('\u2014');
  expect(parts.bar.style.width).toBe('0%');
  expect(attributes['aria-valuenow']).toBe('unknown');
});

test('the row window says when older rows are outside it', () => {
  expect(js).toContain('Showing 40 of ${rows.length} rows; the rest are outside this window.');
});
