'use strict';

// background.js is the extension's service-worker script: it reaches the browser
// through globals (chrome.*, indexedDB, fetch) that only exist inside Chrome.
// Load it once into a Node sandbox with those globals stubbed, then unit-test
// the pure helpers inside it: naming, the media-detection gates, the HLS
// segment parsers and the numeric-settings coercion. The behaviours asserted
// here mirror the changelog v2.1.0-2.1.7 in README.md — if any of these
// regress, the shipped extension changes behaviour without anyone loading it.
// Note: `npm run watch` re-runs these assertions on any source edit through
// scripts/watch-tests.mjs, a polling runner that works on SMB network mounts
// where OS-level file watchers fail.

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const { webcrypto, createHash } = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');

const EXPORT_NAMES = [
  'DEFAULT_SETTINGS',
  'coerceNumericSetting',
  'fetchWindowScale',
  'sanitizeFilename',
  'isJunkName',
  'extensionFromContentType',
  'contentTypeNoun',
  'resolveItemTitle',
  'sidecarRecord',
  'deriveVideoId',
  'composeTitleWithId',
  'stripSiteSuffix',
  'buildDownloadFilename',
  'expandFilenameTemplate',
  'expandSegmentTemplate',
  'parseIsoDuration',
  'deriveSiteName',
  'deriveExtension',
  'filenameFromUrl',
  'assetRegistryKey',
  'isMediaContentType',
  'looksLikeMediaPayload',
  'normalizeMediaUrl',
  'ensureMediaExtension',
  'parseByteRange',
  'parseHlsKey',
  'sequenceIvU8',
  'toSubdirectory',
  'queueBestForTab',
  'getDetectedMediaForTab',
  'seenAutoDownloadUrls',
  'detectedMediaByTab',
  'geckoEngine',
  'handleMessage',
  'handleYtDlpEvent',
  'tabIdForPageUrl',
  'downloadViaHub',
  'friendlyTerminalMessage',
  'DROP_CLASSES',
  'relayOnionToPageLane',
  'downloadEngine',
  'AdFilterEngine',
  'PriorityQueue',
  'DownloadStorage',
  'galleryAssetNeedsSuffix',
  'shortUrlHash',
  'epornerDirectUrl',
  'widevineLaurlFromManifest',
  'rememberLicenseRequest',
  'noteLicenseCandidate',
  'recentLicenseRequest',
  'isImageMedia',
  'EXTENSION_BY_CONTENT_TYPE',
  'rememberContentHash',
  'findContentHash',
  'CONTENT_HASH_LIMIT',
  'hotlinkHeadersFor',
  'mediaHeadersFor',
  'clearKeysFromManifest',
  'base64UrlToHex',
  'handleYtDlpEvent',
  'reconcileHubRows',
  'fallbackToInternalEngine',
  'videoScraper',
  'redGifsSlug',
  'redGifsMediaUrl',
  'resolveSiteTitle',
  'isListingPageUrl',
  'isVideoPageUrl',
  'suppressPageDialogs',
  'rankRenditions',
  'pickBestCandidate',
  'FORBIDDEN_DOWNLOAD_HEADERS',
  'downloadHeaderPairs',
  'applyDownloadHeaders',
  'clearDownloadHeaders',
  'absoluteDownloadTarget',
  'joinNativePath',
  'relocateDownload',
  'pickDownloadFolder',
  'hubDownloadRoot',
  'SCRAPE_ALL_TABS_BUDGET_MS',
  'STALE_INDEX_ENTRY_MS',
  'LIBRARY_PREVIEW_FLOOR_BYTES',
  'rememberDownloadKey',
  'getRecentDownloadKeys',
  'indexEntryIsStale',
  'harvestTabHistory',
  'pageRuns',
  'funnelReport',
  'funnelStage',
  'funnelItem',
  'funnelSummary',
  'noteRunQueued',
  'recordRunOutcome',
  'collectPageMediaHistory',
  'maybeSelfReload',
  'siteArtKeyword',
  'queueCardMedia',
  'cardMediaPollVerdict',
  'PROGRESSIVE_FINAL_MIN_BYTES',
  'CARD_MANIFEST_POLL_TIMEOUT_MS',
  'CARD_MEDIA_POLL_TIMEOUT_MS',
  'CARD_MEDIA_CLAIM_MIN_WAIT_MS',
  'CARD_CRAWL_REUSE_TAB',
  'CARD_TAB_REUSE_SETTLE_MS',
  'freshSince',
  'resetTabMedia',
  'sicryLinksFor',
  'collectCardCrawlLinks',
  'SITE_ART_PATTERN',
  'MIN_SCANNED_IMAGE_BYTES',
  'shortKey',
  'planScraping',
  'scrapeByMethod',
  'planDownload',
  'planHttpMode',
  'runDownloadByMethod',
  'DIRECT_STREAM_MIN_BYTES',
  'sniffMedia',
  'harvestPageHistory',
  'scrapePageHtml',
  'nativeScan',
  'isLivePlaylist',
  'pickSubtitleRendition',
  'isDashLive',
  'parseDashManifest',
  'reScrapeCycles',
  'failureMemoryEntry',
  'noteFailureMemory',
  'ensureHostRule',
  'gcHostRefererRules',
  'hostRefererRules',
  'clearHostRules',
  'hostFor',
  'armHostRuleForTask',
  'probeSessionGatedHost',
  'urlSignatureExpired',
  'dedupKeysForRecord',
  'captureSiteAuth',
  'resumeAwaitingSessionTasks',
  'getSiteAuthMap',
  'SITE_AUTH_COOKIE_TTL_MS',
  'hubDownloadId',
  'hubEventDownloadId',
  'rememberHubHandoff',
  'handleHubProgressUpdate',
  'handleHubStatusUpdate',
  'isExpiredOrBlocked',
  'payloadMismatch',
  'sexComReachableMaster',
  'revivePreviewFor',
  'escalateToYtDlp',
  'ytDlpEscalated',
  'noteYtDlpEscalation',
  'pickBaseFilename',
  'GENERATED_TITLE_PATTERN',
  'fallbackToDetectedPageMedia',
  'fetchArticleText',
  'browserDownloadOutcomeError',
  'moveTabToCompleted',
  'settleBrowserDownloadOutcome'
];

function deepStub(name) {
  const cached = stubCache.get(name);
  if (cached) {
    return cached;
  }
  const stub = new Proxy(function () {}, {
    get(target, key) {
      if (key === 'then') {
        // Await sees a non-callable object and resolves on the next microtask.
        return undefined;
      }
      if (Object.prototype.hasOwnProperty.call(target, key)) {
        return target[key];
      }
      if (typeof key === 'string') {
        return deepStub(`${name}.${key}`);
      }
      return undefined;
    },
    set(target, key, value) {
      target[key] = value;
      return true;
    },
    apply() {
      // A thenable answer: code that awaits a chrome.* call resolves on the next
      // microtask, and code that chains .catch() off the result finds a real one.
      return Promise.resolve([]);
    },
    construct() {
      return {};
    },
    ownKeys() {
      return [];
    }
  });
  stubCache.set(name, stub);
  return stub;
}

const stubCache = new Map();
let backgroundLoadCount = 0;

// M-147: the suite loads the worker ~25 times per run; the source is one read
// of disk per load for no reason. Cached once per process — the bundle is
// rebuilt between runs, never within one.
let backgroundSourceCache = null;

// M-149: a timer stub that fires on sight collapses every timing claim into
// "it fired." This registry holds the pending callbacks so a test can assert
// "not yet" and fire on its own schedule.
function manualTimers() {
  const pending = new Map();
  let next = 1;
  return {
    setTimeout: (fn) => { pending.set(next, fn); return next++; },
    clearTimeout: (id) => { pending.delete(id); },
    size: () => pending.size,
    flush: () => {
      const due = [...pending.values()];
      pending.clear();
      for (const fn of due) fn();
    }
  };
}

function loadBackground({ browserNamespace = false, manifest = {}, fetch: fetchOverride = null, indexedDB: idbOverride = null, scriptingExecute = null, dnrSessionRules = null, setTimeoutFn = null, globals = null } = {}) {
  if (backgroundSourceCache === null) {
    backgroundSourceCache = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
  }
  const source = backgroundSourceCache;
  const chrome = deepStub(`chrome-${++backgroundLoadCount}`);
  chrome.runtime.getManifest = () => manifest;
  if (scriptingExecute) {
    // The deep stub answers every call with [], which satisfies an await but
    // records nothing, so the dialog-suppression test swaps in a recorder.
    chrome.scripting.executeScript = scriptingExecute;
  }
  if (dnrSessionRules) {
    // Same reason: the header-porting test needs the rule object, not an empty answer.
    chrome.declarativeNetRequest.updateSessionRules = dnrSessionRules;
  }
  const sandbox = {
    console: {
      log: () => {},
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {}
    },
    // Delays complete on the next microtask: code that awaits a timer (pacing,
    // retries, the native-request timeout) still runs the timer's callback, but
    // it can never fire before the synchronous code that arms it.
    setTimeout: (setTimeoutFn && setTimeoutFn.setTimeout) || ((fn) => { if (typeof fn === 'function') Promise.resolve().then(fn); return 1; }),
    setInterval: () => 1,
    // M-149: a manual clock that cannot cancel is a clock that only adds.
    clearTimeout: (setTimeoutFn && setTimeoutFn.clearTimeout) || (() => {}),
    clearInterval: () => {},
    crypto: webcrypto,
    atob,
    btoa, // randomUUID, SHA-256 content dedup and the AES-CBC path
    URL,
    Blob,
    TextDecoder,
    // Chrome exposes AbortController to service workers from Chrome 15; a bare
    // vm context does not, so the sandbox has to hand Node's copy in.
    AbortController,
    // Data-URL decoding is local; all other fetches answer "not there" for the tor probe.
    fetch: fetchOverride || ((url) => {
      if (typeof url === 'string' && url.startsWith('data:')) {
        const data = url.slice(url.indexOf(',') + 1);
        // M-148: Buffer.from is lenient — it truncates at the first invalid
        // character, so a corrupt data URL decoded to "something" and the
        // caller never learned. Refuse what does not round-trip.
        const decoded = Buffer.from(data, 'base64');
        const stripPadding = (s) => s.replace(/=+$/, '');
        if (stripPadding(decoded.toString('base64')) !== stripPadding(data)) {
          return Promise.resolve({ ok: false, status: 400 });
        }
        return Promise.resolve({
          blob: () => Promise.resolve(new Blob([decoded]))
        });
      }
      return Promise.resolve({ ok: false, text: () => '', json: () => ({}) });
    }),
    chrome,
    indexedDB: idbOverride || deepStub('indexedDB')
  };
  if (browserNamespace) {
    sandbox.browser = deepStub('browser');
  }
  const context = vm.createContext(sandbox);
  const script = new vm.Script(`${source}\n;({ ${EXPORT_NAMES.join(', ')} });`);
  const api = script.runInContext(context);
  // Test seams for inlined lib globals the worker calls by name (the hub
  // cancel notify is one): applied AFTER the run, because the bundle's own
  // function declarations rebind any pre-set property at script start.
  if (globals) {
    Object.assign(context, globals);
  }
  // `context` is exposed so a test can inspect the page-world globals the
  // injected function writes (alert stub, suppression flag).
  return { ...api, chrome, context };
}

const bg = loadBackground();

describe('Gecko/Tor detection', () => {
  test('Chrome is not misclassified when it exposes a browser namespace', () => {
    const chromeBg = loadBackground({ browserNamespace: true, manifest: { name: 'Chrome build' } });
    expect(chromeBg.geckoEngine()).toBe(false);
  });

  test('the Gecko manifest entry identifies Firefox/Tor builds', () => {
    const geckoBg = loadBackground({
      manifest: { browser_specific_settings: { gecko: { id: 'ablierated@example.test' } } }
    });
    expect(geckoBg.geckoEngine()).toBe(true);
  });

  test('Gecko builds get a wider fetch window than Chrome', () => {
    const chromeBg = loadBackground({ manifest: { name: 'Chrome build' } });
    const geckoBg = loadBackground({
      manifest: { browser_specific_settings: { gecko: { id: 'ablierated@example.test' } } }
    });
    // Tor routes every request over a slow circuit, so a window sized for Chrome
    // killed probes and chunk bodies Tor needs longer for. That is the change
    // that made Tor stop detecting media, so the multiplier is pinned here.
    expect(chromeBg.fetchWindowScale()).toBe(1);
    expect(geckoBg.fetchWindowScale()).toBe(2);
  });
});

describe('Video Download Helper ports: rendition ranking and download headers', () => {
  test('resolution outranks bandwidth when choosing a rendition', () => {
    const ranked = bg.rankRenditions([
      { url: 'no-info', height: null, bandwidth: null },
      { url: '360p', height: 360, bandwidth: 5000000 },
      { url: '1080p', height: 1080, bandwidth: null }
    ]);
    // A 1080p variant that omits BANDWIDTH used to sort last, which is how a
    // preview rendition could win the pick.
    expect(ranked.map(v => v.url)).toEqual(['1080p', '360p', 'no-info']);
    const input = [{ url: 'a', height: 360, bandwidth: 1 }, { url: 'b', height: 720, bandwidth: 1 }];
    bg.rankRenditions(input);
    expect(input[0].url).toBe('a');
    // M-146: input order pinned the mutability by accident. Pin it on purpose:
    // the pick neither reorders the caller's array nor aliases it.
    const aliased = [
      { url: 'x', height: 1080, bandwidth: 1 },
      { url: 'y', height: 360, bandwidth: 9 }
    ];
    const before = aliased.map(v => v.url);
    const picked = bg.rankRenditions(aliased);
    expect(aliased.map(v => v.url)).toEqual(before);
    expect(picked).not.toBe(aliased);
    expect(picked.map(v => v.url)).toEqual(['x', 'y']);
  });

  test('candidate picking prefers resolution over byte size', () => {
    const picked = bg.pickBestCandidate([
      { url: 'https://cdn.test/v/720p.mp4', size: 9000000 },
      { url: 'https://cdn.test/v/1080p.mp4', size: 1000 }
    ]);
    expect(picked.url).toContain('1080p');
  });

  test('the abort window dies with a rejected fetch and stays armed around a settled one (M-128/M-149)', async () => {
    // The worker arms timers of its own at load (hub reconnect and friends),
    // so the claim is a delta around the fetch, not an absolute zero.
    const rejectingTimers = manualTimers();
    const rejecting = loadBackground({
      setTimeoutFn: rejectingTimers,
      fetch: () => Promise.reject(new Error('boom'))
    });
    await new Promise((resolve) => setImmediate(resolve));
    const armedAtLoad = rejectingTimers.size();
    await expect(rejecting.context.fetchWithTimeout('https://a.test/x', {}))
      .rejects.toThrow('boom');
    expect(rejectingTimers.size()).toBe(armedAtLoad);

    const settledTimers = manualTimers();
    const settled = loadBackground({
      setTimeoutFn: settledTimers,
      fetch: () => Promise.resolve({ ok: true })
    });
    await new Promise((resolve) => setImmediate(resolve));
    const settledAtLoad = settledTimers.size();
    const response = await settled.context.fetchWithTimeout('https://a.test/y', {});
    expect(response.ok).toBe(true);
    // The body read starts at the headers, so a window is armed around it;
    // after a settled response the armed timer is the documented no-op.
    expect(settledTimers.size()).toBe(settledAtLoad + 1);
  });

  test('headers the fetch layer forbids never reach the handoff', async () => {
    expect(bg.FORBIDDEN_DOWNLOAD_HEADERS.test('Content-Length')).toBe(true);
    expect(bg.FORBIDDEN_DOWNLOAD_HEADERS.test('accept-encoding')).toBe(true);
    expect(bg.FORBIDDEN_DOWNLOAD_HEADERS.test('Host')).toBe(true);
    expect(bg.FORBIDDEN_DOWNLOAD_HEADERS.test('Referer')).toBe(false);
    expect(await bg.downloadHeaderPairs('blob:1234-abcd', 'https://example.com/p')).toEqual([]);
  });

  test('a hotlink-protected stream leaves with referer and origin', async () => {
    const pairs = await bg.downloadHeaderPairs(
      'https://cdn.example.com/v.mp4',
      'https://example.com/watch'
    );
    // The page-scoped referer, not the bare origin: that is the stricter of the
    // two hotlink checks and it is what the fetch path already sends.
    expect(pairs).toEqual([
      { name: 'Referer', value: 'https://example.com/watch' },
      { name: 'Origin', value: 'https://example.com' }
    ]);
  });

  test('the sniffed headers ride a session rule the blocklist refresh cannot wipe', async () => {
    const calls = [];
    const dnred = loadBackground({
      dnrSessionRules: (options) => {
        calls.push(options);
        return Promise.resolve();
      }
    });
    const pairs = [{ name: 'Referer', value: 'https://example.com/' }];
    const ruleId = await dnred.applyDownloadHeaders('https://cdn.example.com/v.mp4', pairs);
    expect(typeof ruleId).toBe('number');
    // Session-rule ids stay clear of the 1000+ ids the ad/tracker engine rewrites
    // on every settings change, which is why VDH uses the session store at all.
    expect(ruleId).toBeGreaterThanOrEqual(9000);
    expect(calls.length).toBe(1);
    expect(calls[0].addRules[0].action.type).toBe('modifyHeaders');
    expect(calls[0].addRules[0].action.requestHeaders).toEqual(pairs);
    // A chrome.downloads request is not a page subresource: pinning resourceTypes
    // would make the rule miss the very request these headers are meant for.
    expect(calls[0].addRules[0].condition.resourceTypes).toBeUndefined();
    expect(calls[0].addRules[0].condition.urlFilter).toBe('https://cdn.example.com/v.mp4');
    await dnred.clearDownloadHeaders(ruleId);
    expect(calls[1].removeRuleIds).toEqual([ruleId]);
    expect(await dnred.applyDownloadHeaders('https://cdn.example.com/v.mp4', [])).toBeNull();
    expect(calls.length).toBe(2);
  });
});

describe('Page dialog suppression before the crawl click', () => {
  test('the alert stub goes into the page world, not the content-script world', async () => {
    const calls = [];
    const scripted = loadBackground({
      scriptingExecute: (options) => {
        calls.push(options);
        return Promise.resolve([{ result: true }]);
      }
    });
    expect(typeof scripted.context.alert).toBe('undefined');
    expect(await scripted.suppressPageDialogs(42)).toBe(true);
    expect(calls.length).toBe(1);
    // world: 'MAIN' is the whole point: an isolated-world override cannot
    // shadow the page's own alert, so a pmvhaven dialog would still block.
    expect(calls[0].world).toBe('MAIN');
    expect(calls[0].target.tabId).toBe(42);
    // Chrome runs the injected function inside the page; the recorder only
    // captures it, so the test executes it against the sandbox global to prove
    // the stub really lands on the page's own global object.
    expect(calls[0].func()).toBe(true);
    expect(typeof scripted.context.alert).toBe('function');
    expect(scripted.context.__ablieratedAlertSuppressed).toBe(true);
    // A second card in the same tab must not wrap the stub a second time: the
    // guard short-circuits, so the page keeps the single no-op we installed.
    scripted.context.alert = 'sentinel';
    expect(await scripted.suppressPageDialogs(42)).toBe(true);
    expect(scripted.context.alert).toBe('sentinel');
  });

  test('a runtime without MAIN-world support degrades instead of failing the crawl', async () => {
    const failing = loadBackground({
      scriptingExecute: () => Promise.reject(new Error('world is not supported here'))
    });
    expect(await failing.suppressPageDialogs(7)).toBe(false);
  });
});

describe('Google Drive authentication', () => {
  test('Connect gets a Drive token through Chrome identity', async () => {
    const authBg = loadBackground({ browserNamespace: true });
    let tokenRequest = null;
    authBg.chrome.identity.getAuthToken = async (details) => {
      tokenRequest = details;
      return { token: 'drive-token' };
    };

    const response = await new Promise((resolve) => {
      authBg.handleMessage({ action: 'initiateGoogleAuth' }, null, resolve);
    });

    expect(tokenRequest).toEqual({
      interactive: true,
      scopes: ['https://www.googleapis.com/auth/drive.file']
    });
    expect(response).toEqual({ success: true, email: null });
  });
});

describe('download record and inline-media actions', () => {
  test('clear finished sweeps more than eight records without deleting files', async () => {
    const clearBg = loadBackground();
    const records = Array.from({ length: 12 }, (_, index) => ({
      id: `done-${index}`,
      status: 'complete'
    }));
    records.push({ id: 'active', status: 'downloading' });
    const deleted = [];
    const erased = [];
    let fileDeletes = 0;
    clearBg.downloadEngine.storage.getAllDownloads = async () => records;
    // Stubbed one level down on purpose: the handler calls the engine, which has to
    // delegate to storage. Stubbing the engine itself hid that the method did not
    // exist there at all.
    clearBg.downloadEngine.storage.deleteDownload = async (id) => { deleted.push(id); };
    clearBg.chrome.runtime.id = 'extension-id';
    clearBg.chrome.downloads.removeFile = async () => { fileDeletes++; };
    clearBg.chrome.downloads.search = async () => [
      ...Array.from({ length: 12 }, (_, index) => ({
        id: index,
        byExtensionId: 'extension-id',
        state: 'complete'
      })),
      { id: 99, byExtensionId: 'someone-else', state: 'complete' },
      { id: 100, byExtensionId: 'extension-id', state: 'in_progress' }
    ];
    clearBg.chrome.downloads.erase = async ({ id }) => { erased.push(id); };

    const response = await new Promise((resolve) => {
      clearBg.handleMessage({ action: 'clearFinishedDownloads' }, null, resolve);
    });

    expect(response).toEqual({ success: true, count: 12, browserCount: 12, browserFound: 12 });
    expect(deleted).toHaveLength(12);
    expect(deleted).not.toContain('active');
    expect(erased).toHaveLength(12);
    expect(erased).not.toContain(99);
    expect(erased).not.toContain(100);
    expect(fileDeletes).toBe(0);
  });

  test('one unreadable record does not abort the clear sweep', async () => {
    const clearBg = loadBackground();
    const records = Array.from({ length: 4 }, (_, index) => ({
      id: `done-${index}`,
      status: 'complete'
    }));
    const deleted = [];
    clearBg.downloadEngine.storage.getAllDownloads = async () => records;
    clearBg.downloadEngine.deleteDownload = async (id) => {
      if (id === 'done-1') {
        throw new Error('already gone');
      }
      deleted.push(id);
    };
    clearBg.chrome.runtime.id = 'extension-id';
    clearBg.chrome.downloads.search = async () => [];
    clearBg.chrome.downloads.erase = async () => {};

    const response = await new Promise((resolve) => {
      clearBg.handleMessage({ action: 'clearFinishedDownloads' }, null, resolve);
    });

    expect(response.success).toBe(true);
    expect(response.count).toBe(3);
    expect(deleted).toEqual(['done-0', 'done-2', 'done-3']);
  });

  test('a failed download can be queued again from its own record', async () => {
    const retryBg = loadBackground();
    retryBg.downloadEngine.storage.getAllDownloads = async () => [
      { id: 'dead', status: 'failed', url: 'https://cdn.test/clip.mp4', title: 'clip' }
    ];
    const queued = [];
    retryBg.downloadEngine.addToQueue = async (options) => {
      queued.push(options);
      return 'retried-id';
    };
    const deleted = [];
    retryBg.downloadEngine.deleteDownload = async (id) => { deleted.push(id); };

    const response = await new Promise((resolve) => {
      retryBg.handleMessage({ action: 'retryDownload', downloadId: 'dead' }, null, resolve);
    });

    expect(response).toEqual({ success: true, downloadId: 'retried-id' });
    expect(queued).toHaveLength(1);
    // force is what gets past the dedup index that still remembers the failure.
    expect(queued[0].force).toBe(true);
    expect(queued[0].url).toBe('https://cdn.test/clip.mp4');
    expect(deleted).toEqual(['dead']);
  });

  test('retrying an onion download re-resolves its open page tab', async () => {
    const retryBg = loadBackground();
    retryBg.chrome.tabs.query = async () => [
      { id: 4, url: 'http://abc.onion/other' },
      { id: 9, url: 'http://abc.onion/videos/x' }
    ];
    retryBg.downloadEngine.storage.getAllDownloads = async () => [
      {
        id: 'dead-onion',
        status: 'failed',
        url: 'http://abc.onion/static/videos/r/clip.mp4',
        pageUrl: 'http://abc.onion/videos/x',
        tabId: 4
      }
    ];
    const queued = [];
    retryBg.downloadEngine.addToQueue = async (options) => {
      queued.push(options);
      return 'retried-onion-id';
    };
    retryBg.downloadEngine.deleteDownload = async () => {};

    const response = await new Promise((resolve) => {
      retryBg.handleMessage({ action: 'retryDownload', downloadId: 'dead-onion' }, null, resolve);
    });

    expect(response).toEqual({ success: true, downloadId: 'retried-onion-id' });
    expect(queued).toHaveLength(1);
    expect(queued[0].tabId).toBe(9);
  });

  test('retrying an unknown record answers instead of hanging', async () => {
    const retryBg = loadBackground();
    retryBg.downloadEngine.storage.getAllDownloads = async () => [];

    const response = await new Promise((resolve) => {
      retryBg.handleMessage({ action: 'retryDownload', downloadId: 'nope' }, null, resolve);
    });

    expect(response.success).toBe(false);
    expect(response.error).toMatch(/unknown download/i);
  });

  test('inline data downloads obey the auto-download setting', async () => {
    const inlineBg = loadBackground();
    let enabled = false;
    const downloads = [];
    inlineBg.chrome.storage.local.get = async () => ({ autoDownloadEnabled: enabled });
    inlineBg.chrome.downloads.download = async (options) => {
      downloads.push(options);
      return 1;
    };
    const request = {
      action: 'downloadInlineData',
      mediaInfo: {
        url: `data:image/png;base64,${'x'.repeat(15000)}`,
        filename: 'perchance-org_evolens/perchance-org_evolens_001.png'
      }
    };

    const skipped = await new Promise((resolve) => {
      inlineBg.handleMessage(request, null, resolve);
    });
    expect(skipped).toEqual({ success: true, skipped: true });
    expect(downloads).toHaveLength(0);

    enabled = true;
    const saved = await new Promise((resolve) => {
      inlineBg.handleMessage(request, null, resolve);
    });
    expect(saved).toEqual({ success: true });
    expect(downloads).toHaveLength(1);
    expect(downloads[0].filename).toBe(request.mediaInfo.filename);
  });

  test('an inline item label replaces the generic numbered filename', async () => {
    const inlineBg = loadBackground();
    const downloads = [];
    inlineBg.chrome.storage.local.get = async () => ({ autoDownloadEnabled: true });
    inlineBg.chrome.downloads.download = async (options) => { downloads.push(options); };

    const response = await new Promise((resolve) => {
      inlineBg.handleMessage({
        action: 'downloadInlineData',
        mediaInfo: {
          url: `data:image/png;base64,${'x'.repeat(15000)}`,
          filename: 'feed/feed_001.png',
          title: 'A named inline item'
        }
      }, null, resolve);
    });

    expect(response).toEqual({ success: true });
    expect(downloads[0].filename).toMatch(
      /^feed\/A named inline item \[[a-f0-9]{8}\]\.png$/
    );
  });
});

describe('content-hash deduplication', () => {
  function setupDedup(options = {}) {
    const dedupBg = loadBackground(options);
    const state = {};
    const downloads = [];
    dedupBg.chrome.storage.local.get = async (keys) => {
      if (typeof keys === 'string') {
        return { [keys]: state[keys] };
      }
      return Object.fromEntries(keys.filter(key => key in state).map(key => [key, state[key]]));
    };
    dedupBg.chrome.storage.local.set = async (values) => { Object.assign(state, values); };
    dedupBg.chrome.downloads.download = async (options) => {
      downloads.push(options);
      return downloads.length;
    };
    dedupBg.chrome.downloads.search = async ({ id }) => [{
      id,
      state: 'complete',
      absolutePath: `D:\\DWhelper\\${downloads[id - 1].filename}`
    }];
    const storage = new dedupBg.DownloadStorage();
    storage.useMemoryStorage('test');
    return { dedupBg, storage, state, downloads };
  }

  async function stage(storage, id, content) {
    await storage.saveChunk(id, 0, Uint8Array.from(content).buffer);
  }

  test('the same bytes saved twice produce one browser download', async () => {
    const { storage, downloads } = setupDedup();
    await stage(storage, 'first', [1, 2, 3, 4]);
    await stage(storage, 'second', [1, 2, 3, 4]);

    const first = await storage.mergeChunks('first', 'same.webp');
    const second = await storage.mergeChunks('second', 'same.webp');

    expect(first.duplicate).toBeUndefined();
    expect(second).toEqual({
      duplicate: true,
      savedPath: 'D:\\DWhelper\\same.webp',
      filename: 'same.webp',
      unverified: true
    });
    expect(downloads).toHaveLength(1);
    expect(await storage.hashCount()).toBe(1);
  });

  test('different bytes still download normally', async () => {
    const { storage, downloads } = setupDedup();
    await stage(storage, 'first', [1, 2, 3, 4]);
    await stage(storage, 'different', [1, 2, 3, 5]);

    await storage.mergeChunks('first', 'first.webp');
    const different = await storage.mergeChunks('different', 'different.webp');

    expect(different.duplicate).toBeUndefined();
    expect(downloads).toHaveLength(2);
    expect(await storage.hashCount()).toBe(2);
  });

  test('simultaneous identical saves are stopped by the in-flight guard', async () => {
    const { storage, downloads } = setupDedup();
    await stage(storage, 'first', [9, 8, 7, 6]);
    await stage(storage, 'parallel', [9, 8, 7, 6]);

    const results = await Promise.all([
      storage.mergeChunks('first', 'first.webp'),
      storage.mergeChunks('parallel', 'parallel.webp')
    ]);

    expect(results.filter(result => result.duplicate)).toHaveLength(1);
    expect(downloads).toHaveLength(1);
  });

  test('large files fall back to the original URL when object URLs are unavailable', async () => {
    const { storage, downloads } = setupDedup();
    // Simulate a Firefox event page: createObjectURL exists (detected at load)
    // but throws at runtime, so the runtime check falls back to data URLs —
    // and a file past the data-URL gate must hand the browser the original URL
    // instead of failing the download.
    const original = URL.createObjectURL;
    URL.createObjectURL = () => { throw new Error('object URLs unavailable'); };
    try {
      await storage.saveChunk('large', 0, new Uint8Array(128 * 1024 * 1024 + 1).buffer);
      const result = await storage.mergeChunks('large', 'large.mp4', null, null, 'https://cdn.test/large.mp4');
      expect(downloads).toHaveLength(1);
      expect(downloads[0].url).toBe('https://cdn.test/large.mp4');
      expect(result.savedPath).toBeTruthy();
    } finally {
      URL.createObjectURL = original;
    }
  }, 30000);

  test('large onion merges use the hub instead of a sessionless browser download', async () => {
    const { dedupBg, storage, downloads } = setupDedup();
    const original = URL.createObjectURL;
    const calls = [];
    dedupBg.context.downloadViaHub = async (task) => {
      calls.push(task);
      return { jobId: 'job-onion', itemId: 'item-onion' };
    };
    URL.createObjectURL = () => { throw new Error('object URLs unavailable'); };
    try {
      await storage.saveChunk('onion-large', 0, new Uint8Array(128 * 1024 * 1024 + 1).buffer);
      const result = await storage.mergeChunks(
        'onion-large', 'preview.webm', null,
        { pageUrl: 'http://abys7hgqivwhvof33h44eoz674weqo34tccgq7ci6lec44nobuayinad.onion/videos/x' },
        'http://abys7hgqivwhvof33h44eoz674weqo34tccgq7ci6lec44nobuayinad.onion/previews/x_preview.webm');
      expect(result.hubHandoff).toBe(true);
      expect(downloads).toHaveLength(0);
      expect(calls).toHaveLength(1);
      expect(calls[0].pageUrl).toContain('/videos/');
    } finally {
      URL.createObjectURL = original;
    }
  }, 30000);

  test('small onion merges use a data URL in Gecko instead of an interruptible blob URL', async () => {
    const { dedupBg, storage, downloads } = setupDedup({
      manifest: { browser_specific_settings: { gecko: { id: 'gecko.test' } } }
    });
    dedupBg.chrome.offscreen = undefined;
    await stage(storage, 'onion-small', [1, 2, 3, 4]);
    const result = await storage.mergeChunks(
      'onion-small', 'preview.webm', null, null,
      'http://abys7hgqivwhvof33h44eoz674weqo34tccgq7ci6lec44nobuayinad.onion/previews/x_preview.webm');
    expect(downloads).toHaveLength(1);
    expect(downloads[0].url).toMatch(/^data:/);
    expect(result.savedPath).toBeTruthy();
  }, 30000);

  test('large files without a source URL still fail loudly', async () => {
    const { storage } = setupDedup();
    const original = URL.createObjectURL;
    URL.createObjectURL = () => { throw new Error('object URLs unavailable'); };
    try {
      await storage.saveChunk('large', 0, new Uint8Array(128 * 1024 * 1024 + 1).buffer);
      await expect(storage.mergeChunks('large', 'large.mp4')).rejects.toThrow(/too large/);
    } finally {
      URL.createObjectURL = original;
    }
  }, 30000);

  test('large manifest files still fail loudly — the browser would download the playlist, not the video', async () => {
    const { storage } = setupDedup();
    const original = URL.createObjectURL;
    URL.createObjectURL = () => { throw new Error('object URLs unavailable'); };
    try {
      await storage.saveChunk('large', 0, new Uint8Array(128 * 1024 * 1024 + 1).buffer);
      await expect(storage.mergeChunks('large', 'large.ts', null, null, 'https://cdn.test/master.m3u8')).rejects.toThrow(/too large/);
    } finally {
      URL.createObjectURL = original;
    }
  }, 30000);

  // The offscreen-document lane: a Chrome MV3 service worker has no
  // URL.createObjectURL, so the merged blob is streamed to offscreen-merge.js,
  // which assembles it, starts the download and revokes the URL itself. These
  // pin the worker side of that protocol; tests/offscreen-merge.test.js pins
  // the document side.
  function stubOffscreenLane(dedupBg, answer) {
    const created = [];
    const ports = [];
    dedupBg.chrome.offscreen = {
      hasDocument: async () => created.length > 0,
      createDocument: async (options) => { created.push(options); }
    };
    dedupBg.chrome.runtime.connect = () => {
      const listeners = [];
      const sent = [];
      const port = {
        sent,
        onMessage: {
          addListener: (fn) => listeners.push(fn),
          removeListener: () => {}
        },
        postMessage: (msg) => {
          const serialized = Buffer.byteLength(JSON.stringify(msg));
          if (serialized > 64 * 1024 * 1024) {
            throw new Error('Message exceeded maximum allowed size of 64MiB.');
          }
          sent.push(msg);
          if (msg.type === 'save' && answer !== undefined) {
            // The document answers synchronously: the sandbox clock fires
            // every timer on the next microtask, which would otherwise beat
            // any asynchronous answer to the wire.
            for (const fn of listeners.slice()) {
              fn(answer);
            }
          }
        },
        disconnect: () => {}
      };
      ports.push(port);
      return port;
    };
    return { created, ports };
  }

  test('the offscreen lane saves the merge when the service worker has no object URL', async () => {
    const { dedupBg, storage, downloads } = setupDedup();
    const { created, ports } = stubOffscreenLane(dedupBg, { type: 'saved', chromeDownloadId: 42 });
    // The document starts the download, so the worker's own downloads shim
    // stays empty; the path resolve still goes through chrome.downloads.search.
    dedupBg.chrome.downloads.search = async ({ id }) => [{
      id,
      state: 'complete',
      absolutePath: 'D:\\DWhelper\\merged.mp4'
    }];
    const original = URL.createObjectURL;
    URL.createObjectURL = () => { throw new Error('object URLs unavailable'); };
    try {
      // Phase 3 keeps the offscreen lane for merges at or under the port
      // ceiling; a manifest source the source-URL fallback would refuse means
      // only the offscreen lane can save this small merge.
      await storage.saveChunk('offscreen-big', 0, new Uint8Array(512 * 1024).buffer);
      const result = await storage.mergeChunks('offscreen-big', 'merged.mp4', null, null, 'https://cdn.test/master.m3u8');
      expect(result.chromeDownloadId).toBe(42);
      expect(result.savedPath).toBe('D:\\DWhelper\\merged.mp4');
      expect(downloads).toHaveLength(0);
      expect(created).toHaveLength(1);
      expect(created[0].reasons).toEqual(['BLOBS']);
      const port = ports[0];
      const save = port.sent.find(message => message.type === 'save');
      expect(save.filename).toBe('merged.mp4');
      const batches = port.sent.filter(message => message.type === 'chunk-batch');
      expect(batches.every(message => message.parts.every(part => typeof part === 'string'))).toBe(true);
      expect(batches.every(message => Buffer.byteLength(JSON.stringify(message)) <= 64 * 1024 * 1024)).toBe(true);
      const streamed = batches.reduce((total, message) => total + message.parts.reduce(
        (sum, part) => sum + Buffer.from(part, 'base64').byteLength, 0), 0);
      expect(streamed).toBe(512 * 1024);
    } finally {
      URL.createObjectURL = original;
    }
  }, 30000);

  test('the offscreen document without chrome.downloads hands the blob URL to the worker', async () => {
    const { dedupBg, storage, downloads } = setupDedup({
      setTimeoutFn: {
        setTimeout: (fn) => setImmediate(fn),
        clearTimeout: (handle) => clearImmediate(handle)
      }
    });
    stubOffscreenLane(dedupBg, {
      type: 'blob-url',
      url: 'blob:offscreen-test',
      filename: 'merged.mp4',
      conflictAction: 'uniquify'
    });
    const original = URL.createObjectURL;
    URL.createObjectURL = () => { throw new Error('object URLs unavailable'); };
    try {
      await storage.saveChunk('offscreen-fallback', 0, new Uint8Array(512 * 1024).buffer);
      const result = await storage.mergeChunks('offscreen-fallback', 'merged.mp4', null, null,
        'https://cdn.test/master.m3u8');
      expect(result.chromeDownloadId).toBe(1);
      expect(downloads).toHaveLength(1);
      expect(downloads[0].url).toBe('blob:offscreen-test');
      expect(downloads[0].filename).toBe('merged.mp4');
    } finally {
      URL.createObjectURL = original;
    }
  }, 30000);

  test('an offscreen lane that cannot start falls back to the data-URL lane', async () => {
    const { dedupBg, storage, downloads } = setupDedup();
    dedupBg.chrome.offscreen = {
      hasDocument: async () => false,
      createDocument: async () => { throw new Error('offscreen unavailable'); }
    };
    const original = URL.createObjectURL;
    URL.createObjectURL = () => { throw new Error('object URLs unavailable'); };
    try {
      await stage(storage, 'small', [1, 2, 3, 4]);
      const result = await storage.mergeChunks('small', 'small.webp');
      expect(downloads).toHaveLength(1);
      expect(downloads[0].url).toMatch(/^data:/);
      expect(result.savedPath).toBeTruthy();
    } finally {
      URL.createObjectURL = original;
    }
  });

  test('a large manifest fails loudly and names the refused hub handoff', async () => {
    const { dedupBg, storage } = setupDedup();
    dedupBg.chrome.offscreen = {
      hasDocument: async () => false,
      createDocument: async () => { throw new Error('offscreen unavailable'); }
    };
    const original = URL.createObjectURL;
    URL.createObjectURL = () => { throw new Error('object URLs unavailable'); };
    try {
      await storage.saveChunk('bigmanifest', 0, new Uint8Array(128 * 1024 * 1024 + 1).buffer);
      await expect(
        storage.mergeChunks('bigmanifest', 'big.ts', null, null, 'https://cdn.test/master.m3u8')
      ).rejects.toThrow(/too large[\s\S]*hub handoff was refused/);
    } finally {
      URL.createObjectURL = original;
    }
  }, 30000);

  test('an unverified browser path is neither retried nor remembered as content', async () => {
    const { dedupBg, storage, downloads } = setupDedup();
    dedupBg.chrome.downloads.search = async ({ id }) => [{ id, state: 'interrupted' }];
    await stage(storage, 'unverified', [4, 3, 2, 1]);

    const result = await storage.mergeChunks('unverified', 'unverified.mp4');

    expect(result.savedPath).toBe(null);
    expect(downloads).toHaveLength(1);
    expect(await storage.hashCount()).toBe(0);
  });

  test('an active browser download finishes through its terminal event after the poll budget', async () => {
    const pendingBg = loadBackground({ setTimeoutFn: manualTimers() });
    let onChange = null;
    let complete = false;
    pendingBg.chrome.downloads.onChanged.addListener = (fn) => { onChange = fn; };
    pendingBg.chrome.downloads.onChanged.removeListener = () => {};
    pendingBg.chrome.downloads.search = async ({ id }) => [complete
      ? { id, state: 'complete', absolutePath: 'D:\\DWhelper\\event.mp4' }
      : { id, state: 'in_progress', bytesReceived: 0 }];

    const pending = pendingBg.downloadEngine.storage.resolveSavedPath(55, 0);
    expect(onChange).toBeTruthy();
    complete = true;
    onChange({ id: 55, state: { current: 'complete' } });

    await expect(pending).resolves.toBe('D:\\DWhelper\\event.mp4');
  });

  test('concurrent saves keep each download path outcome attached to its own id', async () => {
    const { dedupBg, storage } = setupDedup();
    const resolvers = new Map();
    let markBothSearching;
    const bothSearching = new Promise(resolve => { markBothSearching = resolve; });
    dedupBg.chrome.downloads.download = async (options) => options.url.includes('one') ? 1 : 2;
    dedupBg.chrome.downloads.search = ({ id }) => new Promise(resolve => {
      resolvers.set(id, resolve);
      if (resolvers.size === 2) markBothSearching();
    });

    const one = storage.startDownload('https://cdn.test/one.mp4', 'one.mp4');
    const two = storage.startDownload('https://cdn.test/two.mp4', 'two.mp4');
    await bothSearching;
    resolvers.get(1)([{ id: 1, state: 'complete', absolutePath: 'D:/DWhelper/one.mp4' }]);
    resolvers.get(2)([{ id: 2, state: 'complete' }]);

    const [first, second] = await Promise.all([one, two]);
    expect(first).toEqual(expect.objectContaining({
      chromeDownloadId: 1,
      savedPath: 'D:/DWhelper/one.mp4',
      pathOutcome: 'path'
    }));
    expect(second).toEqual(expect.objectContaining({
      chromeDownloadId: 2,
      savedPath: null,
      pathOutcome: 'complete-no-path'
    }));
  });

  test('an unanswered Save As prompt times out with a pending-user receipt', async () => {
    const timers = [];
    const saveBg = loadBackground({
      setTimeoutFn: {
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: () => {}
      }
    });
    saveBg.chrome.downloads.search = async ({ id }) => [{ id, state: 'in_progress' }];
    saveBg.chrome.downloads.onChanged.addListener = () => {};
    saveBg.chrome.downloads.onChanged.removeListener = () => {};

    const pending = saveBg.downloadEngine.storage.resolveSavedPath(56, 0);
    const timeout = timers.find(timer => timer.ms === 120000);
    expect(timeout).toBeDefined();
    timeout.fn();

    await expect(pending).resolves.toBe(null);
    expect(saveBg.downloadEngine.storage.lastPathOutcome).toBe('pending-user');
  });

  test('a byte-producing download times out as active-transfer, not Save As', async () => {
    const timers = [];
    const activeBg = loadBackground({
      setTimeoutFn: {
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: () => {}
      }
    });
    activeBg.chrome.downloads.search = async ({ id }) => [{
      id, state: 'in_progress', bytesReceived: 4096
    }];
    activeBg.chrome.downloads.onChanged.addListener = () => {};
    activeBg.chrome.downloads.onChanged.removeListener = () => {};

    const pending = activeBg.downloadEngine.storage.resolveSavedPath(57, 0);
    timers.find(timer => timer.ms === 120000).fn();

    await expect(pending).resolves.toBe(null);
    expect(activeBg.downloadEngine.storage.lastPathOutcome).toBe('active-transfer');
  });

  test('a failed in-flight hash lets the concurrent copy save instead of skipping it', async () => {
    const { dedupBg, storage, downloads } = setupDedup();
    dedupBg.chrome.downloads.search = async ({ id }) => [id === 1
      ? { id, state: 'interrupted' }
      : { id, state: 'complete', absolutePath: 'D:\\DWhelper\\second.mp4' }];
    await stage(storage, 'first-fails', [8, 8, 8]);
    await stage(storage, 'second-saves', [8, 8, 8]);

    const results = await Promise.all([
      storage.mergeChunks('first-fails', 'first.mp4'),
      storage.mergeChunks('second-saves', 'second.mp4')
    ]);

    expect(results.map(result => result.savedPath)).toEqual(expect.arrayContaining([
      null,
      'D:\\DWhelper\\second.mp4'
    ]));
    expect(downloads).toHaveLength(2);
    expect(await storage.hashCount()).toBe(1);
  });

  // The index used to be one storage key rewritten in full per save, so a
  // concurrent read-modify-write dropped entries; an unrecorded hash is exactly
  // what lets the same bytes land again as "(1)".."(N)".
  test('concurrent writes to the hash index keep every entry', async () => {
    const { dedupBg } = setupDedup();
    const storage = dedupBg.downloadEngine.storage;
    storage.useMemoryStorage('test');

    await Promise.all(['aa', 'bb', 'cc', 'dd', 'ee'].map((seed, index) =>
      dedupBg.rememberContentHash(seed.repeat(32), `f${index}.webp`, `D:/DWhelper/f${index}.webp`)
    ));

    expect(await storage.hashCount()).toBe(5);
  });

  // Unbounded growth was the other half of the problem: the store has a size
  // ceiling, and a failed write loses the entry rather than reporting anything.
  test('the hash index evicts the oldest entries past its cap', async () => {
    const { dedupBg } = setupDedup();
    const storage = dedupBg.downloadEngine.storage;
    storage.useMemoryStorage('test');
    for (let index = 0; index <= dedupBg.CONTENT_HASH_LIMIT; index++) {
      storage.memory.hashes.set(`seed${index}`, { hash: `seed${index}`, at: index });
    }

    await storage.rememberHash('newest', 'n.webp', 'D:/DWhelper/n.webp');

    expect(await storage.hashCount()).toBe(dedupBg.CONTENT_HASH_LIMIT);
    expect(storage.memory.hashes.has('seed0')).toBe(false);
    expect(storage.memory.hashes.has('newest')).toBe(true);
  });

  test('the legacy storage.local index is imported once and removed', async () => {
    const { dedupBg } = setupDedup();
    const storage = dedupBg.downloadEngine.storage;
    storage.useMemoryStorage('test');
    const hash = 'ab'.repeat(32);
    dedupBg.chrome.storage.local.get = async () => ({
      contentHashIndex: { [hash]: { filename: 'old.webp', savedPath: 'D:/DWhelper/old.webp' } }
    });
    let removed = null;
    dedupBg.chrome.storage.local.remove = async (key) => { removed = key; };

    await dedupBg.downloadEngine.migrateContentHashIndex();

    expect(await storage.findHash(hash)).toEqual(
      expect.objectContaining({ filename: 'old.webp', savedPath: 'D:/DWhelper/old.webp' })
    );
    expect(removed).toBe('contentHashIndex');
  });

  test('a missing legacy artifact quarantines its receipt and permits a retry', async () => {
    const { dedupBg, storage } = setupDedup();
    const hash = '12'.repeat(32);
    const posted = [];
    dedupBg.chrome.runtime.connectNative = () => hostPort(posted, {
      success: true,
      exists: false,
      matches: false
    });
    await storage.rememberHash(hash, 'old.mp4', 'D:/DWhelper/old.mp4');

    expect(await storage.findHash(hash)).toBe(null);
    expect(storage.memory.hashes.get(hash)).toEqual(expect.objectContaining({
      quarantined: true,
      quarantineReason: 'missing-file'
    }));
    expect(await storage.findHash(hash)).toBe(null);
    expect(posted.filter(message => message.action === 'statFile')).toHaveLength(1);
    expect(posted.filter(message => message.action === 'verifyFile')).toHaveLength(0);
  });

  test.each([
    '/mnt/library/old.mp4',
    '\\\\server\\library\\old.mp4'
  ])('an absolute non-drive receipt is verified too: %s', async (savedPath) => {
    const { dedupBg, storage } = setupDedup();
    const hash = '78'.repeat(32);
    const posted = [];
    dedupBg.chrome.runtime.connectNative = () => hostPort(posted, {
      success: true,
      exists: false,
      matches: false
    });
    await storage.rememberHash(hash, 'old.mp4', savedPath);

    expect(await storage.findHash(hash)).toBe(null);
    expect(posted.find(message => message.action === 'statFile').path).toBe(savedPath);
    expect(storage.memory.hashes.get(hash).quarantineReason).toBe('missing-file');
  });

  test('modified content quarantines even a receipt previously marked verified', async () => {
    const { dedupBg, storage } = setupDedup();
    const hash = '34'.repeat(32);
    const posted = [];
    dedupBg.chrome.runtime.connectNative = () => hostPort(posted, {
      success: true,
      exists: true,
      matches: false,
      sha256: 'ff'.repeat(32)
    });
    await storage.rememberHash(hash, 'corrupt.mp4', 'D:/DWhelper/corrupt.mp4', true);

    expect(await storage.findHash(hash)).toBe(null);
    expect(posted.find(message => message.action === 'verifyFile')).toEqual(expect.objectContaining({
      action: 'verifyFile',
      path: 'D:/DWhelper/corrupt.mp4',
      sha256: hash
    }));
    expect(storage.memory.hashes.get(hash).quarantineReason).toBe('sha256-mismatch');
  });

  test('a matching disk digest keeps the receipt and marks it verified', async () => {
    const { dedupBg, storage } = setupDedup();
    const hash = '56'.repeat(32);
    dedupBg.chrome.runtime.connectNative = () => hostPort([], {
      success: true,
      exists: true,
      matches: true,
      sha256: hash
    });
    await storage.rememberHash(hash, 'good.mp4', 'D:/DWhelper/good.mp4');

    const receipt = await storage.findHash(hash);
    expect(receipt).toEqual(expect.objectContaining({
      savedPath: 'D:/DWhelper/good.mp4',
      verified: true
    }));
    expect(receipt.quarantined).not.toBe(true);
  });

  test('an unchanged file reuses its verified hash and an mtime change rehashes', async () => {
    const { dedupBg, storage } = setupDedup();
    const hash = '9a'.repeat(32);
    let modifiedAt = 1000;
    let hashes = 0;
    dedupBg.chrome.runtime.connectNative = () => hostPort([], message => {
      if (message.action === 'ping') return { success: true };
      if (message.action === 'statFile') {
        return { success: true, exists: true, size: 5, modifiedAt };
      }
      if (message.action === 'verifyFile') {
        hashes += 1;
        return { success: true, exists: true, size: 5, modifiedAt, matches: true, sha256: hash };
      }
      return { success: false, error: 'unexpected action' };
    });
    await storage.rememberHash(hash, 'cached.mp4', 'D:/DWhelper/cached.mp4');

    expect((await storage.findHash(hash)).receiptVerified).toBe(true);
    const row = storage.memory.hashes.get(hash);
    expect((await storage.verifyReceipt(row, hash)).cached).toBe(true);
    expect(hashes).toBe(1);

    modifiedAt = 2000;
    expect((await storage.verifyReceipt(row, hash)).cached).toBe(false);
    expect(hashes).toBe(2);
    await storage.rememberHash(hash, 'cached.mp4', 'D:/DWhelper/cached.mp4', true);
    expect((await storage.verifyReceipt(row, hash)).cached).toBe(false);
    expect(hashes).toBe(3);
  });

  test('an unverifiable receipt is returned with an explicit unverified state', async () => {
    const { storage } = setupDedup();
    await storage.rememberHash('ab'.repeat(32), 'relative.mp4', 'relative.mp4');
    const row = await storage.findHash('ab'.repeat(32));
    expect(row.receiptVerified).toBe(false);
    expect(row.receiptVerification).toBe('no-absolute-path');
  });

  test('inline data with identical bytes is skipped too', async () => {
    const { dedupBg, downloads } = setupDedup();
    const request = {
      action: 'downloadInlineData',
      mediaInfo: {
        url: `data:image/png;base64,${Buffer.from('same-inline-content'.repeat(1000)).toString('base64')}`,
        filename: 'feed/repeated.png'
      }
    };
    const send = () => new Promise(resolve => {
      dedupBg.handleMessage(request, null, resolve);
    });

    expect(await send()).toEqual({ success: true });
    expect(await send()).toEqual({
      success: true,
      skipped: true,
      reason: 'duplicate-content',
      savedPath: 'feed/repeated.png',
      unverified: true
    });
    expect(downloads).toHaveLength(1);
  });

  test('an inline twin waits for a failed first save and then downloads', async () => {
    const { dedupBg } = setupDedup();
    const request = {
      action: 'downloadInlineData',
      mediaInfo: {
        url: `data:image/png;base64,${Buffer.from('inline-race-content'.repeat(1000)).toString('base64')}`,
        filename: 'feed/race.png'
      }
    };
    let attempts = 0;
    let rejectFirst;
    let rejectRetry;
    let markFirstStarted;
    let markRetryStarted;
    const firstStarted = new Promise(resolve => { markFirstStarted = resolve; });
    const retryStarted = new Promise(resolve => { markRetryStarted = resolve; });
    dedupBg.chrome.downloads.download = async () => {
      attempts += 1;
      if (attempts === 1) {
        markFirstStarted();
        return new Promise((resolve, reject) => { rejectFirst = reject; });
      }
      if (attempts === 2) {
        markRetryStarted();
        return new Promise((resolve, reject) => { rejectRetry = reject; });
      }
      return attempts;
    };
    const send = () => new Promise(resolve => {
      dedupBg.handleMessage(request, null, resolve);
    });

    const first = send();
    await firstStarted;
    rejectFirst(new Error('first browser save failed'));
    await retryStarted;
    const second = send();
    rejectRetry(new Error('headerless retry failed'));

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.success).toBe(false);
    expect(secondResult).toEqual({ success: true });
    expect(attempts).toBe(3);
  });

  function nativeMergeScene(options = {}) {
    const scene = setupDedup();
    scene.state.storageLocation = 'custom';
    scene.state.customLocationPath = 'D:/Library';
    const posted = [];
    const state = {
      current: [],
      commits: 0,
      aborts: 0,
      starts: 0,
      output: 'D:/Library/native.bin'
    };
    const respond = (message) => {
      if (message.action === 'ping' || message.action === 'logEvent') return { success: true };
      if (message.action === 'mergeStart') {
        if (options.refuseStart) return { success: false, error: 'output refused' };
        state.starts += 1;
        state.current = [];
        return { success: true, mergeId: `merge-${state.starts}` };
      }
      if (message.action === 'mergeAppend') {
        const bytes = Buffer.from(message.base64, 'base64');
        state.current.push(bytes);
        return { success: true, bytesAccepted: bytes.length };
      }
      if (message.action === 'mergeFinish') {
        const bytes = Buffer.concat(state.current);
        return {
          success: true,
          output: state.output,
          size: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex')
        };
      }
      if (message.action === 'mergeCommit') {
        state.commits += 1;
        return { success: true, output: state.output };
      }
      if (message.action === 'mergeAbort') {
        state.aborts += 1;
        return { success: true };
      }
      const bytes = Buffer.concat(state.current);
      if (message.action === 'statFile') {
        return { success: true, exists: true, size: bytes.length, modifiedAt: 1000 };
      }
      if (message.action === 'verifyFile') {
        return {
          success: true,
          exists: true,
          size: bytes.length,
          modifiedAt: 1000,
          matches: message.sha256 === createHash('sha256').update(bytes).digest('hex')
        };
      }
      return { success: false, error: `unexpected ${message.action}` };
    };
    scene.dedupBg.chrome.runtime.connectNative = () => hostPort(posted, respond);
    return { ...scene, state, posted };
  }

  test('native merge splits, writes, hashes and commits without a browser download', async () => {
    const { storage, state, downloads } = nativeMergeScene();
    await storage.saveChunk('native', 0, new Uint8Array(1024 * 1024 + 17).fill(7).buffer);
    await storage.saveChunk('native', 1, Uint8Array.from([9, 8]).buffer);

    const result = await storage.mergeChunks('native', 'native.bin');

    expect(result).toEqual(expect.objectContaining({
      savedPath: 'D:/Library/native.bin',
      chromeDownloadId: null,
      absoluteTarget: null
    }));
    expect(state.current.map(piece => piece.length)).toEqual([1024 * 1024, 17, 2]);
    expect(state.commits).toBe(1);
    expect(state.aborts).toBe(0);
    expect(downloads).toHaveLength(0);
    const hash = createHash('sha256').update(Buffer.concat(state.current)).digest('hex');
    expect(storage.memory.hashes.get(hash).verified).toBe(true);
  });

  test('an identical native merge aborts its duplicate output', async () => {
    const { storage, state, posted } = nativeMergeScene();
    await stage(storage, 'native-first', [4, 5, 6]);
    await stage(storage, 'native-second', [4, 5, 6]);

    await storage.mergeChunks('native-first', 'native.bin');
    const second = await storage.mergeChunks('native-second', 'native.bin');

    expect(second).toEqual(expect.objectContaining({
      duplicate: true,
      savedPath: 'D:/Library/native.bin',
      unverified: false
    }));
    expect(state.commits).toBe(1);
    expect({
      count: state.aborts,
      ids: posted.filter(message => message.action === 'mergeAbort').map(message => message.mergeId)
    }).toEqual({ count: 1, ids: ['merge-2'] });
  });

  test('a refused native merge falls back to the existing browser lane', async () => {
    const { storage, state, downloads } = nativeMergeScene({ refuseStart: true });
    await stage(storage, 'fallback', [1, 2, 3]);
    expect(await storage.mergeChunks('fallback', 'fallback.bin')).toBeDefined();
    expect(state.starts).toBe(0);
    expect(downloads).toHaveLength(1);
  });
});

test('completed tab grouping ignores closed tabs and retries a busy tab', async () => {
  const tabBg = loadBackground();
  let missingCalls = 0;
  tabBg.chrome.tabs.group = async () => {
    missingCalls += 1;
    throw new Error('No tab with id: 42');
  };
  await expect(tabBg.moveTabToCompleted(42, 'Completed')).resolves.toBe(false);
  expect(missingCalls).toBe(1);

  let attempts = 0;
  tabBg.chrome.tabs.group = async () => {
    attempts += 1;
    if (attempts === 1) {
      throw new Error('Tabs cannot be edited right now (user may be dragging a tab).');
    }
    return 7;
  };
  tabBg.chrome.tabGroups = { query: async () => [], update: async () => ({}) };
  await expect(tabBg.moveTabToCompleted(42, 'Completed')).resolves.toBe(true);
  expect(attempts).toBe(2);
});

describe('browser download outcomes stay separate from transfer failures', () => {
  test.each([
    ['search-failed', 'awaiting-browser', /downloads API could not be read/],
    ['pending-user', 'awaiting-browser', /waiting for a Save As choice/],
    ['active-transfer', 'awaiting-browser', /still receiving bytes/],
    ['complete-no-path', 'complete-no-path', /completed the download[\s\S]*no readable path/]
  ])('%s produces the non-failure state %s', async (outcome, status, message) => {
    const outcomeBg = loadBackground();
    const stored = {};
    outcomeBg.chrome.storage.local.get = async (keys) => {
      if (typeof keys === 'string') return { [keys]: stored[keys] };
      return Object.fromEntries(keys.filter(key => key in stored).map(key => [key, stored[key]]));
    };
    outcomeBg.chrome.storage.local.set = async (values) => { Object.assign(stored, values); };
    outcomeBg.chrome.runtime.sendMessage = async () => {};
    const updates = [];
    const engine = outcomeBg.downloadEngine;
    engine.updateDownloadIgnoreMissing = async (id, update) => { updates.push({ id, ...update }); };
    const task = {
      id: `task-${outcome}`,
      url: 'https://cdn.test/clip.mp4',
      canonicalKey: 'https://cdn.test/clip.mp4',
      filename: 'clip.mp4'
    };
    const error = outcomeBg.browserDownloadOutcomeError(outcome, task.url);

    expect(error.downloadOutcome).toBe(outcome);
    expect(error.message).toMatch(message);
    expect(await outcomeBg.settleBrowserDownloadOutcome(engine, task, error)).toBe(true);
    expect(task.status).toBe(status);
    expect(updates[0]).toEqual(expect.objectContaining({ status, browserOutcome: outcome }));
    expect(updates[0].status).not.toBe('failed');
  });
  test('the direct HTTP lane preserves the storage path outcome', async () => {
    const directBg = loadBackground();
    directBg.chrome.storage.local.get = async () => ({ autoLibraryTarget: false });
    const engine = directBg.downloadEngine;
    engine.storage.useMemoryStorage('test');
    engine.updateDownloadIgnoreMissing = async () => {};
    engine.getFileMetadata = async () => ({
      status: 200,
      contentType: 'video/mp4',
      size: directBg.DIRECT_STREAM_MIN_BYTES + 1,
      supportsRange: false
    });
    engine.storage.startDownload = async () => ({
      chromeDownloadId: 91,
      savedPath: null,
      pathOutcome: 'search-failed'
    });

    const outcome = await engine.runHttpDownload({
      id: 'direct-outcome',
      url: 'https://cdn.test/clip.mp4',
      filename: 'clip.mp4'
    }).catch(error => error);
    expect(outcome.message).toMatch(/downloads API could not be read/);
    expect(outcome.downloadOutcome).toBe('search-failed');
  });
});

describe('image and GIF batch queueing', () => {
  test('a video manifest does not remove 100 distinct images from detection', () => {
    const imageBg = loadBackground();
    const media = new Map();
    media.set('https://cdn.test/stream/master.m3u8', {
      url: 'https://cdn.test/stream/master.m3u8',
      mimeType: 'application/vnd.apple.mpegurl',
      size: null,
      timestamp: 1
    });
    const extensions = ['gif', 'webp', 'png', 'jpg'];
    for (let i = 0; i < 100; i++) {
      const url = `https://cdn.test/media/${1000 + Math.floor(i / 4)}.${extensions[i % 4]}`;
      media.set(url, { url, mimeType: `image/${extensions[i % 4]}`, size: 5000, timestamp: i + 2 });
    }
    imageBg.detectedMediaByTab.set(1, media);

    const detected = imageBg.getDetectedMediaForTab(1);

    expect(detected).toHaveLength(101);
    expect(detected.filter(item => /^image\//.test(item.mimeType))).toHaveLength(100);
    expect(new Set(detected.map(item => item.url)).size).toBe(101);
  });

  test('100 distinct image URLs queue once each regardless of format or numeric id', async () => {
    const queueBg = loadBackground();
    const state = {};
    queueBg.chrome.storage.local.get = async (keys) => {
      if (typeof keys === 'string') {
        return { [keys]: state[keys] };
      }
      return Object.fromEntries(keys.filter(key => key in state).map(key => [key, state[key]]));
    };
    queueBg.chrome.storage.local.set = async (values) => { Object.assign(state, values); };
    queueBg.downloadEngine.storage.useMemoryStorage('test');
    queueBg.downloadEngine.processQueue = () => {};
    const extensions = ['gif', 'webp', 'png', 'jpg'];
    const urls = Array.from({ length: 100 }, (_, i) =>
      `https://cdn.test/media/${1000 + Math.floor(i / 4)}.${extensions[i % 4]}`
    );
    const add = () => urls.map(url => queueBg.downloadEngine.addToQueue({
      url,
      pageUrl: 'https://feed.test/gallery',
      title: 'Gallery item'
    }));

    const firstIds = await Promise.all(add());
    const secondIds = await Promise.all(add());

    expect(firstIds.every(Boolean)).toBe(true);
    expect(new Set(firstIds).size).toBe(100);
    expect(queueBg.downloadEngine.downloadQueue.items).toHaveLength(100);
    expect(secondIds.every(id => id === null)).toBe(true);
    expect(queueBg.downloadEngine.downloadQueue.items).toHaveLength(100);
  });
});

describe('the worker refuses stills on video tasks', () => {
  function bootQueue() {
    const bg = loadBackground();
    const state = {};
    bg.chrome.storage.local.get = async (keys) => {
      if (typeof keys === 'string') {
        return { [keys]: state[keys] };
      }
      return Object.fromEntries(keys.filter(key => key in state).map(key => [key, state[key]]));
    };
    bg.chrome.storage.local.set = async (values) => { Object.assign(state, values); };
    bg.downloadEngine.storage.useMemoryStorage('test');
    bg.downloadEngine.processQueue = () => {};
    return bg;
  }

  const AVATAR = 'https://pmvhavencloud.test/profiles/67d112de1bb17bec8c2423a2_Petitejb.jpg';
  const CLIP = 'https://pmvhavencloud.test/videos/1796347166516_uq2oe.mp4';

  test('a video task pointing at a bare still is refused with a named class', async () => {
    const bg = bootQueue();
    const report = { junk: null };
    const id = await bg.downloadEngine.addToQueue({
      url: AVATAR, pageUrl: 'https://pmvhaven.test/video/x', kind: 'video', title: 'Watch Page'
    }, report);
    expect(id).toBeNull();
    expect(report.junk).toBe('still-image');
    expect(bg.downloadEngine.downloadQueue.items).toHaveLength(0);
  });

  test('a wire video claim outranks the still-shaped URL', async () => {
    const bg = bootQueue();
    const id = await bg.downloadEngine.addToQueue({
      url: AVATAR, pageUrl: 'https://pmvhaven.test/video/x', kind: 'video', mimeType: 'video/mp4'
    });
    expect(id).toBeTruthy();
    expect(bg.downloadEngine.downloadQueue.items).toHaveLength(1);
  });

  test('photo-first queueing is untouched: image and kindless stills pass', async () => {
    const bg = bootQueue();
    const image = await bg.downloadEngine.addToQueue({
      url: AVATAR, pageUrl: 'https://photos.test/post/1', kind: 'image'
    });
    const kindless = await bg.downloadEngine.addToQueue({
      url: AVATAR.replace('Petitejb', 'Other'), pageUrl: 'https://photos.test/post/2'
    });
    expect(image).toBeTruthy();
    expect(kindless).toBeTruthy();
    expect(bg.downloadEngine.downloadQueue.items).toHaveLength(2);
  });

  test('a real video on a video task is untouched', async () => {
    const bg = bootQueue();
    const id = await bg.downloadEngine.addToQueue({
      url: CLIP, pageUrl: 'https://pmvhaven.test/video/x', kind: 'video'
    });
    expect(id).toBeTruthy();
  });

  test('the Bypass flag rides the queued task to the lane that spends it', async () => {
    const bg = bootQueue();
    const id = await bg.downloadEngine.addToQueue({
      url: CLIP, pageUrl: 'https://pmvhaven.test/video/x', bypass: true
    });
    const queued = bg.downloadEngine.downloadQueue.items.find((task) => task.id === id);
    expect(queued.bypass).toBe(true);
  });
});

// E5 in EXPECTATIONS.md — "a video you queue is a video you get, on real
// pages." The 2026-12-09 morning, replayed at the seam that lied: the queue
// and the library record. Fifteen boyfriendtv videos queued into a 403 session
// and a pmvhaven avatar saved as a 523 KB "video" because the sidecar said
// kind: video over a .jpg sourceUrl. The invariant: what the library holds for
// a video task is a VIDEO — honest kind, honest source, honest page — and a
// still never rides in wearing a video's name, nor a drop happen in silence.
describe('E5 — a video you queue is a video you get, on real pages', () => {
  function bootQueue() {
    const bg = loadBackground();
    const state = {};
    bg.chrome.storage.local.get = async (keys) => {
      if (typeof keys === 'string') {
        return { [keys]: state[keys] };
      }
      return Object.fromEntries(keys.filter(key => key in state).map(key => [key, state[key]]));
    };
    bg.chrome.storage.local.set = async (values) => { Object.assign(state, values); };
    bg.downloadEngine.storage.useMemoryStorage('test');
    bg.downloadEngine.processQueue = () => {};
    return bg;
  }

  // The morning corpus, verbatim shapes: a boyfriendtv signed HLS manifest, a
  // pmvhaven progressive clip, and the avatar that wore the clip's name.
  const BOYFRIENDTV = 'https://cdn.boyfriendtv.com/key=tok+en,end=1893456000/media=hls4A/2022-10/x.mp4.m3u8';
  const PMV_CLIP = 'https://pmvhavencloud.test/videos/1796347166516_uq2oe.mp4';
  const PMV_AVATAR = 'https://pmvhavencloud.test/profiles/67d112de1bb17bec8c2423a2_Petitejb.jpg';
  const PAGE = 'https://pmvhaven.test/video/x';

  test('a real boyfriendtv manifest lands as an honest video record', async () => {
    const bg = bootQueue();
    const id = await bg.downloadEngine.addToQueue({
      url: BOYFRIENDTV, pageUrl: PAGE, kind: 'video', title: 'Watch Page'
    });
    expect(id).toBeTruthy();
    const record = bg.sidecarRecord(bg.downloadEngine.downloadQueue.items[0]);
    expect(record.kind).toBe('video');
    expect(record.sourceUrl).toBe(BOYFRIENDTV);
    expect(record.pageUrl).toBe(PAGE);
  });

  test('a real pmvhaven clip lands as an honest video record', async () => {
    const bg = bootQueue();
    await bg.downloadEngine.addToQueue({
      url: PMV_CLIP, pageUrl: PAGE, kind: 'video', title: 'Watch Page'
    });
    const record = bg.sidecarRecord(bg.downloadEngine.downloadQueue.items[0]);
    expect(record.kind).toBe('video');
    expect(record.sourceUrl).toBe(PMV_CLIP);
    expect(record.pageUrl).toBe(PAGE);
  });

  test('the morning avatar never rides a video task into the library', async () => {
    const bg = bootQueue();
    const report = { junk: null };
    const id = await bg.downloadEngine.addToQueue({
      url: PMV_AVATAR, pageUrl: PAGE, kind: 'video', title: 'Watch Page'
    }, report);
    expect(id).toBeNull();
    expect(report.junk).toBe('still-image');   // named, not silent
    expect(bg.downloadEngine.downloadQueue.items).toHaveLength(0);
  });

  test('the library holds no still under a video name — the corpus invariant', async () => {
    const bg = bootQueue();
    for (const url of [BOYFRIENDTV, PMV_CLIP, PMV_AVATAR]) {
      await bg.downloadEngine.addToQueue({
        url, pageUrl: PAGE, kind: 'video', title: 'Watch Page'
      }, { junk: null });
    }
    // Whatever the library holds, every entry is a video over a video source.
    expect(bg.downloadEngine.downloadQueue.items).toHaveLength(2);   // the avatar was refused
    for (const item of bg.downloadEngine.downloadQueue.items) {
      const record = bg.sidecarRecord(item);
      expect(record.kind).toBe('video');
      expect(record.sourceUrl).toMatch(/\.(mp4|m3u8|mpd|webm)(\?|$)/);
    }
  });
});

function bytes(...rest) {
  return Uint8Array.from(rest);
}

describe('numeric settings coercion (v2.1.1 slider safety)', () => {
  test('non-numeric values fall back to the default', () => {
    expect(bg.coerceNumericSetting('abc', 'concurrentDownloads')).toBe(3);
  });

  test('values below the minimum fall back to the default', () => {
    // chunkSize 0 used to slip through the `|| DEFAULT` zero-trap.
    expect(bg.coerceNumericSetting(0, 'chunkSize')).toBe(1);
    expect(bg.coerceNumericSetting(0.01, 'chunkSize')).toBe(1);
  });

  test('values above the maximum clamp instead of rejecting', () => {
    expect(bg.coerceNumericSetting(99, 'retryAttempts')).toBe(10);
    expect(bg.coerceNumericSetting(20, 'concurrentDownloads')).toBe(8);
  });

  test('numeric strings are accepted', () => {
    expect(bg.coerceNumericSetting('2', 'concurrentDownloads')).toBe(2);
  });

  test('unbounded ranges keep high values', () => {
    expect(bg.coerceNumericSetting(50, 'chunkSize')).toBe(50);
  });
});

describe('filename sanitising (v2.0 path-escape guard)', () => {
  test('path and shell metacharacters are stripped, not replaced', () => {
    expect(bg.sanitizeFilename('a/b:c*?<>|"\\d')).toBe('abcd');
  });

  test('whitespace collapses and empty input falls back', () => {
    expect(bg.sanitizeFilename('  two   spaces  ')).toBe('two spaces');
    expect(bg.sanitizeFilename('')).toBe('');
    expect(bg.sanitizeFilename(null)).toBe('');
  });

  test('names are capped at 100 characters', () => {
    const long = 'x'.repeat(200);
    expect(bg.sanitizeFilename(long)).toBe('x'.repeat(100));
  });
});

describe('video-id derivation (v2.1.3 dedup identity)', () => {
  test('tokenised media URLs yield the trailing numeric id', () => {
    const result = bg.deriveVideoId('https://members.site/get_file/5/14843703.mp4');
    expect(result.id).toBe('14843703');
    expect(result.fromPage).toBe(false);
  });

  test('query-parameter ids win over the path scan', () => {
    const url = 'https://g.test/watch?viewkey=fnord12345';
    const result = bg.deriveVideoId(url, url);
    expect(result.id).toBe('fnord12345');
    expect(result.fromPage).toBe(true);
  });

  test('short opaque path segments are not treated as ids', () => {
    expect(bg.deriveVideoId('https://site.test/a/b/c.mp4')).toBe(null);
  });

  test('same-resolution trailers from different tabs queue independently', async () => {
    const scoped = loadBackground();
    scoped.chrome.storage.local.get = async () => ({});
    scoped.chrome.storage.local.set = async () => {};
    scoped.downloadEngine.storage.useMemoryStorage('test');
    scoped.downloadEngine.processQueue = () => {};
    const a = 'https://video-nss.flixcdn.com/sign/z2/z2Z53a/trailer/1080.mp4';
    const b = 'https://video-nss.flixcdn.com/sign/7l/7l20B1/trailer/1080.mp4';
    const first = await scoped.downloadEngine.addToQueue({
      url: a, pageUrl: 'https://faphouse.com/videos/z2Z53a', title: 'Tab A', force: true
    });
    const second = await scoped.downloadEngine.addToQueue({
      url: b, pageUrl: 'https://faphouse.com/videos/heartbreak-dakota-sadness-passion-7l20B1', title: 'Tab B', force: true
    });
    expect(second).not.toBe(first);
    const rows = await scoped.downloadEngine.storage.getAllDownloads();
    expect(new Set(rows.map(row => row.assetKey)).size).toBe(2);
  });
});

describe('title-based naming (v2.1.4)', () => {
  test('a real title names the file; the id is no longer appended', () => {
    expect(bg.composeTitleWithId('My Movie', 'abc123')).toBe('My Movie');
  });

  test('generic titles fall back to the id', () => {
    expect(bg.composeTitleWithId('video', 'xyz789')).toBe('xyz789');
    expect(bg.composeTitleWithId('deadbeef12', 'xyz789')).toBe('xyz789');
  });

  test('nothing usable yields null', () => {
    expect(bg.composeTitleWithId(null, null)).toBe(null);
  });

  test('the build falls back through the template, then the title, then default', () => {
    expect(
      bg.buildDownloadFilename({ title: 'T t', id: 'i1', ext: '.mp4', template: '{title} [{id}].{ext}' })
    ).toBe('T t [i1].mp4');
    expect(bg.buildDownloadFilename({ title: 'video', id: 'abc123' })).toBe('abc123');
    expect(bg.buildDownloadFilename({ title: null, id: null })).toBe('downloaded_media');
  });

  test('only a later distinct same-title feed item gets an asset suffix', () => {
    expect(bg.buildDownloadFilename({
      title: 'Same title', id: 'asset-1', uniqueSuffix: false
    })).toBe('Same title');
    expect(bg.buildDownloadFilename({
      title: 'Same title', id: 'asset-2', uniqueSuffix: true
    })).toBe('Same title [asset-2]');
  });
});

describe('gallery assets get distinct names (the (1)..(100) pile)', () => {
  const key = bg.assetRegistryKey('sex', bg.shortUrlHash('https://sex.com/gifs/a.webp'));

  test('a gallery image is suffixed so 100 items cannot collapse onto one name', () => {
    expect(bg.galleryAssetNeedsSuffix(
      { url: 'https://sex.com/gifs/a.webp', title: 'kenzie reeves Gifs Sex.com', kind: 'gif' },
      'https://sex.com/gifs/a.webp', key
    )).toBe(true);
  });

  test('a titled video keeps its clean name', () => {
    expect(bg.galleryAssetNeedsSuffix(
      { url: 'https://x.test/a.mp4', title: 'My Clip' }, 'https://x.test/a.mp4', 'v2:x:1'
    )).toBe(false);
  });

  test('an untitled queue entry is suffixed rather than named generically', () => {
    expect(bg.galleryAssetNeedsSuffix(
      { url: 'https://x.test/a.mp4' }, 'https://x.test/a.mp4', 'v2:x:1'
    )).toBe(true);
  });

  test('no registry key means no suffix to spend', () => {
    expect(bg.galleryAssetNeedsSuffix({ url: 'https://x.test/a.mp4' }, 'https://x.test/a.mp4', null))
      .toBe(false);
  });

  test('two gallery assets with the same title end up with different filenames', () => {
    const one = bg.buildDownloadFilename({ title: 'Gallery', id: 'aaaa1111', uniqueSuffix: true });
    const two = bg.buildDownloadFilename({ title: 'Gallery', id: 'bbbb2222', uniqueSuffix: true });
    expect(one).not.toBe(two);
  });
});

describe('extension follows the container, not the URL name', () => {
  test('WebP bytes named .mp4 are relabelled from the content type', () => {
    expect(bg.ensureMediaExtension('downloaded_media.mp4', 'image/webp')).toBe('downloaded_media.webp');
    expect(bg.ensureMediaExtension('clip (2).mp4', 'image/webp')).toBe('clip (2).webp');
  });

  test('a generic name with no extension gains one from the content type', () => {
    expect(bg.ensureMediaExtension('downloaded_media', 'image/webp')).toBe('downloaded_media.webp');
    expect(bg.ensureMediaExtension('downloaded_media', 'video/mp4')).toBe('downloaded_media.mp4');
  });

  test('a name that already agrees with the content type is untouched', () => {
    expect(bg.ensureMediaExtension('clip.mp4', 'video/mp4')).toBe('clip.mp4');
    expect(bg.ensureMediaExtension('still.webp', 'image/webp')).toBe('still.webp');
  });

  test('an image extension over video bytes is corrected (the .jpg.mp4 disease)', () => {
    expect(bg.ensureMediaExtension('thumb.jpg', 'video/mp4')).toBe('thumb.mp4');
  });

  test('image content types map to real extensions', () => {
    expect(bg.EXTENSION_BY_CONTENT_TYPE['image/webp']).toBe('.webp');
    expect(bg.EXTENSION_BY_CONTENT_TYPE['image/png']).toBe('.png');
    expect(bg.EXTENSION_BY_CONTENT_TYPE['image/jpeg']).toBe('.jpg');
  });
});

describe('brand-suffix stripping (v2.1.5, separators | — · -)', () => {
  test('trailing site name after a bar is stripped when it matches the host', () => {
    expect(bg.stripSiteSuffix('Girl in Rain | RedGIFs', 'https://www.redgifs.com/watch/x')).toBe('Girl in Rain');
  });

  test('em-dash brand tails are stripped too', () => {
    expect(bg.stripSiteSuffix('Sunset 4K \u2014 pvvstream', 'https://pvvstream.pro/watch/1')).toBe('Sunset 4K');
  });

  test('a genuine "Artist - Track" title keeps its second half', () => {
    expect(bg.stripSiteSuffix('Artist - Track Name', 'https://bandcamp.com/track/x')).toBe('Artist - Track Name');
  });
});

describe('media content-type gate (v2.1.2)', () => {
  test('page and script payloads are rejected', () => {
    expect(bg.isMediaContentType('application/json; charset=utf-8')).toBe(false);
    expect(bg.isMediaContentType('text/html')).toBe(false);
  });

  test('media types and unknown types pass', () => {
    expect(bg.isMediaContentType('video/mp4;chunk=1')).toBe(true);
    expect(bg.isMediaContentType('')).toBe(true);
  });
});

describe('magic-byte payload gate (v2.1.6/2.1.7)', () => {
  test('HLS playlists are media by design', () => {
    expect(bg.looksLikeMediaPayload(bytes(...[...Buffer.from('#EXTM3U\n#EXT')]))).toBe(true);
  });

  test('JSON and HTML bodies are junk named like a video', () => {
    expect(bg.looksLikeMediaPayload(bytes(...[...Buffer.from(' {"a":1}')]))).toBe(false);
    expect(bg.looksLikeMediaPayload(bytes(...[...Buffer.from(' <html>')]))).toBe(false);
  });

  test('GIF needs an explicit opt-in (tracking pixels are GIFs)', () => {
    const gif = bytes(0x47, 0x49, 0x46, 0x38, 0x39, 0x61);
    expect(bg.looksLikeMediaPayload(gif)).toBe(false);
    expect(bg.looksLikeMediaPayload(gif, { allowGif: true })).toBe(true);
  });

  test('a lone 0x47 must show the next TS packet header', () => {
    const short = new Uint8Array(188);
    short[0] = 0x47;
    short[187] = 0x00;
    expect(bg.looksLikeMediaPayload(short)).toBe(false);

    const long = new Uint8Array(189);
    long[0] = 0x47;
    long[188] = 0x47;
    expect(bg.looksLikeMediaPayload(long)).toBe(true);
  });

  test('container signatures pass: ftyp, ID3, FLAC', () => {
    const mp4 = new Uint8Array(12);
    mp4[4] = 0x66;
    mp4[5] = 0x74;
    mp4[6] = 0x79;
    mp4[7] = 0x70;
    expect(bg.looksLikeMediaPayload(mp4)).toBe(true);
    expect(bg.looksLikeMediaPayload(bytes(0x49, 0x44, 0x33, 0x04))).toBe(true);
    expect(bg.looksLikeMediaPayload(bytes(0x66, 0x4c, 0x61, 0x43))).toBe(true);
  });

  test('empty payloads are never media', () => {
    expect(bg.looksLikeMediaPayload(new Uint8Array(0))).toBe(false);
  });
});

describe('RedGifs JSON endpoint resolution (v2.2.0 non-media-body fix)', () => {
  // The player fetches /v2/gifs/<slug> before the clip, so the sniffer offers the
  // JSON endpoint as the page's media. Downloading it saved JSON under a .mp4
  // name and failed with "Server sent a non-media body for a video URL".
  test('the slug is taken from the API, the watch page or a gif= parameter', () => {
    expect(bg.redGifsSlug('https://api.redgifs.com/v2/gifs/evilspecifickingsnake')).toBe('evilspecifickingsnake');
    expect(bg.redGifsSlug('https://www.redgifs.com/watch/evilspecifickingsnake')).toBe('evilspecifickingsnake');
    // The 2026 page shape is /gifs/<slug> as well as /watch/<slug>.
    expect(bg.redGifsSlug('https://www.redgifs.com/gifs/evilspecifickingsnake')).toBe('evilspecifickingsnake');
    expect(bg.redGifsSlug('https://www.redgifs.com/niches/real-cock?gif=abc123')).toBe('abc123');
    expect(bg.redGifsSlug('https://example.test/clip.mp4')).toBe(null);
  });

  test('the JSON endpoint is swapped for the file it names', async () => {
    const calls = [];
    const redBg = loadBackground({
      fetch: async (url) => {
        calls.push(url);
        if (url.endsWith('/v2/auth/temporary')) {
          return { ok: true, json: async () => ({ token: 'temp-token' }) };
        }
        return {
          ok: true,
          json: async () => ({ gif: { urls: { hd: 'https://media.redgifs.com/EvilSpecificKingsnake.mp4', sd: 'https://media.redgifs.com/x-sd.mp4' } } })
        };
      }
    });

    const resolved = await redBg.redGifsMediaUrl('https://api.redgifs.com/v2/gifs/evilspecifickingsnake');

    expect(resolved).toBe('https://media.redgifs.com/EvilSpecificKingsnake.mp4');
    expect(calls.some(u => String(u).endsWith('/v2/gifs/evilspecifickingsnake'))).toBe(true);
  });

  test('the queue entry stores the CDN file, not the API endpoint', async () => {
    // 2.2.0 only swapped the endpoint inside case 'download'. A RedGifs task that
    // reached the queue another way — the yt-dlp row, or its internal-engine fallback
    // re-queuing the same URL — kept the JSON endpoint as the task URL, so the row
    // was named "yt-dlp.mp4" and every attempt failed on the non-media body.
    const gif = (slug) => ({ ok: true, json: async () => ({ gif: { urls: { hd: `https://media.redgifs.com/${slug}.mp4` } } }) });
    const queueBg = loadBackground({
      fetch: async (url) => (url.endsWith('/v2/auth/temporary')
        ? { ok: true, json: async () => ({ token: 'temp-token' }) }
        : gif(url.split('/').pop()))
    });
    const state = {};
    queueBg.chrome.storage.local.get = async (keys) => {
      if (typeof keys === 'string') {
        return { [keys]: state[keys] };
      }
      return Object.fromEntries((keys || []).filter(key => key in state).map(key => [key, state[key]]));
    };
    queueBg.chrome.storage.local.set = async (values) => { Object.assign(state, values); };
    queueBg.downloadEngine.storage.useMemoryStorage('test');
    queueBg.downloadEngine.processQueue = () => {};

    const downloadId = await queueBg.downloadEngine.addToQueue({
      url: 'https://api.redgifs.com/v2/gifs/evilspecifickingsnake',
      pageUrl: 'https://www.redgifs.com/watch/evilspecifickingsnake'
    });
    const [task] = queueBg.downloadEngine.downloadQueue.items;

    expect(downloadId).toBeTruthy();
    expect(task.url).toBe('https://media.redgifs.com/evilspecifickingsnake.mp4');
  });

  test('a multi-clip task unwraps every element of urls', async () => {
    const gif = (slug) => ({ ok: true, json: async () => ({ gif: { urls: { hd: `https://media.redgifs.com/${slug}.mp4` } } }) });
    const queueBg = loadBackground({
      fetch: async (url) => (url.endsWith('/v2/auth/temporary')
        ? { ok: true, json: async () => ({ token: 'temp-token' }) }
        : gif(url.split('/').pop()))
    });
    const state = {};
    queueBg.chrome.storage.local.get = async (keys) => {
      if (typeof keys === 'string') {
        return { [keys]: state[keys] };
      }
      return Object.fromEntries((keys || []).filter(key => key in state).map(key => [key, state[key]]));
    };
    queueBg.chrome.storage.local.set = async (values) => { Object.assign(state, values); };
    queueBg.downloadEngine.storage.useMemoryStorage('test');
    queueBg.downloadEngine.processQueue = () => {};

    await queueBg.downloadEngine.addToQueue({
      urls: ['https://api.redgifs.com/v2/gifs/alpha1111', 'https://api.redgifs.com/v2/gifs/beta2222'],
      pageUrl: 'https://www.redgifs.com/niches/tiktok'
    });
    const [task] = queueBg.downloadEngine.downloadQueue.items;

    expect(task.url).toBe('https://media.redgifs.com/alpha1111.mp4');
    expect(task.urls).toEqual(['https://media.redgifs.com/alpha1111.mp4', 'https://media.redgifs.com/beta2222.mp4']);
  });

  test('a repeated lookup is served from cache, and auth is not re-fetched', async () => {
    let authCalls = 0;
    const redBg = loadBackground({
      fetch: async (url) => {
        if (url.endsWith('/v2/auth/temporary')) {
          authCalls++;
          return { ok: true, json: async () => ({ token: 'temp-token' }) };
        }
        return { ok: true, json: async () => ({ gif: { urls: { hd: 'https://media.redgifs.com/Clip.mp4' } } }) };
      }
    });

    await redBg.redGifsMediaUrl('https://www.redgifs.com/watch/abc123');
    await redBg.redGifsMediaUrl('https://api.redgifs.com/v2/gifs/abc123');

    expect(authCalls).toBe(1);
  });

  test('a failed lookup rejects instead of yielding the JSON URL', async () => {
    const redBg = loadBackground({
      fetch: async (url) => (url.endsWith('/v2/auth/temporary')
        ? { ok: true, json: async () => ({ token: 't' }) }
        : { ok: false, status: 404, json: async () => ({}) })
    });

    await expect(redBg.redGifsMediaUrl('https://api.redgifs.com/v2/gifs/gone'))
      .rejects.toThrow('gif lookup failed (404)');
  });
});

describe('sex.com keeps one live host per master', () => {
  const free = 'https://videos2.sex.com/1045825/video.m3u8';
  const premium = 'https://premium-videos2.sex.com/1045825/video.m3u8';

  test('a 403 on the named host moves to its sibling', async () => {
    const probes = [];
    const scoped = loadBackground({
      fetch: async (url) => {
        probes.push(url);
        return { ok: url === premium, status: url === premium ? 206 : 403 };
      }
    });
    expect(await scoped.sexComReachableMaster(free, 'https://www.sex.com/en/videos/1045825'))
      .toBe(premium);
    // The tor-build probe at module load passes getURL's promise, not a string.
    expect(probes.filter((entry) => typeof entry === 'string')).toEqual([free, premium]);
  });

  test('the named host is kept when it answers, without touching the sibling', async () => {
    const probes = [];
    const scoped = loadBackground({
      fetch: async (url) => {
        probes.push(url);
        return { ok: true, status: 206 };
      }
    });
    expect(await scoped.sexComReachableMaster(free, null)).toBe(free);
    expect(probes.filter((entry) => typeof entry === 'string')).toEqual([free]);
  });

  test('both hosts dead still queues something rather than nothing', async () => {
    const scoped = loadBackground({ fetch: async () => ({ ok: false, status: 403 }) });
    expect(await scoped.sexComReachableMaster(free, null)).toBe(free);
  });

  test('any other URL passes through without a request', async () => {
    const calls = [];
    const scoped = loadBackground({ fetch: async (url) => { calls.push(url); return { ok: true }; } });
    expect(await scoped.sexComReachableMaster('https://cdn.other.test/clip.mp4', null))
      .toBe('https://cdn.other.test/clip.mp4');
    expect(calls.filter((entry) => typeof entry === 'string')).toEqual([]);
  });
});

describe('a preview never outlives the real stream', () => {
  const page = 'https://www.sex.com/en/videos/1045825';
  const real = 'https://videos2.sex.com/1045825/video.m3u8';
  const preview = 'https://videos2.sex.com/1045825/preview_240p.mp4';

  function queueSetup() {
    const scoped = loadBackground({ fetch: async () => ({ ok: true, status: 206 }) });
    scoped.chrome.storage.local.get = async () => ({});
    scoped.chrome.storage.local.set = async () => {};
    scoped.downloadEngine.storage.useMemoryStorage('test');
    scoped.downloadEngine.processQueue = () => {};
    return scoped;
  }

  test('a preview arriving after the stream is waved off', async () => {
    const scoped = queueSetup();
    await scoped.downloadEngine.addToQueue({ url: real, pageUrl: page, videoId: '1045825' });

    const report = {};
    const dropped = await scoped.downloadEngine.addToQueue({ url: preview, pageUrl: page });

    expect(dropped).toBe(null);
    expect(report.previewSuperseded).toBeUndefined(); // no report object supplied? see below
    expect(scoped.downloadEngine.downloadQueue.size()).toBe(1);
    expect(scoped.downloadEngine.downloadQueue.items[0].url).toBe(real);
  });

  test('a queued preview is retired when the stream lands in the queue', async () => {
    const scoped = queueSetup();
    await scoped.downloadEngine.addToQueue({ url: preview, pageUrl: page });
    const [previewTask] = scoped.downloadEngine.downloadQueue.items;

    await scoped.downloadEngine.addToQueue({ url: real, pageUrl: page });

    const record = await scoped.downloadEngine.storage.getDownload(previewTask.id);
    expect(record.status).toBe('pending');
    expect(record.url).toBe(real);
    expect(record.qualityEvents.map(event => event.dropClass)).toEqual(expect.arrayContaining([
      'preview-superseded', 'quality-upgrade'
    ]));
    expect(scoped.downloadEngine.downloadQueue.find(previewTask.id)).toBeTruthy();
  });

  test('when the full stream dies, its preview is queued back', async () => {
    const scoped = loadBackground();
    const rows = [{
      id: 'p1',
      url: 'https://videos2.sex.com/1045825/preview_240p.mp4',
      pageUrl: page,
      status: 'skipped',
      skipReason: 'preview-superseded'
    }];
    const deleted = [];
    const added = [];
    scoped.downloadEngine.storage.getAllDownloads = async () => rows;
    scoped.downloadEngine.deleteDownload = async (id) => { deleted.push(id); };
    scoped.downloadEngine.addToQueue = async (options) => { added.push(options); return 'new'; };

    await scoped.revivePreviewFor({ url: real, pageUrl: page });

    expect(deleted).toEqual(['p1']);
    expect(added).toHaveLength(1);
    expect(added[0].url).toBe(rows[0].url);
    expect(added[0].force).toBe(true);
  });

  test('a preview that itself failed revives nothing', async () => {
    const scoped = loadBackground();
    scoped.downloadEngine.storage.getAllDownloads = async () => [];
    scoped.downloadEngine.addToQueue = async () => { throw new Error('should not queue'); };

    await expect(scoped.revivePreviewFor({ url: preview, pageUrl: page })).resolves.toBeUndefined();
  });

  test('a forced preview still yields to the full sibling', async () => {
    const scoped = queueSetup();
    await scoped.downloadEngine.addToQueue({ url: real, pageUrl: page });
    const kept = await scoped.downloadEngine.addToQueue({ url: preview, pageUrl: page, force: true });
    expect(kept).toBeNull();
    expect(scoped.downloadEngine.downloadQueue.size()).toBe(1);
  });
});

describe('hotlink headers', () => {
  const page = 'https://site.test/watch/clip';
  const media = 'https://cdn.other.test/clip.mp4';

  test('the page URL is sent as Referer and its origin as Origin', () => {
    const headers = bg.hotlinkHeadersFor(page, media);
    expect(headers.Referer).toBe('https://site.test/watch/clip');
    expect(headers.Origin).toBe('https://site.test');
  });

  test('a same-origin media URL sends no Origin', () => {
    const headers = bg.hotlinkHeadersFor(page, 'https://site.test/clip.mp4');
    expect(headers.Origin).toBeUndefined();
    expect(headers.Referer).toBe('https://site.test/watch/clip');
  });

  test('no page URL means no headers at all', () => {
    expect(bg.hotlinkHeadersFor(null, media)).toEqual({});
  });

  // Privacy switch: the same header set is what tells the CDN which page you left.
  test('sendReferer:false suppresses both headers', async () => {
    const quietBg = loadBackground();
    quietBg.chrome.storage.local.get = async () => ({ sendReferer: false });
    await quietBg.downloadEngine.loadSettings();
    expect(quietBg.hotlinkHeadersFor(page, media)).toEqual({});
  });

  // The setting has to reach the request path, not just the helper.
  test('the merged media headers drop Referer/Origin when the setting is off', async () => {
    const quietBg = loadBackground();
    quietBg.chrome.storage.local.get = async () => ({ sendReferer: false });
    await quietBg.downloadEngine.loadSettings();

    const off = await quietBg.mediaHeadersFor(media, page);
    expect(off.Referer).toBeUndefined();
    expect(off.Origin).toBeUndefined();

    const loudBg = loadBackground();
    loudBg.chrome.storage.local.get = async () => ({ sendReferer: true });
    await loudBg.downloadEngine.loadSettings();
    const on = await loudBg.mediaHeadersFor(media, page);
    expect(on.Referer).toBe('https://site.test/watch/clip');
  });
});

describe('volatile-token URL dedup', () => {
  test('regenerated query tokens and fragments are stripped', () => {
    expect(bg.normalizeMediaUrl('https://a.test/v.mp4?ts=123&token=abc&quality=high#frag')).toBe('https://a.test/v.mp4?quality=high');
  });

  test('non-volatile parameters survive', () => {
    expect(bg.normalizeMediaUrl('https://a.test/v.mp4?quality=high&sig=x')).toBe('https://a.test/v.mp4?quality=high');
  });

  test('two tokenised spellings of one file produce one key', () => {
    const a = bg.normalizeMediaUrl('https://a.test/v.mp4?token=one&expires=100&quality=hd');
    const b = bg.normalizeMediaUrl('https://a.test/v.mp4?token=two&expires=200&quality=hd');
    expect(a).toBe('https://a.test/v.mp4?quality=hd');
    expect(b).toBe(a);
  });

  test('only a complete CloudFront signature preserves volatile parameters', () => {
    expect(bg.normalizeMediaUrl('https://a.test/v.mp4?Policy=p&Signature=s&ts=1&quality=hd'))
      .toBe('https://a.test/v.mp4?quality=hd');
    const signed = 'https://a.test/v.mp4?Policy=p&Signature=s&Key-Pair-Id=k&ts=1';
    expect(bg.normalizeMediaUrl(signed)).toBe(signed);
  });

  test('AWS and Google signatures survive, but a credential alone is not a signature', () => {
    const amz = 'https://a.test/v.mp4?X-Amz-Signature=s&X-Amz-Expires=60&token=t';
    const google = 'https://a.test/v.mp4?X-Goog-Signature=s&X-Goog-Expires=60&token=t';
    expect(bg.normalizeMediaUrl(amz)).toBe(amz);
    expect(bg.normalizeMediaUrl(google)).toBe(google);
    expect(bg.normalizeMediaUrl('https://a.test/v.mp4?X-Amz-Credential=c&X-Amz-Expires=60&token=t&quality=hd'))
      .toBe('https://a.test/v.mp4?quality=hd');
  });

  test('unparseable URLs are returned untouched', () => {
    expect(bg.normalizeMediaUrl('not a url')).toBe('not a url');
  });
});

describe('extension stacking guard (v2.1.4 .jpg.mp4 fix)', () => {
  test('stale image extension is swapped for the arriving container', () => {
    expect(bg.ensureMediaExtension('thumb.jpg', 'video/mp4')).toBe('thumb.mp4');
  });

  test('honest media extensions stay put', () => {
    expect(bg.ensureMediaExtension('clip.mp3', 'audio/mpeg')).toBe('clip.mp3');
  });

  test('thumbnail name dropped when the type is unmappable', () => {
    expect(bg.ensureMediaExtension('clip.jpg', 'application/octet-stream')).toBe('clip');
  });

  test('image payloads under an image type keep their name', () => {
    expect(bg.ensureMediaExtension('photo.jpg', 'image/jpeg')).toBe('photo.jpg');
  });
});

describe('HLS byte-range and encryption parsing', () => {
  test('length@offset ranges map to inclusive [start,end] spans', () => {
    expect(bg.parseByteRange('100@200')).toEqual({ start: 200, end: 299, next: 300 });
  });

  test('bare lengths continue from the previous end', () => {
    expect(bg.parseByteRange('50', 300)).toEqual({ start: 300, end: 349, next: 350 });
  });

  test('junk ranges yield null', () => {
    expect(bg.parseByteRange('abc')).toBe(null);
    expect(bg.parseByteRange('0')).toBe(null);
  });

  test('AES-128 keys parse; other methods throw a yt-dlp pointer', () => {
    const key = bg.parseHlsKey(
      '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.site/k.bin?kid=1",IV=0x00000000000000000000000000000002',
      'https://stream.site/a/index.m3u8'
    );
    expect(key.method).toBe('AES-128');
    expect(key.keyUrl).toBe('https://keys.site/k.bin?kid=1');
    expect(key.iv.length).toBe(16);
    expect(key.iv[15]).toBe(2);

    expect(bg.parseHlsKey('#EXT-X-KEY:METHOD=NONE')).toBe(null);
    expect(() => bg.parseHlsKey('#EXT-X-KEY:METHOD=AES-256,URI="/k.bin"')).toThrow('use Download with yt-dlp');
  });

  test('missing-IV sequences become big-endian 128-bit counters', () => {
    const iv = bg.sequenceIvU8(300);
    expect(iv.length).toBe(16);
    expect(iv[15]).toBe(44);
    expect(iv[14]).toBe(1);
  });

  test('segment templates expand RepresentationID and padded Number', () => {
    expect(bg.expandSegmentTemplate('seg-$RepresentationID$-$Number%05d$.m4s', '1', 7)).toBe('seg-1-00007.m4s');
  });

  test('ISO durations parse to seconds', () => {
    expect(bg.parseIsoDuration('PT1H2M3.5S')).toBeCloseTo(3723.5, 5);
    expect(bg.parseIsoDuration('')).toBe(0);
  });
});

describe('Range responses cannot be merged as duplicate whole bodies', () => {
  const task = {
    id: 'range-task',
    url: 'https://cdn.test/movie.mp4',
    pageUrl: 'https://site.test/watch/movie',
    filename: 'movie.mp4',
    totalChunks: 2,
    totalSize: 20,
    status: 'downloading'
  };

  test('a ranged progressive chunk answered 200 throws before reading the body', async () => {
    let bodyReads = 0;
    let saves = 0;
    const rangeBg = loadBackground({
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => 'video/mp4' },
        arrayBuffer: async () => { bodyReads += 1; return new ArrayBuffer(20); }
      })
    });
    rangeBg.downloadEngine.storage.saveChunk = async () => { saves += 1; };

    await expect(rangeBg.downloadEngine.downloadChunk(task, 1)).rejects.toThrow(/206/);
    expect(bodyReads).toBe(0);
    expect(saves).toBe(0);
  });

  test('a ranged HLS or DASH segment answered 200 also throws', async () => {
    const rangeBg = loadBackground({
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => 'video/mp4' },
        arrayBuffer: async () => new ArrayBuffer(20)
      })
    });

    await expect(rangeBg.downloadEngine.fetchArrayBufferWithRetry(
      'https://cdn.test/segment.m4s', 0, { start: 10, end: 19 }, task.pageUrl
    )).rejects.toThrow(/refusing to merge duplicate segment bodies/);
  });

  test('a 206 segment response is accepted', async () => {
    const rangeBg = loadBackground({
      fetch: async () => ({
        ok: true,
        status: 206,
        headers: { get: () => 'video/mp4' },
        arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer
      })
    });

    const result = await rangeBg.downloadEngine.fetchArrayBufferWithRetry(
      'https://cdn.test/segment.m4s', 0, { start: 0, end: 2 }, task.pageUrl
    );
    expect(result.byteLength).toBe(3);
  });
});

describe('storage subdirectory guard', () => {
  test('drive paths become clean subdirectories', () => {
    expect(bg.toSubdirectory('C:\\Media\\Video')).toBe('Media/Video');
  });

  test('illegal filename characters reject the whole value', () => {
    expect(bg.toSubdirectory('bad*name')).toBe(null);
    expect(bg.toSubdirectory('')).toBe(null);
  });
});

describe('absolute delivery through the native host', () => {
  // Answers the host's `libraryTarget` probe from a fake port, the same way the
  // relocation test below does. Overriding the function through the vm context
  // looked sufficient but silently reverted once the whole file ran: the
  // declaration is a lexical binding, not a context property.
  function hostSaysLibraryRoot(scoped, libraryPath) {
    scoped.chrome.runtime.connectNative = () => ({
      onMessage: { addListener: (fn) => { scoped._hostReply = fn; } },
      onDisconnect: { addListener: () => {} },
      postMessage: (message) => {
        scoped._hostReply(libraryPath === null
          ? { ...message, success: false }
          : { ...message, success: true, path: libraryPath });
      }
    });
  }

  test('a drive-rooted location is a destination, not a mirror folder', () => {
    expect(bg.absoluteDownloadTarget('C:\\Media\\Video')).toBe('C:\\Media\\Video');
    expect(bg.absoluteDownloadTarget('C:/Media/Video/')).toBe('C:/Media/Video');
    expect(bg.absoluteDownloadTarget('/mnt/c/Media')).toBe('/mnt/c/Media');
    expect(bg.absoluteDownloadTarget('Media/Video')).toBe(null);
    expect(bg.absoluteDownloadTarget('')).toBe(null);
  });

  test('the separator follows the target directory', () => {
    expect(bg.joinNativePath('C:\\Media\\Video', 'a.mp4')).toBe('C:\\Media\\Video\\a.mp4');
    expect(bg.joinNativePath('/mnt/c/Media/', 'a.mp4')).toBe('/mnt/c/Media/a.mp4');
  });

  test('an absolute custom location selects move mode with no subdirectory', async () => {
    const scoped = loadBackground();
    scoped.chrome.storage.local.get = () => Promise.resolve({
      storageLocation: 'custom',
      customLocationPath: 'C:\\Media\\Video'
    });
    expect(await scoped.pickDownloadFolder()).toEqual({
      mode: 'move',
      sub: null,
      absolute: 'C:\\Media\\Video'
    });
  });

  test('a relative custom location still means a subdirectory of the download folder', async () => {
    const scoped = loadBackground();
    scoped.chrome.storage.local.get = () => Promise.resolve({
      storageLocation: 'custom',
      customLocationPath: 'Media/Video'
    });
    expect(await scoped.pickDownloadFolder()).toEqual({ mode: 'subdir', sub: 'Media/Video' });
  });

  test('a file target inside the library root becomes a hub placement folder', async () => {
    const scoped = loadBackground();
    hostSaysLibraryRoot(scoped, '\\\\10.254.46.1\\A\\Downloads');
    expect(await scoped.hubDownloadRoot('\\\\10.254.46.1\\A\\Downloads\\Sex.com\\clip.mp4'))
      .toBe('Sex.com');
  });

  test('the root itself and targets outside it place nothing', async () => {
    const scoped = loadBackground();
    hostSaysLibraryRoot(scoped, 'A:\\Downloads');
    expect(await scoped.hubDownloadRoot('A:\\Downloads')).toBe(null);
    expect(await scoped.hubDownloadRoot('D:\\Elsewhere\\clip')).toBe(null);
    expect(await scoped.hubDownloadRoot(null)).toBe(null);
  });

  test('no library target means no placement rather than a guess', async () => {
    const scoped = loadBackground();
    hostSaysLibraryRoot(scoped, null);
    expect(await scoped.hubDownloadRoot('A:\\Downloads\\Sex.com')).toBe(null);
  });

  test('the finished file is relocated through the host and the new path is reported', async () => {
    const scoped = loadBackground();
    const sent = [];
    let listener = null;
    scoped.chrome.runtime.connectNative = () => ({
      onMessage: { addListener: (fn) => { listener = fn; } },
      onDisconnect: { addListener: () => {} },
      postMessage: (message) => {
        sent.push(message);
        listener({ ...message, success: true, output: 'C:\\Media\\Video\\a.mp4' });
      }
    });
    const moved = await scoped.relocateDownload(
      'C:\\Users\\USERPC\\Downloads\\a.mp4', 'C:\\Media\\Video'
    );
    // The worker probes the host (a ping) before it will route a request through it, so
    // the move is not the first message on the wire.
    const moveCall = sent.find((message) => message.action === 'moveFile');
    expect(moveCall).toBeTruthy();
    expect(moveCall.input).toBe('C:\\Users\\USERPC\\Downloads\\a.mp4');
    expect(moveCall.output).toBe('C:\\Media\\Video\\a.mp4');
    expect(moved).toBe('C:\\Media\\Video\\a.mp4');
  });

  test('a missing host or a failed move never loses the download', async () => {
    const scoped = loadBackground();
    let listener = null;
    scoped.chrome.runtime.connectNative = () => {
      throw new Error('Native host not installed');
    };
    expect(await scoped.relocateDownload('C:\\Downloads\\a.mp4', 'C:\\Media')).toBe(null);

    scoped.chrome.runtime.connectNative = () => ({
      onMessage: { addListener: (fn) => { listener = fn; } },
      onDisconnect: { addListener: () => {} },
      postMessage: (message) => {
        listener({ ...message, success: false, error: 'Access denied to C:\\Media' });
      }
    });
    expect(await scoped.relocateDownload('C:\\Downloads\\a.mp4', 'C:\\Media')).toBe(null);
    expect(await scoped.relocateDownload('C:\\Downloads\\a.mp4', '')).toBe(null);
    expect(await scoped.relocateDownload('', 'C:\\Media')).toBe(null);
  });

  test('a file already inside the target folder needs no move', async () => {
    const scoped = loadBackground();
    scoped.chrome.runtime.connectNative = () => {
      throw new Error('must not connect');
    };
    expect(await scoped.relocateDownload('C:\\Media\\Video\\a.mp4', 'C:\\Media\\Video')).toBe(
      'C:\\Media\\Video\\a.mp4'
    );
  });

  test('the manifest does not grant a permission Chrome does not know', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
    expect(manifest.permissions).not.toContain('downloads.moveDownload');
  });

  test('the all-tabs pass is bounded so a big browser cannot outlive the popup', () => {
    expect(bg.SCRAPE_ALL_TABS_BUDGET_MS).toBeLessThanOrEqual(30000);
    expect(bg.SCRAPE_ALL_TABS_BUDGET_MS).toBeGreaterThan(5000);
  });
});

describe('fragment ranking in the detected-media list', () => {
  test('a lone HLS fragment loses to a complete stream', () => {
    const scoped = loadBackground();
    scoped.detectedMediaByTab.set(901, new Map([
      ['a', { url: 'https://cdn.test/seg-1.ts', mimeType: 'video/mp2t', size: 3 * 1024 * 1024, timestamp: 2 }],
      ['b', { url: 'https://cdn.test/full.mp4', mimeType: 'video/mp4', size: 2 * 1024 * 1024, timestamp: 1 }]
    ]));
    expect(scoped.getDetectedMediaForTab(901).map(media => media.url))
      .toEqual(['https://cdn.test/full.mp4']);
  });

  test('fragments-only media is kept but labelled partial', () => {
    const scoped = loadBackground();
    scoped.detectedMediaByTab.set(902, new Map([
      ['a', { url: 'https://cdn.test/seg-1.ts', mimeType: 'video/mp2t', size: 3 * 1024 * 1024, timestamp: 1 }]
    ]));
    const media = scoped.getDetectedMediaForTab(902);
    expect(media.length).toBe(1);
    expect(media[0].partial).toBe(true);
    expect(media[0].label).toContain('partial: 1 segment only');
  });
});

describe('asset registry identity', () => {
  test('v2-namespaced key requires both site and id', () => {
    expect(bg.assetRegistryKey('vreddit', '14843703')).toBe('v2:vreddit:14843703');
    expect(bg.assetRegistryKey('site', null)).toBe(null);
  });
});

describe('ad-filter rule catalogue', () => {
  const engine = new bg.AdFilterEngine();

  test('ad and tracker domain lists are exposed', () => {
    expect(engine.categoryRules.ads).toEqual(['googlesyndication.com', 'doubleclick.net', 'adnxs.com', 'googleadservices.com', 'exdynsrv.com',
      'exoclick.com', 'juicyads.com', 'trafficjunky.com', 'trafficjunky.net', 'plugrush.com',
      'adnium.com', 'popads.net', 'popcash.net', 'revcontent.com', 'outbrain.com', 'taboola.com']);
    expect(engine.categoryRules.tracking).toEqual(['google-analytics.com', 'googletagmanager.com', 'connect.facebook.net', 'scorecardresearch.com']);
  });

  test('static Gecko rulesets carry the same domains as the engine', () => {
    const expectedIds = {
      'ads.json': [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014, 1015, 1016],
      'tracking.json': [2001, 2002, 2003, 2004]
    };
    for (const [name, category] of [['ads.json', 'ads'], ['tracking.json', 'tracking']]) {
      const rules = JSON.parse(fs.readFileSync(path.join(ROOT, 'rules', name), 'utf8'));
      const domains = [...engine.categoryRules[category]]; // host-realm copy for toEqual
      expect(rules.map((rule) => rule.id)).toEqual(expectedIds[name]);
      expect(rules.map((rule) => rule.condition.urlFilter)).toEqual(domains.map((domain) => `||${domain}`));
    }
  });
});

describe('download queue ordering', () => {
  const queue = new bg.PriorityQueue();

  test('highest priority dequeues first; removals target ids', () => {
    queue.enqueue({ id: 'a', priority: 1 });
    queue.enqueue({ id: 'b', priority: 5 });
    queue.enqueue({ id: 'c', priority: 3 });
    expect(queue.dequeue().id).toBe('b');
    queue.remove('c');
    expect(queue.size()).toBe(1);
    expect(queue.dequeue().id).toBe('a');
  });
});

describe('storage-failure shape (read-only IndexedDB detection)', () => {
  test('memory store shape and read-only matcher', () => {
    const store = bg.DownloadStorage.createMemoryStore();
    // Maps built in the sandbox realm: assert behaviour, not host instanceof.
    expect(store.downloads.size).toBe(0);
    expect(store.downloads.has('anything')).toBe(false);
    expect(store.chunks.size).toBe(0);
    store.chunks.set('k1', 1);
    expect(store.chunks.has('k1')).toBe(true);
    const readOnly = new Error('IndexedDB refused the write');
    readOnly.name = 'InvalidStateError';
    expect(bg.DownloadStorage.isReadOnlyError(readOnly)).toBe(true);
    expect(bg.DownloadStorage.isReadOnlyError(new Error('this IndexedDB is read-only'))).toBe(true);
    expect(bg.DownloadStorage.isReadOnlyError(new Error('nothing wrong'))).toBe(false);
  });
});

describe('auto-download while an infinite-scrolling page keeps loading clips', () => {
  // RedGIFs' home feed (and any virtualized listing) keeps appending media:
  // each detection burst re-runs queueBestForTab on the accumulating per-tab
  // candidate pool. The pick must advance to the next unseen clip, not stall
  // on the overall best until the 25-per-tab cap silences it.
  const feedTab = 424242;
  // Phase 1 of docs/VDH-PARITY-PLAN.md: the seen set keys by asset identity
  // (site + family, volatile query stripped), not by raw url — token churn
  // and rendition churn are one asset, and the set must collapse them.
  const ASSET_IDENTITY = require('../lib/asset-identity.js');
  const identityKeyFor = (url) => ASSET_IDENTITY.identityFor(url).key;
  const clipA = 'https://feed.test/vid/alpha.mp4';
  const clipB = 'https://feed.test/vid/beta.mp4';
  const seenKeys = () => bg.seenAutoDownloadUrls.get(feedTab);

  bg.detectedMediaByTab.set(feedTab, new Map([
    [clipA, { url: clipA, size: 50 * 1024 * 1024, mimeType: 'video/mp4', timestamp: 1 }],
    [clipB, { url: clipB, size: 10 * 1024 * 1024, mimeType: 'video/mp4', timestamp: 2 }]
  ]));

  test('first burst queues the largest candidate', async () => {
    // The stubbed storage layer cannot finish the real IndexedDB write past the
    // pick, so the queue hand-off is what we assert through the seen-set: the
    // candidate is claimed before addToQueue ever runs.
    let threw = null;
    try {
      await bg.queueBestForTab(feedTab, { detectedUrl: clipA, mediaCount: 2 });
    } catch (error) {
      threw = error;
    }
    expect(seenKeys().has(identityKeyFor(clipA))).toBe(true);
    expect(seenKeys().size).toBe(1);
    if (threw) {
      expect(threw.message).toContain('transaction'); // storage stub boundary, not the pick
    }
  });

  test('later bursts claim the next unseen clip instead of stalling', async () => {
    let threw = null;
    try {
      await bg.queueBestForTab(feedTab, { detectedUrl: clipB, mediaCount: 2 });
    } catch (error) {
      threw = error;
    }
    expect(seenKeys().has(identityKeyFor(clipB))).toBe(true);
    expect(seenKeys().size).toBe(2);
    if (threw) {
      expect(threw.message).toContain('transaction');
    }
  });

  test('a burst with nothing new returns null without touching the seen set', async () => {
    const third = await bg.queueBestForTab(feedTab, { detectedUrl: clipB, mediaCount: 2 });
    expect(third).toBeNull();
    expect(seenKeys().size).toBe(2);
  });

  test('same-title feed items request a suffix only for the later asset', async () => {
    const queueBg = loadBackground();
    const queued = [];
    const tabId = 991199;
    const first = 'https://feed.test/first.mp4';
    const second = 'https://feed.test/second.mp4';
    queueBg.downloadEngine.addToQueue = async (options) => {
      queued.push(options);
      return options.url;
    };
    queueBg.detectedMediaByTab.set(tabId, new Map([
      [first, { url: first, size: 20, mimeType: 'video/mp4' }],
      [second, { url: second, size: 10, mimeType: 'video/mp4' }]
    ]));

    await queueBg.queueBestForTab(tabId, {
      detectedUrl: first, itemTitle: 'Repeated title', mediaCount: 2
    });
    await queueBg.queueBestForTab(tabId, {
      detectedUrl: second, itemTitle: 'Repeated title', mediaCount: 2
    });

    expect(queued.map(item => item.uniqueSuffix)).toEqual([false, true]);
  });
});

describe('a manifest URL reaches the HTTP lane', () => {
  // The queue can classify a task by page kind rather than by URL, so a
  // master.m3u8 lands in the plain HTTP lane. Chunking a playlist saves a few
  // kilobytes of text as the video, and the first chunk fetch is where the
  // host's fingerprint killed the worker ("Failed to fetch").
  test('an .m3u8 URL is routed to the HLS parser before metadata is read', async () => {
    const routeBg = loadBackground();
    const engine = routeBg.downloadEngine;
    let metadataRead = 0;
    engine.getFileMetadata = async () => { metadataRead++; return { contentType: 'video/mp4', size: 1, supportsRange: true }; };
    engine.runHlsDownload = async (task) => { task.routed = true; return true; };
    const task = { id: 'h1', url: 'https://cdn.test/v/master.m3u8?token=a', filename: 'clip.mp4' };

    expect(await engine.runHttpDownload(task)).toBe(true);
    expect(task.routed).toBe(true);
    expect(task.manifestRouted).toBe(true);
    expect(metadataRead).toBe(0);
  });

  test('an .mpd URL is routed to the DASH parser', async () => {
    const routeBg = loadBackground();
    const engine = routeBg.downloadEngine;
    let metadataRead = 0;
    engine.getFileMetadata = async () => { metadataRead++; return { contentType: 'video/mp4', size: 1, supportsRange: true }; };
    engine.runDashDownload = async (task) => { task.routed = true; return true; };
    const task = { id: 'd1', url: 'https://cdn.test/v/manifest.mpd', filename: 'clip.mp4' };

    expect(await engine.runHttpDownload(task)).toBe(true);
    expect(task.routed).toBe(true);
    expect(metadataRead).toBe(0);
  });

  test('manifestRouted spends the guard so a parser fallback resumes the file path', async () => {
    const routeBg = loadBackground();
    const engine = routeBg.downloadEngine;
    let metadataRead = 0;
    engine.getFileMetadata = async () => { metadataRead++; return { status: 403, contentType: '', size: 0, supportsRange: false }; };
    const task = { id: 'h2', url: 'https://cdn.test/v/master.m3u8', filename: 'clip.mp4', manifestRouted: true };

    await expect(engine.runHttpDownload(task)).rejects.toThrow(/HTTP 403/);
    expect(metadataRead).toBe(2);
  });
});

describe('manifest text falls back to the owning page', () => {
  // Cloudflare and CORS both kill the worker's fetch at the socket, while the
  // page's own fetch is exactly what the player made. The fallback reads the
  // manifest there instead of burning the remaining worker attempts.
  test('a failed worker fetch returns the page-context text', async () => {
    const calls = [];
    const pageBg = loadBackground({
      fetch: async () => { throw new TypeError('Failed to fetch'); },
      scriptingExecute: async (injection) => {
        calls.push(injection.args[0]);
        return [{ result: { ok: true, status: 200, text: '#EXTM3U\n#EXT-X-ENDLIST' } }];
      }
    });

    const text = await pageBg.downloadEngine.fetchTextWithRetry(
      'https://cdn.test/a.m3u8', 2, 'https://page.test/watch/1', 4242);

    expect(text).toBe('#EXTM3U\n#EXT-X-ENDLIST');
    expect(calls).toEqual(['https://cdn.test/a.m3u8']);
  });

  test('no owning tab leaves the worker error intact', async () => {
    const noTabBg = loadBackground({
      fetch: async () => { throw new TypeError('Failed to fetch'); }
    });

    await expect(noTabBg.downloadEngine.fetchTextWithRetry(
      'https://cdn.test/a.m3u8', 0, 'https://page.test/watch/1')).rejects.toThrow(/Failed to fetch/);
  });

  test('a page that answers non-OK is not a successful fallback', async () => {
    const badBg = loadBackground({
      fetch: async () => { throw new TypeError('Failed to fetch'); },
      scriptingExecute: async () => [{ result: { ok: false, status: 403, text: 'nope' } }]
    });

    await expect(badBg.downloadEngine.fetchTextWithRetry(
      'https://cdn.test/a.m3u8', 0, 'https://page.test/watch/1', 77)).rejects.toThrow(/Failed to fetch/);
  });
});

describe('the Bypass action spends the page session first', () => {
  // The row action re-queues the same URL with bypass:true. Spending the page's
  // own history/HTML/cookies first is the difference between a 403 and a file.
  test('a bypass task re-resolves through the page before reading metadata', async () => {
    const bypassBg = loadBackground();
    const engine = bypassBg.downloadEngine;
    let pageLane = 0;
    let metadata = 0;
    engine.retryViaPageResolution = async () => { pageLane += 1; return true; };
    engine.getFileMetadata = async () => {
      metadata += 1;
      return { status: 200, contentType: 'video/mp4', size: 1, supportsRange: true };
    };
    const task = {
      id: 'bypass-1',
      url: 'https://cdn.test/v.mp4',
      filename: 'v.mp4',
      pageUrl: 'https://page.test/watch/1',
      bypass: true
    };

    expect(await engine.runHttpDownload(task)).toBe(false);
    expect(pageLane).toBe(1);
    expect(metadata).toBe(0);
    expect(task.bypassTried).toBe(true);
  });

  test('a page lane with nothing to offer falls through to the plain fetch', async () => {
    const bypassBg = loadBackground();
    const engine = bypassBg.downloadEngine;
    let metadata = 0;
    engine.retryViaPageResolution = async () => false;
    engine.getFileMetadata = async () => {
      metadata += 1;
      return { status: 404, contentType: '', size: 0, supportsRange: false };
    };
    const task = {
      id: 'bypass-2',
      url: 'https://cdn.test/v.mp4',
      filename: 'v.mp4',
      pageUrl: 'https://page.test/watch/1',
      bypass: true
    };

    await expect(engine.runHttpDownload(task)).rejects.toThrow(/HTTP 404/);
    expect(metadata).toBe(1);
  });
});

describe('DASH manifest served from a plain URL', () => {
  // justfor.fans/blurred/<token> returns the manifest with no .mpd suffix, so
  // the URL never matches isDashUrl. Without this the manifest is saved as one
  // XML file and the magic-byte gate calls it a non-media body.
  function setup(contentType, dashImpl) {
    const dashBg = loadBackground();
    const engine = dashBg.downloadEngine;
    let dashed = 0;
    engine.getFileMetadata = async () => ({ contentType, size: 0, supportsRange: false });
    engine.runDashDownload = async () => { dashed++; return dashImpl(); };
    engine.downloadChunkWithRetry = async (task) => { task.status = 'downloading'; };
    engine.storage.getChunkIndices = async () => [];
    engine.updateDownloadIgnoreMissing = async () => {};
    return { engine, dashed: () => dashed };
  }

  test('application/dash+xml is routed to the DASH parser', async () => {
    const { engine, dashed } = setup('application/dash+xml', () => true);
    const task = { id: 't1', url: 'https://t.test/blurred/abc', filename: 'clip.mp4', status: 'downloading' };

    expect(await engine.runHttpDownload(task)).toBe(true);
    expect(dashed()).toBe(1);
  });

  test('a lying content type falls back to saving the body as a file', async () => {
    const { engine, dashed } = setup('application/dash+xml', () => { throw new Error('bad xml'); });
    const task = { id: 't2', url: 'https://t.test/blurred/abc', filename: 'clip.mp4', status: 'downloading' };

    await expect(engine.runHttpDownload(task)).resolves.toBe(true);
    expect(dashed()).toBe(1);
  });

  test('a video content type never touches the DASH parser', async () => {
    const { engine, dashed } = setup('video/mp4', () => true);
    const task = { id: 't3', url: 'https://t.test/v.mp4', filename: 'v.mp4', status: 'downloading' };

    await engine.runHttpDownload(task);
    expect(dashed()).toBe(0);
  });
});

describe('yt-dlp Unsupported URL falls back to the built-in engine', () => {
  // yt-dlp has no extractor for sites like justfor.fans and answers exactly
  // "Unsupported URL" for the profile page. Dying there leaves a video the
  // extension can actually fetch.
  function setup(record) {
    const ytBg = loadBackground();
    const storage = ytBg.downloadEngine.storage;
    storage.useMemoryStorage('test');
    storage.downloads?.set?.(record.id, record);
    const updates = [];
    const queued = [];
    const ctor = ytBg.DownloadStorage;
    void ctor;
    storage.getDownload = async () => record;
    storage.updateDownload = async (id, patch) => { updates.push(patch); };
    ytBg.downloadEngine.addToQueue = async (options) => { queued.push(options); return `q${queued.length}`; };
    ytBg.downloadEngine.storage.updateDownload = storage.updateDownload;
    return { ytBg, storage, updates, queued };
  }

  const failed = (message) => ({ state: 'failed', error: message });

  test('a media URL is re-queued through the internal engine', async () => {
    const { ytBg, updates, queued } = setup({
      id: 'd1',
      url: 'https://cdn.test/clip.mp4',
      filename: 'clip.mp4',
      pageUrl: 'https://site.test/post'
    });

    await ytBg.handleYtDlpEvent('d1', failed('ERROR: Unsupported URL: https://site.test/post'));

    expect(queued).toHaveLength(1);
    expect(queued[0].url).toBe('https://cdn.test/clip.mp4');
    expect(queued[0].pageUrl).toBe('https://site.test/post');
    // the yt-dlp row becomes a success that points at the fallback
    expect(updates.at(-1)).toMatchObject({ status: 'complete', savedPath: 'built-in engine' });
  });

  test('a batch display label never becomes an internal fallback title', async () => {
    const pageUrl = 'https://site.test/watch/10';
    const tab = { id: 9, url: pageUrl, title: 'Real page title' };
    const { ytBg, queued } = setup({
      id: 'batch-name',
      url: 'https://cdn.test/a.mp4',
      urls: ['https://cdn.test/a.mp4', 'https://cdn.test/b.mp4'],
      filename: 'yt-dlp (10 videos)',
      pageUrl
    });
    ytBg.chrome.tabs.query = async () => [tab];
    ytBg.chrome.tabs.get = async () => tab;

    await ytBg.handleYtDlpEvent('batch-name', failed('ERROR: Unsupported URL'));

    expect(queued).toHaveLength(2);
    expect(queued.map(item => item.title)).toEqual([null, null]);
    expect(queued.map(item => item.sharedFallbackTitle)).toEqual(['Real page title', 'Real page title']);
    expect(queued.map(item => item.index)).toEqual([0, 1]);
    expect(queued.every(item => item.uniqueSuffix === true)).toBe(true);
  });

  test('a page URL is resolved to its media first', async () => {
    const { ytBg, queued } = setup({ id: 'd2', url: 'https://site.test/watch/1', filename: 'p' });
    ytBg.videoScraper.scrapeVideoPage = async () => [
      { kind: 'media', url: 'https://cdn.test/real.mp4', size: 9e6 }
    ];

    await ytBg.handleYtDlpEvent('d2', failed('ERROR: Unsupported URL'));

    expect(queued.map((q) => q.url)).toEqual(['https://cdn.test/real.mp4']);
  });

  test('an unresolvable page keeps the original failure', async () => {
    const { ytBg, updates, queued } = setup({ id: 'd3', url: 'https://site.test/profile', filename: 'p' });
    ytBg.videoScraper.scrapeVideoPage = async () => [];

    await ytBg.handleYtDlpEvent('d3', failed('ERROR: Unsupported URL'));

    expect(queued).toHaveLength(0);
    expect(updates.at(-1)).toMatchObject({ status: 'failed' });
  });

  test('an unsupported X profile queues captured media with its owning tab', async () => {
    const { ytBg, updates, queued } = setup({ id: 'x1', url: 'https://x.com/mcdeksmoot20', filename: 'yt-dlp' });
    ytBg.context.resolveXProfile = async () => ({
      posts: [], tabId: 12, media: [{ url: 'https://video.twimg.com/clip.mp4' }]
    });
    await ytBg.handleYtDlpEvent('x1', failed('ERROR: Unsupported URL: https://x.com/mcdeksmoot20'));
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      url: 'https://video.twimg.com/clip.mp4', tabId: 12, pageUrl: 'https://x.com/mcdeksmoot20'
    });
    expect(updates.at(-1).status).toBe('complete');
  });

  test('other yt-dlp failures do not fall back', async () => {
    const { ytBg, updates } = setup({ id: 'd4', url: 'https://cdn.test/x.mp4', filename: 'x' });
    let queued = 0;
    ytBg.downloadEngine.addToQueue = async () => { queued++; return 'q1'; };

    await ytBg.handleYtDlpEvent('d4', failed('ERROR: HTTP Error 403: Forbidden'));

    expect(queued).toBe(0);
    expect(updates.at(-1)).toMatchObject({ status: 'failed', errorMessage: expect.stringContaining('403') });
  });
});

describe('yt-dlp detected-media fallback naming', () => {
  test('item and page metadata replace the batch display label', async () => {
    const ytBg = loadBackground();
    const pageUrl = 'https://site.test/watch/10';
    const record = {
      id: 'detected-batch',
      url: pageUrl,
      pageUrl,
      filename: 'yt-dlp (10 videos)'
    };
    const updates = [];
    const queued = [];
    ytBg.downloadEngine.storage.getDownload = async () => record;
    ytBg.downloadEngine.storage.updateDownload = async (id, patch) => { updates.push(patch); };
    ytBg.downloadEngine.addToQueue = async (options) => { queued.push(options); return `q${queued.length}`; };
    const tab = { id: 7, url: pageUrl, title: 'Shared page title' };
    ytBg.chrome.tabs.query = async () => [tab];
    ytBg.chrome.tabs.get = async () => tab;
    ytBg.detectedMediaByTab.set(tab.id, new Map([
      ['https://cdn.test/a.mp4', {
        url: 'https://cdn.test/a.mp4',
        itemTitle: 'Actual clip',
        contentDispositionName: 'server-clip.mp4',
        mimeType: 'video/mp4',
        size: 10000000,
        timestamp: 2
      }],
      ['https://cdn.test/b.mp4', {
        url: 'https://cdn.test/b.mp4',
        contentType: 'video/mp4',
        size: 9000000,
        timestamp: 1
      }]
    ]));

    await ytBg.handleYtDlpEvent(record.id, { state: 'failed', error: 'ERROR: HTTP Error 403: Forbidden' });

    expect(queued).toHaveLength(2);
    expect(queued[0]).toMatchObject({
      title: 'Actual clip',
      sharedFallbackTitle: 'Shared page title',
      contentDispositionName: 'server-clip.mp4',
      mimeType: 'video/mp4',
      index: 0,
      uniqueSuffix: true
    });
    expect(queued[1]).toMatchObject({
      title: null,
      sharedFallbackTitle: 'Shared page title',
      mimeType: 'video/mp4',
      index: 1,
      uniqueSuffix: true
    });
    expect(queued.some(item => String(item.title).includes('yt-dlp'))).toBe(false);
    expect(updates.at(-1)).toMatchObject({ status: 'complete', savedPath: 'built-in engine (2)' });
  });
});

describe('DASH prefers an HLS twin when one exists', () => {
  function setup(respond) {
    const dashBg = loadBackground();
    const engine = dashBg.downloadEngine;
    const calls = [];
    engine.fetchTextWithRetry = async (url, attempts) => { calls.push(['fetch', url, attempts]); return respond(url); };
    engine.runHlsDownload = async (task) => { calls.push(['hls', task.url]); return true; };
    return { engine, calls };
  }

  const task = () => ({ id: 'x', url: 'https://site.test/v/clip.mpd?sig=1', filename: 'clip.mp4', status: 'downloading' });

  test('an m3u8 twin is used instead of parsing the MPD', async () => {
    const playlist = ['#EXTM3U', '#EXTINF:1,', ''].join('\n');
    const { engine, calls } = setup((url) => (url.includes('.m3u8') ? playlist : '<MPD/>'));
    const job = task();

    expect(await engine.runDashDownload(job)).toBe(true);
    expect(calls[0][1]).toBe('https://site.test/v/clip.m3u8?sig=1');
    expect(calls.some(([kind, url]) => kind === 'hls' && url.endsWith('.m3u8?sig=1'))).toBe(true);
    expect(job.url).toBe('https://site.test/v/clip.m3u8?sig=1');
  });

  test('without a twin the MPD itself is fetched', async () => {
    const { engine, calls } = setup((url) => {
      if (url.includes('.m3u8')) {
        throw new Error('404');
      }
      return '<MPD><Period/></MPD>';
    });

    await expect(engine.runDashDownload(task())).rejects.toThrow('No representations');
    // the failed probe then the real manifest, once
    expect(calls.filter(([kind]) => kind === 'fetch')).toHaveLength(2);
    expect(calls.every(([kind]) => kind !== 'hls')).toBe(true);
  });
});

describe('hosts known to publish an HLS twin skip the probe', () => {
  test('justfor.fans is switched to the m3u8 without a request', async () => {
    const bg2 = loadBackground();
    const engine = bg2.downloadEngine;
    const calls = [];
    engine.fetchTextWithRetry = async (url) => { calls.push(url); throw new Error('should not be probed'); };
    engine.runHlsDownload = async (task) => { calls.push('hls:' + task.url); return true; };

    await engine.runDashDownload({
      id: 'z',
      url: 'https://justfor.fans/blurred/abc.mpd',
      filename: 'c.mp4',
      status: 'downloading'
    });

    expect(calls).toEqual(['hls:https://justfor.fans/blurred/abc.m3u8']);
  });
});

describe('ClearKey DRM carried in the manifest', () => {
  const kid = Buffer.from('00112233445566778899aabbccddeeff', 'hex').toString('base64url');
  const key = Buffer.from('0f0e0d0c0b0a09080706050403020100', 'hex').toString('base64url');
  const manifest = (protection) =>
    '<MPD><Period><AdaptationSet mimeType="video/mp4">' + protection +
    '<Representation id="v" bandwidth="1000">' +
    '<SegmentList><Initialization sourceURL="init.mp4"/>' +
    '<SegmentURL media="s1.m4s"/></SegmentList>' +
    '</Representation></AdaptationSet></Period></MPD>';

  test('base64url decodes to hex', () => {
    expect(bg.base64UrlToHex(kid)).toBe('00112233445566778899aabbccddeeff');
    expect(bg.base64UrlToHex(key)).toBe('0f0e0d0c0b0a09080706050403020100');
  });

  test('the inline key is read and keyed by KID', async () => {
    const found = await bg.clearKeysFromManifest(manifest(
      `<ContentProtection schemeIdUri="urn:uuid:e2719d58-a985-b3c9-98a5-3d9c6b4b3f0f">` +
      `<clearkey>{"keys":[{"kty":"oct","kid":"${kid}","k":"${key}"}],"type":"temporary"}</clearkey>` +
      '</ContentProtection>'
    ));
    expect(found.size).toBe(1);
    expect([...found.keys()]).toEqual(['00112233445566778899aabbccddeeff']);
    // a different realm inside the sandbox, so check the shape not the constructor
    const bytes = [...found.values()][0];
    expect(bytes.constructor.name).toBe('Uint8Array');
    expect(bytes).toHaveLength(16);
  });

  test('an MPD without clearkey yields an empty map', async () => {
    expect((await bg.clearKeysFromManifest(manifest(''))).size).toBe(0);
  });

  test('malformed clearkey JSON is ignored, not thrown', async () => {
    const found = await bg.clearKeysFromManifest(manifest(
      '<ContentProtection><clearkey>{oops}</clearkey></ContentProtection>'
    ));
    expect(found.size).toBe(0);
  });

  // The decisive one: a ClearKey manifest must not reach the licence host, which
  // is stubbed to fail here, so falling through would throw.
  test('a ClearKey stream downloads without a licence round-trip', async () => {
    const ck = loadBackground();
    const engine = ck.downloadEngine;
    const clearManifest = manifest(
      '<ContentProtection schemeIdUri="urn:uuid:e2719d58-a985-b3c9-98a5-3d9c6b4b3f0f">' +
      `<clearkey>{"keys":[{"kty":"oct","kid":"${kid}","k":"${key}"}]}</clearkey></ContentProtection>`
    );
    engine.fetchTextWithRetry = async () => clearManifest;
    engine.fetchArrayBufferWithRetry = async () => Uint8Array.from([1, 2, 3]).buffer;
    engine.storage.getChunkIndices = async () => [];
    engine.storage.saveChunk = async () => {};
    engine.updateDownloadIgnoreMissing = async () => {};
    ck.chrome.storage.local.get = async () => ({});

    const task = { id: 'ck1', url: 'https://t.test/a.mpd', filename: 'a.mp4', status: 'downloading' };
    try { await engine.runDashDownload(task); } catch (e) { console.error('STACK', e.stack); throw e; }
    expect(task.totalChunks).toBe(2);
    expect(task.isDash).toBe(true);
  });

  test('a Widevine stream with no device blob or licence URL names drm-unarmed', async () => {
    const wv = loadBackground();
    const engine = wv.downloadEngine;
    const wvManifest = manifest(
      '<ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed">' +
      '<cenc:pssh>AAAA</cenc:pssh></ContentProtection>');
    engine.fetchTextWithRetry = async () => wvManifest;
    engine.fetchArrayBufferWithRetry = async () => Uint8Array.from([1, 2, 3]).buffer;
    engine.storage.getChunkIndices = async () => [];
    engine.storage.saveChunk = async () => {};
    engine.updateDownloadIgnoreMissing = async () => {};
    wv.chrome.storage.local.get = async () => ({});

    const task = { id: 'wv1', url: 'https://t.test/b.mpd', filename: 'b.mp4',
                   status: 'downloading' };
    let caught = null;
    try {
      await engine.runDashDownload(task);
    } catch (error) {
      caught = error;
    }
    expect(caught).not.toBeNull();
    expect(caught.dropClass).toBe(wv.DROP_CLASSES.DRM_UNARMED);
  });
});

describe('ClearKey delivered by a key server', () => {
  // api.xvid.com ships <clearkey:Laurl> instead of inline keys. Fetching it is
  // what makes those streams need no CDM at all.
  const kid = Buffer.from('00112233445566778899aabbccddeeff', 'hex').toString('base64url');
  const key = Buffer.from('0f0e0d0c0b0a09080706050403020100', 'hex').toString('base64url');
  const manifestWith = (laurl) =>
    '<MPD><Period><AdaptationSet mimeType="video/mp4">' +
    '<ContentProtection schemeIdUri="urn:uuid:1077efec-c0b2-4d02-ace3-3c1e52e2fb4b">' +
    `<clearkey:Laurl Lic_type="EME-1.0">${laurl}</clearkey:Laurl>` +
    '</ContentProtection></AdaptationSet></Period></MPD>';

  test('the key server answer is parsed into KID -> key', async () => {
    const keyBg = loadBackground({
      fetch: async () => ({
        ok: true,
        text: async () => JSON.stringify({ keys: [{ kty: 'oct', kid, k: key }] }),
        arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({ keys: [{ kty: 'oct', kid, k: key }] })).buffer
      })
    });

    const found = await keyBg.clearKeysFromManifest(
      manifestWith('https://keys.test/k?kid=1&amp;sig=2'),
      'https://site.test/watch'
    );

    expect(found.size).toBe(1);
    expect([...found.keys()]).toEqual(['00112233445566778899aabbccddeeff']);
  });

  test('an escaped ampersand is sent as a plain one', async () => {
    let seen = '';
    const keyBg = loadBackground({
      fetch: async (url) => {
        seen = String(url);
        return { ok: true, arrayBuffer: async () => new TextEncoder().encode('{"keys":[]}').buffer };
      }
    });

    await keyBg.clearKeysFromManifest(manifestWith('https://keys.test/k?kid=1&amp;sig=2'), null);
    expect(seen).toBe('https://keys.test/k?kid=1&sig=2');
  });

  test('a failing key server leaves an empty map rather than throwing', async () => {
    const keyBg = loadBackground({ fetch: async () => ({ ok: false }) });
    await expect(keyBg.clearKeysFromManifest(manifestWith('https://keys.test/k'), null))
      .resolves.toHaveProperty('size', 0);
  });
});

describe('ClearKey key server answering bare key bytes', () => {
  // api.xvid.com answers 16 raw octets for the KID named in the request.
  const kidHex = 'b39ebe4b068b9cd91cd9be5a5d63650c';
  const manifest = (laurl) =>
    '<MPD><Period><AdaptationSet mimeType="video/mp4">' +
    `<ContentProtection cbcs:default_KID="${kidHex}" schemeIdUri="urn:uuid:1077efec-c0b2-4d02-ace3-3c1e52e2fb4b">` +
    `<clearkey:Laurl>${laurl}</clearkey:Laurl>` +
    '</ContentProtection></AdaptationSet></Period></MPD>';
  const keyBytes = Uint8Array.from([0xa1, 0xdb, 3, 0xed, 0x31, 0xfa, 0x81, 0x3d,
    0xbf, 0xba, 0xab, 0x33, 0xef, 0x50, 0, 0x44]);

  test('the 16 octets are keyed by the KID in the URL', async () => {
    const kBg = loadBackground({ fetch: async () => ({ ok: true, arrayBuffer: async () => keyBytes.buffer }) });
    const found = await kBg.clearKeysFromManifest(
      manifest(`https://keys.test/k?kid=${kidHex}&sig=1`), null);
    expect(found.size).toBe(1);
    expect([...found.keys()]).toEqual([kidHex]);
    expect([...found.values()][0]).toHaveLength(16);
  });

  test('with no kid in the URL the manifest default_KID is used', async () => {
    const kBg = loadBackground({ fetch: async () => ({ ok: true, arrayBuffer: async () => keyBytes.buffer }) });
    const found = await kBg.clearKeysFromManifest(manifest('https://keys.test/k'), null);
    expect([...found.keys()]).toEqual([kidHex]);
  });

  test('a 20-byte answer is not mistaken for a key', async () => {
    const kBg = loadBackground({ fetch: async () => ({ ok: true, arrayBuffer: async () => new Uint8Array(20).buffer }) });
    const found = await kBg.clearKeysFromManifest(manifest(`https://keys.test/k?kid=${kidHex}`), null);
    expect(found.size).toBe(0);
  });
});

describe('HTTP failures are reported as such', () => {
  test('a 403 says so instead of blaming the content type', async () => {
    const badBg = loadBackground();
    badBg.downloadEngine.getFileMetadata = async () => ({ status: 403, contentType: 'application/xml', size: 0, supportsRange: false });

    await expect(badBg.downloadEngine.runHttpDownload({ id: 'x', url: 'https://d.test/a.mp3', filename: 'a.mp3' }))
      .rejects.toThrow(/HTTP 403/);
  });
});

describe('a page queued as a file resolves instead of failing', () => {
  function setup(scrape) {
    const pgBg = loadBackground();
    const engine = pgBg.downloadEngine;
    const queued = [];
    let marked = null;
    engine.getFileMetadata = async () => ({ status: 200, contentType: 'text/html; charset=UTF-8', size: 0, supportsRange: false });
    // The magic byte classifier must agree with the mock metadata, or the
    // download proceeds to the chunk engine instead of failing with the
    // content-type message the test expects.
    engine.classifyPayloadByMagic = async () => 'markup';
    engine.addToQueue = async (options) => { queued.push(options); return 'q1'; };
    engine.updateDownloadIgnoreMissing = async (id, patch) => { marked = patch; };
    pgBg.videoScraper.scrapeVideoPage = async () => scrape;
    return { engine, queued, marked: () => marked };
  }

  const task = () => ({ id: 'p1', url: 'https://site.test/watch/440929-x.html', filename: 'x.html', status: 'downloading' });

  test('the media the page names is queued in its place', async () => {
    const { engine, queued, marked } = setup([{ kind: 'media', url: 'https://cdn.test/real.mp4', size: 9e6 }]);

    expect(await engine.runHttpDownload(task())).toBe(false);
    expect(queued.map((q) => q.url)).toEqual(['https://cdn.test/real.mp4']);
    // forced: the page and its stream share a video id, and a plain re-queue
    // would dedupe against the page that is resolving right now.
    expect(queued[0].force).toBe(true);
    expect(marked()).toMatchObject({ status: 'skipped', skipReason: 'resolved-to-media' });
  });

  test('a page naming nothing still fails with the content-type message', async () => {
    const { engine, queued } = setup([]);
    await expect(engine.runHttpDownload(task())).rejects.toThrow(/Refusing to save non-media response/);
    expect(queued).toHaveLength(0);
  });

  test('resolution happens once, so a self-referencing page cannot loop', async () => {
    const { engine, queued } = setup([{ kind: 'media', url: 'https://site.test/watch/440929-x.html' }]);
    const job = task();
    await expect(engine.runHttpDownload(job)).rejects.toThrow(/Refusing to save/);
    expect(queued).toHaveLength(0);
    job.resolvedFromPage = true;
    await expect(engine.runHttpDownload(job)).rejects.toThrow(/Refusing to save/);
  });
});

describe('page sweep for media links', () => {
  test('seen media URLs are written back and not re-walked on the next scrape', () => {
    const scrapeBg = loadBackground();
    const html = '<video src="https://cdn.test/seen-once.mp4"></video>';
    expect(scrapeBg.videoScraper.scrapeHtmlWithRegex(html, 'https://site.test/page'))
      .toHaveLength(1);
    expect(scrapeBg.videoScraper.seenUrls.has('https://cdn.test/seen-once.mp4')).toBe(true);
    expect(scrapeBg.videoScraper.scrapeHtmlWithRegex(html, 'https://site.test/page'))
      .toEqual([]);
  });

  const html = '<div><video src="https://v.test/1/preview_240p.mp4"></video>' +
    '<script>var cfg={"src":"https://v.test/1/hd.m3u8?x=1"}</script>' +
    '<a href="/plain/page.html">x</a></div>';

  test('media links are found in attributes and in JSON', async () => {
    const swBg = loadBackground({ fetch: async () => ({ ok: true, text: async () => html }) });
    const links = await swBg.downloadEngine.mediaLinksInPage('https://site.test/v/1');

    expect(links.map((l) => l.url)).toEqual([
      'https://v.test/1/preview_240p.mp4',
      'https://v.test/1/hd.m3u8?x=1'
    ]);
  });

  test('the page sweep decodes framework props before matching URLs', async () => {
    const escaped = '<div sources="[{&quot;src&quot;:&quot;https://v.test/1/full.mp4?quality=hd&amp;token=abc&quot;}]"></div>';
    const swBg = loadBackground({ fetch: async () => ({ ok: true, text: async () => escaped }) });

    const links = await swBg.downloadEngine.mediaLinksInPage('https://site.test/videos/vr');

    expect(links.map((link) => link.url)).toEqual([
      'https://v.test/1/full.mp4?quality=hd&token=abc'
    ]);
  });

  test('a page with no media links yields an empty list', async () => {
    const swBg = loadBackground({ fetch: async () => ({ ok: true, text: async () => '<p>nothing</p>' }) });
    expect(await swBg.downloadEngine.mediaLinksInPage('https://site.test/v/2')).toEqual([]);
  });

  test('a 403 page yields nothing rather than throwing', async () => {
    const swBg = loadBackground({ fetch: async () => ({ ok: false, status: 403, text: async () => '' }) });
    expect(await swBg.downloadEngine.mediaLinksInPage('https://site.test/v/3')).toEqual([]);
  });
});

describe('page resolution keeps the full stream', () => {
  test('the owning-tab harvest does not discard the manifest', async () => {
    const bg = loadBackground();
    bg.chrome.scripting.executeScript = async () => [{ result: [
      { url: 'https://cdn.test/trailer/720.mp4', transferSize: 100 },
      { url: 'https://cdn.test/master.m3u8', transferSize: 200 }
    ] }];

    const found = await bg.downloadEngine.reHarvestFromOwningTab(7, {
      url: 'https://cdn.test/old.mp4'
    });

    expect(found.map(entry => entry.url)).toEqual([
      'https://cdn.test/trailer/720.mp4',
      'https://cdn.test/master.m3u8'
    ]);
  });

  test('page resolution picks the manifest over the trailer', async () => {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    const queued = [];
    engine.reHarvestFromOwningTab = async () => [
      { url: 'https://cdn.test/trailer/720.mp4', size: 100, mimeType: '' },
      { url: 'https://cdn.test/master.m3u8', size: 200, mimeType: '' }
    ];
    engine.addToQueue = async (options) => { queued.push(options); return 'q-full'; };
    engine.updateDownloadIgnoreMissing = async () => {};
    const task = {
      id: 'p-full',
      url: 'https://cdn.test/preview.mp4',
      pageUrl: 'https://site.test/videos/card',
      canonicalKey: 'https://cdn.test/preview.mp4',
      tabId: 7
    };

    expect(await engine.retryViaPageResolution(task, task.pageUrl)).toBe(true);
    expect(queued).toHaveLength(1);
    expect(queued[0].url).toBe('https://cdn.test/master.m3u8');
    expect(queued[0].force).toBe(true);
  });

  test('page resolution ignores still images when choosing media', async () => {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    const queued = [];
    engine.reHarvestFromOwningTab = async () => [
      { url: 'https://cdn.test/poster.jpg', size: 999999999, mimeType: 'image/jpeg' },
      { url: 'https://cdn.test/full.mp4', size: 1000, mimeType: 'video/mp4' },
      { url: 'https://cdn.test/trailer/720.mp4', size: 100, mimeType: 'video/mp4' }
    ];
    engine.addToQueue = async (options) => { queued.push(options); return 'q-full'; };
    engine.updateDownloadIgnoreMissing = async () => {};
    const task = {
      id: 'p-image',
      url: 'https://cdn.test/preview.mp4',
      pageUrl: 'https://site.test/videos/card',
      canonicalKey: 'https://cdn.test/preview.mp4',
      tabId: 7
    };

    expect(await engine.retryViaPageResolution(task, task.pageUrl)).toBe(true);
    expect(queued).toHaveLength(1);
    expect(queued[0].url).toBe('https://cdn.test/full.mp4');
  });
});

describe('related links that already name a file', () => {
  test('an eporner download link is queued directly, not sent to yt-dlp', async () => {
    const file = '/dload/abc/720/14695463-720p.mp4';
    const wrapped = Buffer.from(file).toString('base64');
    const html = `<a href="/login/${wrapped}">one</a>`;
    const queued = [];
    const hostCalls = [];
    const relBg = loadBackground({
      fetch: async () => ({ ok: true, text: async () => html })
    });
    relBg.downloadEngine.addToQueue = async (options) => { queued.push(options); return 'id1'; };
    relBg.chrome.runtime.connectNative = () => { throw new Error('Native host disconnected'); };
    relBg.sendNativeJob = undefined;
    // startYtDlpDownload is only reached for non-file links; with all links
    // decoded, the job list stays empty.
    const response = await new Promise((resolve) => {
      relBg.handleMessage({ action: 'downloadRelatedWithYtDlp', url: 'https://www.eporner.com/video-x/' }, null, resolve);
    });

    expect(response.success).toBe(true);
    expect(response.queuedDirectly).toBe(1);
    expect(queued.map((q) => q.url)).toEqual(['https://www.eporner.com/dload/abc/720/14695463-720p.mp4']);
    expect(queued[0].pageUrl).toBe('https://www.eporner.com/video-x/');
    expect(hostCalls).toEqual([]);
  });
});

describe('media in escaped framework props', () => {
  test('an entity-escaped sources attribute still yields its url', () => {
    const html = '<div sources="[{&quot;src&quot;:&quot;https://cdn.test/preview/big-720-abc.mp4&quot;}]"></div>';
    const found = bg.videoScraper.scrapeHtmlWithRegex(html, 'https://site.test/videos/vr');
    expect(found.map((item) => item.url)).toContain('https://cdn.test/preview/big-720-abc.mp4');
  });

  test('JSON, src, data-src and media href forms are matched after decoding', () => {
    const html = '<div sources="[{&quot;src&quot; : &quot;https://cdn.test/json.mp4&quot;}]"></div>' +
      '<video data-src="https://cdn.test/lazy.mp4?a=1&amp;b=2"></video>' +
      '<audio src="https://cdn.test/sound.mp3"></audio>' +
      '<a href="https://cdn.test/linked.webm">play</a>';
    const found = bg.videoScraper.scrapeHtmlWithRegex(html, 'https://site.test/videos/vr');

    expect(found.map((item) => item.url)).toEqual([
      'https://cdn.test/lazy.mp4?a=1&b=2',
      'https://cdn.test/sound.mp3',
      'https://cdn.test/json.mp4',
      'https://cdn.test/linked.webm'
    ]);
    expect(found.every((item) => item.pageUrl === 'https://site.test/videos/vr')).toBe(true);
  });

  test('JSON slash escapes and Nuxt unicode escapes produce their real CDN URLs', async () => {
    const html = String.raw`<script>{"src":"https:\/\/cdn.test\/one.mp4","src":"https:\u002F\u002Fcdn.test\u002Ftwo.m3u8"}</script>`;
    const found = bg.videoScraper.scrapeHtmlWithRegex(html, 'https://site.test/videos/vr');
    expect(found.map(item => item.url)).toEqual([
      'https://cdn.test/one.mp4',
      'https://cdn.test/two.m3u8'
    ]);

    const recoveryBg = loadBackground({ fetch: async () => ({ ok: true, text: async () => html }) });
    const recovered = await recoveryBg.downloadEngine.mediaLinksInPage('https://site.test/videos/vr');
    expect(recovered.map(item => item.url)).toEqual([
      'https://cdn.test/one.mp4',
      'https://cdn.test/two.m3u8'
    ]);
  });

  test('bare quoted media URLs in a devalue payload are found without a key', () => {
    // Nuxt's devalue shape, as pmvhaven's watch pages carry it: keys point at
    // array indices and the media sits in the flat string table as a bare
    // \u002F-escaped URL — no src attribute, no "src" key to match.
    const html = String.raw`<script type="application/json" data-nuxt-data="nuxt-app">["videoUrl",5,"https:\u002F\u002Fpmvcdn.test\u002Fvideos\u002Ffilm.mp4","https:\u002F\u002Fpmvcdn.test\u002Fvideos\u002Ffilm.mp4\u002F1080p.m3u8"]</script>`;
    const found = bg.videoScraper.scrapeHtmlWithRegex(html, 'https://site.test/video/film_abc123');
    expect(found.map(item => item.url)).toEqual([
      'https://pmvcdn.test/videos/film.mp4',
      'https://pmvcdn.test/videos/film.mp4/1080p.m3u8'
    ]);
  });
});

describe('listing page recognition and card crawl', () => {
  test.each([
    'https://site.test/c/asian/',
    'https://site.test/best/week/',
    'https://site.test/tag/4k/',
    'https://site.test/search/?q=rain',
    'https://site.test/studios/acme/',
    'https://site.test/videos/vr',
    'https://site.test/videos/abcdef/'
  ])('treats %s as a listing', (url) => {
    expect(bg.isListingPageUrl(url)).toBe(true);
  });

  test.each([
    'https://site.test/c/asian/videos/a-real-card',
    'https://site.test/videos/longer-than-six',
    'https://site.test/watch/abc'
  ])('does not treat a detail page %s as a listing', (url) => {
    expect(bg.isListingPageUrl(url)).toBe(false);
  });

  // RedGIFs card listings link their clips as /gifs/<slug>; until that shape was
  // accepted, crawlCardsInTabs found zero cards on a RedGIFs listing (live run
  // 2026-11-21: card-links via "dom" with links:8, total:0).
  test.each([
    'https://www.redgifs.com/gifs/animation',
    'https://www.redgifs.com/gifs/animation/',
    'https://site.test/gifs/a-real-card'
  ])('treats a /gifs/<slug> card %s as a video page', (url) => {
    expect(bg.isVideoPageUrl(new URL(url))).toBe(true);
  });

  test.each([
    'https://www.redgifs.com/niches/huge-facials',
    'https://www.redgifs.com/tag/loop',
    'https://www.redgifs.com/users/someone'
  ])('does not treat the category page %s as a video page', (url) => {
    expect(bg.isVideoPageUrl(new URL(url))).toBe(false);
  });

  // Same defect, second site shape. justthegays namespaces its watch pages under
  // the listing (/playlists/2512-173/watch/<slug>); only a root /watch was
  // accepted, so crawlCardsInTabs reported total:0 on 60 committed anchors and
  // "Download this page" put nothing on the hub (live run 2026-12-14).
  test.each([
    'https://justthegays.tv/playlists/2512-173/watch/braxton-stone-gets-fucked-3xqaw',
    'https://justthegays.tv/playlists/2512-173/watch/playall',
    'https://site.test/any/depth/watch/a-card'
  ])('treats a nested /watch/<slug> card %s as a video page', (url) => {
    expect(bg.isVideoPageUrl(new URL(url))).toBe(true);
  });

  test.each([
    'https://site.test/playlists/2512-173',
    'https://site.test/watching'
  ])('does not treat the listing-like page %s as a video page', (url) => {
    expect(bg.isVideoPageUrl(new URL(url))).toBe(false);
  });

  test('a service-worker crawl follows at most 20 same-origin card links', async () => {
    const listingUrl = 'https://site.test/videos/vr';
    const cards = Array.from({ length: 22 }, (_, index) =>
      `https://site.test/videos/card-${String(index).padStart(2, '0')}`);
    const listingHtml = cards.map((url) => `<a href="${url}">card</a>`).join('') +
      '<a href="https://other.test/videos/not-ours">external</a>';
    const fetchedCards = [];
    const crawlBg = loadBackground({
      fetch: async (url) => {
        if (url === listingUrl) {
          return { ok: true, text: async () => listingHtml };
        }
        const index = cards.indexOf(url);
        if (index >= 0) {
          fetchedCards.push(url);
          return {
            ok: true,
            text: async () => `<div sources="[{&quot;src&quot;:&quot;https://cdn.test/${index}.mp4&quot;}]"></div>`
          };
        }
        return { ok: false, status: 404, text: async () => '' };
      }
    });
    crawlBg.chrome.runtime.connectNative = () => { throw new Error('Native host disconnected'); };

    const response = await new Promise((resolve) => {
      crawlBg.handleMessage({ action: 'scanLinks', url: listingUrl, kinds: ['video'], maxLinks: 25 }, null, resolve);
    });

    expect(response.success).toBe(true);
    expect(fetchedCards).toEqual(cards.slice(0, 20));
    expect(response.pages.map((page) => page.pageUrl)).toEqual(cards.slice(0, 20));
    expect(response.pages.every((page) => page.video_sources.length === 1)).toBe(true);
    expect(response.pages.some((page) => page.pageUrl.includes('other.test'))).toBe(false);
  });
});

describe('Gecko build has no native host', () => {
  test('nativeStatus answers without trying to connect', async () => {
    const geckoBg = loadBackground({
      browserNamespace: true,
      manifest: { browser_specific_settings: { gecko: { id: 'ablierated@example.test' } } }
    });
    let connected = 0;
    geckoBg.chrome.runtime.connectNative = () => {
      connected += 1;
      throw new Error('should not be called');
    };

    const response = await new Promise((resolve) => {
      geckoBg.handleMessage({ action: 'nativeStatus' }, null, resolve);
    });

    expect(connected).toBe(0);
    expect(response).toMatchObject({ success: false, torBuild: true });
    expect(response.error).toMatch(/disabled in this build/);
  });

  test('any native request is refused with the reason', async () => {
    const geckoBg = loadBackground({
      browserNamespace: true,
      manifest: { browser_specific_settings: { gecko: { id: 'ablierated@example.test' } } }
    });
    geckoBg.chrome.runtime.connectNative = () => {
      throw new Error('should not be called');
    };

    const response = await new Promise((resolve) => {
      geckoBg.handleMessage({ action: 'testNativeHost' }, null, resolve);
    });

    expect(response.success).toBe(false);
    expect(response.error).toMatch(/disabled in this build|Tor build/i);
  });
});

describe('link crawl without the native host', () => {
  test('the in-extension scrape still yields the page media', async () => {
    const noHostBg = loadBackground({
      fetch: async () => ({
        ok: true,
        text: async () => '<html><head><title>Clip</title></head>' +
          '<body><video src="https://cdn.test/clip.mp4"></video></body></html>'
      })
    });
    // What a missing host looks like: connectNative throws on the first use.
    noHostBg.chrome.runtime.connectNative = () => {
      throw new Error('Native host disconnected');
    };

    const response = await new Promise((resolve) => {
      noHostBg.handleMessage({ action: 'scanLinks', url: 'https://a.test/list' }, null, resolve);
    });

    expect(response.success).toBe(true);
    expect(response.pages[0].pageUrl).toBe('https://a.test/list');
    expect(response.pages[0].video_sources).toEqual(['https://cdn.test/clip.mp4']);
    expect(response.pages[0].items).toEqual([
      expect.objectContaining({
        url: 'https://cdn.test/clip.mp4',
        kind: 'media',
        title: 'Clip',
        contentType: null,
        thumbnail: null,
        scan: true
      })
    ]);
  });

  test('a JavaScript listing falls back to rendered tab cards', async () => {
    const renderedCard = 'https://a.test/watch/rendered';
    const liveBg = loadBackground({
      fetch: async (url) => ({
        ok: true,
        text: async () => url === renderedCard
          ? '<title>Rendered card</title><video src="https://cdn.test/rendered.mp4"></video>'
          : '<html><body><script>renderCardsLater()</script></body></html>'
      })
    });
    liveBg.chrome.runtime.connectNative = () => { throw new Error('Native host disconnected'); };
    const tabCalls = [];
    liveBg.chrome.tabs.sendMessage = async (tabId, message) => {
      tabCalls.push({ tabId, action: message.action });
      if (message.action === 'collectMediaLinks') {
        return { success: true, links: [renderedCard] };
      }
      return null;
    };

    const response = await new Promise((resolve) => {
      liveBg.handleMessage({
        action: 'scanLinks',
        url: 'https://a.test/list',
        tabId: 7,
        kinds: ['video']
      }, null, resolve);
    });

    expect(response.success).toBe(true);
    expect(tabCalls.some(call => call.tabId === 7 && call.action === 'collectMediaLinks')).toBe(true);
    expect(response.pages.some(page => page.pageUrl === renderedCard &&
      page.items.some(item => item.url === 'https://cdn.test/rendered.mp4' && item.title === 'Rendered card'))).toBe(true);
  });

  test('a page with nothing on it is dropped rather than returned empty', async () => {
    const noHostBg = loadBackground({
      fetch: async () => ({ ok: true, text: async () => '<p>nothing here</p>' })
    });
    noHostBg.chrome.runtime.connectNative = () => {
      throw new Error('Native host disconnected');
    };

    const response = await new Promise((resolve) => {
      noHostBg.handleMessage({ action: 'scanLinks', url: 'https://a.test/empty' }, null, resolve);
    });

    expect(response.success).toBe(true);
    expect(response.pages).toEqual([]);
  });
});

describe('eporner login-wrapper links', () => {
  const wrap = (path) => `https://www.eporner.com/login/${Buffer.from(path).toString('base64')}`;

  test('the base64 payload is unpacked to the file it names', () => {
    expect(bg.epornerDirectUrl(wrap('/dload/abc/1080/14695463-1080p.mp4')))
      .toBe('https://www.eporner.com/dload/abc/1080/14695463-1080p.mp4');
  });

  test('a non-file payload is left alone', () => {
    expect(bg.epornerDirectUrl(wrap('/profile/settings'))).toBeNull();
  });

  test('an unrelated url and junk base64 are ignored', () => {
    expect(bg.epornerDirectUrl('https://a.test/x.mp4')).toBeNull();
    expect(bg.epornerDirectUrl('https://www.eporner.com/login/!!!')).toBeNull();
  });
});

describe('Widevine licence URL discovery', () => {
  const manifest = `<MPD><Period><AdaptationSet>
    <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed">
      <cenc:pssh>AAAA</cenc:pssh>
      <widevine:Laurl licensetype="EME">https://drm.test/license?a=1&amp;b=2</widevine:Laurl>
    </ContentProtection></AdaptationSet></Period></MPD>`;

  test('the manifest Laurl is read and its entities unescaped', () => {
    expect(bg.widevineLaurlFromManifest(manifest)).toBe('https://drm.test/license?a=1&b=2');
  });

  test('a manifest without one yields null, not an empty string', () => {
    expect(bg.widevineLaurlFromManifest('<MPD></MPD>')).toBeNull();
    expect(bg.widevineLaurlFromManifest(undefined)).toBeNull();
  });

  // Two listeners, because requestBody is only an allowed extraInfoSpec on
  // onBeforeRequest: the body parks a candidate, the headers confirm it.
  const seen = (details) => {
    const merged = {
      requestId: String(Math.random()),
      method: 'POST',
      requestBody: { raw: [{ bytes: new Uint8Array(4000) }] },
      requestHeaders: [{ name: 'Content-Type', value: 'application/octet-stream' }],
      ...details
    };
    bg.noteLicenseCandidate(merged);
    bg.rememberLicenseRequest(merged);
  };

  test('a licence POST from the page is remembered per origin', () => {
    seen({ url: 'https://drm.test/license?token=abc', initiator: 'https://tube.test' });
    expect(bg.recentLicenseRequest('https://tube.test/watch/1')).toBe('https://drm.test/license?token=abc');
    expect(bg.recentLicenseRequest('https://other.test/watch/1')).toBeNull();
  });

  test('the path hint is enough when the content type is unhelpful', () => {
    seen({
      url: 'https://drm.test/widevine',
      initiator: 'https://hint.test',
      requestHeaders: [{ name: 'Content-Type', value: 'application/x-www-form-urlencoded' }]
    });
    expect(bg.recentLicenseRequest('https://hint.test/')).toBe('https://drm.test/widevine');
  });

  test('a big POST to an unnamed endpoint is still rejected', () => {
    seen({
      url: 'https://site.test/upload',
      initiator: 'https://upload.test',
      requestHeaders: [{ name: 'Content-Type', value: 'multipart/form-data' }]
    });
    expect(bg.recentLicenseRequest('https://upload.test/')).toBeNull();
  });

  test('a small form post never parks a candidate', () => {
    seen({
      url: 'https://tube.test/login',
      initiator: 'https://login.test',
      requestBody: { raw: [{ bytes: new Uint8Array(8) }] },
      requestHeaders: [{ name: 'Content-Type', value: 'application/x-www-form-urlencoded' }]
    });
    expect(bg.recentLicenseRequest('https://login.test/')).toBeNull();
  });

  test('a GET never counts as a licence request', () => {
    seen({ method: 'GET', url: 'https://drm.test/license', initiator: 'https://get.test' });
    expect(bg.recentLicenseRequest('https://get.test/')).toBeNull();
  });
});

describe('manifest fetches carry the session and referer', () => {
  test('the playlist request sends credentials and a page referer', async () => {
    let seen = null;
    const hBg = loadBackground({
      fetch: async (url, options) => {
        seen = options || {};
        return { ok: true, text: async () => '#EXTM3U' };
      }
    });

    const text = await hBg.downloadEngine.fetchTextWithRetry(
      'https://cdn.test/a.m3u8', 0, 'https://page.test/watch/1');

    expect(text).toBe('#EXTM3U');
    expect(seen.credentials).toBe('include');
    expect(seen.headers.Referer).toBe('https://page.test/watch/1');
  });
});

describe('yt-dlp naming template carries the id', () => {
  test('the shipped default includes the id token', () => {
    expect(bg.DEFAULT_SETTINGS.filenameTemplate).toContain('%(id)s');
  });

  test('a profile still on the old bare-title default is migrated', async () => {
    const tBg = loadBackground();
    const seen = {};
    tBg.chrome.storage.local.get = async () => ({ filenameTemplate: '%(title)s.%(ext)s' });
    tBg.chrome.storage.local.set = async (values) => { Object.assign(seen, values); };

    await tBg.downloadEngine.migrateFilenameTemplate();
    expect(seen.filenameTemplate).toBe(bg.DEFAULT_SETTINGS.filenameTemplate);
  });

  test('a customised template is left alone', async () => {
    const tBg = loadBackground();
    let wrote = false;
    tBg.chrome.storage.local.get = async () => ({ filenameTemplate: '%(uploader)s - %(title)s.%(ext)s' });
    tBg.chrome.storage.local.set = async () => { wrote = true; };

    await tBg.downloadEngine.migrateFilenameTemplate();
    expect(wrote).toBe(false);
  });

  test('a direct manifest uses the page title instead of the _TPL_ placeholder', async () => {
    const tBg = loadBackground();
    let sent = null;
    tBg.chrome.storage.local.get = async () => ({
      ytDlpOutputDir: 'C:/Downloads',
      filenameTemplate: bg.DEFAULT_SETTINGS.filenameTemplate,
      ytDlpCookiesBrowser: null,
      embedMetadata: false
    });
    tBg.context.resolveXProfile = async () => null;
    tBg.context.getRecentDownloadKeys = async () => ({});
    tBg.context.getSiteAuthMap = async () => ({});
    tBg.context.rememberDownloadKey = async () => {};
    tBg.context.sendNativeJob = async (message) => {
      sent = message;
      return 'job-manifest';
    };
    tBg.downloadEngine.storage.useMemoryStorage('test');

    const result = await tBg.context.startYtDlpDownload(
      'https://cdn.test/master.m3u8', false, true,
      'https://faphouse.com/videos/amazing-gay-vr-12345', 'Amazing Gay VR', 7);

    expect(result.success).toBe(true);
    const id = bg.shortUrlHash('https://cdn.test/master.m3u8');
    expect(sent.template).toBe(`Amazing Gay VR [${id}].%(ext)s`);
    expect(sent.template).not.toContain('_TPL_');
  });

  test('a MIME-only manifest also uses the short page-title template', async () => {
    const tBg = loadBackground();
    let sent = null;
    tBg.chrome.storage.local.get = async () => ({
      ytDlpOutputDir: 'C:/Downloads',
      filenameTemplate: bg.DEFAULT_SETTINGS.filenameTemplate,
      ytDlpCookiesBrowser: null,
      embedMetadata: false
    });
    tBg.context.resolveXProfile = async () => null;
    tBg.context.getRecentDownloadKeys = async () => ({});
    tBg.context.getSiteAuthMap = async () => ({});
    tBg.context.rememberDownloadKey = async () => {};
    tBg.context.sendNativeJob = async (message) => { sent = message; return 'job-mime-manifest'; };
    tBg.downloadEngine.storage.useMemoryStorage('test');
    const target = 'https://cdn.test/p/signed-token-that-is-much-longer-than-a-filename';
    const result = await tBg.context.startYtDlpDownload(
      target, false, true, 'https://gayforfans.com/video/amazing-123456', 'Amazing Video', 7,
      'application/vnd.apple.mpegurl');
    expect(result.success).toBe(true);
    expect(sent.template).toBe(`Amazing Video [${bg.shortUrlHash(target)}].%(ext)s`);
    expect(sent.template).not.toContain('signed-token-that-is-much-longer-than-a-filename');
  });
});

describe('the download hub ships on', () => {
  test('the shipped default enables the hub lane', () => {
    expect(bg.DEFAULT_SETTINGS.useHub).toBe(true);
  });

  test('the Tor default is the daemon on 9050, not Tor Browser\'s 9150', () => {
    // 9050 is what this machine runs; the scan still tries 9150 first when it is
    // down, so a Tor-Browser-only box keeps working. The native host already
    // defaults to 9050 when the extension sends nothing.
    expect(bg.DEFAULT_SETTINGS.torSocks).toBe('socks5h://127.0.0.1:9050');
  });

  test('a profile still at the old off default is promoted', async () => {
    const tBg = loadBackground();
    const seen = {};
    tBg.chrome.storage.local.get = async () => ({ useHub: false });
    tBg.chrome.storage.local.set = async (values) => { Object.assign(seen, values); };

    await tBg.downloadEngine.migrateHubDefault();
    expect(seen.useHub).toBe(bg.DEFAULT_SETTINGS.useHub);
    expect(seen.hubDefaultOn).toBe(true);
  });

  test('an opt-out made after the stamp stays off', async () => {
    const tBg = loadBackground();
    let wrote = false;
    tBg.chrome.storage.local.get = async () => ({ useHub: false, hubDefaultOn: true });
    tBg.chrome.storage.local.set = async () => { wrote = true; };

    await tBg.downloadEngine.migrateHubDefault();
    expect(wrote).toBe(false);
  });
});

describe('hub-accepted dispatch keeps the queue alive', () => {
  const hubState = async (n) => {
    for (let i = 0; i < n; i++) await Promise.resolve();
  };

  test('a bulk of hub-accepted jobs drains to the last item', async () => {
    const accepted = [];
    const tBg = loadBackground({
      fetch: async (url, init) => {
        const headers = new Headers([['content-type', 'application/json']]);
        if (/\/health$/.test(url)) {
          return { ok: true, status: 200, headers, json: () => Promise.resolve({ status: 'ok', version: '0.1.0' }) };
        }
        if (/\/enqueue$/.test(url)) {
          const payload = JSON.parse(String(init && init.body));
          accepted.push(payload.items[0].itemId);
          return {
            ok: true,
            status: 200,
            headers,
            json: () => Promise.resolve({ jobId: payload.jobId, itemId: payload.items[0].itemId, status: 'queued' })
          };
        }
        return { ok: false, status: 404, headers: new Headers(), json: () => Promise.resolve({}) };
      }
    });
    const state = { useHub: true, hubUrl: 'http://127.0.0.1:18821', hubToken: 'tok-1' };
    tBg.chrome.storage.local.get = async (keys) => Object.fromEntries(
      (Array.isArray(keys) ? keys : [keys]).filter(key => key in state).map(key => [key, state[key]])
    );
    tBg.chrome.storage.local.set = async (values) => { Object.assign(state, values); };
    const engine = tBg.downloadEngine;
    engine.storage.useMemoryStorage('test');
    engine.updateDownloadIgnoreMissing = async () => {};

    for (let i = 1; i <= 4; i++) {
      engine.downloadQueue.enqueue({
        id: `d-hub-${i}`,
        url: `https://cdn.test/x${i}.mp4`,
        filename: `x${i}.mp4`,
        pageUrl: 'https://site.test/p',
        canonicalKey: `https://cdn.test/x${i}.mp4`,
        assetKey: null,
        kind: 'media',
        status: 'pending',
        priority: 0,
        tabId: 7
      });
    }
    await engine.processQueue();
    await hubState(5000);

    // All four left the queue: the hub branch releases both its browser slot and
    // its per-host slot and re-arms the loop, so the item that waited on the
    // host gate gets dispatched after a hub accept instead of sitting forever.
    expect(new Set(accepted).size).toBe(4);
    expect(engine.downloadQueue.items).toHaveLength(0);
    expect(engine.activeDownloads.size).toBe(0);
    expect(engine.hostActive.has('cdn.test')).toBe(false);
  });

  test('a queue that cannot dispatch keeps getting prodded instead of freezing', async () => {
    const tBg = loadBackground();
    const prodSites = [];
    // Never run the callback: the stacks name which call sites scheduled a
    // timer, so the assertion below can isolate the drain net from unrelated
    // fetch/timeout timers the harness may fire around it.
    tBg.context.setTimeout = (_fn) => {
      prodSites.push(new Error().stack.split('\n').slice(1, 4).join(' | '));
      return 1;
    };
    const engine = tBg.downloadEngine;
    engine.storage.useMemoryStorage('test');
    engine.updateDownloadIgnoreMissing = async () => {};
    for (let i = 1; i <= 2; i++) {
      engine.downloadQueue.enqueue({
        id: `d-stall-${i}`,
        url: `https://cdn.test/x${i}.mp4`,
        filename: `x${i}.mp4`,
        pageUrl: 'https://site.test/p',
        canonicalKey: `https://cdn.test/x${i}.mp4`,
        assetKey: null,
        kind: 'media',
        status: 'pending',
        priority: 0,
        tabId: 7
      });
    }
    // Pretend three live downloads already hold the host at its cap.
    engine.hostActive.set('cdn.test', 3);

    await engine.processQueue();
    // Nothing dispatched; the queue is preserved and exactly one deferred
    // prod is scheduled — the frozen queue of the old code becomes a slow
    // heartbeat that a released slot (or a recovery pass) picks up.
    expect(prodSites.filter((site) => site.includes('processQueue')).length).toBe(1);
    expect(engine.downloadQueue.items).toHaveLength(2);
    expect(engine.queueDrainScheduled).toBe(true);
  });
});

describe('v2.2.8 root-cause fix 1: detection that does not depend on when the worker started', () => {
  // The sniffer map is filled by webRequest listeners, so it can only ever contain
  // traffic that happened after the worker began. A tab opened before the extension
  // was installed - or before a reload replaced the worker - has nothing recorded,
  // which is the measured "found 3 of 16 tabs". The page's own resource history is
  // the durable answer, and it needs no content script and no settle wait.
  test('a tab that loaded before the extension still yields its media', async () => {
    const tBg = loadBackground({
      scriptingExecute: () => Promise.resolve([
        {
          result: [
            { url: 'https://cdn.test/v/clip.mp4', size: null },
            { url: 'blob:https://player.test/6f2a-1122', size: null },
            { url: 'https://cdn.test/v/clip.mp4', size: null },
            { url: 'https://cdn.test/poster.jpg', size: 4096 }
          ]
        }
      ])
    });

    const added = await tBg.harvestTabHistory(42);
    // blob: is an in-page object the downloads API cannot fetch, and the repeated
    // URL collapses onto the same map key.
    expect(added).toBe(2);
    expect([...tBg.detectedMediaByTab.get(42).keys()]).toEqual([
      'https://cdn.test/v/clip.mp4',
      'https://cdn.test/poster.jpg'
    ]);
    // The harvest feeds the same ranking the sniffer does, so the popup and the
    // all-tabs pass see the same thing for a revived tab.
    expect(tBg.getDetectedMediaForTab(42).map(media => media.url)).toEqual([
      'https://cdn.test/v/clip.mp4',
      'https://cdn.test/poster.jpg'
    ]);
  });

  test('an unreadable tab costs nothing and is not scored as empty media', async () => {
    const tBg = loadBackground({
      scriptingExecute: () => Promise.reject(new Error('Frame was disconnected'))
    });
    expect(await tBg.harvestTabHistory(7)).toBe(0);
    expect(tBg.detectedMediaByTab.has(7)).toBe(false);
  });

  test('history recovery keeps extensionless media only when the resource carries a media hint', () => {
    const context = vm.createContext({
      performance: {
        getEntriesByType: () => [
          { name: 'https://cdn.test/extensionless', initiatorType: 'video', transferSize: 1000 },
          { name: 'https://cdn.test/manifest', contentType: 'application/vnd.apple.mpegurl', transferSize: 1000 },
          { name: 'https://cdn.test/api/manifest?format=m3u8', initiatorType: 'fetch', transferSize: 1000 },
          { name: 'https://cdn.test/api/feed', initiatorType: 'fetch', transferSize: 1000 }
        ]
      },
      document: { querySelectorAll: () => [] }
    });
    const found = vm.runInContext(`(${bg.collectPageMediaHistory.toString()})()`, context);
    expect(found.map(item => item.url)).toEqual([
      'https://cdn.test/extensionless',
      'https://cdn.test/manifest',
      'https://cdn.test/api/manifest?format=m3u8'
    ]);
  });

  test('the collector is self-contained because chrome.scripting serializes it', () => {
    const source = bg.collectPageMediaHistory.toString();
    expect(source).toContain('performance.getEntriesByType');
    // A closure over a module constant would be undefined inside the page, and the
    // pattern would silently match nothing.
    expect(source).not.toContain('HISTORY_MEDIA_PATTERN');
    // currentSrc is what is playing; src is only what the markup asked for.
    expect(source).toContain('currentSrc');
    expect(source).toContain('og:video');
  });

  test('the collector runs against page globals and nothing else', () => {
    // The real injection contract: chrome.scripting sends the function source to the
    // page, so a name that only exists in the worker module would be undefined there.
    // A bare vm context is the only way to catch that, and the failure it prevents is
    // a harvest that returns zero rows and looks like an empty tab.
    const context = vm.createContext({
      performance: {
        getEntriesByType: () => [
          { name: 'https://cdn.test/v/clip.mp4?token=9', transferSize: 0 },
          { name: 'https://cdn.test/v/seg-1.ts', transferSize: 812 },
          { name: 'https://cdn.test/style.css', transferSize: 4096 },
          { name: 'blob:https://cdn.test/6f2a', transferSize: 12 }
        ]
      },
      document: {
        querySelectorAll: () => [
          { currentSrc: 'https://cdn.test/v/clip.mp4?token=9' },
          { content: 'https://cdn.test/v/trailer.m3u8' },
          { src: '' }
        ]
      }
    });
    const collected = vm.runInNewContext(`(${bg.collectPageMediaHistory.toString()})()`, context);
    expect(collected).toEqual([
      // transferSize 0 is a cross-origin response without Timing-Allow-Origin, which
      // is the common case: unknown size must stay null, not become a 0-byte file.
      { url: 'https://cdn.test/v/clip.mp4?token=9', size: null },
      { url: 'https://cdn.test/v/seg-1.ts', size: 812 },
      { url: 'https://cdn.test/v/clip.mp4?token=9', size: null },
      { url: 'https://cdn.test/v/trailer.m3u8', size: null }
    ]);
  });
});

describe('v2.2.8 root-cause fix 2: the dedup index is a receipt, not a promise', () => {
  test('an index entry records the artifact it stands for', async () => {
    const tBg = loadBackground();
    const store = {};
    tBg.chrome.storage.local.get = async () => ({ recentDownloads: store });
    tBg.chrome.storage.local.set = async (values) => { Object.assign(store, values.recentDownloads); };

    await tBg.rememberDownloadKey('key:bell', 'complete', {
      size: 4963561,
      path: 'L:\\Downloads\\Babe Blonde Boobs.m4s.mp4'
    });
    expect(store['key:bell'].size).toBe(4963561);
    expect(store['key:bell'].path).toBe('L:\\Downloads\\Babe Blonde Boobs.m4s.mp4');

    // A later status write that carries no meta must not forget where the bytes are:
    // losing the path is what made every subsequent wave-off unverifiable.
    await tBg.rememberDownloadKey('key:bell', 'skipped');
    expect(store['key:bell'].status).toBe('skipped');
    expect(store['key:bell'].path).toBe('L:\\Downloads\\Babe Blonde Boobs.m4s.mp4');
    expect(store['key:bell'].size).toBe(4963561);

    // The one-escalation marker has to survive the re-queue's own status writes, or it
    // is gone by the time the claim is looked at again and the key escalates forever.
    await tBg.rememberDownloadKey('key:esc', 'complete', {
      size: 39534, path: 'L:\\Downloads\\preview-era.mp4', escalate: true
    });
    const escalatedAt = store['key:esc'].escalatedAt;
    expect(Number.isFinite(escalatedAt)).toBe(true);
    await tBg.rememberDownloadKey('key:esc', 'pending');
    expect(store['key:esc'].escalatedAt).toBe(escalatedAt);
    expect(store['key:esc'].path).toBe('L:\\Downloads\\preview-era.mp4');
  });

  test('work that stopped advancing expires instead of holding the queue open', async () => {
    // The worker that queued a pending entry can be replaced at any moment, and
    // nothing ever reclaimed the entry, so one death made an asset unqueueable.
    expect(await bg.indexEntryIsStale({ status: 'pending', at: Date.now() - 61 * 60 * 1000 })).toBe(true);
    expect(await bg.indexEntryIsStale({ status: 'downloading', at: Date.now() - 60 * 1000 })).toBe(false);
    expect(bg.STALE_INDEX_ENTRY_MS).toBe(30 * 60 * 1000);
  });

  test('an unbacked complete claim escalates once instead of vetoing forever', async () => {
    // Quoted from the live index on 2026-12-14: 700 of 2288 entries carried neither a
    // path nor a size. Each one answered "already in library" for a card with nothing
    // on disk, which is the crawl's `deduped:index` with no file — the operator's
    // "nothing happened". Trusting those forever was the old stance; one escalation is
    // the new one: the claim gets a single chance to produce an artifact.
    const claim = { status: 'complete', at: Date.now() - 90 * 24 * 3600 * 1000 };
    expect(await bg.indexEntryIsStale(claim)).toBe(true);
    expect(claim.unbackedClaim).toBe(true);
    // Inside the work window the receipt may still be on its way, so nothing is stale.
    expect(await bg.indexEntryIsStale({ status: 'complete', at: Date.now() })).toBe(false);
    // After the escalation the same undescribable claim is trusted again: one re-queue
    // per claim, not one per visit, or a Tor budget dies re-asking the same 700 keys.
    expect(await bg.indexEntryIsStale({
      status: 'complete', at: Date.now() - 90 * 24 * 3600 * 1000, escalatedAt: Date.now() - 60 * 60 * 1000
    })).toBe(false);
  });

  test('a complete entry standing on a preview-sized file re-queues once', async () => {
    // The preview era left complete entries on 39 KB-190 KB artifacts, which vetoed a
    // 40-250 MB asset for the life of the index. The floor is set from measurements on
    // this host: previews 52,377 / 61,653 / 103,518 B and a 39,534 B non-file, against
    // the smallest genuine film at 2,232,883 B.
    expect(bg.LIBRARY_PREVIEW_FLOOR_BYTES).toBe(1024 * 1024);
    const tiny = loadBackground();
    tiny.chrome.runtime.connectNative = () => hostPort([], { success: true, exists: true, size: 39534 });
    const claim = { status: 'complete', at: Date.now(), path: 'L:\\Downloads\\Mr Big Peach And Master Ikarus playlists-10' };
    expect(await tiny.indexEntryIsStale(claim)).toBe(true);
    expect(claim.unbackedClaim).toBe(true);

    const escalated = loadBackground();
    escalated.chrome.runtime.connectNative = () => hostPort([], { success: true, exists: true, size: 39534 });
    expect(await escalated.indexEntryIsStale({
      status: 'complete', at: Date.now(), path: 'L:\\Downloads\\Mr Big Peach playlists-10', escalatedAt: Date.now() - 1000
    })).toBe(false);

    // A real film clears the floor and is not re-asked, escalated or not.
    const film = loadBackground();
    film.chrome.runtime.connectNative = () => hostPort([], { success: true, exists: true, size: 2232883 });
    expect(await film.indexEntryIsStale({
      status: 'complete', at: Date.now(), path: 'L:\\Downloads\\Video Player.mp4'
    })).toBe(false);
  });

  test('the host saying the file is gone outranks the index claiming it is there', async () => {
    const tBg = loadBackground();
    const posted = [];
    // success:true with exists:false is a fact about the library, not a host failure,
    // so it has to be able to contradict the index. The port is cached per worker,
    // so each host scenario needs its own loaded background.
    tBg.chrome.runtime.connectNative = () => hostPort(posted, { success: true, exists: false, size: null });

    expect(await tBg.indexEntryIsStale({
      status: 'complete',
      at: Date.now(),
      path: 'L:\\Downloads\\Deleted By Hand.mp4'
    })).toBe(true);
    expect(posted.some(message => message.action === 'statFile'
      && message.path === 'L:\\Downloads\\Deleted By Hand.mp4')).toBe(true);
  });

  test('a present file is waved off, a zero-byte one is not', async () => {
    const present = loadBackground();
    present.chrome.runtime.connectNative = () => hostPort([], { success: true, exists: true, size: 4963561 });
    // The 4,963,561-byte MP4 the library really holds on this machine.
    expect(await present.indexEntryIsStale({
      status: 'complete', at: Date.now(), path: 'L:\\Downloads\\Babe Blonde Boobs.m4s.mp4'
    })).toBe(false);

    // A download that died after creating the file leaves an empty artifact behind;
    // "there is a file by that name" is not the same claim as "the library has it".
    const truncated = loadBackground();
    truncated.chrome.runtime.connectNative = () => hostPort([], { success: true, exists: true, size: 0 });
    expect(await truncated.indexEntryIsStale({
      status: 'complete', at: Date.now(), path: 'L:\\Downloads\\Truncated.mp4'
    })).toBe(true);
  });

  test('a host that cannot answer is not evidence of absence', async () => {
    const tBg = loadBackground();
    // No connectNative stub: the deep stub's port cannot postMessage, so the request
    // rejects. An infrastructure gap must not become a re-download storm.
    expect(await tBg.indexEntryIsStale({
      status: 'complete', at: Date.now(), path: 'L:\\Downloads\\Unknown.mp4'
    })).toBe(false);
  });
});

function hostPort(posted, response) {
  let listener = null;
  return {
    onMessage: { addListener: (fn) => { listener = fn; } },
    onDisconnect: { addListener: () => {} },
    disconnect: () => {},
    postMessage: (message) => {
      posted.push(message);
      // The host answers asynchronously, exactly as the length-prefixed protocol does.
      const answer = typeof response === 'function' ? response(message) : response;
      Promise.resolve().then(() => listener({ requestId: message.requestId, ...answer }));
    }
  };
}

describe('the version on disk becomes the version that runs', () => {
  test('a new version restarts the worker once', async () => {
    const tBg = loadBackground({ manifest: { version: '2.2.9' } });
    const written = {};
    tBg.chrome.storage.local.get = async () => ({ selfReloadVersion: '2.2.8' });
    tBg.chrome.storage.local.set = async (values) => { Object.assign(written, values); };
    let reloaded = 0;
    tBg.chrome.runtime.reload = () => { reloaded++; };

    expect(await tBg.maybeSelfReload({ reason: 'update' })).toBe(true);
    expect(reloaded).toBe(1);
    // The marker must be committed before the restart, or the replacement worker reloads
    // again and the queue starves.
    expect(written).toEqual({ selfReloadVersion: '2.2.9' });
  });

  test('the version already reloaded for does not reload again', async () => {
    const tBg = loadBackground({ manifest: { version: '2.2.9' } });
    tBg.chrome.storage.local.get = async () => ({ selfReloadVersion: '2.2.9' });
    let wrote = false;
    tBg.chrome.storage.local.set = async () => { wrote = true; };
    let reloaded = 0;
    tBg.chrome.runtime.reload = () => { reloaded++; };

    // Chrome can fire onInstalled again after reloading an unpacked extension; without
    // this guard that is an infinite restart loop.
    expect(await tBg.maybeSelfReload({ reason: 'update' })).toBe(false);
    expect(reloaded).toBe(0);
    expect(wrote).toBe(false);
  });

  test('a first install restarts rather than skipping', async () => {
    const tBg = loadBackground({ manifest: { version: '2.2.9' } });
    tBg.chrome.storage.local.get = async () => ({});
    let reloaded = 0;
    tBg.chrome.runtime.reload = () => { reloaded++; };
    expect(await tBg.maybeSelfReload({ reason: 'install' })).toBe(true);
    expect(reloaded).toBe(1);
  });

  test('a storage failure never reaches the reload', async () => {
    const tBg = loadBackground({ manifest: { version: '2.2.9' } });
    tBg.chrome.storage.local.get = async () => { throw new Error('storage busy'); };
    let reloaded = 0;
    tBg.chrome.runtime.reload = () => { reloaded++; };
    // An unreadable marker means "unknown", and unknown must not restart a working
    // worker: the listener swallows the rejection, so this is the whole blast radius.
    await expect(tBg.maybeSelfReload({ reason: 'update' })).rejects.toThrow('storage busy');
    expect(reloaded).toBe(0);
  });

  test('the running version lands in the host log, which outlives the worker', () => {
    const source = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
    expect(source).toContain("logNativeEvent('worker-start'");
    // A Tor/Gecko build has no native host, so the stamp must be inside the guard.
    // M-21: the gate awaits the settled marker, not the first-call cache.
    expect(source).toMatch(/if \(!\(await torBuildReady\(\)\)\) \{[\s\S]{0,160}logNativeEvent\('worker-start'/);
    // The marker key is what makes the restart idempotent; a rename would break the loop
    // guard silently, in a path that only fires once per version.
    expect(source).toContain("'selfReloadVersion'");
  });
});


describe('a queue that queued nothing', () => {
  test('both silent exits and the forced bypass reach the host log', () => {
    const source = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
    // The popup now reads "Already in library" on these paths, so the host log needs
    // the matching line: without it a click that queued nothing still leaves no trace
    // on a machine nobody is watching the console on.
    expect(source.match(/logNativeEvent\('queue-dedup'/g)).toHaveLength(2);
    expect(source).toContain("logNativeEvent('queue-force'");
    // A storage index hint and a live record are different claims about the asset, so
    // each line names which one fired rather than leaving the reader to guess.
    expect(source).toMatch(/reason: 'index'/);
    expect(source).toMatch(/reason: 'record'/);
    // The yt-dlp path takes the same force flag down to its own recent-index gate,
    // otherwise a second click on a page URL never reaches the local tools at all.
    expect(source).toMatch(/const recent = force \? \{\} : await getRecentDownloadKeys\(\)/);
  });
});

describe('the status probe names the library folder', () => {
  test('the tools probe carries the host library target', async () => {
    const statusBg = loadBackground();
    const posted = [];
    // The host answers libraryTarget with {success, path, writable}; the popup needs
    // that path beside its counts, because a file relocated off the browser folder
    // otherwise looks like a download that never ran.
    statusBg.chrome.runtime.connectNative = () => hostPort(posted, {
      success: true, ytdlp: '2026.01.01', ffmpeg: true, path: 'L:\\Downloads', writable: true
    });

    const response = await new Promise((resolve) => {
      statusBg.handleMessage({ action: 'nativeStatus' }, null, resolve);
    });

    expect(response.success).toBe(true);
    expect(response.library).toBe('L:\\Downloads');
    expect(posted.slice(-2).map((message) => message.action)).toEqual(['ping', 'libraryTarget']);
  });

  test('a host that cannot answer leaves the destination unstated', async () => {
    const deadBg = loadBackground();
    deadBg.chrome.runtime.connectNative = () => {
      throw new Error('Native host disconnected');
    };

    const response = await new Promise((resolve) => {
      deadBg.handleMessage({ action: 'nativeStatus' }, null, resolve);
    });

    expect(response.success).toBe(false);
    // No folder claim at all: the popup must not guess where the file went.
    expect(response.library).toBeFalsy();
  });
});

describe('a streaming body reports where it is while it arrives', () => {
  test('chunk ticks carry bytes mid-read, not one message when the chunk lands', async () => {
    const streamBg = loadBackground({
      fetch: () => {
        // A PNG signature is what the chunkIndex 0 magic-byte gate accepts, so the
        // stream below is judged real media and the test measures progress only.
        const piece = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, ...new Array(508).fill(0x20)]);
        let reads = 0;
        return Promise.resolve({
          ok: true,
          status: 206,
          headers: {
            get: (name) => {
              const key = String(name).toLowerCase();
              if (key === 'content-length') {
                return '1024';
              }
              if (key === 'content-type') {
                return 'video/mp4';
              }
              return null;
            }
          },
          body: {
            getReader: () => ({
              read: async () => {
                reads += 1;
                if (reads <= 2) {
                  // Wall-clock gap between reads is the whole point: the tick window
                  // is 250ms, so a body that lands in one instant earns one tick.
                  await new Promise(resolve => setTimeout(resolve, 300));
                  return { value: piece, done: false };
                }
                return { done: true };
              }
            })
          }
        });
      }
    });

    const posted = [];
    streamBg.chrome.runtime.sendMessage = (message) => {
      posted.push(message);
      return Promise.resolve();
    };
    streamBg.downloadEngine.storage.saveChunk = async () => {};

    const task = {
      id: 'dl-1',
      url: 'https://site.test/v.mp4',
      pageUrl: 'https://site.test/v',
      filename: 'v.mp4',
      totalChunks: 4,
      totalSize: 4096,
      downloadedChunks: 0
    };
    await streamBg.downloadEngine.downloadChunk(task, 0);

    const ticks = posted.filter((message) => message.action === 'downloadProgress');
    // Two 300ms reads straddling the 250ms window is two ticks; the old code
    // sent exactly one, after the whole chunk had already landed.
    expect(ticks).toHaveLength(3);
    expect(ticks.slice(0, 2).map((tick) => tick.bytesDone)).toEqual([512, 1024]);
    expect(ticks.slice(0, 2).map((tick) => tick.totalBytes)).toEqual([4096, 4096]);
    expect(ticks.slice(0, 2).map((tick) => Number(tick.progress.toFixed(1)))).toEqual([12.5, 25]);
    // A mid-flight tick may never claim completion, however close the bytes get.
    expect(Math.max(...ticks.map((tick) => tick.progress))).toBeLessThanOrEqual(99.9);
    expect(task.downloadedChunks).toBe(1);
  });

  test('a body with no stream to observe still downloads', async () => {
    const frozenBg = loadBackground({
      fetch: () => Promise.resolve({
        ok: true,
        status: 206,
        headers: {
          get: (name) => {
            const key = String(name).toLowerCase();
            if (key === 'content-type') {
              return 'video/mp4';
            }
            return null;
          }
        },
        // Chrome hands a cached response without a readable body; the progress
        // wrapper has to fall back to arrayBuffer() rather than crash on getReader.
        arrayBuffer: () => Promise.resolve(
          Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]).buffer
        )
      })
    });

    const posted = [];
    frozenBg.chrome.runtime.sendMessage = (message) => {
      posted.push(message);
      return Promise.resolve();
    };
    frozenBg.downloadEngine.storage.saveChunk = async () => {};

    const task = {
      id: 'dl-2',
      url: 'https://site.test/v.mp4',
      pageUrl: 'https://site.test/v',
      filename: 'v.mp4',
      totalChunks: 1,
      totalSize: 7,
      downloadedChunks: 0
    };
    await frozenBg.downloadEngine.downloadChunk(task, 0);

    expect(posted.filter((message) => message.action === 'downloadProgress')).toHaveLength(1);
    expect(task.downloadedChunks).toBe(1);
  });

  test('the progress plumbing lives in the body reader, not in the callers', () => {
    const source = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
    // One reader loop covers every fetch path (chunk, HLS segment, DASH segment),
    // which is why the bar now creeps on streaming sites rather than only on chunks.
    expect(source).toContain('async function readBodyWithProgress(response, onBytes)');
    expect(source.match(/await readBodyWithProgress\(response, /g)).toHaveLength(2);
    // Streaming readers get a fresh timeout window before each read, or a slow
    // 60 MB body dies on the window armed when its headers arrived.
    expect(source).toContain('response.keepAlive = arm');
    expect(source).toContain("typeof response.keepAlive === 'function'");
    // A tick is throttled by wall clock, so thousands of reads cannot each post.
    expect(source).toContain('const PROGRESS_TICK_MS = 250');
  });
});

describe('scanned page art is waved off instead of saved', () => {
  // A gallery crawl queues every image the sniffer saw, and a busy gallery is paved
  // with the site's own chrome: logos, badges, icon sheets, avatars. The container
  // cannot tell those from album photos, so the name and the weight do the separating
  // — and only for work that arrived from a scan.
  function queueSetup() {
    const queueBg = loadBackground();
    const state = {};
    queueBg.chrome.storage.local.get = async (keys) => {
      if (typeof keys === 'string') {
        return { [keys]: state[keys] };
      }
      return Object.fromEntries((keys || []).filter(key => key in state).map(key => [key, state[key]]));
    };
    queueBg.chrome.storage.local.set = async (values) => { Object.assign(state, values); };
    queueBg.downloadEngine.storage.useMemoryStorage('test');
    queueBg.downloadEngine.processQueue = () => {};
    return queueBg;
  }

  test('the keyword list names whole path segments, not substrings', () => {
    expect(bg.siteArtKeyword('https://cdn.test/gallery/of-logo-b.jpg')).toBe('logo');
    expect(bg.siteArtKeyword('https://cdn.test/icons/close.svg')).toBe('icons');
    expect(bg.siteArtKeyword('https://cdn.test/skin/cky-placeholder.svg')).toBe('placeholder');
    expect(bg.siteArtKeyword('https://cdn.test/user/profiles/123/profile.jpg?v=4')).toBe('profiles');
    // JFF serves album previews under a segment starting with "thumbnail": the
    // old "thumbs?" alternative required a boundary right after "thumb", so
    // "thumbnail" sailed past the gate and the byte floor had to catch four of
    // them after the size probe.
    expect(bg.siteArtKeyword('https://media.justfor.fans/media/8/1/9/819975a398067dff95f63ad170c44fe8/thumbnail-0001-F9A81672.jpg')).toBe('thumbnail');
    expect(bg.siteArtKeyword('https://media.justfor.fans/media/thumbnails/abc.png')).toBe('thumbnails');
    // Brand words filed around a real photo must not wave it off: the album happens
    // to live under /photos/logo2/, and a dog called small is not brand chrome.
    expect(bg.siteArtKeyword('https://cdn.test/photos/logo2/sunset.jpg')).toBeNull();
    expect(bg.siteArtKeyword('https://cdn.test/images/small-dog.jpg')).toBeNull();
    expect(bg.siteArtKeyword('https://cdn.test/ShockingTrustingSpringbok.jpg')).toBeNull();
    // A GUID thumbnail has no word to trip on; that is the byte floor's job, which is
    // why the two gates are separate and the floor is a constant, not a guess.
    expect(bg.siteArtKeyword('https://cdn.test/gallery/90D8C4D7-1F2B-4C3D.jpg')).toBeNull();
    expect(bg.MIN_SCANNED_IMAGE_BYTES).toBe(100 * 1024);
  });

  test('log keys keep the tail of the URL, where the identity lives', () => {
    // A head slice of a media CDN URL shows only the host and the first
    // directory, so a log line could not be matched to the file it described.
    const key = 'https://media.justfor.fans/media/8/1/9/819975a398067dff95f63ad170c44fe8/1507523-MC-1641758928401/0001-F9A81672-0FCF-4106-A8E2-5D09F64D8F6F.jpeg';
    const short = bg.shortKey(key);
    expect(short.length).toBeLessThanOrEqual(81);
    expect(short).not.toContain('media.justfor.fans');
    expect(short.endsWith('0001-F9A81672-0FCF-4106-A8E2-5D09F64D8F6F.jpeg')).toBe(true);
    expect(bg.shortKey('https://a.test/b.jpg')).toBe('https://a.test/b.jpg');
    expect(bg.shortKey(null)).toBe('');
  });

  test('album photos sharing a postkey id compose distinct names through the queue', async () => {
    // The queue call site used to drop the URL, so the shared-directory check
    // never saw the postkey two levels up the path: every photo of one
    // JustFor.Fans album composed to "Title [819975a39806]" and the browser
    // resolved the clash with (1)..(8).
    const queueBg = queueSetup();
    const postkey = '819975a398067dff95f63ad170c44fe8';
    const album = '1507523-MC-1641758928401';
    const queuePhoto = (n, uuid) => queueBg.downloadEngine.addToQueue({
      url: `https://media.justfor.fans/media/8/1/9/${postkey}/${album}/000${n}-${uuid}.jpeg`,
      pageUrl: 'https://justfor.fans/fitness_mgs',
      title: 'Fitness_Mgs @ JustFor.Fans',
      scan: false
    }, {});
    const one = await queuePhoto(1, 'F9A81672-0FCF-4106-A8E2-5D09F64D8F6F');
    const two = await queuePhoto(2, '403F532F-9457-4909-B5D5-70D80B97D920');
    expect(one).toBeTruthy();
    expect(two).toBeTruthy();
    expect(one).not.toBe(two);
    const records = await queueBg.downloadEngine.storage.getAllDownloads();
    const titles = records.map((record) => record.title).sort();
    expect(titles).toHaveLength(2);
    for (const entry of titles) {
      expect(entry).toMatch(/^Fitness_Mgs @ JustFor\.Fans \[000[12]-[0-9A-F]-[0-9a-f]{5}\]$/);
    }
    expect(titles[0]).not.toBe(titles[1]);
  });

  test('a scan-derived logo never reaches the queue and names the word it tripped', async () => {
    const queueBg = queueSetup();
    const report = {};
    const dropped = await queueBg.downloadEngine.addToQueue({
      url: 'https://cdn.gallery.test/gallery/of-logo-b.jpg',
      pageUrl: 'https://gallery.test/album/12',
      scan: true
    }, report);

    expect(dropped).toBeNull();
    expect(report.junk).toBe('site-chrome');
    expect(queueBg.downloadEngine.downloadQueue.items).toHaveLength(0);
  });

  test('the same image queued by hand is the download a person asked for', async () => {
    const queueBg = queueSetup();
    const report = {};
    const kept = await queueBg.downloadEngine.addToQueue({
      url: 'https://cdn.gallery.test/gallery/of-logo-b.jpg',
      pageUrl: 'https://gallery.test/album/12',
      scan: false
    }, report);

    expect(kept).toBeTruthy();
    expect(report.junk).toBeUndefined();
    expect(queueBg.downloadEngine.downloadQueue.items.map((task) => task.scan)).toEqual([false]);
  });

  test('force outranks both gates', async () => {
    const queueBg = queueSetup();
    const forced = await queueBg.downloadEngine.addToQueue({
      url: 'https://cdn.gallery.test/icons/close.svg',
      pageUrl: 'https://gallery.test/album/12',
      scan: true,
      force: true
    });

    expect(forced).toBeTruthy();
    expect(queueBg.downloadEngine.downloadQueue.items).toHaveLength(1);
  });

  // The byte floor has to answer where the size probe already knows the weight:
  // a scraped DOM image carries no size at queue time, so the floor runs inside
  // runHttpDownload once the header has arrived and before any byte is written.
  function floorSetup(sizeBytes) {
    const floorBg = loadBackground();
    const engine = floorBg.downloadEngine;
    engine.getFileMetadata = async () => ({
      status: 200,
      contentType: 'image/jpeg',
      size: sizeBytes,
      supportsRange: true
    });
    let bytesFetched = 0;
    engine.downloadChunkWithRetry = async () => {
      bytesFetched += 1;
      throw new Error('stop the test at the first byte');
    };
    const skipped = [];
    floorBg.chrome.runtime.sendMessage = (message) => {
      if (message && message.action === 'downloadSkipped') {
        skipped.push(message.reason);
      }
      return Promise.resolve();
    };
    engine.storage.useMemoryStorage('test');
    engine.updateDownloadIgnoreMissing = async () => {};
    return { engine, bytesFetched: () => bytesFetched, skipped: () => skipped };
  }

  test('a scan-derived image under the floor is waved off before the first byte', async () => {
    const { engine, bytesFetched, skipped } = floorSetup(42 * 1024);
    const task = {
      id: 'dl-floor',
      url: 'https://cdn.gallery.test/gallery/thumb-x.jpg',
      pageUrl: 'https://gallery.test/album/12',
      filename: 'thumb-x.jpg',
      scan: true,
      canonicalKey: 'https://cdn.gallery.test/gallery/thumb-x.jpg',
      status: 'downloading'
    };

    expect(await engine.runHttpDownload(task).catch(() => 'thrown')).toBe(false);
    expect(bytesFetched()).toBe(0);
    expect(skipped()).toEqual(['image-under-byte-floor']);
  });

  test('the floor holds only scans, and a zero size does not wave anything off', async () => {
    const targeted = {
      id: 'dl-pick',
      url: 'https://cdn.gallery.test/gallery/of-logo-b.jpg',
      pageUrl: 'https://gallery.test/album/12',
      filename: 'of-logo-b.jpg',
      canonicalKey: 'https://cdn.gallery.test/gallery/of-logo-b.jpg',
      // The engine flips the record to downloading before it opens the connection;
      // any other status makes the chunk loop bail without fetching, which would
      // make this test pass for the wrong reason.
      status: 'downloading'
    };

    // No scan flag: a person targeted this image, so its weight is none of the engine's business.
    const light = floorSetup(42 * 1024);
    await light.engine.runHttpDownload(targeted).catch(() => null);
    expect(light.bytesFetched()).toBe(1);
    expect(light.skipped()).toEqual([]);

    // A server hiding Content-Length answers size 0: save rather than guess.
    const unknown = floorSetup(0);
    await unknown.engine.runHttpDownload({ ...targeted, scan: true, id: 'dl-unknown' }).catch(() => null);
    expect(unknown.bytesFetched()).toBe(1);
    expect(unknown.skipped()).toEqual([]);

    // The 570 KB and 866 KB GUID jpgs already on the share sit above the floor.
    const heavy = floorSetup(570 * 1024);
    await heavy.engine.runHttpDownload({ ...targeted, scan: true, id: 'dl-heavy' }).catch(() => null);
    expect(heavy.bytesFetched()).toBe(1);
    expect(heavy.skipped()).toEqual([]);
  });

  test('card items are named from the card slug, not the site-wide page title', async () => {
    const bg = loadBackground();
    const queued = [];
    bg.downloadEngine.addToQueue = async (options) => { queued.push(options); return `q-${queued.length}`; };
    const job = { cancelled: false, openTabs: new Map() };
    await bg.queueCardMedia(job, { tabId: 7, stopped: false }, [
      { url: 'https://cdn.test/a.mp4' },
      { url: 'https://cdn.test/b.mp4' }
    ], 'https://faphouse.com/videos/amazing-gay-vr-12345');
    // The slug names the asset; the shared title would name both files alike.
    expect(queued.map(q => q.title)).toEqual(['Amazing Gay vr', 'Amazing Gay vr']);
    expect(queued.every(q => q.uniqueSuffix === true)).toBe(true);
  });

  test('a shared page title does not override the card slug', async () => {
    const bg = loadBackground();
    const queued = [];
    bg.downloadEngine.addToQueue = async (options) => { queued.push(options); return `q-${queued.length}`; };
    const job = { cancelled: false, openTabs: new Map() };
    const pageUrl = 'https://faphouse.com/videos/amazing-gay-vr-12345';
    await bg.queueCardMedia(job, { tabId: 7, stopped: false }, [
      { url: 'https://cdn.test/a.mp4', itemTitle: 'Actual Clip', title: 'Actual Clip', pageTitle: 'Shared Site Title', pageUrl },
      { url: 'https://cdn.test/b.mp4', itemTitle: 'Shared Site Title', title: 'Shared Site Title', pageTitle: 'Shared Site Title', pageUrl }
    ], pageUrl);
    expect(queued.map(q => q.title)).toEqual(['Actual Clip', 'Amazing Gay vr']);
  });

  // Quoted against the real crawl: 10:00:37-10:00:45 six cards each logged
  // `"sniffed":2,"downloadable":1` with only a 52-103 KB hash-path mp4, and
  // 12:44:01 logged `"done":4,"total":4,"queued":0` — the teaser was already in
  // the index, so the film was never fetched. Meanwhile the page's own resource
  // timeline proved the manifest does arrive, 2-10 s later (4 of 4 cards).
  const TEASER_MP4 = 'https://publisher-media.gff.media/01a1581a-8002-730c-9a62-dd7f1d5da251/media/33/339172dd48ad6b4cbd6f7835f1a486301f252658a2cb3d761e007f3a849c92ae.mp4';
  const TOKEN_MANIFEST = 'https://cdn.gff.network/p/bFuoWDO4hMCF5UpbZincpD0NyXRo6HYAGEFeA7bt7vmmBt6N9hzv';

  test('a preview-sized mp4 does not end the card wait; the manifest does', () => {
    const bg = loadBackground();
    const teaser = { url: TEASER_MP4, size: 61653, mimeType: 'video/mp4' };
    const manifest = { url: TOKEN_MANIFEST, size: null, mimeType: 'application/vnd.apple.mpegurl' };
    // 300 ms in, the only candidate is a teaser: keep polling for the manifest.
    expect(bg.cardMediaPollVerdict([teaser], 300)).toBe('wait');
    // A 61 KB teaser and a 35-minute film are not the same asset.
    expect(bg.cardMediaPollVerdict([teaser, manifest], 2400)).toBe('manifest');
    expect(bg.cardMediaPollVerdict([manifest], 300)).toBe('manifest');
  });

  test('a large progressive ends the card wait without a manifest', () => {
    const bg = loadBackground();
    const feature = { url: 'https://cdn.test/film.mp4', size: 330012003, mimeType: 'video/mp4' };
    const unknown = { url: 'https://cdn.test/film.mp4', size: null, mimeType: 'video/mp4' };
    expect(bg.cardMediaPollVerdict([feature], 300)).toBe('final');
    // The old rule trusted a missing Content-Length and ended the wait at ~300 ms.
    // That is what produced 178/178 NO PAYLOAD on justthegays.tv: the card's
    // preview is sniffed inside the first second with size null, so the wait ended
    // before anything else could arrive (measured 2026-12-14, tmp/probe-card-timing2.mjs:
    // film entry {url: https://cdn.gff.network/p/<token>, mimeType: 'video/mp4',
    // size: null} present at -844 ms to +901 ms around the wake). An unknown size
    // is now held for the claim window, not answered instantly.
    expect(bg.cardMediaPollVerdict([unknown], 300)).toBe('wait');
    expect(bg.cardMediaPollVerdict([unknown], bg.CARD_MEDIA_CLAIM_MIN_WAIT_MS)).toBe('final');
    // Below the cutoff it is a teaser and the wait continues.
    expect(bg.cardMediaPollVerdict(
      [{ url: 'https://cdn.test/film.mp4', size: bg.PROGRESSIVE_FINAL_MIN_BYTES - 1 }], 300))
      .toBe('wait');
    // With no wire claim at all the candidate is not evidence of a film: hold for
    // the whole manifest budget rather than the claim window.
    expect(bg.cardMediaPollVerdict(
      [{ url: 'https://cdn.test/blobby', size: null }], bg.CARD_MEDIA_CLAIM_MIN_WAIT_MS + 5000))
      .toBe('wait');
    expect(bg.CARD_MEDIA_CLAIM_MIN_WAIT_MS).toBeLessThan(bg.CARD_MANIFEST_POLL_TIMEOUT_MS);
  });

  // The live shape on justthegays.tv, quoted from tmp/probe-card-timing2.mjs on
  // 2026-12-14: {url: 'https://cdn.gff.network/p/<66-char-token>', mimeType:
  // 'video/mp4', size: null} — an extension-less URL the page-shaped veto used to
  // refuse (it is what turned dl=1 into queued=0). The mime claim is what saves it.
  test('an extension-less film URL with a video mime claim is queued, not vetoed', async () => {
    const bg = loadBackground();
    const queued = [];
    bg.downloadEngine.addToQueue = async (options) => { queued.push(options); return `q-${queued.length}`; };
    const reports = [];
    const token = 'https://cdn.gff.network/p/bFuoWHxvnLb5uig6RqnOxhL0kS0m5FVZ0uL0gqCLTq5FVGkS0m5FVZ0uL0gqCLTq';
    const n = await bg.queueCardMedia(
      { cancelled: false, openTabs: new Map() },
      { tabId: 7, stopped: false },
      [{ url: token, mimeType: 'video/mp4', size: null }],
      'https://justthegays.tv/video/some-card-i3pl3',
      [],
      reports
    );
    expect(n).toBe(1);
    expect(queued.map(q => q.url)).toEqual([token]);
    expect(reports).toHaveLength(0);
  });

  // SICRY is the listing's second link source (native host → python sicry.fetch
  // over Tor). The host is optional, and the Tor build ships without one at all,
  // so every failure mode has to answer "no links" rather than throw: losing the
  // second source must never cost the crawl the first.
  test('the SICRY link lane answers, degrades, and never throws', async () => {
    // One fresh worker per host behaviour. getNativePort() memoises the port on
    // first use and only clears it on disconnect, so reassigning connectNative on
    // an already-spoken worker installs a host that is never asked — the second
    // and third lanes would silently re-answer with the first host.
    const lane = (reply) => {
      const bg = loadBackground();
      const posted = [];
      bg.chrome.runtime.connectNative = () => hostPort(posted, reply);
      return { bg, posted };
    };
    const answered = lane({
      success: true,
      links: [{ href: 'https://cdn.test/a' }, { href: 'https://cdn.test/b' }, { href: '' }]
    });
    await expect(answered.bg.sicryLinksFor('https://site.test/videos')).resolves
      .toEqual(['https://cdn.test/a', 'https://cdn.test/b']);
    // nativeRequest resolves the Tor SOCKS endpoint before it posts, and that probe
    // is a `ping` on the same port (hostAcceptsTorSocks). The lane's own request is
    // therefore allowed to be preceded by the probe, but it must be this page URL
    // asked of the host and it must be asked exactly once.
    const asked = answered.posted.filter(message => message.action === 'sicryLinks');
    expect(asked).toHaveLength(1);
    expect(asked[0].url).toBe('https://site.test/videos');
    // A whole listing has to survive the lane. Measured on the page this number comes
    // from: 178 /video/ links in the server HTML. With the lane's ceiling below that,
    // the rescue silently became a sample — which is how "the page is full of videos"
    // turned into a couple of downloads.
    const many = lane({
      success: true,
      links: Array.from({ length: 178 }, (_unused, i) => ({ href: `https://site.test/video/${i}` }))
    });
    await expect(many.bg.sicryLinksFor('https://site.test/videos')).resolves.toHaveLength(178);
    // A host that answers but has no SICRY installed is an empty list, not an error.
    const noSicry = lane({ success: false, error: 'no SICRY directory' });
    await expect(noSicry.bg.sicryLinksFor('https://site.test/videos')).resolves.toEqual([]);
    // A host that cannot be reached at all (no native manifest, Tor build) is the
    // same: Chrome hands back a port that dies on the first write.
    const dead = lane(() => {
      throw new Error('Attempt to postMessage on disconnected port');
    });
    await expect(dead.bg.sicryLinksFor('https://site.test/videos')).resolves.toEqual([]);
  });

  test('a reused crawl tab keeps its tab and a stale candidate cannot answer for it', () => {
    const bg = loadBackground();
    expect(bg.CARD_CRAWL_REUSE_TAB).toBe(true);
    // An entry stamped before this card's navigation is the previous card's.
    const now = Date.now();
    const list = [
      { url: 'https://cdn.test/previous.mp4', timestamp: now - 60000 },
      { url: 'https://cdn.test/current.mp4', timestamp: now }
    ];
    expect(bg.freshSince(list, { navStartedAt: now - 100 }).map(m => m.url))
      .toEqual(['https://cdn.test/current.mp4']);
    // The floor never empties the list: a store whose clock predates the worker,
    // or entries with no timestamp at all, survive.
    expect(bg.freshSince([{ url: 'https://cdn.test/old.mp4', timestamp: 1 }], { navStartedAt: now }))
      .toHaveLength(1);
    expect(bg.freshSince([{ url: 'https://cdn.test/no-ts.mp4' }], { navStartedAt: now }))
      .toHaveLength(1);
  });

  test('a page with no player is bounded by the short budget, not the manifest one', () => {
    const bg = loadBackground();
    const poster = { url: 'https://cdn.test/preview.jpg', size: 9000, mimeType: 'image/jpeg' };
    expect(bg.cardMediaPollVerdict([poster], 1000)).toBe('wait');
    expect(bg.cardMediaPollVerdict([poster], bg.CARD_MEDIA_POLL_TIMEOUT_MS)).toBe('nothing');
    // And it never outranks the manifest budget it is nested inside.
    expect(bg.CARD_MEDIA_POLL_TIMEOUT_MS).toBeLessThan(bg.CARD_MANIFEST_POLL_TIMEOUT_MS);
  });

  test('a manifest present on a card suppresses that card\'s teaser duplicate', async () => {
    const bg = loadBackground();
    const queued = [];
    bg.downloadEngine.addToQueue = async (options) => { queued.push(options); return `q-${queued.length}`; };
    const job = { cancelled: false, openTabs: new Map() };
    await bg.queueCardMedia(job, { tabId: 7, stopped: false }, [
      { url: TOKEN_MANIFEST, mimeType: 'application/vnd.apple.mpegurl', size: null },
      { url: TEASER_MP4, mimeType: 'video/mp4', size: 61653 }
    ], 'https://justthegays.tv/playlists/2512-173/watch/braxton-stone-3xqaw-6');
    // Quoted from the live crawl: `"candidates":2,"queued":2` for one film.
    expect(queued.map(q => q.url)).toEqual([TOKEN_MANIFEST]);
  });

  test('a large second video survives manifest suppression', async () => {
    const bg = loadBackground();
    const queued = [];
    bg.downloadEngine.addToQueue = async (options) => { queued.push(options); return `q-${queued.length}`; };
    const job = { cancelled: false, openTabs: new Map() };
    await bg.queueCardMedia(job, { tabId: 7, stopped: false }, [
      { url: TOKEN_MANIFEST, mimeType: 'application/vnd.apple.mpegurl', size: null },
      { url: 'https://cdn.test/feature.mp4', mimeType: 'video/mp4', size: 88 * 1024 * 1024 }
    ], 'https://justthegays.tv/playlists/2512-173/watch/braxton-stone-3xqaw-6');
    expect(queued.map(q => q.url)).toEqual([TOKEN_MANIFEST, 'https://cdn.test/feature.mp4']);
  });

  test('a title-less card page falls back to the page title plus the id suffix', async () => {    const bg = loadBackground();
    const queued = [];
    bg.downloadEngine.addToQueue = async (options) => { queued.push(options); return `q-${queued.length}`; };
    const job = { cancelled: false, openTabs: new Map() };
    await bg.queueCardMedia(job, { tabId: 7, stopped: false }, [
      { url: 'https://cdn.test/a.mp4', pageTitle: 'Faphouse Gay VR Porn Videos' }
    ], 'https://faphouse.com/v/12345');
    expect(queued[0].title).toBe('Faphouse Gay VR Porn Videos');
    expect(queued[0].uniqueSuffix).toBe(true);
  });

  test('a preview URL is resolved to its owner page before the bytes', async () => {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    const pages = [];
    engine.retryViaPageResolution = async (task, page) => { pages.push(page); return true; };
    const task = {
      url: 'https://thumb-ah.flixcdn.com/xc/vI/vIcI7O/preview/big-720-pm35Nv.mp4',
      pageUrl: 'https://faphouse.com/gay/videos/vr'
    };
    const saved = await engine.runHttpDownload(task);
    // Re-queued from the film's page; the preview's bytes were never fetched.
    expect(saved).toBe(false);
    expect(pages).toEqual(['https://faphouse.com/videos/vIcI7O']);
  });

  test('a card crawl drops site art from the merge even when the tab had media', () => {
    const source = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
    // The old drop only ran when a tab produced no media at all, so a logo sitting
    // beside a real clip still reached the queue. This drop is unconditional.
    expect(source).toContain('if (isImageMedia({ url: item.url }) && siteArtKeyword(item.url)) {');
    expect(source).toContain('junkDropped,');
    // Every scan-derived queue site has to opt in, or the gate silently protects nothing.
    expect(source.match(/scan: true/g).length).toBeGreaterThanOrEqual(6);
  });
});

describe('scrape failures leave a named event', () => {
  test('an HTTP failure is logged instead of becoming an unexplained empty page', async () => {
    const failingBg = loadBackground({ fetch: async () => ({ ok: false, status: 503 }) });
    const events = [];
    failingBg.context.logNativeEvent = (name, detail) => { events.push({ name, detail }); };

    const found = await failingBg.videoScraper.scrapeVideoPage('https://site.test/watch/1');

    expect(found).toEqual([]);
    expect(events).toContainEqual({
      name: 'scrape-failed',
      detail: { stage: 'page', pageUrl: 'https://site.test/watch/1', error: expect.stringContaining('503') }
    });
  });
});

describe('scraping method plan and dispatch', () => {
  // planScraping is the pure assessor: it says which methods a context should
  // run, in what order, and never touches the browser. The per-method helpers
  // are the chrome.*-using workers; scrapeByMethod is the dispatcher between
  // the two.

  test('a tab-only context plans sniff and harvest, no tab-less methods', () => {
    const plan = bg.planScraping({ tabId: 7 });
    expect(plan.map(m => m.method)).toEqual(['sniff', 'harvest']);
    expect(plan.every(m => m.tabId === 7)).toBe(true);
  });

  test('a page-only context plans scrape and native, no tab-local methods', () => {
    const plan = bg.planScraping({ pageUrl: 'https://example.com/p' });
    expect(plan.map(m => m.method)).toEqual(['scrape', 'native']);
    expect(plan.every(m => m.pageUrl === 'https://example.com/p')).toBe(true);
  });

  test('exclude drops methods the caller cannot use', () => {
    const plan = bg.planScraping({ tabId: 7, pageUrl: 'https://example.com/p', exclude: ['native'] });
    expect(plan.map(m => m.method)).toEqual(['sniff', 'harvest', 'scrape']);
  });

  test('order re-arranges the plan, keeping canonical order for unnamed methods', () => {
    const plan = bg.planScraping({
      tabId: 7,
      pageUrl: 'https://example.com/p',
      order: ['harvest', 'scrape', 'sniff']
    });
    expect(plan.map(m => m.method)).toEqual(['harvest', 'scrape', 'sniff', 'native']);
  });

  test('scrapeByMethod dispatches to the helper that matches the plan entry', async () => {
    const plan = bg.planScraping({ tabId: 11, pageUrl: 'https://example.com/p', exclude: ['native'] });
    const harvest = await bg.scrapeByMethod(plan.find(m => m.method === 'harvest'));
    expect(typeof harvest).toBe('number');
    const sniff = await bg.scrapeByMethod(plan.find(m => m.method === 'sniff'));
    expect(Array.isArray(sniff)).toBe(true);
    const scrape = await bg.scrapeByMethod(plan.find(m => m.method === 'scrape'));
    expect(Array.isArray(scrape)).toBe(true);
  });

  test("sniffMedia returns the sniffer capture for a tab", () => {
    const tabId = 7788;
    bg.detectedMediaByTab.set(tabId, new Map([
      ['https://cdn.test/video.mp4', { url: 'https://cdn.test/video.mp4', size: 50 * 1024 * 1024, mimeType: 'video/mp4', timestamp: 1 }]
    ]));
    const media = bg.sniffMedia(tabId);
    expect(media.map(item => item.url)).toEqual(['https://cdn.test/video.mp4']);
  });

  test('scrapePageHtml falls back to an empty list when the scrape fails', async () => {
    const scrapeBg = loadBackground();
    scrapeBg.videoScraper.scrapeVideoPage = async () => { throw new Error('network down'); };
    const result = await scrapeBg.scrapePageHtml('https://example.com/p');
    expect(result).toEqual([]);
  });
});

describe('download method plan and dispatch', () => {
  // planDownload is the pure assessor: it says which download method a task
  // should use, in one entry. runDownloadByMethod is the dispatcher between the
  // plan and the engine's per-method helpers; planHttpMode is the pure decide
  // inside the direct-file helper.

  test('an explicit segment list plans segments, nothing else', () => {
    const plan = bg.planDownload({ url: 'https://example.com/p.mp4', urls: ['https://cdn.test/a.ts'] });
    expect(plan.map(m => m.method)).toEqual(['segments']);
  });

  test('a manifest plans its own method, not the file path', () => {
    expect(bg.planDownload({ url: 'https://example.com/master.m3u8' }).map(m => m.method)).toEqual(['hls']);
    expect(bg.planDownload({ url: 'https://example.com/stream.mpd' }).map(m => m.method)).toEqual(['dash']);
  });

  test('a MIME-only manifest plans HLS or DASH instead of saving playlist text', () => {
    expect(bg.planDownload({ url: 'https://cdn.test/p/signed', mimeType: 'application/vnd.apple.mpegurl' }).map(m => m.method)).toEqual(['hls']);
    expect(bg.planDownload({ url: 'https://cdn.test/p/signed', mimeType: 'application/dash+xml' }).map(m => m.method)).toEqual(['dash']);
  });

  test('everything else plans http', () => {
    expect(bg.planDownload({ url: 'https://example.com/clip.mp4' }).map(m => m.method)).toEqual(['http']);
  });

  test('exclude drops the only viable method and leaves http', () => {
    expect(bg.planDownload({ url: 'https://example.com/master.m3u8', exclude: ['hls'] }).map(m => m.method)).toEqual(['http']);
    expect(bg.planDownload({ url: 'https://example.com/master.mpd', exclude: ['dash'] }).map(m => m.method)).toEqual(['http']);
  });

  test('exclude can empty the plan, and the caller fails loudly', () => {
    expect(bg.planDownload({ url: 'https://example.com/clip.mp4', exclude: ['http'] })).toEqual([]);
  });

  test('planHttpMode picks direct only for a non-Range host past the threshold', () => {
    const at = bg.DIRECT_STREAM_MIN_BYTES;
    expect(bg.planHttpMode({ supportsRange: false, size: at })).toBe('direct');
    expect(bg.planHttpMode({ supportsRange: true, size: at })).toBe('chunked');
    expect(bg.planHttpMode({ supportsRange: false, size: at - 1 })).toBe('chunked');
  });

  test('runDownloadByMethod dispatches to the helper that matches the plan entry', async () => {
    const freshBg = loadBackground();
    const engine = freshBg.downloadEngine;
    const calls = [];
    engine.runSegmentsDownload = async () => { calls.push('segments'); return true; };
    engine.runDashDownload = async () => { calls.push('dash'); return true; };
    engine.runHlsDownload = async () => { calls.push('hls'); return true; };
    engine.runHttpDownload = async () => { calls.push('http'); return true; };
    const task = { url: 'https://example.com/clip.mp4', urls: null };
    await freshBg.runDownloadByMethod(engine, { method: 'segments' }, task);
    await freshBg.runDownloadByMethod(engine, { method: 'dash' }, task);
    await freshBg.runDownloadByMethod(engine, { method: 'hls' }, task);
    await freshBg.runDownloadByMethod(engine, { method: 'http' }, task);
    expect(calls).toEqual(['segments', 'dash', 'hls', 'http']);
  });
});

describe('live/audio/subtitle/thumbnail methods', () => {
  // The four new methods wired into the same assess -> decide -> helper
  // architecture as the decide-step work: live is a window-poll inside the
  // HLS helper, audio is a kind-driven filename/merge shape, and subtitle and
  // thumbnail are sidecar downloads beside the main file.

  test('isLivePlaylist is true only when the playlist has no EXT-X-ENDLIST', () => {
    expect(bg.isLivePlaylist('#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\nseg1.ts')).toBe(true);
    expect(bg.isLivePlaylist('#EXTM3U\n#EXT-X-ENDLIST\n#EXTINF:6,\nseg1.ts')).toBe(false);
    expect(bg.isLivePlaylist('')).toBe(true);
  });

  test('pickSubtitleRendition prefers DEFAULT=YES, then the first declared, else null', () => {
    expect(bg.pickSubtitleRendition([
      { uri: 'a.vtt', isDefault: false },
      { uri: 'b.vtt', isDefault: true }
    ]).uri).toBe('b.vtt');
    expect(bg.pickSubtitleRendition([{ uri: 'a.vtt', isDefault: false }]).uri).toBe('a.vtt');
    expect(bg.pickSubtitleRendition([])).toBe(null);
    expect(bg.pickSubtitleRendition(null)).toBe(null);
  });

  test('an audio task downloads the audio rendition and names the file .audio.ts', async () => {
    const freshBg = loadBackground();
    const engine = freshBg.downloadEngine;
    const masterText = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="en",URI="audio.m3u8",DEFAULT=YES',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1920x1080,AUDIO="audio"',
      'video.m3u8',
      '#EXT-X-ENDLIST'
    ].join('\n');
    const audioText = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:6',
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXTINF:6,',
      'seg1.ts',
      '#EXT-X-ENDLIST'
    ].join('\n');
    engine.fetchTextWithRetry = async (url) => (String(url).endsWith('master.m3u8') ? masterText : audioText);
    engine.fetchArrayBufferWithRetry = async () => new ArrayBuffer(100);
    engine.storage.getChunkIndices = async () => [];
    engine.storage.deleteChunk = async () => {};
    engine.storage.saveChunk = async () => {};
    engine.updateDownloadIgnoreMissing = async () => {};
    const task = {
      id: 't-audio',
      kind: 'audio',
      url: 'https://example.com/master.m3u8',
      filename: 'clip.mp4',
      title: 'Clip',
      pageUrl: 'https://example.com/p',
      status: 'downloading'
    };
    const finished = await engine.runHlsDownload(task);
    expect(finished).toBe(true);
    expect(task.filename).toBe('Clip.audio.ts');
    expect(task.audioSegmentCount).toBe(0);
    expect(task.hasAudioTrack).toBe(false);
  });

  test('a live playlist polls the window and finalizes with what it has', async () => {
    const freshBg = loadBackground();
    const engine = freshBg.downloadEngine;
    const liveText = [
      '#EXTM3U',
      '#EXT-X-TARGETDURATION:6',
      '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXTINF:6,',
      'seg1.ts'
    ].join('\n');
    engine.fetchTextWithRetry = async () => liveText;
    engine.fetchArrayBufferWithRetry = async () => new ArrayBuffer(100);
    engine.storage.getChunkIndices = async () => [];
    engine.storage.deleteChunk = async () => {};
    engine.storage.saveChunk = async () => {};
    engine.updateDownloadIgnoreMissing = async () => {};
    const task = {
      id: 't-live',
      kind: 'video',
      url: 'https://example.com/live.m3u8',
      filename: 'live.mp4',
      title: 'Live',
      pageUrl: 'https://example.com/p',
      status: 'downloading',
      liveBudgetMs: 20
    };
    const finished = await engine.runHlsDownload(task);
    expect(finished).toBe(true);
    expect(task.isHls).toBe(true);
    expect(task.filename).toBe('Live.ts');
  });

  test('sidecar downloads the thumbnail and the subtitle beside the main file', async () => {
    const freshBg = loadBackground();
    freshBg.chrome.storage.local.get = () => Promise.resolve({ autoLibraryTarget: false });
    const engine = freshBg.downloadEngine;
    const calls = [];
    engine.storage.startDownload = async (url, filename, pageUrl, absoluteTarget, metadata) => {
      calls.push({ url, filename, pageUrl, absoluteTarget, metadata });
      return { savedPath: '/tmp/' + filename, chromeDownloadId: 1 };
    };
    const task = {
      id: 't-side',
      filename: 'My Video.mp4',
      pageUrl: 'https://example.com/p',
      title: 'My Video',
      thumbnail: 'https://example.com/thumb.jpg',
      subtitleUri: 'https://example.com/subs/en.vtt',
      subtitleLanguage: 'en',
      totalSize: 100,
      downloadTime: 1000
    };
    await engine.downloadSidecarAssets(task);
    expect(calls.map(c => c.filename)).toEqual(['My Video.thumb.jpg', 'My Video.en.vtt']);
    expect(calls[0].pageUrl).toBe('https://example.com/p');
    expect(calls[0].metadata.thumbnail).toBe('https://example.com/thumb.jpg');
    expect(calls[1].metadata.subtitleUri).toBe('https://example.com/subs/en.vtt');
  });

  test('a sidecar download never fails the task when the assets are missing', async () => {
    const freshBg = loadBackground();
    freshBg.chrome.storage.local.get = () => Promise.resolve({ autoLibraryTarget: false });
    const engine = freshBg.downloadEngine;
    const calls = [];
    engine.storage.startDownload = async (url, filename) => {
      calls.push({ url, filename });
      return { savedPath: '/tmp/' + filename };
    };
    const task = {
      id: 't-side-empty',
      filename: 'My Video.mp4',
      pageUrl: 'https://example.com/p',
      title: 'My Video',
      thumbnail: null,
      subtitleUri: null
    };
    await engine.downloadSidecarAssets(task);
    expect(calls).toEqual([]);
  });

  test('a subtitle with no usable language still gets a sidecar file', async () => {
    const freshBg = loadBackground();
    freshBg.chrome.storage.local.get = () => Promise.resolve({ autoLibraryTarget: false });
    const engine = freshBg.downloadEngine;
    const calls = [];
    engine.storage.startDownload = async (url, filename) => {
      calls.push({ url, filename });
      return { savedPath: '/tmp/' + filename };
    };
    const task = {
      id: 't-side-lang',
      filename: 'My Video.mp4',
      pageUrl: 'https://example.com/p',
      title: 'My Video',
      thumbnail: null,
      subtitleUri: 'https://example.com/subs/en.srt',
      subtitleLanguage: ''
    };
    await engine.downloadSidecarAssets(task);
    expect(calls.map(c => c.filename)).toEqual(['My Video.subtitle.srt']);
  });
});

describe('DASH live methods', () => {
  // The DASH live path: a rolling window is detected by isDashLive, the manifest
  // is parsed by the pure parseDashManifest helper (shared by the initial parse and
  // every poll iteration), and the poll appends segments as the window grows.

  test('isDashLive is true for dynamic type, timeShiftBufferDepth and no duration, else false', () => {
    expect(bg.isDashLive('<MPD type="dynamic" mediaPresentationDuration="PT60S"/>')).toBe(true);
    expect(bg.isDashLive('<MPD timeShiftBufferDepth="PT60S"/>')).toBe(true);
    expect(bg.isDashLive('<MPD><Period/></MPD>')).toBe(true);
    expect(bg.isDashLive('<MPD type="static" mediaPresentationDuration="PT60S"/>')).toBe(false);
  });

  test('parseDashManifest prefers resolution before bandwidth', () => {
    const mpd = [
      '<MPD><Period><AdaptationSet mimeType="video/mp4">',
      '<Representation id="low" bandwidth="9000000" width="1280" height="720">',
      '<BaseURL>https://cdn.test/low/</BaseURL>',
      '<SegmentList><Initialization sourceURL="init.mp4"/><SegmentURL media="low.m4s"/></SegmentList>',
      '</Representation>',
      '<Representation id="high" bandwidth="1000000" width="1920" height="1080">',
      '<BaseURL>https://cdn.test/high/</BaseURL>',
      '<SegmentList><Initialization sourceURL="init.mp4"/><SegmentURL media="high.m4s"/></SegmentList>',
      '</Representation>',
      '</AdaptationSet></Period></MPD>'
    ].join('');
    const parsed = bg.parseDashManifest(mpd, { url: 'https://example.com/v.mpd' });
    expect(parsed.segmentUrls).toContain('https://cdn.test/high/high.m4s');
    expect(parsed.segmentUrls).not.toContain('https://cdn.test/low/low.m4s');
  });

  test('parseDashManifest reads a SegmentList into init and segment URLs', () => {
    const mpd = [
      '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT60S">',
      '  <Period>',
      '    <AdaptationSet mimeType="video/mp4">',
      '      <Representation id="v1" bandwidth="1000000">',
      '        <BaseURL>https://cdn.test/v1/</BaseURL>',
      '        <SegmentList timescale="1" duration="6">',
      '          <Initialization sourceURL="init.mp4"/>',
      '          <SegmentURL media="seg1.m4s"/>',
      '          <SegmentURL media="seg2.m4s"/>',
      '        </SegmentList>',
      '      </Representation>',
      '    </AdaptationSet>',
      '  </Period>',
      '</MPD>'
    ].join('\n');
    const parsed = bg.parseDashManifest(mpd, { url: 'https://example.com/v.mpd' });
    expect(parsed.initUrl).toBe('https://cdn.test/v1/init.mp4');
    expect(parsed.segmentUrls).toEqual([
      'https://cdn.test/v1/seg1.m4s',
      'https://cdn.test/v1/seg2.m4s'
    ]);
  });

  test('parseDashManifest expands a SegmentTimeline into one URL per segment', () => {
    const mpd = [
      '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT60S">',
      '  <Period>',
      '    <AdaptationSet mimeType="video/mp4">',
      '      <Representation id="v1" bandwidth="1000000">',
      '        <BaseURL>https://cdn.test/v1/</BaseURL>',
      '        <SegmentTemplate media="seg$Number$.m4s" startNumber="1" duration="6">',
      '          <SegmentTimeline>',
      '            <S r="2"/>',
      '          </SegmentTimeline>',
      '        </SegmentTemplate>',
      '      </Representation>',
      '    </AdaptationSet>',
      '  </Period>',
      '</MPD>'
    ].join('\n');
    const parsed = bg.parseDashManifest(mpd, { url: 'https://example.com/v.mpd' });
    expect(parsed.initUrl).toBeNull();
    expect(parsed.segmentUrls).toEqual([
      'https://cdn.test/v1/seg1.m4s',
      'https://cdn.test/v1/seg2.m4s',
      'https://cdn.test/v1/seg3.m4s'
    ]);
  });

  test('parseDashManifest falls back to the live window for a duration-only live manifest', () => {
    const mpd = [
      '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" timeShiftBufferDepth="PT60S">',
      '  <Period>',
      '    <AdaptationSet mimeType="video/mp4">',
      '      <Representation id="v1" bandwidth="1000000">',
      '        <BaseURL>https://cdn.test/v1/</BaseURL>',
      '        <SegmentTemplate media="seg$Number$.m4s" startNumber="1" duration="6" timescale="1"/>',
      '      </Representation>',
      '    </AdaptationSet>',
      '  </Period>',
      '</MPD>'
    ].join('\n');
    const parsed = bg.parseDashManifest(mpd, { url: 'https://example.com/v.mpd' });
    // 60s window / 6s segments = 10 segments
    expect(parsed.segmentUrls).toHaveLength(10);
    expect(parsed.segmentUrls[0]).toBe('https://cdn.test/v1/seg1.m4s');
    expect(parsed.segmentUrls[9]).toBe('https://cdn.test/v1/seg10.m4s');
  });

  test('parseDashManifest reads a single-file BaseURL as one segment', () => {
    const mpd = [
      '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT60S">',
      '  <Period>',
      '    <AdaptationSet mimeType="video/mp4">',
      '      <Representation id="v1" bandwidth="1000000">',
      '        <BaseURL>https://cdn.test/v1/video.mp4</BaseURL>',
      '      </Representation>',
      '    </AdaptationSet>',
      '  </Period>',
      '</MPD>'
    ].join('\n');
    const parsed = bg.parseDashManifest(mpd, { url: 'https://example.com/v.mpd' });
    expect(parsed.segmentUrls).toEqual(['https://cdn.test/v1/video.mp4']);
    expect(parsed.initUrl).toBeNull();
  });

  test('a live DASH window polls for new segments and finalizes with what it has', async () => {
    const freshBg = loadBackground();
    const engine = freshBg.downloadEngine;
    const manifest = (repeat) => [
      '<?xml version="1.0"?>',
      '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" timeShiftBufferDepth="PT60S">',
      '  <Period>',
      '    <AdaptationSet mimeType="video/mp4">',
      '      <Representation id="v1" bandwidth="1000000">',
      '        <BaseURL>https://cdn.test/v1/</BaseURL>',
      '        <SegmentTemplate media="seg$Number$.m4s" startNumber="1" duration="6">',
      '          <SegmentTimeline>',
      `            <S r="${repeat}"/>`,
      '          </SegmentTimeline>',
      '        </SegmentTemplate>',
      '      </Representation>',
      '    </AdaptationSet>',
      '  </Period>',
      '</MPD>'
    ].join('\n');
    let mpdFetches = 0;
    engine.fetchTextWithRetry = async (url) => {
      const u = String(url);
      if (u.endsWith('.m3u8')) { return '<MPD/>'; } // no HLS twin
      mpdFetches++;
      return mpdFetches === 1 ? manifest(1) : manifest(3);
    };
    let segmentFetches = 0;
    engine.fetchArrayBufferWithRetry = async () => { segmentFetches++; return new ArrayBuffer(100); };
    engine.storage.getChunkIndices = async () => [];
    engine.storage.deleteChunk = async () => {};
    engine.storage.saveChunk = async () => {};
    engine.updateDownloadIgnoreMissing = async () => {};
    const task = {
      id: 't-dash-live',
      kind: 'video',
      url: 'https://example.com/live.mpd',
      filename: 'live.mp4',
      title: 'Live',
      pageUrl: 'https://example.com/p',
      status: 'downloading',
      liveBudgetMs: 20
    };
    const finished = await engine.runDashDownload(task);
    expect(finished).toBe(true);
    expect(task.isDash).toBe(true);
    // The poll appended the grown window: more segments than the initial manifest's two.
    expect(task.totalChunks).toBeGreaterThan(2);
    expect(segmentFetches).toBe(task.totalChunks);
  });
});

describe('funnel assertion: 20 no-title network items', () => {
  function queueSetup() {
    const queueBg = loadBackground();
    const state = {};
    queueBg.chrome.storage.local.get = async (keys) => {
      if (typeof keys === 'string') return { [keys]: state[keys] };
      return Object.fromEntries((keys || []).filter(key => key in state).map(key => [key, state[key]]));
    };
    queueBg.chrome.storage.local.set = async (values) => { Object.assign(state, values); };
    queueBg.downloadEngine.storage.useMemoryStorage('test');
    queueBg.downloadEngine.processQueue = () => {};
    // Keep the run-summary timer armed but inert: the assertion needs the
    // page-run ledger to survive past the awaits, so the flush never fires.
    queueBg.context.setTimeout = () => 1;
    return queueBg;
  }

  // The funnel is the queue's own ledger: rendered (popup) -> queued ->
  // dispatched -> complete. A page with 20 no-title network items must not
  // collapse anywhere in the funnel: rendered=20 queued=20 complete=20, with
  // the dispatched stage tracking the in-flight budget, not a second count.
  test('rendered=20 queued=20 complete=20 for a 20-item page with no titles', async () => {
    const queueBg = queueSetup();
    const pageUrl = 'https://cdn.test/page-with-20-assets';
    // The popup reports the render side (scanned/candidates/postFilter/dedupe/rendered)
    // through funnelReport; the worker counts queued/dispatched/complete.
    queueBg.funnelReport(pageUrl, {
      stages: { scanned: 20, candidates: 20, postFilter: 20, dedupe: 20 },
      rendered: 20,
      items: Array.from({ length: 20 }, (_, i) => ({ url: `https://cdn.test/v/${i}.mp4`, stage: 'rendered' }))
    });
    // 20 items queued via the queue entry point, each with no title.
    const ids = [];
    for (let i = 0; i < 20; i++) {
      const id = await queueBg.downloadEngine.addToQueue({
        url: `https://cdn.test/v/${i}.mp4`,
        pageUrl,
        title: null,
        sharedFallbackTitle: null,
        scan: false
      }, {});
      ids.push(id);
    }
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(20);
    // The queue side of the funnel must not have collapsed the batch.
    const entry = queueBg.pageRuns.get(String(pageUrl));
    expect(entry).toBeTruthy();
    expect(entry.queued).toBe(20);
    expect(entry.funnel.rendered).toBe(20);
    // Queued is an in-flight state: all 20 are unfinished and none is a
    // render-side drop. This is the assertion the old count could not make —
    // it called a rendered item finished and a queued one finished too.
    const midFlight = queueBg.funnelSummary(entry);
    expect(midFlight.unfinishedCount).toBe(20);
    expect(midFlight.notPursuedCount).toBe(0);
    // Complete: every queued asset ends as a terminal outcome, not 1.
    for (let i = 0; i < 20; i++) {
      queueBg.recordRunOutcome(pageUrl, `https://cdn.test/v/${i}.mp4`, 'complete', null, `https://cdn.test/v/${i}.mp4`);
    }
    const flushed = queueBg.funnelSummary(entry);
    expect(flushed).toBeTruthy();
    expect(flushed.complete).toBe(20);
    expect(flushed.unfinishedCount).toBe(0);
    expect(flushed.notPursuedCount).toBe(0);
  });
});

describe('F3: filtered-out ledger reasons', () => {
  // The funnel must say WHY each dropped item died, not just how many.
  // Render-side outcomes (filtered, rendered, alreadyKnown, decor/siteArt, rejected)
  // never reach the queue: they are notPursued, never unfinished. Only a
  // queued/dispatched item is still in flight.
  test('mixed outcomes split into notPursued and unfinished by stage', () => {
    const bg = loadBackground();
    const pageUrl = 'https://site.test/onlyfans-funnel';
    bg.funnelReport(pageUrl, {
      stages: { scanned: 9, candidates: 9, postFilter: 4, dedupe: 2 },
      rendered: 4,
      items: [
        { url: 'https://cdn.test/profile.jpg', stage: 'filtered', reason: 'decor/siteArt' },
        { url: 'https://cdn.test/clip-thumb.jpg', stage: 'filtered', reason: 'video-present' },
        { url: 'https://cdn.test/og-image.jpg', stage: 'filtered', reason: 'decor/siteArt' },
        { url: 'https://cdn.test/icon.png', stage: 'rendered' },
        { url: 'https://cdn.test/video.mp4', stage: 'rendered' },
        { url: 'https://cdn.test/known.jpg', stage: 'alreadyKnown', reason: 'record' },
        { url: 'https://cdn.test/logo.svg', stage: 'decor/siteArt', reason: 'logo' },
        { url: 'https://cdn.test/queued.mp4', stage: 'queued' },
        { url: 'https://cdn.test/flying.mp4', stage: 'dispatched' }
      ]
    });
    const entry = bg.pageRuns.get(pageUrl);
    expect(entry).toBeTruthy();
    const flushed = bg.funnelSummary(entry);
    expect(flushed).toBeTruthy();
    expect(flushed.filteredReasons).toEqual({ 'decor/siteArt': 2, 'video-present': 1 });
    expect(flushed.itemStages.filtered).toBe(3);
    // Render-side: 3 filtered + 2 rendered + 1 alreadyKnown + 1 decor/siteArt. None of
    // them has a worker task, so none is still running.
    expect(flushed.notPursuedCount).toBe(7);
    const notPursuedUrls = flushed.notPursuedSample.map(i => i.url);
    expect(notPursuedUrls).toContain('https://cdn.test/profile.jpg');
    expect(notPursuedUrls).toContain('https://cdn.test/known.jpg');
    // In flight: exactly the queued and dispatched items.
    expect(flushed.unfinishedCount).toBe(2);
    const unfinishedUrls = flushed.unfinishedSample.map(i => i.url);
    expect(unfinishedUrls).toEqual(['https://cdn.test/queued.mp4', 'https://cdn.test/flying.mp4']);
  });

  test('an unrecognised stage stays unfinished rather than being called finished', () => {
    const bg = loadBackground();
    const pageUrl = 'https://site.test/unknown-stage';
    bg.funnelReport(pageUrl, { items: [{ url: 'https://cdn.test/x.mp4', stage: 'something-new' }] });
    const flushed = bg.funnelSummary(bg.pageRuns.get(pageUrl));
    expect(flushed.unfinishedCount).toBe(1);
    expect(flushed.notPursuedCount).toBe(0);
  });
});

describe('F2: the live page is the primary HTML source for the scrape', () => {
  // scrapeVideoPage must read the page in-context when a tab exists (a same-origin
  // read with the page's own session beats a SW fetch, which 403'd on x.com), and
  // fall back to the SW fetch only when the context is unavailable.

  test('reads the page in-context when a tab exists (SW fetch unused)', async () => {
    const fetches = [];
    const executes = [];
    const bg = loadBackground({
      fetch: async (url) => {
        fetches.push(url);
        return { ok: true, text: async () => '<html><body><video><source src="https://cdn.test/sw.mp4"></video></body></html>' };
      },
      scriptingExecute: async ({ target }) => {
        executes.push(target);
        return [{ result: '<html><body><video><source src="https://cdn.test/ctx.mp4"></video></body></html>' }];
      }
    });

    const result = await bg.videoScraper.scrapeVideoPage('https://example.com/p', 42);

    expect(executes).toHaveLength(1);
    expect(executes[0].tabId).toBe(42);
    // The module-level tor-build probe fetches once at load; the scrape must not.
    const pageFetches = fetches.filter(u => String(u).includes('example.com'));
    expect(pageFetches).toHaveLength(0);
    expect(result.map(v => v.url)).toContain('https://cdn.test/ctx.mp4');
  });

  test('falls back to the SW fetch when the page context fails', async () => {
    const fetches = [];
    const bg = loadBackground({
      fetch: async (url) => {
        fetches.push(url);
        return { ok: true, text: async () => '<html><body><video><source src="https://cdn.test/sw.mp4"></video></body></html>' };
      },
      scriptingExecute: async () => { throw new Error('restricted'); }
    });

    const result = await bg.videoScraper.scrapeVideoPage('https://example.com/p', 42);

    const pageFetches = fetches.filter(u => String(u).includes('example.com'));
    expect(pageFetches).toHaveLength(1);
    expect(result.map(v => v.url)).toContain('https://cdn.test/sw.mp4');
  });

  test('the plan carries the tabId into the scrape entry', () => {
    const bg = loadBackground();
    const plan = bg.planScraping({ tabId: 7, pageUrl: 'https://example.com/p', exclude: ['native'] });
    const scrape = plan.find(m => m.method === 'scrape');
    expect(scrape.tabId).toBe(7);
  });
});

describe('R3: per-host Referer rules', () => {
  // One rule per asset host, injecting the Referer of the page that referenced
  // it (the owner-tab observation), scoped by tabId and the referencing page's
  // host. Expired when no asset from the host has flowed for N minutes.

  function dnrRecorder() {
    const calls = [];
    const recorder = (options) => {
      calls.push(options);
      return Promise.resolve();
    };
    return { calls, recorder };
  }

  test('a rule is generated from the observed page->asset relation, Referer = the page', async () => {
    const { calls, recorder } = dnrRecorder();
    const bg = loadBackground({ dnrSessionRules: recorder });
    const ruleId = await bg.armHostRuleForTask({
      url: 'https://cdn.example.com/v.mp4?token=abc',
      pageUrl: 'https://site.example.com/videos/123',
      tabId: 42
    });
    expect(ruleId).toBeGreaterThanOrEqual(9200);
    const entry = bg.hostRefererRules.get('cdn.example.com');
    expect(entry).toBeTruthy();
    expect(entry.referer).toBe('https://site.example.com/videos/123');
    expect(entry.pageHost).toBe('site.example.com');
    expect(entry.tabId).toBe(42);
    const add = calls.find(c => Array.isArray(c.addRules) && c.addRules.length > 0);
    expect(add).toBeTruthy();
    expect(add.addRules[0].action.requestHeaders).toEqual([{ name: 'Referer', value: 'https://site.example.com/videos/123' }]);
    expect(add.addRules[0].condition.requestDomains).toEqual(['cdn.example.com']);
    expect(add.addRules[0].condition.initiatorDomains).toEqual(['site.example.com']);
    expect(add.addRules[0].condition.tabIds).toEqual([42]);
    await bg.clearHostRules();
  });

  test('trailing-dot and www hosts share one referer rule key', async () => {
    const { calls, recorder } = dnrRecorder();
    const bg = loadBackground({ dnrSessionRules: recorder });
    expect(bg.hostFor('https://WWW.CDN.Example.COM.:443/v.mp4')).toBe('cdn.example.com');
    await bg.armHostRuleForTask({
      url: 'https://WWW.CDN.Example.COM.:443/v.mp4',
      pageUrl: 'https://WWW.Site.Example.COM./videos/123',
      tabId: 42
    });
    const add = calls.find(c => Array.isArray(c.addRules) && c.addRules.length > 0);
    expect(add.addRules[0].condition.requestDomains).toEqual(['cdn.example.com']);
    expect(add.addRules[0].condition.initiatorDomains).toEqual(['site.example.com']);
    await bg.clearHostRules();
  });

  test('a repeat arm reuses the rule instead of accreting', async () => {
    const { calls, recorder } = dnrRecorder();
    const bg = loadBackground({ dnrSessionRules: recorder });
    const first = await bg.armHostRuleForTask({
      url: 'https://cdn.example.com/a.mp4',
      pageUrl: 'https://site.example.com/p',
      tabId: 7
    });
    const second = await bg.armHostRuleForTask({
      url: 'https://cdn.example.com/b.mp4',
      pageUrl: 'https://site.example.com/p',
      tabId: 7
    });
    expect(second).toBe(first);
    // Only one addRules call for the first arm; the repeat is a lastUsedAt bump.
    const adds = calls.filter(c => Array.isArray(c.addRules) && c.addRules.length > 0);
    expect(adds).toHaveLength(1);
    await bg.clearHostRules();
  });

  test('idle rules are swept', async () => {
    const { recorder } = dnrRecorder();
    const bg = loadBackground({ dnrSessionRules: recorder });
    const ruleId = await bg.armHostRuleForTask({
      url: 'https://cdn.example.com/a.mp4',
      pageUrl: 'https://site.example.com/p',
      tabId: 7
    });
    expect(bg.hostRefererRules.get('cdn.example.com').ruleId).toBe(ruleId);
    // Age the rule past the idle window: it must be swept, not left behind.
    const entry = bg.hostRefererRules.get('cdn.example.com');
    entry.lastUsedAt = Date.now() - (6 * 60 * 1000);
    await bg.gcHostRefererRules();
    expect(bg.hostRefererRules.get('cdn.example.com')).toBeUndefined();
  });

  test('a 403 with the engine armed marks the item referer-defeated', async () => {
    const { recorder } = dnrRecorder();
    const bg = loadBackground({ dnrSessionRules: recorder });
    const engine = bg.downloadEngine;
    // Arm the engine for the host, then let the 403 arrive.
    await bg.armHostRuleForTask({
      url: 'https://cdn.test/x.mp4',
      pageUrl: 'https://site.test/p',
      tabId: 7
    });
    engine.runHttpDownload = async () => { throw new Error('HTTP 403 for https://cdn.test/x.mp4 — the link is expired'); };
    engine.updateDownloadIgnoreMissing = async () => {};
    engine.retryViaPageResolution = async () => false;
    engine.domWitnessReload = async () => ({ ok: false });
    engine.addToQueue = async () => 'd-x';
    bg.context.setTimeout = () => 1;
    bg.noteRunQueued('https://site.test/p');
    const task = {
      id: 'd-1',
      url: 'https://cdn.test/x.mp4',
      filename: 'x.mp4',
      pageUrl: 'https://site.test/p',
      canonicalKey: 'https://cdn.test/x.mp4',
      assetKey: null,
      kind: 'media',
      status: 'downloading',
      tabId: 7
    };
    await bg.downloadEngine.startDownload(task);
    expect(bg.failureMemoryEntry('https://cdn.test/x.mp4').reason).toBe('referer-defeated');
    await bg.clearHostRules();
  });

  test('a referer-defeated 403 escalates page-lane, then witness, then terminal', async () => {
    const { recorder } = dnrRecorder();
    const bg = loadBackground({ dnrSessionRules: recorder });
    const engine = bg.downloadEngine;
    await bg.armHostRuleForTask({ url: 'https://cdn.test/x.mp4', pageUrl: 'https://site.test/p', tabId: 7 });
    const order = [];
    const pageUrl = 'https://site.test/escalation';
    engine.runHttpDownload = async () => {
      order.push('http');
      throw new Error('HTTP 403 for https://cdn.test/x.mp4 — still denied');
    };
    engine.updateDownloadIgnoreMissing = async () => {};
    engine.retryViaPageResolution = async () => { order.push('page'); return false; };
    engine.domWitnessReload = async () => { order.push('witness'); return { ok: false }; };
    bg.context.setTimeout = () => 1;
    // Two pending: one settle leaves the run ledger in place for the readback.
    bg.noteRunQueued(pageUrl);
    bg.noteRunQueued(pageUrl);
    const task = {
      id: 'd-1',
      url: 'https://cdn.test/x.mp4',
      filename: 'x.mp4',
      pageUrl,
      canonicalKey: 'https://cdn.test/x.mp4',
      assetKey: null,
      kind: 'media',
      status: 'downloading',
      tabId: 7
    };
    await engine.startDownload(task);
    // Strongest lane first, the browser witness second, the verdict last.
    expect(order).toEqual(['http', 'page', 'witness']);
    const outcome = bg.pageRuns.get(pageUrl).outcomes.get('https://cdn.test/x.mp4');
    expect(outcome.status).toBe('failed');
    await bg.clearHostRules();
  });

  test('a successful page-lane re-harvest skips the witness', async () => {
    const { recorder } = dnrRecorder();
    const bg = loadBackground({ dnrSessionRules: recorder });
    const engine = bg.downloadEngine;
    await bg.armHostRuleForTask({ url: 'https://cdn.test/x.mp4', pageUrl: 'https://site.test/p', tabId: 7 });
    const order = [];
    engine.runHttpDownload = async () => {
      order.push('http');
      throw new Error('HTTP 403 for https://cdn.test/x.mp4 — still denied');
    };
    engine.updateDownloadIgnoreMissing = async () => {};
    engine.retryViaPageResolution = async () => { order.push('page'); return true; };
    engine.domWitnessReload = async () => { order.push('witness'); return { ok: true }; };
    bg.context.setTimeout = () => 1;
    bg.noteRunQueued('https://site.test/escalation-ok');
    bg.noteRunQueued('https://site.test/escalation-ok');
    const task = {
      id: 'd-2',
      url: 'https://cdn.test/x.mp4',
      filename: 'x.mp4',
      pageUrl: 'https://site.test/escalation-ok',
      canonicalKey: 'https://cdn.test/x.mp4',
      assetKey: null,
      kind: 'media',
      status: 'downloading',
      tabId: 7
    };
    await engine.startDownload(task);
    expect(order).toEqual(['http', 'page']);
    const outcome = bg.pageRuns.get('https://site.test/escalation-ok').outcomes.get('https://cdn.test/x.mp4');
    expect(!(outcome && outcome.status === 'failed')).toBe(true);
    await bg.clearHostRules();
  });
});

describe('the owning tab is recovered for a sender-less popup request', () => {
  function withTabs(tabs) {
    const bg = loadBackground();
    bg.chrome.tabs.query = async () => tabs;
    return bg;
  }

  test('an exact page match wins over an earlier tab on the same host', async () => {
    const bg = withTabs([
      { id: 4, url: 'https://site.test/other' },
      { id: 9, url: 'https://site.test/watch/abc?x=1#t=2' },
      { id: 3, url: 'https://elsewhere.test/' }
    ]);
    await expect(bg.tabIdForPageUrl('https://site.test/watch/abc?x=1')).resolves.toBe(9);
  });

  test('a different page on the same host is the fallback, for its session', async () => {
    const bg = withTabs([
      { id: 2, url: 'about:blank' },
      { id: 6, url: 'http://abc.onion/anything' }
    ]);
    await expect(bg.tabIdForPageUrl('http://abc.onion/stream/abc/80p')).resolves.toBe(6);
  });

  test('no usable tab answers null, never a guess', async () => {
    const bg = withTabs([{ id: 1, url: 'about:blank' }]);
    await expect(bg.tabIdForPageUrl('https://site.test/x')).resolves.toBeNull();
    await expect(bg.tabIdForPageUrl('not a url')).resolves.toBeNull();
  });
});

describe('the onion page-lane relay makes a hub session-wall failure self-healing', () => {
  test('a hub-skipped row never re-enters the hub', async () => {
    const fetches = [];
    const bg = loadBackground({ fetch: async (url) => { fetches.push(String(url)); throw new Error('unstubbed'); } });
    const result = await bg.downloadViaHub({
      id: 1,
      url: 'http://abc.onion/files/load.php?load=x',
      hubSkipped: true
    });
    expect(result).toBeNull();
    // Module load also probes tor-build.json (async, unrelated); what matters
    // is that no hub handshake was attempted for the skipped row.
    expect(fetches.some((u) => /127\.0\.0\.1|\/pair|\/enqueue|\/health/.test(u))).toBe(false);
  });

  test('an onion hub failure with an open tab relays once, through the page lane', async () => {
    const bg = loadBackground();
    bg.chrome.tabs.query = async () => [{ id: 7, url: 'http://abc.onion/file148' }];
    const queued = [];
    bg.downloadEngine.addToQueue = async (options) => { queued.push(options); return 'relay-1'; };
    bg.downloadEngine.updateDownloadIgnoreMissing = async () => {};

    const record = {
      id: 'dl-1',
      url: 'http://abc.onion/files/load.php?load=x',
      pageUrl: 'http://abc.onion/file148'
    };
    await expect(bg.relayOnionToPageLane('dl-1', record)).resolves.toBe(true);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      url: record.url,
      pageUrl: record.pageUrl,
      tabId: 7,
      hubSkipped: true,
      force: true
    });
    // One relay per record: a redelivered hub event must not queue a twin.
    record.onionPageRelay = true;
    await expect(bg.relayOnionToPageLane('dl-1', record)).resolves.toBe(false);
    expect(queued).toHaveLength(1);
  });

  test('a clearnet failure and a closed tab relay nothing', async () => {
    const bg = loadBackground();
    bg.chrome.tabs.query = async () => [];
    let queuedCalls = 0;
    bg.downloadEngine.addToQueue = async () => { queuedCalls += 1; return 'x'; };
    bg.downloadEngine.updateDownloadIgnoreMissing = async () => {};

    await expect(bg.relayOnionToPageLane('dl-2', {
      url: 'https://cdn.example.test/clip.mp4', pageUrl: 'https://site.test/x'
    })).resolves.toBe(false);
    // Onion, but the tab is gone: the named page-session error stays the answer.
    await expect(bg.relayOnionToPageLane('dl-3', {
      url: 'http://abc.onion/files/load.php?load=x', pageUrl: 'http://abc.onion/file148'
    })).resolves.toBe(false);
    expect(queuedCalls).toBe(0);
  });
});

describe('R2: page-context primary for media bytes', () => {
  test('an onion probe runs inside the page, not the anonymous worker', async () => {
    const executes = [];
    const fetches = [];
    const bg = loadBackground({
      fetch: async (url) => {
        fetches.push(String(url));
        return { ok: false, status: 403, headers: new Headers({ 'Content-Type': 'text/html' }) };
      },
      scriptingExecute: async ({ target, args, func }) => {
        executes.push({ target, args, source: String(func) });
        return [{ result: { status: 200, size: 987654, supportsRange: true, contentType: 'video/mp4' } }];
      }
    });
    const task = { id: 'd-onion', url: 'http://abc.onion/stream/x/80p', pageUrl: 'http://abc.onion/videos/x', tabId: 5 };
    const info = await bg.downloadEngine.getFileMetadata(task.url, task);
    expect(info).toEqual({ status: 200, size: 987654, supportsRange: true, contentType: 'video/mp4' });
    expect(executes[0].target).toEqual({ tabId: 5 });
    // The probe function must be self-contained when serialized.
    expect(executes[0].source).toContain('Content-Range');
    // (The module itself fetches tor-build.json at load, hence the filter.)
    expect(fetches.filter(u => u.includes('abc.onion'))).toHaveLength(0);
  });

  test('the payload sniff of an onion asset reads bytes in the page lane', async () => {
    // The worker answers the sign-in page for an onion URL; its leading '<'
    // would retire the asset as markup. The page lane answers the real bytes.
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    const ftyp = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    let served = ftyp;
    const fetches = [];
    const bg = loadBackground({
      fetch: async (url) => {
        fetches.push(String(url));
        return { ok: true, status: 200, headers: new Headers({ 'Content-Type': 'text/html' }), arrayBuffer: async () => new TextEncoder().encode('<html>').buffer };
      },
      scriptingExecute: async () => {
        const base64 = btoa(String.fromCharCode(...served));
        return [{ result: { ok: true, status: 206, contentType: 'video/mp4', base64 } }];
      }
    });
    const engine = bg.downloadEngine;
    const task = { id: 'd', url: 'http://abc.onion/stream/x/80p', pageUrl: 'http://abc.onion/videos/x', tabId: 3 };
    await expect(engine.isImageByMagic(task.url, task.pageUrl, task)).resolves.toBe(false);
    served = png;
    await expect(engine.isImageByMagic(task.url, task.pageUrl, task)).resolves.toBe(true);
    // The worker was never asked for the bytes.
    expect(fetches.filter(u => u.includes('abc.onion'))).toHaveLength(0);
  });

  test('a page probe refused by CORS (status 0) falls back to the worker probe', async () => {
    const fetches = [];
    const bg = loadBackground({
      fetch: async (url) => {
        fetches.push(String(url));
        return { ok: false, status: 403, headers: new Headers({ 'Content-Type': 'text/html' }) };
      },
      scriptingExecute: async () => [{ result: { status: 0, size: 0, supportsRange: false, contentType: '' } }]
    });
    const task = { id: 'd-onion', url: 'http://abc.onion/stream/x/80p', pageUrl: 'http://abc.onion/videos/x', tabId: 5 };
    const info = await bg.downloadEngine.getFileMetadata(task.url, task);
    // HEAD is refused, so the ranged GET fallback is the second and last word.
    expect(fetches.filter(u => u.includes('abc.onion'))).toHaveLength(2);
    expect(info.status).toBe(403);
  });

  test('an onion chunk with no owning tab fails with the session reason, not a generic 200', async () => {
    const bg = loadBackground();
    const task = {
      id: 'd-onion', url: 'http://abc.onion/stream/x/80p', filename: 'x.mp4',
      pageUrl: 'http://abc.onion/videos/x', tabId: null, status: 'downloading',
      totalChunks: 1, totalSize: 4, chunkSize: 4
    };
    await expect(bg.downloadEngine.downloadChunk(task, 0)).rejects.toThrow(/needs the page session/);
  });

  test('the chunk lane prefers the page context over the SW fetch', async () => {
    const executes = [];
    const fetches = [];
    const bg = loadBackground({
      fetch: async (url) => {
        fetches.push(String(url));
        return { ok: true, status: 200, headers: new Headers({ 'Content-Type': 'video/mp4' }), body: null, arrayBuffer: async () => new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]).buffer };
      },
      scriptingExecute: async ({ target, args }) => {
        executes.push({ target, args });
        const bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]); // size + 'ftyp'
        const base64 = btoa(String.fromCharCode(...bytes));
        return [{ result: { ok: true, status: 206, contentType: 'video/mp4', contentRange: 'bytes 0-7/8', base64 } }];
      }
    });
    const engine = bg.downloadEngine;
    const saved = [];
    engine.storage.saveChunk = async (id, index, data) => { saved.push({ index, bytes: data.byteLength }); };
    engine.updateDownloadIgnoreMissing = async () => {};
    const task = {
      id: 'd-1',
      url: 'https://cdn.test/x.mp4',
      filename: 'x.mp4',
      pageUrl: 'https://site.test/p',
      canonicalKey: 'https://cdn.test/x.mp4',
      assetKey: null,
      kind: 'media',
      status: 'downloading',
      tabId: 7,
      totalChunks: 1,
      totalSize: 4,
      chunkSize: 4
    };
    await engine.downloadChunk(task, 0);
    // The page-context lane answered: the SW fetch was not used.
    const pageFetches = fetches.filter(u => u.includes('cdn.test'));
    expect(pageFetches).toHaveLength(0);
    expect(executes).toHaveLength(1);
    expect(executes[0].target).toEqual({ tabId: 7 });
    expect(executes[0].args[0]).toBe('https://cdn.test/x.mp4');
    expect(saved).toHaveLength(1);
    expect(saved[0].bytes).toBe(8);
  });

  test('a page lane that never answers times out into the SW lane', async () => {
    const fetches = [];
    const bg = loadBackground({
      fetch: async (url) => {
        fetches.push(String(url));
        return { ok: true, status: 200, headers: new Headers({ 'Content-Type': 'video/mp4' }), body: null, arrayBuffer: async () => new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]).buffer };
      },
      // The tab never comes back: the fetch inside it hung.
      scriptingExecute: () => new Promise(() => {})
    });
    const engine = bg.downloadEngine;
    engine.storage.saveChunk = async () => {};
    engine.updateDownloadIgnoreMissing = async () => {};
    const task = {
      id: 'd-1',
      url: 'https://cdn.test/x.mp4',
      filename: 'x.mp4',
      pageUrl: 'https://site.test/p',
      canonicalKey: 'https://cdn.test/x.mp4',
      assetKey: null,
      kind: 'media',
      status: 'downloading',
      tabId: 7,
      totalChunks: 1,
      totalSize: 4,
      chunkSize: 4
    };
    await engine.downloadChunk(task, 0);
    expect(fetches.filter(u => u.includes('cdn.test'))).toHaveLength(1);
  });

  test('the SW lane is used when the page lane is unavailable', async () => {
    const fetches = [];
    const bg = loadBackground({
      fetch: async (url) => {
        fetches.push(String(url));
        return { ok: true, status: 200, headers: new Headers({ 'Content-Type': 'video/mp4' }), body: null, arrayBuffer: async () => new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]).buffer };
      },
      scriptingExecute: async () => { throw new Error('restricted'); }
    });
    const engine = bg.downloadEngine;
    engine.storage.saveChunk = async () => {};
    engine.updateDownloadIgnoreMissing = async () => {};
    const task = {
      id: 'd-1',
      url: 'https://cdn.test/x.mp4',
      filename: 'x.mp4',
      pageUrl: 'https://site.test/p',
      canonicalKey: 'https://cdn.test/x.mp4',
      assetKey: null,
      kind: 'media',
      status: 'downloading',
      tabId: 7,
      totalChunks: 1,
      totalSize: 4,
      chunkSize: 4
    };
    await engine.downloadChunk(task, 0);
    const pageFetches = fetches.filter(u => u.includes('cdn.test'));
    expect(pageFetches).toHaveLength(1);
  });

  test('a page lane rejected by CORS (status 0) changes lane instead of failing the chunk', async () => {
    const executes = [];
    const fetches = [];
    const bg = loadBackground({
      fetch: async (url) => {
        fetches.push(String(url));
        const headers = new Headers({ 'Content-Type': 'video/mp4', 'Content-Range': `bytes ${url.includes('cdn.test') ? '0-3' : '0-7'}/8` });
        return { ok: true, status: 206, headers, body: null, arrayBuffer: async () => new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]).buffer };
      },
      // In-page fetch threw: the shim reports the status-0 shape, not a verdict.
      scriptingExecute: async ({ args }) => { executes.push(args); return [{ result: { ok: false, status: 0 } }]; }
    });
    const engine = bg.downloadEngine;
    const saved = [];
    engine.storage.saveChunk = async (id, index) => { saved.push(index); };
    engine.updateDownloadIgnoreMissing = async () => {};
    const task = {
      id: 'd-1',
      url: 'https://cdn.test/x.mp4',
      filename: 'x.mp4',
      pageUrl: 'https://site.test/p',
      canonicalKey: 'https://cdn.test/x.mp4',
      assetKey: null,
      kind: 'media',
      status: 'downloading',
      tabId: 7,
      totalChunks: 2,
      totalSize: 8,
      chunkSize: 4
    };
    await engine.downloadChunk(task, 0);
    expect(saved).toEqual([0]);
    expect(fetches.filter(u => u.includes('cdn.test'))).toHaveLength(1);
    expect(task.pageLaneBlocked).toBe(true);
    // CORS is a property of the URL: the next chunk does not retry the lane.
    await engine.downloadChunk(task, 1);
    expect(executes).toHaveLength(1);
    expect(saved).toEqual([0, 1]);
  });
});

describe('yt-dlp receipts only for complete batches', () => {
  function ytScene(record) {
    const bg = loadBackground();
    const recent = {};
    bg.chrome.storage.local.get = async (key) => (key === 'recentDownloads' ? { recentDownloads: recent } : {});
    bg.chrome.storage.local.set = async (values) => { Object.assign(recent, values.recentDownloads || {}); };
    bg.chrome.runtime.sendMessage = async () => {};
    bg.downloadEngine.storage.getDownload = async () => record;
    bg.downloadEngine.storage.updateDownload = async () => {};
    for (const key of ['k0', 'https://cdn.test/a.mp4', 'https://cdn.test/b.mp4', 'https://cdn.test/c.mp4']) {
      recent[key] = { status: 'downloading', at: Date.now() };
    }
    return { bg, recent };
  }

  const record = {
    id: 'd1',
    url: 'https://cdn.test/a.mp4',
    canonicalKey: 'k0',
    urls: ['https://cdn.test/a.mp4', 'https://cdn.test/b.mp4', 'https://cdn.test/c.mp4']
  };

  test('a short batch leaves its keys downloading for the staleness ladder', async () => {
    const { bg, recent } = ytScene(record);
    await bg.handleYtDlpEvent('d1', { state: 'done', files: ['/x.mp4', '/y.mp4'] });
    expect(recent.k0.status).toBe('downloading');
    expect(recent['https://cdn.test/c.mp4'].status).toBe('downloading');
  });

  test('a full batch earns completion receipts for every key', async () => {
    const { bg, recent } = ytScene(record);
    await bg.handleYtDlpEvent('d1', { state: 'done', files: ['/x.mp4', '/y.mp4', '/z.mp4'] });
    expect(recent.k0.status).toBe('complete');
    expect(recent['https://cdn.test/a.mp4'].status).toBe('complete');
    expect(recent['https://cdn.test/b.mp4'].status).toBe('complete');
    expect(recent['https://cdn.test/c.mp4'].status).toBe('complete');
  });

  test('a single-delivery job keeps its verifiable path', async () => {
    const { bg, recent } = ytScene({ id: 'd2', url: 'https://cdn.test/one.mp4', canonicalKey: 'k1' });
    await bg.handleYtDlpEvent('d2', { state: 'done', files: ['/only.mp4'] });
    expect(recent.k1.status).toBe('complete');
    expect(recent.k1.path).toBe('/only.mp4');
  });

  test('a single-delivery job stores the artifact path on the row', async () => {
    const { bg } = ytScene({ id: 'd3', url: 'https://cdn.test/one.mp4', canonicalKey: 'k3' });
    const patches = [];
    bg.downloadEngine.storage.updateDownload = async (id, patch) => { patches.push(patch); };
    await bg.handleYtDlpEvent('d3', { state: 'done', files: ['/only.mp4'] });
    expect(patches[0]).toMatchObject({ status: 'complete', savedPath: '/only.mp4' });
  });
});

describe('Group C riders', () => {
  test('interleaved patches to one record both land', async () => {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    engine.storage.useMemoryStorage('test');
    const id = await engine.storage.createDownload();
    await Promise.all([
      engine.storage.updateDownload(id, { progress: 42 }),
      engine.storage.updateDownload(id, { status: 'paused' })
    ]);
    const record = await engine.storage.getDownload(id);
    expect(record.progress).toBe(42);
    expect(record.status).toBe('paused');
  });

  test('a failed preview owner attempt does not spend the general one-shot', async () => {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    engine.getFileMetadata = async () => ({ status: 200, size: 10, supportsRange: false, contentType: 'video/mp4' });
    engine.isImageByMagic = async () => false;
    engine.planHttpMode = () => 'chunked';
    engine.updateDownloadIgnoreMissing = async () => {};
    engine.retryViaPageResolution = async (task) => {
      // Simulate the ladder marking the task as resolved-from-page.
      task.resolvedFromPage = true;
      return false;
    };
    engine.storage.saveChunk = async () => {};
    engine.storage.getChunkIndices = async () => [];
    engine.storage.mergeChunks = async () => ({ savedPath: 'x.mp4' });
    const task = {
      id: 'd-preview',
      url: 'https://cdn.test/preview/trailer-720-abc.mp4',
      filename: 'clip.mp4',
      pageUrl: 'https://site.test/videos/123',
      canonicalKey: 'https://cdn.test/preview/trailer-720-abc.mp4',
      kind: 'media',
      status: 'downloading',
      totalChunks: 1,
      totalSize: 10,
      chunkSize: 10
    };
    await engine.runHttpDownload(task).catch(() => null);
    // The owner attempt spent ownerPageTried; the general one-shot is intact
    // for the later non-media recovery the ladder still needs.
    expect(task.ownerPageTried).toBe(true);
    expect(task.resolvedFromPage).toBeFalsy();
  });
});

describe('dedup keys cover a whole batch, at every forget site', () => {
  function seeding(items, records) {
    const bg = loadBackground();
    const recent = {};
    for (const key of items) recent[key] = 'complete';
    bg.chrome.storage.local.get = async (keys) => (keys === 'recentDownloads' ? { recentDownloads: recent } : {});
    bg.chrome.storage.local.set = async (values) => { Object.assign(recent, values.recentDownloads || {}); };
    bg.downloadEngine.storage.getAllDownloads = async () => records;
    bg.downloadEngine.deleteDownload = async () => {};
    bg.downloadEngine.cancelDownload = async () => {};
    return { bg, recent };
  }

  const record = { id: 'd1', url: 'https://cdn.test/a.mp4', canonicalKey: 'k0', urls: ['https://cdn.test/a.mp4', 'https://cdn.test/b.mp4', 'https://cdn.test/c.mp4'] };

  test('the helper names canonical key and every batched url once', () => {
    const bg = loadBackground();
    expect(bg.dedupKeysForRecord(record).sort()).toEqual(['k0', 'https://cdn.test/a.mp4', 'https://cdn.test/b.mp4', 'https://cdn.test/c.mp4'].sort());
  });

  test('removeDownload forgets the whole batch, not just urls[0]', async () => {
    const { bg, recent } = seeding(['k0', 'https://cdn.test/a.mp4', 'https://cdn.test/b.mp4', 'https://cdn.test/c.mp4'], [record]);
    await new Promise((resolve) => bg.handleMessage({ action: 'removeDownload', downloadId: 'd1' }, null, resolve));
    expect(Object.keys(recent)).toEqual([]);
  });

  test('clearFailedDownloads forgets the whole batch too', async () => {
    const { bg, recent } = seeding(['k0', 'https://cdn.test/a.mp4', 'https://cdn.test/b.mp4', 'https://cdn.test/c.mp4'], [{ ...record, status: 'failed' }]);
    await new Promise((resolve) => bg.handleMessage({ action: 'clearFailedDownloads' }, null, resolve));
    expect(Object.keys(recent)).toEqual([]);
  });

  test('a torProxy setting halves concurrency, through the real settings path', async () => {

    const bg = loadBackground();

    bg.chrome.storage.local.get = async () => ({

      concurrentDownloads: 6, chunkSize: 4, retryAttempts: 2, sendReferer: true, torProxy: 'socks5h://127.0.0.1:9150'

    });

    await bg.downloadEngine.loadSettings();

    expect(bg.downloadEngine.concurrentDownloads).toBe(3);



    const plain = loadBackground();

    plain.chrome.storage.local.get = async () => ({ concurrentDownloads: 6, chunkSize: 4, retryAttempts: 2 });

    await plain.downloadEngine.loadSettings();

    expect(plain.downloadEngine.concurrentDownloads).toBe(6);

  });

  // RT-CONCURRENCYTRUTH: the halving was real and tested, and nothing downstream could see it.
  // loadSettings overwrote concurrentDownloads in place, so the only width a view could read
  // was the stored setting — and the panel footer printed exactly that, meaning an operator who
  // typed 3 and turned on the Tor proxy watched a line claiming 3 while the engine ran 1.
  test('the halving is reportable: the configured number survives it', async () => {
    const bg = loadBackground();
    bg.chrome.storage.local.get = async () => ({
      concurrentDownloads: 3, chunkSize: 4, retryAttempts: 2, torProxy: 'socks5h://127.0.0.1:9150'
    });
    await bg.downloadEngine.loadSettings();
    expect(bg.downloadEngine.concurrentDownloads).toBe(1);
    expect(bg.downloadEngine.configuredConcurrency).toBe(3);
    expect(bg.downloadEngine.torHalvedConcurrency).toBe(true);

    const plain = loadBackground();
    plain.chrome.storage.local.get = async () => ({ concurrentDownloads: 3, chunkSize: 4, retryAttempts: 2 });
    await plain.downloadEngine.loadSettings();
    expect(plain.downloadEngine.concurrentDownloads).toBe(3);
    expect(plain.downloadEngine.configuredConcurrency).toBe(3);
    // A plain setting must not report a halving that never happened.
    expect(plain.downloadEngine.torHalvedConcurrency).toBe(false);
  });



  test('host rules carry ids in a band clear of the download-header ids', async () => {
    const seen = [];
    const bg = loadBackground({
      dnrSessionRules: async (call) => {
        for (const rule of (call && call.addRules) || []) seen.push(rule.id);
        return [];
      }
    });
    await bg.armHostRuleForTask({ url: 'https://cdn.example.com/a.mp4', pageUrl: 'https://site.example.com/p', tabId: 7 });
    // applyDownloadHeaders uses 9000-9899; a host rule arming mid-download used
    // to be able to collide with and delete the active download's header rule.
    expect(seen.length).toBeGreaterThan(0);
    for (const id of seen) expect(id).toBeGreaterThanOrEqual(20000);
    await bg.clearHostRules();
  });
});

describe('R4: partition-aware capture + session probe', () => {
  function setupSiteAuth(state, fetchOverride) {
    const bg = loadBackground(fetchOverride ? { fetch: fetchOverride } : undefined);
    const storage = { state: {} };
    bg.chrome.storage.local.get = async (keys) => {
      if (typeof keys === 'string') {
        return { [keys]: storage.state[keys] };
      }
      return Object.fromEntries(keys.filter(key => key in storage.state).map(key => [key, storage.state[key]]));
    };
    bg.chrome.storage.local.set = async (values) => { Object.assign(storage.state, values); };
    Object.assign(storage.state, state || {});
    return bg;
  }

  test('F9: a page cannot persist its localStorage tokens into siteAuth', async () => {
    const bg = setupSiteAuth({ siteAuth: {} });
    await new Promise((resolve) => bg.handleMessage(
      { action: 'saveSiteTokens', tokens: { auth_jwt: 'EVIL-HTML-JWT', session: 'seeded' } },
      { tab: { url: 'https://evil.test/watch' } },
      resolve
    ));
    const map = await bg.getSiteAuthMap();
    // The capture lane is gone: the page's origin gets no siteAuth entry, and in
    // particular no page-supplied tokens are persisted.
    expect(map['https://evil.test']).toBeUndefined();
    const entry = map['https://evil.test'];
    expect(entry && entry.tokens).toBeFalsy();
  });

  test('a CHIPS cookie is captured from its store even when the flat list misses it', async () => {
    const bg = setupSiteAuth({ siteAuth: {} });
    const stores = [{ id: 'store-1' }, { id: 'store-2' }];
    const storeCookies = {
      'store-1': [{ name: 'chips-token', value: 'xyz', storeId: 'store-1', partitionKey: { topLevelSite: '.example.com' } }],
      'store-2': [{ name: 'session', value: 'abc', storeId: 'store-2' }]
    };
    bg.chrome.cookies.getAll = async (details) => {
      if (details && details.storeId) {
        return storeCookies[details.storeId] || [];
      }
      return [{ name: 'session', value: 'abc' }];
    };
    bg.chrome.cookies.getAllCookieStores = async () => stores;
    await bg.captureSiteAuth('https://site.example.com/p');
    const entry = (await bg.getSiteAuthMap())['https://site.example.com'];
    expect(entry).toBeTruthy();
    expect(entry.cookieRecords.length).toBeGreaterThan(0);
    expect(entry.cookieHeader).toContain('session=abc');
    expect(entry.cookieHeader).toContain('chips-token=xyz');
    // The flat and per-store copies of the same cookie are deduplicated.
    expect(entry.cookieHeader.match(/session=abc/g)).toHaveLength(1);
  });

  test('a read-only IndexedDB announces itself to the popup', async () => {
    const bg = loadBackground();
    const written = [];
    bg.chrome.storage.local.set = async (values) => { written.push(values); };
    bg.downloadEngine.storage.useMemoryStorage('read-only');
    await new Promise((resolve) => setImmediate(resolve));
    expect(written.some((values) => values.storageMemory === true)).toBe(true);
  });

  test('staged bytes survive a background restart through storage.local', async () => {
    // In permanent private browsing the worker cycles often; RAM alone loses the
    // chunk and the merge then rebuilds a file that is missing its middle.
    const backing = {};
    const attach = (bg) => {
      bg.chrome.storage.local.set = async (values) => { Object.assign(backing, values); };
      bg.chrome.storage.local.get = async (key) => (typeof key === 'string' && key in backing ? { [key]: backing[key] } : {});
      bg.chrome.storage.local.remove = async (key) => { for (const one of [].concat(key)) delete backing[one]; };
      return bg;
    };
    const before = attach(loadBackground());
    before.downloadEngine.storage.useMemoryStorage('read-only');
    const id = await before.downloadEngine.storage.createDownload();
    await before.downloadEngine.storage.saveChunk(id, 0, new Uint8Array([1, 2, 3]));

    // The worker died: a new instance, same storage.
    const after = attach(loadBackground());
    after.downloadEngine.storage.useMemoryStorage('restart');
    expect(Array.from(await after.downloadEngine.storage.getChunk(id, 0))).toEqual([1, 2, 3]);
    expect(await after.downloadEngine.storage.getChunkIndices(id)).toEqual([0]);
    expect((await after.downloadEngine.storage.getDownload(id)).status).toBe('pending');

    await after.downloadEngine.storage.deleteDownload(id);
    expect(await after.downloadEngine.storage.getChunk(id, 0)).toBeNull();
    expect(await after.downloadEngine.storage.getAllDownloads()).toEqual([]);
  });

  test('First-Party Isolation is answered with firstPartyDomain, not a lost session', async () => {
    const bg = setupSiteAuth({ siteAuth: {} });
    const seen = [];
    bg.chrome.cookies.getAll = async (details) => {
      seen.push(details);
      if (!details.firstPartyDomain) {
        throw new Error("First-Party Isolation is enabled, but the required 'firstPartyDomain' attribute was not set.");
      }
      return [{ name: 'hork_session', value: 'abc' }];
    };
    bg.chrome.cookies.getAllCookieStores = async () => [{ id: 'default' }];
    // The partition key is the top-level page, not the CDN that serves the bytes.
    await bg.captureSiteAuth('http://cdn.onion/stream/x/80p', 'http://abc.onion/videos/x');
    const entry = (await bg.getSiteAuthMap())['http://cdn.onion'];
    expect(entry.cookieHeader).toBe('hork_session=abc');
    expect(seen.some(d => d.firstPartyDomain === 'abc.onion')).toBe(true);
  });

  test('scoped site auth selects cookies for the request origin and path', async () => {
    const bg = setupSiteAuth({
      siteAuth: {
        'https://media.test': {
          cookieHeader: 'sid=flat',
          cookieRecords: [
            { name: 'sid', value: 'scoped', domain: 'media.test', path: '/video', hostOnly: true },
            { name: 'domain', value: 'wide', domain: '.test', path: '/', hostOnly: false }
          ],
          capturedAt: Date.now()
        }
      }
    });
    const headers = await bg.context.authHeadersFor('https://media.test/video/movie.mp4');
    expect(headers.Cookie).toBe('sid=scoped; domain=wide');
    const sibling = await bg.context.authHeadersFor('https://sub.media.test/video/movie.mp4');
    expect(sibling.Cookie).toBe('domain=wide');
    const wrongPath = await bg.context.authHeadersFor('https://media.test/other/movie.mp4');
    expect(wrongPath.Cookie).toBe('domain=wide');
  });

  test('a gated host with a dead session queues the job as awaiting-session', async () => {
    const bg = setupSiteAuth({
      siteAuth: { 'https://cdn.test': { cookieHeader: 'session=abc', capturedAt: Date.now() } }
    }, async () => ({ ok: false, status: 403, headers: new Headers() }));
    const engine = bg.downloadEngine;
    engine.processQueue = () => {};
    engine.storage.useMemoryStorage('test');
    const task = {
      id: 'd-1',
      url: 'https://cdn.test/x.mp4',
      pageUrl: 'https://site.test/p',
      canonicalKey: 'https://cdn.test/x.mp4',
      kind: 'media',
      status: 'pending',
      priority: 0
    };
    // The asset host previously needed auth: the host is gated.
    const verdict = await bg.probeSessionGatedHost(task);
    expect(verdict).toBe('awaiting-session');
  });

  // Fail-open is the contract, not an accident: a probe outage must not park a
  // good asset. The probe returns null, dispatch proceeds, and the 403 the
  // download then gets is the hard path (failure memory + the R1 ladder).
  test('a probe that throws fails open and the download takes the hard path', async () => {
    const methods = [];
    const bg = setupSiteAuth({
      siteAuth: { 'https://cdn.test': { cookieHeader: 'session=abc', capturedAt: Date.now() } }
    }, async (url, init) => {
      methods.push((init && init.method) || 'GET');
      throw new TypeError('network down');
    });
    const engine = bg.downloadEngine;
    engine.processQueue = () => {};
    engine.storage.useMemoryStorage('test');
    engine.updateDownloadIgnoreMissing = async () => {};
    engine.retryViaPageResolution = async () => false;
    // Keep the run ledger alive past the awaits.
    bg.context.setTimeout = () => 1;
    const task = {
      id: 'd-1',
      url: 'https://cdn.test/x.mp4',
      filename: 'x.mp4',
      pageUrl: 'https://site.test/p',
      canonicalKey: 'https://cdn.test/x.mp4',
      kind: 'media',
      status: 'pending'
    };

    const verdict = await bg.probeSessionGatedHost(task);
    expect(verdict).toBeNull();
    // The probe asks the asset URL itself — the exact headers as they will fly.
    expect(methods).toContain('HEAD');

    engine.runHttpDownload = async () => {
      throw new Error('HTTP 403 for https://cdn.test/x.mp4 — the link is expired');
    };
    await engine.startDownload(task);
    // Keep the run ledger alive past the failure tail's settle.
    bg.noteRunQueued('https://site.test/p');

    const entry = bg.failureMemoryEntry('https://cdn.test/x.mp4');
    expect(entry).toBeTruthy();
    // The status is the reason, and the item is terminal — not awaiting-session.
    expect(entry.reason).toBe('blocked-403');
    expect(task.status).toBe('failed');
  });

  test('the probe wears the transfer posture, so a hotlink guard stops parking it', async () => {
    // A host that 403s a HEAD without Referer still serves the real download,
    // which sends one. Probing with authHeadersFor alone parked every asset as
    // awaiting-session and re-parked it on each capture cycle.
    const probes = [];
    const bg = setupSiteAuth({
      siteAuth: { 'https://cdn.test': { cookieHeader: 'session=abc', capturedAt: Date.now() } }
    }, async (url, init) => {
      // The worker also fetches tor-build.json at load; only the asset matters.
      if (String(url).includes('cdn.test')) {
        probes.push(((init && init.headers) || {}).Referer || null);
      }
      const ok = Boolean(init && init.headers && init.headers.Referer);
      return { ok, status: ok ? 200 : 403, headers: new Headers() };
    });
    const engine = bg.downloadEngine;
    engine.processQueue = () => {};
    engine.storage.useMemoryStorage('test');
    const task = {
      id: 'd-1',
      url: 'https://cdn.test/x.mp4',
      pageUrl: 'https://site.test/p',
      canonicalKey: 'https://cdn.test/x.mp4',
      kind: 'media',
      status: 'pending'
    };
    await expect(bg.probeSessionGatedHost(task)).resolves.toBeNull();
    expect(probes).toEqual(['https://site.test/p']);

    // Negative control: with no page there is no Referer to send, so the old
    // behaviour (park on 403) has to stand.
    probes.length = 0;
    await expect(bg.probeSessionGatedHost({ ...task, pageUrl: null })).resolves.toBe('awaiting-session');
    expect(probes).toEqual([null]);
  });

  test('an awaiting-session row is recovered after a worker restart', async () => {
    // resumeAwaitingSessionTasks only scans the live queue; a persisted
    // awaiting-session record had nothing re-enqueueing it.
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    engine.processQueue = () => {};
    engine.storage.useMemoryStorage('test');
    const id = await engine.storage.createDownload();
    await engine.storage.updateDownload(id, { status: 'awaiting-session', url: 'https://cdn.test/x.mp4' });

    await engine.recoverPendingDownloads();
    const record = await engine.storage.getDownload(id);
    expect(record.status).toBe('pending');
    expect(engine.downloadQueue.items.some((task) => task.id === id)).toBe(true);
  });

  test('aged drop ledgers recover as terminal history instead of queue work', async () => {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    engine.processQueue = () => {};
    engine.storage.useMemoryStorage('test');
    const old = Date.now() - 31 * 60 * 1000;
    const skipped = await engine.storage.createDownload();
    const failed = await engine.storage.createDownload();
    await engine.storage.updateDownload(skipped, {
      status: 'pending', url: 'https://cdn.test/preview.jpg', startTime: old,
      reason: 'preview-superseded', dropClass: 'preview-superseded'
    });
    await engine.storage.updateDownload(failed, {
      status: 'pending', url: 'https://cdn.test/missing', startTime: old,
      reason: 'chase-no-video-found', dropClass: 'chase-no-video-found'
    });
    await engine.recoverPendingDownloads();
    expect((await engine.storage.getDownload(skipped)).status).toBe('skipped');
    expect((await engine.storage.getDownload(failed)).status).toBe('failed');
    expect(engine.downloadQueue.items.some(task => task.id === skipped || task.id === failed)).toBe(false);
  });

  test('a recovered row keeps its stored resume point', async () => {
    // The chunk store is the source of truth for the bytes, but the stored
    // downloadedChunks is what the popup renders and what progress writes carry:
    // resetting it to 0 showed a 70% download as 0% until the engine re-read it.
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    engine.processQueue = () => {};
    engine.storage.useMemoryStorage('test');
    const id = await engine.storage.createDownload();
    await engine.storage.updateDownload(id, {
      status: 'downloading',
      url: 'https://cdn.test/x.mp4',
      downloadedChunks: 7,
      totalChunks: 10
    });

    await engine.recoverPendingDownloads();
    const record = await engine.storage.getDownload(id);
    expect(record.status).toBe('pending');
    expect(record.downloadedChunks).toBe(7);
    expect(record.totalChunks).toBe(10);
  });

  test('a fresh downloading row is not recovered while it is finalizing', async () => {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    engine.processQueue = () => {};
    engine.storage.useMemoryStorage('test');
    const id = await engine.storage.createDownload();
    await engine.storage.updateDownload(id, {
      status: 'downloading',
      url: 'https://cdn.test/x.mp4',
      startTime: Date.now()
    });

    await engine.recoverPendingDownloads();
    const record = await engine.storage.getDownload(id);
    expect(record.status).toBe('downloading');
    expect(engine.downloadQueue.items.some((task) => task.id === id)).toBe(false);
  });

  test('a stale downloading row is recovered', async () => {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    engine.processQueue = () => {};
    engine.storage.useMemoryStorage('test');
    const id = await engine.storage.createDownload();
    await engine.storage.updateDownload(id, {
      status: 'downloading',
      url: 'https://cdn.test/x.mp4',
      startTime: Date.now() - 31 * 60 * 1000
    });

    await engine.recoverPendingDownloads();
    const record = await engine.storage.getDownload(id);
    expect(record.status).toBe('pending');
    expect(engine.downloadQueue.items.some((task) => task.id === id)).toBe(true);
  });

  test('a fresh yt-dlp row still gets stranded handling', async () => {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    engine.processQueue = () => {};
    engine.storage.useMemoryStorage('test');
    const id = await engine.storage.createDownload();
    await engine.storage.updateDownload(id, {
      status: 'downloading',
      url: 'https://cdn.test/x.mp4',
      viaYtDlp: true,
      jobId: 'job-stranded',
      startTime: Date.now() - 16000
    });

    await engine.recoverPendingDownloads();
    const record = await engine.storage.getDownload(id);
    expect(record.status).toBe('failed');
    expect(record.errorMessage).toContain('browser tab closed');
  });

  test('the queue is re-armed even when nothing was re-enqueued', async () => {
    // A live queue with blocked tasks (paused, host-capped, rate-limited) has no
    // owner once the drain net's setTimeout dies with the worker; re-enqueuing
    // nothing is no reason to leave it unowned.
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    const calls = [];
    engine.processQueue = () => { calls.push(1); };
    engine.storage.useMemoryStorage('test');

    await engine.recoverPendingDownloads();
    expect(calls).toHaveLength(1);
  });

  test('a capture that succeeds resumes awaiting-session tasks', async () => {
    const bg = setupSiteAuth({
      siteAuth: { 'https://cdn.test': { cookieHeader: 'session=abc', capturedAt: Date.now() } }
    });
    const engine = bg.downloadEngine;
    engine.processQueue = () => {};
    engine.storage.useMemoryStorage('test');
    const task = {
      id: 'd-1',
      url: 'https://cdn.test/x.mp4',
      pageUrl: 'https://site.test/p',
      canonicalKey: 'https://cdn.test/x.mp4',
      kind: 'media',
      status: 'awaiting-session',
      reason: 'awaiting-session',
      priority: 0
    };
    engine.downloadQueue.enqueue(task);
    bg.chrome.cookies.getAll = async () => [{ name: 'session', value: 'fresh' }];
    bg.chrome.cookies.getAllCookieStores = async () => [];
    await bg.captureSiteAuth('https://cdn.test/p');
    // The resume path reset the task: the session is alive again.
    expect(task.status).toBe('pending');
    expect(task.reason).toBeNull();
  });

  // Captures fire from several places at once, so this drain is called
  // re-entrantly. A nested drain that ran inline would walk the same queue a
  // second time; the second caller defers to the next tick instead.
  test('a second resume arriving mid-drain is deferred, not re-entered', async () => {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    engine.storage.useMemoryStorage('test');
    engine.processQueue = () => {};
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    engine.updateDownloadIgnoreMissing = async () => { await gate; };
    const first = { id: 'r-1', url: 'https://a.test/x.mp4', status: 'awaiting-session', reason: 'awaiting-session' };
    const second = { id: 'r-2', url: 'https://b.test/y.mp4', status: 'awaiting-session', reason: 'awaiting-session' };
    engine.downloadQueue.enqueue(first);
    engine.downloadQueue.enqueue(second);

    const drainA = bg.resumeAwaitingSessionTasks('https://a.test');
    const drainB = bg.resumeAwaitingSessionTasks('https://b.test');
    await drainB;
    // The re-entrant caller returned without touching the other host's task.
    expect(second.status).toBe('awaiting-session');

    release();
    await drainA;
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The deferred pass ran once the first drain released, and resumed it.
    expect(second.status).toBe('pending');
    expect(second.reason).toBeNull();
  });
});

describe('the dispatch gate tells a dead link from a dead session', () => {
  // 2026-12-09, boyfriendtv: fifteen queued videos, every signed URL past its
  // `end=` path-segment expiry, the session probe answering 403 — and the gate
  // parking each one as 'awaiting-session', re-probing ~5,500 times in 70
  // minutes while the rows sat at 0% with not one named outcome. A dead link
  // is not a dead session: the gate dispatches an expired URL once (the ladder
  // re-harvests a fresh one when the session is alive) and parks the row named.

  const signedUrl = (offsetSeconds) => {
    const epoch = Math.floor(Date.now() / 1000) + offsetSeconds;
    return `https://cdn.boyfriendtv.com/key=tok+en,end=${epoch}/media=hls4A/2022-10/x.mp4.m3u8`;
  };

  test('urlSignatureExpired reads both signature forms and only the dead ones', () => {
    const bg = loadBackground();
    expect(bg.urlSignatureExpired(signedUrl(-3600))).toBe(true);
    expect(bg.urlSignatureExpired(signedUrl(3600))).toBe(false);
    // Query form (phncdn-style), seconds and millis.
    const past = Math.floor(Date.now() / 1000) - 100;
    expect(bg.urlSignatureExpired(`https://ev.cdn.test/v.mp4?validfrom=${past - 7200}&validto=${past}`)).toBe(true);
    expect(bg.urlSignatureExpired(`https://ev.cdn.test/v.mp4?validto=${Date.now() + 3600000}`)).toBe(false);
    // No expiry parameter: never "expired" — the gate's park stays the session's.
    expect(bg.urlSignatureExpired('https://cdn.test/x.mp4')).toBe(false);
    // Garbage answers "no", not a crash: the probe's fail-open contract.
    expect(bg.urlSignatureExpired('not a url')).toBe(false);
    expect(bg.urlSignatureExpired('https://cdn.test/x.mp4?end=abc')).toBe(false);
    // A token that merely contains digits around "end=" is not the signature.
    expect(bg.urlSignatureExpired('https://cdn.boyfriendtv.com/key=abcend=123456789/media/x.m3u8')).toBe(false);
  });

  test('an expired URL under a 403 probe dispatches once, then parks named', async () => {
    let probeCalls = 0;
    const bg = loadBackground({
      globals: {
        probeSessionGatedHost: async () => {
          probeCalls++;
          return 'awaiting-session';
        }
      }
    });
    // The drain net's timer never fires in here: the queue stays parked and
    // each pass would otherwise schedule the next forever.
    bg.context.setTimeout = () => 1;
    const engine = bg.downloadEngine;
    engine.storage.useMemoryStorage('test');
    const updates = [];
    engine.updateDownloadIgnoreMissing = async (id, patch) => { updates.push(patch); };
    const dispatched = [];
    // The dead string 403s and the row comes back parked, the way the
    // post-download 403 path re-enqueues it.
    engine.startDownload = async (task) => {
      dispatched.push(task.id);
      task.status = 'awaiting-session';
      task.reason = 'awaiting-session';
      engine.downloadQueue.enqueue(task);
      engine.releaseDispatchSlots(task);
    };
    const task = {
      id: 'd-exp-1',
      url: signedUrl(-3600),
      pageUrl: 'https://site.test/p',
      canonicalKey: signedUrl(-3600),
      kind: 'media',
      status: 'pending',
      reason: null,
      priority: 0
    };
    engine.downloadQueue.enqueue(task);

    await engine.processQueue();
    // Pass one: the probe says session-gated 403, but the URL's own signature
    // is dead — dispatch once so the ladder can re-harvest, and mark the row.
    expect(dispatched).toEqual(['d-exp-1']);
    expect(task.linkExpired).toBe(true);

    // Pass two: the marker is set, so the row re-parks quietly — no second
    // probe, no second dispatch — and the park now names the link.
    dispatched.length = 0;
    await engine.processQueue();
    expect(dispatched).toHaveLength(0);
    expect(probeCalls).toBe(1);
    const park = updates[updates.length - 1];
    expect(park.status).toBe('awaiting-session');
    expect(park.reason).toBe('link-expired');
    expect(engine.downloadQueue.items).toHaveLength(1);
  });

  test('a live URL under a 403 probe still parks as awaiting-session', async () => {
    const bg = loadBackground({
      globals: { probeSessionGatedHost: async () => 'awaiting-session' }
    });
    bg.context.setTimeout = () => 1;
    const engine = bg.downloadEngine;
    engine.storage.useMemoryStorage('test');
    const updates = [];
    engine.updateDownloadIgnoreMissing = async (id, patch) => { updates.push(patch); };
    const dispatched = [];
    engine.startDownload = async (task) => { dispatched.push(task.id); };
    const task = {
      id: 'd-live-1',
      url: 'https://cdn.test/x.mp4',
      pageUrl: 'https://site.test/p',
      canonicalKey: 'https://cdn.test/x.mp4',
      kind: 'media',
      status: 'pending',
      reason: null,
      priority: 0
    };
    engine.downloadQueue.enqueue(task);
    await engine.processQueue();
    // No expiry parameter: the 403 is the session's, and the park is unchanged.
    expect(dispatched).toHaveLength(0);
    expect(task.status).toBe('awaiting-session');
    expect(task.linkExpired).toBeUndefined();
    expect(updates[updates.length - 1].reason).toBe('awaiting-session');
  });

  test('a successful capture clears the link-expired marker', async () => {
    const bg = loadBackground();
    bg.context.setTimeout = () => 1;
    const engine = bg.downloadEngine;
    engine.storage.useMemoryStorage('test');
    engine.processQueue = () => {};
    const task = {
      id: 'd-exp-2',
      url: signedUrl(-3600),
      pageUrl: 'https://site.test/p',
      canonicalKey: signedUrl(-3600),
      kind: 'media',
      status: 'awaiting-session',
      reason: 'link-expired',
      linkExpired: true,
      priority: 0
    };
    engine.downloadQueue.enqueue(task);
    await bg.resumeAwaitingSessionTasks('https://cdn.boyfriendtv.com');
    // The session is alive again: the marker goes with the status, so the gate
    // may probe and dispatch again (and the ladder re-harvests the URL).
    expect(task.status).toBe('pending');
    expect(task.reason).toBeNull();
    expect(task.linkExpired).toBe(false);
  });
});
describe('F1: a 403 marks the item expired and caps the re-scrape at 1 per page', () => {
  // The first 403 on an item is recoverable (the page hands out a fresh URL);
  // a 403 on the re-resolved item means the page is not handing out a live link,
  // and one full re-scrape per page per session is enough.

  function setup() {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    const calls = { reResolved: 0 };
    engine.runHttpDownload = async () => { throw new Error('HTTP 403 for https://cdn.test/x.mp4 — the link is expired'); };
    engine.updateDownloadIgnoreMissing = async () => {};
    engine.retryViaPageResolution = async () => { calls.reResolved++; return true; };
    // Keep the page-run ledger alive past the awaits: an inert flush timer, and a
    // pending count that outlives the failure tail's settle.
    bg.context.setTimeout = () => 1;
    return { bg, engine, calls };
  }

  const keepAlive = (bg, pageUrl) => {
    bg.noteRunQueued(pageUrl);
    bg.noteRunQueued(pageUrl);
  };

  const taskFor = (pageUrl) => ({
    id: 'd-1',
    url: 'https://cdn.test/x.mp4',
    filename: 'x.mp4',
    pageUrl,
    canonicalKey: 'https://cdn.test/x.mp4',
    assetKey: null,
    kind: 'media',
    status: 'downloading'
  });

  test('a first 403 triggers one re-harvest, not an expired verdict', async () => {
    const pageUrl = 'https://site.test/page-403-fresh';
    const { bg, calls } = setup();
    keepAlive(bg, pageUrl);
    const task = taskFor(pageUrl);

    await bg.downloadEngine.startDownload(task);

    expect(calls.reResolved).toBe(1);
    expect(bg.reScrapeCycles.get(pageUrl)).toBe(1);
    // the original item was re-resolved, not failed
    const entry = bg.pageRuns.get(pageUrl);
    const outcome = entry && entry.outcomes.get(task.canonicalKey);
    expect(!(outcome && outcome.status === 'failed')).toBe(true);
  });

  test('a 403 after the page\'s one re-scrape is spent terminates in unrecoverable-403', async () => {
    const pageUrl = 'https://site.test/page-403-spent';
    const { bg, calls } = setup();
    keepAlive(bg, pageUrl);
    bg.reScrapeCycles.set(pageUrl, 1);
    const task = taskFor(pageUrl);

    await bg.downloadEngine.startDownload(task);

    expect(calls.reResolved).toBe(0);
    const entry = bg.pageRuns.get(pageUrl);
    const outcome = entry && entry.outcomes.get(task.canonicalKey);
    expect(outcome).toBeTruthy();
    expect(outcome.status).toBe('failed');
    expect(outcome.reason).toBe('unrecoverable-403');
  });

  test('a re-resolved task does not re-scrape even with cycles left', async () => {
    const pageUrl = 'https://site.test/page-403-resolved';
    const { bg, calls } = setup();
    keepAlive(bg, pageUrl);
    const task = taskFor(pageUrl);
    task.resolvedFromPage = true;

    await bg.downloadEngine.startDownload(task);

    expect(calls.reResolved).toBe(0);
    const entry = bg.pageRuns.get(pageUrl);
    expect(entry.outcomes.get(task.canonicalKey).reason).toBe('expired');
  });

  test('403 -> re-harvest -> fresh URL -> re-queued (the R1 flow)', async () => {
    const pageUrl = 'https://site.test/page-403-reharvest';
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    const queued = [];
    engine.runHttpDownload = async () => { throw new Error('HTTP 403 for https://cdn.test/x.mp4 — the link is expired'); };
    engine.updateDownloadIgnoreMissing = async () => {};
    engine.reHarvestFromOwningTab = async () => [{ url: 'https://cdn.test/x.mp4?token=fresh-2', size: 1000, mimeType: '' }];
    engine.addToQueue = async (opts) => { queued.push(opts); return 'd-fresh'; };
    // Keep the page-run ledger alive past the awaits.
    bg.context.setTimeout = () => 1;
    bg.noteRunQueued(pageUrl);
    const task = {
      id: 'd-1',
      url: 'https://cdn.test/x.mp4',
      filename: 'x.mp4',
      pageUrl,
      canonicalKey: 'https://cdn.test/x.mp4',
      assetKey: null,
      kind: 'media',
      status: 'downloading',
      tabId: 123
    };

    await bg.downloadEngine.startDownload(task);

    // The dead link is remembered with its reason code...
    const memory = bg.failureMemoryEntry('https://cdn.test/x.mp4');
    expect(memory).toBeTruthy();
    expect(memory.reason).toBe('blocked-403');
    // ...the re-harvest ran through the owning tab, the fresh URL was re-queued
    // with force: true, and exactly one cycle was spent.
    expect(queued.length).toBe(1);
    expect(queued[0].url).toBe('https://cdn.test/x.mp4?token=fresh-2');
    expect(queued[0].force).toBe(true);
    expect(bg.reScrapeCycles.get(pageUrl)).toBe(1);
    // The original item is re-queued, not failed: no terminal 'failed' outcome.
    const entry = bg.pageRuns.get(pageUrl);
    const outcome = entry && entry.outcomes.get(task.canonicalKey);
    expect(!(outcome && outcome.status === 'failed')).toBe(true);
  });
});

describe('R1: reason-code granularity in the failure ledger', () => {
  test('a 410 is recorded as blocked-410, not a bare blocked-403', async () => {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    engine.runHttpDownload = async () => { throw new Error('HTTP 410 for https://cdn.test/x.mp4 — the link is gone'); };
    engine.updateDownloadIgnoreMissing = async () => {};
    engine.retryViaPageResolution = async () => false;
    engine.domWitnessReload = async () => ({ ok: false });
    bg.context.setTimeout = () => 1;
    bg.noteRunQueued('https://site.test/p');
    const task = {
      id: 'd-1',
      url: 'https://cdn.test/x.mp4',
      filename: 'x.mp4',
      pageUrl: 'https://site.test/p',
      canonicalKey: 'https://cdn.test/x.mp4',
      assetKey: null,
      kind: 'media',
      status: 'downloading'
    };
    await bg.downloadEngine.startDownload(task);
    const memory = bg.failureMemoryEntry('https://cdn.test/x.mp4');
    expect(memory).toBeTruthy();
    expect(memory.reason).toBe('blocked-410');
  });
});

describe('Hub events land on the download record they belong to', () => {
  // The hub names its items "item-<downloadId>"; every other message in the worker
  // keys on the bare id. The first version forwarded the hub id straight into
  // downloadProgress/downloadComplete, so the popup matched nothing and the row sat
  // on "hub-queued" while the file was already written.
  function loadWithMessages() {
    const bg = loadBackground();
    const sent = [];
    bg.chrome.runtime.sendMessage = (message) => {
      sent.push(message);
      return Promise.resolve();
    };
    bg.downloadEngine.updateDownloadIgnoreMissing = async (id, patch) => {
      sent.push({ action: '__record', downloadId: id, patch });
    };
    return { bg, sent };
  }

  test('the item- prefix is stripped from the download id', () => {
    const bg = loadBackground();
    expect(bg.hubDownloadId({ itemId: 'item-d-42' })).toBe('d-42');
    expect(bg.hubDownloadId({ itemId: 'd-42' })).toBe('d-42');
    expect(bg.hubDownloadId({})).toBe('');
  });

  test('a progress tick reports bytes, and never claims completion', async () => {
    const { bg, sent } = loadWithMessages();
    // RT-HUBMERGEID made this handler async: a hub item id is no longer assumed to be
    // `item-<downloadId>`, so the tick resolves its row (cache, then store) before sending.
    // Both call sites in the worker fire and forget, and the resolver swallows its own store
    // errors, so the later send cannot reject unhandled.
    await bg.handleHubProgressUpdate({
      type: 'progress', jobId: 'job-1', itemId: 'item-d-7', bytesDone: 500, bytesTotal: 1000
    });
    const tick = sent.find((message) => message.action === 'downloadProgress');
    expect(tick.downloadId).toBe('d-7');
    expect(tick.bytesDone).toBe(500);
    expect(tick.totalBytes).toBe(1000);
    expect(tick.progress).toBe(50);

    const { bg: bg2, sent: sent2 } = loadWithMessages();
    await bg2.handleHubProgressUpdate({ itemId: 'item-d-8', bytesDone: 1000, bytesTotal: 1000 });
    const full = sent2.find((message) => message.action === 'downloadProgress');
    expect(full.progress).toBeLessThanOrEqual(99.9);
  });

  test('a complete event closes the record the popup reads', async () => {
    const { bg, sent } = loadWithMessages();
    await bg.handleHubStatusUpdate({
      type: 'status', jobId: 'job-2', itemId: 'item-d-9', state: 'complete', bytesDone: 4096,
      finalPath: 'A:\\Downloads\\Sex.com\\clip.mp4'
    });
    const record = sent.find((message) => message.action === '__record');
    expect(record.downloadId).toBe('d-9');
    expect(record.patch.status).toBe('complete');
    // The row names the folder the hub itself wrote to; without this it showed
    // no location and "show in folder" had nothing to open.
    expect(record.patch.savedPath).toBe('A:\\Downloads\\Sex.com\\clip.mp4');
    const done = sent.find((message) => message.action === 'downloadComplete');
    expect(done.downloadId).toBe('d-9');
    expect(done.savedPath).toBe('A:\\Downloads\\Sex.com\\clip.mp4');
  });

  test('a completion the hub reported without a path stays pathless rather than guessed', async () => {
    const { bg, sent } = loadWithMessages();
    await bg.handleHubStatusUpdate({
      type: 'status', jobId: 'job-2b', itemId: 'item-d-11', state: 'complete', bytesDone: 1
    });
    const record = sent.find((message) => message.action === '__record');
    expect(record.patch.savedPath).toBe(null);
  });

  test('an expired item fails the record instead of leaving it queued', async () => {
    const { bg, sent } = loadWithMessages();
    await bg.handleHubStatusUpdate({
      type: 'status', jobId: 'job-3', itemId: 'item-d-10', state: 'expired', errorClass: 'expired'
    });
    const record = sent.find((message) => message.action === '__record');
    // RT-EXPIRED changed this contract and left this assertion behind. A dead
    // signed link is not an operator stop: 'cancelled' claims a hand pressed it,
    // and the popup counts Retry-failed rows only under 'failed'. The reason
    // rides so the row says what died rather than showing a red X.
    expect(record.patch.status).toBe('failed');
    expect(record.patch.error).toBe('expired');
    const failed = sent.find((message) => message.action === 'downloadFailed');
    expect(failed.downloadId).toBe('d-10');
  });

  // RT-HUBMERGEID. The oversized-merge handoff is the one hub item the worker does NOT name
  // `item-<downloadId>`: it enqueues with `id: ${downloadId}-merge` (background.js:5369) so a
  // download can carry a second job, and the hub answers with itemId `item-<downloadId>-merge`.
  // hubDownloadId then returned `<downloadId>-merge` — an id with no record behind it — so the
  // terminal patch landed on a phantom (updateDownloadIgnoreMissing is a no-op on a missing
  // row, which also skipped the dedup receipt, the run-summary settle and the failure marker),
  // the ticks went to an id no row owns, and the real row stayed `queued` at 0%.
  function seededHubMessages(records) {
    const { bg, sent } = loadWithMessages();
    bg.downloadEngine.storage.useMemoryStorage('test');
    const store = bg.downloadEngine.storage.memory.downloads;
    for (const record of records) {
      store.set(record.id, record);
    }
    return { bg, sent, store };
  }

  test('CONTROL: a normal-lane item still settles the row under its own id', async () => {
    const { bg, sent } = seededHubMessages([
      { id: 'plain-1', status: 'hub-queued', url: 'https://cdn.test/p.mp4', hubJobId: 'job-p' }
    ]);
    await bg.handleHubStatusUpdate({
      type: 'status', jobId: 'job-p', itemId: 'item-plain-1', state: 'complete',
      bytesDone: 10, finalPath: 'C:/Media/p.mp4'
    });
    const record = sent.find((message) => message.action === '__record');
    expect(record.downloadId).toBe('plain-1');
    expect(record.patch.savedPath).toBe('C:/Media/p.mp4');
  });

  test('a merge-handoff terminal event lands on the row, not on the phantom id', async () => {
    const { bg, sent, store } = seededHubMessages([
      { id: 'm-1', status: 'queued', url: 'https://cdn.test/m.mp4', hubHandoffItem: 'item-m-1-merge' }
    ]);
    await bg.handleHubStatusUpdate({
      type: 'status', jobId: 'job-m', itemId: 'item-m-1-merge', state: 'complete',
      bytesDone: 4096, finalPath: 'C:/Media/m.mp4'
    });
    const record = sent.find((message) => message.action === '__record');
    expect(record.downloadId).toBe('m-1');                    // pre-fix: 'm-1-merge'
    expect(record.patch.status).toBe('complete');
    // The row the popup reads is the one that changed; nothing was patched under the job name.
    expect(store.get('m-1').status).toBe('queued');            // the harness stubs the write
    expect(sent.some((message) => message.downloadId === 'm-1-merge')).toBe(false);
    const done = sent.find((message) => message.action === 'downloadComplete');
    expect(done.downloadId).toBe('m-1');
    expect(done.savedPath).toBe('C:/Media/m.mp4');
  });

  test('a merge-handoff progress tick reaches the row, so it stops reading 0%', async () => {
    const { bg, sent } = seededHubMessages([
      { id: 'm-2', status: 'queued', url: 'https://cdn.test/m2.mp4', hubHandoffItem: 'item-m-2-merge' }
    ]);
    await bg.handleHubProgressUpdate({
      type: 'progress', jobId: 'job-m2', itemId: 'item-m-2-merge', bytesDone: 500, bytesTotal: 1000
    });
    const tick = sent.find((message) => message.action === 'downloadProgress');
    expect(tick.downloadId).toBe('m-2');                      // pre-fix: 'm-2-merge'
    expect(tick.progress).toBe(50);
  });

  test('the handoff stamp answers from the cache; an unknown id still falls through', async () => {
    const bg = loadBackground();
    bg.rememberHubHandoff('item-m-3-merge', 'm-3');
    expect(await bg.hubEventDownloadId({ itemId: 'item-m-3-merge' })).toBe('m-3');
    expect(await bg.hubEventDownloadId({ itemId: 'item-nope' })).toBe('nope');
    expect(await bg.hubEventDownloadId({})).toBe('');
  });
});

describe('a 200 that is not the file walks the ladder', () => {
  // Every one of these throws used to terminal-fail on the spot: the message
  // contained the word "blocked" but none of the tokens the classifier looked
  // for, so a hotlink-gated video was recorded as a dead link and the page was
  // never asked for a fresh URL.
  test('the payload guard marks its error and is classified as blocked', () => {
    const bg = loadBackground();
    const error = bg.payloadMismatch('Server sent a non-media body for a video URL');
    expect(error.blocked).toBe(true);
    expect(error.dropClass).toBe('payload-not-media');
    expect(bg.isExpiredOrBlocked(error)).toBe(true);
  });

  test('a 404 is treated like a 403: the signature expired, the file did not', () => {
    const bg = loadBackground();
    expect(bg.isExpiredOrBlocked(new Error('HTTP error! status: 404'))).toBe(true);
    expect(bg.isExpiredOrBlocked(new Error('HTTP error! status: 410'))).toBe(true);
  });

  test('a 429 stays on the rate-limit path, not the re-resolve path', () => {
    const bg = loadBackground();
    expect(bg.isExpiredOrBlocked(new Error('HTTP error! status: 429'))).toBe(false);
  });

  test('a disk or quota failure is not mistaken for a blocked asset', () => {
    const bg = loadBackground();
    expect(bg.isExpiredOrBlocked(new Error('QuotaExceededError: storage is full'))).toBe(false);
  });
});

describe('the last instrument: yt-dlp escalation', () => {
  function loadWithEscalation({ useYtDlp = true, gecko = false, result } = {}) {
    const bg = loadBackground({
      manifest: gecko ? { browser_specific_settings: { gecko: { id: 'x@example.test' } } } : {}
    });
    const calls = [];
    bg.chrome.storage.local.get = async () => ({ useYtDlp });
    bg.downloadEngine.updateDownloadIgnoreMissing = async (id, patch) => {
      calls.push({ id, patch });
    };
    const sandboxResult = result === undefined
      ? { success: true, downloadId: 'ytdlp-1' }
      : result;
    bg.context.startYtDlpDownload = async (url, playlist, force, pageUrl, pageTitle, tabId) => {
      calls.push({ url, playlist, force, pageUrl, pageTitle, tabId });
      return sandboxResult;
    };
    return { bg, calls };
  }

  const task = {
    id: 'd-1',
    url: 'https://cdn.example.test/signed/clip.mp4',
    pageUrl: 'https://example.test/video/1',
    canonicalKey: 'https://cdn.example.test/signed/clip.mp4'
  };

  test('the page is handed over once, and the row says why', async () => {
    const { bg, calls } = loadWithEscalation();
    await expect(bg.escalateToYtDlp(task, 'non-media body')).resolves.toBe(true);
    const handed = calls.find((call) => call.url === 'https://example.test/video/1');
    expect(handed).toBeTruthy();
    // The page, not the signed CDN string: yt-dlp has extractors for pages.
    expect(handed.force).toBe(true);
    expect(calls.some((call) => call.patch && call.patch.skipReason === 'escalated-to-yt-dlp')).toBe(true);
  });

  test('an HLS target goes to yt-dlp instead of the page trailer extractor', async () => {
    const { bg, calls } = loadWithEscalation();
    const hls = { ...task, url: 'https://cdn.example.test/master.m3u8' };

    await expect(bg.escalateToYtDlp(hls, 'hls-manifest', hls.url)).resolves.toBe(true);
    expect(calls.find(call => call.url).url).toBe(hls.url);
  });

  test('HLS escalation carries the page title for manifest naming', async () => {
    const { bg, calls } = loadWithEscalation();
    const hls = { ...task, url: 'https://cdn.example.test/master.m3u8', title: 'Full Movie', tabId: 7 };

    await bg.escalateToYtDlp(hls, 'hls-manifest', hls.url);
    expect(calls.find(call => call.url === hls.url)).toMatchObject({
      pageUrl: hls.pageUrl,
      pageTitle: 'Full Movie',
      tabId: 7
    });
  });

  test('different HLS targets on one page are not collapsed into one page job', async () => {
    const { bg, calls } = loadWithEscalation();
    const first = { ...task, url: 'https://cdn.example.test/one.m3u8' };
    const second = { ...task, id: 'd-2', url: 'https://cdn.example.test/two.m3u8' };

    await bg.escalateToYtDlp(first, 'hls-manifest', first.url);
    await bg.escalateToYtDlp(second, 'hls-manifest', second.url);
    expect(calls.filter(call => call.url).map(call => call.url)).toEqual([first.url, second.url]);
  });

  test('direct yt-dlp start refuses cleanly in the Tor build', async () => {
    const torBg = loadBackground({
      manifest: { browser_specific_settings: { gecko: { id: 'x@example.test' } } }
    });
    const result = await torBg.context.startYtDlpDownload('https://cdn.test/master.m3u8', false, true);
    expect(result).toMatchObject({ success: false, torBuild: true, downloadId: null });
    expect(result.error).toContain('native tools are disabled in the Tor build');
  });

  test('a second asset on the same page is covered by the first hand-off', async () => {
    // A yt-dlp page job fetches every video the page carries, so the second asset
    // is resolved by that job. It must not start a second job, and it must not be
    // marked failed while its file is arriving.
    const { bg, calls } = loadWithEscalation();
    await bg.escalateToYtDlp(task, 'first');
    const afterFirst = calls.filter((call) => call.url).length;
    await expect(bg.escalateToYtDlp({ ...task, id: 'd-2', url: 'https://cdn.example.test/other.mp4' }, 'second'))
      .resolves.toBe(true);
    expect(calls.filter((call) => call.url).length).toBe(afterFirst);
    const second = calls.find((call) => call.id === 'd-2');
    expect(second.patch.status).toBe('skipped');
    expect(second.patch.skipReason).toBe('escalated-to-yt-dlp');
  });

  test('an image has nothing to extract and is not escalated', async () => {
    const { bg, calls } = loadWithEscalation();
    const image = { ...task, url: 'https://cdn.example.test/photo.jpg' };
    await expect(bg.escalateToYtDlp(image, 'blocked')).resolves.toBe(false);
    expect(calls.filter((call) => call.url).length).toBe(0);
  });

  test('the setting and the Tor build both switch it off', async () => {
    const off = loadWithEscalation({ useYtDlp: false });
    await expect(off.bg.escalateToYtDlp(task, 'blocked')).resolves.toBe(false);
    expect(off.calls.filter((call) => call.url).length).toBe(0);

    const tor = loadWithEscalation({ gecko: true });
    await expect(tor.bg.escalateToYtDlp(task, 'blocked')).resolves.toBe(false);
    expect(tor.calls.filter((call) => call.url).length).toBe(0);
  });

  test('a job the host refused leaves the failure standing', async () => {
    const { bg } = loadWithEscalation({ result: { success: false, error: 'unsupported' } });
    await expect(bg.escalateToYtDlp(task, 'blocked')).resolves.toBe(false);
  });

  test('a task with no page has nothing to hand over', async () => {
    const { bg } = loadWithEscalation();
    await expect(bg.escalateToYtDlp({ id: 'd-3', url: 'https://cdn.test/a.mp4' }, 'blocked')).resolves.toBe(false);
  });

  test('a large-file merge failure escalates the page to yt-dlp', async () => {
    const { bg, calls } = loadWithEscalation();
    const engine = bg.downloadEngine;
    engine.runHlsDownload = async () => true;
    engine.storage.getChunkIndices = async () => [];
    engine.storage.mergeChunks = async () => {
      throw new Error('File is too large for data-URL download and no object-URL channel is available');
    };
    const task = {
      id: 'd-large',
      url: 'https://cdn.test/large/master.m3u8',
      filename: 'large.ts',
      pageUrl: 'https://site.test/videos/1',
      canonicalKey: 'https://cdn.test/large/master.m3u8',
      kind: 'media',
      status: 'downloading',
      totalChunks: 1,
      totalSize: 10,
      chunkSize: 10
    };
    await engine.startDownload(task);
    // The page is handed to yt-dlp; the row says why.
    const handed = calls.find((call) => call.url === 'https://site.test/videos/1');
    expect(handed).toBeTruthy();
    expect(handed.force).toBe(true);
    const row = calls.find((call) => call.id === 'd-large' && call.patch && call.patch.skipReason === 'escalated-to-yt-dlp');
    expect(row).toBeTruthy();
  });

  test('an audio merge failure does not escalate — the video already landed', async () => {
    const { bg, calls } = loadWithEscalation();
    const engine = bg.downloadEngine;
    engine.runHlsDownload = async () => true;
    engine.storage.getChunkIndices = async () => [];
    let mergeCalls = 0;
    engine.storage.mergeChunks = async () => {
      mergeCalls++;
      if (mergeCalls === 1) {
        return { chromeDownloadId: 'cd-1', savedPath: 'x.ts', absoluteTarget: null, metadata: null };
      }
      throw new Error('File is too large for data-URL download and no object-URL channel is available');
    };
    const task = {
      id: 'd-audio',
      url: 'https://cdn.test/large/master.m3u8',
      filename: 'large.ts',
      audioFilename: 'large.ts.audio.ts',
      pageUrl: 'https://site.test/videos/2',
      canonicalKey: 'https://cdn.test/large/master.m3u8',
      kind: 'media',
      status: 'downloading',
      audioSegmentCount: 1,
      totalChunks: 1,
      totalSize: 10,
      chunkSize: 10
    };
    await engine.startDownload(task);
    // The video landed and the task failed as before — the page was not handed
    // to yt-dlp, which would re-download a file that is already on disk.
    expect(calls.filter((call) => call.url === 'https://site.test/videos/2')).toHaveLength(0);
    const row = calls.find((call) => call.id === 'd-audio' && call.patch && call.patch.status === 'failed');
    expect(row).toBeTruthy();
  });
});

describe('probe verdict: a blocked video is not an image', () => {
  const enc = (s) => new TextEncoder().encode(s);

  test('HTML, JSON and SVG bodies are classified distinctly', () => {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    expect(engine.isMarkupHead(enc('<html><body>sign in</body></html>'))).toBe(true);
    expect(engine.isJsonHead(enc('{"error":"denied"}'))).toBe(true);
    expect(engine.isSvgHead(enc('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBe(true);
    expect(engine.isSvgHead(enc('<html><body>x</body></html>'))).toBe(false);
    expect(engine.isRealImageHead(new Uint8Array([0xff, 0xd8, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(true);
    expect(engine.isRealImageHead(enc('<html><body>x</body></html>'))).toBe(false);
  });

  test('an HTML login page is markup, never an image', async () => {
    let served = enc('<html><body>sign in to watch</body></html>');
    const bg = loadBackground({
      fetch: async () => ({
        ok: true, status: 206, headers: new Headers({ 'Content-Type': 'text/html' }),
        arrayBuffer: async () => served.buffer.slice(served.byteOffset, served.byteOffset + served.byteLength)
      })
    });
    const engine = bg.downloadEngine;
    const task = { id: 'd', url: 'https://cdn.test/clip.mp4', pageUrl: 'https://site.test/watch/1' };
    await expect(engine.classifyPayloadByMagic(task.url, task.pageUrl, task)).resolves.toBe('markup');
    await expect(engine.isImageByMagic(task.url, task.pageUrl, task)).resolves.toBe(false);
  });

  test('a real PNG under a video URL is still an image', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const bg = loadBackground({
      fetch: async () => ({
        ok: true, status: 206, headers: new Headers({ 'Content-Type': 'video/mp4' }),
        arrayBuffer: async () => png.buffer.slice(0, png.byteLength)
      })
    });
    await expect(bg.downloadEngine.classifyPayloadByMagic(
      'https://cdn.test/clip.mp4', 'https://site.test/watch/1', { id: 'd' }
    )).resolves.toBe('image');
  });

  test('a real MP4 is media and proceeds to download', async () => {
    const mp4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    const bg = loadBackground({
      fetch: async () => ({
        ok: true, status: 206, headers: new Headers({ 'Content-Type': 'video/mp4' }),
        arrayBuffer: async () => mp4.buffer.slice(0, mp4.byteLength)
      })
    });
    await expect(bg.downloadEngine.classifyPayloadByMagic(
      'https://cdn.test/clip.mp4', 'https://site.test/watch/1', { id: 'd' }
    )).resolves.toBe('media');
  });
});

describe('a synthesized fallback title cannot override an explicit filename', () => {
  test('item_1 and item_1 [hash] lose to the caller filename', () => {
    const bg = loadBackground();
    expect(bg.pickBaseFilename('diagnose.mp4', 'item_1')).toBe('diagnose');
    expect(bg.pickBaseFilename('diagnose.mp4', 'item_1 [34736999]')).toBe('diagnose');
    expect(bg.pickBaseFilename('clip.mp4', 'item_12 [abcdef12]')).toBe('clip');
  });

  test('a real title still wins', () => {
    const bg = loadBackground();
    expect(bg.pickBaseFilename('clip.mp4', 'My Great Video')).toBe('My Great Video');
    expect(bg.pickBaseFilename('video.mp4', 'downloaded_media')).toBe('downloaded_media');
  });

  test('a manifest leaf is named by the page, not by the packaging', () => {
    const bg = loadBackground();
    expect(bg.pickBaseFilename('master.mp4', null,
      'https://site.test/videos/Beta-Safe-Tracer-Vs-Sombra')).toBe('Beta Safe Tracer Vs Sombra');
    expect(bg.pickBaseFilename('720p.mp4', 'item_1',
      'https://site.test/videos/Really-Hard')).toBe('Really Hard');
    // No page to name it: the placeholder, never the packaging leaf.
    expect(bg.pickBaseFilename('master.mp4', null, null)).toBe('downloaded_media');
  });
});

test('extensionless cover URLs are images, not video candidates', () => {
  const bg = loadBackground();
  expect(bg.isImageMedia({ url: 'https://cdn.test/covers/video-id' })).toBe(true);
  expect(bg.isImageMedia({ url: 'https://cdn.test/stream/video-id/80p' })).toBe(false);
});

describe('detection: the popup must see every video on the page', () => {
  // Real reproduction: six media responses detected on a tab, and the popup
  // showed ONE because the manifest branch retired every normal-sized stream.
  // getDetectedMediaForTab is exactly what the 'getDetectedMedia' handler calls.
  const mk = (url, size, mime = 'video/mp4') => ({ url, size, mimeType: mime, timestamp: Date.now() });

  function seed(bg, entries, tabId = 424242) {
    bg.detectedMediaByTab.set(tabId, new Map(entries.map(e => [e.url, e])));
    return tabId;
  }

  test('a manifest plus five ordinary URLs yields five full-video identities', () => {
    const bg = loadBackground();
    const entries = [
      mk('https://cdn.test/v/1.m3u8', null, 'application/vnd.apple.mpegurl'),
      ...[1, 2, 3, 4, 5].map(n => mk(`https://cdn.test/v/${n}.mp4`, 9 * 1024 * 1024))
    ];
    const tabId = seed(bg, entries);
    const listed = bg.getDetectedMediaForTab(tabId);
    expect(listed).toHaveLength(5);
    expect(listed.some(m => m.url.endsWith('.m3u8'))).toBe(true);
    expect(listed.filter(m => m.url.endsWith('.mp4'))).toHaveLength(4);
  });

  test('five normal-sized videos are all listed', () => {
    const bg = loadBackground();
    const entries = [1, 2, 3, 4, 5].map(n => mk(`https://cdn.test/v/${n}.mp4`, 8 * 1024 * 1024));
    expect(bg.getDetectedMediaForTab(seed(bg, entries))).toHaveLength(5);
  });

  test('a short clip with a small Content-Length is not hidden from the popup', () => {
    const bg = loadBackground();
    const entries = [1, 2, 3].map(n => mk(`https://cdn.test/v/${n}.mp4`, 53));
    // The 1 KB floor is for tracking pixels, not video. The payload guard at
    // download time is where a 53-byte body gets rejected.
    expect(bg.getDetectedMediaForTab(seed(bg, entries, 424243))).toHaveLength(3);
  });

  test('a tiny tracking image is still filtered', () => {
    const bg = loadBackground();
    const entries = [
      mk('https://cdn.test/v/1.mp4', 8 * 1024 * 1024),
      mk('https://cdn.test/pixel.gif', 43, 'image/gif')
    ];
    const listed = bg.getDetectedMediaForTab(seed(bg, entries, 424244));
    expect(listed.some(m => m.url.endsWith('pixel.gif'))).toBe(false);
    expect(listed.some(m => m.url.endsWith('1.mp4'))).toBe(true);
  });
});

describe('yt-dlp transport failure hands detected page media to the internal engine', () => {
  function setup(record, tabMedia = []) {
    const bg = loadBackground();
    const storage = bg.downloadEngine.storage;
    storage.useMemoryStorage('test');
    storage.getDownload = async () => record;
    const updates = [];
    const queued = [];
    storage.updateDownload = async (id, patch) => { updates.push(patch); };
    bg.downloadEngine.addToQueue = async (options) => { queued.push(options); return `q${queued.length}`; };
    bg.context.tabIdForPageUrl = async () => 7;
    bg.detectedMediaByTab.set(7, new Map(tabMedia.map(m => [m.url, m])));
    // getDetectedMediaForTab is inlined and reads detectedMediaByTab directly.
    return { bg, updates, queued };
  }

  test('a dead SOCKS proxy still queues the files the sniffer saw', async () => {
    const { bg, updates, queued } = setup(
      { id: 'd', url: 'https://site.test/watch/1', pageUrl: 'https://site.test/watch/1', filename: 'yt-dlp' },
      [
        { url: 'https://cdn.test/a.mp4', size: 9e6, mimeType: 'video/mp4', timestamp: Date.now() },
        { url: 'https://cdn.test/b.mp4', size: 9e6, mimeType: 'video/mp4', timestamp: Date.now() - 1000 }
      ]
    );
    await bg.handleYtDlpEvent('d', {
      state: 'failed', error: 'yt-dlp exited with code 1: curl: (97) cannot complete SOCKS5 connection'
    });
    expect(queued.map(q => q.url)).toEqual(['https://cdn.test/a.mp4', 'https://cdn.test/b.mp4']);
    expect(queued[0]).toMatchObject({ pageUrl: 'https://site.test/watch/1', tabId: 7 });
    expect(updates.at(-1)).toMatchObject({ status: 'complete' });
  });

  test('a bare asset URL with no detected media keeps the original failure', async () => {
    const { bg, updates, queued } = setup(
      { id: 'd2', url: 'https://cdn.test/x.mp4', filename: 'x' }, []
    );
    await bg.handleYtDlpEvent('d2', { state: 'failed', error: 'ERROR: HTTP Error 403: Forbidden' });
    expect(queued).toHaveLength(0);
    expect(updates.at(-1)).toMatchObject({ status: 'failed', errorMessage: expect.stringContaining('403') });
  });

  test('images and HLS fragments are not handed to the internal engine', async () => {
    const { bg, queued } = setup(
      { id: 'd3', url: 'https://site.test/watch/2', pageUrl: 'https://site.test/watch/2', filename: 'yt-dlp' },
      [
        { url: 'https://cdn.test/poster.jpg', size: 9e6, mimeType: 'image/jpeg', timestamp: Date.now() },
        { url: 'https://cdn.test/seg1.ts', size: 1e6, mimeType: 'video/mp2t', timestamp: Date.now() }
      ]
    );
    await bg.handleYtDlpEvent('d3', { state: 'failed', error: 'native host disconnected' });
    expect(queued).toHaveLength(0);
  });
});

describe('a crashed worker must not dedupe every later download', () => {
  test('an hour-old downloading row is retired and a fresh request runs', async () => {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    engine.storage.useMemoryStorage('test');
    const staleId = await engine.storage.createDownload();
    const url = 'https://cdn.test/interrupted.mp4';
    await engine.storage.updateDownload(staleId, {
      id: staleId, url, canonicalKey: url, status: 'downloading',
      startTime: Date.now() - 60 * 60 * 1000
    });
    engine.activeDownloads.clear();
    engine.startDownload = async (task) => { task.status = 'downloading'; return true; };

    const report = {};
    const freshId = await engine.addToQueue({ url, filename: 'clip.mp4', force: true }, report);

    expect(report.deduped).toBeUndefined();
    expect(freshId).toBeTruthy();
    expect(freshId).not.toBe(staleId);
    const stale = await engine.storage.getDownload(staleId);
    expect(stale.status).toBe('failed');
  });

  test('a live downloading row is still deduped', async () => {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    engine.storage.useMemoryStorage('test');
    const liveId = await engine.storage.createDownload();
    const url = 'https://cdn.test/live.mp4';
    await engine.storage.updateDownload(liveId, {
      id: liveId, url, canonicalKey: url, status: 'downloading', startTime: Date.now()
    });
    engine.activeDownloads.set(liveId, { id: liveId });
    const report = {};
    const result = await engine.addToQueue({ url, filename: 'clip.mp4' }, report);
    expect(result).toBe(liveId);
    expect(report.deduped).toBe('record');
  });
});

describe('HLS master and quality playlists are one video', () => {
  test('same-directory PMV renditions collapse to the master without hiding another video', () => {
    const groupedBg = loadBackground();
    const mk = (url, timestamp) => ({ url, timestamp, size: null, mimeType: 'application/vnd.apple.mpegurl' });
    const root = 'https://cdn.test/videos/clip.mp4';
    groupedBg.detectedMediaByTab.set(1, new Map([
      mk(`${root}/master.m3u8`, 5),
      mk(`${root}/1080p.m3u8`, 4),
      mk(`${root}/720p.m3u8`, 3),
      mk(`${root}/480p.m3u8`, 2),
      mk(`${root}/360p.m3u8`, 1),
      mk('https://cdn.test/videos/other.mp4/master.m3u8', 6)
    ].map(item => [item.url, item])));

    const listed = groupedBg.getDetectedMediaForTab(1).map(item => item.url);
    expect(listed).toHaveLength(2);
    expect(listed).toContain(`${root}/master.m3u8`);
    expect(listed).toContain('https://cdn.test/videos/other.mp4/master.m3u8');
  });
});

describe('one X post with five renditions yields one download', () => {
  const base = 'https://video.twimg.com/amplify_video/1978519828638965760/pl/';
  const mk = (url, size, mime = 'video/mp4') => ({ url, size, mimeType: mime, timestamp: Date.now() });

  test('audio and video renditions of the same post collapse to the manifest', () => {
    const bg = loadBackground();
    const tabId = 888001;
    const entries = [
      mk(base + 'master.m3u8', null, 'application/vnd.apple.mpegurl'),
      mk(base + '32000/audio.mp4', 187135),
      mk(base + '128000/audio.mp4', 716252),
      mk(base + '720x1090/video.mp4', 2747984),
      mk(base + '320x484/video.mp4', 694231)
    ];
    bg.detectedMediaByTab.set(tabId, new Map(entries.map(e => [e.url, e])));
    const listed = bg.getDetectedMediaForTab(tabId);
    expect(listed).toHaveLength(1);
    expect(listed[0].url).toContain('master.m3u8');
  });

  test('two different posts stay two downloads', () => {
    const bg = loadBackground();
    const tabId = 888002;
    const other = 'https://video.twimg.com/amplify_video/1991283040878985216/pl/';
    const entries = [
      mk(base + 'master.m3u8', null, 'application/vnd.apple.mpegurl'),
      mk(base + '720x1090/video.mp4', 2747984),
      mk(other + 'master.m3u8', null, 'application/vnd.apple.mpegurl'),
      mk(other + '720x1066/video.mp4', 975431)
    ];
    bg.detectedMediaByTab.set(tabId, new Map(entries.map(e => [e.url, e])));
    expect(bg.getDetectedMediaForTab(tabId)).toHaveLength(2);
  });

  test('a gallery of differently-named clips is not grouped', () => {
    const bg = loadBackground();
    const tabId = 888003;
    const entries = Array.from({ length: 8 }, (_, i) =>
      mk(`https://cdn.test/clip-${i}.mp4`, 9 * 1024 * 1024));
    bg.detectedMediaByTab.set(tabId, new Map(entries.map(e => [e.url, e])));
    expect(bg.getDetectedMediaForTab(tabId)).toHaveLength(8);
  });

  test('renditions with no manifest pick the largest video, not the audio track', () => {
    const bg = loadBackground();
    const tabId = 888004;
    const entries = [
      mk(base + '32000/audio.mp4', 187135),
      mk(base + '128000/audio.mp4', 716252),
      mk(base + '720x1090/video.mp4', 2747984),
      mk(base + '320x484/video.mp4', 694231)
    ];
    bg.detectedMediaByTab.set(tabId, new Map(entries.map(e => [e.url, e])));
    const listed = bg.getDetectedMediaForTab(tabId);
    expect(listed).toHaveLength(1);
    expect(listed[0].url).toContain('720x1090');
  });
});

describe('legacy widevine blob migration (M-05 remainder)', () => {
  function storageSeeded(initial) {
    const store = { ...initial };
    const local = {
      get: async (keys) => {
        if (typeof keys === 'string') {
          return keys in store ? { [keys]: store[keys] } : {};
        }
        const out = {};
        for (const key of keys) {
          if (key in store) out[key] = store[key];
        }
        return out;
      },
      set: async (obj) => { Object.assign(store, obj); },
      remove: async (keys) => {
        for (const key of [].concat(keys)) delete store[key];
      }
    };
    return { store, local };
  }

  test('a status read moves a legacy storage blob into worker memory', async () => {
    const seeded = storageSeeded({ widevineDeviceB64: 'V1ZEAgIDAASo'.repeat(4) });
    const bg = loadBackground();
    bg.chrome.storage.local = seeded.local;
    const answer = await new Promise((resolve) => {
      bg.handleMessage({ action: 'widevineDeviceFingerprint' }, null, resolve);
    });
    expect(answer.inMemory).toBe(true);
    expect(seeded.store.widevineDeviceB64).toBeUndefined();
    expect(seeded.store.widevineDeviceFingerprint).toContain('migrated from storage');
  });

  test('a worker that already holds the blob in memory leaves storage alone', async () => {
    const seeded = storageSeeded({});
    const bg = loadBackground();
    bg.chrome.storage.local = seeded.local;
    await new Promise((resolve) => {
      bg.handleMessage({ action: 'widevineDeviceImport', bytes: 'V1ZEAgIDAASo', fingerprint: 'fp' }, null, resolve);
    });
    const answer = await new Promise((resolve) => {
      bg.handleMessage({ action: 'widevineDeviceFingerprint' }, null, resolve);
    });
    expect(answer.inMemory).toBe(true);
    expect(answer.fingerprint).toBe('fp');
    expect(seeded.store.widevineDeviceB64).toBeUndefined();
  });
});

describe('rate-limit backoff schedules its own re-pass (M-20)', () => {
  test('backOffHost arms a timer that re-passes the queue at window expiry', async () => {
    const timers = manualTimers();
    const bg = loadBackground({ setTimeoutFn: timers });
    const engine = bg.downloadEngine;
    let passes = 0;
    engine.processQueue = async () => { passes += 1; };
    engine.backOffHost('cdn.test', 5000);
    expect(engine.rateLimitedUntil['cdn.test']).toBeGreaterThan(Date.now());
    expect(timers.size()).toBe(1);
    await timers.flush();
    expect(passes).toBe(1);
  });

  test('a host-capped pass ends instead of spinning or dropping rows', async () => {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    const task = { id: 'cap-1', url: 'https://cdn.test/a.mp4', status: 'queued', kind: 'video' };
    engine.downloadQueue.enqueue(task);
    engine.hostActive.set('cdn.test', MAX_PER_HOST_CONCURRENCY_STUB());
    function MAX_PER_HOST_CONCURRENCY_STUB() { return 99; }
    await engine.processQueue();
    expect(engine.downloadQueue.size()).toBe(1);
    expect(engine.activeDownloads.size).toBe(0);
  });
});

describe('cancel-all (one worker pass over the live rows)', () => {
  function seededEngine(records, globals) {
    const bg = loadBackground({ globals });
    const engine = bg.downloadEngine;
    // The engine's own memory store, not hand-stubbed methods: a stub over the
    // IndexedDB path misses the branches the real methods take (updateDownload
    // read-modify-write, addDownload's dedup), and the stubbed db handle is
    // null there, so every write died on 'transaction' of null.
    engine.storage.useMemoryStorage('test');
    const store = engine.storage.memory.downloads;
    for (const record of records) {
      store.set(record.id, record);
    }
    return { bg, engine, store };
  }

  test('cancelAll stops live rows and leaves history alone', async () => {
    const { engine, store } = seededEngine([
      { id: 'run-a', status: 'downloading', url: 'https://cdn.test/a.mp4', urls: ['https://cdn.test/a.mp4'] },
      { id: 'run-b', status: 'paused', url: 'https://cdn.test/b.mp4', urls: ['https://cdn.test/b.mp4'] },
      { id: 'park-c', status: 'awaiting-session', url: 'https://cdn.test/c.mp4', urls: ['https://cdn.test/c.mp4'] },
      { id: 'done-d', status: 'complete', url: 'https://cdn.test/d.mp4', savedPath: 'C:/Media/d.mp4' },
      { id: 'fail-e', status: 'failed', url: 'https://cdn.test/e.mp4', errorMessage: '404' }
    ]);
    const result = await engine.cancelAll();
    expect(result.cancelled).toBe(3);
    expect(result.errors).toEqual([]);
    // Tombstones, not deletes: the list keeps the answer to "what happened".
    for (const id of ['run-a', 'run-b', 'park-c']) {
      expect(store.has(id)).toBe(true);
      expect(store.get(id).status).toBe('cancelled');
    }
    expect(store.has('done-d')).toBe(true);
    expect(store.get('done-d').status).toBe('complete');
    expect(store.has('fail-e')).toBe(true);
  });

  test('cancelAll on an empty or all-finished list is a no-op', async () => {
    const { engine, store } = seededEngine([
      { id: 'done-d', status: 'complete', url: 'https://cdn.test/d.mp4' }
    ]);
    const result = await engine.cancelAll();
    expect(result.cancelled).toBe(0);
    expect(store.has('done-d')).toBe(true);
  });

  test('a hub-queued row that dies locally tells the hub to stop fetching', async () => {
    const hubCancelItem = jest.fn(async () => ({}));
    const { engine } = seededEngine([
      { id: 'hub-a', status: 'hub-queued', url: 'https://cdn.test/a.mp4', hubJobId: 'job-1' },
      { id: 'local-b', status: 'paused', url: 'https://cdn.test/b.mp4' }
    ], { hubCancelItem });
    await engine.cancelDownload('hub-a');
    await engine.cancelDownload('local-b');
    // The item id is deterministic: item-<downloadId>. A row the hub never
    // saw carries no hubJobId and must not reach for it.
    expect(hubCancelItem).toHaveBeenCalledTimes(1);
    expect(hubCancelItem).toHaveBeenCalledWith('item-hub-a');
  });

  // RT-CANCELHUB: cancelAll's filter named neither hub-queued nor awaiting-browser, so
  // the bulk stop skipped exactly the rows a hub run is made of, and a hub row that
  // carries a crawl jobId must not be routed to the yt-dlp kill — it has no local child.
  test('cancelAll stops the hub queue and tells the hub, without touching yt-dlp', async () => {
    const hubCancelItem = jest.fn(async () => ({}));
    const { engine, store } = seededEngine([
      { id: 'hub-a', status: 'hub-queued', url: 'https://cdn.test/a.mp4', hubJobId: 'job-1' },
      { id: 'hub-b', status: 'hub-queued', url: 'https://cdn.test/b.mp4', hubJobId: 'job-2', jobId: 'crawl-9' },
      { id: 'hub-c', status: 'hub-queued', url: 'https://cdn.test/c.mp4' },
      { id: 'wait-d', status: 'awaiting-browser', url: 'https://cdn.test/d.mp4' },
      { id: 'done-e', status: 'complete', url: 'https://cdn.test/e.mp4', savedPath: 'C:/Media/e.mp4' }
    ], { hubCancelItem });
    const result = await engine.cancelAll();
    expect(result.cancelled).toBe(4);
    expect(result.ytDlpStopped).toBe(0);
    expect(result.errors).toEqual([]);
    for (const id of ['hub-a', 'hub-b', 'hub-c', 'wait-d']) {
      expect(store.get(id).status).toBe('cancelled');
    }
    expect(store.get('done-e').status).toBe('complete');
    // Only rows the hub actually holds are notified; a row with no hubJobId never was.
    expect(hubCancelItem.mock.calls.map(call => call[0]).sort()).toEqual(['item-hub-a', 'item-hub-b']);
  });

  // RT-HANDOFFCANCEL: `queued` is the hub-handoff re-queue (background.js:6858) - the hub
  // took the stream units disk-direct, so the row has the hub's item id but no hubJobId,
  // because the worker never went through the hub lane's enqueue. Before this it was
  // invisible to cancelAll, to the hub notify and to reconcile, which is the lane that
  // exists precisely to stop a parked row sitting there forever.
  test('cancelAll stops a hub-handoff row and cancels the id the hub itself returned', async () => {
    const hubCancelItem = jest.fn(async () => ({}));
    const { engine, store } = seededEngine([
      { id: 'hand-a', status: 'queued', url: 'https://cdn.test/a.mp4', hubHandoffItem: 'item-hand-a' },
      { id: 'hand-b', status: 'queued', url: 'https://cdn.test/b.mp4' },
      { id: 'done-c', status: 'complete', url: 'https://cdn.test/c.mp4', savedPath: 'C:/Media/c.mp4' }
    ], { hubCancelItem });
    const result = await engine.cancelAll();
    expect(result.cancelled).toBe(2);
    // Neither handoff row has a local child, so neither may take the yt-dlp kill.
    expect(result.ytDlpStopped).toBe(0);
    expect(store.get('hand-a').status).toBe('cancelled');
    expect(store.get('hand-b').status).toBe('cancelled');
    expect(store.get('done-c').status).toBe('complete');
    // Only the row the hub actually holds is notified, by the id the hub echoed.
    expect(hubCancelItem.mock.calls.map(call => call[0])).toEqual(['item-hand-a']);
  });

  test('reconcile settles a hub-handoff row through the id it carries', async () => {
    const { bg, store } = seededEngine([
      { id: 'hand-a', status: 'queued', url: 'https://cdn.test/a.mp4', hubHandoffItem: 'item-hand-a' },
      // A stale 'queued' row with no evidence the hub ever held it stays put: sweeping it
      // to hub-item-unknown would fail rows the hub never saw.
      { id: 'stale-b', status: 'queued', url: 'https://cdn.test/b.mp4' }
    ], {
      hubItemStates: async (ids) => (ids.includes('item-hand-a') ? [{
        itemId: 'item-hand-a', jobId: 'job-h', state: 'complete',
        bytesDone: 4096, finalPath: 'C:/Media/hand-a.mp4'
      }] : [])
    });
    const realGet = bg.chrome.storage.local.get;
    bg.chrome.storage.local.get = async (keys) => (
      Array.isArray(keys) && keys.includes('useHub') ? { useHub: true } : realGet(keys));
    const result = await bg.reconcileHubRows();
    // Whole-object equality is the point, not sloppiness: RT-PULLING added
    // `pulling` to the return shape, and this assertion is what makes a future
    // key a decision instead of a silent pass.
    expect(result).toEqual({ checked: 1, settled: 1, pulling: 0 });
    const row = store.get('hand-a');
    expect(row.status).toBe('complete');
    expect(row.savedPath).toBe('C:/Media/hand-a.mp4');
    expect(store.get('stale-b').status).toBe('queued');
  });

  test('reconcile settles a parked hub row the stream never delivered', async () => {
    const { bg, store } = seededEngine([
      { id: 'park-a', status: 'hub-queued', url: 'https://cdn.test/a.mp4', hubJobId: 'job-a' }
    ], {
      hubItemStates: async () => ([{
        itemId: 'item-park-a', jobId: 'job-a', state: 'complete',
        bytesDone: 2048, finalPath: 'C:/Media/a.mp4'
      }])
    });
    // The door gates reconcile on the hub actually being on; the test's world
    // has one, so say so.
    const realGet = bg.chrome.storage.local.get;
    bg.chrome.storage.local.get = async (keys) => (
      Array.isArray(keys) && keys.includes('useHub') ? { useHub: true } : realGet(keys));
    const result = await bg.reconcileHubRows();
    expect(result).toEqual({ checked: 1, settled: 1, pulling: 0 });
    const row = store.get('park-a');
    expect(row.status).toBe('complete');
    expect(row.savedPath).toBe('C:/Media/a.mp4');
  });

  test('reconcile fails a row the hub no longer knows', async () => {
    const { bg, store } = seededEngine([
      { id: 'lost-b', status: 'hub-queued', url: 'https://cdn.test/b.mp4', hubJobId: 'job-b' }
    ], { hubItemStates: async () => [] });
    const realGet2 = bg.chrome.storage.local.get;
    bg.chrome.storage.local.get = async (keys) => (
      Array.isArray(keys) && keys.includes('useHub') ? { useHub: true } : realGet2(keys));
    const result = await bg.reconcileHubRows();
    expect(result.settled).toBe(1);
    const row = store.get('lost-b');
    expect(row.status).toBe('failed');
    expect(row.error).toBe('hub-item-unknown');
  });

  test('reconcile leaves parked rows alone when the hub cannot answer', async () => {
    const { bg, store } = seededEngine([
      { id: 'quiet-c', status: 'hub-queued', url: 'https://cdn.test/c.mp4', hubJobId: 'job-c' }
    ], { hubItemStates: async () => null });
    const realGet = bg.chrome.storage.local.get;
    bg.chrome.storage.local.get = async (keys) => (
      Array.isArray(keys) && keys.includes('useHub') ? { useHub: true } : realGet(keys));
    const result = await bg.reconcileHubRows();
    expect(result.settled).toBe(0);
    expect(result.reason).toBe('hub-unreachable');
    expect(store.get('quiet-c').status).toBe('hub-queued');
  });

  test('reconcile reports hub-off when the hub is disabled', async () => {
    const { bg, store } = seededEngine([
      { id: 'off-c', status: 'hub-queued', url: 'https://cdn.test/c.mp4', hubJobId: 'job-c' }
    ], { hubItemStates: async () => { throw new Error('should not be asked'); } });
    const realGet = bg.chrome.storage.local.get;
    bg.chrome.storage.local.get = async (keys) => (
      Array.isArray(keys) && keys.includes('useHub') ? { useHub: false } : realGet(keys));
    const result = await bg.reconcileHubRows();
    expect(result.settled).toBe(0);
    expect(result.reason).toBe('hub-off');
    expect(store.get('off-c').status).toBe('hub-queued');
  });

  test('reconcile with nothing parked does not ask the hub', async () => {
    let asked = false;
    const { bg } = seededEngine([
      { id: 'live-d', status: 'downloading', url: 'https://cdn.test/d.mp4' }
    ], { hubItemStates: async () => { asked = true; return []; } });
    const result = await bg.reconcileHubRows();
    // pulling is a NUMBER even on the path that never asked the hub — the shape
    // RT-PULLING pinned, and the reason the pill never renders "undefined".
    expect(result).toEqual({ checked: 0, settled: 0, pulling: 0 });
    expect(asked).toBe(false);
  });

  test('the tombstone path tells the hub too', async () => {
    const hubCancelItem = jest.fn(async () => ({}));
    const { engine } = seededEngine([
      { id: 'hub-c', status: 'hub-queued', url: 'https://cdn.test/c.mp4', hubJobId: 'job-2' }
    ], { hubCancelItem });
    await engine.cancelQueuedToTombstone('hub-c');
    expect(hubCancelItem).toHaveBeenCalledWith('item-hub-c');
  });

  test('retryAllFailed re-queues failed rows and skips the URL-less', async () => {
    const { engine, store } = seededEngine([
      { id: 'fail-a', status: 'failed', url: 'https://cdn.test/a.mp4', pageUrl: 'https://feed.test/a' },
      { id: 'fail-b', status: 'failed', url: null, pageUrl: 'https://feed.test/b' },
      { id: 'done-c', status: 'complete', url: 'https://cdn.test/c.mp4' },
      { id: 'park-d', status: 'awaiting-session', url: 'https://cdn.test/d.mp4', pageUrl: 'https://feed.test/d' }
    ]);
    const result = await engine.retryAllFailed();
    expect(result.retried).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.errors).toEqual([]);
    // Dispatched or queued, either way the successor is live: the harness clock
    // fires timers immediately, so the enqueued task is often already in
    // activeDownloads by the time the pass returns.
    expect(engine.downloadQueue.size() + engine.activeDownloads.size).toBe(1);
    expect(store.has('fail-a')).toBe(false);
    expect(store.has('fail-b')).toBe(true);
    expect(store.has('done-c')).toBe(true);
    expect(store.has('park-d')).toBe(true);
  });

  test('the message case reports the same counts', async () => {
    const { bg, engine } = seededEngine([
      { id: 'run-a', status: 'pending', url: 'https://cdn.test/a.mp4', urls: ['https://cdn.test/a.mp4'] }
    ]);
    const answer = await new Promise((resolve) => {
      bg.handleMessage({ action: 'cancelAllDownloads' }, null, resolve);
    });
    expect(answer.success).toBe(true);
    expect(answer.cancelled).toBe(1);
    expect(engine.downloadQueue.size()).toBe(0);
  });
});

describe('the yt-dlp progress chain feeds the record (UX pass 5)', () => {
  test('a downloading event lands percent on the record and ticks the popup', async () => {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    engine.storage.useMemoryStorage('test');
    engine.storage.memory.downloads.set('job-row', { id: 'job-row', status: 'downloading', url: 'https://x.test/v' });
    const ticks = [];
    bg.chrome.runtime.sendMessage = async (message) => { ticks.push(message); return { success: true }; };
    await bg.handleYtDlpEvent('job-row', {
      state: 'downloading', percent: 45, speed: '1.23MiB/s', eta: '00:04'
    });
    expect(engine.storage.memory.downloads.get('job-row').progress).toBe(45);
    const tick = ticks.find(message => message.action === 'downloadProgress');
    expect(tick).toBeTruthy();
    expect(tick.progress).toBe(45);
    expect(tick.speed).toBe('1.23MiB/s');
    expect(tick.eta).toBe('00:04');
  });

  test('a done event preserves the postprocess warning in the record and popup event', async () => {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    engine.storage.useMemoryStorage('test');
    engine.storage.memory.downloads.set('warning-row', {
      id: 'warning-row', status: 'downloading', url: 'https://x.test/v'
    });
    const events = [];
    bg.chrome.runtime.sendMessage = async (message) => { events.push(message); return { success: true }; };
    await bg.handleYtDlpEvent('warning-row', {
      state: 'done', files: ['D:/library/clip.mp4'], warning: 'postprocess failed (exit 1)'
    });

    expect(engine.storage.memory.downloads.get('warning-row').warning)
      .toBe('postprocess failed (exit 1)');
    expect(events.find(message => message.action === 'downloadComplete').warning)
      .toBe('postprocess failed (exit 1)');
  });

  test('an unknown job row answers loudly and invents nothing', async () => {
    const bg = loadBackground();
    const engine = bg.downloadEngine;
    engine.storage.useMemoryStorage('test');
    // The caller at the job listener catches; a swallowed ghost would leave the
    // cancelled row's job ticking at nothing.
    await expect(bg.handleYtDlpEvent('ghost', { state: 'downloading', percent: 90 }))
      .rejects.toThrow(/ghost not found/);
    expect(engine.storage.memory.downloads.has('ghost')).toBe(false);
  });
});

describe('the settings door refuses to re-point the network (M-84)', () => {
  test('a non-http hubUrl is named in the refusal and never persisted', async () => {
    const bg = loadBackground();
    const written = {};
    bg.chrome.storage.local.set = async (values) => { Object.assign(written, values); };
    const replies = [];
    bg.handleMessage(
      { action: 'updateSettings', settings: { hubUrl: 'ftp://evil.example', chunkSize: 5 } },
      {}, (response) => replies.push(response));
    // The door awaits storage writes and a settings reload before answering;
    // let the microtask queue drain fully.
    await new Promise((resolve) => setImmediate(resolve));
    expect(replies.length).toBe(1);
    expect(replies[0].rejected).toContain('hubUrl');
    expect(written.hubUrl).toBeUndefined();
    // The accepted half of the same message still lands.
    expect(written.chunkSize).toBe(5);
  });

  test('a torProxy that is not socks-shaped is refused, a socks URL passes', async () => {
    const bg = loadBackground();
    const written = {};
    bg.chrome.storage.local.set = async (values) => { Object.assign(written, values); };
    const replies = [];
    bg.handleMessage(
      { action: 'updateSettings', settings: { torProxy: 'socks4://host:notaport/extra' } },
      {}, (response) => replies.push(response));
    // The door awaits storage writes and a settings reload before answering;
    // let the microtask queue drain fully.
    await new Promise((resolve) => setImmediate(resolve));
    expect(replies[0].rejected).toContain('torProxy');
    expect(written.torProxy).toBeUndefined();

    bg.handleMessage(
      { action: 'updateSettings', settings: { torProxy: 'socks5h://127.0.0.1:9050' } },
      {}, (response) => replies.push(response));
    // The door awaits storage writes and a settings reload before answering;
    // let the microtask queue drain fully.
    await new Promise((resolve) => setImmediate(resolve));
    expect(replies[1].rejected).not.toContain('torProxy');
    expect(written.torProxy).toBe('socks5h://127.0.0.1:9050');
  });

  test('an unknown key is refused without touching storage', async () => {
    const bg = loadBackground();
    const written = {};
    bg.chrome.storage.local.set = async (values) => { Object.assign(written, values); };
    const replies = [];
    bg.handleMessage(
      { action: 'updateSettings', settings: { plantedKey: 'x' } },
      {}, (response) => replies.push(response));
    // The door awaits storage writes and a settings reload before answering;
    // let the microtask queue drain fully.
    await new Promise((resolve) => setImmediate(resolve));
    expect(replies[0].rejected).toContain('plantedKey');
    expect(written.plantedKey).toBeUndefined();
  });
});

describe('the storage layer survives a message that outruns the open', () => {
  test('getAllDownloads waits for the in-flight IndexedDB open (TB null-db crash)', async () => {
    const bg = loadBackground();
    const storage = bg.downloadEngine.storage;
    // A popup message can reach the worker before initialize() resolves — on
    // Gecko the open is slow enough that the first getActiveDownloads used to
    // hit `this.db is null`. The remembered promise is the wait point.
    let settle;
    storage.readyPromise = new Promise((resolve) => { settle = resolve; });
    const fakeDb = {
      transaction: () => ({
        objectStore: () => ({
          getAll: () => {
            const request = { result: [{ id: 'row-1' }] };
            queueMicrotask(() => request.onsuccess && request.onsuccess({ target: request }));
            return request;
          }
        })
      })
    };
    const pending = storage.getAllDownloads();
    settle();
    storage.db = fakeDb;
    const rows = await pending;
    expect(rows).toEqual([{ id: 'row-1' }]);
  });

  test('a settled open is not re-awaited and the memory fallback stays intact', async () => {
    const bg = loadBackground();
    const storage = bg.downloadEngine.storage;
    storage.readyPromise = Promise.resolve();
    storage.usingMemory = true;
    // whenReady must not wait once the store is decided either way.
    await storage.whenReady();
    expect(storage.usingMemory).toBe(true);
    expect(storage.db).toBe(null);
  });
});

describe('RT-001 residual closure: the extension sends no widening flag', () => {
  // The host ignores the sender's allowOutside since the residual closure;
  // these pins stop the surface growing back on the extension side.
  test('the worker source carries no allowOutside surface', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
    expect(src).not.toMatch(/allowOutside/);
  });

  test('the options page offers no dead toggle', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'options.html'), 'utf8');
    expect(html).not.toMatch(/allowOutsideRoots/);
  });

  test('the shipped default no longer carries the key', () => {
    expect(bg.DEFAULT_SETTINGS.allowOutsideRoots).toBeUndefined();
  });
});

// The article ladder learned to say why it missed and to reorder itself per
// host (lib/bypass-advisor.js mirrors the host's lane memory). These tests pin
// the classification of the miss and the success shape; the advisor's ordering
// semantics are pinned in tests/bypass-advisor.test.js against the same corpus
// as bypass.py.
describe('fetchArticleText — classified misses and the learned ladder', () => {
  // The sandbox has no DOMParser; the ladder's guard would otherwise answer
  // before any lane runs. The stub parses nothing: selectors find nothing and
  // the body text is fixed per test, which is all extraction needs.
  const makeDomGlobals = (bodyText) => ({
    DOMParser: class {
      parseFromString() {
        return {
          querySelectorAll: () => [],
          querySelector: () => null,
          body: { textContent: bodyText }
        };
      }
    }
  });

  const respondWith = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(body),
    json: () => Promise.resolve({})
  });

  test('a bot wall classifies as blocked, not as "nothing found"', async () => {
    const bgx = loadBackground({
      fetch: () => Promise.resolve(respondWith(403, '')),
      globals: makeDomGlobals('short body')
    });
    const result = await bgx.fetchArticleText('https://example.test/article');
    expect(result.success).toBe(false);
    expect(result.status).toBe('blocked');
    expect(result.error).toMatch(/No full text found/);
    expect(result.error).toMatch(/blocked the request/);
  });

  test('a members-only page classifies as entitlement', async () => {
    const bgx = loadBackground({
      fetch: () => Promise.resolve(respondWith(200, 'please hit subscribe to unlock this article')),
      globals: makeDomGlobals('short body')
    });
    const result = await bgx.fetchArticleText('https://example.test/article');
    expect(result.status).toBe('entitlement');
    expect(result.error).toMatch(/site session/);
  });

  test('an unrendered shell classifies as no-extractor, not no-media', async () => {
    const bgx = loadBackground({
      fetch: () => Promise.resolve(respondWith(200, '<html><body><div id="root"></div></body></html>')),
      globals: makeDomGlobals('short body')
    });
    const result = await bgx.fetchArticleText('https://example.test/article');
    expect(result.status).toBe('no-extractor');
  });

  test('a long page with no readable article is plain no-media', async () => {
    const bgx = loadBackground({
      fetch: () => Promise.resolve(respondWith(200, 'a'.repeat(20001))),
      globals: makeDomGlobals('short body')
    });
    const result = await bgx.fetchArticleText('https://example.test/article');
    expect(result.status).toBe('no-media');
  });

  test('a readable page succeeds with the historical shape', async () => {
    const longBody = 'word '.repeat(80);
    const bgx = loadBackground({
      fetch: () => Promise.resolve(respondWith(200, 'page '.repeat(5000))),
      globals: makeDomGlobals(longBody)
    });
    const result = await bgx.fetchArticleText('https://example.test/article');
    expect(result.success).toBe(true);
    expect(result.source).toBe('example.test');
    expect(result.text).toBe(longBody.trim());
    expect(typeof result.url).toBe('string');
  });

  test('the first successful lane ends the ladder', async () => {
    const seen = [];
    const bgx = loadBackground({
      fetch: (url) => {
        seen.push(String(url));
        return Promise.resolve(respondWith(200, 'page '.repeat(5000)));
      },
      globals: makeDomGlobals('word '.repeat(80))
    });
    const result = await bgx.fetchArticleText('https://example.test/article');
    expect(result.success).toBe(true);
    // The amp variants run before anything else; a success there must not pay
    // for archive or bot lanes. The bundle's own startup probe also fetches,
    // so judge the lane calls only.
    const laneCalls = seen.filter((url) => url.includes('example.test'));
    expect(laneCalls.length).toBeLessThanOrEqual(2);
    expect(laneCalls[0]).toMatch(/amp=1|\/amp$/);
  });
});

// The pmvhaven-shaped failures: a page URL queued as media, an HLS manifest
// whose merge died on the browser port limits, and the page→media discovery
// that missed escaped slashes in embedded JSON. All three now hand the work
// to yt-dlp (or resolve it) instead of failing in the staging lane.

function htmlResponse(html, url, contentType) {
  return {
    ok: true,
    status: 200,
    url,
    headers: {
      get: (name) => (name === 'Content-Type'
        ? (contentType || 'text/html; charset=utf-8')
        : null)
    },
    text: async () => html,
    json: async () => ({}),
    arrayBuffer: async () => new TextEncoder().encode(html)
  };
}

describe('manifests and pages go to yt-dlp instead of the staging lane', () => {
  test('an HLS manifest hands its URL to yt-dlp before any segment work', async () => {
    const tBg = loadBackground();
    const calls = [];
    tBg.context.escalateToYtDlp = async (task, reason, target) => {
      calls.push([task.url, reason, target]);
      return true;
    };
    const result = await tBg.downloadEngine.runHlsDownload({
      url: 'https://cdn.test/v/master.m3u8',
      pageUrl: 'https://page.test/v',
      id: 't-hls'
    });
    expect(result).toBe(false);
    expect(calls).toEqual([['https://cdn.test/v/master.m3u8', 'hls-manifest', 'https://cdn.test/v/master.m3u8']]);
  });

  test('mediaUrlInHtml finds an escaped-slash manifest in embedded JSON', async () => {
    const html = '<html><script>{"videoUrl":"https:\\/\\/cdn.test\\/v\\/master.m3u8?token=1"}</script></html>';
    const tBg = loadBackground({
      fetch: async () => htmlResponse(html, 'https://page.test/v')
    });
    const found = await tBg.context.mediaUrlInHtml('https://page.test/v');
    expect(found).toBe('https://cdn.test/v/master.m3u8?token=1');
  });

  test('a page served as media escalates to yt-dlp before refusing', async () => {
    const html = '<html><body><p>no media here, just a page</p></body></html>';
    const tBg = loadBackground({
      fetch: async () => htmlResponse(html, 'https://page.test/v')
    });
    const calls = [];
    tBg.context.escalateToYtDlp = async (task, reason) => {
      calls.push(reason);
      return true;
    };
    const result = await tBg.downloadEngine.runHttpDownload({
      url: 'https://page.test/v',
      pageUrl: null,
      id: 't-page',
      filename: 'x.mp4'
    });
    expect(result).toBe(false);
    expect(calls).toContain('page-as-media');
  });
});

// The 284x160/8fps save: the auto path ran the sniffer alone, so a page whose
// player loads HLS behind a low-quality fallback <video> offered only the
// thumbnail rendition. The resource timeline carries the manifest the player
// actually used; the picker must see it.
describe('auto-download picks the player stream, not the DOM fallback', () => {
  test('a timeline manifest outranks a DOM thumbnail mp4', async () => {
    const tBg = loadBackground();
    const queued = [];
    tBg.context.planScraping = () => [{ method: 'harvest' }, { method: 'sniff' }];
    tBg.context.scrapeByMethod = async (method) => (method.method === 'harvest'
      ? 1 // harvestPageHistory returns a count, not a media array
      : [{ url: 'https://cdn.test/v/thumb.mp4', kind: 'media', size: 2031677 }]);
    tBg.context.getDetectedMediaForTab = () => [
      { url: 'https://cdn.test/v/master.m3u8', kind: 'media' }
    ];
    tBg.context.discoverQualityVariants = async (url) => ({ best: url });
    // downloadEngine is a script-scope const, so the instance's method is
    // the seam — replacing the context property would not take.
    tBg.downloadEngine.addToQueue = async (item) => { queued.push(item.url); return 'q-1'; };
    await tBg.context.queueBestForTab(7, { pageUrl: 'https://page.test/v' });
    expect(queued).toEqual(['https://cdn.test/v/master.m3u8']);
  });

  test('a DOM-only page still queues what the sniffer saw', async () => {
    const tBg = loadBackground();
    const queued = [];
    tBg.context.planScraping = () => [{ method: 'sniff' }];
    tBg.context.scrapeByMethod = async () => [{ url: 'https://cdn.test/v/file.mp4', kind: 'media', size: 5000 }];
    tBg.context.discoverQualityVariants = async (url) => ({ best: url });
    tBg.downloadEngine.addToQueue = async (item) => { queued.push(item.url); return 'q-2'; };
    await tBg.context.queueBestForTab(8, { pageUrl: 'https://page.test/v' });
    expect(queued).toEqual(['https://cdn.test/v/file.mp4']);
  });

  test('a deferred auto-download does not inherit the previous page title', async () => {
    const tBg = loadBackground();
    const queued = [];
    tBg.context.planScraping = () => [{ method: 'sniff' }];
    tBg.context.scrapeByMethod = async () => [{ url: 'https://cdn.test/v/file.mp4', kind: 'media', size: 5000 }];
    tBg.context.discoverQualityVariants = async (url) => ({ best: url });
    tBg.chrome.tabs.get = async () => ({ id: 8, url: 'https://page.test/new' });
    tBg.downloadEngine.addToQueue = async (item) => { queued.push(item); return 'q-3'; };

    await tBg.context.queueBestForTab(8, {
      pageUrl: 'https://page.test/old', itemTitle: 'Old Title'
    });

    expect(queued[0].title).toBeNull();
    expect(queued[0].pageUrl).toBe('https://page.test/new');
  });
});


describe('media detection invalidates titles across tab navigation', () => {
  test('a previous page title is not reused for a new page', async () => {
    const tBg = loadBackground();
    tBg.chrome.runtime.id = 'extension-id';
    tBg.chrome.storage.local.get = async () => ({ autoDownloadEnabled: false });
    const send = (mediaInfo, tabUrl) => new Promise(resolve => tBg.handleMessage({
      action: 'mediaDetected', mediaInfo
    }, { id: 'extension-id', tab: { id: 7, url: tabUrl } }, resolve));
    const url = 'https://cdn.test/a.mp4';

    await send({ detectedUrl: url, itemTitle: 'Old Title', pageUrl: 'https://site.test/old' }, 'https://site.test/old');
    await send({ detectedUrl: url, itemTitle: null, pageUrl: 'https://site.test/old' }, 'https://site.test/old');
    // Control: the same page keeps its title when a later detection has none.
    expect(tBg.getDetectedMediaForTab(7)[0].itemTitle).toBe('Old Title');

    await send({ detectedUrl: url, itemTitle: null, pageUrl: 'https://site.test/new' }, 'https://site.test/new');
    const media = tBg.getDetectedMediaForTab(7)[0];
    expect(media.itemTitle).toBeNull();
    expect(media.pageUrl).toBe('https://site.test/new');
  });
});

test('drm-unarmed renders its word humanized with the remedy', () => {
  const bg = loadBackground();
  expect(bg.DROP_CLASSES.DRM_UNARMED).toBe('drm-unarmed');
  const line = bg.friendlyTerminalMessage(
    { dropClass: bg.DROP_CLASSES.DRM_UNARMED });
  expect(line).toMatch(/Widevine unarmed/);
  expect(line).toMatch(/device blob plus licence URL/);
  expect(line).toMatch(/Nothing was saved/);
});

// W2: the quality-variant probe costs up to 8 HEAD requests per asset and the
// same URL re-enters discoverQualityVariants on every auto-download batch of a
// tab. The verdict must be cached per URL — including the negative "no quality
// segment" verdict — so repeat batches pay zero fetches.
test('quality variant probes are cached per URL, including negatives', async () => {
  const calls = [];
  const tBg = loadBackground({
    fetch: (url, options) => {
      calls.push({ url, method: (options && options.method) || 'GET' });
      return Promise.resolve({
        ok: true,
        status: 200,
        blob: () => Promise.resolve(new Blob([])),
        text: () => Promise.resolve(''),
        json: () => Promise.resolve({}),
      });
    },
  });
  const discover = tBg.context.discoverQualityVariants;
  expect(typeof discover).toBe('function');

  // Control: a first probe of a quality-segmented URL actually fetches.
  const first = await discover('https://cdn.test/stream/42/240p/file.mp4');
  expect(calls.length).toBeGreaterThan(0);
  expect(first.best).toContain('2160p');

  // The repeat call is served from cache: zero new fetches, same verdict.
  calls.length = 0;
  const second = await discover('https://cdn.test/stream/42/240p/file.mp4');
  expect(calls.length).toBe(0);
  expect(second.best).toBe(first.best);

  // Negative caching: a URL with no quality segment never fetches, on the
  // first call or any later one.
  const plain = 'https://cdn.test/video/file.mp4';
  const negFirst = await discover(plain);
  const negSecond = await discover(plain);
  expect(calls.length).toBe(0);
  expect(negFirst.variants).toEqual([plain]);
  expect(negSecond.best).toBe(plain);
}, 30000);

test('quality variant probe uses ranged GET when HEAD is refused', async () => {
  const calls = [];
  const tBg = loadBackground({
    fetch: (url, options) => {
      const method = (options && options.method) || 'GET';
      calls.push({ url, method, headers: options && options.headers });
      if (method === 'HEAD') {
        return Promise.resolve({ ok: false, status: 405 });
      }
      return Promise.resolve({
        ok: true,
        status: 206,
        body: { cancel: () => Promise.resolve() }
      });
    },
  });
  const result = await tBg.context.discoverQualityVariants(
    'https://cdn.test/stream/42/80p/file.mp4');
  expect(result.best).toBe('https://cdn.test/stream/42/2160p/file.mp4');
  expect(calls.some(call => call.method === 'GET' &&
    call.headers && call.headers.Range === 'bytes=0-0')).toBe(true);
}, 30000);


describe('Google Drive grant and upload result', () => {
  test('a 401 refreshes the grant once and retries the upload', async () => {
    const uploadUrls = [];
    let refreshes = 0;
    const uploadBg = loadBackground();
    uploadBg.chrome.storage.local.get = async () => ({
      googleDriveAccessToken: 'old-token',
      googleDriveRefreshToken: 'refresh-token',
      googleDriveTokenExpiry: Date.now() + 60000
    });
    uploadBg.chrome.storage.local.set = async () => {};
    uploadBg.chrome.identity = {
      getAuthToken: async () => {
        refreshes += 1;
        return { token: 'new-token', expiresIn: 3600 };
      }
    };
    uploadBg.context.mediaHeadersFor = async () => ({});
    uploadBg.context.FormData = FormData;
    uploadBg.context.fetch = async (url) => {
      if (typeof url === 'string' && url.includes('googleapis.com/upload/drive')) {
        uploadUrls.push(url);
        if (uploadUrls.length === 1) return { ok: false, status: 401 };
        return { ok: true, status: 200, json: async () => ({ id: 'drive-file' }) };
      }
      if (url === 'https://cdn.test/movie.mp4') {
        return { ok: true, status: 200, headers: { get: () => null }, blob: async () => new Blob(['movie']) };
      }
      return { ok: false, status: 404 };
    };
    const result = await uploadBg.videoScraper.saveToGoogleDrive(
      'https://cdn.test/movie.mp4', 'movie.mp4', 'https://site.test/watch');
    expect(result).toMatchObject({ success: true, id: 'drive-file' });
    expect(refreshes).toBe(1);
    expect(uploadUrls).toHaveLength(2);
  });

  test('a large body uses a resumable streamed upload instead of response.blob', async () => {
    const uploadBg = loadBackground();
    uploadBg.chrome.storage.local.get = async () => ({
      googleDriveAccessToken: 'token', googleDriveTokenExpiry: Date.now() + 60000
    });
    uploadBg.context.mediaHeadersFor = async () => ({});
    uploadBg.context.TransformStream = TransformStream;
    let sessions = 0;
    let puts = 0;
    let blobReads = 0;
    let putInit = null;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1024));
        controller.close();
      }
    });
    uploadBg.context.fetch = async (url, init = {}) => {
      if (url === 'https://cdn.test/large.mp4') {
        return {
          ok: true, status: 200, body,
          headers: { get: (name) => {
            if (name.toLowerCase() === 'content-length') return String(9 * 1024 * 1024);
            if (name.toLowerCase() === 'content-type') return 'video/mp4';
            return null;
          } },
          blob: async () => { blobReads += 1; throw new Error('blob must not be read'); }
        };
      }
      if (String(url).includes('uploadType=resumable')) {
        sessions += 1;
        return { ok: true, status: 200, headers: { get: (name) =>
          name.toLowerCase() === 'location' ? 'https://upload.test/session' : null } };
      }
      if (url === 'https://upload.test/session') {
        puts += 1;
        putInit = init;
        return { ok: true, status: 200, json: async () => ({ id: 'large-file' }) };
      }
      return { ok: false, status: 404 };
    };
    const result = await uploadBg.videoScraper.saveToGoogleDrive(
      'https://cdn.test/large.mp4', 'large.mp4', 'https://site.test/watch');
    expect(result).toMatchObject({ success: true, id: 'large-file' });
    expect(sessions).toBe(1);
    expect(puts).toBe(1);
    expect(blobReads).toBe(0);
    expect(putInit.method).toBe('PUT');
    expect(putInit.duplex).toBe('half');
    expect(typeof putInit.body.getReader).toBe('function');
  });
});


describe('shared resume capabilities', () => {
  test('awaiting-session resume re-enters the session drain', async () => {
    const bg = loadBackground();
    const task = { id: 'awaiting', url: 'https://media.test/video.mp4', status: 'awaiting-session' };
    const enqueued = [];
    const drained = [];
    bg.downloadEngine.storage.getAllDownloads = async () => [task];
    bg.downloadEngine.storage.updateDownload = async () => {};
    bg.downloadEngine.downloadQueue.enqueue = (value) => enqueued.push(value);
    bg.context.resumeAwaitingSessionTasks = async (origin) => {
      drained.push(origin);
      task.status = 'pending';
    };
    await bg.downloadEngine.resumeDownload('awaiting');
    expect(enqueued).toHaveLength(1);
    expect(drained).toEqual(['https://media.test']);
    expect(task.status).toBe('pending');
  });
});

describe('quality supremacy at queue admission and fallback', () => {
  function engineBackground() {
    const bg = loadBackground();
    bg.downloadEngine.storage.useMemoryStorage('test');
    bg.downloadEngine.processQueue = () => {};
    return bg;
  }

  test('T7 a higher rendition swaps a low queued claim in place and writes quality-upgrade', async () => {
    const bg = engineBackground();
    const pageUrl = 'https://tube.test/video/shared-123456';
    const lowId = await bg.downloadEngine.addToQueue({
      url: 'https://cdn.test/123456/360p.mp4',
      pageUrl,
      videoId: 'shared',
      qualityMetadata: { height: 360, bandwidth: 500000 }
    }, {});
    const highId = await bg.downloadEngine.addToQueue({
      url: 'https://cdn.test/123456/1080p.mp4',
      pageUrl,
      videoId: 'shared',
      qualityMetadata: { height: 1080, bandwidth: 5000000 }
    }, {});
    expect(highId).toBe(lowId);
    expect(bg.downloadEngine.downloadQueue.size()).toBe(1);
    const record = await bg.downloadEngine.storage.getDownload(lowId);
    expect(record.url).toBe('https://cdn.test/123456/1080p.mp4');
    expect(record.qualityMetadata.height).toBe(1080);
    expect(record.qualityEvents.map(event => event.dropClass)).toContain('quality-upgrade');
    expect(record.lastQualityEvent.from).toContain('360p');
    expect(record.lastQualityEvent.to).toContain('1080p');
  });

  test('T6 best-variant failure requeues lower with an auditable quality-downgrade', async () => {
    const bg = engineBackground();
    const best = {
      url: 'https://cdn.test/123456/1080p.m3u8',
      height: 1080,
      bandwidth: 5000000
    };
    const lower = {
      url: 'https://cdn.test/123456/360p.mp4',
      height: 360,
      bandwidth: 500000
    };
    const id = await bg.downloadEngine.storage.createDownload();
    const task = {
      id,
      url: best.url,
      pageUrl: 'https://tube.test/video/shared-123456',
      status: 'downloading',
      qualityMetadata: { height: 1080, bandwidth: 5000000 },
      qualityAlternatives: [best, lower],
      triedQualityUrls: [],
      qualityEvents: []
    };
    await bg.downloadEngine.storage.updateDownload(id, task);
    bg.downloadEngine.downloadQueue.enqueue(task);
    let queued = null;
    bg.downloadEngine.addToQueue = async options => { queued = options; return 'lower-id'; };

    const retried = await bg.downloadEngine.retryLowerQuality(task, new Error('best variant failed'));
    expect(retried).toBe(true);
    expect(queued.url).toBe(lower.url);
    expect(queued.qualityDowngraded).toBe(true);
    const record = await bg.downloadEngine.storage.getDownload(id);
    expect(record.status).toBe('skipped');
    expect(record.skipReason).toBe('quality-downgrade');
    expect(record.qualityEvents.map(event => event.dropClass)).toContain('quality-downgrade');
    expect(record.lastQualityEvent.from).toContain('1080p');
    expect(record.lastQualityEvent.to).toContain('360p');
    expect(record.lastQualityEvent.reason).toBe('best variant failed');
  });
});
