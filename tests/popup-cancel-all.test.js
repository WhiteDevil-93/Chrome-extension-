'use strict';

// Cancel-all is two-step on purpose: the first click arms the button with the
// live row count, the second spends it. These tests pin both halves and the
// availability predicate, so a future refactor cannot turn it into a single
// click that destroys a queue nobody reread.

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

function element() {
  const listeners = {};
  return {
    listeners,
    textContent: '',
    style: {},
    dataset: {},
    classList: { toggle: () => {} },
    addEventListener: (name, callback) => { listeners[name] = callback; },
    appendChild: () => {},
    insertBefore: () => {},
    setAttribute: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null
  };
}

function loadPopup(downloads, messages) {
  const ready = [];
  const elements = new Map();
  const document = {
    documentElement: { dataset: {} },
    body: element(),
    addEventListener: (name, callback) => {
      if (name === 'DOMContentLoaded') ready.push(callback);
    },
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    },
    querySelector: () => element(),
    querySelectorAll: () => [],
    createElement: () => element()
  };
  const chrome = {
    runtime: {
      getManifest: () => ({ version: '2.5.5' }),
      getURL: (name) => name,
      onMessage: { addListener: () => {} },
      sendMessage: async (message) => {
        messages.push(message.action);
        if (message.action === 'getActiveDownloads' || message.action === 'getLibraryDownloads') {
          return { success: true, downloads };
        }
        if (message.action === 'retryAllFailed') {
          const failed = downloads.filter(row => row.status === 'failed');
          for (const row of failed) {
            downloads.splice(downloads.indexOf(row), 1);
          }
          return { success: true, retried: failed.length, skipped: 0, errors: [] };
        }
        if (message.action === 'cancelAllDownloads') {
          const live = downloads.filter(row =>
            ['downloading', 'pending', 'paused', 'awaiting-session', 'awaiting-browser', 'hub-queued']
              .includes(row.status));
          for (const row of live) {
            const at = downloads.indexOf(row);
            downloads.splice(at, 1);
          }
          return { success: true, cancelled: live.length, ytDlpStopped: 0, errors: [] };
        }
        if (message.action === 'getDetectedMedia') {
          return { success: true, media: [] };
        }
        return { success: true, downloads: [], media: [] };
      }
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      onChanged: { addListener: () => {} }
    },
    tabs: { query: async () => [{ id: 1, url: 'https://feed.test', title: 'Feed' }] },
    downloads: { removeFile: async () => {} }
  };
  const sandbox = {
    document,
    chrome,
    window: { confirm: () => true },
    fetch: async () => ({ ok: false }),
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout: (fn) => { if (typeof fn === 'function') fn(); return 1; },
    clearTimeout: () => {},
    URL,
    Date
  };
  const source = [fs.readFileSync(path.join(__dirname, '..', 'lib', 'host-normalizer.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'drop-classes.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'media-kinds.js'), 'utf8')].join(String.fromCharCode(10));
  new vm.Script(source).runInContext(vm.createContext(sandbox));
  return { ready, elements };
}

const liveRows = () => ([
  { id: 'a', status: 'downloading', url: 'https://cdn.test/a.mp4' },
  { id: 'b', status: 'downloading', url: 'https://cdn.test/b.mp4' },
  { id: 'c', status: 'paused', url: 'https://cdn.test/c.mp4' },
  { id: 'd', status: 'complete', url: 'https://cdn.test/d.mp4', savedPath: 'C:/Media/d.mp4' },
  { id: 'e', status: 'failed', url: 'https://cdn.test/e.mp4', errorMessage: '404' }
]);

test('cancel-all arms on the first click and spends it on the second', async () => {
  const downloads = liveRows();
  const messages = [];
  const { ready, elements } = loadPopup(downloads, messages);
  await ready[0]();
  // Let the initial refresh settle so the availability sync has run.
  await new Promise(resolve => setImmediate(resolve));

  const button = elements.get('cancelAllButton');
  expect(button.disabled).toBe(false);

  await button.listeners.click();
  expect(messages).not.toContain('cancelAllDownloads');
  expect(button.textContent).toContain('Cancel all 3?');

  await button.listeners.click();
  expect(messages).toContain('cancelAllDownloads');
  expect(button.textContent).toBe('⏹ Cancel all');
  expect(elements.get('toast').textContent).toMatch(/Cancelled 3 downloads/);
  // The history rows survive: only the three live ones were spent.
  expect(downloads.map(row => row.id)).toEqual(['d', 'e']);
});

