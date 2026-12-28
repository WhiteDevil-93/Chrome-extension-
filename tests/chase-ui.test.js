'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const source = [
  fs.readFileSync(path.join(ROOT, 'lib', 'drop-classes.js'), 'utf8'),
  fs.readFileSync(path.join(ROOT, 'popup.js'), 'utf8')
].join('\n');

function element(tag = 'div') {
  return {
    tagName: String(tag).toUpperCase(),
    className: '',
    textContent: '',
    innerHTML: '',
    title: '',
    hidden: false,
    dataset: {},
    style: {},
    children: [],
    listeners: {},
    classList: { toggle: () => {} },
    appendChild(child) { this.children.push(child); return child; },
    prepend(child) { this.children.unshift(child); return child; },
    addEventListener(name, callback) { this.listeners[name] = callback; },
    setAttribute(name, value) { this[name] = value; },
    removeAttribute(name) { delete this[name]; },
    querySelectorAll() { return []; }
  };
}

function flatten(root) {
  return [root, ...(root.children || []).flatMap(flatten)];
}

function boot() {
  const elements = new Map();
  const sent = [];
  const opened = [];
  let listener = null;
  const document = {
    addEventListener: () => {},
    createElement: tag => element(tag),
    getElementById: id => {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    },
    querySelector: () => element(),
    querySelectorAll: () => [],
    documentElement: { dataset: {}, style: { setProperty: () => {} } },
    body: element('body')
  };
  const sandbox = {
    document,
    console: { log: () => {}, warn: () => {}, error: () => {} },
    fetch: async () => ({ ok: false }),
    URL,
    setTimeout: callback => { if (typeof callback === 'function') callback(); return 1; },
    clearTimeout: () => {},
    chrome: {
      runtime: {
        getURL: name => name,
        getManifest: () => ({}),
        sendMessage: async message => { sent.push(message); return { success: true }; },
        onMessage: { addListener: callback => { listener = callback; } }
      },
      storage: {
        local: { get: async () => ({}), set: async () => {} },
        onChanged: { addListener: () => {} }
      },
      tabs: { create: async options => { opened.push(options); return { id: 99, ...options }; } }
    }
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(`${source}\n;globalThis.api = { updateDownloadRow, rowSignature, attachDownloadButtonListeners, setDownloadList: value => { downloadList = value; } };`, context);
  return { context, elements, sent, opened, listener: () => listener, api: context.api };
}

test('scope surfaces name all three modes and provide a per-tab chase line', () => {
  const html = fs.readFileSync(path.join(ROOT, 'popup.html'), 'utf8');
  expect(html).toContain('data-label="Download single video"');
  expect(html).toContain('data-label="Download tab + chase"');
  expect(html).toContain('data-label="Download all tabs + chase"');
  expect(html).toContain('Mode 1: only the explicitly selected item at best quality; no chase');
  expect(html).toContain('Mode 2: harvest this tab, then chase each qualifying video-detail link one hop');
  expect(html).toContain('Mode 3: Mode 2 on every open tab, including discarded tabs, with cross-tab dedupe');
  expect(html).toContain('id="chaseProgress"');
});

test('chase progress reports chasing x/y and full-video obtainable count', () => {
  const fx = boot();
  const progress = {
    action: 'chaseProgress',
    done: 2,
    total: 5,
    chasedYield: 1,
    deduped: 0,
    displayCount: 7,
    pageUrl: 'https://example.test/list',
    drops: { 'chase-load-failed': 1 },
    status: {
      progress: [{
        done: 2,
        total: 5,
        chasedYield: 1,
        deduped: 0,
        pageUrl: 'https://example.test/list',
        drops: { 'chase-load-failed': 1 }
      }]
    }
  };
  fx.listener()(progress);
  expect(fx.elements.get('chaseProgress').textContent).toContain('example.test: chasing 2/5 linked videos');
  expect(fx.elements.get('chaseProgress').textContent).toContain('chase-load-failed: 1');
  expect(fx.elements.get('chaseProgress').hidden).toBe(false);
  expect(fx.elements.get('detectedCount').textContent).toBe('7');
});

test('chased dead-end rows carry origin, quality, attribution and working actions', async () => {
  const fx = boot();
  const item = element();
  fx.api.updateDownloadRow(item, {
    id: 'chase-dead',
    status: 'failed',
    filename: 'dead-end.mp4',
    origin: 'chased',
    chaseDepth: 1,
    chaseUrl: 'https://example.test/watch?v=1000',
    dropClass: 'chase-load-failed',
    reason: 'chase-load-failed',
    quality: '1080p · 5000kbps',
    sourceTabIds: [1, 2],
    sourceTabs: [{ tabId: 1, pageUrl: 'https://a.test/list' }, { tabId: 2, pageUrl: 'https://b.test/list' }]
  });
  const nodes = flatten(item);
  const text = nodes.map(node => node.textContent || '').join(' ');
  expect(text).toContain('chased');
  expect(text).toContain('1080p · 5000kbps');
  expect(text).toContain('2 source tabs');
  expect(text).toContain('chase load failed');
  const retry = nodes.find(node => node.dataset.action === 'retryChase');
  const open = nodes.find(node => node.dataset.action === 'openLink');
  expect(retry.textContent).toBe('Retry chase');
  expect(open.textContent).toBe('Open link');
  expect(open.dataset.url).toBe('https://example.test/watch?v=1000');

  fx.api.setDownloadList({ querySelectorAll: () => [retry, open] });
  fx.api.attachDownloadButtonListeners();
  await retry.listeners.click();
  await open.listeners.click();
  expect(fx.sent).toContainEqual({ action: 'retryChase', downloadId: 'chase-dead' });
  expect(fx.opened).toContainEqual({ url: 'https://example.test/watch?v=1000', active: true });
});

test('chase settings expose the per-tab cap and bounded context pool', () => {
  const html = fs.readFileSync(path.join(ROOT, 'options.html'), 'utf8');
  expect(html).toContain('id="chaseCapPerTab"');
  expect(html).toContain('id="chasePoolSize"');
  expect(html).toContain('id="chaseCapPerTabValue">50');
  expect(html).toContain('id="chasePoolSizeValue">2');
});
