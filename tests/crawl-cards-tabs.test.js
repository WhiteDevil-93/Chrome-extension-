'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const LISTING = 'https://site.test/videos/vr';

// M-78: an answer-everything Proxy lets an unstubbed collaborator pass a test
// by returning something plausible. These method names are the ones where a
// silent answer hides a wiring bug, so they must be explicitly stubbed; every
// other name keeps answering as before.
const MUST_STUB = new Set([
  'download', 'sendMessage', 'executeScript', 'insertCSS', 'getURL', 'fetch'
]);

function deepStub(name) {
  const cache = deepStub.cache;
  if (cache.has(name)) {
    return cache.get(name);
  }
  const stub = new Proxy(function () {}, {
    get(target, key) {
      if (key === 'then') {
        return undefined;
      }
      if (Object.prototype.hasOwnProperty.call(target, key)) {
        return target[key];
      }
      if (typeof key === 'string' && MUST_STUB.has(key)) {
        throw new Error(
          `unstubbed collaborator ${name}.${key}: stub it explicitly so the test ` +
          'fails when the wiring is wrong (M-78)');
      }
      return typeof key === 'string' ? deepStub(`${name}.${key}`) : undefined;
    },
    set(target, key, value) {
      target[key] = value;
      return true;
    },
    apply() {
      return [];
    },
    construct() {
      return {};
    }
  });
  cache.set(name, stub);
  return stub;
}
deepStub.cache = new Map();

function media(url) {
  return { url, mimeType: 'video/mp4', size: 1024 * 1024, timestamp: 1 };
}