test('cancel-all stays disabled with nothing live', async () => {
  const downloads = [
    { id: 'd', status: 'complete', url: 'https://cdn.test/d.mp4', savedPath: 'C:/Media/d.mp4' },
    { id: 'e', status: 'failed', url: 'https://cdn.test/e.mp4' }
  ];
  const messages = [];
  const { ready, elements } = loadPopup(downloads, messages);
  await ready[0]();
  await new Promise(resolve => setImmediate(resolve));

  const button = elements.get('cancelAllButton');
  expect(button.disabled).toBe(true);
  await button.listeners.click();
  expect(messages).not.toContain('cancelAllDownloads');
});
test('the queue summary line reports the whole list, and hides with none', async () => {
  const downloads = liveRows();
  const messages = [];
  const { ready, elements } = loadPopup(downloads, messages);
  await ready[0]();
  await new Promise(resolve => setImmediate(resolve));

  const summary = elements.get('queueSummary');
  expect(summary.hidden).toBe(false);
  expect(summary.textContent).toBe('1 of 5 done · 2 running · 1 parked · 1 failed');

  const empty = [];
  const messages2 = [];
  const second = loadPopup(empty, messages2);
  await second.ready[0]();
  await new Promise(resolve => setImmediate(resolve));
  expect(second.elements.get('queueSummary').hidden).toBe(true);
});

test('retry-failed is one click and re-queues every failed row', async () => {
  const downloads = liveRows();
  const messages = [];
  const { ready, elements } = loadPopup(downloads, messages);
  await ready[0]();
  await new Promise(resolve => setImmediate(resolve));

  const button = elements.get('retryFailedButton');
  expect(button.disabled).toBe(false);
  await button.listeners.click();
  expect(messages).toContain('retryAllFailed');
  expect(elements.get('toast').textContent).toMatch(/Retried 1 failed download/);
  expect(button.disabled).toBe(true);
});

// RT-CANCELHUB. With the hub on, a handed-off row is `hub-queued`: not active, not
// paused, and named by neither half of the cancel-all predicate — so the button that
// exists to stop the whole list sat disabled over a hub queue of 149, and the worker's
// cancelAll filter would have stopped none of it either. Pause/Resume keeps the old
// statuses on purpose: the hub has no pause.
test('a hub-queued-only list still offers cancel-all and arms with the hub rows counted', async () => {
  const downloads = [
    { id: 'q1', status: 'hub-queued', url: 'https://cdn.test/q1.mp4' },
    { id: 'q2', status: 'hub-queued', url: 'https://cdn.test/q2.mp4' },
    { id: 'q3', status: 'hub-queued', url: 'https://cdn.test/q3.mp4' },
    { id: 'd', status: 'complete', url: 'https://cdn.test/d.mp4', savedPath: 'C:/Media/d.mp4' }
  ];
  const messages = [];
  const { ready, elements } = loadPopup(downloads, messages);
  await ready[0]();
  await new Promise(resolve => setImmediate(resolve));

  const button = elements.get('cancelAllButton');
  // Before RT-CANCELHUB this was disabled: 0 active, 0 paused, three rows waiting.
  expect(button.disabled).toBe(false);

  await button.listeners.click();
  expect(button.textContent).toContain('Cancel all 3?');
  await button.listeners.click();
  expect(messages).toContain('cancelAllDownloads');
  expect(elements.get('toast').textContent).toMatch(/Cancelled 3 downloads/);
  // History again survives: only the parked rows were spent.
  expect(downloads.map(row => row.id)).toEqual(['d']);
});

test('the popup names the same statuses as the worker it calls', () => {
  const popup = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
  const worker = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
  const listed = (src) => {
    // Both halves must hand back the SAME kind of thing: a capture group. A regex with no
    // group returns match[1] === undefined, which is how this arm first "failed" open.
    const match = /const CANCELLABLE_STATUSES = \[([^\]]*)\]/.exec(src) ||
      /\[('downloading'[^\]]*)\]/.exec(src);
    return match ? match[1] : '';
  };
  const normalise = (text) => (text || '').split(',').map((name) => name.trim().replace(/'/g, '')).filter(Boolean).sort();
  expect(normalise(listed(popup))).toEqual(normalise(listed(worker)));
});
