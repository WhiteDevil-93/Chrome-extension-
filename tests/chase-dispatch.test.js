'use strict';

const fs = require('fs');
const path = require('path');
const classifier = require('../lib/chase-classifier.js');
const naming = require('../lib/media-naming.js');
const { selectBestVariant, learnContentMainPoster, contentMainMediaFor } = require('../lib/content-purity.js');
const runtime = require('../lib/msg-chase.js');

function boot() {
  const tabs = new Map();
  const events = [];
  let nextId = 500;
  let active = 0;
  let maximum = 0;
  const freshFor = new Map();
  const posterFor = new Map();

  global.chaseContexts = new Map();
  global.learnContentMainPoster = learnContentMainPoster;
  global.contentMainMediaFor = contentMainMediaFor;
  global.suppressPageDialogs = async () => true;
  global.planScraping = () => [];
  global.getDetectedMediaForTab = () => [];
  global.getDetectedMediaForTabLegacy = () => [];
  global.noteScrapeFailure = () => {};
  global.isSegmentMedia = () => false;
  global.looksLikePageUrl = naming.looksLikePageUrl;
  global.isManifestMedia = item => /\.(?:m3u8|mpd)(?:[?#]|$)/i.test(item.url || '') ||
    /mpegurl|dash\+xml/i.test(item.mimeType || '');
  global.pickBestCandidate = items => selectBestVariant(items);
  global.discoverQualityVariants = async url => ({ best: url });
  global.rememberDownloadKey = async (key, status, meta) => events.push({ name: 'remember', key, status, meta });
  global.forgetDownloadKey = async key => events.push({ name: 'forget', key });
  global.notePageReScrape = pageUrl => events.push({ name: 'rescrape', pageUrl });
  global.redactUrl = value => value;
  global.logNativeEvent = () => {};
  global.funnelStage = () => {};
  global.funnelItem = () => {};
  global.safeSendMessage = () => {};
  global.reportRunStart = () => {};
  global.captureSiteAuth = async () => {};
  global.isImageMedia = naming.isImageMedia;
  global.classifyMedia = () => 'video';
  global.loadAdapters = async () => ({});
  global.downloadEngine = {
    updateDownloadIgnoreMissing: async (id, patch) => events.push({ name: 'update', id, patch })
  };
  global.chrome = {
    storage: { local: { get: async () => ({}) } },
    scripting: {
      executeScript: async options => {
        if (options.files) return [];
        const tab = tabs.get(options.target.tabId);
        if (options.func === classifier.collectChasePageData) {
          const freshUrl = freshFor.get(tab.url);
          const posterUrl = posterFor.get(tab.url);
          const media = [];
          if (posterUrl) {
            media.push({ url: posterUrl, metadata: { mainMedia: true }, thumbnail: posterUrl });
          }
          if (freshUrl) {
            media.push({
              url: freshUrl,
              mimeType: 'application/vnd.apple.mpegurl',
              metadata: { mainMedia: true, figcaption: 'Dispatch title' },
              thumbnail: 'https://cdn.test/poster.jpg'
            });
          }
          return [{
            result: {
              href: tab.url,
              links: [],
              media,
              pageMetadata: { title: 'Shared site title' }
            }
          }];
        }
        if (options.func === classifier.settleChasePageInPage) return [{ result: { settled: true } }];
        return [];
      }
    },
    tabs: {
      create: async ({ url }) => {
        const id = nextId++;
        const tab = { id, url, status: 'complete', discarded: false };
        tabs.set(id, tab);
        active += 1;
        maximum = Math.max(maximum, active);
        events.push({ name: 'create', id, url });
        return tab;
      },
      get: async id => {
        const tab = tabs.get(id);
        if (!tab) throw new Error(`missing tab ${id}`);
        return tab;
      },
      remove: async id => {
        tabs.delete(id);
        active = Math.max(0, active - 1);
        events.push({ name: 'remove', id });
      },
      sendMessage: async () => ({ success: true })
    }
  };

  return {
    events,
    freshFor,
    posterFor,
    maximum: () => maximum,
    active: () => active
  };
}

function task(url, freshUrl, id = 'task') {
  const previousUrl = freshUrl.replace('key=fresh', 'key=old');
  return {
    id,
    url: previousUrl,
    chaseDepth: 1,
    chaseUrl: url,
    canonicalKey: previousUrl,
    assetKey: 'stable-asset',
    pageUrl: url,
    runId: 'run-dispatch',
    sourceTabs: [{ tabId: 42, pageUrl: 'https://example.test/list' }],
    sourceTabIds: [42]
  };
}

afterEach(() => {
  runtime.setChasePoolLimit(2);
});

test('dispatch mints a fresh URL, preserves asset identity and closes the context', async () => {
  const fx = boot();
  const detail = 'https://example.test/watch?v=1000';
  const fresh = 'https://cdn.test/video.mp4?key=fresh';
  fx.freshFor.set(detail, fresh);
  fx.posterFor.set(detail, 'https://cdn.test/thumb-card.jpg');
  const download = task(detail, fresh);

  await runtime.mintChaseUrlAtDispatch(download);

  expect(download.url).toBe(fresh);
  expect(download.canonicalKey).toBe(fresh);
  expect(download.assetKey).toBe('stable-asset');
  expect(download.tabId).toBe(42);
  expect(download.dispatchFresh).toBe(true);
  expect(download.mimeType).toBe('application/vnd.apple.mpegurl');
  expect(download.resolvedFromPage).toBe(true);
  expect(fx.active()).toBe(0);
  expect(fx.events.some(event => event.name === 'remove')).toBe(true);
  expect(fx.events.some(event => event.name === 'remember' && event.key === fresh)).toBe(true);
  expect(fx.events.some(event => event.name === 'forget' && event.key === download.canonicalKey.replace('fresh', 'old'))).toBe(true);
  expect(fx.events.some(event => event.name === 'rescrape' && event.pageUrl === detail)).toBe(true);
});

test('an image-only destination is chase-no-video-found, never a poster download', async () => {
  const fx = boot();
  const detail = 'https://example.test/watch?v=1001';
  fx.posterFor.set(detail, 'https://cdn.test/thumb-card.jpg');
  const download = task(detail, 'https://cdn.test/thumb-card.jpg', 'image-only');

  await expect(runtime.mintChaseUrlAtDispatch(download)).rejects.toThrow('chase-no-video-found');
  expect(fx.active()).toBe(0);
  expect(download.dispatchFresh).not.toBe(true);
});

test('three simultaneous dispatch mints never exceed the global pool of two', async () => {
  const fx = boot();
  runtime.setChasePoolLimit(2);
  const downloads = [1000, 1001, 1002].map(id => {
    const detail = `https://example.test/watch?v=${id}`;
    const fresh = `https://cdn.test/${id}/video.mp4?key=fresh`;
    fx.freshFor.set(detail, fresh);
    return task(detail, fresh, `task-${id}`);
  });

  await Promise.all(downloads.map(download => runtime.mintChaseUrlAtDispatch(download)));

  expect(fx.maximum()).toBe(2);
  expect(fx.active()).toBe(0);
  expect(downloads.every(download => download.dispatchFresh === true)).toBe(true);
});

test('the pool releases a waiter only when a slot closes', async () => {
  boot();
  runtime.setChasePoolLimit(2);
  await runtime.acquireChaseContext();
  await runtime.acquireChaseContext();
  let acquired = false;
  const waiting = runtime.acquireChaseContext().then(() => { acquired = true; });
  await Promise.resolve();
  expect(acquired).toBe(false);
  runtime.releaseChaseContext();
  await waiting;
  expect(acquired).toBe(true);
  runtime.releaseChaseContext();
  runtime.releaseChaseContext();
});

test('startDownload mints before choosing the hub or browser lane', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
  const start = source.indexOf('async startDownload(downloadTask)');
  const mint = source.indexOf('await mintChaseUrlAtDispatch(downloadTask)', start);
  const hub = source.indexOf('const hubResult = await downloadViaHub(downloadTask)', mint);
  expect(start).toBeGreaterThan(-1);
  expect(mint).toBeGreaterThan(start);
  expect(hub).toBeGreaterThan(mint);
});
