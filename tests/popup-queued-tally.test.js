'use strict';

// RT-QUEUEDTALLY. The popup's header and its summary chips are the operator's answer to
// "what is the queue doing". With the hub switched on, every handed-off row carries
// status `hub-queued`, and that status belonged to no bucket at all: the header fell
// through to "Idle - N finished" and no chip counted the waiting URLs, which is how a
// 149-URL page queued against the hub read as finished work. `paused` rows disappeared
// the same way. These arms pin the buckets, the header precedence, and — the control —
// the untouched common case.

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

function element(tag) {
  const listeners = {};
  const node = {
    tag: tag || 'div',
    listeners,
    children: [],
    textContent: '',
    className: '',
    style: {},
    dataset: {},
    classList: { toggle: () => {} },
    addEventListener: (name, callback) => { listeners[name] = callback; },
    appendChild: (child) => { node.children.push(child); return child; },
    insertBefore: () => {},
    setAttribute: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null
  };
  return node;
}

// The chips are built into #downloadSummary, so the fake DOM has to keep appended
// children (the shared popup harness throws them away) and hand the same node back for
// the same selector — .status-text is a querySelector binding, not an id.
function loadPopup(downloads) {
  const ready = [];
  const elements = new Map();
  const queried = new Map();
  const document = {
    documentElement: { dataset: {} },
    body: element('body'),
    addEventListener: (name, callback) => {
      if (name === 'DOMContentLoaded') ready.push(callback);
    },
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    },
    querySelector: (selector) => {
      if (!queried.has(selector)) queried.set(selector, element());
      return queried.get(selector);
    },
    querySelectorAll: () => [],
    createElement: (tag) => element(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: text })
  };
  const chrome = {
    runtime: {
      getManifest: () => ({ version: '2.5.5' }),
      getURL: (name) => name,
      onMessage: { addListener: () => {} },
      sendMessage: async (message) => {
        if (message.action === 'getActiveDownloads' || message.action === 'getLibraryDownloads') {
          return { success: true, downloads };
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
  return { ready, elements, queried };
}

// "<strong>5</strong> queued" collapses to "5 queued" so an arm reads like the popup.
function chipLabels(bar) {
  return bar.children.map((chip) => {
    const strong = (chip.children.find(child => child.tag === 'strong') || {}).textContent;
    const label = (chip.children.find(child => child.nodeType === 3) || {}).textContent;
    return `${strong}${label}`;
  });
}

async function open(rows) {
  const { ready, elements, queried } = loadPopup(rows);
  await ready[0]();
  await new Promise(resolve => setImmediate(resolve));
  return { elements, queried };
}

const row = (id, status) => ({ id, status, url: `https://cdn.test/${id}.mp4` });

test('CONTROL: a plain local list keeps the old header and exactly three chips', async () => {
  const { elements, queried } = await open([
    row('a', 'downloading'),
    row('b', 'downloading'),
    row('c', 'complete'),
    row('d', 'failed')
  ]);
  expect(queried.get('.status-text').textContent).toBe('Active - 2 downloading');
  expect(chipLabels(elements.get('downloadSummary'))).toEqual(['2 active', '1 finished', '1 failed']);
  expect(elements.get('queueSummary').textContent).toBe('1 of 4 done · 2 running · 1 failed');
});

test('a hub-queued list reads as a queue, not as idle, and the waiting count is a chip', async () => {
  const rows = [row('q1', 'hub-queued'), row('q2', 'hub-queued'), row('q3', 'hub-queued'),
    row('q4', 'hub-queued'), row('q5', 'hub-queued'), row('d', 'complete')];
  const { elements, queried } = await open(rows);
  // Before RT-QUEUEDTALLY this read "Idle - 1 finished" with no chip for five waiting URLs.
  expect(queried.get('.status-text').textContent).toBe('Hub queue - 5 waiting');
  expect(chipLabels(elements.get('downloadSummary'))).toEqual(['0 active', '1 finished', '0 failed', '5 queued']);
  expect(elements.get('queueSummary').textContent).toBe('1 of 6 done · 5 on the hub');
});

test('queued rides onto the active header instead of replacing it', async () => {
  const { queried } = await open([
    row('a', 'downloading'),
    row('b', 'downloading'),
    row('q1', 'hub-queued'),
    row('q2', 'hub-queued'),
    row('q3', 'hub-queued')
  ]);
  expect(queried.get('.status-text').textContent).toBe('Active - 2 downloading · 3 queued');
});

test('outstanding hub work outranks a failure in the header, and the failure stays counted', async () => {
  const { elements, queried } = await open([
    row('q1', 'hub-queued'), row('q2', 'hub-queued'), row('q3', 'hub-queued'), row('q4', 'hub-queued'),
    row('f1', 'failed'), row('f2', 'cancelled')
  ]);
  expect(queried.get('.status-text').textContent).toBe('Hub queue - 4 waiting · 2 failed');
  expect(chipLabels(elements.get('downloadSummary'))).toContain('2 failed');
  expect(chipLabels(elements.get('downloadSummary'))).toContain('4 queued');
});

test('paused rows get a chip, and with nothing queued the header stays Idle', async () => {
  const { elements, queried } = await open([
    row('p1', 'paused'), row('p2', 'awaiting-session'), row('d', 'complete')
  ]);
  expect(chipLabels(elements.get('downloadSummary'))).toContain('2 paused');
  expect(chipLabels(elements.get('downloadSummary'))).not.toContain('0 queued');
  expect(queried.get('.status-text').textContent).toMatch(/^Idle - 1 finished/);
});
