'use strict';

// The front door's face: the popup's "Videos on this page" panel. The worker
// side (detection, listing answer, lane tags) is pinned by
// tests/stream-sentinel-e2e.test.js and the hub side by
// hub/tests/test_front_door_e2e.py; this file pins the rendering and the
// click: the panel lists every stream the worker answered with, marks the
// DRM ones, and one Queue click sends exactly the download the naming cascade
// needs — the page title as the shared fallback and the tab URL as the
// referer — with zero further input.

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const PAGE = { id: 7, url: 'https://page.test/watch/x', title: 'Watch Page', active: true };
const PLAIN = { url: 'https://cdn.example/clip.mp4', type: 'mp4', drm: false, pageUrl: PAGE.url };
const DRM = { url: 'https://cdn.example/master.mpd', type: 'mpd', drm: true, pageUrl: PAGE.url };

function element(tag) {
  const listeners = {};
  const node = {
    tagName: tag || 'div',
    listeners,
    children: [],
    style: {},
    dataset: {},
    hidden: false,
    disabled: false,
    type: '',
    title: '',
    alt: '',
    loading: '',
    src: '',
    textContent: '',
    className: '',
    classList: {
      toggle: () => {},
      add: () => {},
      remove: () => {}
    },
    firstChild: null,
    addEventListener: (name, callback) => { listeners[name] = callback; },
    setAttribute: () => {},
    getAttribute: () => null,
    appendChild: (child) => {
      node.children.push(child);
      node.firstChild = node.children[0];
      return child;
    },
    prepend: (child) => {
      node.children.unshift(child);
      node.firstChild = node.children[0];
      return child;
    },
    append: (child) => {
      node.children.push(child);
      node.firstChild = node.children[0];
      return child;
    },
    remove: () => {},
    insertBefore: (child) => {
      node.children.unshift(child);
      node.firstChild = node.children[0];
      return child;
    },
    removeChild: (child) => {
      node.children = node.children.filter((c) => c !== child);
      node.firstChild = node.children[0] || null;
      return child;
    },
    querySelector: () => null,
    querySelectorAll: () => []
  };
  // `innerHTML = ''` is how the panel clears itself; the tracker has to see
  // the children go, or a re-render would stack rows.
  let inner = '';
  Object.defineProperty(node, 'innerHTML', {
    get: () => inner,
    set: (value) => {
      inner = String(value);
      if (inner === '') {
        node.children = [];
        node.firstChild = null;
      }
    }
  });
  return node;
}

function findButton(node) {
  if (node.tagName === 'button') return node;
  for (const child of node.children || []) {
    const found = findButton(child);
    if (found) return found;
  }
  return null;
}

function collectText(node) {
  return [node.textContent, ...(node.children || []).map(collectText)].join(' ');
}

function boot({ streams = [PLAIN, DRM], tab = PAGE } = {}) {
  const ready = [];
  const elements = new Map();
  const queued = [];
  const messageListeners = [];
  const document = {
    documentElement: { dataset: {} },
    body: element(),
    addEventListener: (name, callback) => { if (name === 'DOMContentLoaded') ready.push(callback); },
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    },
    querySelector: () => element(),
    querySelectorAll: () => [],
    createElement: (tag) => element(tag)
  };
  const chrome = {
    runtime: {
      getManifest: () => ({ version: '2.5.6' }),
      getURL: (name) => name,
      onMessage: { addListener: (fn) => { messageListeners.push(fn); } },
      sendMessage: async (message) => {
        if (message.action === 'getSentinelStreams') {
          return { success: true, streams };
        }
        if (message.action === 'download') {
          queued.push(message.downloadOptions);
          return { success: true, downloadId: `d${queued.length}` };
        }
        if (message.action === 'nativeStatus') {
          return { success: true, ytdlp: '2026.01.01', ffmpeg: true };
        }
        if (message.action === 'getDetectedMedia') {
          return { success: true, media: [] };
        }
        return { success: true, media: [], downloads: [] };
      }
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      onChanged: { addListener: () => {} }
    },
    tabs: {
      query: async () => [tab],
      sendMessage: async () => ({ success: true })
    },
    downloads: {}
  };
  const sandbox = {
    document,
    chrome,
    window: { confirm: () => true, close: () => {} },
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
  const context = vm.createContext(sandbox);
  new vm.Script(source).runInContext(context);
  return { ready, elements, queued, messageListeners, sandbox: context };
}

