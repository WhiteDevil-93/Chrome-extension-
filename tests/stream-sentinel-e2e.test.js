'use strict';

// The front door, end to end on the extension side: a fake page with two
// videos (one plain .mp4, one DRM .mpd) → the sentinel detects both as the
// browser loads them → the popup's "Videos on this page" listing shows both
// (type + DRM mark) → one Queue click each → the worker sends the plain one
// to the hub on the regular lane and the DRM one on the widepipe lane, each
// carrying the page title and the page URL so naming works with zero input.
//
// The hub half (the two lanes actually fetching, the DRM one decrypting, both
// files landing on disk) is hub/tests/test_front_door_e2e.py; this file stops
// at the /enqueue the hub receives, against a recording mock of it.
//
// The loader below mirrors tests/background-functions.test.js's harness: the
// bundle is run once in a vm sandbox with a recording chrome stub, because
// the sentinel's listeners only exist once attachStreamSentinel() runs and
// the message flow only exists through the captured handleMessage.

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');

let sourceCache = null;
function backgroundSource() {
  if (sourceCache === null) {
    sourceCache = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
  }
  return sourceCache;
}

function deepStub(name, cache) {
  const cached = cache.get(name);
  if (cached) return cached;
  const stub = new Proxy(function () {}, {
    get(target, key) {
      if (key === 'then') return undefined;
      if (Object.prototype.hasOwnProperty.call(target, key)) return target[key];
      if (typeof key === 'string') return deepStub(`${name}.${key}`, cache);
      return undefined;
    },
    set(target, key, value) {
      target[key] = value;
      return true;
    },
    apply() {
      return Promise.resolve([]);
    },
    construct() {
      return {};
    },
    ownKeys() {
      return [];
    }
  });
  cache.set(name, stub);
  return stub;
}

const PAGE_URL = 'https://site.test/watch/x';
const PLAIN_URL = 'https://cdn.example/clip.mp4';
const DRM_URL = 'https://cdn.example/master.mpd';
const HUB_URL = 'http://127.0.0.1:18821';