function setup(options = {}) {
  const cards = options.cards || [
    'https://site.test/videos/card-one',
    'https://site.test/videos/card-two',
    'https://site.test/videos/card-three'
  ];
  const detected = options.detected || {};
  const fallback = options.fallback || {};
  const chrome = deepStub(`crawl-chrome-${Math.random()}`);
  // M-78: getURL is a wiring surface — an answer-everything stub would hand
  // back a nested stub where the worker expects a string URL.
  const runtimeStub = chrome.runtime;
  runtimeStub.getURL = (p) => 'chrome-extension://test/' + String(p).replace(/^\/+/, '');
  runtimeStub.getManifest = () => ({ version: '0.0.0', permissions: [] });
  const created = [];
  const removed = [];
  const wakes = [];
  const queued = [];
  const progress = [];
  const logs = [];
  const live = new Map();
  let active = 0;
  let maxActive = 0;

  chrome.runtime.sendMessage = async (message) => {
    progress.push(message);
    return { success: true };
  };
  // The diagnostic events leave through the native port, so the port has to be a
  // recorder here: without one getNativePort() throws on `[]` and every logNativeEvent
  // call dies in its catch, which is what the sandbox used to do. The reply keeps the
  // Tor SOCKS probe from parking on a ping nobody answers.
  let portListener = null;
  chrome.runtime.connectNative = () => ({
    postMessage: (message) => {
      if (message.action === 'logEvent') {
        logs.push(message);
      }
      if (portListener && message.requestId) {
        portListener({ ...message, success: true, socks: null });
      }
    },
    onMessage: { addListener: (fn) => { portListener = fn; } },
    onDisconnect: { addListener: () => {} }
  });
  chrome.tabs.create = async ({ url, active: shouldActivate }) => {
    const id = created.length + 1;
    const tab = { id, url, status: options.autoComplete === false ? 'loading' : 'loading' };
    created.push({ id, url, active: shouldActivate });
    live.set(id, tab);
    active += 1;
    maxActive = Math.max(maxActive, active);
    if (options.completeAfterTwo && created.length === 2) {
      for (const open of live.values()) {
        open.status = 'complete';
      }
    } else if (options.autoComplete !== false && (!options.completeAfterTwo || created.length > 2)) {
      tab.status = 'complete';
    }
    return { ...tab };
  };
  chrome.tabs.get = async (id) => {
    const tab = live.get(id);
    if (!tab) {
      throw new Error('tab closed');
    }
    if ((options.failGetFor || []).includes(tab.url)) {
      throw new Error('tab inspection failed');
    }
    return { ...tab };
  };
  chrome.tabs.sendMessage = async (id, message) => {
    const tab = live.get(id);
    wakes.push({ id, action: message.action });
    const found = tab && detected[tab.url];
    if (found) {
      api.detectedMediaByTab.set(id, new Map(found.map(item => [item.url, item])));
    }
    return { success: true, started: found ? 1 : 0 };
  };
  chrome.tabs.remove = async (id) => {
    if (live.delete(id)) {
      active -= 1;
      removed.push(id);
    }
  };

  const fetch = options.fetch || (async (url) => {
    if (url !== LISTING) {
      throw new Error(`unexpected fetch ${url}`);
    }
    const html = cards.map(card => `<a href="${card}">card</a>`).join('');
    return { ok: true, text: async () => html };
  });
  const sandbox = {
    console: { log: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    setTimeout: (...args) => {
      const timer = setTimeout(...args);
      if (timer && typeof timer.unref === 'function') timer.unref();
      return timer;
    },
    clearTimeout,
    setInterval,
    clearInterval,
    crypto: webcrypto,
    URL,
    Date,
    Blob,
    TextDecoder,
    // Chrome exposes AbortController to service workers from Chrome 15; a bare
    // vm context does not, so the sandbox has to hand Node's copy in.
    AbortController,
    atob,
    btoa,
    fetch,
    chrome,
    indexedDB: deepStub('crawl-idb')
  };
  const source = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
  const script = new vm.Script(`${source}\n;({ handleMessage, downloadEngine, detectedMediaByTab, videoScraper });`);
  const api = script.runInContext(vm.createContext(sandbox));
  api.downloadEngine.addToQueue = async (item) => {
    queued.push(item);
    return `queued-${queued.length}`;
  };
  api.videoScraper.scrapeVideoPage = async (url) => fallback[url] || [];

  const send = (action, payload = {}) => new Promise(resolve => {
    api.handleMessage({ action, ...payload }, null, resolve);
  });
  return {
    send,
    created,
    removed,
    wakes,
    queued,
    progress,
    live,
    maxActive: () => maxActive,
    seen: api.detectedMediaByTab,
    logs
  };
}

describe('worker-driven card tabs', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    // Drop pending fake timers. Real VM timers are unref'd at injection, so the
    // run-summary flush no longer keeps the Node process alive after teardown.
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  test('the action canonically dedupes cards, stays same-origin, and honors max', async () => {
    const first = 'https://site.test/videos/card-one?token=one';
    const second = 'https://site.test/videos/card-two';
    const crawl = setup({
      cards: [
        first,
        'https://site.test/videos/card-one?token=two',
        'https://other.test/videos/not-ours',
        second,
        'https://site.test/videos/card-three'
      ],
      detected: {
        [first]: [media('https://cdn.test/one.mp4')],
        [second]: [media('https://cdn.test/two.mp4')]
      }
    });

    const result = await crawl.send('crawlCardsInTabs', { url: LISTING, max: 2, jobId: 'dedupe' });

    expect(crawl.queued.map(item => item.url)).toEqual(['https://cdn.test/one.mp4', 'https://cdn.test/two.mp4']);
    expect(result).toMatchObject({ success: true, total: 2, done: 2, queued: 2 });
    expect(crawl.created.map(tab => tab.url)).toEqual([first, second]);
    expect(crawl.created.every(tab => tab.active === false)).toBe(true);
  });

  test('a card crawl leaves one diagnostic line per stage', async () => {
    // Every logNativeEvent waits on the native port, whose first post is gated by the
    // Tor SOCKS probe; that probe counts wall-clock timeouts, so under fake timers it
    // never notices the reply and no stage line is ever recorded. This test keeps the real
    // clock for that reason alone.
    jest.useRealTimers();
    const first = 'https://site.test/videos/card-one';
    const crawl = setup({
      cards: [first, 'https://site.test/videos/card-two'],
      detected: { [first]: [media('https://cdn.test/one.mp4')] }
    });

    await crawl.send('crawlCardsInTabs', { url: LISTING, max: 1, jobId: 'diagnostics' });
    for (let hop = 0; hop < 40; hop += 1) {
      await Promise.resolve();
    }

    expect(crawl.logs.map(entry => entry.event)).toEqual([
      'card-links', 'card-page', 'card-wake', 'card-media', 'card-queued'
    ]);
    expect(crawl.logs[0].detail).toMatchObject({
      pageUrl: LISTING, links: 2, total: 1, omitted: 0, sample: [first]
    });
    expect(crawl.logs[1].detail).toMatchObject({ pageUrl: first, requested: first, tab: 1 });
    expect(crawl.logs[4].detail).toMatchObject({
      pageUrl: first, candidates: 1, queued: 1, rejected: 0, ids: ['queued-1']
    });
  });

  test('links the page committed to are crawled without a listing fetch', async () => {
    // The static fetch is a dead end for a site that draws its cards with a click,
    // so the anchors the popup read from the rendered page have to be enough on
    // their own: this fetch stub fails the test the moment it is consulted.
    jest.useRealTimers();
    const first = 'https://site.test/videos/card-one';
    const second = 'https://site.test/videos/card-two';
    const crawl = setup({
      cards: ['never', 'reached'],
      fetch: async (url) => {
        throw new Error(`listing fetch ran for ${url}`);
      },
      detected: {
        [first]: [media('https://cdn.test/one.mp4')],
        [second]: [media('https://cdn.test/two.mp4')]
      }
    });

    const result = await crawl.send('crawlCardsInTabs', {
      url: 'https://site.test/videos/vr',
      links: ['/videos/vr', '/videos/card-one', 'https://other.test/videos/not-ours', '/videos/card-two#t', '/videos/card-one?token=later'],
      max: 2,
      jobId: 'dom-links'
    });
    for (let hop = 0; hop < 40; hop += 1) {
      await Promise.resolve();
    }

    expect(crawl.created.map(tab => tab.url)).toEqual([first, second]);
    expect(result).toMatchObject({ success: true, total: 2, done: 2, queued: 2 });
    expect(crawl.queued.map((item) => item.url)).toEqual(['https://cdn.test/one.mp4', 'https://cdn.test/two.mp4']);
    expect(crawl.logs[0]).toMatchObject({
      event: 'card-links',
      detail: { pageUrl: 'https://site.test/videos/vr', via: 'dom', links: 5, total: 2 }
    });
  });

  test('an empty DOM answer falls back to the static fetch', async () => {
    jest.useRealTimers();
    const first = 'https://site.test/videos/card-one';
    const crawl = setup({
      cards: [first],
      detected: { [first]: [media('https://cdn.test/one.mp4')] }
    });

    await crawl.send('crawlCardsInTabs', { url: LISTING, links: [], max: 1, jobId: 'fetch-fallback' });
    for (let hop = 0; hop < 40; hop += 1) {
      await Promise.resolve();
    }

    expect(crawl.logs[0]).toMatchObject({
      event: 'card-links',
      detail: { pageUrl: LISTING, via: 'fetch', links: 1 }
    });
    expect(crawl.queued.map((item) => item.url)).toEqual(['https://cdn.test/one.mp4']);
  });

  test('the pool never exceeds two and every tab closes on success', async () => {
    const detected = Object.fromEntries([
      'https://site.test/videos/card-one',
      'https://site.test/videos/card-two',
      'https://site.test/videos/card-three'
    ].map((url, index) => [url, [media(`https://cdn.test/${index}.mp4`)]]));
    const crawl = setup({ detected, completeAfterTwo: true });

    const pending = crawl.send('crawlCardsInTabs', { url: LISTING, jobId: 'pool' });
    await jest.advanceTimersByTimeAsync(100);
    const result = await pending;

    expect(result.success).toBe(true);
    expect(crawl.maxActive()).toBe(2);
    expect(crawl.created).toHaveLength(3);
    expect(crawl.removed.sort()).toEqual([1, 2, 3]);
    expect(crawl.live.size).toBe(0);
    expect(crawl.wakes.every(call => call.action === 'wakeForSniff')).toBe(true);
    expect(crawl.queued.every(item => /^https:\/\/site\.test\/videos\//.test(item.pageUrl))).toBe(true);
    expect(crawl.progress.at(-1)).toMatchObject({
      action: 'crawlCardsProgress', done: 3, total: 3, queued: 3
    });
  });

  test('a tab failure closes it and does not stop the next card', async () => {
    const first = 'https://site.test/videos/card-one';
    const second = 'https://site.test/videos/card-two';
    const crawl = setup({
      cards: [first, second],
      failGetFor: [first],
      detected: { [second]: [media('https://cdn.test/two.mp4')] }
    });

    const result = await crawl.send('crawlCardsInTabs', { url: LISTING });

    expect(result).toMatchObject({ success: true, done: 2, queued: 1 });
    expect(crawl.removed.sort()).toEqual([1, 2]);
    expect(crawl.queued[0].pageUrl).toBe(second);
  });

  test('an empty detection result uses HTML fallback and an empty card continues', async () => {
    const first = 'https://site.test/videos/card-one';
    const second = 'https://site.test/videos/card-two';
    const crawl = setup({
      cards: [first, second],
      fallback: {
        [second]: [{ kind: 'media', url: 'https://cdn.test/fallback.mp4', title: 'Fallback' }]
      }
    });

    const pending = crawl.send('crawlCardsInTabs', { url: LISTING });
    await jest.advanceTimersByTimeAsync(6100);
    expect(crawl.live.size).toBe(0);
    const result = await pending;

    expect(result).toMatchObject({ success: true, done: 2, total: 2, queued: 1 });
    expect(crawl.queued).toHaveLength(1);
    expect(crawl.queued[0]).toMatchObject({
      url: 'https://cdn.test/fallback.mp4',
      pageUrl: second
    });
    expect(crawl.live.size).toBe(0);
  });

  test('a preview does not end detection; the manifest that follows wins', async () => {
    const card = 'https://site.test/videos/card-one';
    const crawl = setup({
      cards: [card],
      // The sniffer reports the card's preview immediately, as a real player does.
      detected: {
        [card]: [{ url: 'https://cdn.test/preview/big-720-abc.mp4', mimeType: 'video/mp4', size: null }]
      }
    });

    const pending = crawl.send('crawlCardsInTabs', { url: LISTING });
    await jest.advanceTimersByTimeAsync(1200);
    const tabId = [...crawl.live.keys()][0];
    const real = crawl.seen.get(tabId);
    real.set('https://cdn.test/master.m3u8', {
      url: 'https://cdn.test/master.m3u8', mimeType: 'application/vnd.apple.mpegurl', size: 1200
    });
    real.set('https://cdn.test/preview/big-720-abc.mp4', {
      url: 'https://cdn.test/preview/big-720-abc.mp4', mimeType: 'video/mp4', size: 900 * 1024
    });

    await jest.advanceTimersByTimeAsync(3000);
    const result = await pending;

    expect(result).toMatchObject({ success: true, queued: 1 });
    expect(crawl.queued.map((item) => item.url)).toEqual(['https://cdn.test/master.m3u8']);
  });

  test('a card with only a preview still yields it once the window expires', async () => {
    const card = 'https://site.test/videos/card-one';
    const crawl = setup({
      cards: [card],
      detected: { [card]: [{ url: 'https://cdn.test/preview/big-720-abc.mp4', mimeType: 'video/mp4', size: null }] }
    });

    const pending = crawl.send('crawlCardsInTabs', { url: LISTING });
    await jest.advanceTimersByTimeAsync(6100);
    const result = await pending;

    expect(result).toMatchObject({ success: true, queued: 1 });
    expect(crawl.queued.map((item) => item.url)).toEqual(['https://cdn.test/preview/big-720-abc.mp4']);
    expect(crawl.live.size).toBe(0);
  });

  test('load timeout closes the tab and returns a completed empty card', async () => {
    const crawl = setup({ cards: ['https://site.test/videos/card-one'], autoComplete: false });

    const pending = crawl.send('crawlCardsInTabs', { url: LISTING });
    await jest.advanceTimersByTimeAsync(20100);
    expect(crawl.live.size).toBe(0);
    const result = await pending;

    expect(result).toMatchObject({ success: true, done: 1, queued: 0 });
    expect(crawl.removed).toEqual([1]);
    expect(crawl.live.size).toBe(0);
  });

  test('cancellation drains the pool, closes open tabs, and stops new tabs', async () => {
    const crawl = setup({ autoComplete: false });

    const pending = crawl.send('crawlCardsInTabs', { url: LISTING, jobId: 'stop-me' });
    await jest.advanceTimersByTimeAsync(0);
    expect(crawl.created).toHaveLength(2);

    const cancelled = await crawl.send('cancelCrawlCardsInTabs', { jobId: 'stop-me' });
    const result = await pending;

    expect(cancelled).toEqual({ success: true, cancelled: 1 });
    expect(result).toMatchObject({ success: true, cancelled: true, total: 3 });
    expect(crawl.created).toHaveLength(2);
    expect(crawl.removed.sort()).toEqual([1, 2]);
    expect(crawl.live.size).toBe(0);
    expect(crawl.queued).toHaveLength(0);
  });

  test('the overall deadline rejects a stuck listing without opening tabs', async () => {
    const crawl = setup({ fetch: async () => new Promise(() => {}) });

    const pending = crawl.send('crawlCardsInTabs', { url: LISTING });
    await jest.advanceTimersByTimeAsync(241000);
    const result = await pending;

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/overall timeout/);
    expect(crawl.created).toHaveLength(0);
  });
});
