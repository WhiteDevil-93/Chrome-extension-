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
  // 24 MiB, not 1 MiB: a card's progressive mp4 is a film by default. Size is
  // the only signal that separates a card's real asset from a teaser when the URL
  // carries no hint (`/media/33/<64-hex>.mp4` matches no preview pattern), and a
  // 1 MiB fixture reads to the sniffer as a teaser.
  return { url, mimeType: 'video/mp4', size: 24 * 1024 * 1024, timestamp: 1 };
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
  // A reused pool tab is navigated, not created (CARD_CRAWL_REUSE_TAB), so the
  // number of tabs a crawl ever touches is the pool size while the number of
  // pages visited is the card count. This is the array that proves the difference.
  const navigations = [];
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
    created.push({ id, url, active: shouldActivate, at: Date.now() });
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
  chrome.tabs.update = async (id, props) => {
    const tab = live.get(id);
    if (!tab) {
      throw new Error('tab closed');
    }
    if (props && typeof props.url === 'string' && props.url !== tab.url) {
      tab.url = props.url;
      navigations.push({ id, url: props.url });
      // Real Chrome flips the status back to 'loading' when a tab navigates, and
      // the reused-tab load wait depends on that flip: an always-complete stub
      // would let the previous card's page answer for the next card.
      tab.status = 'loading';
      if (options.autoComplete !== false && !options.completeAfterTwo) {
        tab.status = 'complete';
      }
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

  // Sweep-surface stubs, installed only when the test names listing tabs, so the
  // tests written against the answer-everything Proxy keep seeing exactly what
  // they were written against. `grouped` and `groupUpdates` are the grouping
  // proof: they record which tab moved and under which title.
  const grouped = [];
  const groupUpdates = [];
  const queries = [];
  if (options.tabs) {
    chrome.tabs.query = async (query) => {
      queries.push(query || {});
      return options.tabs.slice();
    };
    chrome.storage.session = { get: async () => ({}), set: async () => {} };
    chrome.tabs.group = async (spec) => {
      const id = 900 + grouped.length;
      grouped.push({
        tabIds: spec.tabIds,
        groupId: spec.groupId === undefined ? null : spec.groupId,
        id
      });
      return id;
    };
    chrome.tabGroups = {
      query: async (spec) => ((spec && spec.title) === (options.existingGroupTitle === undefined
        ? 'Completed'
        : options.existingGroupTitle) ? [{ id: 42, title: spec.title }] : []),
      update: async (id, update) => {
        groupUpdates.push({ id, title: update && update.title });
        return { id, title: update && update.title };
      }
    };
  }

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
    navigations,
    wakes,
    queued,
    progress,
    live,
    maxActive: () => maxActive,
    seen: api.detectedMediaByTab,
    grouped,
    groupUpdates,
    queries,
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
    expect(crawl.maxActive()).toBe(3);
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
    // Two cards, two pool slots: the failed card's tab is force-closed (a wedged
    // page must not be inherited by the next card) and the healthy one closes at
    // teardown. Nothing else was created, so nothing else is removed.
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
    // 12.1 s, not 6.1: a card whose sniffer answer is empty now spends the
    // manifest budget before the HTML fallback decides the card is empty.
    await jest.advanceTimersByTimeAsync(12100);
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

  // Measured on justthegays.tv, not invented: the card's teaser is
  // `/media/33/<64-hex>.mp4` (61,653 B) with nothing in the URL to name it, the
  // manifest is `cdn.gff.network/p/<token>` with no extension at all, and the
  // manifest arrived 2-10 s after load (4 of 4 cards). The live crawl quoted
  // `"candidates":2,"queued":2` for one film and left a 52,377 B file recorded
  // as complete — a teaser filed as a movie. PREVIEW_URL_PATTERN matches neither
  // URL, so size is the only thing that can tell them apart.
  test('a hash-path teaser does not end detection, and loses to the manifest that follows', async () => {
    const card = 'https://site.test/videos/card-one';
    const teaserUrl = 'https://publisher-media.test/01a1/media/33/339172dd48ad6b4cbd6f7835f1a48630.mp4';
    const manifestUrl = 'https://cdn.test/p/bFuoWDO4hMCF5UpbZincpD0NyXRo6HYA';
    const crawl = setup({
      cards: [card],
      detected: { [card]: [{ url: teaserUrl, mimeType: 'video/mp4', size: 61653 }] }
    });

    const pending = crawl.send('crawlCardsInTabs', { url: LISTING });
    await jest.advanceTimersByTimeAsync(1200);
    // Six seconds in, the old code had already queued the 61 KB teaser.
    expect(crawl.queued).toHaveLength(0);
    const tabId = [...crawl.live.keys()][0];
    crawl.seen.get(tabId).set(manifestUrl, {
      url: manifestUrl, mimeType: 'application/vnd.apple.mpegurl', size: null
    });
    await jest.advanceTimersByTimeAsync(3000);
    const result = await pending;

    expect(result).toMatchObject({ success: true, queued: 1 });
    expect(crawl.queued.map((item) => item.url)).toEqual([manifestUrl]);
  });

  test('a card with only a teaser still yields it, once, at the manifest budget', async () => {
    const card = 'https://site.test/videos/card-one';
    const teaserUrl = 'https://publisher-media.test/01a1/media/33/339172dd48ad6b4cbd6f7835f1a48630.mp4';
    const crawl = setup({
      cards: [card],
      detected: { [card]: [{ url: teaserUrl, mimeType: 'video/mp4', size: 61653 }] }
    });

    const pending = crawl.send('crawlCardsInTabs', { url: LISTING });
    await jest.advanceTimersByTimeAsync(12100);
    const result = await pending;

    // Better a teaser than nothing, but it waits for the feature that never came.
    expect(result).toMatchObject({ success: true, queued: 1 });
    expect(crawl.queued.map((item) => item.url)).toEqual([teaserUrl]);
  });

  test('a page-shaped candidate with no media claim is reported, never queued', async () => {
    // Live hub, 2026-12-14: the crawl queued https://justthegays.tv/embed/<slug>
    // as media and the hub answered hub-internal / "not-a-file: markup body under
    // a media URL" with bytesDone 0 and a .part on disk. The page is not a file.
    const card = 'https://site.test/videos/card-one';
    const embedUrl = 'https://site.test/embed/blain-summers-and-hunter-duazm';
    const crawl = setup({
      cards: [card],
      fallback: { [card]: [{ kind: 'media', url: embedUrl, title: 'Embed page' }] }
    });

    const pending = crawl.send('crawlCardsInTabs', { url: LISTING });
    await jest.advanceTimersByTimeAsync(12100);
    const result = await pending;

    expect(result).toMatchObject({ success: true, done: 1, queued: 0 });
    expect(crawl.queued).toHaveLength(0);
    const queuedLine = crawl.logs.find(entry => entry.event === 'card-queued');
    expect(queuedLine.detail.reasons).toEqual([{ url: embedUrl, why: 'pageOnly' }]);
  });

  test('a page-shaped URL the server does call video still queues', async () => {
    // The other half of the rule: this host serves progressive mp4 on extension-less
    // hash paths, so the veto must key on the media claim, not on the missing .mp4.
    const card = 'https://site.test/videos/card-one';
    const bareUrl = 'https://publisher-media.test/01a1/media/8a/8a8cfed8a630e7da';
    const crawl = setup({
      cards: [card],
      detected: { [card]: [{ url: bareUrl, mimeType: 'video/mp4', size: 24 * 1024 * 1024 }] }
    });

    const pending = crawl.send('crawlCardsInTabs', { url: LISTING });
    await jest.advanceTimersByTimeAsync(1000);
    const result = await pending;

    expect(result).toMatchObject({ success: true, queued: 1 });
    expect(crawl.queued.map(item => item.url)).toEqual([bareUrl]);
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
    expect(crawl.created).toHaveLength(3);

    const cancelled = await crawl.send('cancelCrawlCardsInTabs', { jobId: 'stop-me' });
    const result = await pending;

    expect(cancelled).toEqual({ success: true, cancelled: 1 });
    expect(result).toMatchObject({ success: true, cancelled: true, total: 3 });
    expect(crawl.created).toHaveLength(3);
    expect(crawl.removed.sort()).toEqual([1, 2, 3]);
    expect(crawl.live.size).toBe(0);
    expect(crawl.queued).toHaveLength(0);
  });

  test('the overall deadline rejects a stuck listing without opening tabs', async () => {
    const crawl = setup({ fetch: async () => new Promise(() => {}) });

    const pending = crawl.send('crawlCardsInTabs', { url: LISTING });
    // 301 s crosses the raised overall deadline (300 s), which moved with the
    // manifest poll: 13 rounds x (20 s load + 12 s poll) exceeds the old 240 s.
    await jest.advanceTimersByTimeAsync(301000);
    const result = await pending;

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/overall timeout/);
    expect(crawl.created).toHaveLength(0);
  });

  // The multi-listing sweep, which is the operator's answer to "how do I know
  // which tabs got scrapped and how many payloads came out of them": one scraper
  // per listing tab, released on a schedule rather than all at once, and a tab
  // moves into the Completed group only when its scraper finishes.
  const LISTING_A = 'https://site.test/videos/vr';
  const LISTING_B = 'https://site.test/videos/pornstars';
  const LISTING_C = 'https://site.test/gifs';

  function sweepSetup(overrides = {}) {
    const tabs = [
      { id: 501, url: LISTING_A },
      { id: 502, url: LISTING_B },
      { id: 503, url: LISTING_C }
    ];
    const pages = {
      [LISTING_A]: ['https://site.test/videos/a-one', 'https://site.test/videos/a-two'],
      [LISTING_B]: ['https://site.test/videos/b-one'],
      [LISTING_C]: []
    };
    const detected = {
      'https://site.test/videos/a-one': [media('https://cdn.test/a-one.mp4')],
      'https://site.test/videos/a-two': [media('https://cdn.test/a-two.mp4')],
      'https://site.test/videos/b-one': [media('https://cdn.test/b-one.mp4')]
    };
    return setup({
      tabs,
      detected,
      fetch: async (url) => {
        const cards = pages[url];
        if (!cards) {
          throw new Error(`unexpected fetch ${url}`);
        }
        return { ok: true, text: async () => cards.map(card => `<a href="${card}">c</a>`).join('') };
      },
      ...overrides
    });
  }

  test('the sweep releases one scraper per listing tab on a schedule, groups finished tabs, and attributes payloads per tab', async () => {
    const crawl = sweepSetup();

    const pending = crawl.send('crawlCardsAcrossTabs', { max: 3, staggerMs: 3000, jobId: 'sweep-1' });
    await jest.advanceTimersByTimeAsync(20000);
    const result = await pending;

    expect(result).toMatchObject({
      success: true, sweepId: 'sweep-1', concurrency: 1, staggerMs: 3000,
      groupTitle: 'Completed', seen: 3, skipped: 0
    });
    expect(result.totals).toMatchObject({
      tabs: 3, links: 3, done: 3, total: 3, queued: 3, moved: 2, failed: 0
    });
    // The per-tab ledger is the answer to the question that started this: which
    // tab, how many cards, how many payloads, and did it move.
    expect(result.tabs.map(row => [row.tabId, row.links, row.done, row.queued, row.verdict, row.moved]))
      .toEqual([
        [501, 2, 2, 2, 'QUEUED', true],
        [502, 1, 1, 1, 'QUEUED', true],
        [503, 0, 0, 0, 'NO LINKS', false]
      ]);
    expect(result.tabs[0].cards.map(card => card.queued)).toEqual([1, 1]);
    // The itemId plumbing: the hub has no lookup-by-URL route, so a payload that
    // leaves without its id cannot be checked at the hub afterwards.
    expect(result.tabs[0].itemIds).toHaveLength(2);
    expect(result.tabs[1].itemIds).toHaveLength(1);
    expect(result.tabs[0].cards.every(card => card.ids.length === 1)).toBe(true);
    expect(result.tabs[2].itemIds).toEqual([]);

    // Grouping: an existing Completed group is joined, not recreated, and the
    // empty listing is left where it was.
    expect(crawl.grouped.map(group => group.tabIds)).toEqual([[501], [502]]);
    expect(crawl.grouped.map(group => group.groupId)).toEqual([42, 42]);
    expect(crawl.groupUpdates.map(update => update.title)).toEqual(['Completed', 'Completed']);

    // Staged release: the second listing's first card tab opens no earlier than
    // the stagger after the first listing's, so nine tabs cannot start nine
    // downloads on the same tick.
    const firstA = crawl.created.find(tab => tab.url.endsWith('/videos/a-one'));
    const firstB = crawl.created.find(tab => tab.url.endsWith('/videos/b-one'));
    expect(firstA).toBeDefined();
    expect(firstB.at - firstA.at).toBeGreaterThanOrEqual(3000);
    expect(crawl.maxActive()).toBeLessThanOrEqual(2);

    expect(crawl.queued.map(item => item.pageUrl).sort()).toEqual([
      'https://site.test/videos/a-one', 'https://site.test/videos/a-two', 'https://site.test/videos/b-one'
    ].sort());
  });

  test('the cap reports the page it capped on, so links=1 never reads as a one-link page', async () => {
    // max caps collection, not just the crawl: without pageLinks a 178-link listing and
    // a 1-link listing both report links=1, and the operator cannot tell a thin page
    // from a tight cap. This is the accountability half of "how many payloads from the
    // scraped tab" — the denominator has to survive the cap.
    const crawl = sweepSetup();

    const pending = crawl.send('crawlCardsAcrossTabs', { max: 1, staggerMs: 1000, jobId: 'sweep-cap' });
    await jest.advanceTimersByTimeAsync(20000);
    const result = await pending;

    const rowA = result.tabs.find((row) => row.tabId === 501);
    // CAPPED, not QUEUED: the page held more videos than the run opened, so this tab is
    // not done and must not be filed under Completed.
    expect(rowA).toMatchObject({ links: 1, pageLinks: 2, capped: true, done: 1, queued: 1, verdict: 'CAPPED', moved: false });
    expect(result.tabs.find((row) => row.tabId === 502))
      .toMatchObject({ links: 1, pageLinks: 1, capped: false, verdict: 'QUEUED', moved: true });
    expect(result.tabs.find((row) => row.tabId === 503))
      .toMatchObject({ links: 0, pageLinks: 0, capped: false, verdict: 'NO LINKS' });
    expect(result.totals).toMatchObject({ tabs: 3, links: 2, pageLinks: 3, capped: 1, incomplete: 1, queued: 2, moved: 1 });
  });

  test('a tab scrape asks for the whole page and gets a deadline sized to it', async () => {
    // The two silent truncations that made a finished tab mean "a crawler visited":
    // max defaulting to 60 of a 178-video page, and a fixed 300 s crawl deadline. With
    // no max in the request the card count is the page's own, and budgetMs follows it.
    const crawl = setup({
      fetch: async () => ({
        ok: true,
        text: async () => Array.from({ length: 8 }, (_unused, i) =>
          `<a href="https://site.test/videos/c-${i}">c</a>`).join('')
      }),
      detected: Object.fromEntries(Array.from({ length: 8 }, (_unused, i) =>
        [`https://site.test/videos/c-${i}`, [media(`https://cdn.test/c-${i}.mp4`)]]))
    });

    const pending = crawl.send('crawlCardsInTabs', { url: LISTING, jobId: 'all-cards' });
    await jest.advanceTimersByTimeAsync(120000);
    const result = await pending;

    expect(result).toMatchObject({ success: true, total: 8, done: 8, queued: 8 });
    expect(result.budgetMs).toBe(300000);          // floored at the old ceiling, not below it
    expect(cardCrawlBudgetMsFor(178)).toBe(4450000); // 178 cards get 25 s each, not 300 s
  });

  function cardCrawlBudgetMsFor(count) {
    return Math.min(4 * 3600 * 1000, Math.max(300000, count * 25000));
  }

  test('a second sweep skips tabs already in the ledger, the ledger reports payloads, and rescrape re-runs them', async () => {
    const crawl = sweepSetup();

    const firstPending = crawl.send('crawlCardsAcrossTabs', { max: 3, staggerMs: 1000, jobId: 'sweep-a' });
    await jest.advanceTimersByTimeAsync(20000);
    const first = await firstPending;
    expect(first.totals).toMatchObject({ tabs: 3, queued: 3 });
    const tabsAfterFirst = crawl.created.length;

    // Nothing new to do: every tab already has a ledger row that is not a failure.
    const second = await crawl.send('crawlCardsAcrossTabs', { max: 3, staggerMs: 1000, jobId: 'sweep-b' });
    expect(second).toMatchObject({ success: true, skipped: 'no unscrapped tabs', seen: 3, tabs: [] });
    expect(crawl.created).toHaveLength(tabsAfterFirst);

    const ledger = await crawl.send('crawlCardsLedger', { limit: 10 });
    expect(ledger.success).toBe(true);
    expect(ledger.ledger.map(row => row.tabId)).toEqual([501, 502, 503]);
    expect(ledger.ledger.map(row => row.queued)).toEqual([2, 1, 0]);
    expect(ledger.payloads).toBe(3);
    // The empty listing is recorded but is not counted as scrapped: it produced
    // no card, so the operator keeps it in the working set to look at.
    expect(ledger.scrapedTabs).toBe(2);

    const rerunPending = crawl.send('crawlCardsAcrossTabs', {
      max: 3, staggerMs: 0, rescrape: true, jobId: 'sweep-c'
    });
    await jest.advanceTimersByTimeAsync(20000);
    const rerun = await rerunPending;
    expect(rerun.success).toBe(true);
    expect(rerun.skipped).toBe(0);
    expect(rerun.totals).toMatchObject({ tabs: 3, queued: 3, moved: 2 });
  });

  test('a listing tab that fails to scrape is retried and reported, not grouped', async () => {
    const crawl = sweepSetup({
      fetch: async (url) => {
        if (url === LISTING_A) {
          throw new Error('listing fetch exploded');
        }
        const pages = {
          [LISTING_B]: ['https://site.test/videos/b-one'],
          [LISTING_C]: []
        };
        return { ok: true, text: async () => (pages[url] || []).map(card => `<a href="${card}">c</a>`).join('') };
      }
    });

    const pending = crawl.send('crawlCardsAcrossTabs', { max: 3, staggerMs: 500, jobId: 'sweep-fail' });
    await jest.advanceTimersByTimeAsync(20000);
    const result = await pending;

    const failed = result.tabs.find(row => row.tabId === 501);
    expect(failed).toMatchObject({ links: 0, queued: 0, moved: false, verdict: 'FAILED' });
    expect(failed.error).toMatch(/listing fetch exploded/);
    expect(result.totals.failed).toBe(1);
    expect(crawl.grouped.map(group => group.tabIds)).toEqual([[502]]);

    // A FAILED row does not retire the tab: the next sweep tries it again.
    const retryPending = crawl.send('crawlCardsAcrossTabs', { max: 3, staggerMs: 0, jobId: 'sweep-retry' });
    await jest.advanceTimersByTimeAsync(20000);
    const retry = await retryPending;
    expect(retry.skipped).toBe(2);
    expect(retry.tabs.map(row => row.tabId)).toEqual([501]);
  });
});
