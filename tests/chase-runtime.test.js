'use strict';

const classifier = require('../lib/chase-classifier.js');
const { selectBestVariant } = require('../lib/content-purity.js');
const naming = require('../lib/media-naming.js');
const runtime = require('../lib/msg-chase.js');
const { DROP_CLASSES } = require('../lib/drop-classes.js');

function boot() {
  const tabs = new Map();
  const mediaByTab = new Map();
  const dataByTab = new Map();
  const records = [];
  const events = [];
  const progress = [];
  const funnel = [];
  const settings = {};
  let nextTab = 100;
  let nextDownload = 1;
  let activeContexts = 0;
  let maxContexts = 0;

  const addTab = (id, url, extra = {}) => {
    const tab = { id, url, title: url, status: 'complete', discarded: false, ...extra };
    tabs.set(id, tab);
    return tab;
  };
  const source = (id, path, extra = {}) => addTab(id, `https://example.test/${path}`, extra);
  const putMedia = (tabId, items) => mediaByTab.set(tabId, items);
  const putData = (tabId, data) => dataByTab.set(tabId, {
    links: [], media: [], pageMetadata: {}, ...data
  });
  const media = (url, extra = {}) => ({ url, kind: 'video', mimeType: 'video/mp4', ...extra });

  global.chaseContexts = new Map();
  global.planScraping = ({ tabId, pageUrl }) => [
    { method: 'harvest', tabId },
    { method: 'scrape', tabId, pageUrl },
    { method: 'sniff', tabId }
  ];
  global.scrapeByMethod = async () => [];
  global.getDetectedMediaForTab = tabId => mediaByTab.get(tabId) || [];
  global.noteScrapeFailure = () => {};
  global.suppressPageDialogs = async () => true;
  global.isSegmentMedia = () => false;
  global.looksLikePageUrl = naming.looksLikePageUrl;
  global.isManifestMedia = item => /\.(?:m3u8|mpd)(?:[?#]|$)/i.test(item.url || '') ||
    /mpegurl|dash\+xml/i.test(item.mimeType || '');
  global.pickBestCandidate = items => selectBestVariant(items);
  global.discoverQualityVariants = async url => ({ best: url });
  global.funnelStage = (pageUrl, stage, count) => funnel.push({ type: 'stage', pageUrl, stage, count });
  global.funnelItem = (pageUrl, item, stage, reason) => funnel.push({ type: 'item', pageUrl, item, stage, reason });
  global.redactUrl = value => value;
  global.logNativeEvent = (name, detail) => events.push({ name, detail });
  global.safeSendMessage = message => progress.push(message);
  global.reportRunStart = () => {};
  global.captureSiteAuth = async () => {};
  global.isImageMedia = naming.isImageMedia;
  global.classifyMedia = () => 'video';
  global.loadAdapters = async () => ({});

  global.downloadEngine = {
    storage: {
      createDownload: async () => `d${nextDownload++}`,
      updateDownload: async (id, patch) => {
        const index = records.findIndex(record => record.id === id);
        if (index >= 0) records[index] = { ...records[index], ...patch };
        else records.push({ id, ...patch });
      },
      getAllDownloads: async () => records.slice(),
      deleteDownload: async id => {
        const index = records.findIndex(record => record.id === id);
        if (index >= 0) records.splice(index, 1);
      }
    },
    deleteDownload: async id => {
      const index = records.findIndex(record => record.id === id);
      if (index >= 0) records.splice(index, 1);
    },
    addToQueue: async options => {
      const id = `d${nextDownload++}`;
      records.push({
        id,
        status: 'pending',
        canonicalKey: options.url,
        assetKey: null,
        qualityEvents: [],
        ...options
      });
      events.push({ name: 'queue', detail: { id, url: options.url } });
      return id;
    }
  };

  global.chrome = {
    storage: {
      local: {
        get: async keys => {
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.filter(key => key in settings).map(key => [key, settings[key]]));
        },
        set: async values => Object.assign(settings, values)
      }
    },
    scripting: {
      executeScript: async options => {
        if (options.files) return [];
        const tabId = options.target.tabId;
        if (options.func === classifier.collectChasePageData) {
          return [{ result: dataByTab.get(tabId) || { links: [], media: [], pageMetadata: {} } }];
        }
        if (options.func === classifier.settleChasePageInPage) return [{ result: { settled: true } }];
        if (options.func === classifier.peekChasePageInPage) return [{ result: { ok: true, ogType: 'video' } }];
        return [];
      }
    },
    tabs: {
      query: async filter => {
        const all = [...tabs.values()].filter(tab => tab.id < 100);
        return filter && filter.active ? all.slice(0, 1) : all;
      },
      get: async id => {
        const tab = tabs.get(id);
        if (!tab) throw new Error(`missing tab ${id}`);
        return tab;
      },
      reload: async id => {
        events.push({ name: 'reload', detail: { id } });
        tabs.get(id).discarded = false;
      },
      create: async ({ url }) => {
        const id = nextTab++;
        addTab(id, url);
        activeContexts += 1;
        maxContexts = Math.max(maxContexts, activeContexts);
        events.push({ name: 'create', detail: { id, url } });
        return tabs.get(id);
      },
      remove: async id => {
        events.push({ name: 'remove', detail: { id } });
        tabs.delete(id);
        activeContexts = Math.max(0, activeContexts - 1);
      },
      sendMessage: async () => ({ success: true })
    }
  };

  return {
    tabs, mediaByTab, dataByTab, records, events, progress, funnel, settings,
    addTab, source, putMedia, putData, media,
    maxContexts: () => maxContexts,
    activeContexts: () => activeContexts
  };
}

async function call(handler, request) {
  let answer;
  await handler(request, value => { answer = value; }, {});
  return answer;
}

test('Mode 3 revives discarded tabs, bounds the pool, dedupes across tabs and closes every context', async () => {
  const fx = boot();
  fx.source(1, 'list/a');
  fx.source(2, 'list/b');
  fx.source(3, 'list/discarded', { discarded: true });
  const shared = 'https://example.test/watch?v=1000';
  const other = 'https://example.test/watch?v=1001';
  for (const id of [1, 2]) {
    fx.putData(id, {
      links: [{ url: shared, hasMediaThumb: true }, ...(id === 1 ? [{ url: other, hasMediaThumb: true }] : [])],
      pageMetadata: { title: 'Listing' }
    });
    fx.putMedia(id, [fx.media(`https://cdn.test/direct-${id}.mp4`, { pageUrl: `https://example.test/list/${id}` })]);
  }
  fx.putData(3, { links: [], pageMetadata: { title: 'Empty' } });
  fx.putMedia(3, []);

  // Destination ids are allocated from 100. Map their harvest by URL instead
  // of by id so the fixture stays independent of pool scheduling.
  const originalCreate = chrome.tabs.create;
  chrome.tabs.create = async options => {
    const tab = await originalCreate(options);
    const id = tab.id;
    const videoId = new URL(tab.url).searchParams.get('v');
    fx.putMedia(id, [fx.media(`https://cdn.test/${videoId}/full.m3u8`, {
      pageUrl: tab.url,
      mimeType: 'application/vnd.apple.mpegurl',
      metadata: { figcaption: `Destination ${videoId}` }
    })]);
    fx.putData(id, {
      media: [{ url: `https://cdn.test/${videoId}/full.m3u8`, metadata: { figcaption: `Destination ${videoId}` } }],
      pageMetadata: { title: 'Shared site title', ogTitle: 'Shared site title' }
    });
    return tab;
  };

  const result = await call(runtime.handleMsgDownloadScope, { scope: 'tabs', kind: 'video' });
  expect(result.success).toBe(true);
  expect(result.mode).toBe(3);
  expect(result.tabs).toBe(3);
  expect(result.chased).toBe(3);
  expect(result.chasedYield).toBe(2);
  expect(result.chasedQueued).toBe(2);
  expect(result.deduped).toBeGreaterThanOrEqual(1);
  expect(result.managedTabs).toBe(0);
  expect(result.displayCount).toBe(4);
  expect(fx.maxContexts()).toBe(2);
  expect(fx.activeContexts()).toBe(0);
  expect(fx.events.filter(event => event.name === 'reload').map(event => event.detail.id)).toEqual([3]);
  expect(fx.events.filter(event => event.name === 'remove').map(event => event.detail.id).sort()).toEqual([100, 101]);
  expect(fx.events.filter(event => event.name === 'remove').some(event => [1, 2, 3].includes(event.detail.id))).toBe(false);

  const chased = fx.records.filter(record => record.origin === 'chased' && record.status === 'pending');
  expect(chased).toHaveLength(2);
  const sharedRecord = chased.find(record => record.chaseUrl === shared);
  expect(sharedRecord.sourceTabIds.sort()).toEqual([1, 2]);
  expect(sharedRecord.title).toContain('Destination 1000');
  for (const event of fx.events.filter(event => event.name === 'create')) {
    const queueIndex = fx.events.findIndex(candidate => candidate.name === 'queue' && candidate.detail.url.includes(new URL(event.detail.url).searchParams.get('v')));
    const removeIndex = fx.events.findIndex(candidate => candidate.name === 'remove' && candidate.detail.id === event.detail.id);
    expect(queueIndex).toBeGreaterThan(-1);
    expect(queueIndex).toBeLessThan(removeIndex);
  }
  expect(progressLength(fx.progress)).toBeGreaterThan(0);
});

function progressLength(progress) {
  return progress.filter(message => message.action === 'chaseProgress').length;
}

test('harvest keeps the requested page links when a popunder navigates during settling', async () => {
  const fx = boot();
  const tab = fx.source(1, 'category/youngtwink');
  const early = {
    links: [{ url: 'https://example.test/video/one', hasMediaThumb: true }],
    media: [], pageMetadata: { title: 'Category' }, href: tab.url
  };
  const late = {
    links: [{ url: 'https://example.test/playlists', hasMediaThumb: true }],
    media: [], pageMetadata: { title: 'Popunder' }, href: 'https://example.test/playlists'
  };
  let reads = 0;
  const originalExecute = chrome.scripting.executeScript;
  chrome.scripting.executeScript = async options => {
    if (options.func === classifier.collectChasePageData) {
      reads += 1;
      return [{ result: reads === 1 ? early : late }];
    }
    return originalExecute(options);
  };
  const result = await runtime.harvestChaseContext(tab.id, tab.url, false);
  expect(result.pageUrl).toBe(tab.url);
  expect(result.data.pageMetadata.title).toBe('Category');
  expect(result.data.links.map(link => link.url)).toEqual(['https://example.test/video/one']);
  expect(fx.events.filter(event => event.name === 'reload')).toHaveLength(0);
});

test('load failure and no-video are retryable ledger entries; siblings continue', async () => {
  const fx = boot();
  fx.source(1, 'list');
  const failed = 'https://example.test/watch?v=2000';
  const empty = 'https://example.test/watch?v=2001';
  const good = 'https://example.test/watch?v=2002';
  fx.putData(1, {
    links: [failed, empty, good].map(url => ({ url, hasMediaThumb: true })),
    pageMetadata: { title: 'Listing' }
  });
  fx.putMedia(1, []);
  const originalGet = chrome.tabs.get;
  chrome.tabs.get = async id => {
    const tab = await originalGet(id);
    if (tab.url === failed) throw new Error('destination refused');
    return tab;
  };
  const originalCreate = chrome.tabs.create;
  chrome.tabs.create = async options => {
    const tab = await originalCreate(options);
    if (tab.url === good) {
      fx.putMedia(tab.id, [fx.media('https://cdn.test/2002/full.m3u8', { pageUrl: tab.url })]);
    } else {
      fx.putMedia(tab.id, []);
    }
    fx.putData(tab.id, { media: [], pageMetadata: { title: 'Destination' } });
    return tab;
  };

  const result = await call(runtime.handleMsgDownloadScope, { scope: 'tab', tabId: 1, kind: 'video' });
  expect(result.mode).toBe(2);
  expect(result.tabs).toBe(1);
  expect(result.chasedYield).toBe(1);
  expect(result.drops[DROP_CLASSES.CHASE_LOAD_FAILED]).toBe(1);
  expect(result.drops[DROP_CLASSES.CHASE_NO_VIDEO_FOUND]).toBe(1);
  expect(result.managedTabs).toBe(0);
  const dead = fx.records.filter(record => record.dropClass === DROP_CLASSES.CHASE_LOAD_FAILED ||
    record.dropClass === DROP_CLASSES.CHASE_NO_VIDEO_FOUND);
  expect(dead).toHaveLength(2);
  for (const record of dead) {
    expect(record.origin).toBe('chased');
    expect(record.chaseUrl).toMatch(/^https:/);
    expect(record.status).toBe('failed');
  }

  // Retry chase reopens the failed destination and uses the same full-harvest
  // and queue path. The old dead-end row is retired after a successful yield.
  const retryRecord = dead.find(record => record.dropClass === DROP_CLASSES.CHASE_LOAD_FAILED);
  chrome.tabs.get = originalGet;
  chrome.tabs.create = async options => {
    const tab = await originalCreate(options);
    fx.putMedia(tab.id, [fx.media('https://cdn.test/2000/full.m3u8', { pageUrl: tab.url })]);
    fx.putData(tab.id, { media: [], pageMetadata: { title: 'Destination 2000' } });
    return tab;
  };
  const retried = await call(runtime.handleMsgRetryChase, { downloadId: retryRecord.id });
  expect(retried.success).toBe(true);
  expect(retried.downloadId).toBeTruthy();
  expect(fx.records.some(record => record.id === retryRecord.id)).toBe(false);
  expect(fx.activeContexts()).toBe(0);
});

test('budget excess is visible and Mode 1 never enters the chase handler', async () => {
  const fx = boot();
  fx.settings.chaseCapPerTab = 1;
  fx.source(1, 'list');
  fx.putData(1, {
    links: [1000, 1001].map(id => ({ url: `https://example.test/watch?v=${id}`, hasMediaThumb: true })),
    pageMetadata: { title: 'Listing' }
  });
  fx.putMedia(1, []);
  const originalCreate = chrome.tabs.create;
  chrome.tabs.create = async options => {
    const tab = await originalCreate(options);
    const id = new URL(tab.url).searchParams.get('v');
    fx.putMedia(tab.id, [fx.media(`https://cdn.test/${id}/full.m3u8`, { pageUrl: tab.url })]);
    fx.putData(tab.id, { media: [], pageMetadata: { title: 'Destination' } });
    return tab;
  };
  const result = await call(runtime.handleMsgDownloadScope, { scope: 'tab', tabId: 1, kind: 'video' });
  expect(result.drops[DROP_CLASSES.CHASE_BUDGET_EXCEEDED]).toBe(1);
  expect(result.chasedYield).toBe(1);
  expect(fx.records.some(record => record.dropClass === DROP_CLASSES.CHASE_BUDGET_EXCEEDED && record.status === 'skipped')).toBe(true);

  const before = fx.events.filter(event => event.name === 'create').length;
  const single = await call(runtime.handleMsgDownloadScope, { scope: 'single', tabId: 1, kind: 'video' });
  expect(single.success).toBe(false);
  expect(fx.events.filter(event => event.name === 'create')).toHaveLength(before);
});
