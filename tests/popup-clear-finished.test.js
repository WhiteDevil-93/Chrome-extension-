'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

function element() {
  const listeners = {};
  return {
    listeners,
    style: {},
    dataset: {},
    classList: { toggle: () => {} },
    addEventListener: (name, callback) => { listeners[name] = callback; },
    appendChild: () => {},
    setAttribute: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null
  };
}

test('Clear all finished clears the full history without a modal or file deletion', async () => {
  const ready = [];
  const elements = new Map();
  const actions = [];
  const confirmations = [];
  let fileDeletes = 0;
  let activeDownloads = Array.from({ length: 12 }, (_, index) => ({
    id: `done-${index}`,
    status: 'complete'
  }));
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
      getManifest: () => ({ version: '2.1.10' }),
      getURL: (name) => name,
      onMessage: { addListener: () => {} },
      sendMessage: async (message) => {
        actions.push(message.action);
        if (message.action === 'getActiveDownloads') {
          return { success: true, downloads: activeDownloads };
        }
        if (message.action === 'getLibraryDownloads') {
          return { success: true, downloads: activeDownloads };
        }
        if (message.action === 'clearFinishedDownloads') {
          activeDownloads = [];
          return { success: true, count: 12 };
        }
        if (message.action === 'getDetectedMedia') {
          return { success: true, media: [] };
        }
        return { success: false };
      }
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      onChanged: { addListener: () => {} }
    },
    tabs: {
      query: async () => [{ id: 1, url: 'https://feed.test', title: 'Feed' }]
    },
    downloads: {
      removeFile: async () => { fileDeletes++; }
    }
  };
  const sandbox = {
    document,
    chrome,
    window: { confirm: (message) => { confirmations.push(message); return true; } },
    fetch: async () => ({ ok: false }),
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout: () => 1,
    clearTimeout: () => {},
    URL,
    Date
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
  new vm.Script(source).runInContext(vm.createContext(sandbox));

  await ready[0]();
  await elements.get('clearFinishedButton').listeners.click();

  expect(confirmations).toHaveLength(0);
  expect(actions).toContain('getLibraryDownloads');
  expect(actions).toContain('clearFinishedDownloads');
  expect(fileDeletes).toBe(0);
  expect(elements.get('clearFinishedButton').disabled).toBe(true);
  expect(elements.get('autoScrollFeedToggle').checked).toBe(false);
});

test('GIFs this tab queues all 100 WebP items from a GIF listing', async () => {
  const ready = [];
  const elements = new Map();
  const downloads = [];
  const pageUrl = 'https://www.sex.com/en/gifs?search=example';
  const items = [
    { url: 'https://staticp2.sxccdn.com/_next/static/media/flame.2a3e547c.webp', alt: 'premium icon' },
    { url: 'https://staticp2.sxccdn.com/_next/static/media/en.c6aad4ac.webp', alt: 'en flag' },
    ...Array.from({ length: 100 }, (_, index) => ({
      url: `https://imagex1.sx.cdn.live/images/${20000000 + index}.webp?width=300`,
      alt: `GIF item ${index}`
    }))
  ];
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
      getManifest: () => ({ version: '2.1.18' }),
      getURL: (name) => name,
      onMessage: { addListener: () => {} },
      sendMessage: async (message) => {
        if (message.action === 'download') {
          downloads.push(message.downloadOptions);
          return { success: true, downloadId: `download-${downloads.length}` };
        }
        if (message.action === 'fetchArticle') return { success: false };
        return { success: true, downloads: [], media: [] };
      }
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      onChanged: { addListener: () => {} }
    },
    tabs: {
      query: async () => [{ id: 1, url: pageUrl, title: 'GIF listing' }],
      sendMessage: async () => ({ items })
    },
    downloads: { removeFile: async () => {} }
  };
  const sandbox = {
    document,
    chrome,
    window: { confirm: () => true },
    fetch: async () => ({ ok: false }),
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout: () => 1,
    clearTimeout: () => {},
    URL,
    Date
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
  new vm.Script(source).runInContext(vm.createContext(sandbox));
  await ready[0]();
  const button = element();
  button.dataset = { kind: 'gif', scope: 'tab' };

  await elements.get('mediaGrid').listeners.click({ target: { closest: () => button } });
  for (let i = 0; i < 5 && downloads.length < 100; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }

  expect(downloads).toHaveLength(100);
  expect(new Set(downloads.map(item => item.url)).size).toBe(100);
  expect(downloads.every(item => item.pageUrl === pageUrl)).toBe(true);
});