// One load of the worker with every seam the front door needs recorded:
// webRequest/tabs listeners, the message port, the badge API, functional
// storage, and a mock hub that captures /enqueue payloads. With
// manualTimers the sandbox's setTimeout records instead of firing on the
// next microtask, so the badge's flash-expiry timer can be run on demand.
function bootFrontDoor({ manualTimers = false } = {}) {
  const cache = new Map();
  const chrome = deepStub('chrome', cache);

  const recorded = {
    webRequest: [],
    tabUpdated: [],
    tabRemoved: [],
    messages: [],
    badgeText: [],
    badgeColor: [],
    pushed: [],
    enqueues: []
  };
  const storageState = { useHub: true, hubUrl: HUB_URL, hubToken: 'tok-1' };

  chrome.runtime.getManifest = () => ({ version: '2.5.6' });
  chrome.runtime.sendMessage = (message) => {
    recorded.pushed.push(message);
    return Promise.resolve();
  };
  chrome.runtime.onMessage.addListener = (fn) => { recorded.messages.push(fn); };
  chrome.webRequest.onBeforeRequest.addListener = (fn) => { recorded.webRequest.push(fn); };
  chrome.tabs.onUpdated.addListener = (fn) => { recorded.tabUpdated.push(fn); };
  chrome.tabs.onRemoved.addListener = (fn) => { recorded.tabRemoved.push(fn); };
  chrome.action.setBadgeText = (spec) => { recorded.badgeText.push(spec); };
  chrome.action.setBadgeBackgroundColor = (spec) => { recorded.badgeColor.push(spec); };
  chrome.storage.local.get = async (keys) => {
    const list = Array.isArray(keys) ? keys : [keys];
    return Object.fromEntries(
      list.filter((key) => key in storageState).map((key) => [key, storageState[key]])
    );
  };
  chrome.storage.local.set = async (values) => { Object.assign(storageState, values); };
  chrome.storage.local.remove = async (keys) => {
    for (const key of Array.isArray(keys) ? keys : [keys]) delete storageState[key];
  };

  const headers = (type) => ({ get: (name) => (
    String(name).toLowerCase() === 'content-type' ? type : null) });
  const fetchMock = async (url, init) => {
    const target = String(url);
    if (/\/health$/.test(target)) {
      return { ok: true, status: 200, headers: headers('application/json'),
        json: () => Promise.resolve({ status: 'ok', version: '0.1.0' }) };
    }
    if (/\/enqueue$/.test(target)) {
      const payload = JSON.parse(String(init && init.body));
      recorded.enqueues.push(payload);
      return { ok: true, status: 200, headers: headers('application/json'),
        json: () => Promise.resolve({
          jobId: payload.jobId,
          itemId: payload.items[0].itemId,
          status: 'queued'
        }) };
    }
    if (target.startsWith('data:')) {
      return { ok: false, status: 400 };
    }
    return { ok: false, status: 404, headers: headers('text/plain'),
      json: () => Promise.resolve({}) };
  };

  const pendingTimers = new Map();
  let nextTimer = 1;
  const sandbox = {
    console: { log: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    // Delays complete on the next microtask: awaited timers run, but never
    // before the synchronous code that armed them. Manual mode records them
    // for the badge flash test instead.
    setTimeout: (fn) => {
      if (manualTimers) {
        const id = nextTimer;
        nextTimer += 1;
        pendingTimers.set(id, fn);
        return id;
      }
      if (typeof fn === 'function') Promise.resolve().then(fn);
      return 1;
    },
    setInterval: () => 1,
    clearTimeout: (id) => { pendingTimers.delete(id); },
    clearInterval: () => {},
    crypto: webcrypto,
    atob,
    btoa,
    URL,
    Blob,
    TextDecoder,
    AbortController,
    fetch: fetchMock,
    chrome,
    indexedDB: deepStub('indexedDB', cache)
  };
  // No `self`: the bundle's self-gate keeps initialize() dormant, exactly as
  // the vm harness in background-functions.test.js runs it.

  const context = vm.createContext(sandbox);
  const script = new vm.Script(`${backgroundSource()}\n;({
    attachStreamSentinel,
    sentinelList,
    sentinelClearAll,
    sentinelTabCount,
    handleMessage,
    handleHubStatusUpdate,
    downloadEngine
  });`);
  const api = script.runInContext(context);

  // The popup's half of one Queue click: exactly what popup.js sends.
  const queueClick = (stream, tab) => new Promise((resolve) => {
    const handler = recorded.messages[recorded.messages.length - 1];
    handler({
      action: 'download',
      downloadOptions: {
        url: stream.url,
        title: null,
        sharedFallbackTitle: 'Watch Page',
        pageUrl: tab.url,
        kind: 'video',
        scan: false,
        uniqueSuffix: true
      }
    }, {}, resolve);
  });

  const callMessage = (message) => new Promise((resolve) => {
    const handler = recorded.messages[recorded.messages.length - 1];
    handler(message, {}, resolve);
  });

  const flushTimers = () => {
    const due = [...pendingTimers.values()];
    pendingTimers.clear();
    for (const fn of due) {
      if (typeof fn === 'function') fn();
    }
  };

  return { ...api, chrome, context, recorded, storageState, queueClick, callMessage, flushTimers };
}

// Let the queued microtask chain (queue drain, hub handshake, /enqueue) run.
async function flushHub(n = 5000) {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
}

describe('the front door end to end (extension side)', () => {
  test('two videos on one page: detected, listed, one click each, right lanes', async () => {
    const bg = bootFrontDoor();
    bg.sentinelClearAll();
    bg.downloadEngine.storage.useMemoryStorage('e2e-front-door');
    bg.downloadEngine.updateDownloadIgnoreMissing = async () => {};

    // The worker's listener registered at load time (top-level, like the
    // sniffer registrations); the fake page then loads.
    // The sentinel registers last (noteLicenseCandidate shares the event).
    const fire = bg.recorded.webRequest[bg.recorded.webRequest.length - 1];

    // The page's traffic: a plain clip, a DRM manifest, a re-request of the
    // clip (dedup), a non-video request that slipped past the filter table,
    // and the same clip from another tab (per-tab lists stay separate).
    fire({ tabId: 7, url: PLAIN_URL, type: 'media' });
    fire({ tabId: 7, url: DRM_URL, type: 'media' });
    fire({ tabId: 7, url: PLAIN_URL, type: 'media' });
    fire({ tabId: 7, url: 'https://cdn.example/page.html', type: 'media' });
    fire({ tabId: 8, url: 'https://other.test/only.jpg', type: 'image' });

    // The worker pushed the popup refresh on every detection — including the
    // re-requested clip, whose record moved to the back (the list still holds
    // one entry for it; the push just repaints).
    expect(bg.recorded.pushed.filter((m) => m.action === 'sentinelUpdated')).toHaveLength(3);

    // The popup lists the page: both streams, newest first — the re-requested
    // clip sits at the front (its record moved to the back), the manifest
    // behind it — with types and DRM marks exactly as the classifier decided.
    const listing = await bg.callMessage({ action: 'getSentinelStreams', tabId: 7 });
    expect(listing.success).toBe(true);
    expect(listing.streams).toHaveLength(2);
    expect(listing.streams[0]).toMatchObject({ url: PLAIN_URL, type: 'mp4', drm: false });
    expect(listing.streams[1]).toMatchObject({ url: DRM_URL, type: 'mpd', drm: true });

    // One click each — the popup's Queue button, page title and tab URL riding
    // along for the naming.
    const tab = { id: 7, url: PAGE_URL, title: 'Watch Page' };
    await bg.queueClick(listing.streams[0], tab);
    await bg.queueClick(listing.streams[1], tab);
    await bg.downloadEngine.processQueue();
    await flushHub();

    // The hub received exactly two items, on the lanes the tags promise.
    expect(bg.recorded.enqueues).toHaveLength(2);
    const byUrl = new Map(bg.recorded.enqueues.map(
      (payload) => [payload.items[0].url, payload.items[0]]));

    const plain = byUrl.get(PLAIN_URL);
    const drm = byUrl.get(DRM_URL);
    expect(plain).toBeDefined();
    expect(drm).toBeDefined();
    expect(plain.laneTag).toBe('server-safe');
    expect(drm.laneTag).toBe('widepipe');

    // Smart naming with zero input: the page title and the referer rode along.
    for (const item of [plain, drm]) {
      expect(item.referer).toBe(PAGE_URL);
      expect(item.pageUrl).toBe(PAGE_URL);
      expect(typeof item.namingHint).toBe('string');
      expect(item.namingHint.length).toBeGreaterThan(0);
    }
    // The composed name came from the page title the click carried.
    expect(plain.namingHint).toMatch(/Watch Page/i);
    expect(drm.namingHint).toMatch(/Watch Page/i);

    // The DRM item is marked as a candidate for the hub's sidecar too.
    expect(drm.metadata.drmCandidate).toBe(true);

    // Navigation away wipes the list — the popup would show nothing next.
    bg.recorded.tabUpdated[0](7, { status: 'loading' });
    const afterNav = await bg.callMessage({ action: 'getSentinelStreams', tabId: 7 });
    expect(afterNav.streams).toHaveLength(0);
    expect(bg.sentinelTabCount()).toBe(0);
  });

  test('the badge is the status light: tabs → jobs → green flash → tabs', async () => {
    const bg = bootFrontDoor({ manualTimers: true });
    bg.sentinelClearAll();
    bg.downloadEngine.storage.useMemoryStorage('e2e-badge');
    bg.downloadEngine.updateDownloadIgnoreMissing = async () => {};
    const fire = bg.recorded.webRequest[bg.recorded.webRequest.length - 1];
    const lastBadgeText = () => {
      const list = bg.recorded.badgeText;
      return list.length ? list[list.length - 1].text : null;
    };
    const lastBadgeColor = () => {
      const list = bg.recorded.badgeColor;
      return list.length ? list[list.length - 1].color : null;
    };

    // Face one: the number of tabs holding detected videos.
    fire({ tabId: 7, url: PLAIN_URL });
    expect(lastBadgeText()).toBe('1');
    fire({ tabId: 7, url: DRM_URL });
    expect(lastBadgeText()).toBe('1'); // one more stream, still one tab
    fire({ tabId: 8, url: 'https://other.test/clip.mp4' });
    expect(lastBadgeText()).toBe('2');

    // Face two: after queueing, the badge counts the hub's active jobs.
    const tab = { id: 7, url: PAGE_URL, title: 'Watch Page' };
    const listing = await bg.callMessage({ action: 'getSentinelStreams', tabId: 7 });
    await bg.queueClick(listing.streams[0], tab);
    await bg.queueClick(listing.streams[1], tab);
    await bg.downloadEngine.processQueue();
    await flushHub();
    expect(bg.recorded.enqueues).toHaveLength(2);
    expect(lastBadgeText()).toBe('2');

    // Face three: a completion flashes green — the front door's one
    // notification — then the light falls back to what is left.
    await bg.handleHubStatusUpdate({ itemId: 'item-1', state: 'complete' });
    await bg.handleHubStatusUpdate({ itemId: 'item-1', state: 'complete' });
    expect(lastBadgeText()).toBe('\u2713');
    expect(lastBadgeColor()).toBe('#2e7d32');
    bg.flushTimers(); // the flash expires
    expect(lastBadgeText()).toBe('1'); // one job still in flight

    await bg.handleHubStatusUpdate({ itemId: 'item-2', state: 'complete' });
    bg.flushTimers();
    // Jobs drained: back to the tab count (tabs 7 and 8 still hold streams).
    expect(lastBadgeText()).toBe('2');

    // A navigation wipes the tabs; the light goes dark.
    bg.recorded.tabUpdated[0](7, { status: 'loading' });
    bg.recorded.tabUpdated[0](8, { status: 'loading' });
    expect(lastBadgeText()).toBe('');
  });

  test('a page with no video traffic keeps the sentinel silent', async () => {
    const bg = bootFrontDoor();
    bg.sentinelClearAll();
    const fire = bg.recorded.webRequest[bg.recorded.webRequest.length - 1];

    // The filter table only lets video-shaped URLs here; what slips through
    // (redirects, odd hosts) is dropped without a record or a push.
    fire({ tabId: 7, url: 'https://cdn.example/page.html' });
    fire({ tabId: 7, url: 'http://127.0.0.1:18821/loopback.mp4' });
    fire({ tabId: -1, url: PLAIN_URL });

    expect(bg.sentinelList(7)).toHaveLength(0);
    expect(bg.sentinelTabCount()).toBe(0);
    expect(bg.recorded.pushed.filter((m) => m.action === 'sentinelUpdated')).toHaveLength(0);
  });
});