async function drain(fn) {
  await fn();
  for (let i = 0; i < 12; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('the panel lists every detected stream with its type and the DRM mark', async () => {
  const { ready, elements } = boot();
  await drain(() => ready[0]());

  const section = elements.get('sentinelSection');
  const list = elements.get('sentinelList');
  const count = elements.get('sentinelCount');
  expect(section.hidden).toBe(false);
  expect(count.textContent).toBe('2');
  expect(list.children).toHaveLength(2);

  const plainRow = list.children[0];
  const drmRow = list.children[1];
  expect(collectText(plainRow)).toContain('.mp4');
  expect(collectText(plainRow)).toContain('clip.mp4');
  expect(collectText(plainRow)).not.toContain('DRM');
  expect(collectText(drmRow)).toContain('.mpd');
  expect(collectText(drmRow)).toContain('master.mpd');
  expect(collectText(drmRow)).toContain('DRM');
});

test('one Queue click sends the page title and the referer, no other input', async () => {
  const { ready, elements, queued } = boot();
  await drain(() => ready[0]());

  const list = elements.get('sentinelList');
  const drmRow = list.children[1];
  const button = findButton(drmRow);
  expect(button).toBeTruthy();
  expect(button.textContent).toBe('Queue');

  await drain(() => button.listeners.click());

  expect(queued).toHaveLength(1);
  const options = queued[0];
  expect(options.url).toBe(DRM.url);
  // Smart naming: the page title rides as the shared fallback name and the
  // tab URL as the referer; the sentinel row carries no title of its own.
  expect(options.sharedFallbackTitle).toBe('Watch Page');
  expect(options.pageUrl).toBe(PAGE.url);
  expect(options.title).toBeNull();
  expect(options.kind).toBe('video');
  expect(options.scan).toBe(false);
  expect(options.uniqueSuffix).toBe(true);
  // The row says what happened.
  expect(button.textContent).toBe('Queued');
  expect(button.disabled).toBe(true);
});

test('an empty page keeps the panel quiet', async () => {
  const { ready, elements } = boot({ streams: [] });
  await drain(() => ready[0]());

  const list = elements.get('sentinelList');
  const count = elements.get('sentinelCount');
  const section = elements.get('sentinelSection');
  // One voice for "nothing here": the Detected section's own empty state is
  // the message that speaks. The sentinel hides instead of stacking a second,
  // near-identical empty state ~90px below it; a stream arriving re-shows it.
  expect(section.hidden).toBe(true);
  expect(count.textContent).toBe('');
  expect(list.children).toHaveLength(0);
});

test('the awaiting-session row names the site to sign in to', () => {
  const { sandbox } = boot();
  const row = sandbox.renderDownloadRow({
    id: 'd1',
    url: 'https://pmvhaven.test/video/x',
    status: 'awaiting-session',
    filename: 'Watch Page.mp4',
    progress: 0,
    bytesDone: 0,
    totalBytes: 0
  });
  const text = collectText(row);
  expect(text).toContain('Awaiting session');
  expect(text).toContain('sign in to pmvhaven.test');
  expect(text).toContain('starts on its own');
});

test('the worker push repaints the panel while it is open', async () => {
  // The stub answers from this exact array; mutating it is how "the worker
  // saw one more stream" reaches the panel under the same boot.
  const current = [PLAIN];
  const { ready, elements, messageListeners } = boot({ streams: current });
  await drain(() => ready[0]());

  const list = elements.get('sentinelList');
  expect(list.children).toHaveLength(1);

  current.push(DRM);
  for (const listener of messageListeners) {
    listener({ action: 'sentinelUpdated', tabId: PAGE.id });
  }
  await drain(async () => {});

  expect(list.children).toHaveLength(2);
  expect(collectText(list.children[1])).toContain('DRM');
});