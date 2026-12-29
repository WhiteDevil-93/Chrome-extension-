'use strict';

const ABLIERATED_BUILD = { digest: '3cb17f532f3f19b1', modules: 38 };
globalThis.ABLIERATED_BUILD = ABLIERATED_BUILD;











globalThis.ABLIERATED_INTERNALS = () => ({
  hubQueueBacklog,
  hubActiveBacklog,
  hubGateAwaitSlot,
  descendListingPages,
  collectCardCrawlLinks,
  extractVideoPageLinks,
  extractListingPageLinks,
  sicryLinksFor,
  HUB_GATE_MAX_DEPTH,
  CARD_CRAWL_DESCEND_MAX_PAGES,
  CARD_CRAWL_CARD_LEDGER_MAX,
  LIBRARY_PREVIEW_FLOOR_BYTES
});

const NATIVE_HOST_NAME = 'com.ablierated.media_downloader';


const seenAutoDownloadUrls = new Map();
const autoDownloadTitles = new Map();







function seenStorageKey(tabId) {
  return 'amdSeen:' + tabId;
}

function sessionStoreAvailable() {
  return typeof chrome !== 'undefined' && !!(chrome.storage && chrome.storage.session);
}

function ignoreStorageError(promise) {
  if (promise && typeof promise.catch === 'function') {
    promise.catch(() => {});
  }
}

async function hydrateSeenSet(tabId) {
  if (!sessionStoreAvailable()) {
    return new Set();
  }
  try {
    const key = seenStorageKey(tabId);
    const stored = await chrome.storage.session.get(key);
    const keys = stored ? stored[key] : null;
    return new Set(Array.isArray(keys) ? keys : []);
  } catch (e) {
    return new Set();
  }
}

function persistSeenSet(tabId, seen) {
  if (!sessionStoreAvailable()) {
    return;
  }
  try {
    ignoreStorageError(
      chrome.storage.session.set({ [seenStorageKey(tabId)]: Array.from(seen) })
    );
  } catch (e) {

  }
}



const MAX_AUTO_DOWNLOADS_PER_TAB = 25;








const DEFAULT_SETTINGS = {
  autoDownloadEnabled: true,


  notificationsEnabled: true,
  autoScrollFeeds: true,
  autoMergeChunks: true,
  adBlockingEnabled: false,
  trackersEnabled: false,
  memoryOptimization: true,
  saveToGoogleDrive: false,
  remuxToMp4: true,
  concurrentDownloads: 3,
  chunkSize: 1,
  retryAttempts: 3,
  maxStorageQuota: 5120,
  maxRelatedPages: 10,
  chaseCapPerTab: 50,
  chasePoolSize: 2,
  storageLocation: 'browser',
  customLocationPath: '',


  namingTemplate: '',



  smartNamingRules: [],
  useYtDlp: true,


  ytDlpOutputDir: '',



  embedMetadata: true,


  sendReferer: true,


  filenameTemplate: '%(title)s [%(id)s].%(ext)s',



  torSocks: 'socks5h://127.0.0.1:9050',



  torProxy: null,





  useHub: true,
  hubUrl: 'http://127.0.0.1:18789',



  widevineDevice: '',
  widevineLicenseUrl: ''
};






const NUMERIC_SETTING_RANGES = {
  concurrentDownloads: { min: 1, max: 8 },
  chunkSize: { min: 0.05 },
  retryAttempts: { min: 0, max: 10 },
  chaseCapPerTab: { min: 0, max: 500 },
  chasePoolSize: { min: 1, max: 8 }
};

function coerceNumericSetting(value, name) {
  const range = NUMERIC_SETTING_RANGES[name];
  let number = Number(value);
  if (!Number.isFinite(number) || number < range.min) {
    return DEFAULT_SETTINGS[name];
  }
  return range.max !== undefined ? Math.min(number, range.max) : number;
}

const GOOGLE_OAUTH = {
  scope: 'https://www.googleapis.com/auth/drive.file'
};

function promisifyIdb(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}







let torBuildCache = null;

function geckoEngine() {
  const manifest = chrome.runtime.getManifest();
  return Boolean(manifest.browser_specific_settings && manifest.browser_specific_settings.gecko);
}

function isTorBuild() {
  if (torBuildCache === null) {
    torBuildCache = geckoEngine();
  }
  return torBuildCache;
}






let torMarkerPromise = Promise.resolve(false);

function torBuildReady() {
  return torMarkerPromise.then(() => isTorBuild());
}















const FETCH_TIMEOUT_MS = 30000;
const FETCH_PAGE_TIMEOUT_MS = 60000;
const FETCH_CHUNK_TIMEOUT_MS = 120000;
const FETCH_UPLOAD_TIMEOUT_MS = 300000;








const PROGRESS_TICK_MS = 250;

async function readBodyWithProgress(response, onBytes) {
  const reader = onBytes && response.body && typeof response.body.getReader === 'function'
    ? response.body.getReader()
    : null;
  if (!reader) {


    return response.arrayBuffer();
  }
  const total = Number(response.headers.get('Content-Length')) || 0;
  const pieces = [];
  let bytes = 0;
  let lastAt = Date.now();
  for (;;) {
    if (typeof response.keepAlive === 'function') {
      response.keepAlive();
    }
    const part = await reader.read();
    if (part.done) {
      break;
    }
    pieces.push(part.value);
    bytes += part.value.byteLength;
    const now = Date.now();
    if (now - lastAt >= PROGRESS_TICK_MS) {
      lastAt = now;
      onBytes(bytes, total);
    }
  }
  if (pieces.length === 0) {
    return new ArrayBuffer(0);
  }
  if (pieces.length === 1) {
    const only = pieces[0];
    return only.byteOffset === 0 && only.byteLength === only.buffer.byteLength
      ? only.buffer
      : only.slice().buffer;
  }
  const merged = new Uint8Array(bytes);
  let offset = 0;
  for (const piece of pieces) {
    merged.set(piece, offset);
    offset += piece.byteLength;
  }
  return merged.buffer;
}




function tickProgress(downloadTask, progress, bytesDone, totalBytes) {
  safeSendMessage({
    action: 'downloadProgress',
    downloadId: downloadTask.id,
    progress: Math.max(0, Math.min(99.9, progress)),
    bytesDone,
    totalBytes
  });
}


function fetchWindowScale() {



  return geckoEngine() ? 2 : 1;
}





async function fetchWithTimeout(url, init, hardDefault = FETCH_TIMEOUT_MS) {
  await paceForHost(url);
  const options = Object.assign({}, init);
  const baseMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : hardDefault;
  delete options.timeoutMs;
  const timeoutMs = baseMs * fetchWindowScale();
  const controller = new AbortController();
  let timer = null;

  const arm = () => {
    if (timer !== null) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = null;
      try {
        controller.abort(new Error('fetch timed out after ' + timeoutMs + 'ms: ' + String(url).slice(0, 120)));
      } catch (error) {

      }
    }, timeoutMs);
  };

  arm();
  options.signal = controller.signal;
  return challengeBroker.fetch(url, options).then((response) => {




    arm();



    try {
      response.keepAlive = arm;
    } catch (error) {

    }
    return response;
  }, (error) => {





    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    throw error;
  });
}








let hasObjectUrl = typeof URL.createObjectURL === 'function';






function connectHubEvents() {
  const opened = hubConnectEvents({
    onStatus: handleHubStatusUpdate,
    onProgress: handleHubProgressUpdate,
    onGap: handleHubEventGap,



    onReconnected: () => reconcileHubRows().catch(() => ({ checked: 0, settled: 0, pulling: 0 }))
  });


  return Promise.resolve(opened)
    .then(() => reconcileHubRows())
    .catch(() => ({ checked: 0, settled: 0, pulling: 0 }));
}




function handleHubEventGap(data) {
  console.warn(`Hub event gap at seq ${(data && data.seq) || '?'}; resyncing hub rows`);
  reconcileHubRows().catch(() => ({ checked: 0, settled: 0, pulling: 0 }));
}



function hubDownloadId(data) {
  const itemId = String((data && data.itemId) || '');
  return itemId.startsWith('item-') ? itemId.slice('item-'.length) : itemId;
}

















const hubHandoffItems = new Map();

function rememberHubHandoff(itemId, downloadId) {
  if (!itemId || !downloadId) return;


  if (hubHandoffItems.size > 500) hubHandoffItems.clear();
  hubHandoffItems.set(String(itemId), downloadId);
}

async function hubEventDownloadId(data) {
  const naive = hubDownloadId(data);
  if (!naive) return '';
  const itemId = String((data && data.itemId) || '');
  const stamped = hubHandoffItems.get(itemId);
  if (stamped) return stamped;
  const record = await downloadEngine.storage.getDownload(naive).catch(() => null);
  if (record) return naive;
  const rows = await downloadEngine.storage.getAllDownloads().catch(() => []);
  const owner = (rows || []).find(row => row && row.hubHandoffItem && row.hubHandoffItem === itemId);
  if (owner) {
    rememberHubHandoff(itemId, owner.id);
    return owner.id;
  }
  return naive;
}














async function revivePreviewFor(record) {
  if (!record || previewEvidence(record)) return;
  const ownerKeys = new Set(contentIdentityKeys(record, record.pageUrl));
  if (record.canonicalKey) ownerKeys.add(record.canonicalKey);
  if (record.assetKey) ownerKeys.add(record.assetKey);
  if (ownerKeys.size === 0) return;
  const rows = await downloadEngine.storage.getAllDownloads().catch(() => []);
  const preview = rows.find((row) => {
    if (!row || row.status !== 'skipped' || row.skipReason !== DROP_CLASSES.PREVIEW_SUPERSEDED ||
        !previewEvidence(row)) return false;
    const keys = contentIdentityKeys(row, row.pageUrl);
    if (row.canonicalKey) keys.push(row.canonicalKey);
    if (row.assetKey) keys.push(row.assetKey);
    return keys.some(key => ownerKeys.has(key));
  });
  if (!preview) return;
  await recordQualityEvent(downloadEngine, DROP_CLASSES.QUALITY_DOWNGRADE, record, preview, 'full stream failed');
  await downloadEngine.deleteDownload(preview.id).catch(() => {});
  await downloadEngine.addToQueue({
    ...preview,
    force: true,
    quality: qualityMarker(preview),
    qualityMetadata: contentQuality(preview),
    qualityDowngraded: true
  }).catch(() => null);
  console.log('Full stream failed; preview re-queued for', shortKey(record.url));
}

async function settleHubDownload(downloadId, { patch, status, reason, receipt }) {
  if (!downloadId) return;
  let record = null;
  try {
    record = await downloadEngine.storage.getDownload(downloadId);
  } catch (error) {

  }
  try {
    await downloadEngine.updateDownloadIgnoreMissing(downloadId, patch);
  } catch (error) {
    console.warn('Hub terminal state write failed:', error.message);
  }
  if (!record) return;
  const keys = dedupKeysForRecord(record);
  if (status === 'complete') {
    for (const key of keys) {
      await rememberDownloadKey(key, 'complete', receipt || null);
    }
  } else {
    for (const key of keys) {
      await forgetDownloadKey(key);
    }
  }
  if (record.pageUrl && (record.canonicalKey || record.url)) {
    recordRunOutcome(record.pageUrl, record.canonicalKey || keys[0], status, reason || null, record.url);
    noteRunSettled(record.pageUrl);
  }
  if (status === 'failed') {
    await revivePreviewFor(record);
  }
  return record;
}







async function relayOnionToPageLane(downloadId, record) {
  if (!record || !isOnionUrl(record.url || '') || record.onionPageRelay === true) {
    return false;
  }
  const tabId = await tabIdForPageUrl(record.pageUrl || record.url).catch(() => null);
  if (tabId === null) {
    return false;
  }
  await downloadEngine.updateDownloadIgnoreMissing(downloadId, { onionPageRelay: true }).catch(() => {});
  const requeued = await downloadEngine.addToQueue({
    url: record.url,
    urls: record.urls || null,
    kind: record.kind || null,
    title: record.title || null,
    site: record.site || null,
    tags: record.tags || null,
    pageUrl: record.pageUrl || null,
    thumbnail: record.thumbnail || null,
    tabId,
    hubSkipped: true,
    force: true
  });
  if (requeued) {
    console.log(`Onion ${record.url.slice(0, 60)} relayed to the page lane (tab ${tabId}) after a hub failure`);
  }
  return Boolean(requeued);
}

async function handleHubStatusUpdate(data) {



  noteHubJobSettled(data && data.state, data && (data.itemId || data.jobId));
  const downloadId = await hubEventDownloadId(data);
  if (!downloadId) return;
  if (data.state === 'complete') {
    await settleHubDownload(downloadId, {
      patch: {
        status: 'complete',
        completedAt: Date.now(),
        size: data.bytesDone || null,


        savedPath: data.finalPath || null
      },
      status: 'complete',
      receipt: { size: data.bytesDone || null, path: data.finalPath || null }
    });
    safeSendMessage({
      action: 'downloadComplete',
      downloadId,
      size: data.bytesDone,
      savedPath: data.finalPath || null,
      hubJobId: data.jobId
    });
  } else if (data.state === 'failed' || data.state === 'expired' || data.state === 'cancelled') {





    const status = (data.state === 'failed' || data.state === 'expired') ? 'failed' : 'cancelled';
    const reason = data.errorClass || `hub-${data.state}`;
    const record = await settleHubDownload(downloadId, {
      patch: { status, error: reason },
      status,
      reason
    });
    safeSendMessage({
      action: 'downloadFailed',
      downloadId,
      error: reason,
      hubJobId: data.jobId
    });
    if (data.state === 'failed') {
      relayOnionToPageLane(downloadId, record).catch(() => {});
    }
  }
}







async function reconcileHubRows() {



  const rows = await downloadEngine.storage.getAllDownloads().catch(() => []);






  const hubRowId = (row) => row.hubHandoffItem || `item-${row.id}`;
  const parked = (rows || []).filter(row => row && (
    (row.status === 'hub-queued' && row.hubJobId)
    || (row.status === 'queued' && row.hubHandoffItem)));
  if (!parked.length) {
    return { checked: 0, settled: 0, pulling: 0 };
  }
  const settings = await chrome.storage.local.get(['useHub']).catch(() => ({}));
  if (!settings.useHub) {
    return { checked: parked.length, settled: 0, pulling: 0, reason: 'hub-off' };
  }
  const events = await hubItemStates(parked.map(hubRowId))
    .catch(() => null);
  if (!events) {
    return { checked: parked.length, settled: 0, pulling: 0, reason: 'hub-unreachable' };
  }
  const byId = new Map(events.map(event => [event.itemId, event]));
  const terminal = new Set(['complete', 'failed', 'expired', 'cancelled']);





  const pullingStates = new Set(['connecting', 'downloading', 'resuming']);
  let settled = 0;
  let pulling = 0;
  for (const row of parked) {
    const event = byId.get(hubRowId(row));
    if (!event) {
      await settleHubDownload(row.id, {
        patch: { status: 'failed', error: 'hub-item-unknown' },
        status: 'failed',
        reason: 'hub-item-unknown'
      }).catch(() => {});
      settled++;
      continue;
    }
    if (pullingStates.has(event.state)) pulling++;
    if (terminal.has(event.state)) {
      await handleHubStatusUpdate(event).catch(() => {});
      settled++;
    }
  }
  return { checked: parked.length, settled, pulling };
}

async function handleHubProgressUpdate(data) {
  const downloadId = await hubEventDownloadId(data);
  if (!downloadId) return;
  const bytesDone = Number(data.bytesDone) || 0;
  const bytesTotal = Number.isFinite(data.bytesTotal) ? data.bytesTotal : null;

  const progress = bytesTotal ? Math.max(0, Math.min(99.9, (bytesDone / bytesTotal) * 100)) : undefined;
  safeSendMessage({
    action: 'downloadProgress',
    downloadId,


    progress: Number.isFinite(progress) ? progress : 0,
    bytesDone,
    totalBytes: bytesTotal === null ? undefined : bytesTotal,
    hubJobId: data.jobId
  });
}









const SENTINEL_BADGE_FLASH_MS = 3000;
const SENTINEL_BADGE_COLOR = '#1a73e8';
const SENTINEL_BADGE_DONE_COLOR = '#2e7d32';

let hubActiveJobs = 0;
const hubActiveJobIds = new Set();
const hubSettledJobIds = new Set();
let badgeFlashing = false;
let badgeFlashTimer = null;

function hubJobTerminal(state) {
  return state === 'complete' || state === 'failed' || state === 'expired' || state === 'cancelled';
}




function updateActionBadge() {
  if (!chrome.action || !chrome.action.setBadgeText) return;
  let text = '';
  let color = SENTINEL_BADGE_COLOR;



  if (badgeFlashing) {
    text = '\u2713';
    color = SENTINEL_BADGE_DONE_COLOR;
  } else if (hubActiveJobs > 0) {
    text = String(hubActiveJobs);
  } else {
    const tabs = sentinelTabCount();
    if (tabs > 0) text = String(tabs);
  }
  try {
    chrome.action.setBadgeText({ text });
    chrome.action.setBadgeBackgroundColor({ color });
  } catch (error) {

  }
}



function noteHubJobAccepted(itemId) {
  const key = itemId == null ? '' : String(itemId);
  if (key && hubActiveJobIds.has(key)) {
    hubSettledJobIds.delete(key);
    return;
  }
  if (key) {
    hubActiveJobIds.add(key);
    hubSettledJobIds.delete(key);
  }
  hubActiveJobs += 1;
  updateActionBadge();
}



function noteHubJobSettled(state, itemId) {
  if (hubJobTerminal(state)) {
    const key = itemId == null ? '' : String(itemId);
    if (key && hubSettledJobIds.has(key)) return;
    if (key) {
      hubSettledJobIds.add(key);
      hubActiveJobIds.delete(key);
    }
    hubActiveJobs = Math.max(0, hubActiveJobs - 1);
  }
  if (state === 'complete') {
    badgeFlashing = true;
    if (badgeFlashTimer) clearTimeout(badgeFlashTimer);
    badgeFlashTimer = setTimeout(() => {
      badgeFlashTimer = null;
      badgeFlashing = false;
      updateActionBadge();
    }, SENTINEL_BADGE_FLASH_MS + 50);
  }
  updateActionBadge();
}

torMarkerPromise = fetchWithTimeout(chrome.runtime.getURL('tor-build.json'))
  .then((response) => response.ok ? response.json() : null)
  .then((marker) => {
    torBuildCache = geckoEngine() || Boolean(marker && marker.torBuild === true);
  })
  .catch(() => {
    torBuildCache = geckoEngine();
  });




let torSocksCache = null;

const TOR_SOCKS_CANDIDATES = [
  'socks5h://127.0.0.1:9150',
  'socks5h://127.0.0.1:9050'
];

let torSocksInFlight = null;

async function currentTorSocks() {
  if (torSocksCache) {
    return torSocksCache;
  }


  if (!torSocksInFlight) {
    torSocksInFlight = resolveTorSocks().finally(() => { torSocksInFlight = null; });
  }
  return torSocksInFlight;
}

async function resolveTorSocks() {
  const configured = await configuredTorSocks();


  if (await hostAcceptsTorSocks(configured)) {
    torSocksCache = configured;
    return configured;
  }

  for (const candidate of TOR_SOCKS_CANDIDATES) {
    if (candidate === configured) {
      continue;
    }
    if (await hostAcceptsTorSocks(candidate)) {
      console.warn(`Tor SOCKS not reachable at ${configured}; using ${candidate} instead`);
      torSocksCache = candidate;
      return candidate;
    }
  }



  return configured;
}

async function configuredTorSocks() {
  try {
    const stored = await chrome.storage.local.get('torSocks');
    const value = typeof stored.torSocks === 'string' ? stored.torSocks.trim() : '';
    return value || DEFAULT_SETTINGS.torSocks;
  } catch (error) {
    return DEFAULT_SETTINGS.torSocks;
  }
}




function hostAcceptsTorSocks(socksUrl) {
  return new Promise((resolve) => {
    let port;
    try {
      port = getNativePort();
    } catch (error) {
      resolve(false);
      return;
    }





    const late = lateNativeAnswers.get(socksUrl);
    if (late) {
      lateNativeAnswers.delete(socksUrl);
      resolve(Boolean(late.success && late.torSocksReachable));
      return;
    }
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      nativePending.delete(requestId);
      lateNativeRequests.set(requestId, socksUrl);
      resolve(false);
    }, 20000);
    nativePending.set(requestId, {
      timer,
      resolve: (response) => resolve(Boolean(response && response.success && response.torSocksReachable)),
      reject: () => resolve(false)
    });

    try {
      port.postMessage({ action: 'ping', requestId, torSocks: socksUrl });
    } catch (error) {
      clearTimeout(timer);
      nativePending.delete(requestId);
      resolve(false);
    }
  });
}







const LIBRARY_TARGET_TTL_MS = 5 * 60 * 1000;
let libraryTargetCache = null;
let libraryTargetCheckedAt = 0;

async function hostLibraryTarget() {
  if (libraryTargetCheckedAt && Date.now() - libraryTargetCheckedAt < LIBRARY_TARGET_TTL_MS) {
    return libraryTargetCache;
  }
  libraryTargetCheckedAt = Date.now();
  try {
    const reply = await nativeRequest({ action: 'libraryTarget' }, 8000);
    libraryTargetCache = (reply && reply.success && reply.path) ? reply.path : null;
  } catch (error) {
    libraryTargetCache = null;
  }
  return libraryTargetCache;
}




function logNativeEvent(event, detail) {
  nativeRequest({ action: 'logEvent', event, detail }, 5000).catch(() => null);
}









const FAILURE_LOG_LIMIT = 100;

async function logFailure(where, error, extra) {
  const message = error && error.message ? String(error.message) : String(error);  const entry = {
    at: new Date().toISOString(), where, message,

    stack: error && error.stack ? String(error.stack).split('\n').slice(0, 8).join('\n') : null,
    extra: extra || null
  };
  console.error(`[failure] ${where}: ${message}`);
  try {
    const stored = await chrome.storage.local.get('failureLog');
    const log = Array.isArray(stored && stored.failureLog) ? stored.failureLog : [];
    log.push(entry);
    await chrome.storage.local.set({ failureLog: log.slice(-FAILURE_LOG_LIMIT) });
  } catch (storeError) {


  }
  logNativeEvent('failure', { where, message, extra: extra || null });
  return entry;
}

async function getFailureLog() {
  const stored = await chrome.storage.local.get('failureLog');
  return Array.isArray(stored && stored.failureLog) ? stored.failureLog : [];
}

async function clearFailureLog() {
  await chrome.storage.local.remove('failureLog');
}







function redactUrl(value) {
  const text = String(value == null ? '' : value);
  return text.replace(/\?[^\s"'<>]+/g, '?[REDACTED-QUERY]');
}

function boundedSample(values, max = 12, clip = 200) {
  const list = Array.from(values || []).filter((value) => typeof value === 'string' && value);
  const sample = list.slice(0, max).map((value) => {
    const text = redactUrl(value);
    return text.length > clip ? `${text.slice(0, clip)}...` : text;
  });
  return { sample, total: list.length, omitted: Math.max(0, list.length - sample.length) };
}










const RUN_SUMMARY_QUIET_MS = 60000;
const pageRuns = new Map();
function runPageKey(pageUrl) {
  return String(pageUrl || '').trim() || '(no page)';
}

function runEntryFor(pageUrl) {
  const key = runPageKey(pageUrl);
  let entry = pageRuns.get(key);
  if (!entry) {
    entry = {
      page: key, detected: 0, queued: 0, junk: 0, dedup: 0,
      outcomes: new Map(), pending: 0, timer: null, lastActivity: Date.now()
    };
    pageRuns.set(key, entry);
  }
  return entry;
}

function scheduleRunFlush(entry) {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    entry.timer = null;
    const current = pageRuns.get(entry.page);
    if (current !== entry) return;
    if (entry.detected > 0 || entry.queued > 0 || entry.outcomes.size > 0) flushRunSummary(entry);
    else pageRuns.delete(entry.page);
  }, RUN_SUMMARY_QUIET_MS);
  entry.timer.unref?.();
}

function reportRunStart(pageUrl, detected) {
  const entry = runEntryFor(pageUrl);
  entry.detected = Math.max(entry.detected, Math.max(0, Number(detected) || 0));
  entry.lastActivity = Date.now();  logNativeEvent('run-start', { page: entry.page, detected: entry.detected }); scheduleRunFlush(entry);
}



function recordRunOutcome(pageUrl, assetKey, status, reason, url) {
  const entry = runEntryFor(pageUrl); entry.outcomes.set(String(assetKey || '(unknown)'), { status, reason: reason || null }); entry.lastActivity = Date.now(); scheduleRunFlush(entry);

  if (status === 'complete' && assetKey) { clearFailureMemory(assetKey); }

  const ledgerUrl = String(url || assetKey || ''); if (ledgerUrl) { const ledgerKey = normalizeMediaUrl(ledgerUrl) || ledgerUrl; funnelItem(pageUrl, { url: ledgerUrl, key: ledgerKey }, status, reason); funnelStage(pageUrl, status, 1); }
}

function noteRunQueued(pageUrl) {
  const entry = runEntryFor(pageUrl); entry.queued += 1; entry.pending += 1; entry.lastActivity = Date.now(); scheduleRunFlush(entry);
}

function noteRunJunk(pageUrl) {
  const entry = runEntryFor(pageUrl); entry.junk += 1; entry.lastActivity = Date.now(); scheduleRunFlush(entry);
}

function noteRunDedup(pageUrl) {
  const entry = runEntryFor(pageUrl); entry.dedup += 1; entry.lastActivity = Date.now(); scheduleRunFlush(entry);
}

function noteRunSettled(pageUrl) {
  const entry = pageRuns.get(runPageKey(pageUrl));
  if (!entry) return;  entry.pending = Math.max(0, entry.pending - 1); entry.lastActivity = Date.now();
  if (entry.pending === 0) flushRunSummary(entry); else scheduleRunFlush(entry);
}

function flushRunSummary(entry) {  if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
  pageRuns.delete(entry.page);



  if (entry.detected === 0 && entry.queued === 0 && entry.outcomes.size === 0) {
    return;
  }
  const skipped = {}; const failedMessages = new Map();
  let downloaded = 0; let failed = 0; let cancelled = 0;
  for (const { status, reason } of entry.outcomes.values()) {
    if (status === 'complete') downloaded += 1;
    else if (status === 'skipped') skipped[reason || 'unspecified'] = (skipped[reason || 'unspecified'] || 0) + 1;
    else if (status === 'failed') { failed += 1; failedMessages.set(reason || 'unknown', (failedMessages.get(reason || 'unknown') || 0) + 1); }
    else if (status === 'cancelled') cancelled += 1;
  }



  const attempted = entry.queued + entry.junk + entry.dedup;
  const summary = {
    page: entry.page, detected: entry.detected,
    filteredOut: Math.max(0, entry.detected - attempted),
    queued: entry.queued, junk: entry.junk, dedup: entry.dedup,
    downloaded, skipped, failed, cancelled, unfinished: entry.pending  };
  if (failedMessages.size > 0) summary.failedMessages = [...failedMessages.entries()].slice(0, 4).map(([message, count]) => (count > 1 ? `${message} x${count}` : message));
  summary.funnel = funnelSummary(entry); logNativeEvent('run-summary', summary); if (summary.funnel) console.log('[funnel]', entry.page, JSON.stringify(summary.funnel));
}






function funnelFor(pageUrl) {
  const entry = runEntryFor(pageUrl);
  if (!entry.funnel) entry.funnel = { scanned: 0, candidates: 0, postFilter: 0, dedupe: 0, rendered: 0, chased: 0, chasedYield: 0, dispatched: 0, complete: 0, failed: 0, skipped: 0, cancelled: 0, items: new Map() };
  return entry.funnel;
}

function funnelStage(pageUrl, stage, count) {
  const f = funnelFor(pageUrl);
  f[stage] = (f[stage] || 0) + (Number(count) || 0);
}

function funnelItem(pageUrl, item, stage, reason) {
  const f = funnelFor(pageUrl);
  const url = String((item && item.url) || '');
  if (!url) return;
  const key = String((item && item.key) || url);
  const rec = f.items.get(key) || { key, url: redactUrl(url), kind: null, stage: null, reason: null, at: null, history: [] };


  rec.url = redactUrl(url);
  if (item && item.kind) rec.kind = item.kind;
  rec.stage = stage; rec.reason = reason || null; rec.at = Date.now();
  rec.history.push({ stage, at: Date.now(), reason: reason || null }); if (rec.history.length > 8) rec.history.shift();
  f.items.set(key, rec);
}

function funnelReport(pageUrl, payload) {
  if (!pageUrl || !payload || typeof payload !== 'object') return;
  const f = funnelFor(pageUrl);
  const stages = payload.stages || {};
  for (const s of ['scanned', 'candidates', 'postFilter', 'dedupe', 'chased', 'chasedYield']) if (stages[s] !== undefined) f[s] = Math.max(f[s] || 0, Number(stages[s]) || 0);
  if (payload.rendered !== undefined) f.rendered = Math.max(f.rendered || 0, Number(payload.rendered) || 0);
  for (const item of Array.isArray(payload.items) ? payload.items : []) funnelItem(pageUrl, item, item.stage || 'rendered', item.reason);
}

function funnelSummary(entry) {
  const f = entry && entry.funnel;
  if (!f) return null;
  const items = Array.from(f.items.values());
  const stageCounts = {};
  for (const item of items) { const s = item.stage || 'unknown'; stageCounts[s] = (stageCounts[s] || 0) + 1; }





  const unfinished = items.filter(i => funnelStageClass(i.stage) === 'in-flight');
  const notPursued = items.filter(i => funnelStageClass(i.stage) === 'render');
  const sample = (list) => list.slice(0, 8).map(i => ({ url: i.url && i.url.length > 160 ? i.url.slice(0, 160) + '...' : i.url, kind: i.kind, stage: i.stage, reason: i.reason }));
  const unfinishedSample = sample(unfinished);
  const notPursuedSample = sample(notPursued);


  const filteredReasons = {};
  for (const item of items) {
    if (item.stage !== 'filtered') continue;
    const reason = item.reason || 'unspecified';
    filteredReasons[reason] = (filteredReasons[reason] || 0) + 1;
  }
  return { scanned: f.scanned, candidates: f.candidates, postFilter: f.postFilter, dedupe: f.dedupe, rendered: f.rendered, chased: f.chased || 0, chasedYield: f.chasedYield || 0, queued: entry.queued, dispatched: f.dispatched, complete: f.complete, failed: f.failed, skipped: f.skipped, cancelled: f.cancelled, unfinished: unfinished.length, pending: entry.pending, itemStages: stageCounts, unfinishedCount: unfinished.length, unfinishedSample, notPursued: notPursued.length, notPursuedCount: notPursued.length, notPursuedSample, filteredReasons };
}









async function pickDownloadFolder() {
  const settings = await chrome.storage.local.get(
    ['storageLocation', 'customLocationPath', 'autoLibraryTarget']
  );
  const custom = (settings.customLocationPath || '').trim();

  if (settings.storageLocation === 'custom' && custom) {
    const absolute = absoluteDownloadTarget(custom);
    if (absolute) {


      return { mode: 'move', sub: null, absolute };
    }
    const sub = toSubdirectory(custom);
    if (!sub) {
      return { mode: 'browser', reason: `not a usable subdirectory: ${custom}`, rejected: custom };
    }
    return { mode: 'subdir', sub };
  }







  if (settings.autoLibraryTarget !== false) {
    const target = await hostLibraryTarget();
    if (target) {
      return { mode: 'move', sub: null, absolute: target, source: 'host' };
    }
  }

  return { mode: 'browser' };
}




function toSubdirectory(input) {
  const cleaned = String(input)
    .replace(/^[A-Za-z]:/, '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .trim();

  if (!cleaned) {
    return null;
  }
  const parts = cleaned.split('/').filter(part => part && part !== '.' && part !== '..');
  if (parts.length === 0 || parts.some(part => /[:*?"<>|]/.test(part))) {
    return null;
  }
  return parts.join('/');
}



function absoluteDownloadTarget(input) {
  const raw = String(input || '').trim().replace(/[\\/]+$/, '');
  if (!raw) {
    return null;
  }
  return /^(?:[A-Za-z]:[\\/]|[\\/])/.test(raw) ? raw : null;
}



function joinNativePath(dir, leaf) {
  const separator = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return `${dir.replace(/[\\/]+$/, '')}${separator}${leaf}`;
}








async function relocateDownload(savedPath, targetDir, metadata) {
  if (!savedPath || !targetDir) {
    return null;
  }
  const leaf = String(savedPath).split(/[\\/]/).pop();
  if (!leaf) {
    return null;
  }
  const destination = joinNativePath(targetDir, leaf);
  if (destination === savedPath) {
    return destination;
  }
  try {
    const response = await nativeRequest({
      action: 'moveFile',
      input: savedPath,
      output: destination,



      metadata: metadata || null
    }, 120000);
    if (!response || !response.success) {
      logNativeEvent('move-failed', {
        from: savedPath,
        to: destination,
        error: (response && response.error) || 'no response from the host'
      });
      console.warn(`Could not move the finished file to "${destination}"; keeping the copy in the download folder`);
      return null;
    }
    logNativeEvent('moved', { from: savedPath, to: response.output || destination });
    return response.output || destination;
  } catch (error) {
    logNativeEvent('move-failed', { from: savedPath, to: destination, error: error.message });
    console.warn(`Could not move the finished file to "${destination}" (${error.message}); keeping the copy in the download folder`);
    return null;
  }
}





function sidecarRecord(downloadTask) {
  return {
    title: downloadTask.title || null,
    site: downloadTask.site || null,
    pageUrl: downloadTask.pageUrl || null,
    sourceUrl: downloadTask.url || null,
    videoId: downloadTask.videoId || null,
    kind: downloadTask.kind || null,
    tags: downloadTask.tags || null,
    thumbnail: downloadTask.thumbnail || null,
    subtitleUri: downloadTask.subtitleUri || null,
    sizeBytes: downloadTask.totalSize || null,
    downloadMs: downloadTask.downloadTime || null
  };
}




function sidecarExtFromUrl(url, fallback) {
  try {
    const match = new URL(url).pathname.match(/\.([a-z0-9]{2,5})$/i);
    if (match) {
      return match[1].toLowerCase();
    }
  } catch {

  }
  return fallback;
}




const SCRAPE_ALL_TABS_BUDGET_MS = 25000;



const SCRAPE_ALL_TABS_CONCURRENCY = 6;





const MAX_PER_HOST_CONCURRENCY = 3;






const QUEUE_DRAIN_MS = 5000, QUEUE_STALL_DRAINS = 6;




function isTorTarget(url, torProxy) {
  try {
    const host = new URL(url).hostname;
    return host.endsWith('.onion') || !!torProxy;
  } catch (e) {
    return !!torProxy;
  }
}

function torAwareConcurrency(base, url, torProxy) {
  if (!isTorTarget(url, torProxy)) return base;

  return Math.max(1, Math.floor(base / 2));
}






const SNIFF_SETTLE_MS = 250;




function sessionArea() {
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session
      && typeof chrome.storage.session.set === 'function') {
    return chrome.storage.session;
  }
  return chrome.storage.local;
}





const RECENT_DOWNLOAD_LIMIT = 5000;






let recentDownloadsWriteChain = Promise.resolve();

function withRecentDownloadsChain(write) {
  const chained = recentDownloadsWriteChain.then(write, write);
  recentDownloadsWriteChain = chained.catch(() => {});
  return chained;
}

async function getRecentDownloadKeys() {
  try {
    const stored = await chrome.storage.local.get('recentDownloads');
    return stored.recentDownloads || {};
  } catch (error) {
    return {};
  }
}

async function rememberDownloadKey(canonicalKey, status, meta) {
  if (!canonicalKey) {
    return;
  }
  await withRecentDownloadsChain(() => rememberDownloadKeyWrite(canonicalKey, status, meta));
}

async function rememberDownloadKeyWrite(canonicalKey, status, meta) {
  try {
    const recent = await getRecentDownloadKeys();
    const previous = recent[canonicalKey] || {};
    const entry = { status, at: Date.now() };



    if (meta && meta.size) {
      entry.size = meta.size;
    } else if (previous.size) {
      entry.size = previous.size;
    }
    if (meta && meta.path) {
      entry.path = meta.path;
    } else if (previous.path) {
      entry.path = previous.path;
    }




    if (meta && meta.escalate) {
      entry.escalatedAt = Date.now();
    } else if (previous.escalatedAt) {
      entry.escalatedAt = previous.escalatedAt;
    }


    if (meta && meta.direct === true) {
      entry.direct = true;
    }
    if (meta && meta.quality) {
      entry.quality = meta.quality;
    } else if (previous.quality) {
      entry.quality = previous.quality;
    }
    if (meta && meta.qualityMetadata) {
      entry.qualityMetadata = meta.qualityMetadata;
    } else if (previous.qualityMetadata) {
      entry.qualityMetadata = previous.qualityMetadata;
    }
    recent[canonicalKey] = entry;

    const entries = Object.entries(recent);
    const capped = entries.length > RECENT_DOWNLOAD_LIMIT;
    const ordered = capped
      ? entries.sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, RECENT_DOWNLOAD_LIMIT)
      : entries;
    try {
      await chrome.storage.local.set({ recentDownloads: Object.fromEntries(ordered) });
      return;
    } catch (error) {




      const halved = Math.max(1, Math.floor(RECENT_DOWNLOAD_LIMIT / 2));
      const survivors = ordered.slice(0, halved);
      try {
        await chrome.storage.local.set({ recentDownloads: Object.fromEntries(survivors) });
      } catch (secondError) {
        console.warn('recentDownloads: storage quota refused the hint twice; '
          + 'duplicate downloads may re-queue this session');
      }
    }
  } catch (error) {

  }
}

async function forgetDownloadKey(canonicalKey) {
  if (!canonicalKey) {
    return;
  }
  await withRecentDownloadsChain(() => forgetDownloadKeyWrite(canonicalKey));
}

async function forgetDownloadKeyWrite(canonicalKey) {
  try {
    const recent = await getRecentDownloadKeys();
    if (canonicalKey in recent) {
      delete recent[canonicalKey];
      await chrome.storage.local.set({ recentDownloads: recent });
    }
  } catch (error) {

  }
}







function dedupKeysForRecord(record) {
  if (!record) return [];
  const batchUrls = Array.isArray(record.urls) && record.urls.length > 0
    ? record.urls
    : [record.url];
  return [...new Set([record.canonicalKey, ...batchUrls].filter(Boolean))]
    .map(raw => normalizeMediaUrl(raw) || raw)
    .filter(Boolean);
}








const STALE_INDEX_ENTRY_MS = 30 * 60 * 1000;




const SKIPPED_CLAIM_TTL_MS = 60 * 60 * 1000;






const LIBRARY_PREVIEW_FLOOR_BYTES = 1024 * 1024;

async function indexEntryIsStale(entry) {
  if (!entry) {
    return false;
  }

  if (entry.status === 'pending' || entry.status === 'downloading') {



    return (Date.now() - (entry.at || 0)) > STALE_INDEX_ENTRY_MS;
  }

  if (entry.status === 'skipped' && !entry.path) {
    return (Date.now() - (entry.at || 0)) > SKIPPED_CLAIM_TTL_MS;
  }

  if (!entry.path) {








    if (entry.escalatedAt) {
      return false;
    }
    const unbacked = entry.status === 'complete' &&
      (Date.now() - (entry.at || 0)) > STALE_INDEX_ENTRY_MS;
    if (unbacked) {
      logNativeEvent('dedupe-stale', {
        status: entry.status, path: null, size: entry.size === undefined ? null : entry.size,
        reason: 'unbacked'
      });
      entry.unbackedClaim = true;
    }
    return unbacked;
  }

  try {
    const stat = await nativeRequest({ action: 'statFile', path: entry.path }, 15000);
    if (!stat || !stat.success) {


      return false;
    }
    if (stat.exists && (stat.size === null || stat.size > 0)) {



      const bytes = stat.size === null ? entry.size : stat.size;
      if (bytes !== null && bytes !== undefined && bytes < LIBRARY_PREVIEW_FLOOR_BYTES &&
        !entry.escalatedAt) {
        logNativeEvent('dedupe-stale', {
          status: entry.status,
          path: entry.path,
          exists: true,
          size: bytes,
          reason: 'under-floor'
        });
        entry.unbackedClaim = true;
        return true;
      }
      return false;
    }


    logNativeEvent('dedupe-stale', {
      status: entry.status,
      path: entry.path,
      exists: stat.exists === true,
      size: stat.size === undefined ? null : stat.size
    });
    return true;
  } catch (error) {

    return false;
  }
}



const DATA_URL_MAX_BYTES = 128 * 1024 * 1024;



const OFFSCREEN_MERGE_MAX_BYTES = 1024 * 1024;
const NATIVE_MERGE_CHUNK_BYTES = 1024 * 1024;

async function blobToDataUrl(blob) {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const step = 0x2000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`;
}

function browserDownloadOutcomeError(outcome, url) {
  const target = String(url || '').slice(0, 80);
  const messages = {
    'complete-no-path': `Chrome completed the download of ${target}, but exposed no readable path. `
      + 'Inspect the browser download record and, on Chrome, check the downloads.ui permission.',
    'search-failed': `The browser downloads API could not be read for ${target}. `
      + 'The download may still be active; inspect chrome://downloads before retrying.',
    'pending-user': `The browser is still waiting for a Save As choice for ${target}. `
      + 'Finish or cancel that prompt; the extension queue slot has been released.',
    'active-transfer': `The browser is still receiving bytes for ${target}. `
      + 'The extension queue slot has been released; monitor the browser download rather than retrying.',
    timeout: `The browser has not reported a terminal state for ${target}. `
      + 'The download may still be active; inspect chrome://downloads before retrying.',
    interrupted: `The browser interrupted the download of ${target}; inspect chrome://downloads.`
  };
  const error = new Error(messages[outcome]
    || `The browser download of ${target} did not expose a readable path; inspect chrome://downloads.`);
  error.downloadOutcome = outcome || 'unknown';
  return error;
}

async function settleBrowserDownloadOutcome(engine, downloadTask, error) {
  const outcome = error && error.downloadOutcome;
  if (!['complete-no-path', 'search-failed', 'pending-user', 'active-transfer', 'timeout'].includes(outcome)) {
    return false;
  }
  const complete = outcome === 'complete-no-path';
  const status = complete ? 'complete-no-path' : 'awaiting-browser';
  downloadTask.status = status;
  downloadTask.errorMessage = String(error.message || error);
  downloadTask.browserOutcome = outcome;
  await engine.updateDownloadIgnoreMissing(downloadTask.id, {
    status,
    errorMessage: downloadTask.errorMessage,
    browserOutcome: outcome
  });
  logNativeEvent('download-outcome', {
    downloadId: downloadTask.id,
    chromeDownloadId: downloadTask.chromeDownloadId || null,
    outcome
  });
  recordRunOutcome(downloadTask.pageUrl, downloadTask.canonicalKey,
    complete ? 'complete' : 'pending', outcome, downloadTask.url);
  noteRunSettled(downloadTask.pageUrl);
  if (complete) {
    await forgetDownloadKey(downloadTask.canonicalKey);
    if (downloadTask.assetKey) {
      await forgetDownloadKey(downloadTask.assetKey);
    }
  } else {
    await rememberDownloadKey(downloadTask.canonicalKey, 'pending');
    if (downloadTask.assetKey) {
      await rememberDownloadKey(downloadTask.assetKey, 'pending');
    }
  }
  safeSendMessage({
    action: complete ? 'downloadComplete' : 'downloadPending',
    downloadId: downloadTask.id,
    savedPath: null,
    outcome,
    error: downloadTask.errorMessage
  });
  return true;
}

const contentHashesInFlight = new Set();


const PENDING_USER_GRACE_MS = 120000;
const contentHashCompletions = new Map();

async function hashBlob(blob) {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}








const CONTENT_HASH_LIMIT = 20000;


const CONTENT_HASH_TRIM_BATCH = 500;
const RECEIPT_VERIFICATION_CACHE_LIMIT = 1000;




let contentHashWriteChain = Promise.resolve();

async function findContentHash(hash) {
  return downloadEngine.storage.findHash(hash);
}

async function rememberContentHash(hash, filename, savedPath, verified = false) {
  const write = () => downloadEngine.storage.rememberHash(hash, filename, savedPath, verified);
  const chained = contentHashWriteChain.then(write, write);
  contentHashWriteChain = chained.catch(() => {});
  return chained;
}

function safeSendMessage(message) {
  try {
    chrome.runtime.sendMessage(message).catch(() => {});
  } catch (error) {

  }
  if (message && (message.action === 'downloadComplete' || message.action === 'downloadFailed')) {
    notifyOutcome(message).catch(() => {});
  }
}






let surfaceDispatch = (action, payload) =>
  new Promise((resolve) => handleMessage({ action, ...payload }, {}, resolve));



function setSurfaceDispatch(fn) {
  surfaceDispatch = fn;
}

const CONTEXT_MENUS = [
  { id: 'amd-download', title: 'Download with Ablierated', contexts: ['video', 'link', 'selection'] },
  { id: 'amd-related', title: 'Download related videos', contexts: ['link', 'page'] },
  { id: 'amd-widepipe', title: 'Send to widepipe', contexts: ['video', 'link', 'page'] }
];



function contextMenuTarget(info) {
  const selection = String((info && info.selectionText) || '').trim();
  if (/^https?:\/\//i.test(selection)) return selection;
  return (info && (info.linkUrl || info.srcUrl || info.pageUrl)) || '';
}

function contextMenuAction(menuItemId) {
  if (menuItemId === 'amd-related') return 'contextRelated';
  if (menuItemId === 'amd-widepipe') return 'contextWidepipe';
  return 'contextDownload';
}

async function onContextMenuClicked(info, tab) {
  const url = contextMenuTarget(info);
  if (!url) return;
  await surfaceDispatch(contextMenuAction(info.menuItemId), {
    url,
    pageUrl: (info && info.pageUrl) || null,
    tabId: tab ? tab.id : null
  });
}

function installContextMenus(api) {


  api.onClicked.addListener(onContextMenuClicked);
  api.removeAll(() => {
    for (const item of CONTEXT_MENUS) api.create(item);
  });
}

async function openSidePanel() {
  if (!chrome.sidePanel || !chrome.sidePanel.open) return false;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.windowId === undefined) return false;
  await chrome.sidePanel.open({ windowId: tab.windowId });
  return true;
}

async function toggleSnifferSetting() {
  const settings = await chrome.storage.local.get('autoDownloadEnabled');
  const enabled = settings.autoDownloadEnabled === false;
  await chrome.storage.local.set({ autoDownloadEnabled: enabled });
  return enabled;
}




async function pauseOrResumeAll() {
  const active = await downloadEngine.getActiveDownloads();
  const running = active.filter(job => job.status === 'downloading' || job.status === 'pending');
  const paused = active.filter(job => job.status === 'paused');
  if (running.length > 0 || paused.length === 0) {
    for (const job of running) await downloadEngine.pauseDownload(job.id);
    return { state: 'paused', count: running.length };
  }
  for (const job of paused) await downloadEngine.resumeDownload(job.id);
  return { state: 'resumed', count: paused.length };
}

async function handleCommand(command) {
  switch (command) {
    case 'toggle-sniffer': {
      await toggleSnifferSetting();
      break;
    }
    case 'download-best': {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab) break;
      const media = getDetectedMediaForTab(tab.id);
      const best = Array.isArray(media) ? media[0] : null;
      if (best && best.url) {
        await surfaceDispatch('download', {
          downloadOptions: { url: best.url, pageUrl: best.pageUrl || tab.url || null },
          tabId: tab.id
        });
      }
      break;
    }
    case 'pause-resume-all': {
      await pauseOrResumeAll();
      break;
    }
    default:
      break;
  }
}

function omniboxUrl(text) {
  const value = String(text || '').trim();
  return /^https?:\/\//i.test(value) ? value : '';
}



function flattenScanLinks(result) {
  const out = [];
  const pages = result && Array.isArray(result.pages) ? result.pages : [];
  for (const page of pages) {
    for (const url of [...(page.hls_streams || []), ...(page.video_sources || [])]) {
      out.push({ url, title: page.site || '' });
    }
  }
  return out;
}

async function handleOmniboxInput(text) {
  const url = omniboxUrl(text);
  if (!url) {
    return [{ content: 'amd <url>', description: 'Type a page URL after "amd" to scan it for media' }];
  }
  let items = [];
  try {
    const result = await surfaceDispatch('scanLinks', { url, maxLinks: 8 });
    items = flattenScanLinks(result).slice(0, 8);
  } catch (error) {
    items = [];
  }
  if (items.length === 0) {
    return [{ content: url, description: `Download the best media from ${url}` }];
  }
  return items.map(item => ({
    content: item.url,
    description: item.title ? `${item.title} — ${item.url}` : item.url
  }));
}

async function handleOmniboxEnter(text) {
  const url = omniboxUrl(text) || String(text || '').trim();
  if (!url) return;
  const suggestions = await handleOmniboxInput(url);
  const top = suggestions[0];
  const target = top && /^https?:\/\//i.test(top.content) ? top.content : url;
  await surfaceDispatch('download', {
    downloadOptions: { url: target, pageUrl: url },
    tabId: null
  });
}




const POPUP_VISIBLE_GRACE_MS = 10 * 1000;
let lastPopupSeenAt = 0;

function markPopupVisible() {
  lastPopupSeenAt = Date.now();
}

async function notifyOutcome(message) {
  if (!chrome.notifications || !chrome.notifications.create) return false;
  const settings = await chrome.storage.local.get('notificationsEnabled');
  if (settings.notificationsEnabled === false) return false;
  if (Date.now() - lastPopupSeenAt < POPUP_VISIBLE_GRACE_MS) return false;
  const complete = message.action === 'downloadComplete';
  const detail = complete
    ? String(message.savedPath || '').split(/[\\/]/).pop() || 'Saved'
    : String(message.error || 'unknown error').slice(0, 120);
  const id = `amd-${complete ? 'done' : 'fail'}-${message.downloadId || Date.now()}`;
  return new Promise((resolve) => {
    chrome.notifications.create(id, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: complete ? 'Download finished' : 'Download failed',
      message: detail
    }, () => resolve(true));
  });
}





async function fetchWidepipeTargets() {
  try {
    const response = await nativeRequest({ action: 'widepipe-targets' }, 8000);
    if (!response || !response.success) return null;
    return response;
  } catch (error) {
    return null;
  }
}

function widepipeTargetFor(url, targets) {
  if (!url || !targets) return null;
  const host = hostFromUrl(url);
  if (!host) return null;
  const loopback = (targets.loopback || []).map(h => normalizeHost(h));
  const denied = (targets.deny || []).map(h => normalizeHost(h));
  if (denied.includes(host)) return null;
  const dev = (targets.dev || []).find(entry => normalizeHost(entry.host) === host);
  if (dev) return dev.name || host;
  if (loopback.includes(host)) return host;
  return null;
}




async function startWidepipeAcquire(request) {
  const manifestUrl = String(request.manifestUrl || '');
  if (!manifestUrl) throw new Error('acquireWithWidepipe requires manifestUrl');
  const headers = [];
  const settings = await chrome.storage.local.get(['widevineDevice']);
  if (request.pageUrl) {
    const merged = await mediaHeadersFor(manifestUrl, request.pageUrl).catch(() => ({}));
    for (const [name, value] of Object.entries(merged)) headers.push(`${name}: ${value}`);
  }
  const jobId = await sendNativeJob({
    action: 'widepipe-acquire',
    manifestUrl,
    target: request.target || null,
    pssh: request.pssh || null,
    licenceUrl: request.licenceUrl || null,
    device: settings.widevineDevice || '',
    dryRun: request.dryRun,
    headers
  }, async (event) => {
    safeSendMessage({ ...event, action: 'widepipeProgress', jobId });
    if (event.state === 'done') {
      const keys = new Map();
      for (const entry of event.keys || []) {
        if (entry && entry.kid && entry.key) {
          keys.set(String(entry.kid).toLowerCase(), hexToBytes(entry.key));
        }
      }
      await downloadEngine.addToQueue({
        url: manifestUrl,
        pageUrl: request.pageUrl || null,
        drmKeys: keys.size ? keys : null,
        fromSurface: 'widepipe',
        widepipeTarget: request.target || null
      }, {}).catch(() => null);
    }
  });
  return jobId;
}





















const KIND_CONTAINER_DATA = (typeof module !== 'undefined' && module.exports)
  ? require('../hub/hub/media-kinds.json')
  : {
    video: ['mp4', 'webm', 'm4v', 'mkv', 'mov', 'avi', 'flv', 'wmv', 'ts', 'm2ts', 'mts', 'ism', 'mss', 'm4s', 'm3u8', 'mpd'],
    image: ['jpg', 'jpeg', 'png', 'webp', 'avif', 'bmp', 'ico', 'svg', 'heic', 'heif', 'jxl', 'tiff', 'apng'],
    gif: ['gif', 'gifv'],
    audio: ['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac', 'mka']
  };
const KIND_CONTAINERS = Object.freeze({
  video: Object.freeze([...KIND_CONTAINER_DATA.video]),
  image: Object.freeze([...KIND_CONTAINER_DATA.image]),
  gif: Object.freeze([...KIND_CONTAINER_DATA.gif]),
  audio: Object.freeze([...KIND_CONTAINER_DATA.audio])
});




function suffixPattern(list) {
  const extensions = list.reduce((all, kind) => all.concat(KIND_CONTAINERS[kind]), []);
  return new RegExp('\\.(?:' + extensions.join('|') + ')$', 'i');
}

const KIND_EXTENSIONS = Object.freeze({
  video: suffixPattern(['video']),
  image: suffixPattern(['image']),
  gif: suffixPattern(['gif']),
  audio: suffixPattern(['audio'])
});




const KNOWN_MEDIA_EXTENSIONS = suffixPattern(['video', 'audio']);

const IMAGE_MEDIA_EXTENSIONS = suffixPattern(['image', 'gif']);


const MEDIA_EXTENSIONS = suffixPattern(['video', 'audio', 'gif', 'image']);


const MEDIA_NAME_EXTENSIONS = new RegExp(
  '^(?:' +
  ['video', 'audio', 'gif', 'image'].reduce((all, kind) => all.concat(KIND_CONTAINERS[kind]), []).join('|') +
  ')$'
);





function classifyMedia(item) {
  const mime = String((item && item.mimeType) || '').toLowerCase();
  const stream = String((item && item.streamType) || '').toLowerCase();
  let path = '';
  try {
    path = new URL(item.url).pathname;
  } catch (error) {
    path = String((item && item.url) || '');
  }
  let pagePath = '';
  try {
    pagePath = new URL(item.pageUrl || '').pathname;
  } catch (error) {
    pagePath = '';
  }
  const webpOnGifPage = /(?:^|\/)gifs?(?:\/|$)/i.test(pagePath) &&
    (mime === 'image/webp' || /\.webp$/i.test(path));
  if (mime === 'image/gif' || KIND_EXTENSIONS.gif.test(path) || webpOnGifPage) return 'gif';
  if (mime.startsWith('image/') || KIND_EXTENSIONS.image.test(path)) return 'image';
  if (mime.startsWith('audio/') || KIND_EXTENSIONS.audio.test(path)) return 'audio';
  if (mime.startsWith('video/') || stream === 'hls' || stream === 'dash' ||
      KIND_EXTENSIONS.video.test(path)) return 'video';
  return null;
}






function hasTypeClaim(item) {
  const raw = String((item && item.mimeType) || '').toLowerCase();
  if (!raw) {
    return false;
  }
  const claimed = raw.split(';')[0].trim();
  return claimed !== '' && claimed !== 'application/octet-stream';
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    KIND_CONTAINERS,
    KIND_EXTENSIONS,
    KNOWN_MEDIA_EXTENSIONS,
    IMAGE_MEDIA_EXTENSIONS,
    MEDIA_EXTENSIONS,
    MEDIA_NAME_EXTENSIONS,
    classifyMedia,
    hasTypeClaim
  };
}









const GENERIC_FILENAME_PATTERN = /^(downloaded_media|playlist|manifest|master|index|video|stream|media|output|out|file|track|hls|dash|chunk|seg|segment|frag|fragment|preview|trailer|sample|heatmap|thumb|thumbnail|poster|sprite|\d+|[0-9a-f]{8,}|\d{3,4}p|\d{3,4}x\d{3,4})$/i;



const WINDOWS_ILLEGAL_FINAL_CHARS = /[. ]+$/;
const WINDOWS_RESERVED_NAME = /^(CON|PRN|AUX|CLOCK\$|NUL|COM[0-9]|LPT[0-9])$/i;



const JUNK_LITERALS = /^(null|undefined|nan|empty\s*string|alt\s*=|n\/a|none|nil|void|nothing|no\s*title|missing|_tpl_)$/i;









const JUNK_PHRASES = /(your browser (does not|doesn'?t) support|does not support the video|cannot play (this|the) video|this browser does not support|html5? video is not supported|the video tag)|^(?:retry-)+item-[0-9a-f-]{16,}/i;


function isJunkName(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return true;
  return JUNK_LITERALS.test(raw) || JUNK_PHRASES.test(raw);
}



function tidyTitle(raw) {
  let t = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  t = t.replace(/\s*\(\s*[0-9a-f]{6,16}\s*\)\s*$/i, '');
  t = t.replace(/\s*\(\s*[0-9a-f]{6,16}\s*$/i, '');
  return t.trim();
}




function truncateTitle(cleaned, limit) {


  const chars = Array.from(cleaned);
  if (chars.length <= limit) {
    return cleaned;
  }
  const cut = chars.slice(0, limit).join('');
  const space = cut.lastIndexOf(' ');
  return (space > limit * 0.6 ? cut.slice(0, space) : cut).trim();
}

function sanitizeFilename(name) {
  if (isJunkName(name)) {
    return '';
  }
  let cleaned = String(name)






    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  cleaned = truncateTitle(cleaned, 100);


  cleaned = cleaned.replace(/\s*\([^()]*$/, '');
  cleaned = cleaned.replace(WINDOWS_ILLEGAL_FINAL_CHARS, '');
  if (WINDOWS_RESERVED_NAME.test(cleaned)) {
    cleaned += '_';
  }
  return cleaned || '';
}











function cdnVideoId(url) {
  let pathname = '';
  try { pathname = new URL(String(url || '')).pathname; } catch (error) { return null; }
  const patterns = [
    /\/xc\/[A-Za-z0-9]{2}\/([A-Za-z0-9_-]{4,64})(?:\/|$)/i,
    /\/media=hls4\/[A-Za-z0-9]{2}\/([A-Za-z0-9_-]{4,64})(?:\/|$)/i,
    /\/([A-Za-z0-9_-]{4,64})\/(?:heat-)?preview\//i,
    /\/([A-Za-z0-9_-]{4,64})\/trailer\//i
  ];
  for (const pattern of patterns) {
    const match = pathname.match(pattern);
    if (match) return match[1];
  }
  return null;
}

function deriveVideoId(url, pageUrl) {
  const candidates = [url, pageUrl].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const params = new URL(candidate).searchParams;
      for (const key of ['viewkey', 'videoid', 'video_id', 'gif', 'id']) {
        const found = params.get(key);
        if (found && /^[A-Za-z0-9_-]{3,}$/.test(found)) {

          return { id: found, fromPage: candidate === pageUrl, fromLeaf: true };
        }
      }
    } catch (error) {

    }
  }
  const cdnId = cdnVideoId(url);
  if (cdnId) return { id: cdnId, fromPage: false, fromLeaf: true };
  for (const candidate of candidates) {
    try {
      const segments = new URL(candidate).pathname.split('/').filter(Boolean);
      for (let i = segments.length - 1; i >= 0; i--) {
        const segment = segments[i].replace(/\.[a-z0-9]{1,5}$/i, '');


        if (/^\d{3,}$/.test(segment) || /^[0-9a-f]{8,}$/i.test(segment) || /^[a-z]{8,}$/.test(segment)) {






          return { id: segment, fromPage: candidate === pageUrl, fromLeaf: i === segments.length - 1 };
        }
      }
    } catch (error) {

    }
  }
  return null;
}



function composeTitleWithId(title, videoId) {
  const base = sanitizeFilename(title || '').slice(0, 90);
  const cleanId = videoId ? sanitizeFilename(String(videoId)).slice(0, 40) : '';
  if (!base || base === 'downloaded_media' || GENERIC_FILENAME_PATTERN.test(base)) {
    return cleanId || null;
  }
  return base.replace(/[. ]+$/, '');
}



function deriveSiteName(url) {
  try {
    const host = mediaHosts().hostFromUrl(url);


    if (/^[\d.]+$/.test(host) || host.startsWith('[')) {
      return host;
    }
    const parts = host.split('.').filter(Boolean);
    if (parts.length === 0) {
      return '';
    }
    let label = parts[0];
    if (parts.length >= 2) {

      const twoPart = /^(co|com|org|net|gov|ac|edu)\.[a-z]{2}$/i.test(parts.slice(-2).join('.'));
      const index = twoPart && parts.length >= 3 ? parts.length - 3 : parts.length - 2;
      label = parts[index] || parts[0];
    }





    return String(label).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').trim().slice(0, 40);
  } catch (error) {
    return '';
  }
}



function mediaKinds() {
  if (typeof module !== 'undefined' && module.exports) {
    const kinds = require('./media-kinds.js');
    return {
      knownMediaExtensions: kinds.KNOWN_MEDIA_EXTENSIONS,
      imageMediaExtensions: kinds.IMAGE_MEDIA_EXTENSIONS,
      mediaNameExtensions: kinds.MEDIA_NAME_EXTENSIONS
    };
  }
  return {
    knownMediaExtensions: KNOWN_MEDIA_EXTENSIONS,
    imageMediaExtensions: IMAGE_MEDIA_EXTENSIONS,
    mediaNameExtensions: MEDIA_NAME_EXTENSIONS
  };
}
function mediaHosts() {
  return (typeof module !== 'undefined' && module.exports)
    ? require('./host-normalizer.js')
    : { normalizeHost, hostFromUrl };
}
function deriveExtension(urlOrName) {
  const text = String(urlOrName || '').trim();
  if (!text) {
    return '';
  }


  let path = text;
  try {
    path = new URL(text).pathname;
  } catch (error) {

    path = text.split('#')[0].split('?')[0];
  }
  const match = path.match(/\.([a-z0-9]{2,5})$/i);
  const ext = match ? match[1].toLowerCase() : '';


  return mediaKinds().mediaNameExtensions.test(ext) ? ext : '';
}




function extensionFromContentType(contentType) {
  const ext = EXTENSION_BY_CONTENT_TYPE[String(contentType || '').split(';')[0].trim().toLowerCase()];
  return ext ? ext.replace(/^\./, '') : '';
}

function contentTypeNoun(contentType) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (/^video\//.test(type)) return 'video';
  if (/^audio\//.test(type)) return 'audio';
  if (/^image\//.test(type)) return 'photo';
  if (/mpegurl|dash\+xml/i.test(type)) return 'stream';
  return 'media';
}





function resolveItemTitle(sources, index) {
  const i = Number.isFinite(index) ? Math.max(0, Math.floor(index)) : 0;
  const s = sources || {};
  const pageTitle = String(s.pageTitle || '').trim();
  const contentType = String(s.contentType || '').trim();
  const candidates = [s.figcaption, s.figure, s.alt, s.ariaLabel, s.datasetName, s.jsonLdName, s.nextDataAlt, s.contentDispositionName, s.title, pageTitle ? `${pageTitle}_${i + 1}` : null, contentType ? contentTypeNoun(contentType) : null, `item_${i + 1}`];
  for (const candidate of candidates) {
    const cleaned = sanitizeFilename(tidyTitle(candidate));
    if (cleaned && !GENERIC_FILENAME_PATTERN.test(cleaned)) return cleaned;
  }
  return `item_${i + 1}`;
}

function cleanChaseTitle(value) {
  const cleaned = sanitizeFilename(tidyTitle(value));
  return cleaned && !GENERIC_FILENAME_PATTERN.test(cleaned) ? cleaned : '';
}




function chaseTitleCandidate(media, pageMetadata, pageUrl) {
  const item = media || {};
  const page = pageMetadata || {};
  const metadata = { ...page, ...(item.metadata || {}) };
  const shared = new Set([page.title, page.ogTitle]
    .map(value => cleanChaseTitle(value).toLowerCase()).filter(Boolean));
  const sources = [
    metadata.figcaption, metadata.figure, metadata.alt, metadata.ariaLabel,
    metadata.datasetName, metadata.jsonLdName, metadata.nextDataAlt,
    item.contentDispositionName || metadata.contentDispositionName,
    item.itemTitle, item.title
  ];
  let specific = '';
  for (const source of sources) {
    const cleaned = cleanChaseTitle(source);
    if (!cleaned || shared.has(cleaned.toLowerCase())) continue;
    specific = cleaned;
    break;
  }
  const slug = cleanChaseTitle(slugTitleFromUrl(pageUrl));
  const title = specific || slug || cleanChaseTitle(page.ogTitle) || cleanChaseTitle(page.title) || null;
  return {
    title,
    specific: Boolean(specific || slug),
    sharedFallbackTitle: page.title || page.ogTitle || null,
    metadata
  };
}




function chaseCollisionSuffix(state, candidate, key) {
  const titles = state && state.titles instanceof Map ? state.titles : new Map();
  if (state && !(state.titles instanceof Map)) state.titles = titles;
  const base = cleanChaseTitle(candidate && candidate.title) || 'item';
  const prior = titles.get(base);
  const suffix = !candidate || !candidate.specific || Boolean(prior && prior !== key);
  if (!prior) titles.set(base, key);
  return suffix;
}















const SMART_NAMING_DEFAULT_RULE = Object.freeze({ id: 'default', template: null, max_length: 0, directory: null, selector: null, force_doc_title: false, replace: [] });





function smartTomlStripComment(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && c === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === '#') return line.slice(0, i);
  }
  return line;
}

function smartTomlState(text) {
  let quote = null;
  let escaped = false;
  let square = 0;
  let curly = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && c === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === '[') square++;
    else if (c === ']') square--;
    else if (c === '{') curly++;
    else if (c === '}') curly--;
  }
  return { quote, square, curly };
}

function smartTomlLogicalLines(text) {
  const lines = [];
  let buffer = '';
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = smartTomlStripComment(raw).trim();
    if (!line && !buffer) continue;
    buffer += `${buffer ? ' ' : ''}${line}`;
    const state = smartTomlState(buffer);
    if (!state.quote && state.square === 0 && state.curly === 0) {
      lines.push(buffer);
      buffer = '';
    }
  }
  if (buffer) lines.push(buffer);
  return lines;
}

function smartTomlSplitOutside(text) {
  const parts = [];
  let start = 0;
  let quote = null;
  let escaped = false;
  let square = 0;
  let curly = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && c === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === '[') square++;
    else if (c === ']') square--;
    else if (c === '{') curly++;
    else if (c === '}') curly--;
    else if (c === ',' && square === 0 && curly === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map(part => part.trim()).filter(Boolean);
}

function smartTomlValue(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const first = text[0];
  const last = text[text.length - 1];
  if (first === "'" && last === "'") return text.slice(1, -1);
  if (first === '"' && last === '"') {
    try { return JSON.parse(text); } catch (error) { return text.slice(1, -1); }
  }
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
  if (first === '[' && last === ']') {
    return smartTomlSplitOutside(text.slice(1, -1)).map(part => smartTomlValue(part));
  }
  if (first === '{' && last === '}') {
    const object = {};
    for (const part of smartTomlSplitOutside(text.slice(1, -1))) {
      const match = part.match(/^([A-Za-z0-9_-]+)\s*=\s*([\s\S]+)$/);
      if (match) object[match[1]] = smartTomlValue(match[2]);
    }
    return object;
  }
  return text;
}

function parseSmartNamingToml(text) {
  const defaults = {};
  const rules = [];
  let current = null;
  for (const line of smartTomlLogicalLines(text)) {
    const trimmed = line.trim();
    if (trimmed === '[[rule]]') {
      current = {};
      rules.push(current);
      continue;
    }
    const match = trimmed.match(/^([A-Za-z0-9_-]+)\s*=\s*([\s\S]+)$/);
    if (!match) continue;
    const key = match[1];
    const value = smartTomlValue(match[2]);
    if (key === 'rule' && Array.isArray(value)) {
      rules.push(...value);
      current = null;
      continue;
    }
    const target = current || defaults;
    target[key] = value;
  }
  return { default_: defaults, rules };
}

function smartRulesFromConfig(raw) {


  let value = raw;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return [];
    try {
      value = JSON.parse(text);
    } catch (error) {
      value = parseSmartNamingToml(text);
    }
  }


  if (value && !Array.isArray(value) && Array.isArray(value.rules)) {
    const defaults = value.default_ && typeof value.default_ === 'object' ? value.default_ : {};
    const specific = value.rules.filter(rule => rule && typeof rule === 'object');
    value = specific.map(rule => ({
      ...defaults,
      ...rule,
      max_length: rule.max_length || defaults.max_length || 0,
      template: rule.template || defaults.template || null
    }));
    if (defaults.template || defaults.max_length) value.push({ ...defaults, url: null });
  }
  if (!Array.isArray(value)) return [];
  return value
    .filter(rule => rule && typeof rule === 'object')
    .map((rule, index) => ({
      id: String(rule.id || `rule-${index}`),
      url: rule.url ? String(rule.url) : null,
      template: rule.template ? String(rule.template) : null,


      max_length: Number(rule.max_length || rule.maxLength || 0) || 0,

      directory: rule.directory || rule.subdir ? String(rule.directory || rule.subdir) : null,
      selector: rule.selector ? String(rule.selector) : null,
      force_doc_title: rule.force_doc_title === true,
      replace: Array.isArray(rule.replace)
        ? rule.replace
          .filter(item => item && (typeof item.from === 'string' || item.from instanceof RegExp))
          .map(item => ({ from: item.from, to: String(item.to ?? '') }))
        : []
    }));
}

function smartRuleMatchesUrl(rule, url) {
  if (!rule || !rule.url) {
    return true;
  }
  const needle = String(rule.url).toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!needle) {
    return true;
  }
  const slash = needle.indexOf('/');
  const hostNeedle = (slash >= 0 ? needle.slice(0, slash) : needle).replace(/^\./, '');
  const pathNeedle = slash >= 0 ? needle.slice(slash) : '';
  if (!hostNeedle) return false;
  let parsed;
  try {
    parsed = new URL(String(url || '').toLowerCase());
  } catch (error) {
    return false;
  }
  const host = parsed.host;



  if (host !== hostNeedle && !host.endsWith(`.${hostNeedle}`)) return false;
  if (!pathNeedle) return true;
  const path = parsed.pathname;
  return path === pathNeedle || path.startsWith(
    pathNeedle.endsWith('/') ? pathNeedle : `${pathNeedle}/`);
}

function matchSmartRule(rules, url) {
  const list = Array.isArray(rules) ? rules : [];
  for (const rule of list) {
    if (smartRuleMatchesUrl(rule, url)) {
      return rule;
    }
  }
  return null;
}

function applySmartMaxLength(name, maxLength) {

  const cap = Number(maxLength) || 0;
  const raw = String(name || '');
  if (!cap || raw.length <= cap) {
    return raw;
  }
  const match = /^(.*?)(\.[A-Za-z0-9]{1,5})$/.exec(raw);
  if (!match) {
    return raw.slice(0, cap).replace(/[ .]+$/, '');
  }
  const ext = match[2];
  const keep = Math.max(1, cap - ext.length);
  return `${match[1].slice(0, keep).replace(/[ .]+$/, '')}${ext}`;
}




function sanitizeSmartName(name) {
  let value = String(name || '').trim().normalize('NFC');
  value = value
    .replace(/^\.+/gu, '')
    .replace(/[^\p{L}\p{N}\p{M}\-\s_.]/gu, '')
    .replace(/-+/gu, '-')
    .replace(/\s+/gu, ' ')
    .replace(/^(\s|-)+/gu, '')
    .substring(0, 190)
    .replace(/(\s|-)+$/gu, '');
  return value || 'no-name';
}

function applySmartReplacements(name, replacements) {
  let result = String(name || '');
  for (const replacement of Array.isArray(replacements) ? replacements : []) {
    if (!replacement || typeof replacement.from === 'undefined') continue;
    const to = String(replacement.to ?? '');
    let from = replacement.from;
    if (from instanceof RegExp) {
      if (!from.global) from = new RegExp(from.source, `${from.flags}g`);
    } else {
      try {


        from = new RegExp(String(from), 'gi');
      } catch (error) {
        from = String(from);
      }
    }
    result = result.replaceAll(from, to);
  }
  return result;
}

function smartDirectoryFor(rules, fields) {



  const rule = matchSmartRule(rules, (fields && (fields.pageUrl || fields.url)) || '');
  if (!rule || !rule.directory) {
    return null;
  }
  const values = {
    site: (fields && fields.site) || deriveSiteName((fields && (fields.pageUrl || fields.url)) || ''),
    date: new Date().toISOString().slice(0, 7),
    title: (fields && fields.title) || ''
  };
  const expanded = String(rule.directory)
    .replace(/\{([a-z]+)\}/gi, (whole, key) => {
      const value = values[String(key).toLowerCase()];
      return value ? sanitizeFilename(String(value)) : '';
    })



    .split(/[\\/]+/)
    .map(segment => segment.trim())
    .filter(segment => segment && segment !== '.' && segment !== '..')
    .join('/')
    .trim();
  return expanded || null;
}




function withSmartDirectory(filename, directory) {
  const raw = String(filename || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const dir = String(directory || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!dir) return raw;
  if (!raw || raw === dir || raw.startsWith(`${dir}/`)) return raw || dir;
  return `${dir}/${raw}`;
}

function expandFilenameTemplate(template, fields) {
  const raw = String(template || '').trim();
  if (!raw) {
    return null;
  }
  const today = new Date().toISOString().slice(0, 10);
  const derivedSite = fields.site || deriveSiteName(fields.pageUrl || fields.url || '');
  const values = {
    title: fields.title || '',
    id: fields.id || '',
    site: derivedSite,

    hostname: derivedSite,


    selector: fields.selector || '',
    ext: fields.ext || 'mp4',
    date: today,
    quality: fields.quality || '',
    page: fields.page || ''
  };


  const normalized = raw.replace(/%([A-Za-z_]+)(?![A-Za-z0-9_])/g, '{$1}');
  let expanded = normalized.replace(/\{([a-z]+)\}/gi, (whole, name) => {
    const key = String(name).toLowerCase();
    if (!(key in values)) {
      return whole;
    }


    const value = String(values[key]).trim();
    return value ? sanitizeFilename(value) : '';
  })

    .replace(/\[\s*\]|\(\s*\)/g, '')
    .replace(/\s*-\s*(?=-|$)/g, '')
    .replace(/[\\/]+/g, '-')
    .replace(/\s+([.])/g, '$1')
    .replace(/\.{2,}/g, '.')
    .replace(/[\s.]+$/, '')
    .trim();
  return expanded || null;
}


function pathParts(url) {
  try {

    const segments = new URL(String(url || ''), 'https://local.invalid').pathname.split('/').filter(Boolean);
    return {
      file: segments.length > 0 ? decodeURIComponent(segments[segments.length - 1]) : '',
      parent: segments.length > 1 ? decodeURIComponent(segments[segments.length - 2]) : ''
    };
  } catch (error) {
    return { file: '', parent: '' };
  }
}

function buildDownloadFilename(fields) {



  const rules = Array.isArray(fields.smartRules) ? fields.smartRules : null;
  const rule = rules ? matchSmartRule(rules, fields.pageUrl || fields.url) : null;
  const base = buildDownloadFilenameBase(
    rule ? { ...fields, template: rule.template || fields.template } : fields
  );
  const cap = (rule && rule.max_length) || fields.maxLength;
  const prepared = rule ? sanitizeSmartName(base) : base;
  const capped = applySmartMaxLength(prepared, cap);
  const replaced = rule ? applySmartReplacements(capped, rule.replace) : capped;
  const cleaned = rule ? sanitizeSmartName(replaced) : replaced;
  return applySmartMaxLength(cleaned, cap);
}

function buildDownloadFilenameBase(fields) {




  const resolvedTitle = fields.sources
    ? resolveItemTitle(fields.sources, fields.index)
    : fields.title;
  const template = fields.template;
  if (template) {
    const expanded = expandFilenameTemplate(template, { ...fields, title: resolvedTitle });
    if (expanded) {
      return expanded;
    }
  }














  const parts = pathParts(fields.url);
  const idString = String(fields.id || '');
  let sharedDirectory = false;
  if (idString && fields.url) {
    try {
      const directories = new URL(fields.url).pathname
        .split('/')
        .filter(Boolean)
        .slice(0, -1)
        .map(segment => decodeURIComponent(segment));
      sharedDirectory = directories.includes(idString);
    } catch (error) {

    }
  }
  const coarseId = sharedDirectory || !fields.id || /^\d{1,6}$/.test(idString);
  let identity = fields.id;
  if (coarseId && fields.url) {
    const stem = parts.file
      .replace(/\.[a-z0-9]{1,5}$/i, '')
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '');

    identity = sharedDirectory && stem.length >= 3
      ? `${stem.slice(0, 6)}-${shortUrlHash(fields.url)}`
      : shortUrlHash(fields.url);
  }
  const base = composeTitleWithId(resolvedTitle, fields.id);
  if (base) {


    const genericBase = base === 'downloaded_media';
    const wantsSuffix = fields.uniqueSuffix || genericBase || isImageMedia({ url: fields.url || '' });
    if (wantsSuffix && identity && (genericBase || base !== String(identity))) {
      const suffix = sanitizeFilename(String(identity)).slice(0, 12);
      if (suffix) {
        return `${base} [${suffix}]`;
      }
    }
    return base;
  }
  let fallback = sanitizeFilename(fields.fallback || 'downloaded_media');


  if (!fallback) {
    fallback = fields.url ? `downloaded_media [${shortUrlHash(fields.url)}]` : 'downloaded_media';
  }


  if (fallback === 'downloaded_media' && fields.url) {
    return `${fallback} [${shortUrlHash(fields.url)}]`;
  }
  return fallback;
}


function stripSiteSuffix(title, pageUrl) {
  const raw = String(title || '').trim();
  if (!raw) {
    return null;
  }
  let label = '';
  try {
    label = mediaHosts().hostFromUrl(pageUrl).split('.')[0];
  } catch (error) {

  }



  const match = raw.match(/^(.*?)\s+[-|—–·]\s+([^-|—–·]+)$/);
  if (match && label) {
    const tail = match[2].trim().toLowerCase().replace(/\s+/g, '');
    if (tail === label || tail.startsWith(label) || label.startsWith(tail)) {
      return match[1].trim() || null;
    }
  }
  const hostTail = label ? ` - ${label}`.toLowerCase() : '';
  if (hostTail && raw.toLowerCase().endsWith(hostTail)) {
    return raw.slice(0, raw.length - hostTail.length).trim() || null;
  }
  return raw;
}
function filenameFromUrl(url) {
  try {
    const pathname = new URL(url).pathname;
    const raw = decodeURIComponent(pathname.split('/').pop() || '');





    const cleaned = raw.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 120);
    if (cleaned && /\.[a-z0-9]{2,5}$/i.test(cleaned)) {
      return cleaned;
    }
  } catch (error) {

  }
  return 'downloaded_media';
}










const GENERIC_SLUG_WORDS = /^(videos?|watch|post|posts|item|items|index|home|page|p|media|download|gallery|galleries|embed|share|view)$/i;
const SLUG_ACRONYM = /^(vr|ar|hd|fhd|uhd|4k|8k|pmv|xxx|ts|pov|bbw)$/i;
function slugTitleFromUrl(url) {
  let raw = '';
  try {

    const segments = new URL(String(url || ''), 'https://local.invalid').pathname.split('/').filter(Boolean);
    raw = decodeURIComponent(segments[segments.length - 1] || '');
  } catch (error) {
    return '';
  }

  raw = raw.replace(/\.[a-z0-9]{2,5}$/i, '');


  raw = raw.replace(/[-_]+\d{3,}$/, '');
  raw = raw
    .replace(/[-_+]+/g, ' ')
    .replace(/[^A-Za-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (raw.length < 3 || /^\d+$/.test(raw) || GENERIC_SLUG_WORDS.test(raw)) {
    return '';
  }
  const titled = raw.split(' ').map((word) => (
    SLUG_ACRONYM.test(word) ? word.toLowerCase() : word.charAt(0).toUpperCase() + word.slice(1)
  )).join(' ');
  return titled.slice(0, 80);
}










function ytDlpManifestTemplate(pageUrl, pageTitle, targetUrl) {
  const supplied = String(pageTitle || '').trim();
  const described = stripSiteSuffix(supplied, pageUrl) || supplied;
  let title = sanitizeFilename(tidyTitle(described));
  if (!title) title = sanitizeFilename(tidyTitle(slugTitleFromUrl(pageUrl || '')));
  if (!title || /^_TPL_$/i.test(title)) return null;


  const id = shortUrlHash(targetUrl || pageUrl);
  return `${title.replace(/%/g, '_')} [${id}].%(ext)s`;
}

function previewOwnerUrl(mediaUrl, pageUrl) {
  let origin = '';
  try {
    origin = new URL(String(pageUrl || '')).origin;
  } catch (error) {
    return '';
  }
  if (!origin || origin === 'null') {
    return '';
  }
  let id = '';
  try {
    const match = new URL(String(mediaUrl || '')).pathname.match(/\/([A-Za-z0-9]{4,12})\/(?:heat-)?preview\//);
    id = match ? match[1] : '';
  } catch (error) {
    return '';
  }
  return id ? `${origin}/videos/${id}` : '';
}






const SEXCOM_MASTER_URL = /^https?:\/\/videos2\.sex\.com\/([^/]+)\/(video[^/]*)\.m3u8(?:\?[^#]*)?$/i;

async function sexComReachableMaster(url, referer) {
  const current = String(url || '');
  if (!SEXCOM_MASTER_URL.test(current)) {
    return current;
  }
  const other = current.replace('://videos2.', '://premium-videos2.');
  const answers = async (candidate) => {
    try {
      const response = await fetchWithTimeout(candidate, {
        method: 'GET',
        headers: {
          Range: 'bytes=0-0',
          ...(referer ? { Referer: referer } : {})
        }
      }, 8000);
      return Boolean(response && (response.ok || response.status === 206 || response.status === 200));
    } catch (error) {
      return false;
    }
  };
  if (await answers(current)) {
    return current;
  }
  return (await answers(other)) ? other : current;
}



const GENERATED_TITLE_PATTERN = /^item_\d+(?:\s*\[[^\]]+\])?$/i;

function pickBaseFilename(candidateFilename, title, pageUrl) {



  const rawCandidate = String(candidateFilename || '').replace(/\\/g, '/');
  const slash = rawCandidate.lastIndexOf('/');
  const directory = slash >= 0 && !/^[A-Za-z]:\//.test(rawCandidate) && !rawCandidate.startsWith('/')
    ? rawCandidate.slice(0, slash + 1)
    : '';
  const leafCandidate = directory ? rawCandidate.slice(directory.length) : rawCandidate;
  const base = leafCandidate.replace(/\.[a-z0-9]{1,5}$/i, '');
  const cleanTitle = sanitizeFilename(title || '').slice(0, 90);
  let chosen;
  if (cleanTitle && cleanTitle !== 'downloaded_media' &&
      !GENERIC_FILENAME_PATTERN.test(cleanTitle) &&
      !GENERATED_TITLE_PATTERN.test(cleanTitle)) {
    chosen = cleanTitle;
  } else if (base && !GENERIC_FILENAME_PATTERN.test(base)) {
    chosen = base;
  } else {




    chosen = slugTitleFromUrl(pageUrl || '') || 'downloaded_media';
  }
  return `${directory}${chosen.replace(/[. ]+$/, '') || 'downloaded_media'}`;
}






function assetRegistryKey(site, videoId) {
  if (!site || !videoId) {
    return null;
  }
  return 'v2:' + site + ':' + videoId;
}





function galleryAssetNeedsSuffix(downloadOptions, canonicalKey, assetKey) {
  if (!assetKey) {
    return false;
  }
  if (downloadOptions.kind === 'gif' || isImageMedia({ url: canonicalKey })) {
    return true;
  }


  return !downloadOptions.title;
}


function looksLikePageUrl(url) {
  let path = '';
  try {
    path = new URL(url).pathname;
  } catch {
    return false;
  }
  if (mediaKinds().knownMediaExtensions.test(path)) {
    return false;
  }

  if (/^\/stream\//i.test(path)) {
    return false;
  }
  return !/\.[a-z0-9]{2,5}$/i.test(path);
}
const EXTENSION_BY_CONTENT_TYPE = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/x-matroska': '.mkv',
  'video/quicktime': '.mov',
  'video/mp2t': '.ts',
  'video/x-msvideo': '.avi',
  'video/x-flv': '.flv',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/wav': '.wav',




  'image/webp': '.webp',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'application/vnd.apple.mpegurl': '.m3u8',
  'application/x-mpegurl': '.m3u8',
  'application/dash+xml': '.mpd'
};






function isMediaContentType(contentType) {
  const type = (contentType || '').split(';')[0].trim().toLowerCase();
  if (!type) {

    return true;
  }



  if (/^(application|text)\/xml$/i.test(type)) {
    return true;
  }
  return !/^(text\/|application\/(json|javascript|xml))/i.test(type);
}



const MEDIA_SIGNATURES = [
  { name: 'mp4', offset: 4, bytes: [0x66, 0x74, 0x79, 0x70] },
  { name: 'matroska', offset: 0, bytes: [0x1a, 0x45, 0xdf, 0xa3] },
  { name: 'ogg', offset: 0, bytes: [0x4f, 0x67, 0x67, 0x53] },
  { name: 'flv', offset: 0, bytes: [0x46, 0x4c, 0x56] },
  { name: 'asf', offset: 0, bytes: [0x30, 0x26, 0xb2, 0x75] },
  { name: 'mpeg-ps', offset: 0, bytes: [0x00, 0x00, 0x01, 0xba] },
  { name: 'mpeg-ts', offset: 0, bytes: [0x47] },


  { name: 'jpeg', offset: 0, bytes: [0xff, 0xd8, 0xff] },
  { name: 'png', offset: 0, bytes: [0x89, 0x50, 0x4e, 0x47] },

  { name: 'mp3', offset: 0, bytes: [0xff, 0xfb] },
  { name: 'mp3', offset: 0, bytes: [0xff, 0xfa] },
  { name: 'mp3', offset: 0, bytes: [0xff, 0xf3] },
  { name: 'mp3', offset: 0, bytes: [0xff, 0xf2] },
  { name: 'flac', offset: 0, bytes: [0x66, 0x4c, 0x61, 0x43] },
  { name: 'adts', offset: 0, bytes: [0xff, 0xf1] },
];


function looksLikeMediaPayload(bytes, { allowGif = false } = {}) {
  if (!bytes || bytes.byteLength === 0) {
    return false;
  }
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);

  const head = new TextDecoder().decode(view.subarray(0, 512));
  if (head.startsWith('#EXTM3U')) {
    return true;
  }





  if (/^[^<]*<(?:\?xml[\s\S]{0,200}?<)?MPD[\s>]/i.test(head)) {
    return true;
  }

  let i = 0;
  while (i < view.length && (view[i] === 9 || view[i] === 10 || view[i] === 13 || view[i] === 32)) {
    i++;
  }
  const first = view[i];
  if (first === 0x7b || first === 0x3c || first === 0x5b) {
    return false;
  }


  if (view.length >= 4 && view[0] === 0x47 && view[1] === 0x49 && view[2] === 0x46) {
    return allowGif;
  }

  if (view[0] === 0x47) {
    return view.length >= 189 && view[188] === 0x47;
  }

  if (view.length >= 12 && view[0] === 0x52 && view[1] === 0x49 && view[2] === 0x46 && view[3] === 0x46) {
    return true;
  }

  if (view.length >= 3 && view[0] === 0x49 && view[1] === 0x44 && view[2] === 0x33) {
    return true;
  }
  return MEDIA_SIGNATURES.some(({ offset, bytes: sig }) => {
    if (view.length < offset + sig.length) {
      return false;
    }
    return sig.every((byte, n) => view[offset + n] === byte);
  });
}







function sniffContainer(bytes) {
  if (!bytes || bytes.byteLength === 0) {
    return null;
  }
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);


  if (view.length >= 189 && view[0] === 0x47 && view[188] === 0x47) {
    return 'mpegts';
  }
  if (view.length >= 4 && view[0] === 0x1a && view[1] === 0x45 && view[2] === 0xdf && view[3] === 0xa3) {
    return 'matroska';
  }
  let offset = 0;
  let sawFtyp = false;
  let sawMoov = false;
  let sawMoof = false;
  let sawStyp = false;
  for (let box = 0; box < 64 && offset + 8 <= view.length; box++) {
    const size = ((view[offset] << 24) | (view[offset + 1] << 16) | (view[offset + 2] << 8) | view[offset + 3]) >>> 0;
    const type = String.fromCharCode(view[offset + 4], view[offset + 5], view[offset + 6], view[offset + 7]);
    if (!/^[A-Za-z][A-Za-z0-9 ]{3}$/.test(type)) {
      break;
    }
    if (type === 'ftyp') sawFtyp = true;
    else if (type === 'moov') sawMoov = true;
    else if (type === 'moof') sawMoof = true;
    else if (type === 'styp') sawStyp = true;


    if (size < 8) break;
    offset += size;
  }
  if (sawMoof || sawStyp) {
    return 'mp4-fragment';
  }
  if (sawMoov || sawFtyp) {
    return 'mp4';
  }
  return null;
}







function isInitOnlyMp4(bytes) {
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > 64 * 1024) {
    return false;
  }
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let offset = 0;
  let sawFtyp = false;
  let sawMoov = false;
  let sawData = false;
  for (let box = 0; box < 64 && offset + 8 <= view.length; box++) {
    const size = ((view[offset] << 24) | (view[offset + 1] << 16) |
      (view[offset + 2] << 8) | view[offset + 3]) >>> 0;
    const type = String.fromCharCode(view[offset + 4], view[offset + 5],
      view[offset + 6], view[offset + 7]);
    if (!/^[A-Za-z][A-Za-z0-9 ]{3}$/.test(type)) return false;
    if (type === 'ftyp') sawFtyp = true;
    else if (type === 'moov') sawMoov = true;
    else if (type === 'mdat' || type === 'moof' || type === 'styp') sawData = true;
    if (size < 8 || offset + size > view.length) return false;
    offset += size;
  }

  return offset === view.length && sawFtyp && sawMoov && !sawData;
}






function remuxPlan({ path, container } = {}) {
  if (!/\.ts$/i.test(String(path || ''))) {
    return { mode: 'skip', note: null };
  }
  if (container === 'mp4') {
    return { mode: 'skip', note: 'the saved bytes are already MP4, not MPEG-TS, so there was nothing to remux' };
  }
  if (container === 'mp4-fragment') {
    return {
      mode: 'skip',
      note: 'this capture is a fragmented MP4 segment without its init segment: the bytes were saved, '
        + 'but they cannot be played on their own'
    };
  }
  if (container === 'matroska') {
    return { mode: 'skip', note: 'the saved bytes are Matroska/WebM, not MPEG-TS, so there was nothing to remux' };
  }
  return { mode: 'remux', note: null };
}





const SHARE_HOST_PATTERN = /(?:blogger|twitter|reddit|tumblr|stumbleupon|plus\.google|facebook|pinterest|telegram|whatsapp|linkedin|addtoany|sharethis|vk)\./i;
function decodeEntities(text) {
  return String(text || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'");
}






function planScraping({ pageUrl, tabId, exclude = [], order = null } = {}) {
  const plan = [];
  const skip = new Set(exclude);


  if (tabId !== undefined && tabId !== null && !skip.has('sniff')) {
    plan.push({ method: 'sniff', tabId });
  }


  if (tabId !== undefined && tabId !== null && !skip.has('harvest')) {
    plan.push({ method: 'harvest', tabId });
  }



  if (pageUrl && !skip.has('scrape')) {
    plan.push({ method: 'scrape', pageUrl, ...(tabId !== undefined && tabId !== null ? { tabId } : {}) });
  }

  if (pageUrl && !skip.has('native')) {
    plan.push({ method: 'native', pageUrl });
  }


  if (order) {
    const rank = new Map(order.map((method, index) => [method, index]));
    plan.sort((a, b) => (rank.get(a.method) ?? 99) - (rank.get(b.method) ?? 99));
  }
  return plan;
}
function decodeMediaText(text) {
  return decodeEntities(String(text || ''))
    .replace(/\\u([0-9a-f]{4})/gi, (whole, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\x([0-9a-f]{2})/gi, (whole, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\([/"'\\])/g, '$1');
}
function isListingPageUrl(pageUrl) {
  try {
    const path = new URL(pageUrl).pathname;
    return /^\/(?:c|best|tag|tags|studios?|pornstars?|channels?)\/[^/]+\/?$/i.test(path) ||
      /^\/search(?:\/|$)/i.test(path) ||
      /^\/videos?\/[a-z0-9]{1,6}\/?$/i.test(path) ||







      /^\/playlists?\/[^/]+\/?$/i.test(path);
  } catch {
    return false;
  }
}




function epornerDirectUrl(url) {
  const match = String(url || '').match(/eporner\.com\/login\/([A-Za-z0-9+/=]+)/i);
  if (!match) {
    return null;
  }
  try {
    const decoded = atob(match[1]);
    if (!decoded.startsWith('/') || !/\.(mp4|webm|m3u8|mpd)(\?|$)/i.test(decoded)) {
      return null;
    }
    return new URL(decoded, 'https://www.eporner.com').href;
  } catch (error) {
    return null;
  }
}
function isVideoPageUrl(url) {
  const path = url.pathname;
  if (/\/(?:videos?|embed|shorts)\/[^/]/i.test(path)) {
    return true;
  }
  if (/^\/watch\b/i.test(path)) {
    return true;
  }





  if (/\/watch\/[^/]/i.test(path)) {
    return true;
  }


  if (/^\/gifs\/[^/]+\/?$/i.test(path)) {
    return true;
  }
  if (url.searchParams.has('v') || url.searchParams.has('viewkey')) {
    return true;
  }


  if (epornerDirectUrl(url.toString())) {
    return true;
  }
  return /\.(?:mp4|webm|m4v|mkv|mov|m3u8|mpd)$/i.test(path);
}




function extractPageLinksBy(rawHtml, pageUrl, isTarget) {
  const html = decodeEntities(rawHtml);
  const links = [];
  const seen = new Set();
  let origin = '';
  let ownPath = '';
  try {
    const page = new URL(pageUrl);
    origin = page.origin;
    ownPath = page.pathname.replace(/\/+$/, '');
  } catch (error) {
    return links;
  }
  const anchorPattern = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let match;
  while ((match = anchorPattern.exec(html)) !== null) {
    const rawHref = match[1].trim();
    if (!rawHref || /^(?:javascript:|mailto:|data:|#)/i.test(rawHref)) {
      continue;
    }
    let url;
    try {
      url = new URL(rawHref, pageUrl);
    } catch (error) {
      continue;
    }
    if (url.origin !== origin || SHARE_HOST_PATTERN.test(url.hostname)) {
      continue;
    }
    if (url.pathname.replace(/\/+$/, '') === ownPath) {
      continue;
    }
    if (!isTarget(url)) {
      continue;
    }
    url.hash = '';
    const key = url.toString();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const titleMatch = /\btitle\s*=\s*["']([^"']+)["']/i.exec(match[0]);
    links.push({
      url: key,
      title: titleMatch ? decodeEntities(titleMatch[1]).trim() : ''
    });
  }
  return links;
}

function extractVideoPageLinks(rawHtml, pageUrl) {
  return extractPageLinksBy(rawHtml, pageUrl, isVideoPageUrl);
}




function extractListingPageLinks(rawHtml, pageUrl) {
  return extractPageLinksBy(rawHtml, pageUrl, isListingPageUrl);
}



function shortUrlHash(url) {
  const text = normalizeMediaUrl(String(url || ''));
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = (hash * 31 + text.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}



const VOLATILE_QUERY_PARAMS = /^(rnd|rand|random|token|ts|time|timestamp|_|license_code|expire|expires|expiry|signature|sig|auth|nonce|sign|exp|acl|auth_key|authmod|ipoverride|hmac|md5|policy|hdnts|keypairid|key_pair_id|key-pair-id|x-amz-credential|x-amz-date|x-amz-expires|x-amz-security-token|x-goog-credential|x-goog-date|x-goog-expires)$/i;
function normalizeMediaUrl(url) {
  try {
    const parsed = new URL(url);



    const keys = new Set([...parsed.searchParams.keys()].map(key => key.toLowerCase()));
    const cloudFrontSigned = keys.has('policy') && keys.has('signature') && keys.has('key-pair-id');
    const signed = cloudFrontSigned || keys.has('x-amz-signature') || keys.has('x-goog-signature');
    if (!signed) {
      for (const key of [...parsed.searchParams.keys()]) {
        if (VOLATILE_QUERY_PARAMS.test(key)) {
          parsed.searchParams.delete(key);
        }
      }
    }
    parsed.hash = '';
    return parsed.toString();
  } catch (error) {
    return url;
  }
}





const STREAM_STEM_EXTENSIONS = /\.(m4s|ism|mss|m2ts|mpd|m3u8)$/i;
function ensureMediaExtension(filename, contentType) {
  const baseType = (contentType || '').split(';')[0].trim().toLowerCase();
  const extension = EXTENSION_BY_CONTENT_TYPE[baseType];



  if (extension && mediaKinds().imageMediaExtensions.test(filename)) {
    return filename.replace(/\.[a-z0-9]{1,5}$/i, '') + extension;
  }



  if (mediaKinds().knownMediaExtensions.test(filename) && !STREAM_STEM_EXTENSIONS.test(filename)) {



    const current = (filename.match(/\.[a-z0-9]{1,5}$/i) || [''])[0].toLowerCase();
    if (extension && current && current !== extension) {
      return filename.slice(0, filename.length - current.length) + extension;
    }
    return filename;
  }
  if (extension) {
    return filename.replace(/\.[a-z0-9]{1,5}$/i, '') + extension;
  }




  if (mediaKinds().imageMediaExtensions.test(filename) && !/^image\//i.test(baseType)) {
    return filename.replace(/\.[a-z0-9]{1,5}$/i, '');
  }



  if (STREAM_STEM_EXTENSIONS.test(filename)) {
    return filename.replace(/\.[a-z0-9]{1,5}$/i, '');
  }
  return filename;
}
function isImageMedia(media) {


  return /^image\//i.test(media.mimeType || '') ||
    /(?:^|\/)covers?(?:\/|$)/i.test(String(media.url || '')) ||
    mediaKinds().imageMediaExtensions.test(String(media.url || '').split('#')[0].split('?')[0]);
}






const DIRECT_STREAM_MIN_BYTES = 256 * 1024 * 1024;


function isOnionUrl(url) {
  return mediaHosts().hostFromUrl(url).endsWith('.onion');
}


function isHlsUrl(url) {
  return /\.m3u8([?#]|$)/i.test(url || '');
}

function isDashUrl(url) {
  return /\.mpd([?#]|$)/i.test(url || '');
}





function planDownload({ url, urls = null, exclude = [], mimeType = '' } = {}) {
  const plan = [];
  const skip = new Set(exclude);
  const hasSegments = Array.isArray(urls) && urls.length > 0;
  if (hasSegments) {
    if (!skip.has('segments')) {
      plan.push({ method: 'segments' });
    }
    return plan;
  }
  if (!skip.has('dash') && (isDashUrl(url) || /dash\+xml/i.test(mimeType))) {
    plan.push({ method: 'dash' });
    return plan;
  }
  if (!skip.has('hls') && (isHlsUrl(url) || /mpegurl/i.test(mimeType))) {
    plan.push({ method: 'hls' });
    return plan;
  }
  if (!skip.has('http')) {
    plan.push({ method: 'http' });
  }
  return plan;
}




function planHttpMode({ supportsRange, size } = {}) {
  if (!supportsRange && size >= DIRECT_STREAM_MIN_BYTES) {
    return 'direct';
  }
  return 'chunked';
}



function isLivePlaylist(text) {
  return !/#EXT-X-ENDLIST/i.test(String(text || ''));
}



function isDashLive(mpdText) {
  const text = String(mpdText || '');
  if (/type="dynamic"/i.test(text)) {
    return true;
  }
  if (/timeShiftBufferDepth/i.test(text)) {
    return true;
  }
  if (!/mediaPresentationDuration="[^"]+"/i.test(text)) {
    return true;
  }
  return false;
}


function pickSubtitleRendition(renditions) {
  const list = Array.isArray(renditions) ? renditions : [];
  return list.find(r => r && r.isDefault) || list[0] || null;
}









const QUALITY_VARIANT_CACHE = new Map();
const QUALITY_VARIANT_CACHE_MAX = 200;

function rememberQualityVariants(url, result) {
  if (QUALITY_VARIANT_CACHE.size >= QUALITY_VARIANT_CACHE_MAX) {
    const oldest = QUALITY_VARIANT_CACHE.keys().next().value;
    if (oldest !== undefined) {
      QUALITY_VARIANT_CACHE.delete(oldest);
    }
  }
  QUALITY_VARIANT_CACHE.set(url, result);
  return result;
}








async function discoverQualityVariants(url, _tabId) {
  if (QUALITY_VARIANT_CACHE.has(url)) {
    return QUALITY_VARIANT_CACHE.get(url);
  }
  const qualities = ['80p', '144p', '240p', '360p', '480p', '720p', '1080p', '1440p', '2160p'];
  const variants = [];


  let foundQuality = null;
  for (const q of qualities) {
    if (url.includes('/' + q) || url.includes('/' + q + '/')) {
      foundQuality = q;
      break;
    }
  }

  if (!foundQuality) {
    return rememberQualityVariants(url, { variants: [url], best: url });
  }


  for (const q of qualities) {
    if (qualities.indexOf(q) <= qualities.indexOf(foundQuality)) {
      continue;
    }
    const candidate = url.replace('/' + foundQuality, '/' + q);
    try {
      let response = null;
      try {
        response = await fetchWithTimeout(candidate, {
          method: 'HEAD',
          timeoutMs: 5000
        });
      } catch {

      }
      if (!response || !response.ok) {
        response = await fetchWithTimeout(candidate, {
          method: 'GET',
          headers: { Range: 'bytes=0-0' },
          timeoutMs: 5000
        });
        if (response.body && typeof response.body.cancel === 'function') {
          Promise.resolve(response.body.cancel()).catch(() => {});
        }
      }
      if (response.ok) {
        variants.push({ url: candidate, quality: q });
      }
    } catch (e) {

    }
  }

  if (variants.length === 0) {
    return rememberQualityVariants(url, { variants: [url], best: url });
  }

  variants.sort((a, b) => qualities.indexOf(b.quality) - qualities.indexOf(a.quality));
  return rememberQualityVariants(url, { variants, best: variants[0].url });
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    tidyTitle,
    GENERIC_FILENAME_PATTERN,
    KNOWN_MEDIA_EXTENSIONS: mediaKinds().knownMediaExtensions,
    IMAGE_MEDIA_EXTENSIONS: mediaKinds().imageMediaExtensions,
    EXTENSION_BY_CONTENT_TYPE,
    VOLATILE_QUERY_PARAMS,
    SHARE_HOST_PATTERN,
    sanitizeFilename,
    isJunkName,
    extensionFromContentType,
    contentTypeNoun,
    resolveItemTitle,
    chaseTitleCandidate,
    chaseCollisionSuffix,
    deriveVideoId,
    composeTitleWithId,
    deriveSiteName,
    deriveExtension,
    expandFilenameTemplate,
    buildDownloadFilename,
    smartRulesFromConfig,
    parseSmartNamingToml,
    matchSmartRule,
    smartRuleMatchesUrl,
    applySmartMaxLength,
    sanitizeSmartName,
    applySmartReplacements,
    smartDirectoryFor,
    withSmartDirectory,
    SMART_NAMING_DEFAULT_RULE,
    stripSiteSuffix,
    filenameFromUrl,
    slugTitleFromUrl,
    ytDlpManifestTemplate,
    discoverQualityVariants,
    previewOwnerUrl,
    pickBaseFilename,
    assetRegistryKey,
    galleryAssetNeedsSuffix,
    looksLikePageUrl,
    isMediaContentType,
    looksLikeMediaPayload,
    sniffContainer,
    remuxPlan,
    isInitOnlyMp4,
    decodeEntities,
    decodeMediaText,
    isListingPageUrl,
    planScraping,
    isVideoPageUrl,
    epornerDirectUrl,
    extractVideoPageLinks,
    extractListingPageLinks,
    extractPageLinksBy,
    shortUrlHash,
    normalizeMediaUrl,
    ensureMediaExtension,
    isImageMedia,
    DIRECT_STREAM_MIN_BYTES,
    isOnionUrl,
    isHlsUrl,
    isDashUrl,
    planDownload,
    planHttpMode,
    isLivePlaylist,
    isDashLive,
    pickSubtitleRendition,
    sexComReachableMaster,
    SEXCOM_MASTER_URL
  };
}










function sniffMedia(tabId) {
  return getDetectedMediaForTab(tabId);
}




async function harvestPageHistory(tabId) {
  return harvestTabHistory(tabId);
}






const pagePaywall = new Map();

function notePaywall(pageUrl, html) {
  const verdict = paywallSignals(html);
  if (verdict.paywalled || verdict.preview) {
    pagePaywall.set(String(pageUrl), verdict);
  }
  return verdict;
}




const scrapeFailures = [];
const SCRAPE_FAILURE_LIMIT = 50;

function noteScrapeFailure(stage, pageUrl, error) {
  const message = String((error && error.message) || error);
  const url = redactUrl(pageUrl || '');
  logNativeEvent('scrape-failed', { stage, pageUrl: url, error: message });
  scrapeFailures.push({ at: Date.now(), stage, pageUrl: url, error: message });
  while (scrapeFailures.length > SCRAPE_FAILURE_LIMIT) {
    scrapeFailures.shift();
  }
}

function drainScrapeFailures(since) {
  return scrapeFailures.filter((entry) => entry.at >= since);
}

async function scrapePageHtml(pageUrl, tabId) {
  return videoScraper.scrapeVideoPage(pageUrl, tabId).catch(error => {
    noteScrapeFailure('page-dispatch', pageUrl, error);
    return [];
  });
}



async function nativeScan(pageUrl) {
  const site = await getSiteAuthMap();
  return nativeRequest({
    action: 'fetchArticle',
    url: pageUrl,
    mode: 'media',
    cookieHeader: ((site[new URL(pageUrl).origin] || {}).cookieHeader) || null,
    cookieRecords: ((site[new URL(pageUrl).origin] || {}).cookieRecords) || null,
    authHeader: ((site[new URL(pageUrl).origin] || {}).authHeader) || null
  }, 45000);
}



async function scrapeByMethod(method) {
  switch (method.method) {
    case 'sniff': return sniffMedia(method.tabId);
    case 'harvest': return harvestPageHistory(method.tabId);
    case 'scrape': return scrapePageHtml(method.pageUrl, method.tabId);
    case 'native': return nativeScan(method.pageUrl);
    default: throw new Error(`Unknown scraping method: ${method.method}`);
  }
}




async function runDownloadByMethod(engine, planEntry, downloadTask) {
  switch (planEntry.method) {
    case 'segments': return engine.runSegmentsDownload(downloadTask);
    case 'dash': return engine.runDashDownload(downloadTask);
    case 'hls': return engine.runHlsDownload(downloadTask);
    case 'http': return engine.runHttpDownload(downloadTask);
    default: throw new Error(`Unknown download method: ${planEntry.method}`);
  }
}

function expandSegmentTemplate(template, representationId, number) {
  return template
    .replace(/\$RepresentationID\$/g, representationId)
    .replace(/\$Number(?:%0(\d+)d)?\$/g, (m, pad) =>
      pad ? String(number).padStart(parseInt(pad, 10), '0') : String(number));
}

function parseIsoDuration(iso) {


  const match = String(iso || '').trim().match(
    /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/
  );
  if (!match) {
    return 0;
  }
  const [, years, months, weeks, days, hours, minutes, seconds] = match;
  return (parseInt(years || '0', 10) * 365.25 * 86400) +
    (parseInt(months || '0', 10) * (365.25 / 12) * 86400) +
    (parseInt(weeks || '0', 10) * 7 * 86400) +
    (parseInt(days || '0', 10) * 86400) +
    (parseInt(hours || '0', 10) * 3600) +
    (parseInt(minutes || '0', 10) * 60) +
    parseFloat(seconds || '0');
}





function rankRenditions(renditions) {
  return renditions.slice().sort((a, b) => {
    const heightA = a.height || 0;
    const heightB = b.height || 0;
    if (heightA !== heightB) {
      return heightB - heightA;
    }
    return (b.bandwidth || 0) - (a.bandwidth || 0);
  });
}

async function parseHlsVariants(playlistUrl) {
  const headers = await authHeadersFor(playlistUrl);
  const playlistText = await (await fetchWithTimeout(playlistUrl, { headers })).text();

  if (!playlistText.includes('#EXT-X-STREAM-INF')) {
    return [{ url: playlistUrl, bandwidth: null, height: null, label: 'Source' }];
  }

  const variants = [];
  const lines = playlistText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF:')) {
      continue;
    }
    const next = lines[i + 1] ? lines[i + 1].trim() : null;
    if (!next || next.startsWith('#')) {
      continue;
    }
    const bandwidthMatch = line.match(/BANDWIDTH=(\d+)/);
    const resolutionMatch = line.match(/RESOLUTION=(\d+)x(\d+)/);
    try {
      variants.push({
        url: new URL(next, playlistUrl).href,
        bandwidth: bandwidthMatch ? parseInt(bandwidthMatch[1], 10) : null,
        width: resolutionMatch ? parseInt(resolutionMatch[1], 10) : null,
        height: resolutionMatch ? parseInt(resolutionMatch[2], 10) : null,
        label: resolutionMatch
          ? `${resolutionMatch[2]}p`
          : (bandwidthMatch ? `${Math.round(parseInt(bandwidthMatch[1], 10) / 1000)} kbps` : 'Variant')
      });
    } catch {

    }
  }

  return rankRenditions(variants);
}




const AUDIO_SEGMENT_BASE = 1000000;



const LIVE_RECORD_BUDGET_MS = 30000;
const LIVE_POLL_MS = 2000;




function parseHlsAudioRenditions(playlistText, playlistUrl) {
  const readAttr = (line, name) => {
    const match = line.match(new RegExp(`${name}=("[^"]*"|[^,]+)`));
    if (!match) {
      return null;
    }
    return match[1].startsWith('"') ? match[1].slice(1, -1) : match[1];
  };
  const groups = new Map();
  for (const rawLine of playlistText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('#EXT-X-MEDIA:')) {
      continue;
    }
    const attrs = line.slice('#EXT-X-MEDIA:'.length);
    if (readAttr(attrs, 'TYPE') !== 'AUDIO') {
      continue;
    }
    const groupId = readAttr(attrs, 'GROUP-ID');
    const uri = readAttr(attrs, 'URI');
    if (!groupId || !uri) {
      continue;
    }
    const isDefault = readAttr(attrs, 'DEFAULT') === 'YES';
    const existing = groups.get(groupId);
    if (existing && !(isDefault && !existing.isDefault)) {
      continue;
    }
    try {
      groups.set(groupId, { uri: new URL(uri, playlistUrl).href, isDefault });
    } catch {

    }
  }
  return groups;
}







function parseHlsSegments(playlistText, playlistUrl) {
  const sequenceMatch = playlistText.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/);
  let sequenceIndex = sequenceMatch ? parseInt(sequenceMatch[1], 10) : 0;
  let currentKey = null;
  let pendingRange = null;
  let lastRangeEnd = 0;
  const segments = [];
  for (const rawLine of playlistText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      currentKey = parseHlsKey(line, playlistUrl);
      continue;
    }
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      pendingRange = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length), lastRangeEnd);
      continue;
    }
    if (line.startsWith('#')) {
      continue;
    }
    try {
      const url = new URL(line, playlistUrl).href;
      if (pendingRange) {
        lastRangeEnd = pendingRange.next;
      }
      segments.push({ url, key: currentKey, sequence: sequenceIndex, range: pendingRange });
    } catch {

    }
    pendingRange = null;
    sequenceIndex++;
  }
  return segments;
}

function parseHlsSubtitleRenditions(playlistText, playlistUrl) {
  const readAttr = (line, name) => {
    const match = line.match(new RegExp(`${name}=("[^"]*"|[^,]+)`));
    if (!match) {
      return null;
    }
    return match[1].startsWith('"') ? match[1].slice(1, -1) : match[1];
  };
  const renditions = [];
  for (const rawLine of playlistText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('#EXT-X-MEDIA:')) {
      continue;
    }
    const attrs = line.slice('#EXT-X-MEDIA:'.length);
    const type = readAttr(attrs, 'TYPE');
    if (type !== 'SUBTITLES' && type !== 'CLOSED-CAPTIONS') {
      continue;
    }
    const uri = readAttr(attrs, 'URI');
    if (!uri) {
      continue;
    }
    const isDefault = readAttr(attrs, 'DEFAULT') === 'YES';
    try {
      renditions.push({
        uri: new URL(uri, playlistUrl).href,
        name: readAttr(attrs, 'NAME') || readAttr(attrs, 'LANGUAGE') || null,
        language: readAttr(attrs, 'LANGUAGE') || null,
        isDefault
      });
    } catch {

    }
  }
  return renditions;
}




const WIDEVINE_SYSTEM_ID = 'edef8ba979d64acea3c827dcd51d21ed';







function base64UrlToHex(value) {
  const padded = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded + '==='.slice((padded.length + 3) % 4));
  return Array.from(binary, c => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
}

async function clearKeysFromManifest(text, pageUrl) {
  const map = new Map();
  const collect = (payload) => {
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch (error) {
      return;
    }
    for (const entry of (parsed && parsed.keys) || []) {
      if (!entry || !entry.kid || !entry.k) {
        continue;
      }
      const kid = base64UrlToHex(entry.kid);
      if (kid) {
        map.set(kid, hexToBytes(base64UrlToHex(entry.k)));
      }
    }
  };

  const block = String(text || '').match(/<clearkey\b[^>]*>([\s\S]*?)<\/clearkey>/i);
  if (block) {
    collect(block[1]);
  }
  if (map.size > 0) {
    return map;
  }




  const laurl = String(text || '').match(/<clearkey:Laurl[^>]*>\s*([^<]+?)\s*<\/clearkey:Laurl>/i);
  if (!laurl) {
    return map;
  }
  try {
    const url = laurl[1].replace(/&amp;/g, '&');
    const response = await fetchWithTimeout(url, {
      credentials: 'include',
      headers: await mediaHeadersFor(url, pageUrl)
    });
    if (!response.ok) {
      return map;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());


    if (bytes.length === 16) {
      const fromQuery = (url.match(/[?&]kid=([0-9a-f]{32})/i) || [])[1];
      const fromManifest = (String(text).match(/default_KID=["']([0-9a-f]{32})["']/i) || [])[1];
      const kid = (fromQuery || fromManifest || '').toLowerCase();
      if (kid) {
        map.set(kid, bytes);
      }
      return map;
    }
    collect(new TextDecoder().decode(bytes));
  } catch (error) {
    console.warn('ClearKey Laurl fetch failed:', error.message);
  }
  return map;
}




function widevineLaurlFromManifest(text) {
  const match = String(text || '').match(/<widevine:Laurl[^>]*>\s*([^<]+?)\s*<\/widevine:Laurl>/i);
  return match ? match[1].replace(/&amp;/g, '&').trim() : null;
}





const LICENSE_REQUEST_HINT = /(licen[cs]e|\/wv\b|widevine|playready|clearkey|\/drm\b|cenc)/i;
const LAST_LICENSE_TTL_MS = 10 * 60 * 1000;
const MAX_LICENSE_CANDIDATES = 64;
const lastLicenseRequest = new Map();



const licenseCandidates = new Map();




function noteLicenseCandidate(details) {
  if (details.method !== 'POST' || !details.requestBody) {
    return;
  }
  const body = details.requestBody;
  const bodyBytes = (body.raw || []).reduce(
    (sum, part) => sum + ((part.bytes && part.bytes.byteLength) || 0), 0);
  if (bodyBytes < 256 && !body.formData) {
    return;
  }
  if (licenseCandidates.size >= MAX_LICENSE_CANDIDATES) {
    licenseCandidates.delete(licenseCandidates.keys().next().value);
  }
  licenseCandidates.set(details.requestId, {
    url: details.url,
    initiator: details.initiator,
    at: Date.now()
  });
}

function rememberLicenseRequest(details) {
  const candidate = licenseCandidates.get(details.requestId);
  if (!candidate) {
    return;
  }
  licenseCandidates.delete(details.requestId);
  let contentType = '';
  for (const header of details.requestHeaders || []) {
    if (/^content-type$/i.test(header.name)) {
      contentType = String(header.value || '');
    }
  }
  if (!/octet-stream/i.test(contentType) && !LICENSE_REQUEST_HINT.test(candidate.url)) {
    return;
  }
  let origin = '';
  try {
    origin = new URL(candidate.initiator || '').origin;
  } catch (error) {
    try {
      origin = new URL(candidate.url).origin;
    } catch (inner) {
      return;
    }
  }
  lastLicenseRequest.set(origin, { url: candidate.url, at: Date.now() });
}



function recentLicenseRequest(pageUrl) {
  try {
    const entry = lastLicenseRequest.get(new URL(pageUrl).origin);
    if (!entry || Date.now() - entry.at > LAST_LICENSE_TTL_MS) {
      return null;
    }
    return entry.url;
  } catch (error) {
    return null;
  }
}

function widevinePsshFromManifest(text) {
  const source = String(text || '');


  const hls = source.match(/URI="data:[^;]*;base64,([A-Za-z0-9+/=]+)"/);
  if (hls) {
    return hls[1];
  }


  const dash = source.match(/<cenc:pssh[^>]*>([A-Za-z0-9+/=\s]+)<\/cenc:pssh>/i);
  if (dash) {
    return dash[1].replace(/\s+/g, '');
  }



  if (source.toLowerCase().includes(WIDEVINE_SYSTEM_ID)) {
    return null;
  }
  return undefined;
}

function manifestDeclaresDrm(text) {
  const source = String(text || '');
  return /urn:uuid:edef8ba9|urn:uuid:e2719d58|urn:mpeg:dash:mp4protection|<cenc:pssh/i.test(source) ||
    /com\.widevine\.alpha|com\.microsoft\.playready|com\.apple\.fairplay|<clearkey/i.test(source);
}






async function postLicenseInPage(url, bodyBase64, headerPairs, tabId) {
  const { injection } = (await chrome.scripting.executeScript({
    target: { tabId },
    func: async (licenceUrl, gbody, pairs) => {
      try {
        const bin = atob(gbody);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const headers = {};
        for (const pair of pairs || []) {
          const at = pair.indexOf(':');
          if (at > 0) headers[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
        }
        const response = await fetch(licenceUrl, {
          method: 'POST', credentials: 'include', headers, body: bytes
        });
        const out = new Uint8Array(await response.arrayBuffer());
        let text = '';
        for (let i = 0; i < out.length; i++) text += String.fromCharCode(out[i]);
        return { ok: response.ok, status: response.status, body: btoa(text) };
      } catch (error) {
        return { ok: false, status: 0, error: String(error && error.message || error) };
      }
    },
    args: [url, bodyBase64, headerPairs]
  })) || {};
  return injection && injection.result ? injection.result : { ok: false, status: 0 };
}














let widevineDeviceMemory = null;

async function takeWidevineDeviceBlob() {
  if (widevineDeviceMemory) {
    return widevineDeviceMemory;
  }
  const stored = await chrome.storage.local.get('widevineDeviceB64').catch(() => ({}));
  const b64 = (stored.widevineDeviceB64 || '').trim();
  if (!b64) {
    return '';
  }


  widevineDeviceMemory = b64;
  await chrome.storage.local.remove('widevineDeviceB64').catch(() => {});
  return b64;
}

async function requestWidevineKeys(psshBase64, licenseUrl, manifestUrl, headers, pageUrl, tabId) {
  const settings = await chrome.storage.local.get(['widevineDevice', 'widevineLicenseUrl']);


  const device = (settings.widevineDevice || '').trim();
  const deviceB64 = await takeWidevineDeviceBlob();


  const license = (licenseUrl || recentLicenseRequest(pageUrl) ||
    settings.widevineLicenseUrl || '').trim();
  if ((!device && !deviceB64) || !license) {
    return { keys: [], reason: 'no device blob or licence URL configured' };
  }



  if (license !== (settings.widevineLicenseUrl || '').trim() && pageUrl) {
    let licenseOrigin = null;
    let pageOrigin = null;
    try { licenseOrigin = new URL(license).origin; } catch (error) { licenseOrigin = null; }
    try { pageOrigin = new URL(pageUrl).origin; } catch (error) { pageOrigin = null; }
    if (licenseOrigin && pageOrigin && licenseOrigin !== pageOrigin) {
      return {
        keys: [],
        reason: `licence URL origin ${licenseOrigin} does not match the page origin ${pageOrigin}`
      };
    }
  }
  const webOnly = (await torBuildReady()) || (geckoEngine() && !device);
  try {



    let requestHeaders = headers || [];
    if (requestHeaders.length === 0 && pageUrl) {
      const merged = await mediaHeadersFor(license, pageUrl);

      if (sendRefererHeaders && merged.Referer && !merged.Origin) {
        merged.Origin = new URL(pageUrl).origin;
      }
      requestHeaders = Object.entries(merged).map(([name, value]) => `${name}: ${value}`);
    }
    if (webOnly) {
      if (!deviceB64) {
        return { keys: [], reason: 'this build needs the device blob loaded as a file' };
      }
      if (!Number.isFinite(tabId)) {
        return { keys: [], reason: 'the owning tab is gone; the licence cannot be fetched' };
      }
      const exchange = await licenseKeys({
        deviceBlob: deviceB64,
        psshBase64,
        licenseUrl: license,
        headers: requestHeaders
      });
      const posted = await postLicenseInPage(license, bytesToBase64(exchange.challenge.body),
        requestHeaders, tabId);
      if (!posted.ok) {
        return { keys: [], reason: `licence fetch failed (${posted.status || posted.error || 'no answer'})` };
      }
      return { keys: await exchange.parse(base64ToBytes(posted.body)), reason: null };
    }
    const response = await nativeRequest({
      action: 'widevine',
      device,
      pssh: psshBase64,
      licenseUrl: license,
      manifestUrl,
      headers: requestHeaders
    }, 45000);
    if (!response || !response.success) {
      return { keys: [], reason: (response && response.error) || 'widevine exchange failed' };
    }
    return { keys: response.keys || [], reason: null };
  } catch (error) {
    return { keys: [], reason: error.message };
  }
}








function parseByteRange(value, previousEnd) {
  const [lenText, offsetText] = String(value || '').split('@');
  const length = parseInt(lenText, 10);
  if (!Number.isFinite(length) || length <= 0) {
    return null;
  }
  const start = offsetText === undefined ? previousEnd : parseInt(offsetText, 10);
  if (!Number.isFinite(start) || start < 0) {
    return null;
  }
  return { start, end: start + length - 1, next: start + length };
}

function parseHlsKey(line, playlistUrl) {
  const readAttr = (name) => {
    const match = line.match(new RegExp(`${name}=("[^"]*"|[^,]+)`));
    if (!match) {
      return null;
    }
    return match[1].startsWith('"') ? match[1].slice(1, -1) : match[1];
  };
  const method = readAttr('METHOD') || 'NONE';
  if (method === 'NONE') {
    return null;
  }
  if (method !== 'AES-128') {
    throw new Error(`HLS encryption ${method} is not supported by the direct downloader — use Download with yt-dlp for this stream`);
  }
  if ((readAttr('KEYFORMAT') || 'identity') !== 'identity') {
    throw new Error('HLS EXT-X-KEY KEYFORMAT is not supported by the direct downloader — use Download with yt-dlp for this stream');
  }
  const keyUri = readAttr('URI');
  if (!keyUri) {
    throw new Error('HLS EXT-X-KEY carries no URI — use Download with yt-dlp for this stream');
  }
  let keyUrl;
  try {
    keyUrl = new URL(keyUri, playlistUrl).href;
  } catch {
    throw new Error('HLS EXT-X-KEY URI is not a valid URL');
  }
  const ivText = readAttr('IV');
  let iv = null;
  if (ivText) {
    const hex = ivText.replace(/^0[xX]/, '');
    if (/^[0-9a-fA-F]{32}$/.test(hex)) {
      iv = new Uint8Array(16);
      for (let i = 0; i < 16; i++) {
        iv[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      }
    }
  }
  return { method, keyUrl, iv };
}



function sequenceIvU8(sequence) {
  const iv = new Uint8Array(16);
  let value = sequence;
  for (let i = 15; i >= 7; i--) {
    iv[i] = value % 256;
    value = Math.floor(value / 256);
  }
  return iv;
}





async function decryptAesCbc(data, keyBytes, ivBytes) {



  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['encrypt', 'decrypt']);
  try {
    return await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivBytes }, key, data);
  } catch (error) {
    const cipher = new Uint8Array(data);
    if (cipher.byteLength < 16 || cipher.byteLength % 16 !== 0) {
      throw error;
    }
    const zeroIv = new Uint8Array(16);
    const padBlock = new Uint8Array(16).fill(16);
    const lastBlock = cipher.slice(cipher.byteLength - 16);
    const xored = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      xored[i] = lastBlock[i] ^ padBlock[i];
    }

    const wrapped = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-CBC', iv: zeroIv }, key, xored
    ));
    const extended = new Uint8Array(cipher.byteLength + 16);
    extended.set(cipher, 0);
    extended.set(wrapped.subarray(0, 16), cipher.byteLength);
    return crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivBytes }, key, extended);
  }
}

class AdFilterEngine {
  constructor() {
    this.categoryRules = {
      ads: [
        'googlesyndication.com',
        'doubleclick.net',
        'adnxs.com',
        'googleadservices.com',
        'exdynsrv.com',
        'exoclick.com',
        'juicyads.com',
        'trafficjunky.com',
        'trafficjunky.net',
        'plugrush.com',
        'adnium.com',
        'popads.net',
        'popcash.net',
        'revcontent.com',
        'outbrain.com',
        'taboola.com'
      ],
      tracking: [
        'google-analytics.com',
        'googletagmanager.com',
        'connect.facebook.net',
        'scorecardresearch.com'
      ]
    };
    this.appliedRuleIds = [];
  }

  async applyRules(settings) {
    try {



      const dnr = chrome.declarativeNetRequest;
      if (!dnr || typeof dnr.updateDynamicRules !== 'function') {
        if (!dnr || typeof dnr.updateEnabledRulesets !== 'function') {
          return [];
        }

        const enableRulesetIds = [];
        const disableRulesetIds = [];
        for (const [id, on] of [['ads', settings.ads], ['tracking', settings.tracking]]) {
          if (on) {
            enableRulesetIds.push(id);
          } else {
            disableRulesetIds.push(id);
          }
        }

        await dnr.updateEnabledRulesets({ enableRulesetIds, disableRulesetIds });
        this.appliedRuleIds = enableRulesetIds;
        return this.appliedRuleIds;
      }

      const buildRule = (domain, index) => ({
        id: 1000 + index,
        priority: 1,
        action: { type: 'block' },
        condition: {
          urlFilter: `||${domain}`,
          resourceTypes: ['script', 'image', 'sub_frame', 'xmlhttprequest', 'media']
        }
      });

      const domains = [];
      if (settings.ads) {
        domains.push(...this.categoryRules.ads);
      }
      if (settings.tracking) {
        domains.push(...this.categoryRules.tracking);
      }

      const rules = domains.map(buildRule);




      const existingRules = await dnr.getDynamicRules();
      const removeRuleIds = existingRules.map(rule => rule.id);

      await dnr.updateDynamicRules({
        removeRuleIds,
        addRules: rules
      });

      this.appliedRuleIds = rules.map(rule => rule.id);
      return this.appliedRuleIds;
    } catch (error) {
      console.error('Failed to apply filter rules:', error);
      return [];
    }
  }

  async syncWithSettings() {
    const settings = await chrome.storage.local.get(['adBlockingEnabled', 'trackersEnabled']);
    return this.applyRules({
      ads: settings.adBlockingEnabled === true,
      tracking: settings.trackersEnabled === true
    });
  }
}
















const MEM_DL_PREFIX = 'mem.dl.';
const MEM_DLS_KEY = 'mem.dls';
const MEM_CHUNK_PREFIX = 'mem.chunk.';
const MEM_CHUNK_INDEX_PREFIX = 'mem.chunkidx.';


const MAX_MIRROR_CHUNK_CHARS = 8 * 1024 * 1024;







function saveDeadlineForBytes(sizeBytes) {
  const DEFAULT_MS = 120000;
  const CAP_MS = 30 * 60 * 1000;
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return DEFAULT_MS;
  }
  const assumedMs = (sizeBytes / (2 * 1024 * 1024)) * 1000 * 2;
  return Math.min(CAP_MS, Math.max(DEFAULT_MS, Math.round(assumedMs)));
}

class DownloadStorage {
  constructor() {
    this.dbName = 'AblieratedDownloadsDB';
    this.dbVersion = 3;
    this.db = null;
    this.usingMemory = false;
    this.memory = null;

    this.recordWrites = new Map();
  }





  useMemoryStorage(reason) {
    if (this.usingMemory) {
      return;
    }
    if (this.db) {
      try { this.db.close(); } catch (error) {   }
    }
    this.db = null;
    this.memory = DownloadStorage.createMemoryStore();
    this.usingMemory = true;
    console.warn('IndexedDB unavailable, using in-memory storage:', reason);


    Promise.resolve()
      .then(() => chrome.storage.local.set({ storageMemory: true }))
      .catch(() => {});
  }

  static createMemoryStore() {
    return {
      downloads: new Map(),
      chunks: new Map(),
      hashes: new Map()
    };
  }

  async mirrorSet(key, value) {
    try {
      await chrome.storage.local.set({ [key]: value });
    } catch (error) {

    }
  }

  async mirrorGet(key) {
    try {
      const state = await chrome.storage.local.get(key);
      return state ? state[key] : undefined;
    } catch (error) {
      return undefined;
    }
  }

  async mirrorRemove(key) {
    try {
      await chrome.storage.local.remove(key);
    } catch (error) {

    }
  }

  async mirrorIndexAdd(downloadId, chunkIndex) {
    const key = MEM_CHUNK_INDEX_PREFIX + downloadId;
    const list = (await this.mirrorGet(key)) || [];
    if (!list.includes(chunkIndex)) {
      list.push(chunkIndex);
      await this.mirrorSet(key, list);
    }
  }

  async mirrorIndexRemove(downloadId, chunkIndex) {
    const key = MEM_CHUNK_INDEX_PREFIX + downloadId;
    const list = (await this.mirrorGet(key)) || [];
    const next = list.filter(value => value !== chunkIndex);
    if (next.length === 0) {
      await this.mirrorRemove(key);
    } else {
      await this.mirrorSet(key, next);
    }
  }

  static isReadOnlyError(error) {
    const name = error && error.name;
    const message = String((error && error.message) || '');
    return name === 'InvalidStateError'
      || /did not allow mutations/i.test(message)
      || /read-?only/i.test(message);
  }

  async initialize() {





    if (!this.readyPromise) {
      this.readyPromise = this._initializeImpl();
    }
    return this.readyPromise;
  }

  async whenReady() {
    if (this.readyPromise && !this.db && !this.usingMemory) {
      try { await this.readyPromise; } catch {   }
    }
  }

  async _initializeImpl() {
    try {
      await new Promise((resolve, reject) => {
        const request = indexedDB.open(this.dbName, this.dbVersion);

        request.onerror = () => reject(request.error);




        request.onblocked = () => reject(new Error('IndexedDB open blocked by another connection'));
        request.onsuccess = () => {
          this.db = request.result;
          resolve();
        };

        request.onupgradeneeded = (event) => {
          const db = event.target.result;

          if (!db.objectStoreNames.contains('downloads')) {
            db.createObjectStore('downloads', { keyPath: 'id' });
          }

          if (!db.objectStoreNames.contains('chunks')) {
            const chunksStore = db.createObjectStore('chunks', {
              keyPath: ['downloadId', 'chunkIndex']
            });
            chunksStore.createIndex('byDownloadId', 'downloadId', { unique: false });
          }


          if (!db.objectStoreNames.contains('hashes')) {
            const hashStore = db.createObjectStore('hashes', { keyPath: 'hash' });
            hashStore.createIndex('byAt', 'at', { unique: false });
          }
        };
      });
    } catch (error) {
      this.useMemoryStorage(error && (error.message || error.name));
      return;
    }


    Promise.resolve()
      .then(() => chrome.storage.local.remove('storageMemory'))
      .catch(() => {});



    try {
      await new Promise((resolve, reject) => {
        const transaction = this.db.transaction(['downloads'], 'readwrite');
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error || new Error('transaction aborted'));
        transaction.objectStore('downloads').count();
      });
    } catch (error) {
      this.useMemoryStorage(error && (error.message || error.name));
    }
  }

  async createDownload() {
    await this.whenReady();
    const id = crypto.randomUUID();
    if (this.usingMemory) {
      const record = { id, status: 'pending', created: Date.now() };
      this.memory.downloads.set(id, record);
      const ids = (await this.mirrorGet(MEM_DLS_KEY)) || [];
      if (!ids.includes(id)) {
        ids.push(id);
        await this.mirrorSet(MEM_DLS_KEY, ids);
      }
      await this.mirrorSet(MEM_DL_PREFIX + id, record);
      return id;
    }

    const transaction = this.db.transaction(['downloads'], 'readwrite');
    await promisifyIdb(transaction.objectStore('downloads').add({
      id,
      status: 'pending',
      created: Date.now()
    }));
    return id;
  }

  async getDownload(downloadId) {
    await this.whenReady();
    if (this.usingMemory) {
      const hot = this.memory.downloads.get(downloadId);
      if (hot) {
        return hot;
      }
      return (await this.mirrorGet(MEM_DL_PREFIX + downloadId)) || null;
    }
    const transaction = this.db.transaction(['downloads'], 'readonly');
    return (await promisifyIdb(transaction.objectStore('downloads').get(downloadId))) || null;
  }

  async updateDownload(downloadId, patch) {





    const previous = this.recordWrites.get(downloadId) || Promise.resolve();
    const run = previous.then(() => this.updateDownloadImmediate(downloadId, patch));
    const tail = run.catch(() => {});
    this.recordWrites.set(downloadId, tail);
    tail.then(() => {


      if (this.recordWrites.get(downloadId) === tail) {
        this.recordWrites.delete(downloadId);
      }
    });
    return run;
  }



  async updateDownloadImmediate(downloadId, patch) {
    await this.whenReady();
    if (this.usingMemory) {
      const existing = this.memory.downloads.get(downloadId);
      if (!existing) {
        throw new Error(`Download ${downloadId} not found`);
      }
      const next = { ...existing, ...patch, lastModified: Date.now() };
      this.memory.downloads.set(downloadId, next);
      await this.mirrorSet(MEM_DL_PREFIX + downloadId, next);
      return;
    }

    const transaction = this.db.transaction(['downloads'], 'readwrite');
    const store = transaction.objectStore('downloads');
    const existing = await promisifyIdb(store.get(downloadId));
    if (!existing) {
      throw new Error(`Download ${downloadId} not found`);
    }
    await promisifyIdb(store.put({
      ...existing,
      ...patch,
      lastModified: Date.now()
    }));
  }

  async saveChunk(downloadId, chunkIndex, data) {
    await this.whenReady();
    if (this.usingMemory) {
      const bytes = new Uint8Array(data);
      this.memory.chunks.set(`${downloadId}:${chunkIndex}`, {
        downloadId,
        chunkIndex,
        data: bytes,
        timestamp: Date.now()
      });






      if (Math.ceil(bytes.length / 3) * 4 > MAX_MIRROR_CHUNK_CHARS) {
        logNativeEvent('mirror-skipped', {
          downloadId, chunkIndex, bytes: bytes.length, reason: 'mirror-cap'
        });
      } else {
        const encoded = bytesToBase64(bytes);
        await this.mirrorSet(MEM_CHUNK_PREFIX + downloadId + ':' + chunkIndex, encoded);
        await this.mirrorIndexAdd(downloadId, chunkIndex);
      }
      return;
    }

    const transaction = this.db.transaction(['chunks'], 'readwrite');
    await promisifyIdb(transaction.objectStore('chunks').put({
      downloadId,
      chunkIndex,
      data: new Uint8Array(data),
      timestamp: Date.now()
    }));
  }

  async getChunks(downloadId) {
    await this.whenReady();
    if (this.usingMemory) {
      const indices = await this.getChunkIndices(downloadId);
      const out = [];
      for (const chunkIndex of indices) {
        const bytes = await this.getChunk(downloadId, chunkIndex);
        if (bytes) {
          out.push({ downloadId, chunkIndex, data: bytes });
        }
      }
      return out;
    }

    const transaction = this.db.transaction(['chunks'], 'readonly');
    const index = transaction.objectStore('chunks').index('byDownloadId');
    const chunks = await promisifyIdb(index.getAll(downloadId));
    return chunks.sort((a, b) => a.chunkIndex - b.chunkIndex);
  }




  async getChunk(downloadId, chunkIndex) {
    await this.whenReady();
    if (this.usingMemory) {
      const chunk = this.memory.chunks.get(`${downloadId}:${chunkIndex}`);
      if (chunk) {
        return chunk.data;
      }
      const mirrored = await this.mirrorGet(MEM_CHUNK_PREFIX + downloadId + ':' + chunkIndex);
      return typeof mirrored === 'string' ? base64ToBytes(mirrored) : null;
    }

    const transaction = this.db.transaction(['chunks'], 'readonly');
    const chunk = await promisifyIdb(
      transaction.objectStore('chunks').get([downloadId, chunkIndex])
    );
    return chunk ? chunk.data : null;
  }



  async getChunkIndices(downloadId) {
    await this.whenReady();
    if (this.usingMemory) {
      const indices = new Set((await this.mirrorGet(MEM_CHUNK_INDEX_PREFIX + downloadId)) || []);
      for (const chunk of this.memory.chunks.values()) {
        if (chunk.downloadId === downloadId) {
          indices.add(chunk.chunkIndex);
        }
      }
      return [...indices].sort((a, b) => a - b);
    }

    const transaction = this.db.transaction(['chunks'], 'readonly');
    const keys = await promisifyIdb(
      transaction.objectStore('chunks').index('byDownloadId').getAllKeys(downloadId)
    );
    return keys.map(key => key[1]);
  }




  async deleteChunk(downloadId, chunkIndex) {
    await this.whenReady();
    if (this.usingMemory) {
      this.memory.chunks.delete(`${downloadId}:${chunkIndex}`);
      await this.mirrorRemove(MEM_CHUNK_PREFIX + downloadId + ':' + chunkIndex);
      await this.mirrorIndexRemove(downloadId, chunkIndex);
      return;
    }
    const transaction = this.db.transaction(['chunks'], 'readwrite');
    await promisifyIdb(
      transaction.objectStore('chunks').delete([downloadId, chunkIndex])
    );
  }







  lastPathOutcome = null;

  async resolveSavedPath(chromeDownloadId, timeoutMs = 120000) {
    const result = await this.resolveSavedPathResult(chromeDownloadId, timeoutMs);
    this.lastPathOutcome = result.pathOutcome;
    return result.savedPath;
  }

  async resolveSavedPathResult(chromeDownloadId, timeoutMs = 120000) {
    const deadline = Date.now() + timeoutMs;
    let searchErrors = 0;
    let pendingOutcome = null;
    let sawTransferBytes = false;


    while (Date.now() < deadline) {
      try {
        const results = await chrome.downloads.search({ id: chromeDownloadId });
        const item = results && results[0];
        searchErrors = 0;
        if (item) {
          if (Number(item.bytesReceived) > 0) sawTransferBytes = true;
          if (item.state === 'complete') {
            const savedPath = item.absolutePath || item.filename || null;
            return { savedPath, pathOutcome: savedPath ? 'path' : 'complete-no-path' };
          }
          if (item.state === 'interrupted') {
            return { savedPath: null, pathOutcome: 'interrupted' };
          }
        }
      } catch (error) {


        searchErrors += 1;
        if (searchErrors >= 6) {
          pendingOutcome = 'search-failed';
          break;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    if (!chrome.downloads.onChanged || typeof chrome.downloads.onChanged.addListener !== 'function') {
      return { savedPath: null, pathOutcome: pendingOutcome || 'timeout' };
    }
    return new Promise(resolve => {
      let settled = false;
      let timer = null;
      const finish = (value, outcome) => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
        }
        try {
          chrome.downloads.onChanged.removeListener(onChange);
        } catch (error) {

        }
        resolve({ savedPath: value, pathOutcome: outcome });
      };
      const onChange = (delta) => {
        if (delta.id !== chromeDownloadId) return;
        if (Number(delta.bytesReceived && delta.bytesReceived.current) > 0) {
          sawTransferBytes = true;
        }
        if (!delta.state) return;
        const state = delta.state.current;
        if (state !== 'complete' && state !== 'interrupted') {
          return;
        }
        if (state === 'interrupted') {
          finish(null, 'interrupted');
          return;
        }
        chrome.downloads.search({ id: chromeDownloadId }).then(results => {
          const item = results && results[0];
          const path = item ? (item.absolutePath || item.filename || null) : null;
          finish(path, path ? 'path' : 'complete-no-path');
        }).catch(() => finish(null, 'search-failed'));
      };



      timer = setTimeout(() => {
        chrome.downloads.search({ id: chromeDownloadId }).then(results => {
          const item = results && results[0];
          if (item && (item.state === 'complete' || item.state === 'interrupted')) {
            onChange({ id: chromeDownloadId, state: { current: item.state } });
            return;
          }
          const active = sawTransferBytes || Number(item && item.bytesReceived) > 0;
          const outcome = active ? 'active-transfer' : 'pending-user';
          logNativeEvent(active ? 'download-active-transfer' : 'download-pending-user', {
            chromeDownloadId,
            waitedMs: PENDING_USER_GRACE_MS,
            bytesReceived: Number(item && item.bytesReceived) || 0
          });
          finish(null, outcome);
        }).catch(() => finish(null, 'search-failed'));
      }, PENDING_USER_GRACE_MS);
      chrome.downloads.onChanged.addListener(onChange);
      logNativeEvent('download-pending', { chromeDownloadId });
      chrome.downloads.search({ id: chromeDownloadId }).then(results => {
        const item = results && results[0];
        if (item && (item.state === 'complete' || item.state === 'interrupted')) {
          onChange({ id: chromeDownloadId, state: { current: item.state } });
        }
      }).catch(() => finish(null, 'search-failed'));
    });
  }


  async findHash(hash) {
    if (!hash) {
      return null;
    }
    if (!this.db && !this.usingMemory) {
      this.useMemoryStorage('no database handle');
    }
    const row = this.usingMemory
      ? (this.memory.hashes.get(hash) || null)
      : await this.readHashRow(hash);
    if (!row) {
      return null;
    }
    if (row.quarantined) {
      return null;
    }
    const verification = await this.verifyReceipt(row, hash);
    if (verification.state === 'mismatch') {
      await this.quarantineHash(hash, row, verification.reason);
      return null;
    }
    if (verification.state === 'verified') {
      if (row.verified !== true) {
        await this.markHashVerified(hash, row);
      }
      return { ...row, verified: true, receiptVerified: true };
    }
    return {
      ...row,
      receiptVerified: false,
      receiptVerification: verification.reason
    };
  }

  receiptVerificationCache = new Map();

  clearReceiptVerification(hash) {
    const prefix = `${hash}\0`;
    for (const key of this.receiptVerificationCache.keys()) {
      if (key.startsWith(prefix)) this.receiptVerificationCache.delete(key);
    }
  }

  cacheVerifiedReceipt(hash, savedPath, size, modifiedAt) {
    if (!Number.isFinite(size) || !Number.isFinite(modifiedAt)) return;
    const key = `${hash}\0${savedPath}`;
    this.receiptVerificationCache.delete(key);
    this.receiptVerificationCache.set(key, { size, modifiedAt });
    while (this.receiptVerificationCache.size > RECEIPT_VERIFICATION_CACHE_LIMIT) {
      const oldest = this.receiptVerificationCache.keys().next().value;
      this.receiptVerificationCache.delete(oldest);
    }
  }

  async readHashRow(hash) {
    try {
      const transaction = this.db.transaction(['hashes'], 'readonly');
      return await promisifyIdb(transaction.objectStore('hashes').get(hash)) || null;
    } catch (error) {
      return null;
    }
  }

  async forgetHash(hash) {
    if (!hash) {
      return;
    }
    if (this.usingMemory) {
      this.memory.hashes.delete(hash);
      return;
    }
    try {
      const transaction = this.db.transaction(['hashes'], 'readwrite');
      await promisifyIdb(transaction.objectStore('hashes').delete(hash));
    } catch (error) {


    }
  }

  async markHashVerified(hash, row) {
    if (!row) {
      return;
    }
    await this.rememberHash(hash, row.filename, row.savedPath, true, true);
  }

  async quarantineHash(hash, row, reason) {
    this.clearReceiptVerification(hash);
    const quarantined = {
      ...row,
      hash,
      verified: false,
      quarantined: true,
      quarantineReason: reason,
      quarantinedAt: Date.now()
    };
    if (this.usingMemory) {
      this.memory.hashes.set(hash, quarantined);
    } else {
      try {
        const transaction = this.db.transaction(['hashes'], 'readwrite');
        transaction.objectStore('hashes').put(quarantined);
        await new Promise((resolve, reject) => {
          transaction.oncomplete = () => resolve();
          transaction.onerror = () => reject(transaction.error);
          transaction.onabort = () => reject(transaction.error || new Error('transaction aborted'));
        });
      } catch (error) {
        console.warn('Could not persist quarantined hash receipt:', error.message);
      }
    }
    logNativeEvent('hash-receipt-quarantined', {
      hash,
      reason,
      savedPath: row && row.savedPath
    });
  }



  async verifyReceipt(row, hash) {
    const savedPath = row && row.savedPath;
    if (!savedPath || typeof savedPath !== 'string') {
      return { state: 'unknown', reason: 'no-absolute-path' };
    }
    const absolutePath = /^[a-zA-Z]:[\\/]/.test(savedPath)
      || savedPath.startsWith('/') || savedPath.startsWith('\\\\');
    if (!absolutePath) {
      return { state: 'unknown', reason: 'no-absolute-path' };
    }
    try {
      const stat = await nativeRequest({ action: 'statFile', path: savedPath }, 15000);
      if (!stat || stat.success === false) {
        return { state: 'unknown', reason: 'host-unavailable' };
      }
      if (stat.exists === false) {
        return { state: 'mismatch', reason: 'missing-file' };
      }
      const key = `${hash}\0${savedPath}`;
      const cached = this.receiptVerificationCache.get(key);
      if (cached && cached.size === stat.size && cached.modifiedAt === stat.modifiedAt) {
        return { state: 'verified', reason: null, cached: true };
      }
      const verified = await nativeRequest({
        action: 'verifyFile',
        path: savedPath,
        sha256: hash
      }, 120000);
      if (!verified || verified.success === false) {
        return { state: 'unknown', reason: 'host-unavailable' };
      }
      if (verified.exists === false) {
        return { state: 'mismatch', reason: 'missing-file' };
      }
      if (verified.matches !== true) {
        return { state: 'mismatch', reason: 'sha256-mismatch' };
      }
      this.cacheVerifiedReceipt(hash, savedPath,
        Number.isFinite(verified.size) ? verified.size : stat.size,
        Number.isFinite(verified.modifiedAt) ? verified.modifiedAt : stat.modifiedAt);
      return { state: 'verified', reason: null, cached: false };
    } catch (error) {
      return { state: 'unknown', reason: 'host-unavailable' };
    }
  }

  async rememberHash(hash, filename, savedPath, verified = false, preserveVerificationCache = false) {
    if (!preserveVerificationCache) this.clearReceiptVerification(hash);
    const row = {
      hash,
      filename,
      savedPath: savedPath || filename,
      at: Date.now(),
      verified: verified === true
    };
    if (!this.db && !this.usingMemory) {
      this.useMemoryStorage('no database handle');
    }
    if (this.usingMemory) {
      this.memory.hashes.set(hash, row);
      if (this.memory.hashes.size > CONTENT_HASH_LIMIT) {

        for (const oldest of this.memory.hashes.keys()) {
          this.memory.hashes.delete(oldest);
          if (this.memory.hashes.size <= CONTENT_HASH_LIMIT) {
            break;
          }
        }
      }
      return;
    }
    try {
      const transaction = this.db.transaction(['hashes'], 'readwrite');
      transaction.objectStore('hashes').put(row);
      await new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error || new Error('transaction aborted'));
      });
      await this.trimHashes();
    } catch (error) {

    }
  }

  async trimHashes() {
    const count = await promisifyIdb(
      this.db.transaction(['hashes'], 'readonly').objectStore('hashes').count()
    );
    if (count <= CONTENT_HASH_LIMIT) {
      return;
    }


    const excess = Math.min(count - CONTENT_HASH_LIMIT, CONTENT_HASH_TRIM_BATCH);
    await new Promise((resolve) => {
      const transaction = this.db.transaction(['hashes'], 'readwrite');
      const cursorRequest = transaction.objectStore('hashes').index('byAt').openCursor();
      let removed = 0;
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor || removed >= excess) {
          return;
        }
        cursor.delete();
        removed++;
        cursor.continue();
      };
      transaction.oncomplete = resolve;
      transaction.onerror = resolve;
      transaction.onabort = resolve;
    });
  }

  async hashCount() {
    if (!this.db && !this.usingMemory) {
      this.useMemoryStorage('no database handle');
    }
    if (this.usingMemory) {
      return this.memory.hashes.size;
    }
    try {
      return await promisifyIdb(
        this.db.transaction(['hashes'], 'readonly').objectStore('hashes').count()
      );
    } catch (error) {
      return 0;
    }
  }

  async mergeChunksViaNative(chunks, filename, metadata = null) {
    if (await torBuildReady()) return null;
    const folder = await pickDownloadFolder();
    if (folder.mode !== 'move' || !folder.absolute) return null;

    const output = joinNativePath(folder.absolute, String(filename).replace(/^[\\/]+/, ''));
    let mergeId = null;
    let mergeHash = null;
    let hashInFlight = false;
    let completeInflight = null;
    let settled = false;
    const discard = async () => {
      const id = mergeId;
      mergeId = null;
      if (!id) return;
      await nativeRequest({ action: 'mergeAbort', mergeId: id }, 15000).catch(() => null);
    };
    const duplicate = async (existing) => {
      const result = {
        duplicate: true,
        savedPath: existing.savedPath,
        filename: existing.filename,
        unverified: existing.receiptVerified === false
      };
      await discard();
      return result;
    };

    try {
      const started = await nativeRequest({ action: 'mergeStart', output }, 15000);
      if (!started || !started.success) {
        throw new Error((started && started.error) || 'native merge start failed');
      }
      mergeId = started.mergeId;
      for (const chunk of chunks) {
        const bytes = chunk.data instanceof Uint8Array ? chunk.data : new Uint8Array(chunk.data);
        for (let offset = 0; offset < bytes.length; offset += NATIVE_MERGE_CHUNK_BYTES) {
          const piece = bytes.subarray(offset, Math.min(offset + NATIVE_MERGE_CHUNK_BYTES, bytes.length));
          const appended = await nativeRequest({
            action: 'mergeAppend',
            mergeId,
            base64: bytesToBase64(piece)
          }, 30000);
          if (!appended || !appended.success) {
            throw new Error((appended && appended.error) || 'native merge append failed');
          }
        }
      }
      const finished = await nativeRequest({ action: 'mergeFinish', mergeId }, 120000);
      if (!finished || !finished.success || !/^[a-f0-9]{64}$/.test(finished.sha256 || '')) {
        throw new Error((finished && finished.error) || 'native merge finish failed');
      }

      mergeHash = finished.sha256;
      const existing = await this.findHash(mergeHash);
      if (existing) return duplicate(existing);
      while (contentHashesInFlight.has(finished.sha256)) {
        const completion = contentHashCompletions.get(finished.sha256);
        if (!completion) return duplicate({ savedPath: null, filename: null });
        await completion;
        const landed = await this.findHash(finished.sha256);
        if (landed) return duplicate(landed);
      }

      contentHashesInFlight.add(finished.sha256);
      contentHashCompletions.set(finished.sha256, new Promise(resolve => { completeInflight = resolve; }));
      hashInFlight = true;
      const committed = await nativeRequest({ action: 'mergeCommit', mergeId }, 15000);
      if (!committed || !committed.success) {
        throw new Error((committed && committed.error) || 'native merge commit failed');
      }
      const finalName = finished.output.split(/[\\/]/).pop();
      await this.rememberHash(finished.sha256, finalName, finished.output, true);
      settled = true;
      return {
        chromeDownloadId: null,
        savedPath: finished.output,
        absoluteTarget: null,
        metadata
      };
    } catch (error) {
      logNativeEvent('native-merge-fallback', {
        filename,
        error: String((error && error.message) || error)
      });
      return null;
    } finally {
      if (hashInFlight) {
        contentHashesInFlight.delete(mergeHash);
        contentHashCompletions.delete(mergeHash);
        if (completeInflight) completeInflight();
      }
      if (!settled) await discard();
    }
  }

  async mergeChunks(downloadId, filename, indexFilter = null, metadata = null, sourceUrl = null) {
    const allChunks = await this.getChunks(downloadId);
    const chunks = indexFilter
      ? allChunks.filter(chunk => indexFilter(chunk.chunkIndex))
      : allChunks;
    if (chunks.length === 0) {
      throw new Error('No chunks to merge');
    }

    const nativeResult = await this.mergeChunksViaNative(chunks, filename, metadata);
    if (nativeResult) return nativeResult;

    const blob = new Blob(chunks.map(chunk => chunk.data), {
      type: 'application/octet-stream'
    });
    const hash = await hashBlob(blob);
    const existing = await this.findHash(hash);
    if (existing) {
      return {
        duplicate: true,
        savedPath: existing.savedPath,
        filename: existing.filename,
        unverified: existing.receiptVerified === false
      };
    }
    while (contentHashesInFlight.has(hash)) {
      const completion = contentHashCompletions.get(hash);
      if (!completion) {
        return { duplicate: true, savedPath: null, filename: null };
      }
      await completion;
      const landed = await this.findHash(hash);
      if (landed) {
        return {
          duplicate: true,
          savedPath: landed.savedPath,
          filename: landed.filename,
          unverified: landed.receiptVerified === false
        };
      }
    }
    contentHashesInFlight.add(hash);
    let completeInflight;
    contentHashCompletions.set(hash, new Promise(resolve => { completeInflight = resolve; }));

    let downloadUrl;
    let objectUrl = null;


    let result;
    try {











      const geckoOnionDataUrl = geckoEngine() && sourceUrl &&
        isOnionUrl(sourceUrl) && blob.size < DATA_URL_MAX_BYTES;
      let runtimeHasObjectUrl = hasObjectUrl && !geckoOnionDataUrl;
      if (runtimeHasObjectUrl) {
        try {
          objectUrl = URL.createObjectURL(blob);
          downloadUrl = objectUrl;
        } catch (e) {
          console.warn('URL.createObjectURL failed at runtime:', e.message);
          runtimeHasObjectUrl = false;
        }
      }
      let offscreenFailure = null;
      if (!runtimeHasObjectUrl && offscreenMergeLaneAvailable()
          && blob.size <= OFFSCREEN_MERGE_MAX_BYTES) {



        try {
          result = await this.saveViaOffscreenLane(
            chunks.map(chunk => chunk.data), filename, blob.size, metadata);
        } catch (error) {
          offscreenFailure = error;
          logNativeEvent('offscreen-merge-failed', {
            message: String((error && error.message) || error)
          });
        }
      }
      if (!result) {



        if (!downloadUrl && blob.size < DATA_URL_MAX_BYTES) {
          downloadUrl = await blobToDataUrl(blob);
        } else if (!downloadUrl) {






          const onionSource = isOnionUrl(sourceUrl);
          if (sourceUrl && !isHlsUrl(sourceUrl) && !isDashUrl(sourceUrl) && !onionSource) {
            downloadUrl = sourceUrl;
          } else if (sourceUrl) {






            const handed = await downloadViaHub({
              id: `${downloadId}-merge`,
              url: sourceUrl,
              filename,
              pageUrl: metadata && metadata.pageUrl ? metadata.pageUrl : null,
              title: metadata && metadata.title ? metadata.title : null,
              metadata: { ...(metadata || {}), mergeHandoff: true },
            });
            if (handed) {
              return {
                hubHandoff: true,
                itemId: (handed && handed.itemId) || null,
                savedPath: null,
                duplicate: false,
              };
            }
            if (onionSource) {
              throw new Error(
                'Onion merge needs the page session or a reachable hub; reopen the page in a tab, then Retry');
            }
            throw new Error(
              'File is too large for data-URL download, no object-URL channel, '
              + 'and the hub handoff was refused'
              + '. Check that the local hub is running, or reload the add-on.');
          } else {
            throw new Error(
              'File is too large for data-URL download and no object-URL channel is available'
              + (offscreenFailure
                ? ` (the offscreen-document lane failed: ${offscreenFailure.message})`
                : '')
              + '. In Chrome this means the offscreen lane could not run — check chrome://extensions for errors, or update Chrome. In Firefox this should not happen; reload the add-on.');
          }
        }



        const folder = await pickDownloadFolder();
        const leaf = String(filename).replace(/^[\\/]+/, '');

        if (folder.mode === 'subdir') {
          try {
            result = await this.startDownload(downloadUrl, `${folder.sub}/${leaf}`, null, null, null, blob.size);
          } catch (error) {
            console.warn(`Download into "${folder.sub}" was rejected (${error.message}); retrying in the download folder root`);
            result = null;
          }



          if (!result) {
            result = await this.startDownload(downloadUrl, leaf, null, null, null, blob.size);
            result.fellBackFrom = folder.sub;
          }
        } else {


          result = await this.startDownload(downloadUrl, leaf, null, folder.absolute || null, metadata, blob.size);
        }
      }

      if (result.savedPath) {


        await this.rememberHash(hash, filename, result.savedPath, true);
      }
      return result;
    } catch (error) {



      if (error && typeof error === 'object' && error.stack) {
        console.error('mergeChunks failed:', error.message, error.stack);
      }
      throw error;
    } finally {
      completeInflight();
      contentHashCompletions.delete(hash);
      contentHashesInFlight.delete(hash);
      if (objectUrl) {


        scheduleObjectUrlRevocation(
          (result && result.chromeDownloadId) || null, objectUrl);
      }
    }
  }






  async saveViaOffscreenLane(chunks, filename, expectedBytes, metadata) {
    const leaf = String(filename).replace(/^[\\/]+/, '');
    const folder = await pickDownloadFolder();
    const save = (name) => downloadViaOffscreenDocument(chunks, 'application/octet-stream', { filename: name })
      .then((chromeDownloadId) => this.resolveSavedPathResult(chromeDownloadId, saveDeadlineForBytes(expectedBytes))
        .then(({ savedPath, pathOutcome }) => {
          logNativeEvent('download-complete', {
            chromeDownloadId,
            savedPath,
            pathOutcome,
            via: 'offscreen'
          });
          return { chromeDownloadId, savedPath, pathOutcome };
        }));

    let result;
    if (folder.mode === 'subdir') {
      try {
        result = await save(`${folder.sub}/${leaf}`);
      } catch (error) {
        console.warn(`Offscreen download into "${folder.sub}" was rejected (${error.message}); retrying in the download folder root`);
        result = null;
      }


      if (!result) {
        result = await save(leaf);
        result.fellBackFrom = folder.sub;
      }
      return Object.assign(result, { absoluteTarget: null, metadata });
    }


    result = await save(leaf);
    return Object.assign(result, { absoluteTarget: folder.absolute || null, metadata });
  }

  async startDownload(url, filename, pageUrl = null, absoluteTarget = null, metadata = null, expectedBytes = null) {



    logNativeEvent('download-start', { url: redactUrl(url), filename, absoluteTarget: redactUrl(absoluteTarget) });



    const pairs = await downloadHeaderPairs(url, pageUrl);
    const ruleId = await applyDownloadHeaders(url, pairs);
    const options = {
      url,
      filename,
      conflictAction: 'uniquify',
      saveAs: false
    };
    if (pairs.length > 0) {
      options.headers = pairs;
    }
    let chromeDownloadId;
    try {
      chromeDownloadId = await chrome.downloads.download(options);
    } catch (error) {



      logNativeEvent('download-retry', {
        reason: error.message,
        filename: String(filename).slice(0, 200)
      });


      try {
        chromeDownloadId = await chrome.downloads.download({
          url,
          filename,
          conflictAction: 'uniquify',
          saveAs: false
        });
      } catch (retryError) {
        const combined = new Error(
          `${retryError.message} (the initial attempt with headers also failed: ${error.message})`);
        try { combined.cause = error; } catch (ignored) {   }
        throw combined;
      }
    }
    try {




      const { savedPath, pathOutcome } = await this.resolveSavedPathResult(
        chromeDownloadId, saveDeadlineForBytes(expectedBytes));
      logNativeEvent('download-complete', {
        chromeDownloadId,
        savedPath,
        pathOutcome
      });
      return { chromeDownloadId, savedPath, pathOutcome, absoluteTarget, metadata };
    } finally {
      await clearDownloadHeaders(ruleId);
    }
  }



  async deleteChunks(downloadId) {
    await this.whenReady();
    if (this.usingMemory) {
      for (const [key, chunk] of this.memory.chunks) {
        if (chunk.downloadId === downloadId) {
          this.memory.chunks.delete(key);
        }
      }
      for (const chunkIndex of (await this.mirrorGet(MEM_CHUNK_INDEX_PREFIX + downloadId)) || []) {
        await this.mirrorRemove(MEM_CHUNK_PREFIX + downloadId + ':' + chunkIndex);
      }
      await this.mirrorRemove(MEM_CHUNK_INDEX_PREFIX + downloadId);
      return;
    }

    const transaction = this.db.transaction(['chunks'], 'readwrite');
    const chunksStore = transaction.objectStore('chunks');
    const keys = await promisifyIdb(chunksStore.index('byDownloadId').getAllKeys(downloadId));
    await Promise.all(keys.map(key => promisifyIdb(chunksStore.delete(key))));
  }

  async deleteDownload(downloadId) {
    await this.whenReady();


    this.recordWrites.delete(downloadId);
    if (this.usingMemory) {
      this.memory.downloads.delete(downloadId);
      for (const [key, chunk] of this.memory.chunks) {
        if (chunk.downloadId === downloadId) {
          this.memory.chunks.delete(key);
        }
      }
      await this.deleteChunks(downloadId);
      await this.mirrorRemove(MEM_DL_PREFIX + downloadId);
      const ids = ((await this.mirrorGet(MEM_DLS_KEY)) || []).filter(value => value !== downloadId);
      await this.mirrorSet(MEM_DLS_KEY, ids);
      return;
    }

    const transaction = this.db.transaction(['downloads', 'chunks'], 'readwrite');
    const downloadsStore = transaction.objectStore('downloads');
    const chunksIndex = transaction.objectStore('chunks').index('byDownloadId');

    await promisifyIdb(downloadsStore.delete(downloadId));

    const keys = await promisifyIdb(chunksIndex.getAllKeys(downloadId));
    const chunksStore = transaction.objectStore('chunks');
    await Promise.all(keys.map(key =>
      promisifyIdb(chunksStore.delete(key))
    ));
  }

  async getAllDownloads() {
    await this.whenReady();
    if (this.usingMemory) {
      const ids = new Set([
        ...((await this.mirrorGet(MEM_DLS_KEY)) || []),
        ...this.memory.downloads.keys()
      ]);
      const out = [];
      for (const id of ids) {
        const record = await this.getDownload(id);
        if (record) {
          out.push(record);
        }
      }
      return out;
    }

    const transaction = this.db.transaction(['downloads'], 'readonly');
    return promisifyIdb(transaction.objectStore('downloads').getAll());
  }

  async getActiveDownloads() {
    const downloads = await this.getAllDownloads();
    return downloads.filter(download =>
      download.status === 'pending' || download.status === 'downloading'
    );
  }

  async clearAll() {



    if (this.usingMemory) {
      this.memory.downloads.clear();
      this.memory.chunks.clear();



      try {
        const all = await chrome.storage.local.get(null);
        const doomed = Object.keys(all).filter((key) =>
          key.startsWith(MEM_DL_PREFIX) || key.startsWith(MEM_CHUNK_PREFIX) ||
          key.startsWith(MEM_CHUNK_INDEX_PREFIX) || key === MEM_DLS_KEY);
        if (doomed.length) {
          await chrome.storage.local.remove(doomed);
        }
      } catch (error) {
        logNativeEvent('clear-all-mirror-sweep-failed', { reason: String(error && error.message || error) });
      }
      return;
    }

    const transaction = this.db.transaction(['downloads', 'chunks'], 'readwrite');
    const downloadsStore = transaction.objectStore('downloads');
    const chunksStore = transaction.objectStore('chunks');

    await Promise.all([
      promisifyIdb(downloadsStore.clear()),
      promisifyIdb(chunksStore.clear())
    ]);
  }

  async getStats() {




    let statsResetAt = 0;
    try {
      const stored = await chrome.storage.local.get('statsResetAt');
      statsResetAt = stored.statsResetAt || 0;
    } catch (error) {
      console.warn('Stats reset marker unavailable:', error.message);
    }

    const downloads = (await this.getAllDownloads())
      .filter(download => !statsResetAt || (download.created || 0) > statsResetAt);
    let storageUsedBytes = 0;
    for (const download of downloads) {
      if (download.status === 'complete' || download.status === 'downloading') {
        storageUsedBytes += download.totalSize || 0;
      }
    }

    return {
      totalDownloads: downloads.length,
      successfulDownloads: downloads.filter(d => d.status === 'complete').length,
      failedDownloads: downloads.filter(d => d.status === 'failed').length,
      storageUsedMB: Math.round(storageUsedBytes / (1024 * 1024)),
      inMemory: this.usingMemory
    };
  }

  async checkStorageQuota() {
    try {

      if (this.usingMemory) {
        const downloads = await this.getAllDownloads();
        return {
          maxQuotaBytes: 0,
          currentUsageBytes: downloads.reduce((sum, d) => sum + (d.totalSize || 0), 0),
          usagePercent: 0,
          quotaPercent: 0,
          inMemory: true
        };
      }

      const settings = await chrome.storage.local.get('maxStorageQuota');
      const maxQuotaBytes = (settings.maxStorageQuota || DEFAULT_SETTINGS.maxStorageQuota) * 1024 * 1024;

      let currentUsageBytes = 0;
      let availableBytes = maxQuotaBytes;

      if (navigator.storage && navigator.storage.estimate) {
        const estimate = await navigator.storage.estimate();
        currentUsageBytes = estimate.usage || 0;
        availableBytes = estimate.quota || maxQuotaBytes;
      } else {
        const downloads = await this.getAllDownloads();
        currentUsageBytes = downloads.reduce((sum, d) => sum + (d.totalSize || 0), 0);
      }

      const usagePercent = availableBytes > 0 ? (currentUsageBytes / availableBytes) * 100 : 0;
      const quotaPercent = maxQuotaBytes > 0 ? (currentUsageBytes / maxQuotaBytes) * 100 : 0;

      if (quotaPercent > 85) {
        await this.cleanupOldDownloads(maxQuotaBytes, currentUsageBytes);
      }

      return {
        maxQuotaBytes,
        currentUsageBytes,
        usagePercent: Math.round(usagePercent),
        quotaPercent: Math.round(quotaPercent)
      };
    } catch (error) {
      console.error('Storage quota check failed:', error);
      return { maxQuotaBytes: 0, currentUsageBytes: 0, usagePercent: 0, quotaPercent: 0 };
    }
  }

  async cleanupOldDownloads(maxQuotaBytes, currentUsageBytes) {
    try {
      const downloads = await this.getAllDownloads();
      const cleanable = downloads
        .filter(d => d.status === 'complete')
        .sort((a, b) => (a.lastModified || a.created || 0) - (b.lastModified || b.created || 0));

      let spaceNeeded = currentUsageBytes - (maxQuotaBytes * 0.8);
      let reclaimedCount = 0;




      for (const download of cleanable) {
        if (spaceNeeded <= 0) {
          break;
        }
        try {
          await this.deleteChunks(download.id);
          spaceNeeded -= download.totalSize || 0;
          reclaimedCount += 1;
        } catch (error) {
          console.error('Failed to drop old chunk staging:', error);
        }
      }
      if (reclaimedCount > 0) {
        console.warn(
          `Storage quota: dropped chunk staging for ${reclaimedCount} completed ` +
          'download(s); their records were kept for dedup'
        );
      }
    } catch (error) {
      console.error('Storage cleanup failed:', error);
    }
  }
}

class PriorityQueue {
  constructor() {
    this.items = [];
  }





  enqueue(element) {
    if (element && element.id !== undefined) {
      this.items = this.items.filter(item => item.id !== element.id);
    }
    this.items.push(element);
    this.items.sort((a, b) => b.priority - a.priority);
  }

  dequeue() {
    return this.items.shift();
  }

  find(id) {
    return this.items.find(item => item.id === id) || null;
  }

  size() {
    return this.items.length;
  }

  remove(id) {
    this.items = this.items.filter(item => item.id !== id);
  }
}



const MPD_TO_M3U8_HOSTS = new Set(['justfor.fans']);




function isRateLimited(error) {
  const message = String((error && error.message) || error);
  return /\b(?:status:|HTTP)\s*429\b/i.test(message) ||
    /\btoo many requests\b/i.test(message);
}

function isExpiredOrBlocked(error) {
  const message = String((error && error.message) || error);


  if (error && error.blocked === true) {
    return true;
  }







  return /\b(?:status:|HTTP)\s*(401|403|404|410)\b/i.test(message) ||
    /\b(unauthorized|forbidden|gone)\b/i.test(message);
}






function payloadMismatch(message) {
  const error = new Error(message);
  error.blocked = true;
  error.dropClass = DROP_CLASSES.PAYLOAD_NOT_MEDIA;
  return error;
}





function friendlyTerminalMessage(error) {
  if (error && error.blocked === true && /server returned/i.test(error.message || '')) {
    const type = (String(error.message).match(/server returned ([^ ]+)/i) || [])[1] || 'an unexpected response';
    return `Blocked by the site (${type} instead of media) � nothing was saved. Try re-harvesting via the page, or use yt-dlp.`;
  }
  if (error && error.dropClass === DROP_CLASSES.DRM_UNARMED) {
    return 'Widevine unarmed — the stream is encrypted and this install has no '
      + 'device blob plus licence URL configured. Set both in Options (Widevine '
      + 'section), let the page player arm it, or use Download with yt-dlp. '
      + 'Nothing was saved.';
  }
  return error && error.message ? error.message : String(error);
}




function parseDashManifest(mpdText, downloadTask) {
  const resolveUrl = (raw, base) => {
    if (!raw) { return null; }
    try { return new URL(raw, base || downloadTask.url).href; }
    catch { return null; }
  };

  const collectBestRepresentation = (requireVideo) => {
    let best = null;
    let container = '';
    const adaptationRegex = /<AdaptationSet\b[^>]*(?:\/>|>[\s\S]*?<\/AdaptationSet>)/g;
    let setMatch;
    while ((setMatch = adaptationRegex.exec(mpdText)) !== null) {
      const setText = setMatch[0];
      const setMime = (setText.match(/mimeType="([^"]+)"/) || [])[1] || '';
      if (requireVideo && !setMime.startsWith('video/')) { continue; }
      const repRegex = /<Representation\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Representation>)/g;
      let repMatch;
      while ((repMatch = repRegex.exec(setText)) !== null) {
        const attrs = repMatch[1];
        const mimeType = (attrs.match(/mimeType="([^"]+)"/) || [])[1] || setMime;
        if (requireVideo && !mimeType.startsWith('video/')) { continue; }
        const bandwidth = parseInt((attrs.match(/bandwidth="(\d+)"/) || [])[1] || '0', 10);
        const height = parseInt((attrs.match(/height="(\d+)"/) || [])[1] || '0', 10);
        if (!best || height > best.height || (height === best.height && bandwidth > best.bandwidth)) {
          best = { bandwidth, height, attrs, body: repMatch[2] || '' };
          container = setText;
        }
      }
    }
    return best ? { best, container } : null;
  };



  const videoResult = collectBestRepresentation(true);
  const result = videoResult || collectBestRepresentation(false);
  if (!result) { throw new Error('No representations found in MPD'); }

  const { best: bestRep, container: repContainer } = result;
  downloadTask.quality = qualityMarker(bestRep);
  downloadTask.qualityMetadata = contentQuality(bestRep);
  const repId = (bestRep.attrs.match(/id="([^"]+)"/) || [])[1] || '';

  const repBase = (bestRep.body.match(/<BaseURL>([^<]+)<\/BaseURL>/) || [])[1] ||
    (repContainer.match(/<BaseURL>([^<]+)<\/BaseURL>/) || [])[1] || (mpdText.match(/<BaseURL>([^<]+)<\/BaseURL>/) || [])[1];

  const expand = (template, number) => expandSegmentTemplate(template, repId, number);

  let initUrl = null;
  const segmentUrls = [];

  const segmentListMatch = bestRep.body.match(/<SegmentList\b[^>]*>([\s\S]*?)<\/SegmentList>/) || repContainer.match(/<SegmentList\b[^>]*>([\s\S]*?)<\/SegmentList>/);
  const templateMatch = bestRep.body.match(/<SegmentTemplate([^>]*?)(?:\/>|>([\s\S]*?)<\/SegmentTemplate>)/) || repContainer.match(/<SegmentTemplate([^>]*?)(?:\/>|>([\s\S]*?)<\/SegmentTemplate>)/);

  if (segmentListMatch) {
    const block = segmentListMatch[0];
    const initAttr = block.match(/<Initialization[^>]*sourceURL=["']([^"']+)["']/);
    if (initAttr) { initUrl = resolveUrl(expand(initAttr[1], 0), repBase); }
    const urlRegex = /<SegmentURL[^>]*media=["']([^"']+)["']/g;
    let urlMatch;
    while ((urlMatch = urlRegex.exec(block)) !== null) {
      const url = resolveUrl(expand(urlMatch[1], 0), repBase);
      if (url) { segmentUrls.push(url); }
    }
  } else if (templateMatch) {
    const templateAttrs = templateMatch[1] || '';
    const templateBody = templateMatch[2] || '';
    const mediaTemplate = (templateAttrs.match(/media=["']([^"']+)["']/) || [])[1];
    const initTemplate = (templateAttrs.match(/initialization=["']([^"']+)["']/) || [])[1];
    if (initTemplate) { initUrl = resolveUrl(expand(initTemplate, 0), repBase); }
    if (mediaTemplate) {
      const startNumber = parseInt((templateAttrs.match(/startNumber="(\d+)"/) || [])[1] || '1', 10);
      const timelineMatch = templateBody.match(/<SegmentTimeline>([\s\S]*?)<\/SegmentTimeline>/);
      if (timelineMatch) {
        let number = startNumber;
        const sRegex = /<S\b([^>]*?)\/>/g;
        let sMatch;
        while ((sMatch = sRegex.exec(timelineMatch[1])) !== null) {
          const sAttrs = sMatch[1] || '';
          const repeat = parseInt((sAttrs.match(/r="(\d+)"/) || [])[1] || '0', 10);
          for (let k = 0; k < repeat + 1; k++) {
            const url = resolveUrl(expand(mediaTemplate, number), repBase);
            if (url) { segmentUrls.push(url); }
            number++;
          }
        }
      } else {
        const duration = parseInt((templateAttrs.match(/duration="(\d+)"/) || [])[1] || '0', 10);
        const timescale = parseInt((templateAttrs.match(/timescale="(\d+)"/) || [])[1] || '1', 10);
        const durationAttr = (mpdText.match(/mediaPresentationDuration="([^"]+)"/) || [])[1];
        const totalSeconds = parseIsoDuration(durationAttr);


        const windowAttr = (mpdText.match(/timeShiftBufferDepth="([^"]+)"/) || [])[1];
        const windowSeconds = totalSeconds > 0 ? totalSeconds : windowAttr ? parseIsoDuration(windowAttr) : ((downloadTask && downloadTask.liveBudgetMs) ? downloadTask.liveBudgetMs / 1000 : LIVE_RECORD_BUDGET_MS / 1000);
        const count = duration > 0 ? Math.ceil((windowSeconds * timescale) / duration) : 0;
        for (let i = 0; i < count; i++) {
          const url = resolveUrl(expand(mediaTemplate, startNumber + i), repBase);
          if (url) { segmentUrls.push(url); }
        }
      }
    }
  } else if (repBase) {

    const url = resolveUrl(repBase, null);
    if (url) { segmentUrls.push(url); }
  }

  return { initUrl, segmentUrls };
}








async function downloadViaHub(downloadTask) {
  try {



    if (downloadTask && downloadTask.hubSkipped === true) {
      return null;
    }
    return (await hubEnqueue(downloadTask)) || null;
  } catch (error) {
    console.warn('Hub enqueue threw, falling back to the browser engine:', error.message);
    return null;
  }
}





async function smartSelectorTextFor(downloadOptions, rule, primaryUrl) {
  const fallback = downloadOptions.selectorText || null;
  if (!rule || !rule.selector || fallback || !Number.isFinite(downloadOptions.tabId) ||
      !chrome.tabs || typeof chrome.tabs.sendMessage !== 'function') {
    return fallback;
  }
  try {
    const response = await chrome.tabs.sendMessage(downloadOptions.tabId, {
      action: 'smartNamingSelector',
      selector: rule.selector,
      mediaUrl: primaryUrl,
      pageUrl: downloadOptions.pageUrl || null,
      itemTitle: downloadOptions.title || null
    });
    return response && response.text ? String(response.text).slice(0, 180) : fallback;
  } catch (error) {
    return fallback;
  }
}




async function smartDocumentTitleFor(downloadOptions, rule) {
  if (!rule || !rule.force_doc_title) return null;
  const fallback = downloadOptions.sharedFallbackTitle || null;
  if (!Number.isFinite(downloadOptions.tabId) || !chrome.tabs ||
      typeof chrome.tabs.sendMessage !== 'function') {
    return fallback;
  }
  try {
    const response = await chrome.tabs.sendMessage(downloadOptions.tabId, {
      action: 'smartNamingDocumentTitle'
    });
    return response && response.title ? String(response.title).slice(0, 180) : fallback;
  } catch (error) {
    return fallback;
  }
}

async function recordQualityEvent(engine, dropClass, from, to, reason = null) {
  if (dropClass === DROP_CLASSES.QUALITY_UPGRADE && previewEvidence(from) && !previewEvidence(to)) {
    const previewEvent = await recordQualityEvent(engine, DROP_CLASSES.PREVIEW_SUPERSEDED, from, to, 'full sibling arrived');
    from = { ...from, qualityEvents: [...(from.qualityEvents || []), previewEvent] };
  }
  const event = contentQualityEvent(dropClass, from, to, reason);
  const pageUrl = (to && to.pageUrl) || (from && from.pageUrl) || null;
  funnelStage(pageUrl, dropClass, 1);
  funnelItem(pageUrl, {
    url: (to && to.url) || (from && from.url),
    key: (to && to.canonicalKey) || (from && from.canonicalKey) || (to && to.url) || (from && from.url),
    kind: (to && to.kind) || (from && from.kind) || 'video'
  }, dropClass, dropClass);
  logNativeEvent(dropClass, { from: event.from, to: event.to, reason, pageUrl: redactUrl(pageUrl) });
  if (from && from.id) {
    const qualityEvents = [...(from.qualityEvents || []), event].slice(-20);
    await engine.updateDownloadIgnoreMissing(from.id, { qualityEvents, lastQualityEvent: event }).catch(() => {});
  }
  return event;
}

async function swapQueuedQuality(engine, contest, downloadOptions, primaryUrl, canonicalKey, assetKey) {
  const existing = contest.existing;
  if (!existing || existing.status !== 'pending' || engine.activeDownloads.has(existing.id)) return null;
  const task = engine.downloadQueue.items.find(item => item && item.id === existing.id);
  if (!task) return null;
  const previous = { ...existing, qualityEvents: [...(existing.qualityEvents || [])] };
  engine.downloadQueue.remove(existing.id);
  const patch = {
    url: primaryUrl,
    urls: downloadOptions.urls || null,
    canonicalKey,
    assetKey,
    pageUrl: downloadOptions.pageUrl || existing.pageUrl || null,
    quality: downloadOptions.quality || qualityMarker(downloadOptions),
    qualityMetadata: downloadOptions.qualityMetadata || contentQuality(downloadOptions),
    qualityAlternatives: downloadOptions.qualityAlternatives || [downloadOptions],
    origin: downloadOptions.origin || existing.origin || 'direct',
    chaseDepth: Number.isFinite(downloadOptions.chaseDepth) ? downloadOptions.chaseDepth : existing.chaseDepth || 0,
    chaseUrl: downloadOptions.chaseUrl || existing.chaseUrl || null,
    runId: downloadOptions.runId || existing.runId || null,
    sourceTabs: downloadOptions.sourceTabs || existing.sourceTabs || null,
    sourceTabIds: downloadOptions.sourceTabIds || existing.sourceTabIds || null
  };
  Object.assign(task, patch);
  await engine.storage.updateDownload(existing.id, patch).catch(() => {});
  const qualityMeta = {
    quality: patch.quality,
    qualityMetadata: patch.qualityMetadata
  };
  await rememberDownloadKey(canonicalKey, 'pending', qualityMeta);
  if (assetKey) await rememberDownloadKey(assetKey, 'pending', qualityMeta);
  await recordQualityEvent(engine, DROP_CLASSES.QUALITY_UPGRADE, previous, { ...downloadOptions, url: primaryUrl, canonicalKey, assetKey }, 'higher-quality candidate replaced the queued claim');
  engine.downloadQueue.enqueue(task);
  return existing.id;
}

class DownloadEngine {
  constructor() {
    this.downloadQueue = new PriorityQueue();
    this.concurrentDownloads = DEFAULT_SETTINGS.concurrentDownloads;




    this.configuredConcurrency = DEFAULT_SETTINGS.concurrentDownloads;
    this.torHalvedConcurrency = false;
    this.chunkSize = DEFAULT_SETTINGS.chunkSize * 1024 * 1024;
    this.maxRetryAttempts = DEFAULT_SETTINGS.retryAttempts;
    this.activeDownloads = new Map();
    this.hostActive = new Map();
    this.rateLimitedUntil = {};
    this.queueDrainScheduled = false;
    this.idleDrains = 0;
    this.storage = new DownloadStorage();
  }

  async initialize() {
    await this.storage.initialize();
    await this.migrateContentHashIndex();
    await this.migrateFilenameTemplate();
    await this.migrateHubDefault();
    await this.loadSettings();
    await this.recoverPendingDownloads();
  }







  async migrateFilenameTemplate() {
    try {
      const stored = await chrome.storage.local.get('filenameTemplate');
      if (stored.filenameTemplate === '%(title)s.%(ext)s') {
        await chrome.storage.local.set({
          filenameTemplate: DEFAULT_SETTINGS.filenameTemplate
        });
      }
    } catch (error) {

    }
  }






  async migrateHubDefault() {
    try {
      const stored = await chrome.storage.local.get(['useHub', 'hubDefaultOn']);
      if (stored.hubDefaultOn) return;
      const values = { hubDefaultOn: true };
      if (stored.useHub === false) {
        values.useHub = DEFAULT_SETTINGS.useHub;
      }
      await chrome.storage.local.set(values);
    } catch (error) {

    }
  }

  async migrateContentHashIndex() {
    let legacy;
    try {
      const stored = await chrome.storage.local.get('contentHashIndex');
      legacy = stored && stored.contentHashIndex;
    } catch (error) {
      return;
    }    if (!legacy || typeof legacy !== 'object') return;
    const rows = Object.entries(legacy);
    if (rows.length === 0) return;    for (let index = 0; index < rows.length; index++) {
      const [hash, entry] = rows[index];
      if (!/^[0-9a-f]{64}$/.test(hash) || !entry) continue;
      await this.storage.rememberHash(hash, entry.filename, entry.savedPath);
    }
    try {
      await chrome.storage.local.remove('contentHashIndex');
    } catch (error) {

    }
    console.log(`Migrated ${rows.length} content hashes into the download database`);
  }




  async recoverPendingDownloads() {
    try {
      const known = new Set([
        ...Array.from(this.activeDownloads.keys()),
        ...this.downloadQueue.items.map(task => task.id)
      ]);

      const downloads = await this.storage.getAllDownloads();








      const recoverable = []; const strandedYtDlp = [];
      for (const record of downloads) {




        const startedAt = Number(record.startTime) || 0;
        if (!(record.viaYtDlp || record.jobId) && startedAt > 0 && Date.now() - startedAt < STALE_INDEX_ENTRY_MS) continue;




        if (!['pending', 'downloading', 'awaiting-session'].includes(record.status)) continue;



        const dropReason = record.dropClass || record.skipReason || record.reason || null;
        const sessionParked = dropReason === DROP_CLASSES.AWAITING_SESSION || dropReason === DROP_CLASSES.LINK_EXPIRED;
        if (record.status === 'pending' && !known.has(record.id) && dropReason && !sessionParked) {
          const skipped = record.skipReason || [DROP_CLASSES.PREVIEW_SUPERSEDED, DROP_CLASSES.DUPLICATE, DROP_CLASSES.CHASE_BUDGET_EXCEEDED].includes(dropReason);
          await this.updateDownloadIgnoreMissing(record.id, { status: skipped ? 'skipped' : 'failed' }).catch(() => {});
          continue;
        }
        if (record.viaYtDlp || record.jobId) {
          if (!nativeJobs.has(record.jobId) && Date.now() - (record.startTime || 0) > 15000) strandedYtDlp.push(record);
          continue;
        }
        if (!known.has(record.id)) recoverable.push(record);
      }      for (const task of recoverable) {





        task.status = 'pending';


        if (isOnionUrl(task.url) && (!Number.isFinite(task.tabId) || task.pageUrl)) {
          const resolvedTabId = await tabIdForPageUrl(task.pageUrl || task.url).catch(() => null);
          if (resolvedTabId !== null) {
            task.tabId = resolvedTabId;
          }
        }
        await this.storage.updateDownload(task.id, { status: 'pending', tabId: task.tabId });
        this.downloadQueue.enqueue(task);
      }

      for (const stale of strandedYtDlp) {


        for (const pageUrl of (stale.urls && stale.urls.length ? stale.urls : [stale.url])) {
          const key = normalizeMediaUrl(pageUrl);
          if (key) await forgetDownloadKey(key);
        }        await this.storage.updateDownload(stale.id, {
          status: 'failed',
          errorMessage: 'The yt-dlp job ended when its browser tab closed; the file may still have finished in the output folder'
        });
      }      if (strandedYtDlp.length > 0) console.log(`Marked ${strandedYtDlp.length} stranded yt-dlp download(s) failed`);      if (recoverable.length > 0) {
        console.log(`Recovered ${recoverable.length} pending download(s)`);
      }





      Promise.resolve(this.processQueue()).catch(() => {});
    } catch (error) {
      console.error('Failed to recover pending downloads:', error);
    }
  }

  async loadSettings() {
    try {      const settings = await chrome.storage.local.get([
        'concurrentDownloads', 'chunkSize', 'retryAttempts', 'sendReferer', 'torProxy'
      ]);      this.concurrentDownloads = coerceNumericSetting(settings.concurrentDownloads, 'concurrentDownloads');


      this.configuredConcurrency = this.concurrentDownloads;
      this.torHalvedConcurrency = false;

      if (settings.torProxy) {
        const torAware = torAwareConcurrency(this.concurrentDownloads, null, settings.torProxy);
        this.torHalvedConcurrency = torAware !== this.concurrentDownloads;
        this.concurrentDownloads = torAware;
      }
      this.chunkSize = coerceNumericSetting(settings.chunkSize, 'chunkSize') * 1024 * 1024;
      this.maxRetryAttempts = coerceNumericSetting(settings.retryAttempts, 'retryAttempts');
      sendRefererHeaders = settings.sendReferer !== false;
    } catch (error) {
      console.error('Failed to load download engine settings:', error);
    }
  }




  async addToQueue(downloadOptions, report) {


    if (Array.isArray(downloadOptions.urls) &&
        downloadOptions.urls.some(link => looksLikePageUrl(link))) {
      logNativeEvent('queue-anomaly-urls', {
        url: redactUrl(downloadOptions.url),
        urls: downloadOptions.urls.map(redactUrl),
        origin: (new Error().stack || '').split('\n').slice(1, 5).join(' | ')
      });
    }





    await loadAdapters();
    const redgifsJsonUrl = redgifsJsonUrlRe();
    if (redgifsJsonUrl.test(downloadOptions.url || '') ||
        (Array.isArray(downloadOptions.urls) && downloadOptions.urls.some(link => redgifsJsonUrl.test(link)))) {
      const unwrapped = { ...downloadOptions };
      unwrapped.url = await redGifsFileFor(downloadOptions.url || '');
      if (Array.isArray(downloadOptions.urls)) {
        unwrapped.urls = await Promise.all(downloadOptions.urls.map(link => redGifsFileFor(link)));
      }
      downloadOptions = unwrapped;
    }



    if (SEXCOM_MASTER_URL.test(downloadOptions.url || '')) {
      downloadOptions = {
        ...downloadOptions,
        url: await sexComReachableMaster(downloadOptions.url, downloadOptions.pageUrl)
      };
    }
    const primaryUrl = downloadOptions.url ||
      (downloadOptions.urls && downloadOptions.urls.length > 0 ? downloadOptions.urls[0] : '');




    const canonicalKey = normalizeMediaUrl(primaryUrl) || primaryUrl;
    const derived = downloadOptions.videoId ? null
      : deriveVideoId(primaryUrl, downloadOptions.pageUrl);
    const videoId = downloadOptions.videoId ||
      (derived ? (derived.fromPage ? `${derived.id}-${shortUrlHash(primaryUrl)}` : derived.id) : null) ||
      shortUrlHash(primaryUrl);
    const assetIdentity = isImageMedia({ url: primaryUrl })
      ? shortUrlHash(canonicalKey)




      : (derived && derived.fromLeaf === false
        ? `${videoId}-${shortUrlHash(primaryUrl)}`
        : videoId);
    const assetKey = assetRegistryKey(deriveSiteName(downloadOptions.pageUrl || primaryUrl), assetIdentity);
    const admissionItem = { ...downloadOptions, url: primaryUrl, canonicalKey, assetKey };
    let purityDrop = classifyContentItem(admissionItem, { pageUrl: downloadOptions.pageUrl || null });



    if (purityDrop === DROP_CLASSES.SITE_CHROME &&
        (downloadOptions.scan !== true || downloadOptions.force === true)) {
      purityDrop = null;
    }
    if (purityDrop) {
      logNativeEvent('queue-junk', { reason: purityDrop, key: shortKey(canonicalKey) });
      noteRunJunk(downloadOptions.pageUrl || null);
      funnelItem(downloadOptions.pageUrl, { url: primaryUrl, key: canonicalKey, kind: downloadOptions.kind }, purityDrop, purityDrop);
      if (report) {
        report.junk = purityDrop;
        report.dropClass = purityDrop;
      }
      return null;
    }









    if (downloadOptions.kind === 'video' && isImageMedia({ url: primaryUrl })) {
      const claim = String(downloadOptions.mimeType || '');
      if (!/^(?:video|audio)\//i.test(claim)) {
        console.log('Queue junk: still image on a video task:', primaryUrl.slice(0, 80));
        logNativeEvent('queue-junk', {
          reason: DROP_CLASSES.STILL_IMAGE,
          key: shortKey(canonicalKey)
        });
        noteRunJunk(downloadOptions.pageUrl || null);
        if (report) {
          report.junk = DROP_CLASSES.STILL_IMAGE;
        }
        return null;
      }
    }




    const isPreviewUrl = previewEvidence(admissionItem);
    const ownerMediaId = (deriveVideoId(primaryUrl, downloadOptions.pageUrl) || {}).id || null;
    const qualityRecords = await this.storage.getAllDownloads().catch(() => []);
    let qualityContest = contentQualityContest(admissionItem, qualityRecords);
    if (qualityContest.verdict === 'drop') {
      console.log('Queue skip: preview superseded by full identity', shortKey(canonicalKey));
      logNativeEvent('queue-skip', { reason: qualityContest.dropClass, key: shortKey(canonicalKey) });
      noteRunDedup(downloadOptions.pageUrl || null);
      funnelItem(downloadOptions.pageUrl, { url: primaryUrl, key: canonicalKey, kind: downloadOptions.kind }, qualityContest.dropClass, qualityContest.dropClass);
      if (report) {
        report.previewSuperseded = true;
        report.dropClass = qualityContest.dropClass;
      }
      return null;
    }





    if (downloadOptions.scan === true && !downloadOptions.force &&
        isImageMedia({ url: primaryUrl })) {
      const keyword = siteArtKeyword(primaryUrl);
      if (keyword) {
        console.log('Queue junk: scanned page art skipped:', keyword, primaryUrl.slice(0, 80));
        logNativeEvent('queue-junk', {
          reason: keyword,
          key: shortKey(canonicalKey)
        });
        noteRunJunk(downloadOptions.pageUrl || null);
        if (report) {
          report.junk = DROP_CLASSES.SITE_CHROME;
          report.dropClass = DROP_CLASSES.SITE_CHROME;
        }
        return null;
      }
    }





    if (!downloadOptions.force) {
      const recentFailure = failureMemoryEntry(canonicalKey);
      if (recentFailure) {
        console.log("Queue skip: URL 403'd earlier this session, awaiting re-harvest", shortKey(canonicalKey), recentFailure.reason);
        logNativeEvent('queue-skip', {
          reason: DROP_CLASSES.SIGNATURE_EXPIRED,
          key: shortKey(canonicalKey)
        });
        noteRunJunk(downloadOptions.pageUrl || null);
        if (report) {
          report.signatureExpired = true;
        }
        return null;
      }
    }





    const recent = await getRecentDownloadKeys();
    const indexHit = recent[canonicalKey] || (assetKey ? recent[assetKey] : null) || null;
    if (!qualityContest.existing && indexHit && indexHit.qualityMetadata) {
      qualityContest = contentQualityContest(admissionItem, [{
        url: primaryUrl,
        pageUrl: downloadOptions.pageUrl || null,
        canonicalKey,
        assetKey,
        status: indexHit.status === 'complete' ? 'complete' : 'pending',
        quality: indexHit.quality || null,
        qualityMetadata: indexHit.qualityMetadata
      }]);
    }



    if (downloadOptions.force && indexHit) {


      logNativeEvent('queue-force', {
        key: shortKey(canonicalKey),
        status: indexHit.status || null
      });
    }
    if (!downloadOptions.force && indexHit) {
      if (await indexEntryIsStale(indexHit)) {


        console.log('Queue dedup: index claim is stale, re-queueing', shortKey(canonicalKey), indexHit.status);
        if (indexHit.unbackedClaim) {




          await rememberDownloadKey(canonicalKey, indexHit.status || 'complete', {
            size: indexHit.size,
            path: indexHit.path,
            escalate: true
          });
          if (assetKey && assetKey !== canonicalKey) {
            await forgetDownloadKey(assetKey);
          }
        } else {
          await forgetDownloadKey(canonicalKey);
          if (assetKey) {
            await forgetDownloadKey(assetKey);
          }
        }
        if (report) {
          report.stale = indexHit.status;
          if (indexHit.unbackedClaim) {
            report.escalated = true;
          }
        }
      } else if (qualityContest.verdict === 'upgrade') {
        const swapped = await swapQueuedQuality(this, qualityContest, downloadOptions, primaryUrl, canonicalKey, assetKey);
        if (swapped) {
          if (report) report.qualityUpgrade = { from: qualityContest.from, to: qualityContest.to };
          return swapped;
        }


        await recordQualityEvent(this, DROP_CLASSES.QUALITY_UPGRADE, qualityContest.existing, admissionItem, 'higher-quality candidate arrived');
        if (report) report.qualityUpgrade = { from: qualityContest.from, to: qualityContest.to };
      } else {
        console.log('Queue dedup: already downloaded', shortKey(canonicalKey));


        logNativeEvent('queue-dedup', {
          reason: 'index',
          key: shortKey(canonicalKey),
          status: indexHit.status || null,
          path: indexHit.path || null
        });
        noteRunDedup(downloadOptions.pageUrl || null);
        if (report) {
          report.deduped = 'index';
        }
        return null;
      }
    }

    try {
      const existing = await this.storage.getAllDownloads();





      for (const stale of existing) {
        if (!stale || !['pending', 'downloading'].includes(stale.status)) continue;
        if (this.activeDownloads.has(stale.id)) continue;
        const startedAt = Number(stale.startTime) || 0;
        if (startedAt > 0 && Date.now() - startedAt > STALE_INDEX_ENTRY_MS) {
          await this.updateDownloadIgnoreMissing(stale.id, {
            status: 'failed',
            errorMessage: 'interrupted when the browser worker stopped'
          }).catch(() => {});
        }
      }
      const current = await this.storage.getAllDownloads();
      const contested = qualityContest.existing ? current.find(record => record &&
        record.id === qualityContest.existing.id &&
        ['pending', 'downloading', 'complete'].includes(record.status)) : null;
      const duplicate = contested || current.find(record => record &&
        (record.canonicalKey === canonicalKey || (assetKey && record.assetKey === assetKey)) &&
        ['pending', 'downloading', 'complete'].includes(record.status));
      if (duplicate) {
        if (qualityContest.verdict === 'upgrade') {
          const swapped = await swapQueuedQuality(this, qualityContest, downloadOptions, primaryUrl, canonicalKey, assetKey);
          if (swapped) {
            if (report) report.qualityUpgrade = { from: qualityContest.from, to: qualityContest.to };
            return swapped;
          }
          await recordQualityEvent(this, DROP_CLASSES.QUALITY_UPGRADE, qualityContest.existing, admissionItem, 'higher-quality candidate arrived');
          if (report) report.qualityUpgrade = { from: qualityContest.from, to: qualityContest.to };
        } else {
          console.log('Queue dedup: already have', shortKey(canonicalKey), '(', duplicate.status, ')');
          logNativeEvent('queue-dedup', {
            reason: 'record',
            key: shortKey(canonicalKey),
            status: duplicate.status,
            id: duplicate.id
          });
          noteRunDedup(downloadOptions.pageUrl || null);


          if (report) { report.deduped = 'record'; }
          return duplicate.id;
        }
      }
    } catch (error) {
      console.warn('Queue dedup check failed; queueing anyway:', error.message);
    }

    const downloadId = await this.storage.createDownload();


    const naming = await chrome.storage.local.get(['namingTemplate', 'smartNamingRules']);



    naming.smartRules = smartRulesFromConfig(naming.smartNamingRules);
    const smartRule = matchSmartRule(naming.smartRules, downloadOptions.pageUrl || primaryUrl);
    const selectorText = await smartSelectorTextFor(downloadOptions, smartRule, primaryUrl);
    const documentTitle = await smartDocumentTitleFor(downloadOptions, smartRule);
    const namingTitle = documentTitle || downloadOptions.title;





    const needsAssetSuffix = downloadOptions.uniqueSuffix === true ||
      galleryAssetNeedsSuffix({ ...downloadOptions, title: namingTitle }, canonicalKey, assetKey);






    const metadata = downloadOptions.metadata || {};
    const enriched = {
      figcaption: metadata.figcaption || null, figure: metadata.figure || null,
      alt: metadata.alt || null, ariaLabel: metadata.ariaLabel || null,
      datasetName: metadata.datasetName || null, jsonLdName: metadata.jsonLdName || null,
      nextDataAlt: metadata.nextDataAlt || null,
      contentDispositionName: downloadOptions.contentDispositionName || metadata.contentDispositionName || null,
      pageTitle: downloadOptions.sharedFallbackTitle || null,
      title: namingTitle || null,
      contentType: downloadOptions.mimeType || metadata.contentType || null
    };


    const observedExt = extensionFromContentType(enriched.contentType);
    const urlExt = deriveExtension(downloadOptions.filename || primaryUrl) || 'mp4';
    const composed = buildDownloadFilename({
      template: naming.namingTemplate,
      smartRules: naming.smartRules || null,
      selector: selectorText,
      title: namingTitle,
      id: videoId,



      url: primaryUrl,


      pageUrl: downloadOptions.pageUrl || null,
      uniqueSuffix: documentTitle ? false : needsAssetSuffix,
      site: deriveSiteName(downloadOptions.pageUrl || primaryUrl),
      ext: observedExt || urlExt,
      quality: downloadOptions.quality,
      page: downloadOptions.pageUrl,
      fallback: filenameFromUrl(primaryUrl),

      sources: documentTitle ? null : enriched,
      index: Number.isFinite(downloadOptions.index) ? downloadOptions.index : 0
    });
    const smartDirectory = smartDirectoryFor(naming.smartRules, {
      pageUrl: downloadOptions.pageUrl || null,
      url: primaryUrl,
      site: deriveSiteName(downloadOptions.pageUrl || primaryUrl),
      title: composed
    });
    const queuedFilename = withSmartDirectory(
      downloadOptions.filename || filenameFromUrl(primaryUrl),
      smartDirectory
    );



    await armHostRuleForTask(downloadOptions);
    const downloadTask = {
      id: downloadId,
      url: primaryUrl,
      urls: downloadOptions.urls || null,
      filename: queuedFilename,
      smartDirectory,
      kind: downloadOptions.kind || null,
      mimeType: downloadOptions.mimeType || null,
      claimedBytes: Number(downloadOptions.size) || null,
      title: composed,
      videoId,
      canonicalKey,
      assetKey,


      site: downloadOptions.site || deriveSiteName(downloadOptions.pageUrl || primaryUrl),
      tags: Array.isArray(downloadOptions.tags) && downloadOptions.tags.length > 0
        ? downloadOptions.tags.slice(0, 20)
        : null,



      metadata: metadata && Object.keys(metadata).length > 0 ? metadata : null,
      contentDispositionName: enriched.contentDispositionName || null,
      index: Number.isFinite(downloadOptions.index) ? downloadOptions.index : null,
      pageUrl: downloadOptions.pageUrl || null,
      tabId: Number.isFinite(downloadOptions.tabId) ? downloadOptions.tabId : null,

      hubSkipped: downloadOptions.hubSkipped === true,


      bypass: downloadOptions.bypass === true,



      targetFormat: downloadOptions.targetFormat || null,
      extractAudio: downloadOptions.extractAudio === true,
      thumbnail: downloadOptions.thumbnail || null,
      priority: downloadOptions.priority || 0,
      scan: downloadOptions.scan === true,


      source: downloadOptions.fromSurface || null,
      origin: downloadOptions.origin || (Number(downloadOptions.chaseDepth) > 0 ? 'chased' : 'direct'),
      chaseDepth: Number.isFinite(downloadOptions.chaseDepth) ? downloadOptions.chaseDepth : 0,
      chaseUrl: downloadOptions.chaseUrl || null,
      runId: downloadOptions.runId || null,
      sourceTabs: Array.isArray(downloadOptions.sourceTabs) ? downloadOptions.sourceTabs : null,
      sourceTabIds: Array.isArray(downloadOptions.sourceTabIds) ? downloadOptions.sourceTabIds : null,
      sharedFallbackTitle: downloadOptions.sharedFallbackTitle || null,
      quality: downloadOptions.quality || null,
      qualityMetadata: downloadOptions.qualityMetadata || null,
      qualityAlternatives: Array.isArray(downloadOptions.qualityAlternatives) ? downloadOptions.qualityAlternatives : null,
      triedQualityUrls: Array.isArray(downloadOptions.triedQualityUrls) ? downloadOptions.triedQualityUrls : [],
      qualityDowngraded: downloadOptions.qualityDowngraded === true,
      qualityEvents: Array.isArray(downloadOptions.qualityEvents) ? downloadOptions.qualityEvents : [],
      widepipeTarget: downloadOptions.widepipeTarget || null,
      drmKeys: downloadOptions.drmKeys instanceof Map ? downloadOptions.drmKeys : null,
      status: 'pending',
      startTime: Date.now(),
      retryCount: 0
    };

    await this.storage.updateDownload(downloadId, downloadTask);
    const pendingQuality = {
      quality: downloadTask.quality || qualityMarker(downloadTask),
      qualityMetadata: downloadTask.qualityMetadata || contentQuality(downloadTask)
    };
    await rememberDownloadKey(canonicalKey, 'pending', pendingQuality);
    if (assetKey) {
      await rememberDownloadKey(assetKey, 'pending', pendingQuality);
    }
    this.downloadQueue.enqueue(downloadTask);
    noteRunQueued(downloadTask.pageUrl);



    funnelItem(downloadTask.pageUrl, { url: downloadTask.url, key: canonicalKey || downloadTask.url, kind: downloadTask.kind }, 'queued', null);



    if (!isPreviewUrl && ownerMediaId) {
      const waiting = await this.storage.getAllDownloads().catch(() => []);
      for (const row of waiting) {
        if (!row || row.id === downloadId || row.status !== 'pending' ||
            !PREVIEW_URL_PATTERN.test(row.url || '')) {
          continue;
        }
        if ((deriveVideoId(row.url, row.pageUrl) || {}).id !== ownerMediaId) {
          continue;
        }
        await this.updateDownloadIgnoreMissing(row.id, {
          status: 'skipped',
          skipReason: DROP_CLASSES.PREVIEW_SUPERSEDED
        }).catch(() => {});
        this.downloadQueue.remove(row.id);
      }
    }
    Promise.resolve(this.processQueue()).catch(() => {});
    return downloadId;
  }

  hostKeyFor(downloadTask) {
    try {
      return new URL(downloadTask.url).hostname.toLowerCase();
    } catch (error) {
      return 'unknown';
    }
  }

  releaseDispatchSlots(downloadTask) {
    this.activeDownloads.delete(downloadTask.id);


    if (!downloadTask.slotHeld) {
      return;
    }
    downloadTask.slotHeld = false;
    const host = this.hostKeyFor(downloadTask);
    const remaining = (this.hostActive.get(host) || 1) - 1;
    if (remaining <= 0) {
      this.hostActive.delete(host);
    } else {
      this.hostActive.set(host, remaining);
    }
  }





  backOffHost(host, retryAfterMs) {
    this.rateLimitedUntil[host] = Date.now() + retryAfterMs;
    console.log(`Rate-limited by ${host}, backing off ${retryAfterMs}ms`);
    setTimeout(() => {
      Promise.resolve(this.processQueue()).catch(() => {});
    }, retryAfterMs + 50);
  }

  async processQueue() {




    let dispatched = 0;






    const queueAtPassStart = this.downloadQueue.size();
    let idle = 0;
    let considered = 0;
    while (idle <= queueAtPassStart + 1 && considered <= queueAtPassStart * 3 + 8 &&
           this.downloadQueue.size() > 0 &&
           this.activeDownloads.size < this.concurrentDownloads) {
      const downloadTask = this.downloadQueue.dequeue();
      if (!downloadTask) {
        break;
      }
      considered++;


      if (this.activeDownloads.has(downloadTask.id)) {
        continue;
      }
      if (downloadTask.status === 'paused') {
        this.downloadQueue.enqueue(downloadTask);
        idle++;
        continue;
      }
      const host = this.hostKeyFor(downloadTask);
      if ((this.hostActive.get(host) || 0) >= MAX_PER_HOST_CONCURRENCY) {


        this.downloadQueue.enqueue(downloadTask);
        idle++;
        continue;
      }


      if (this.rateLimitedUntil && this.rateLimitedUntil[host] &&
          Date.now() < this.rateLimitedUntil[host]) {
        this.downloadQueue.enqueue(downloadTask);
        idle++;
        continue;
      }












      const linkAlreadyExpired = downloadTask.linkExpired && urlSignatureExpired(downloadTask.url);
      const authBlock = linkAlreadyExpired
        ? 'awaiting-session'
        : await probeSessionGatedHost(downloadTask).catch(() => null);
      if (authBlock === 'awaiting-session') {
        if (!downloadTask.linkExpired && urlSignatureExpired(downloadTask.url)) {
          downloadTask.linkExpired = true;
          logNativeEvent('queue-expired', {
            reason: DROP_CLASSES.LINK_EXPIRED,
            key: shortKey(downloadTask.canonicalKey || downloadTask.url || '')
          });

        } else {
          const parkClass = downloadTask.linkExpired ? DROP_CLASSES.LINK_EXPIRED : DROP_CLASSES.AWAITING_SESSION;
          downloadTask.status = 'awaiting-session';
          downloadTask.reason = parkClass;
          funnelItem(downloadTask.pageUrl, { url: downloadTask.url, key: downloadTask.canonicalKey || downloadTask.url, kind: downloadTask.kind }, parkClass, parkClass);
          logNativeEvent('queue-skip', {
            reason: parkClass,
            key: shortKey(downloadTask.canonicalKey || downloadTask.url || '')
          });
          this.downloadQueue.enqueue(downloadTask);

          await this.updateDownloadIgnoreMissing(downloadTask.id, { status: 'awaiting-session', reason: parkClass }).catch(() => {});
          idle++;
          continue;
        }
      }
      idle = 0;
      downloadTask.slotHeld = true;
      this.hostActive.set(host, (this.hostActive.get(host) || 0) + 1);
      this.startDownload(downloadTask).catch(async (error) => {
        const url = await this.taskUrlForLog(downloadTask);
        await logFailure('processQueue', error, {
          downloadId: downloadTask.id,
          url
        });
      });
      dispatched++;
    }




    if (this.downloadQueue.size() > 0) {
      if (dispatched === 0) {
        this.idleDrains++;
        if (this.idleDrains === QUEUE_STALL_DRAINS) {
          logNativeEvent('queue-stall', {
            queued: this.downloadQueue.size(),
            active: this.activeDownloads.size(),
            hosts: Array.from(this.hostActive.keys()).join(',').slice(0, 200)
          });
        }
        if (!this.queueDrainScheduled) {
          this.queueDrainScheduled = true;



          const drainDelay = this.idleDrains < QUEUE_STALL_DRAINS * 20
            ? QUEUE_DRAIN_MS
            : QUEUE_DRAIN_MS * 20;
          setTimeout(() => {
            this.queueDrainScheduled = false;
            Promise.resolve(this.processQueue()).catch(() => {});
          }, drainDelay);
        }
      } else {
        this.idleDrains = 0;
      }
    } else {
      this.idleDrains = 0;
    }
  }

  async retryLowerQuality(downloadTask, error) {
    const alternatives = (downloadTask.qualityAlternatives || []).filter(item => item && item.url);
    if (alternatives.length < 2) return false;
    const tried = new Set(downloadTask.triedQualityUrls || []);
    tried.add(downloadTask.url);
    const lower = alternatives.filter(item => !tried.has(item.url) && compareContentQuality(item, downloadTask) < 0);
    const best = selectBestVariant(lower);
    if (!best) return false;
    await recordQualityEvent(this, DROP_CLASSES.QUALITY_DOWNGRADE, downloadTask, best, error && error.message);
    downloadTask.status = 'skipped';
    downloadTask.skipReason = DROP_CLASSES.QUALITY_DOWNGRADE;
    this.downloadQueue.remove(downloadTask.id);
    await this.updateDownloadIgnoreMissing(downloadTask.id, {
      status: 'skipped',
      skipReason: DROP_CLASSES.QUALITY_DOWNGRADE
    }).catch(() => {});
    const queued = await this.addToQueue({
      ...downloadTask,
      url: best.url,
      urls: best.urls || null,
      canonicalKey: null,
      assetKey: null,
      quality: qualityMarker(best),
      qualityMetadata: contentQuality(best),
      qualityAlternatives: alternatives,
      triedQualityUrls: [...tried, best.url],
      qualityDowngraded: true,
      force: true
    }, {});
    return Boolean(queued);
  }

  async startDownload(downloadTask) {
    this.activeDownloads.set(downloadTask.id, downloadTask);




    if (isOnionUrl(downloadTask.url) && !Number.isFinite(downloadTask.tabId)) {
      const onionTabId = await tabIdForPageUrl(downloadTask.pageUrl || downloadTask.url).catch(() => null);
      if (onionTabId !== null) {
        downloadTask.tabId = onionTabId;
        await this.updateDownloadIgnoreMissing(downloadTask.id, { tabId: onionTabId });
      }
    }



    if (downloadTask.chaseDepth > 0 && downloadTask.chaseUrl && downloadTask.dispatchFresh !== true) {
      try {
        await mintChaseUrlAtDispatch(downloadTask);
      } catch (error) {
        const reason = DROP_CLASSES.CHASE_LOAD_FAILED;
        downloadTask.status = 'failed';
        downloadTask.errorMessage = `${reason}: ${error.message}`;
        await this.updateDownloadIgnoreMissing(downloadTask.id, {
          status: 'failed',
          reason,
          dropClass: reason,
          errorMessage: downloadTask.errorMessage
        }).catch(() => {});
        recordRunOutcome(downloadTask.pageUrl, downloadTask.canonicalKey || downloadTask.assetKey, 'failed', reason, downloadTask.url);
        noteRunSettled(downloadTask.pageUrl);
        safeSendMessage({ action: 'downloadFailed', downloadId: downloadTask.id, error: downloadTask.errorMessage });
        this.releaseDispatchSlots(downloadTask);
        Promise.resolve(this.processQueue()).catch(() => {});
        return false;
      }
    }


    const hubResult = await downloadViaHub(downloadTask);
    if (hubResult) {


      funnelStage(downloadTask.pageUrl, 'dispatched', 1);
      funnelItem(downloadTask.pageUrl, { url: downloadTask.url, key: downloadTask.canonicalKey || downloadTask.url, kind: downloadTask.kind }, 'dispatched', null);


      downloadTask.status = 'hub-queued';
      downloadTask.hubJobId = hubResult.jobId;

      const hubItemId = hubResult.items && hubResult.items[0] && hubResult.items[0].itemId
        ? hubResult.items[0].itemId
        : `item-${downloadTask.id}`;
      noteHubJobAccepted(hubItemId);
      await this.updateDownloadIgnoreMissing(downloadTask.id, {
        status: 'hub-queued',
        hubJobId: hubResult.jobId
      });
      safeSendMessage({
        action: 'downloadHubQueued',
        downloadId: downloadTask.id,
        hubJobId: hubResult.jobId
      });






      this.releaseDispatchSlots(downloadTask);
      Promise.resolve(this.processQueue()).catch(() => {});
      return true;
    }

    const dispatchUrl = downloadTask.url || downloadTask.canonicalKey;
    funnelStage(downloadTask.pageUrl, 'dispatched', 1); funnelItem(downloadTask.pageUrl, { url: dispatchUrl, key: normalizeMediaUrl(dispatchUrl) || dispatchUrl, kind: downloadTask.kind }, 'dispatched', null);

    try {
      downloadTask.status = 'downloading';
      await this.updateDownloadIgnoreMissing(downloadTask.id, { status: 'downloading' });



      const plan = planDownload({
        url: downloadTask.url,
        urls: downloadTask.urls,
        mimeType: downloadTask.mimeType || (downloadTask.metadata && downloadTask.metadata.contentType) || ''
      });
      const planEntry = plan[0];
      if (!planEntry) {


        throw new Error('no download method available for this task');
      }
      let finished;
      finished = await runDownloadByMethod(this, planEntry, downloadTask);

      if (!finished) {
        this.activeDownloads.delete(downloadTask.id);
        return;
      }

      downloadTask.downloadTime = Date.now() - downloadTask.startTime;




      this.activeDownloads.delete(downloadTask.id);

      const mergeSetting = await chrome.storage.local.get('autoMergeChunks');
      let mergeFailure = null;
      let videoMerged = false;
      if (mergeSetting.autoMergeChunks !== false) {
        try {
          const hasAudioTrack = (downloadTask.audioSegmentCount || 0) > 0;



          const staged = await this.storage.getChunkIndices(downloadTask.id);
          const merged = staged.length === 0 && downloadTask.savedPath
            ? { chromeDownloadId: downloadTask.chromeDownloadId, savedPath: downloadTask.savedPath, absoluteTarget: downloadTask.absoluteTarget, metadata: downloadTask.metadata }
            : await this.storage.mergeChunks(
                downloadTask.id,
                downloadTask.filename,
                hasAudioTrack ? index => index < AUDIO_SEGMENT_BASE : null,
                sidecarRecord(downloadTask),
                downloadTask.url
              );
          videoMerged = true;
          if (merged.hubHandoff) {



            await this.storage.deleteChunks(downloadTask.id);
            downloadTask.status = 'queued';
            await this.updateDownloadIgnoreMissing(downloadTask.id, {
              status: 'queued',
              savedPath: null,
              hubHandoffItem: merged.itemId || null,
            });




            rememberHubHandoff(merged.itemId, downloadTask.id);
            return;
          }
          if (merged.duplicate) {
            await this.storage.deleteChunks(downloadTask.id);
            downloadTask.status = 'skipped';
            downloadTask.savedPath = merged.savedPath || null;
            await this.updateDownloadIgnoreMissing(downloadTask.id, {
              status: 'skipped',
              skipReason: 'duplicate-content',
              savedPath: downloadTask.savedPath,
              receiptUnverified: merged.unverified === true
            });
            recordRunOutcome(downloadTask.pageUrl, downloadTask.canonicalKey, 'skipped', 'duplicate-content', downloadTask.url);
            noteRunSettled(downloadTask.pageUrl);
            await rememberDownloadKey(downloadTask.canonicalKey, 'skipped');
            if (downloadTask.assetKey) {
              await rememberDownloadKey(downloadTask.assetKey, 'skipped');
            }
            safeSendMessage({
              action: 'downloadSkipped',
              downloadId: downloadTask.id,
              reason: 'duplicate-content',
              savedPath: downloadTask.savedPath,
              unverified: merged.unverified === true
            });
            return;
          }
          const { chromeDownloadId, savedPath, absoluteTarget, metadata } = merged;
          downloadTask.chromeDownloadId = chromeDownloadId;
          downloadTask.absoluteTarget = absoluteTarget;
          downloadTask.metadata = metadata;
          let audioSavedPath = null;
          if (hasAudioTrack) {
            audioSavedPath = (await this.storage.mergeChunks(
              downloadTask.id,
              downloadTask.audioFilename || `${downloadTask.filename}.audio.ts`,
              index => index >= AUDIO_SEGMENT_BASE
            )).savedPath;
          }

          await this.storage.deleteChunks(downloadTask.id);
          if (savedPath) {
            downloadTask.savedPath = savedPath;
            await this.updateDownloadIgnoreMissing(downloadTask.id, { savedPath });
            safeSendMessage({ action: 'downloadComplete', downloadId: downloadTask.id, savedPath });
          }

          if (savedPath && downloadTask.kind === 'gif' && /\.(webp|png)$/i.test(savedPath)) {
            try {
              const converted = await this.convertToGif(chromeDownloadId, savedPath);
              if (converted) {
                downloadTask.savedPath = converted;
                await this.updateDownloadIgnoreMissing(downloadTask.id, { savedPath: converted });
                safeSendMessage({ action: 'downloadComplete', downloadId: downloadTask.id, savedPath: converted });
              }
            } catch (error) {
              console.warn('GIF conversion failed; original image kept:', error.message);
            }



          } else if (savedPath && audioSavedPath) {


            try {
              const muxed = await this.muxAudioTrack(chromeDownloadId, savedPath, audioSavedPath);
              if (muxed && muxed !== savedPath) {
                downloadTask.savedPath = muxed;
                await this.updateDownloadIgnoreMissing(downloadTask.id, { savedPath: muxed });
                safeSendMessage({ action: 'downloadComplete', downloadId: downloadTask.id, savedPath: muxed });
              }
            } catch (error) {
              console.warn('Audio mux skipped; video-only file kept:', error.message);
            }
          } else if (savedPath && /\.ts$/i.test(savedPath)) {





            const plan = remuxPlan({ path: savedPath, container: downloadTask.container });
            if (plan.mode === 'skip') {
              if (plan.note) {
                await this.updateDownloadIgnoreMissing(downloadTask.id, { remuxNote: plan.note })
                  .catch(() => {});
                console.warn('Remux skipped:', plan.note);
              }
            } else {
              try {
                const remuxed = await this.remuxDownloadedFile(chromeDownloadId, savedPath, downloadTask.container);
                if (remuxed) {
                  downloadTask.savedPath = remuxed;
                  await this.updateDownloadIgnoreMissing(downloadTask.id, { savedPath: remuxed });
                  safeSendMessage({ action: 'downloadComplete', downloadId: downloadTask.id, savedPath: remuxed });
                }
              } catch (error) {


                const note = error && error.unplayable
                  ? error.message
                  : `remux failed: ${error && error.message ? error.message : error}`;
                await this.updateDownloadIgnoreMissing(downloadTask.id, { remuxNote: note })
                  .catch(() => {});
                console.warn('Remux skipped:', note);
              }
            }
          }
          if (!savedPath) {
            mergeFailure = browserDownloadOutcomeError(
              merged.pathOutcome,
              downloadTask.url
            );
          }
        } catch (error) {
          mergeFailure = error;
          console.error('Failed to merge chunks:', error);
        }
      }

      if (mergeFailure) {
        if (await settleBrowserDownloadOutcome(this, downloadTask, mergeFailure)) {
          return;
        }









        const isLargeFileFailure = /^File is too large for data-URL download/i.test(String(mergeFailure && mergeFailure.message || ''));
        if (!videoMerged && isLargeFileFailure && await escalateToYtDlp(downloadTask, mergeFailure.message)) {
          return;
        }



        await logFailure('mergeChunks', mergeFailure, {
          downloadId: downloadTask.id,
          url: await this.taskUrlForLog(downloadTask)
        });
        downloadTask.status = 'failed';
        downloadTask.errorMessage = String(mergeFailure.message || mergeFailure);
        await this.updateDownloadIgnoreMissing(downloadTask.id, {
          status: 'failed',
          errorMessage: downloadTask.errorMessage
        });
        recordRunOutcome(downloadTask.pageUrl, downloadTask.canonicalKey, 'failed', downloadTask.errorMessage, downloadTask.url);
        noteRunSettled(downloadTask.pageUrl);
        await forgetDownloadKey(downloadTask.canonicalKey);
        if (downloadTask.assetKey) {
          await forgetDownloadKey(downloadTask.assetKey);
        }
        safeSendMessage({ action: 'downloadFailed', downloadId: downloadTask.id, error: downloadTask.errorMessage });
        return;
      }

      downloadTask.status = 'complete';


      writeDownloadSidecar(downloadTask);
      await this.updateDownloadIgnoreMissing(downloadTask.id, {
        status: 'complete',
        downloadTime: downloadTask.downloadTime
      });
      await rememberDownloadKey(downloadTask.canonicalKey, 'complete');
      if (downloadTask.assetKey) {
        await rememberDownloadKey(downloadTask.assetKey, 'complete');
      }



      const pageWall = downloadTask.pageUrl ? pagePaywall.get(String(downloadTask.pageUrl)) : null;
      if (pageWall && looksLikePreview({
        paywalled: pageWall.paywalled,
        bytes: downloadTask.totalSize,
        claimedBytes: downloadTask.claimedBytes
      })) {
        downloadTask.previewSuspect = true;
      }
      recordRunOutcome(downloadTask.pageUrl, downloadTask.canonicalKey, 'complete',
        downloadTask.previewSuspect ? 'preview-suspect' : null, downloadTask.url);
      noteRunSettled(downloadTask.pageUrl);

      try {
        const remoteSetting = await chrome.storage.local.get([
          'saveToGoogleDrive',
          'googleDriveAccessToken'
        ]);
        if (remoteSetting.saveToGoogleDrive && remoteSetting.googleDriveAccessToken &&
            typeof videoScraper !== 'undefined' && videoScraper) {
          const result = await videoScraper.saveToGoogleDrive(
            downloadTask.url,
            downloadTask.filename,
            downloadTask.pageUrl
          );
          if (result.success) {
            downloadTask.cloudUploadError = null;
            await this.updateDownloadIgnoreMissing(downloadTask.id, { cloudUploadError: null });
            console.log('Uploaded to Google Drive:', result.url);
          } else {
            downloadTask.cloudUploadError = result.error || 'Google Drive upload failed';
            await this.updateDownloadIgnoreMissing(downloadTask.id, {
              cloudUploadError: downloadTask.cloudUploadError
            });
            await notifyOutcome({
              action: 'downloadFailed',
              downloadId: downloadTask.id,
              error: `Google Drive upload failed: ${downloadTask.cloudUploadError}`
            });
            console.error('Google Drive upload failed:', result.error);
          }
        }
      } catch (error) {
        console.error('Remote save failed:', error);
      }




      if (downloadTask.savedPath && (downloadTask.extractAudio || downloadTask.targetFormat)) {
        const converted = await this.applyOutputConversion(downloadTask, downloadTask.savedPath);
        if (converted && converted !== downloadTask.savedPath) {
          downloadTask.savedPath = converted;
          await this.updateDownloadIgnoreMissing(downloadTask.id, { savedPath: converted });
          safeSendMessage({ action: 'downloadComplete', downloadId: downloadTask.id, savedPath: converted });
        }
      }

      await this.downloadSidecarAssets(downloadTask);





      if (downloadTask.absoluteTarget && downloadTask.savedPath) {
        try {
          const movedTo = await relocateDownload(downloadTask.savedPath, downloadTask.absoluteTarget, downloadTask.metadata);
          if (movedTo && movedTo !== downloadTask.savedPath) {
            downloadTask.savedPath = movedTo;
            await this.updateDownloadIgnoreMissing(downloadTask.id, { savedPath: movedTo });
            console.log('Relocated to the library target:', movedTo);
          }
          logNativeEvent('download-complete', {
            chromeDownloadId: downloadTask.chromeDownloadId || null,
            savedPath: downloadTask.savedPath,
            movedTo: movedTo || null,
            where: movedTo ? 'library' : 'browser folder'
          });
        } catch (error) {
          console.warn('Relocate skipped:', error.message);
        }
      }





      const artifactMeta = {
        size: downloadTask.totalSize || null,
        path: downloadTask.savedPath || null,
        quality: downloadTask.quality || qualityMarker(downloadTask),
        qualityMetadata: downloadTask.qualityMetadata || contentQuality(downloadTask)
      };
      await rememberDownloadKey(downloadTask.canonicalKey, 'complete', artifactMeta);
      if (downloadTask.assetKey) {
        await rememberDownloadKey(downloadTask.assetKey, 'complete', artifactMeta);
      }

      safeSendMessage({
        action: 'downloadComplete',
        downloadId: downloadTask.id,
        downloadTime: downloadTask.downloadTime,
        size: downloadTask.totalSize,
        savedPath: downloadTask.savedPath || null
      });
    } catch (error) {
      if (await settleBrowserDownloadOutcome(this, downloadTask, error)) {
        this.activeDownloads.delete(downloadTask.id);
        return;
      }
      const url = await this.taskUrlForLog(downloadTask);





      let terminalReason = error.message;

      if (isRateLimited(error)) {
        const host = hostFor(downloadTask.url);
        if (host) {
          this.backOffHost(host, error.retryAfterMs || 5000);
        }

        downloadTask.status = 'queued';
        this.downloadQueue.enqueue(downloadTask);
        return;
      }
      if (isExpiredOrBlocked(error) && downloadTask.pageUrl) {







        const sessionDeath = /\bHTTP\s*(401|403|410)\b/.test(error.message || '');
        if (sessionDeath &&
            (await probeSessionGatedHost(downloadTask).catch(() => null)) === 'awaiting-session') {
          downloadTask.status = 'awaiting-session';
          downloadTask.reason = 'awaiting-session';
          funnelItem(downloadTask.pageUrl, { url: downloadTask.url, key: downloadTask.canonicalKey || downloadTask.url, kind: downloadTask.kind }, DROP_CLASSES.AWAITING_SESSION, DROP_CLASSES.AWAITING_SESSION);
          logNativeEvent('queue-skip', {
            reason: DROP_CLASSES.AWAITING_SESSION,
            key: shortKey(downloadTask.canonicalKey || downloadTask.url || '')
          });
          this.downloadQueue.enqueue(downloadTask);
          await this.updateDownloadIgnoreMissing(downloadTask.id, {
            status: 'awaiting-session',
            reason: 'awaiting-session'
          }).catch(() => {});
          return;
        }




        const canonicalKey = downloadTask.canonicalKey || normalizeMediaUrl(downloadTask.url) || downloadTask.url;


        const host = hostFor(downloadTask.url);
        const engineArmed = Boolean(host && hostRefererRules.has(host));
        noteFailureMemory(canonicalKey, error.dropClass
          || (engineArmed ? DROP_CLASSES.REFERER_DEFEATED : blockedReasonFor(error)), downloadTask.pageUrl);

        if (!pageReScrapeExhausted(downloadTask.pageUrl) && !downloadTask.resolvedFromPage) {
          if (await this.retryViaPageResolution(downloadTask, downloadTask.pageUrl)) {
            notePageReScrape(downloadTask.pageUrl);
            console.log('Expired or blocked link: re-resolved from the page and re-queued', redactUrl(url));
            return;
          }
        }




        const tabId = Number.isFinite(downloadTask.tabId) ? downloadTask.tabId : null;
        if (tabId !== null && engineArmed && !pageReScrapeExhausted(downloadTask.pageUrl)) {
          const witness = await this.domWitnessReload(tabId, downloadTask.url).catch(() => null);
          if (witness && witness.ok) {



            await this.addToQueue({
              url: downloadTask.url,
              filename: downloadTask.filename,
              title: downloadTask.title || null,
              pageUrl: downloadTask.pageUrl || downloadTask.url,
              force: true
            });
            notePageReScrape(downloadTask.pageUrl);
            console.log('Expired or blocked link: the browser loaded it — re-queued', redactUrl(url));
            return;
          }
        }





        if (await escalateToYtDlp(downloadTask, error.message)) {
          return;
        }

        terminalReason = error.dropClass
          || (pageReScrapeExhausted(downloadTask.pageUrl) ? DROP_CLASSES.UNRECOVERABLE_403 : 'expired');
      }



      if (await this.retryLowerQuality(downloadTask, error)) {
        return;
      }
      await logFailure('startDownload', error, {
        downloadId: downloadTask.id,
        url
      });
      const terminalMessage = friendlyTerminalMessage(error);
      downloadTask.status = 'failed';
      downloadTask.errorMessage = terminalMessage;
      await this.updateDownloadIgnoreMissing(downloadTask.id, {
        status: 'failed',
        errorMessage: terminalMessage,
        errorCode: error.dropClass || null
      });
      recordRunOutcome(downloadTask.pageUrl, downloadTask.canonicalKey, 'failed', terminalReason, downloadTask.url);
      noteRunSettled(downloadTask.pageUrl);


      await forgetDownloadKey(downloadTask.canonicalKey);
      if (downloadTask.assetKey) {
        await forgetDownloadKey(downloadTask.assetKey);
      }
      this.activeDownloads.delete(downloadTask.id);

      safeSendMessage({
        action: 'downloadFailed',
        downloadId: downloadTask.id,
        error: terminalMessage
      });
    } finally {
      downloadTask.writerDone = true;



      this.releaseDispatchSlots(downloadTask);
      Promise.resolve(this.processQueue()).catch(() => {});
    }
  }

  async remuxDownloadedFile(chromeDownloadId, knownPath, container) {
    const settings = await chrome.storage.local.get('remuxToMp4');
    if (settings.remuxToMp4 === false) {
      return;
    }


    if (container === 'mp4' || container === 'mp4-fragment' || container === 'matroska') {
      return;
    }



    let inputPath = knownPath || null;

    if (!inputPath) {
      let item = null;
      for (let attempt = 0; attempt < 120; attempt++) {
        const results = await chrome.downloads.search({ id: chromeDownloadId });
        if (results && results.length > 0) {
          item = results[0];
          if (item.state === 'complete') {
            break;
          }
          if (item.state === 'interrupted') {
            throw new Error(`Download interrupted: ${item.error || 'unknown'}`);
          }
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
      }

      if (!item || item.state !== 'complete') {
        throw new Error('Download did not finish writing in time');
      }
      inputPath = item.absolutePath || item.filename;
    }

    if (!inputPath || !/\.ts$/i.test(inputPath)) {
      return;
    }

    const outputPath = inputPath.replace(/\.ts$/i, '.mp4');
    const response = await nativeRequest({
      action: 'remux',
      input: inputPath,
      output: outputPath,
      deleteSource: true
    }, 600000);

    if (!response || !response.success) {
      const error = new Error(
        response && response.unplayable


          ? 'ffmpeg could not read this capture at all: it is a truncated or init-less '
            + 'fragment, not a complete transport stream - the file was kept as .ts'
          : (response ? response.error : 'No response from native host')
      );
      error.unplayable = Boolean(response && response.unplayable);
      error.evidence = response && response.evidence ? response.evidence : null;
      throw error;
    }

    console.log('Remuxed to MP4:', response.output);
    return response.output;
  }

  async convertToGif(chromeDownloadId, inputPath) {
    if (!inputPath || !/\.(webp|png)$/i.test(inputPath)) {
      return inputPath;
    }
    const outputPath = inputPath.replace(/\.(webp|png)$/i, '.gif');
    const response = await nativeRequest({
      action: 'convertGif',
      input: inputPath,
      output: outputPath,
      deleteSource: true
    }, 600000);
    if (!response || !response.success) {
      throw new Error(response ? response.error : 'No response from native host');
    }
    if (response.sourceRemoved && chromeDownloadId != null) {
      await chrome.downloads.erase({ id: chromeDownloadId }).catch(() => {});
    }
    console.log('Converted animated image to GIF:', response.output);
    return response.output;
  }




  async muxAudioTrack(chromeDownloadId, videoPath, audioPath) {
    if (!videoPath || !audioPath) {
      return videoPath;
    }
    const settings = await chrome.storage.local.get('remuxToMp4');
    if (settings.remuxToMp4 === false) {
      console.warn('Mux skipped: remuxToMp4 is off; audio stays a separate .audio.ts file');
      return videoPath;
    }






    const replaced = videoPath.replace(/\.(ts|m2ts)$/i, '.mp4');
    let outputPath = (replaced === videoPath || replaced === audioPath)
      ? `${videoPath.replace(/\.[^./\\]*$/, '')}.muxed.mp4`
      : replaced;



    if (outputPath !== audioPath && outputPath !== videoPath && chromeDownloadId != null) {
      const stat = await nativeRequest({ action: 'statFile', path: outputPath }, 15000).catch(() => null);
      const occupied = stat && stat.success && stat.exists && (stat.size === null || stat.size > 0);
      if (occupied) {
        outputPath = `${videoPath.replace(/\.[^./\\]*$/, '')}.muxed.${String(chromeDownloadId).slice(0, 8)}.mp4`;
      }
    }
    const response = await nativeRequest({
      action: 'mux',
      inputs: [videoPath, audioPath],
      output: outputPath,
      deleteSource: true
    }, 600000);

    if (!response || !response.success) {
      console.warn('Audio mux failed:', (response && response.error) || 'no response from native host');
      return videoPath;
    }

    console.log('Muxed audio track into:', response.output);
    return response.output;
  }






  async applyOutputConversion(downloadTask, savedPath, _noteField) {
    if (!savedPath) {
      return savedPath;
    }
    const keepSource = async note => {
      await this.updateDownloadIgnoreMissing(downloadTask.id, { warning: note }).catch(() => {});
      return savedPath;
    };

    if (downloadTask.extractAudio) {
      const outputPath = savedPath.replace(/\.[^./\\]*$/, '') + '.mp3';
      try {
        const response = await nativeRequest({
          action: 'extractAudio',
          input: savedPath,
          output: outputPath,
          deleteSource: true
        }, 600000);
        if (response && response.success) {
          return response.output;
        }
        if (response && response.noAudio) {
          console.warn('Audio extraction: the file carries no audio track; original kept');
          return keepSource('Audio extraction kept source bytes: no audio track');
        }
        console.warn('Audio extraction failed; original kept:', (response && response.error) || 'no response');
        return keepSource(`Audio extraction kept source bytes (stream-copy only): ${(response && response.error) || 'no response'}`);
      } catch (error) {
        console.warn('Audio extraction unavailable (native host); original kept:', error.message);
        return keepSource(`Audio extraction kept source bytes (stream-copy only): ${error.message}`);
      }
    }

    const format = downloadTask.targetFormat;
    if (!format || format === 'source') {
      return savedPath;
    }

    if (`.${format}$`.test(savedPath) || new RegExp(`\\.${format}$`, 'i').test(savedPath)) {
      return savedPath;
    }
    const outputPath = savedPath.replace(/\.[^./\\]*$/, '') + `.${format}`;
    try {
      const response = await nativeRequest({
        action: 'convert',
        input: savedPath,
        output: outputPath,
        format,
        deleteSource: true
      }, 600000);
      if (response && response.success) {
        return response.output;
      }
      console.warn(`Conversion to ${format} failed; original kept:`, (response && response.error) || 'no response');
      return keepSource(`Conversion to ${format} kept source bytes (stream-copy only): ${(response && response.error) || 'no response'}`);
    } catch (error) {
      console.warn(`Conversion to ${format} unavailable (native host); original kept:`, error.message);
      return keepSource(`Conversion to ${format} kept source bytes (stream-copy only): ${error.message}`);
    }
  }




  async downloadSidecarAssets(downloadTask) {
    try {
      const leaf = String(downloadTask.filename || '').replace(/^[\\/]+/, '');
      if (!leaf) {
        return;
      }
      const base = leaf.replace(/\.[a-z0-9]{1,5}$/i, '');
      if (!base) {
        return;
      }

      const jobs = [];
      if (downloadTask.thumbnail) {
        jobs.push({
          url: downloadTask.thumbnail,
          name: 'thumb',
          fallback: 'jpg'
        });
      }
      if (downloadTask.subtitleUri) {
        const language = sanitizeFilename(downloadTask.subtitleLanguage || '');
        jobs.push({
          url: downloadTask.subtitleUri,
          name: (language && language !== 'downloaded_media' ? language : 'subtitle').slice(0, 40),
          fallback: 'vtt'
        });
      }
      if (jobs.length === 0) {
        return;
      }

      const folder = await pickDownloadFolder();
      for (const job of jobs) {
        const ext = sidecarExtFromUrl(job.url, job.fallback);
        const sidecarName = `${base}.${job.name}.${ext}`;
        try {
          let result;
          if (folder.mode === 'subdir') {
            try {
              result = await this.storage.startDownload(
                job.url, `${folder.sub}/${sidecarName}`, downloadTask.pageUrl, null, sidecarRecord(downloadTask));
            } catch (error) {
              console.warn(`Sidecar into "${folder.sub}" was rejected (${error.message}); retrying at the download root`);
              result = null;
            }
            if (!result) {
              result = await this.storage.startDownload(
                job.url, sidecarName, downloadTask.pageUrl, null, sidecarRecord(downloadTask));
            }
          } else {
            result = await this.storage.startDownload(
              job.url, sidecarName, downloadTask.pageUrl, folder.absolute || null, sidecarRecord(downloadTask));
          }
          if (result && result.savedPath) {
            console.log('Sidecar saved:', result.savedPath);
          }
        } catch (error) {
          console.warn(`Sidecar download failed (${job.name}):`, error.message);
        }
      }
    } catch (error) {
      console.warn('Sidecar assets skipped:', error.message);
    }
  }

  async fetchArrayBufferWithRetry(url, attempts, range, pageUrl, onBytes, tabId) {



    if (isOnionUrl(url) && Number.isFinite(tabId)) {
      const start = range ? range.start : 0;
      const end = range ? range.end : null;
      const page = await this.fetchBytesInPageContext(tabId, url, start, end).catch(() => null);
      if (page && page.ok && page.bytes && page.bytes.byteLength > 0) {
        const type = page.contentType || '';
        if (isMediaContentType(type)) {
          if (onBytes) onBytes(page.bytes.byteLength, page.bytes.byteLength);
          return page.bytes.buffer;
        }


      }
    }
    let lastError = null;
    const headers = await mediaHeadersFor(
      url, pageUrl, range ? { Range: `bytes=${range.start}-${range.end}` } : null);
    for (let attempt = 0; attempt <= attempts; attempt++) {
      try {
        const response = await fetchWithTimeout(url, { headers, credentials: 'include', timeoutMs: FETCH_CHUNK_TIMEOUT_MS });
        if (!response.ok) {
          throw new Error(`HTTP error! status: ${response.status}`);
        }
        if (range && response.status !== 206) {
          throw new Error(
            `Server ignored the byte range (answered ${response.status} instead of 206) — refusing to merge duplicate segment bodies`);
        }
        const segmentType = response.headers.get('Content-Type') || '';
        if (!isMediaContentType(segmentType)) {
          throw payloadMismatch(
            `Server returned ${segmentType.split(';')[0].trim()} instead of a media segment — ` +
            'the URL points at a page, not media'
          );
        }
        return await readBodyWithProgress(response, onBytes || null);
      } catch (error) {
        lastError = error;



        if (error && error.blocked === true) {
          throw error;
        }
        if (attempt < attempts) {
          await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
        }
      }
    }
    throw lastError;
  }





  async classifyPayloadByMagic(url, pageUrl, downloadTask) {
    let b = null;
    if (isOnionUrl(url) && downloadTask && Number.isFinite(downloadTask.tabId)) {
      const page = await this.fetchBytesInPageContext(downloadTask.tabId, url, 0, 4095).catch(() => null);
      if (page && page.ok && page.bytes && page.bytes.byteLength >= 12) {
        b = page.bytes;
      }
    }
    if (!b) {
      try {
        const headers = await mediaHeadersFor(url, pageUrl);
        headers.Range = 'bytes=0-4095';
        const response = await fetchWithTimeout(url, { headers, credentials: 'include' });
        if (!response.ok) {
          return 'unknown';
        }
        b = new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        return 'unknown';
      }
    }
    if (b.length < 12) {
      return 'unknown';
    }
    if (this.isRealImageHead(b) || this.isSvgHead(b)) {
      return 'image';
    }


    if (this.isMarkupHead(b) || this.isJsonHead(b)) {
      return 'markup';
    }
    return 'media';
  }



  isRealImageHead(b) { return looksLikeImageHead(b); }

  isSvgHead(b) { return looksLikeSvgHead(b); }

  isJsonHead(b) { return looksLikeJsonHead(b); }

  async isImageByMagic(url, pageUrl, downloadTask) {
    return (await this.classifyPayloadByMagic(url, pageUrl, downloadTask)) === 'image';
  }

  isMarkupHead(b) { return looksLikeMarkupHead(b); }

  async runHttpDownload(downloadTask) {




    if (downloadTask.bypass && !downloadTask.bypassTried) {
      downloadTask.bypassTried = true;
      if (downloadTask.pageUrl) {
        await captureSiteAuth(downloadTask.url, downloadTask.pageUrl).catch(() => {});
        if (await this.retryViaPageResolution(downloadTask, downloadTask.pageUrl)) {
          return false;
        }
      }
    }



    if (!downloadTask.manifestRouted && isHlsUrl(downloadTask.url)) {
      downloadTask.manifestRouted = true;
      return this.runHlsDownload(downloadTask);
    }
    if (!downloadTask.manifestRouted && isDashUrl(downloadTask.url)) {
      downloadTask.manifestRouted = true;
      return this.runDashDownload(downloadTask);
    }



    if (PREVIEW_URL_PATTERN.test(downloadTask.url) && !downloadTask.ownerPageTried) {
      downloadTask.ownerPageTried = true;
      const owner = previewOwnerUrl(downloadTask.url, downloadTask.pageUrl);
      if (owner && owner !== downloadTask.pageUrl) {




        const wasResolved = downloadTask.resolvedFromPage;
        try {
          if (await this.retryViaPageResolution(downloadTask, owner)) {
            return false;
          }
        } finally {
          downloadTask.resolvedFromPage = wasResolved;
        }
      }
    }
    let fileInfo = await this.getFileMetadata(downloadTask.url, downloadTask);



    if (fileInfo.status === 401 || fileInfo.status === 403 || fileInfo.status === 410) {
      try {
        await captureSiteAuth(downloadTask.url, downloadTask.pageUrl);
      } catch (error) {


      }
      fileInfo = await this.getFileMetadata(downloadTask.url, downloadTask);
    }


    if (fileInfo.status >= 400) {
      throw new Error(
        `HTTP ${fileInfo.status} for ${downloadTask.url.slice(0, 80)} — ` +
        'the link is expired, signed for a different host, or hotlink-blocked'
      );
    }
    if (!isMediaContentType(fileInfo.contentType)) {









      if (downloadTask.pageUrl && String(downloadTask.pageUrl) !== String(downloadTask.url) &&
          await this.retryViaPageResolution(downloadTask, downloadTask.pageUrl)) {
        return false;
      }
      const wrapped = await mediaUrlInHtml(downloadTask.url).catch(() => null);
      if (wrapped) {
        await this.addToQueue({
          url: wrapped,
          filename: downloadTask.filename,
          title: downloadTask.title || null,
          pageUrl: downloadTask.pageUrl || downloadTask.url,
          force: true
        });
        return false;
      }
      if (await this.retryViaPageResolution(downloadTask)) {
        return false;
      }



      const verdict = await this.classifyPayloadByMagic(
        downloadTask.url, downloadTask.pageUrl, downloadTask);
      if (verdict === 'media' || verdict === 'image' || verdict === 'unknown') {

        console.log('Non-media content type but payload looks like media; downloading anyway:', redactUrl(downloadTask.url).slice(0, 80));
      } else {



        if (await escalateToYtDlp(downloadTask, 'page-as-media')) {
          return false;
        }
        throw new Error(
          `Refusing to save non-media response (${(fileInfo.contentType || 'unknown').split(';')[0].trim()}) ` +
          'for ' + downloadTask.url.slice(0, 80)
        );
      }
    }



    if (/application\/dash\+xml/i.test(fileInfo.contentType || '')) {
      try {
        return await this.runDashDownload(downloadTask);
      } catch (error) {
        console.warn('DASH parse failed, saving the manifest as a file:', error.message);
      }
    }

    downloadTask.totalSize = fileInfo.size;
    downloadTask.supportsRange = fileInfo.supportsRange;



    const urlExtension = (String(downloadTask.filename).match(/\.[a-z0-9]{1,5}$/i) || [''])[0];
    let finalName = ensureMediaExtension(
      pickBaseFilename(downloadTask.filename, downloadTask.title, downloadTask.pageUrl) + urlExtension,
      fileInfo.contentType
    );
    if (!KNOWN_MEDIA_EXTENSIONS.test(finalName) && !IMAGE_MEDIA_EXTENSIONS.test(finalName)) {
      finalName += '.mp4';
    }
    downloadTask.filename = finalName;







    if (!IMAGE_MEDIA_EXTENSIONS.test(finalName)) {
      const verdict = await this.classifyPayloadByMagic(
        downloadTask.url, downloadTask.pageUrl, downloadTask);
      if (verdict === 'markup') {
        throw payloadMismatch(
          'Server sent a non-media body for a video URL (blocked, expired or hotlink-protected) — ' +
          'use Download with yt-dlp for this page');
      }
      if (verdict === 'image') {
        await this.updateDownloadIgnoreMissing(downloadTask.id, {
          status: 'skipped', skipReason: 'image-under-video-name'
        });




        await forgetDownloadKey(downloadTask.canonicalKey);
        if (downloadTask.assetKey) {
          await forgetDownloadKey(downloadTask.assetKey);
        }
        recordRunOutcome(downloadTask.pageUrl, downloadTask.canonicalKey, 'skipped', 'image-under-video-name', downloadTask.url);
        noteRunSettled(downloadTask.pageUrl);
        safeSendMessage({ action: 'downloadSkipped', downloadId: downloadTask.id, reason: 'image-under-video-name' });
        console.log('Preview sniff: image bytes under a video name, skipped:', downloadTask.url.slice(0, 80));
        return false;
      }
    }




    if (downloadTask.scan === true && IMAGE_MEDIA_EXTENSIONS.test(finalName) &&
        fileInfo.size > 0 && fileInfo.size < MIN_SCANNED_IMAGE_BYTES &&
        !PINIMG_MAX_PATH.test(downloadTask.url)) {
      await this.updateDownloadIgnoreMissing(downloadTask.id, {
        status: 'skipped', skipReason: 'byte-floor'
      });
      await rememberDownloadKey(downloadTask.canonicalKey, 'skipped');
      if (downloadTask.assetKey) {
        await rememberDownloadKey(downloadTask.assetKey, 'skipped');
      }
      recordRunOutcome(downloadTask.pageUrl, downloadTask.canonicalKey, 'skipped', 'byte-floor', downloadTask.url);
      noteRunSettled(downloadTask.pageUrl);
      logNativeEvent('image-junk', {
        reason: 'byte-floor',
        sizeBytes: fileInfo.size,
        key: shortKey(downloadTask.canonicalKey)
      });
      safeSendMessage({ action: 'downloadSkipped', downloadId: downloadTask.id, reason: 'image-under-byte-floor' });
      console.log('Byte floor: scanned image of', fileInfo.size, 'bytes skipped:', downloadTask.url.slice(0, 80));
      return false;
    }

    if (planHttpMode(fileInfo) === 'direct') {
      logNativeEvent('direct-stream', {
        key: shortKey(downloadTask.canonicalKey || downloadTask.url),
        sizeBytes: fileInfo.size
      });
      const folder = await pickDownloadFolder();
      const leaf = String(downloadTask.filename).replace(/^[\\/]+/, '');
      let result;
      if (folder.mode === 'subdir') {
        try {
          result = await this.storage.startDownload(
              downloadTask.url, `${folder.sub}/${leaf}`, downloadTask.pageUrl, null,
              sidecarRecord(downloadTask), downloadTask.totalSize);
        } catch (error) {
          console.warn(`Direct stream into "${folder.sub}" was rejected (${error.message}); retrying at the download root`);
          result = null;
        }
        if (!result) {
          result = await this.storage.startDownload(
            downloadTask.url, leaf, downloadTask.pageUrl, null, null, downloadTask.totalSize);
          result.fellBackFrom = folder.sub;
        }
      } else {
        result = await this.storage.startDownload(
          downloadTask.url, leaf, downloadTask.pageUrl, folder.absolute || null,
          sidecarRecord(downloadTask), downloadTask.totalSize);
      }
      if (!result || !result.savedPath) {
        const outcome = result && result.pathOutcome;
        throw browserDownloadOutcomeError(outcome, downloadTask.url);
      }
      downloadTask.savedPath = result.savedPath;


      downloadTask.chromeDownloadId = result.chromeDownloadId;
      downloadTask.absoluteTarget = result.absoluteTarget;
      downloadTask.metadata = result.metadata;
      return true;
    }

    let totalChunks;
    if (fileInfo.supportsRange && fileInfo.size > 0) {
      totalChunks = Math.ceil(fileInfo.size / this.chunkSize);
    } else {
      totalChunks = 1;
    }
    downloadTask.totalChunks = totalChunks;





    const allIndices = await this.storage.getChunkIndices(downloadTask.id);
    for (const i of allIndices) {
      if (i >= totalChunks) {
        await this.storage.deleteChunk(downloadTask.id, i);
      }
    }
    const savedChunks = new Set(allIndices.filter(i => i < totalChunks));
    downloadTask.downloadedChunks = savedChunks.size;
    await this.updateDownloadIgnoreMissing(downloadTask.id, {
      totalSize: downloadTask.totalSize,
      totalChunks,
      filename: downloadTask.filename
    });

    for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
      if (downloadTask.status !== 'downloading') {
        break;
      }
      if (savedChunks.has(chunkIndex)) {
        continue;
      }

      await this.downloadChunkWithRetry(downloadTask, chunkIndex);
    }

    return downloadTask.status === 'downloading';
  }

  async fetchBytesInPageContext(tabId, url, startByte, endByte) {
    return fetchBytesInPageContext(tabId, url, startByte, endByte);
  }

  async fetchTextInPageContext(tabId, url) {
    return fetchTextInPageContext(tabId, url);
  }

  async domWitnessReload(tabId, url) {
    return domWitnessReload(tabId, url);
  }

  async reHarvestFromOwningTab(tabId, downloadTask) {
    return reHarvestFromOwningTab(tabId, downloadTask);
  }

  async mediaLinksInPage(pageUrl) {
    return mediaLinksInPage(pageUrl);
  }



  async retryViaPageResolution(downloadTask, pageOverride) {
    return retryViaPageResolution(this, downloadTask, pageOverride);
  }

  async runHlsDownload(downloadTask) {






    if (await escalateToYtDlp(downloadTask, 'hls-manifest', downloadTask.url)) {
      return false;
    }
    let playlistUrl = downloadTask.url;
    let playlistText = await this.fetchTextWithRetry(playlistUrl, this.maxRetryAttempts, downloadTask.pageUrl, downloadTask.tabId);




    const audioOnly = downloadTask.kind === 'audio';



    let subtitleUri = null;
    let subtitleLanguage = null;
    if (playlistText.includes('#EXT-X-MEDIA:')) {
      const subs = parseHlsSubtitleRenditions(playlistText, playlistUrl);
      const bestSub = pickSubtitleRendition(subs);
      if (bestSub) {
        subtitleUri = bestSub.uri;
        subtitleLanguage = bestSub.language || bestSub.name || null;
      }
    }
    downloadTask.subtitleUri = subtitleUri;
    downloadTask.subtitleLanguage = subtitleLanguage;



    let audioPlaylistUrl = null;
    if (playlistText.includes('#EXT-X-STREAM-INF')) {
      const audioRenditions = parseHlsAudioRenditions(playlistText, playlistUrl);
      let best = null;
      let bestAudioGroup = null;
      const variantCandidates = [];
      const lines = playlistText.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (line.startsWith('#EXT-X-STREAM-INF:')) {
          const next = lines[i + 1] ? lines[i + 1].trim() : null;
          if (next && !next.startsWith('#')) {
            const bandwidthMatch = line.match(/BANDWIDTH=(\d+)/);
            const bandwidth = bandwidthMatch ? parseInt(bandwidthMatch[1], 10) : 0;
            const variantResolution = line.match(/RESOLUTION=(\d+)x(\d+)/);
            const variantHeight = variantResolution ? parseInt(variantResolution[2], 10) : 0;
            let variantUrl;
            try {
              variantUrl = new URL(next, playlistUrl).href;
            } catch {
              continue;
            }
            const candidate = { height: variantHeight, bandwidth, url: variantUrl };
            variantCandidates.push(candidate);


            if (!best
              || variantHeight > best.height
              || (variantHeight === best.height && bandwidth > best.bandwidth)) {
              best = { height: variantHeight, bandwidth, url: variantUrl };
              const groupMatch = line.match(/AUDIO="([^"]+)"/);
              bestAudioGroup = groupMatch ? groupMatch[1] : null;
            }
          }
        }
      }

      if (best) {
        console.log(`HLS: selected variant ${best.url} (${best.bandwidth} bps)`);
        downloadTask.quality = qualityMarker(best);
        downloadTask.qualityMetadata = contentQuality(best);
        downloadTask.qualityAlternatives = variantCandidates;
        await this.updateDownloadIgnoreMissing(downloadTask.id, {
          quality: downloadTask.quality,
          qualityMetadata: downloadTask.qualityMetadata,
          qualityAlternatives: variantCandidates
        }).catch(() => {});
        const rendition = bestAudioGroup ? audioRenditions.get(bestAudioGroup) : null;
        audioPlaylistUrl = rendition ? rendition.uri : null;
        if (audioOnly && audioPlaylistUrl) {


          playlistUrl = audioPlaylistUrl;
        } else {
          playlistUrl = best.url;
        }
        playlistText = await this.fetchTextWithRetry(playlistUrl, this.maxRetryAttempts, downloadTask.pageUrl, downloadTask.tabId);
      }
    }



    const segments = parseHlsSegments(playlistText, playlistUrl);



    if (isLivePlaylist(playlistText)) {
      const seen = new Set(segments.map(s => s.sequence));
      const deadline = Date.now() + (downloadTask.liveBudgetMs ?? LIVE_RECORD_BUDGET_MS);
      while (Date.now() < deadline && downloadTask.status === 'downloading') {
        await new Promise(r => setTimeout(r, LIVE_POLL_MS));
        let fresh;
        try {
          fresh = await this.fetchTextWithRetry(playlistUrl, 1, downloadTask.pageUrl, downloadTask.tabId);
        } catch {
          continue;
        }
        for (const seg of parseHlsSegments(fresh, playlistUrl)) {
          if (!seen.has(seg.sequence)) {
            seen.add(seg.sequence);
            segments.push(seg);
          }
        }
      }
    }






    const mapLine = playlistText.split(/\r?\n/).map(line => line.trim()).find(line => /^#EXT-X-MAP:/i.test(line));
    const mapAttr = name => {
      if (!mapLine) { return null; }
      const match = mapLine.match(new RegExp(`${name}=["']([^"']+)["']`, 'i'));
      return match ? match[1] : null;
    };
    const mapUri = mapAttr('URI');
    const mapRange = mapAttr('BYTERANGE');
    const isFmp4 = !!mapUri;
    if (mapUri) {
      try {
        segments.unshift({
          url: new URL(mapUri, playlistUrl).href,
          key: null,
          sequence: (segments[0] && segments[0].sequence) || 0,
          range: mapRange ? parseByteRange(mapRange, 0) : null
        });
      } catch {

      }
    }

    if (segments.length === 0) {
      throw new Error('No segments found in HLS playlist');
    }




    const audioSegments = [];
    if (audioPlaylistUrl && !audioOnly) {
      let audioText;
      try {
        audioText = await this.fetchTextWithRetry(audioPlaylistUrl, this.maxRetryAttempts, downloadTask.pageUrl, downloadTask.tabId);
      } catch (error) {
        throw new Error(`The stream declares a separate audio track, but its audio playlist could not be fetched (${error.message}) — refusing to save this stream silent`);
      }
      const audioSequenceMatch = audioText.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/);
      let audioSequence = audioSequenceMatch ? parseInt(audioSequenceMatch[1], 10) : 0;
      let audioKey = null;
      let audioRange = null;
      let audioRangeEnd = 0;
      for (const rawLine of audioText.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) {
          continue;
        }
        if (line.startsWith('#EXT-X-KEY:')) {
          audioKey = parseHlsKey(line, audioPlaylistUrl);
          continue;
        }
        if (line.startsWith('#EXT-X-BYTERANGE:')) {
          audioRange = parseByteRange(line.slice('#EXT-X-BYTERANGE:'.length), audioRangeEnd);
          continue;
        }
        if (line.startsWith('#')) {
          continue;
        }
        try {
          const url = new URL(line, audioPlaylistUrl).href;
          if (audioRange) {
            audioRangeEnd = audioRange.next;
          }
          audioSegments.push({ url, key: audioKey, sequence: audioSequence, range: audioRange });
        } catch {

        }
        audioRange = null;
        audioSequence++;
      }
      if (audioSegments.length === 0) {
        throw new Error('The audio rendition of this HLS stream has no segments — refusing to save this stream silent');
      }
    }

    downloadTask.isHls = true;
    downloadTask.isFmp4 = isFmp4;


    downloadTask.container = isFmp4 ? 'mp4-fragment' : 'mpegts';
    downloadTask.hasAudioTrack = audioSegments.length > 0;
    downloadTask.audioSegmentCount = audioSegments.length;
    downloadTask.totalSize = 0;
    downloadTask.totalChunks = segments.length;
    downloadTask.filename = pickBaseFilename(downloadTask.filename, downloadTask.title, downloadTask.pageUrl) +
      (audioOnly ? (isFmp4 ? '.audio.mp4' : '.audio.ts') : (isFmp4 ? '.mp4' : '.ts'));
    if (audioSegments.length > 0) {
      downloadTask.audioFilename = pickBaseFilename(downloadTask.filename, downloadTask.title, downloadTask.pageUrl) + '.audio.ts';
    }




    const allIndices = await this.storage.getChunkIndices(downloadTask.id);
    const stale = allIndices.filter(i =>
      (i < AUDIO_SEGMENT_BASE && i >= segments.length) ||
      (i >= AUDIO_SEGMENT_BASE && i >= AUDIO_SEGMENT_BASE + audioSegments.length)
    );
    for (const i of stale) {
      await this.storage.deleteChunk(downloadTask.id, i);
    }
    const savedChunks = new Set(allIndices.filter(i =>
      (i < AUDIO_SEGMENT_BASE && i < segments.length) ||
      (i >= AUDIO_SEGMENT_BASE && i < AUDIO_SEGMENT_BASE + audioSegments.length)
    ));
    downloadTask.downloadedChunks = [...savedChunks].filter(i => i < segments.length).length;
    await this.updateDownloadIgnoreMissing(downloadTask.id, {
      totalChunks: segments.length,
      filename: downloadTask.filename,
      isHls: true,
      hasAudioTrack: downloadTask.hasAudioTrack,
      audioSegmentCount: downloadTask.audioSegmentCount,
      audioFilename: downloadTask.audioFilename || null
    });



    const keyCache = new Map();
    const decryptSegment = async (data, key, sequence) => {
      let keyBytes = keyCache.get(key.keyUrl);
      if (!keyBytes) {
        keyBytes = new Uint8Array(
          await this.fetchArrayBufferWithRetry(key.keyUrl, this.maxRetryAttempts, null, downloadTask.pageUrl, null, downloadTask.tabId)
        );
        if (keyBytes.byteLength !== 16) {
          throw new Error(
            `HLS decryption key at ${key.keyUrl} is ${keyBytes.byteLength} bytes, expected 16`
          );
        }
        keyCache.set(key.keyUrl, keyBytes);
      }
      const iv = key.iv || sequenceIvU8(sequence);
      try {
        return await decryptAesCbc(data, keyBytes, iv);
      } catch (error) {
        throw new Error(`Could not decrypt an HLS segment (key ${key.keyUrl}): ${error.message}. Use Download with yt-dlp for this stream`);
      }
    };

    const totalWork = segments.length + audioSegments.length;
    const countSaved = (lo, hi) =>
      [...savedChunks].filter(i => i >= lo && i < hi).length;
    let completedWork = countSaved(0, segments.length) +
      countSaved(AUDIO_SEGMENT_BASE, AUDIO_SEGMENT_BASE + audioSegments.length);



    const sendProgress = (partial = 0) => {
      downloadTask.downloadedChunks = completedWork;
      const worked = completedWork + (partial > 0 ? Math.min(0.999, partial) : 0);
      const pct = totalWork > 0 ? Math.min(100, (worked / totalWork) * 100) : 0;
      safeSendMessage({
        action: 'downloadProgress',
        downloadId: downloadTask.id,
        progress: partial > 0 ? pct : Math.round(pct),
        downloadedChunks: completedWork,
        totalChunks: totalWork
      });
    };

    const downloadOne = async (index, spec) => {
      if (downloadTask.status !== 'downloading') {
        return false;
      }
      if (savedChunks.has(index)) {
        return true;
      }

      let data = await this.fetchArrayBufferWithRetry(spec.url, this.maxRetryAttempts, spec.range,
        downloadTask.pageUrl, (bytes, streamTotal) => sendProgress(
          streamTotal > 0 ? bytes / streamTotal : 0), downloadTask.tabId);
      if (spec.key) {
        data = await decryptSegment(data, spec.key, spec.sequence);
      }
      downloadTask.totalSize += data.byteLength;
      await this.storage.saveChunk(downloadTask.id, index, data);
      savedChunks.add(index);
      completedWork++;
      sendProgress();
      return true;
    };

    for (let i = 0; i < segments.length; i++) {
      if (downloadTask.status !== 'downloading') {
        break;
      }
      await downloadOne(i, segments[i]);
    }
    for (let i = 0; i < audioSegments.length; i++) {
      if (downloadTask.status !== 'downloading') {
        break;
      }
      await downloadOne(AUDIO_SEGMENT_BASE + i, audioSegments[i]);
    }

    return downloadTask.status === 'downloading';
  }


  async runDashDownload(downloadTask) {



    const hlsTwin = downloadTask.url.replace(/\.mpd([?#]|$)/i, '.m3u8$1');
    if (hlsTwin !== downloadTask.url && MPD_TO_M3U8_HOSTS.has(hostFromUrl(downloadTask.url))) {

      downloadTask.url = hlsTwin;
      return this.runHlsDownload(downloadTask);
    }
    if (hlsTwin !== downloadTask.url) {
      try {
        const twinText = await this.fetchTextWithRetry(hlsTwin, 1, downloadTask.pageUrl, downloadTask.tabId);
        if (twinText.trimStart().startsWith('#EXTM3U')) {
          console.log('DASH: HLS twin answered, using it instead of the MPD');
          downloadTask.url = hlsTwin;
          return this.runHlsDownload(downloadTask);
        }
      } catch (error) {

      }
    }

    const mpdText = await this.fetchTextWithRetry(downloadTask.url, this.maxRetryAttempts, downloadTask.pageUrl, downloadTask.tabId);

    const parsed = parseDashManifest(mpdText, downloadTask);
    let initUrl = parsed.initUrl;
    let segmentUrls = parsed.segmentUrls;



    if (isDashLive(mpdText)) {
      const seen = new Set(segmentUrls);
      const deadline = Date.now() + (downloadTask.liveBudgetMs ?? LIVE_RECORD_BUDGET_MS);
      while (Date.now() < deadline && downloadTask.status === 'downloading') {
        await new Promise(r => setTimeout(r, LIVE_POLL_MS));
        let freshText;
        try { freshText = await this.fetchTextWithRetry(downloadTask.url, 1, downloadTask.pageUrl, downloadTask.tabId); }
        catch { continue; }
        let fresh;
        try { fresh = parseDashManifest(freshText, downloadTask); }
        catch { continue; }
        for (const url of fresh.segmentUrls) {
          if (!seen.has(url)) { seen.add(url); segmentUrls.push(url); }
        }
      }
    }

    if (segmentUrls.length === 0) {
      throw new Error('No segments found in MPD');
    }

    if (initUrl) {
      segmentUrls.unshift(initUrl);
    }





    let drmKeys = downloadTask.drmKeys instanceof Map && downloadTask.drmKeys.size > 0
      ? downloadTask.drmKeys
      : null;
    let drmTracks = null;
    if (!drmKeys && manifestDeclaresDrm(mpdText)) {
      const clearKeys = await clearKeysFromManifest(mpdText, downloadTask.pageUrl);
      if (clearKeys.size > 0) {
        drmKeys = clearKeys;
        drmTracks = null;
        console.log('DASH: ClearKey manifest, using', clearKeys.size, 'inline key(s)');
      } else {
        const pssh = widevinePsshFromManifest(mpdText);
        if (!pssh) {
          throw new Error(
            'This stream is Widevine-protected but the manifest carries no PSSH box the ' +
            'extension can read — use Download with yt-dlp, or set the licence URL in Options');
        }
        const result = await requestWidevineKeys(
          pssh,
          widevineLaurlFromManifest(mpdText),
          downloadTask.url,
          null,
          downloadTask.pageUrl,
          downloadTask.tabId
        );
        if (!result.keys.length) {
          const unarmed = new Error(
            `This stream is Widevine-encrypted and no content keys were obtained (${result.reason}) ` +
            '— set the device blob and licence URL in Options, or use Download with yt-dlp');
          unarmed.dropClass = DROP_CLASSES.DRM_UNARMED;
          throw unarmed;
        }
        drmKeys = keysByKidFromLicense(result.keys);
        drmTracks = null;
        console.log('DASH: obtained', result.keys.length, 'content key(s)');
      }
    }

    downloadTask.isDash = true;
    downloadTask.totalChunks = segmentUrls.length;




    const allIndices = await this.storage.getChunkIndices(downloadTask.id);
    for (const i of allIndices) {
      if (i >= segmentUrls.length) {
        await this.storage.deleteChunk(downloadTask.id, i);
      }
    }
    const savedChunks = new Set(allIndices.filter(i => i < segmentUrls.length));



    downloadTask.totalSize = savedChunks.size > 0 ? (Number(downloadTask.totalSize) || 0) : 0;
    downloadTask.downloadedChunks = savedChunks.size;
    downloadTask.filename = pickBaseFilename(downloadTask.filename, downloadTask.title, downloadTask.pageUrl) + '.mp4';
    await this.updateDownloadIgnoreMissing(downloadTask.id, {
      totalChunks: segmentUrls.length,
      filename: downloadTask.filename,
      isDash: true
    });






    if (drmKeys && savedChunks.has(0)) {
      const initBytes = await this.storage.getChunk(downloadTask.id, 0);
      if (!initBytes) {
        throw new Error(
          'This Widevine stream was interrupted and its init segment is no longer staged — retry the download');
      }
      const initView = initBytes instanceof Uint8Array ? initBytes : new Uint8Array(initBytes);
      drmTracks = parseInitSegment(initView) || [];
      console.log('DASH: resumed with', drmTracks.length, 'encrypted track(s) from the staged init segment');
    }

    for (let i = 0; i < segmentUrls.length; i++) {
      if (downloadTask.status !== 'downloading') {
        break;
      }
      if (savedChunks.has(i)) {
        continue;
      }




      const dashTick = (bytes, streamTotal) => {
        const whole = downloadTask.totalChunks > 0 ? downloadTask.totalChunks : 1;
        const partial = streamTotal > 0 ? Math.min(0.999, bytes / streamTotal) : 0;
        tickProgress(downloadTask,
          ((downloadTask.downloadedChunks + partial) / whole) * 100,
          downloadTask.totalSize + bytes, downloadTask.totalSize + streamTotal);
      };
      let data = await this.fetchArrayBufferWithRetry(segmentUrls[i], this.maxRetryAttempts, null,
        downloadTask.pageUrl, dashTick, downloadTask.tabId);



      if (drmKeys) {
        if (i === 0) {



          drmTracks = parseInitSegment(new Uint8Array(data)) || [];
          console.log('DASH: init segment declares', drmTracks.length, 'encrypted track(s)');
        } else if (drmTracks && drmTracks.length) {
          try {
            const decrypted = await decryptSegment(new Uint8Array(data), drmTracks, drmKeys);
            if (decrypted.written > 0) {
              data = decrypted.bytes.buffer;
            }
          } catch (error) {
            console.warn('CENC decrypt failed for segment', i, ':', error.message);
          }
        }
      }

      downloadTask.totalSize += data.byteLength;
      await this.storage.saveChunk(downloadTask.id, i, data);

      downloadTask.downloadedChunks++;
      const progress = (downloadTask.downloadedChunks / downloadTask.totalChunks) * 100;
      safeSendMessage({
        action: 'downloadProgress',
        downloadId: downloadTask.id,
        progress: Math.round(progress),
        downloadedChunks: downloadTask.downloadedChunks,
        totalChunks: downloadTask.totalChunks
      });
    }

    return downloadTask.status === 'downloading';
  }



  async runSegmentsDownload(downloadTask) {
    const urls = downloadTask.urls;

    downloadTask.isSegments = true;
    downloadTask.totalChunks = urls.length;




    const allIndices = await this.storage.getChunkIndices(downloadTask.id);
    for (const i of allIndices) {
      if (i >= urls.length) {
        await this.storage.deleteChunk(downloadTask.id, i);
      }
    }
    const savedChunks = new Set(allIndices.filter(i => i < urls.length));

    downloadTask.totalSize = savedChunks.size > 0 ? (Number(downloadTask.totalSize) || 0) : 0;
    downloadTask.downloadedChunks = savedChunks.size;
    downloadTask.filename = pickBaseFilename(downloadTask.filename, downloadTask.title, downloadTask.pageUrl) + '.ts';
    await this.updateDownloadIgnoreMissing(downloadTask.id, {
      totalChunks: urls.length,
      filename: downloadTask.filename,
      isSegments: true
    });

    for (let i = 0; i < urls.length; i++) {
      if (downloadTask.status !== 'downloading') {
        break;
      }
      if (savedChunks.has(i)) {
        continue;
      }



      const segmentTick = (bytes, streamTotal) => {
        const whole = downloadTask.totalChunks > 0 ? downloadTask.totalChunks : 1;
        const partial = streamTotal > 0 ? Math.min(0.999, bytes / streamTotal) : 0;
        tickProgress(downloadTask,
          ((downloadTask.downloadedChunks + partial) / whole) * 100,
          downloadTask.totalSize + bytes, downloadTask.totalSize + streamTotal);
      };
      const data = await this.fetchArrayBufferWithRetry(urls[i], this.maxRetryAttempts, null,
        downloadTask.pageUrl, segmentTick, downloadTask.tabId);
      if (i === 0) {
        downloadTask.container = sniffContainer(data);
      }
      downloadTask.totalSize += data.byteLength;
      await this.storage.saveChunk(downloadTask.id, i, data);

      downloadTask.downloadedChunks++;
      const progress = (downloadTask.downloadedChunks / downloadTask.totalChunks) * 100;
      safeSendMessage({
        action: 'downloadProgress',
        downloadId: downloadTask.id,
        progress: Math.round(progress),
        downloadedChunks: downloadTask.downloadedChunks,
        totalChunks: downloadTask.totalChunks
      });
    }

    return downloadTask.status === 'downloading';
  }

  async fetchTextWithRetry(url, attempts, pageUrl, tabId) {
    let lastError = null;
    for (let attempt = 0; attempt <= attempts; attempt++) {
      try {


        const response = await fetchWithTimeout(url, {
          headers: await mediaHeadersFor(url, pageUrl),
          credentials: 'include'
        });
        if (!response.ok) {
          throw new Error(`HTTP error! status: ${response.status}`);
        }
        return await response.text();
      } catch (error) {
        lastError = error;



        const pageText = await this.fetchTextInPageContext(tabId, url);
        if (pageText !== null) {
          return pageText;
        }
        if (attempt < attempts) {
          await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
        }
      }
    }
    throw lastError;
  }

  async downloadChunkWithRetry(downloadTask, chunkIndex) {
    let lastError = null;

    for (let attempt = 0; attempt <= this.maxRetryAttempts; attempt++) {
      try {
        await this.downloadChunk(downloadTask, chunkIndex);
        return;
      } catch (error) {
        lastError = error;
        if (downloadTask.status !== 'downloading') {
          throw error;
        }
        if (attempt < this.maxRetryAttempts) {



          if (isExpiredOrBlocked(error) && Number.isFinite(downloadTask.tabId)) {
            downloadTask.pageLaneEscalated = true;
          }


          await new Promise(resolve => setTimeout(resolve, retryBackoffMs(attempt, lastError && lastError.retryAfterMs)));
        }
      }
    }

    throw lastError;
  }

  async downloadChunk(downloadTask, chunkIndex) {



    if (isOnionUrl(downloadTask.url) && !Number.isFinite(downloadTask.tabId)) {
      throw new Error('onion site needs the page session — reopen the page in a tab, then Retry');
    }
    const isRanged = downloadTask.totalChunks > 1;
    const startByte = chunkIndex * this.chunkSize;
    const endByte = Math.min(startByte + this.chunkSize - 1, downloadTask.totalSize - 1);



    const tabId = Number.isFinite(downloadTask.tabId) ? downloadTask.tabId : null;
    if (tabId !== null && !downloadTask.pageLaneBlocked) {
      const page = await this.fetchBytesInPageContext(tabId, downloadTask.url, startByte, endByte).catch(() => null);


      if (page && !(page.ok === false && page.status === 0)) {
        return this.savePageChunk(downloadTask, chunkIndex, page, isRanged, startByte);
      }


      if (page && page.ok === false && page.status === 0) {
        downloadTask.pageLaneBlocked = true;
      }


      if (downloadTask.pageLaneEscalated && !downloadTask.pageLaneBlocked) {
        const error = new Error('HTTP error! status: 403 — page-lane fetch unavailable after escalation');
        throw error;
      }
    }
    const headers = {
      ...(isRanged ? { Range: `bytes=${startByte}-${endByte}` } : {}),
      ...(await mediaHeadersFor(downloadTask.url, downloadTask.pageUrl))
    };

    const response = await fetchWithTimeout(downloadTask.url, {
      timeoutMs: FETCH_CHUNK_TIMEOUT_MS,
      method: 'GET',
      headers,
      credentials: 'include'
    });

    if (!response.ok) {
      const error = new Error(`HTTP error! status: ${response.status}`);


      const retryAfter = response.headers.get('Retry-After');
      let retryAfterMs = 0;
      if (retryAfter) {
        const seconds = Number(retryAfter);
        retryAfterMs = Number.isFinite(seconds)
          ? Math.min(seconds * 1000, 60000)
          : Math.max(0, Date.parse(retryAfter) - Date.now());
      } else if (response.status === 429 || response.status >= 500) {
        retryAfterMs = 1000;
      }
      if (retryAfterMs > 0) {
        error.retryAfterMs = retryAfterMs;
      }
      throw error;
    }



    if (isRanged && response.status !== 206) {
      throw payloadMismatch(
        `Server ignored the byte range (answered ${response.status} instead of 206) — use yt-dlp for this URL`);
    }

    const chunkType = response.headers.get('Content-Type') || '';
    if (!isMediaContentType(chunkType)) {
      const noun = chunkType.split(';')[0].trim();
      throw payloadMismatch(
        `Server returned ${noun} instead of media ` +
        (/html/i.test(chunkType)
          ? '(the site answered a page, not the file — sign in to it in the tab, then Retry)'
          : '(the site blocked the request, so nothing was saved)')
      );
    }




    const onBytes = (bytes, streamTotal) => {
      const overall = downloadTask.totalSize > 0 ? downloadTask.totalSize : streamTotal;
      if (overall > 0) {
        const done = Math.min(startByte + bytes, overall);
        tickProgress(downloadTask, (done / overall) * 100, done, overall);
      } else {


        tickProgress(downloadTask,
          (chunkIndex / Math.max(1, downloadTask.totalChunks)) * 100, startByte + bytes, 0);
      }
    };

    const chunkData = await readBodyWithProgress(response, onBytes);




    if (chunkData.byteLength === 0) {
      throw payloadMismatch('Server returned an empty body (0 bytes) for this chunk');
    }




    if (chunkIndex === 0 && !looksLikeMediaPayload(chunkData, {
      allowGif: IMAGE_MEDIA_EXTENSIONS.test(downloadTask.filename)
    })) {
      throw payloadMismatch(
        'Server sent a non-media body for a video URL (blocked, expired or hotlink-protected), ' +
        'so nothing was saved — use Download with yt-dlp for this page'
      );
    }


    if (chunkIndex === 0) {
      downloadTask.container = sniffContainer(chunkData);



      if (!isRanged && isInitOnlyMp4(chunkData)) {
        throw payloadMismatch(
          'Server returned only a DASH init segment (no media data) — this is not a playable video');
      }
    }

    await this.storage.saveChunk(downloadTask.id, chunkIndex, chunkData);

    downloadTask.downloadedChunks = (downloadTask.downloadedChunks || 0) + 1;
    const progress = downloadTask.totalChunks > 0
      ? (downloadTask.downloadedChunks / downloadTask.totalChunks) * 100
      : 0;

    safeSendMessage({
      action: 'downloadProgress',
      downloadId: downloadTask.id,
      progress: Math.round(progress),
      downloadedChunks: downloadTask.downloadedChunks,
      totalChunks: downloadTask.totalChunks
    });
  }




  async savePageChunk(downloadTask, chunkIndex, page, isRanged, startByte) {
    if (!page.ok) {
      const error = new Error(`HTTP error! status: ${page.status}`);
      if (page.retryAfter) {
        const seconds = Number(page.retryAfter);
        const retryAfterMs = Number.isFinite(seconds)
          ? Math.min(seconds * 1000, 60000)
          : Math.max(0, Date.parse(page.retryAfter) - Date.now());
        if (retryAfterMs > 0) {
          error.retryAfterMs = retryAfterMs;
        }
      }
      throw error;
    }
    const chunkType = page.contentType || '';
    if (!isMediaContentType(chunkType)) {
      const noun = chunkType.split(';')[0].trim();
      throw payloadMismatch(
        `Server returned ${noun} instead of media ` +
        (/html/i.test(chunkType)
          ? '(the site answered a page, not the file — sign in to it in the tab, then Retry)'
          : '(the site blocked the request, so nothing was saved)')
      );
    }
    if (isRanged && page.status !== 206) {
      throw payloadMismatch(
        `Server ignored the byte range (answered ${page.status} instead of 206) — use yt-dlp for this URL`);
    }
    const chunkData = page.bytes;
    if (!chunkData || chunkData.byteLength === 0) {
      throw payloadMismatch('Server returned an empty body (0 bytes) for this chunk');
    }
    if (chunkIndex === 0 && !looksLikeMediaPayload(chunkData, {
      allowGif: IMAGE_MEDIA_EXTENSIONS.test(downloadTask.filename)
    })) {
      throw payloadMismatch(
        'Server sent a non-media body for a video URL (blocked, expired or hotlink-protected), ' +
        'so nothing was saved — use Download with yt-dlp for this page'
      );
    }
    if (chunkIndex === 0) {
      downloadTask.container = sniffContainer(chunkData);
      if (!isRanged && isInitOnlyMp4(chunkData)) {
        throw payloadMismatch(
          'Server returned only a DASH init segment (no media data) — this is not a playable video');
      }
    }
    await this.storage.saveChunk(downloadTask.id, chunkIndex, chunkData);
    downloadTask.downloadedChunks = (downloadTask.downloadedChunks || 0) + 1;
    const progress = downloadTask.totalChunks > 0
      ? (downloadTask.downloadedChunks / downloadTask.totalChunks) * 100
      : 0;
    const overall = downloadTask.totalSize > 0 ? downloadTask.totalSize : 0;
    const done = Math.min(startByte + chunkData.byteLength, overall || startByte + chunkData.byteLength);
    if (overall > 0) {
      tickProgress(downloadTask, (done / overall) * 100, done, overall);
    } else {
      tickProgress(downloadTask, (downloadTask.downloadedChunks / Math.max(1, downloadTask.totalChunks)) * 100, startByte + chunkData.byteLength, 0);
    }
    safeSendMessage({
      action: 'downloadProgress',
      downloadId: downloadTask.id,
      progress: Math.round(progress),
      downloadedChunks: downloadTask.downloadedChunks,
      totalChunks: downloadTask.totalChunks
    });
  }

  async getFileMetadata(url, downloadTask) {



    if (isOnionUrl(url) && downloadTask && Number.isFinite(downloadTask.tabId)) {
      const pageProbe = await probeMediaInPage(downloadTask.tabId, url).catch(() => null);
      if (pageProbe && pageProbe.status !== 0) {
        return pageProbe;
      }
    }


    try {
      const response = await fetchWithTimeout(url, { method: 'HEAD', credentials: 'include' });
      const contentLength = response.headers.get('Content-Length');
      const acceptRanges = response.headers.get('Accept-Ranges');
      const contentType = response.headers.get('Content-Type') || '';

      if (response.ok && contentLength && parseInt(contentLength, 10) > 0) {
        return {
          status: response.status,
          size: parseInt(contentLength, 10),
          supportsRange: acceptRanges === 'bytes',
          contentType
        };
      }
    } catch {

    }
    return this.getFileMetadataByRange(url);
  }



  async getFileMetadataByRange(url) {
    try {
      const response = await fetchWithTimeout(url, {
        method: 'GET',
        headers: { Range: 'bytes=0-0', ...(await authHeadersFor(url)) },
        credentials: 'include'
      });

      const contentType = response.headers.get('Content-Type') || '';
      if (response.status >= 400) {
        return { status: response.status, size: 0, supportsRange: false, contentType };
      }
      if (response.status === 206) {

        const total = (response.headers.get('Content-Range') || '').match(/\/(\d+)\s*$/);
        if (total) {
          return { size: parseInt(total[1], 10), supportsRange: true, contentType };
        }
      }


      return { size: 0, supportsRange: false, contentType };
    } catch {
      return { size: 0, supportsRange: false, contentType: '' };
    }
  }

  async pauseDownload(downloadId) {
    const downloadTask = this.activeDownloads.get(downloadId);
    if (downloadTask) {
      downloadTask.status = 'paused';
      await this.storage.updateDownload(downloadId, {
        status: 'paused',


        downloadedChunks: downloadTask.downloadedChunks || 0
      });
      this.activeDownloads.delete(downloadId);
    } else {




      const queued = this.downloadQueue.find(downloadId);
      if (queued) {
        queued.status = 'paused';
      }
      await this.storage.updateDownload(downloadId, { status: 'paused' });
    }
  }

  async resumeDownload(downloadId) {
    const downloads = await this.storage.getAllDownloads();
    const downloadTask = downloads.find(d => d.id === downloadId);

    if (downloadTask && (downloadTask.status === 'paused' ||
        downloadTask.status === 'awaiting-session')) {
      if (downloadTask.status === 'awaiting-session') {



        this.downloadQueue.enqueue(downloadTask);
        try {
          const origin = new URL(downloadTask.url).origin;
          await resumeAwaitingSessionTasks(origin);
          return;
        } catch (error) {

        }
      }
      downloadTask.status = 'pending';
      await this.storage.updateDownload(downloadId, { status: 'pending' });
      this.downloadQueue.enqueue(downloadTask);
      Promise.resolve(this.processQueue()).catch(() => {});
    }
  }





  async taskUrlForLog(downloadTask) {
    const inMemory = downloadTask.url ||
      (Array.isArray(downloadTask.urls) && downloadTask.urls[0]) || null;
    if (inMemory) {
      return inMemory;
    }
    try {
      const record = await this.storage.getDownload(downloadTask.id);
      return (record && (record.url ||
        (Array.isArray(record.urls) && record.urls[0]))) || null;
    } catch (error) {
      return null;
    }
  }




  async updateDownloadIgnoreMissing(downloadId, patch) {
    try {
      await this.storage.updateDownload(downloadId, patch);
    } catch (error) {
      if (!/not found/i.test(String(error && error.message))) {
        throw error;
      }
    }
  }





  deleteDownload(downloadId) {
    return this.storage.deleteDownload(downloadId);
  }

  async cancelDownload(downloadId) {
    const activeTask = this.activeDownloads.get(downloadId);
    this.downloadQueue.remove(downloadId);
    if (activeTask) {




      activeTask.status = 'cancelled';
      await this.updateDownloadIgnoreMissing(downloadId, { status: 'cancelled' });
      recordRunOutcome(activeTask.pageUrl, activeTask.canonicalKey, 'cancelled', null, activeTask.url);
      noteRunSettled(activeTask.pageUrl);
      this.sweepCancelledDownload(activeTask).catch(error => {
        console.warn('Cancelled download sweep failed:', error.message);
      });
      this.notifyHubCancel(activeTask, downloadId);
      return;
    }




    try {
      const record = await this.storage.getDownload(downloadId);
      if (record) {
        recordRunOutcome(record.pageUrl, record.canonicalKey, 'cancelled', null, record.url);
        noteRunSettled(record.pageUrl);
        this.notifyHubCancel(record, downloadId);
      }
    } catch (error) {

    }
    await this.storage.deleteChunks(downloadId);
    await this.storage.deleteDownload(downloadId);
  }













  async cancelAll() {
    const records = await this.storage.getAllDownloads().catch(() => []);




    const live = records.filter(record => record &&
      ['downloading', 'pending', 'paused', 'awaiting-session', 'awaiting-browser',
        'hub-queued', 'queued']
        .includes(record.status));
    const result = { cancelled: 0, ytDlpStopped: 0, errors: [] };
    for (const record of live) {
      const parkedOnHub = record.status === 'hub-queued' || record.status === 'queued';
      const viaYtDlp = !parkedOnHub && (record.viaYtDlp === true || Boolean(record.jobId));
      try {
        if (viaYtDlp) {
          await stopYtDlpJob(record.jobId || '', record.id);
          result.ytDlpStopped += 1;
        } else {
          await this.cancelQueuedToTombstone(record.id);
        }
        result.cancelled += 1;
      } catch (error) {
        result.errors.push(error && error.message ? error.message : String(error));
      }
    }
    return result;
  }






  async retryAllFailed() {
    const records = await this.storage.getAllDownloads().catch(() => []);
    const failed = records.filter(record => record && record.status === 'failed');
    const result = { retried: 0, skipped: 0, errors: [] };
    for (const record of failed) {
      if (!record.url && !(record.urls && record.urls.length)) {
        result.skipped += 1;
        continue;
      }
      try {
        const queued = await this.addToQueue({
          url: record.url,
          urls: record.urls || null,
          kind: record.kind || null,
          title: record.title || null,
          site: record.site || null,
          tags: record.tags || null,
          pageUrl: record.pageUrl || (await activeTabUrl()),
          tabId: await tabIdForDownloadRetry(record),
          thumbnail: record.thumbnail || null,
          force: true
        });
        if (!queued) {
          result.skipped += 1;
          continue;
        }
        await this.deleteDownload(record.id).catch(() => {});
        result.retried += 1;
      } catch (error) {
        result.errors.push(error && error.message ? error.message : String(error));
      }
    }
    return result;
  }






  async cancelQueuedToTombstone(downloadId) {
    this.downloadQueue.remove(downloadId);
    let record = null;
    try {
      record = await this.storage.getDownload(downloadId);
    } catch (error) {
      record = null;
    }
    await this.storage.deleteChunks(downloadId);
    if (!record) {
      await this.storage.deleteDownload(downloadId);
      return;
    }
    recordRunOutcome(record.pageUrl, record.canonicalKey, 'cancelled', null, record.url);
    noteRunSettled(record.pageUrl);
    this.notifyHubCancel(record, downloadId);
    await this.updateDownloadIgnoreMissing(downloadId, { status: 'cancelled' });
  }









  notifyHubCancel(source, downloadId) {
    if (!source) return;
    const target = source.hubHandoffItem
      || (source.hubJobId ? `item-${downloadId}` : null);
    if (!target) return;
    if (typeof hubCancelItem !== 'function') return;
    hubCancelItem(target).catch(error => {
      console.warn(`Hub cancel notify failed for ${downloadId}: ${error && error.message}`);
    });
  }



  async sweepCancelledDownload(downloadTask) {
    const deadline = Date.now() + 120000;
    while (!downloadTask.writerDone && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    try {
      await this.storage.deleteChunks(downloadTask.id);
      await this.storage.deleteDownload(downloadTask.id);
    } catch (error) {
      console.warn('Cancelled download cleanup incomplete:', error.message);
    }
  }

  async getActiveDownloads() {
    const active = Array.from(this.activeDownloads.values());
    const stored = await this.storage.getActiveDownloads();
    const seen = new Set(active.map(d => d.id));
    return active.concat(stored.filter(d => !seen.has(d.id)));
  }

  cleanupFinishedTasks() {
    for (const [id, task] of this.activeDownloads.entries()) {

      if (task.status === 'complete' || task.status === 'failed' ||
          task.status === 'cancelled' || task.status === 'hub-queued') {
        this.activeDownloads.delete(id);
      }
    }
  }
}

class MemoryManager {
  constructor(downloadEngine) {
    this.enabled = true;
    this.downloadEngine = downloadEngine;
  }

  async checkMemoryUsage() {
    try {
      const settings = await chrome.storage.local.get('memoryOptimization');
      this.enabled = settings.memoryOptimization !== false;

      if (this.enabled) {
        this.downloadEngine.cleanupFinishedTasks();
      }
      return this.enabled;
    } catch (error) {
      console.error('Memory optimization check failed:', error);
      return false;
    }
  }
}

class VideoScraper {
  constructor() {
    this.seenUrls = new Set();
  }

  async scrapeVideoPage(pageUrl, tabId = null) {
    try {
      console.log(`Scraper: Retrieving ${pageUrl}`);



      let rawHtml = null;
      if (tabId !== null && tabId !== undefined || isOnionUrl(pageUrl)) {
        if (tabId !== null && tabId !== undefined) {
          rawHtml = await fetchHtmlInPageContext(tabId).catch(() => null);
        }


        if (!rawHtml && isOnionUrl(pageUrl)) {
          throw new Error(`Cannot scrape onion URL without tab context: ${pageUrl}`);
        }
      }
      if (!rawHtml) {
        const response = await fetchWithTimeout(pageUrl, {
          timeoutMs: FETCH_PAGE_TIMEOUT_MS,
          headers: await authHeadersFor(pageUrl),
          credentials: 'include'
        });
        if (!response.ok) {
          throw new Error(`Failed to fetch ${pageUrl}: ${response.status}`);
        }
        rawHtml = await response.text();
      }

      const html = decodeMediaText(rawHtml);

      if (typeof DOMParser === 'undefined') {
        return this.scrapeHtmlWithRegex(html, pageUrl);
      }

      const doc = new DOMParser().parseFromString(html, 'text/html');

      const videos = [];

      const videoElements = new Set();

      doc.querySelectorAll('video').forEach(video => {
        const src = video.querySelector('source[src]')?.getAttribute('src') || video.getAttribute('src');
        if (src && src.startsWith('http')) {
          videoElements.add(src);
        }
      });

      doc.querySelectorAll('source[src^="http"]').forEach(source => {
        const src = source.getAttribute('src').split(' ')[0];
        if (src && src.startsWith('http')) {
          videoElements.add(src);
        }
      });



      const docPageTitle = stripSiteSuffix(
        doc.querySelector('meta[property="og:title"]')?.getAttribute('content') ||
        doc.title || '', pageUrl);

      videoElements.forEach(src => {
        videos.push({
          url: src,
          kind: 'media',
          scan: true,


          title: videoElements.size === 1 ? this.extractTitle(doc, src) : null,
          pageTitle: docPageTitle,
          thumbnail: this.extractThumbnail(doc, src),
          description: this.extractDescription(doc),
          site: this.detectSite(doc, pageUrl),
          tags: this.extractTags(doc),
          platform: this.detectPlatform(src),
          pageUrl
        });
      });

      const scripted = this.scrapeHtmlWithRegex(rawHtml, pageUrl);
      const allVideos = this.deduplicateAndSortVideos([...videos, ...scripted]);



      for (const video of allVideos) {
        if (video && video.url) {
          this.seenUrls.add(video.url);
        }
      }

      const relatedVideos = await this.findRelatedVideos(doc, pageUrl);
      return [...allVideos, ...relatedVideos];

    } catch (error) {
      console.error('Scrape error:', error);
      noteScrapeFailure('page', pageUrl, error);
      return [];
    }
  }

  scrapeHtmlWithRegex(rawHtml, pageUrl) {
    const videos = [];
    const seen = new Set(this.seenUrls);



    const html = decodeMediaText(rawHtml);

    const srcPattern = /(?:src|data-src)\s*=\s*["']([^"']+)["']/gi;
    const hrefPattern = /href\s*=\s*["']([^"']*(?:\/video\/|\/watch\?v=|\/embed\/|\/shorts\/|\.(?:mp4|webm|m4v|mkv|mov|m3u8|mpd))[^"']*)["']/gi;

    const jsonSrcPattern = /"src"\s*:\s*"([^"]+)"/gi;






    const bareJsonMediaPattern = /"(https?:\/\/[^"\s<>]+?\.(?:mp4|webm|m4v|mkv|mov|m3u8|mpd)(?:[?#][^"]*)?)"/gi;
    const ogTitleMatch = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    const keywordsMatch = html.match(/<meta[^>]+name=["']keywords["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']keywords["']/i);
    const siteNameMatch = html.match(/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']+)["']/i);
    const siteName = (siteNameMatch && siteNameMatch[1].trim()) || deriveSiteName(pageUrl) || null;
    const pageTags = keywordsMatch
      ? keywordsMatch[1].split(',').map(tag => tag.trim()).filter(tag => tag && tag.length <= 60).slice(0, 20)
      : [];





    const pageTitle = stripSiteSuffix(
      (ogTitleMatch && ogTitleMatch[1]) || (titleMatch && titleMatch[1]) || '', pageUrl);

    for (const pattern of [srcPattern, jsonSrcPattern, hrefPattern, bareJsonMediaPattern]) {
      let match;
      while ((match = pattern.exec(html)) !== null) {
        const raw = match[1];
        if (!/\.(mp4|webm|m4v|mkv|mov|m3u8|mpd|mp3|m4a|ogg|opus)([?#]|$)/i.test(raw) &&
            !pattern.toString().includes('href')) {
          continue;
        }

        const normalized = this.normalizeUrl(raw, pageUrl);
        if (normalized && normalized.startsWith('http') && !seen.has(normalized)) {
          seen.add(normalized);
          this.seenUrls.add(normalized);
          videos.push({
            url: normalized,
            kind: 'media',
            scan: true,
            title: null,
            pageTitle,
            thumbnail: null,
            description: null,
            site: siteName,
            tags: pageTags,
            platform: this.detectPlatform(normalized),
            pageUrl
          });
        }
      }
    }




    const fullMedia = videos.filter((video) => !PREVIEW_URL_PATTERN.test(video.url));
    const result = fullMedia.length > 0 ? fullMedia : videos;




    if (result.length === 1 && pageTitle) {
      result[0].title = pageTitle;
    }

    return result;
  }

  extractTitle(doc, _videoUrl) {
    const prioritySelectors = ['h1', '[data-title]', 'meta[property="og:title"]'];

    let title = null;
    for (const selector of prioritySelectors) {
      const element = doc.querySelector(selector);
      if (!element) {
        continue;
      }
      const candidate = element.textContent ||
        element.getAttribute('content') ||
        element.getAttribute('title') || null;
      if (candidate && candidate.trim() && !title) {
        title = candidate.trim();
      }
    }

    return title && title.trim() && title.trim() !== 'Video' ? title.trim() : null;
  }

  extractTags(doc) {
    const tags = new Set();
    const add = (value) => {
      for (const part of String(value || '').split(',')) {
        const tag = part.trim();
        if (tag && tag.length <= 60) {
          tags.add(tag);
        }
      }
    };

    for (const meta of doc.querySelectorAll(
      'meta[property="og:video:tag"], meta[property="video:tag"], meta[name="keywords"]'
    )) {
      add(meta.getAttribute('content'));
    }

    for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const data = JSON.parse(script.textContent || 'null');
        for (const node of (Array.isArray(data) ? data : [data])) {
          const kw = node && (node.keywords || node.tags);
          if (kw) {
            add(Array.isArray(kw) ? kw.join(',') : kw);
          }
        }
      } catch {

      }
    }

    return Array.from(tags).slice(0, 20);
  }

  detectSite(doc, pageUrl) {
    const meta = doc.querySelector('meta[property="og:site_name"]');
    const declared = meta ? (meta.getAttribute('content') || '').trim() : '';
    return declared || deriveSiteName(pageUrl) || null;
  }

  extractThumbnail(doc, _videoUrl) {
    let thumbnail = null;

    const imageSelectors = [
      'meta[property="og:image"]',
      'meta[property="twitter:image"]',
      '[data-thumbnail]',
      '[data-poster]',
      'video[data-poster]'
    ];

    for (const selector of imageSelectors) {
      const metaImage = doc.querySelector(selector);
      if (metaImage?.getAttribute && metaImage.getAttribute('content')) {
        thumbnail = metaImage.getAttribute('content');
        break;
      }
      if (metaImage?.getAttribute && metaImage.getAttribute('src')) {
        thumbnail = metaImage.getAttribute('src');
        break;
      }
    }

    return thumbnail?.trim() && thumbnail.startsWith('http') ? thumbnail.trim() : null;
  }

  extractDescription(doc) {
    const selectors = [
      'meta[name="description"]',
      'meta[property="og:description"]',
      '[data-description]',
      '[data-summary]',
      'article p'
    ];

    for (const selector of selectors) {
      const element = doc.querySelector(selector);
      if (element?.textContent && element.textContent.trim().length > 20) {
        return element.textContent.trim();
      }
    }

    return null;
  }

  detectPlatform(videoUrl) {
    if (videoUrl.includes('youtube.com') || videoUrl.includes('youtu.be')) {
      return 'youtube';
    }
    if (videoUrl.includes('vimeo.com')) {
      return 'vimeo';
    }
    if (videoUrl.includes('tiktok.com')) {
      return 'tiktok';
    }
    if (videoUrl.includes('facebook.com') || videoUrl.includes('fb.watch')) {
      return 'facebook';
    }
    if (videoUrl.includes('twitter.com') || videoUrl.includes('x.com')) {
      return 'twitter';
    }
    return 'unknown';
  }

  async findRelatedVideos(doc, pageUrl) {
    const related = [];
    const seen = new Set(this.seenUrls);

    const relatedSelectors = [
      '.related-video',
      '.recommended-video',
      '[data-related]',
      '[data-recommendation]',
      '.up-next',
      '[data-up-next]',
      '.related-videos',
      '#related-videos',
      'aside .video-item',
      '.sidebar a[href*="/video/"]',
      'a[href*="/video/"]',
      'a[href*="/watch?v="]',
      'a[href*="/embed/"]',
      'a[href*="/shorts/"]'
    ];

    for (const selector of relatedSelectors) {
      for (const element of doc.querySelectorAll(selector)) {
        const rawHref = element.getAttribute?.('href') ||
          element.getAttribute?.('data-url') ||
          element.querySelector('a')?.getAttribute?.('href');

        if (!rawHref) {
          continue;
        }

        const normalized = this.normalizeUrl(rawHref, pageUrl);
        if (normalized && !seen.has(normalized)) {
          seen.add(normalized);

          related.push({
            url: normalized,
            kind: 'page',
            title: element.textContent?.trim().slice(0, 120) ||
              this.extractTitleFromUrl(new URL(normalized)),
            thumbnail: null,
            description: null,
            platform: this.detectPlatform(normalized),
            pageUrl
          });
        }
      }
    }

    return related;
  }

  extractTitleFromUrl(url) {
    const pathname = url.pathname;
    const slug = pathname.split('/').filter(Boolean).pop();

    try {
      return slug?.replace(/[-_]/g, ' ')
        ?.replace(/\.[^/.]+$/, '')
        ?.replace(/\d+/g, ' ')
        ?.replace(/\s+/g, ' ')
        ?.trim() || 'Video';
    } catch {
      return 'Video';
    }
  }

  normalizeUrl(url, baseUrl) {
    if (!url) return null;

    url = decodeMediaText(url).trim();

    if (url.startsWith('http')) {
      try {
        return new URL(url).href;
      } catch {
        return url;
      }
    } else if (url.startsWith('//')) {
      return `https:${url}`;
    } else if (url.startsWith('/') && baseUrl) {
      try {
        return new URL(url, new URL(baseUrl).origin).href;
      } catch {
        return url;
      }
    }

    return null;
  }

  deduplicateAndSortVideos(videos) {
    const seen = new Set(this.seenUrls);

    const filtered = videos.filter(video => {
      const normalized = this.normalizeUrl(video?.url);
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        return true;
      }
      return false;
    });

    return filtered.sort((a, b) => (a.url.length - b.url.length));
  }

  async getRemoteStorageSettings() {
    return await chrome.storage.local.get([
      'onedriveAccessToken',
      'googleDriveAccessToken',
      'googleDriveRefreshToken',
      'onedriveEmail',
      'googleDriveEmail',
      'googleDriveTokenExpiry',
      'preferredCloudStorage'
    ]);
  }

  async googleDriveBlobCapped(response, maxBytes) {
    const type = response.headers.get('Content-Type') || 'video/mp4';
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const parts = [];
      let size = 0;
      for (;;) {
        const piece = await reader.read();
        if (piece.done) break;
        parts.push(piece.value);
        size += piece.value.byteLength;
        if (size > maxBytes) {
          try { await reader.cancel(); } catch (error) {   }
          throw new Error(`Google Drive upload exceeds the ${maxBytes}-byte cap`);
        }
      }
      return new Blob(parts, { type });
    }
    const blob = await response.blob();
    if (blob.size > maxBytes) {
      throw new Error(`Google Drive upload exceeds the ${maxBytes}-byte cap`);
    }
    return blob;
  }

  async saveToGoogleDrive(fileUrl, filename, pageUrl, authRetry = true) {
    if (await torBuildReady()) {
      return { success: false, error: 'Cloud uploads are disabled in the Tor build' };
    }

    try {
      let accessToken = await googleDriveAccessToken();
      const headers = await mediaHeadersFor(fileUrl, pageUrl);
      const response = await fetchWithTimeout(fileUrl, {
        timeoutMs: FETCH_CHUNK_TIMEOUT_MS,
        headers
      });
      if (!response.ok) {
        throw new Error(`Failed to fetch ${fileUrl}: ${response.status}`);
      }
      const declared = Number(response.headers.get('Content-Length'));
      const maxBytes = 5 * 1024 * 1024 * 1024;
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error(`Google Drive upload exceeds the ${maxBytes}-byte cap`);
      }
      const mime = response.headers.get('Content-Type') || 'video/mp4';
      const stream = response.body && typeof response.body.pipeThrough === 'function' &&
        typeof TransformStream === 'function' ? response.body : null;
      const resumable = stream && (!Number.isFinite(declared) || declared <= 0 ||
        declared > 8 * 1024 * 1024);
      let uploadUrl = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart';
      let uploadBody;
      let uploadHeaders = { 'Authorization': `Bearer ${accessToken}` };
      let method = 'POST';

      if (resumable) {


        const session = await fetchWithTimeout(
          'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable',
          {
            timeoutMs: FETCH_UPLOAD_TIMEOUT_MS,
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
              'X-Upload-Content-Type': mime,
              ...(Number.isFinite(declared) && declared > 0
                ? { 'X-Upload-Content-Length': String(declared) } : {})
            },
            body: JSON.stringify({ name: filename, mimeType: mime })
          }
        );
        if (!session.ok) {
          throw new Error(`Google Drive resumable session failed: ${session.status}`);
        }
        uploadUrl = session.headers.get('Location') || session.headers.get('location');
        if (!uploadUrl) throw new Error('Google Drive resumable session returned no upload URL');
        let metered = stream;
        let total = 0;
        metered = stream.pipeThrough(new TransformStream({
          transform(chunk, controller) {
            total += chunk.byteLength;
            if (total > maxBytes) {
              controller.error(new Error(`Google Drive upload exceeds the ${maxBytes}-byte cap`));
              return;
            }
            controller.enqueue(chunk);
          }
        }));
        uploadBody = metered;
        uploadHeaders = {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': mime
        };
        method = 'PUT';
      } else {
        const blob = await this.googleDriveBlobCapped(response, maxBytes);
        const metadata = JSON.stringify({ name: filename, mimeType: blob.type || mime });
        const form = new FormData();
        form.append('metadata', new Blob([metadata], { type: 'application/json' }));
        form.append('file', blob);
        uploadBody = form;
      }

      let uploadResponse = await fetchWithTimeout(uploadUrl, {
        timeoutMs: FETCH_UPLOAD_TIMEOUT_MS,
        method,
        headers: uploadHeaders,
        body: uploadBody,
        ...(resumable ? { duplex: 'half' } : {})
      });
      if (uploadResponse.status === 401 && authRetry) {


        await googleDriveAccessToken(true);
        return this.saveToGoogleDrive(fileUrl, filename, pageUrl, false);
      }
      if (!uploadResponse.ok) {
        throw new Error(`Google Drive upload failed: ${uploadResponse.status}`);
      }
      const { id } = await uploadResponse.json();
      return { success: true, id, url: `https://drive.google.com/file/d/${id}/view` };
    } catch (error) {
      console.error('Google Drive save error:', error);
      return { success: false, error: error.message };
    }
  }



  findListingLinks(doc, pageUrl, kinds = ['video', 'gallery', 'page']) {
    const selectorGroups = {
      video: [
        'a[href*="/video/"]',
        'a[href*="/videos/"]',
        'a[href*="/watch?v="]',
        'a[href*="/embed/"]'
      ],
      shorts: [
        'a[href*="/shorts/"]'
      ],
      gallery: [
        'a[href*="/photo/"]',
        'a[href*="/gallery/"]',
        'a[href*="/model/"]',
        'a[href*="/posts/"]',
        'a[href*="/p/"]'
      ],
      page: [
        'a[href*="page="]',
        'a[rel="next"]'
      ]
    };

    const links = [];
    const seen = new Set();
    for (const kind of kinds) {
      for (const selector of selectorGroups[kind] || []) {
        for (const element of doc.querySelectorAll(selector)) {
          const href = element.getAttribute('href');
          const normalized = this.normalizeUrl(href, pageUrl);
          if (!normalized || seen.has(normalized)) {
            continue;
          }
          try {
            if (new URL(normalized).origin !== new URL(pageUrl).origin) {
              continue;
            }
          } catch {
            continue;
          }
          seen.add(normalized);



          const title = (element.getAttribute('title')
            || element.getAttribute('aria-label')
            || (element.textContent || '').trim()
            || element.querySelector?.('img')?.getAttribute('alt')
            || '').slice(0, 200);
          const image = element.querySelector?.('img')?.getAttribute('src') || null;
          links.push({
            url: normalized,
            title: title || null,
            thumbnail: image ? this.normalizeUrl(image, pageUrl) : null,
            kind
          });
        }
      }
    }
    return links;
  }

}

const videoScraper = new VideoScraper();
const adFilterEngine = new AdFilterEngine();
const downloadEngine = new DownloadEngine();
downloadEngine.videoScraper = videoScraper;
const memoryManager = new MemoryManager(downloadEngine);

const detectedMediaByTab = new Map();


const chaseContexts = new Map();
const MAX_MEDIA_PER_TAB = 100;





let persistMediaTimer = null;

function scheduleDetectedMediaPersist() {
  if (persistMediaTimer) {
    return;
  }
  persistMediaTimer = setTimeout(() => {
    persistMediaTimer = null;
    const serialised = {};
    for (const [tabId, tabMedia] of detectedMediaByTab) {
      serialised[tabId] = Array.from(tabMedia.values());
    }



    Promise.resolve(sessionArea().set({ detectedMediaByTab: serialised })).catch(() => {

    });
  }, 500);
}

async function restoreDetectedMedia() {
  try {
    const stored = await sessionArea().get('detectedMediaByTab');
    const saved = stored && stored.detectedMediaByTab;
    if (!saved) {
      return;
    }
    for (const [tabId, entries] of Object.entries(saved)) {
      if (!Array.isArray(entries) || entries.length === 0) {
        continue;
      }
      detectedMediaByTab.set(Number(tabId), new Map(entries.map(entry => [entry.url, entry])));
    }
  } catch (error) {

  }
}

function isMediaResponse(details) {
  const headers = details.responseHeaders || [];
  const contentTypeHeader = headers.find(
    h => h.name.toLowerCase() === 'content-type'
  );
  const contentType = (contentTypeHeader && contentTypeHeader.value) || '';
  const url = details.url;

  if (/^video\//i.test(contentType) || /^audio\//i.test(contentType)) {
    return true;
  }
  if (contentType.includes('mpegurl') || contentType.includes('dash+xml')) {
    return true;
  }


  if (/^image\//i.test(contentType) && /\.(jpe?g|png|webp|avif)([?#]|$)/i.test(url)) {
    return true;
  }
  return /\.(mp4|webm|m4v|mkv|mov|mp3|m4a|ogg|opus|m3u8|mpd|gif)([?#]|$)/i.test(url);
}

function recordMediaResponse(details) {
  if (details.tabId < 0 || !isMediaResponse(details)) {
    return;
  }

  let tabMedia = detectedMediaByTab.get(details.tabId);
  if (!tabMedia) {
    tabMedia = new Map();
    detectedMediaByTab.set(details.tabId, tabMedia);
  }

  const headers = details.responseHeaders || [];
  const contentTypeHeader = headers.find(h => h.name.toLowerCase() === 'content-type');
  const contentLengthHeader = headers.find(h => h.name.toLowerCase() === 'content-length');
  const contentDispositionHeader = headers.find(h => h.name.toLowerCase() === 'content-disposition');
  const contentDispositionName = contentDispositionHeader
    ? contentDispositionFilename(contentDispositionHeader.value)
    : null;
  const existing = tabMedia.get(details.url) || {};
  const documentPageUrl = details.documentUrl || null;
  const titlePageChanged = Boolean(documentPageUrl && existing.pageUrl &&
    existing.pageUrl !== documentPageUrl);
  tabMedia.set(details.url, {
    url: details.url,
    mimeType: (contentTypeHeader && contentTypeHeader.value) || 'unknown',
    contentType: (contentTypeHeader && contentTypeHeader.value) || null,
    size: contentLengthHeader ? parseInt(contentLengthHeader.value, 10) : (existing.size || null),
    contentDispositionName: contentDispositionName || existing.contentDispositionName || null,
    metadata: existing.metadata || null,
    dropClass: existing.dropClass || contentAdDropFor(details.url) || null,
    mainMedia: existing.mainMedia || (contentMainMediaFor(details.url) ? true : null),


    thumbnail: existing.thumbnail || null,
    itemTitle: titlePageChanged ? null : existing.itemTitle || null,
    pageUrl: documentPageUrl || existing.pageUrl || null,
    timestamp: Date.now()
  });

  if (tabMedia.size > MAX_MEDIA_PER_TAB) {
    const entries = Array.from(tabMedia.entries())
      .sort((a, b) => b[1].timestamp - a[1].timestamp)
      .slice(MAX_MEDIA_PER_TAB);
    for (const [url] of entries) {
      tabMedia.delete(url);
    }
  }

  mintMatch(details.tabId, details.url);
  scheduleDetectedMediaPersist();
}

chrome.webRequest.onResponseStarted.addListener(
  recordMediaResponse,
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);




chrome.webRequest.onBeforeRequest.addListener(
  noteLicenseCandidate,
  { urls: ['<all_urls>'] },
  ['requestBody']
);

chrome.webRequest.onBeforeSendHeaders.addListener(
  rememberLicenseRequest,
  { urls: ['<all_urls>'] },
  ['requestHeaders']
);




chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    const auth = (details.requestHeaders || []).find(
      header => /^(authorization|x-api-key)$/i.test(header.name)
    );
    if (!auth) {
      return;
    }
    let origin = details.initiator;
    try {
      origin = origin || new URL(details.url).origin;
    } catch (error) {
      return;
    }
    const value = `${auth.name}: ${auth.value}`;
    if (lastAuthHeader.get(origin) === value) {
      return;
    }
    lastAuthHeader.set(origin, value);
    saveSiteAuth(origin, { authHeader: value }).catch(() => {});
  },
  { urls: ['<all_urls>'] },
  ['requestHeaders']
);

chrome.tabs.onRemoved.addListener((tabId) => {
  chaseContexts.delete(tabId);
  detectedMediaByTab.delete(tabId);
  seenAutoDownloadUrls.delete(tabId);
  autoDownloadTitles.delete(tabId);

  if (sessionStoreAvailable()) {
    try {
      ignoreStorageError(chrome.storage.session.remove(seenStorageKey(tabId)));
    } catch (e) {

    }
  }
});

function isManifestMedia(media) {
  return /\.(m3u8|mpd)([?#]|$)/i.test(media.url) ||
    /mpegurl|dash\+xml/i.test(media.mimeType || '');
}

function isSegmentMedia(media) {
  return /\.(ts|m4s)([?#]|$)/i.test(media.url) ||
    /mp2t/i.test(media.mimeType || '');
}







function segmentNumber(url) {
  const withoutQuery = String(url || '').split('?')[0];
  const inPath = withoutQuery.match(/(\d+)(?=[^/]*$)/);
  if (inPath) {
    return parseInt(inPath[1], 10);
  }
  const lastRun = String(url || '').match(/(\d+)(?!.*\d)/);
  return lastRun ? parseInt(lastRun[1], 10) : Number.MAX_SAFE_INTEGER;
}

const lastHarvestScanned = new Map();

async function harvestTabHistory(tabId) {
  let injection = null;



  for (const allFrames of [true, false]) {
    try {
      injection = await chrome.scripting.executeScript({
        target: { tabId, allFrames },
        func: collectPageMediaHistory
      });
      break;
    } catch (error) {
      injection = null;
    }
  }
  if (!injection) {
    return 0;
  }

  const collected = [];
  for (const frame of injection) {
    const frameItems = frame && frame.result;
    if (Array.isArray(frameItems)) {
      collected.push(...frameItems);
    }
  }
  if (collected.length === 0) {
    return 0;
  }


  lastHarvestScanned.set(tabId, collected.length);

  let tabMedia = detectedMediaByTab.get(tabId);
  if (!tabMedia) {
    tabMedia = new Map();
    detectedMediaByTab.set(tabId, tabMedia);
  }

  let added = 0;
  for (const item of collected) {
    const url = String(item.url || '');


    if (!/^https?:/i.test(url)) continue;
    if (tabMedia.has(url)) continue;





    if (tabMedia.size >= MAX_MEDIA_PER_TAB) {
      const oldest = Array.from(tabMedia.entries())
        .sort((a, b) => (a[1].timestamp || 0) - (b[1].timestamp || 0))
        .slice(0, tabMedia.size - MAX_MEDIA_PER_TAB + 1);
      for (const [stale] of oldest) {
        tabMedia.delete(stale);
      }
    }
    tabMedia.set(url, {
      url,
      mimeType: 'unknown',
      size: item.size === undefined ? null : item.size,
      timestamp: Date.now()
    });
    added++;
  }  if (added > 0) scheduleDetectedMediaPersist();
  return added;
}

function getDetectedMediaForTabLegacy(tabId) {  const tabMedia = detectedMediaByTab.get(tabId);
  if (!tabMedia) return [];

  const all = Array.from(tabMedia.values())
    .sort((a, b) => b.timestamp - a.timestamp)




    .filter(media => !isImageMedia(media) ||
      media.size === null || media.size === 0 || media.size >= 1024);
  const images = all.filter(isImageMedia);
  const streams = all.filter(media => !isImageMedia(media));
  const segmentEntries = streams.filter(isSegmentMedia);








  const postKeyFor = (url) => {
    try {
      const parsed = new URL(url);
      const parts = parsed.pathname.split('/').filter(Boolean);
      for (let i = 0; i < parts.length - 1; i++) {
        const segment = parts[i].replace(/\.[a-z0-9]{1,5}$/i, '');
        if (/^\d{10,}$/.test(segment)) return segment;
      }
      const leaf = parts[parts.length - 1] || '';
      if (/^(?:master|playlist|index|\d{3,4}p|\d{3,4}x\d{3,4})\.(?:m3u8|mpd)$/i.test(leaf)) {
        return `manifest:${parsed.origin}/${parts.slice(0, -1).join('/')}`;
      }
    } catch (error) {   }
    return null;
  };
  const isAudioRendition = (url) => {
    try {
      const parts = new URL(url).pathname.split('/').filter(Boolean);
      return parts.slice(0, -1).some(p => /^\d{4,6}$/.test(p)) ||
        /(?:^|[/_-])audio(?:[/_-]|$)/i.test(parts.join('/'));
    } catch (error) { return false; }
  };
  const groups = new Map();
  const ungrouped = [];
  for (const media of streams) {
    const key = postKeyFor(media.url);
    if (!key) { ungrouped.push(media); continue; }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(media);
  }
  let consolidated = ungrouped;
  for (const group of groups.values()) {
    if (group.length < 2) { consolidated = consolidated.concat(group); continue; }
    const manifests = group.filter(media => isManifestMedia(media));
    if (manifests.length > 0) {
      const master = manifests.find(media =>
        /\/(?:master|playlist|index)\.(?:m3u8|mpd)(?:[?#]|$)/i.test(media.url));
      const quality = (media) => Number(String(media.url).match(/\/(\d{3,4})p\./i)?.[1] || 0);
      consolidated.push(master || manifests.slice().sort((a, b) => quality(b) - quality(a))[0]);
      continue;
    }
    const videos = group.filter(media => !isAudioRendition(media.url));
    const pool = videos.length > 0 ? videos : group;
    pool.sort(compareMediaQuality);
    consolidated = consolidated.concat(pool.slice(0, 1));
  }

  const consolidatedManifests = consolidated.filter(isManifestMedia);
  if (consolidatedManifests.length > 0) {






    const otherStreams = consolidated.filter(media =>
      !isSegmentMedia(media) && !isManifestMedia(media));
    return consolidatedManifests
      .concat(otherStreams)
      .concat(images);
  }

  if (segmentEntries.length >= 3) {



    const sorted = segmentEntries.slice().sort((a, b) => segmentNumber(a.url) - segmentNumber(b.url) || a.url.localeCompare(b.url));
    const totalBytes = sorted.reduce((sum, s) => sum + (s.size || 0), 0);
    const synthetic = {
      url: sorted[0].url, urls: sorted.map(s => s.url), synthetic: true,
      mimeType: 'video/mp2t', size: totalBytes > 0 ? totalBytes : null,
      label: `Reconstructed stream (${sorted.length} segments)`, timestamp: sorted[0].timestamp
    };
    return streams.filter(media => !isSegmentMedia(media)).concat([synthetic], images);
  }



  const rankingPool = consolidated;
  const bySize = rankingPool.slice().sort((a, b) => (b.size || 0) - (a.size || 0));
  const ranked = bySize;






  const complete = ranked.filter(media => !isSegmentMedia(media));
  if (complete.length > 0) {
    return complete.concat(images);
  }
  return ranked
    .map(media => ({
      ...media,
      partial: true,
      label: `${media.label || 'Stream'} (partial: ${ranked.length} segment${ranked.length === 1 ? '' : 's'} only)`
    }))
    .concat(images);
}

function getDetectedMediaForTab(tabId) {
  const legacy = getDetectedMediaForTabLegacy(tabId);
  if (legacy.length === 0) return legacy;
  const pageUrl = (legacy.find(item => item && item.pageUrl) || {}).pageUrl || null;
  const partitioned = partitionContentItems(legacy, {
    pageUrl,
    detailPage: chaseDetailPage(pageUrl)
  });
  return partitioned.keep.concat(partitioned.needsDetail.map(item => ({ ...item, needsDetail: true })));
}





const SITE_ICON_PATTERN = /\/icons?\/|\/favicon\.|\/site\.(webp|png|jpe?g|ico|svg|webm|mp4)|\/static\/.*\.(webp|png|jpe?g|ico|svg|webm|mp4)$/i;
const PREVIEW_URL_PATTERN = /(preview|trailer|teaser|sample|promo|thumb|poster|sprite|heatmap|[._-]tr\d{2,4}(?![\d])|\/pv\/)/i;

const MANIFEST_URL_PATTERN = /manifest\.webmanifest|site\.manifest|app\.manifest/i;





const IMAGE_ENDPOINT_PATTERN = /\.(gif|jpe?g|png|webp|avif)(\.[a-z0-9]{2,5})?$/i;



const GIF_ENDPOINT_PATTERN = /\.(gif(\.[a-z0-9]{2,5})?)$/i;







const SITE_ART_PATTERN = /(^|[/._-])(logos?|icons?|favicon|badges?|avatars?|banners?|placeholders?|sprites?|thumbs?(?:nails?)?|posters?|widgets?|emotes?|emojis?|stickers?|profilepics?|profiles?)([/_?.-]|$)/i;







const MIN_SCANNED_IMAGE_BYTES = 100 * 1024;





const PINIMG_MAX_PATH = /i\.pinimg\.com\/(?:736x|originals)\//i;





function shortKey(key) {
  const text = String(key || '');
  return text.length <= 80 ? text : '…' + text.slice(-80);
}




function contentDispositionFilename(header) {
  const text = String(header || '');
  const starMatch = text.match(/filename\*\s*=\s*([^;]+)/i);
  if (starMatch) {
    const parts = starMatch[1].trim().replace(/^['"]|['"]$/g, '').split(String.fromCharCode(39));
    const name = parts[parts.length - 1];
    try { return decodeURIComponent(name).trim(); } catch { return name.trim(); }
  }
  const match = text.match(/filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;]+)/i);
  if (!match) return null;
  return (match[1] || match[2] || '').trim().replace(/^['"]|['"]$/g, '').trim() || null;
}


function siteArtKeyword(url) {
  const match = SITE_ART_PATTERN.exec(String(url || ''));
  return match ? match[2] : null;
}






function preferFullStream(tabId, candidateUrl) {
  if (!candidateUrl || tabId == null) {
    return candidateUrl;
  }

  const candidates = [...(detectedMediaByTab.get(tabId) || new Map()).values()];
  if (candidates.length === 0) {
    return candidateUrl;
  }

  if (!isManifestMedia({ url: candidateUrl, mimeType: '' })) {
    const manifest = candidates.find(m => isManifestMedia(m));
    if (manifest) {
      console.log('Preferring captured manifest over DOM source:', manifest.url.slice(0, 80));
      return manifest.url;
    }
  }

  const domSize = (candidates.find(m => m.url === candidateUrl) || {}).size || 0;
  const largest = candidates
    .filter(m => !isSegmentMedia(m) && !PREVIEW_URL_PATTERN.test(m.url) && !SITE_ICON_PATTERN.test(m.url) && !MANIFEST_URL_PATTERN.test(m.url))
    .sort((a, b) => (b.size || 0) - (a.size || 0))[0];

  if (!largest || largest.url === candidateUrl) {
    return candidateUrl;
  }

  const largestSize = largest.size || 0;
  const domIsPreview = PREVIEW_URL_PATTERN.test(candidateUrl);
  if (largestSize > 0 && ((domSize > 0 && largestSize > domSize * 2) ||
      (domSize === 0 && domIsPreview))) {
    console.log('Preferring larger captured stream:', largest.url.slice(0, 80), largestSize);
    return largest.url;
  }

  return candidateUrl;
}






const ytDlpEscalations = new Map();

function ytDlpEscalated(pageUrl) {
  return (ytDlpEscalations.get(runPageKey(pageUrl)) || 0) >= 1;
}

function noteYtDlpEscalation(pageUrl) {
  const key = runPageKey(pageUrl);
  ytDlpEscalations.set(key, (ytDlpEscalations.get(key) || 0) + 1);
}







async function escalateToYtDlp(downloadTask, reason, targetUrl = null) {
  try {
    const settings = await chrome.storage.local.get(['useYtDlp']);
    if (settings.useYtDlp === false) {
      return false;
    }
    if (await torBuildReady()) {

      return false;
    }



    const page = downloadTask.pageUrl;
    if (!page || !/^https?:/i.test(page) || page === downloadTask.url) {
      return false;
    }
    const target = targetUrl || page;
    if (!/^https?:/i.test(target)) {
      return false;
    }

    if (isImageMedia({ url: downloadTask.url })) {
      return false;
    }
    const escalationKey = targetUrl ? target : page;
    if (!ytDlpEscalated(escalationKey)) {
      const result = await startYtDlpDownload(
        target, false, true, page,
        downloadTask.title || downloadTask.pageTitle || null,
        downloadTask.tabId,
        downloadTask.mimeType || (downloadTask.metadata && downloadTask.metadata.contentType) || ''
      );
      if (!result || result.success === false || result.skippedAll) {


        return false;
      }
      noteYtDlpEscalation(escalationKey);
    }




    await downloadEngine.updateDownloadIgnoreMissing(downloadTask.id, {
      status: 'skipped',
      skipReason: 'escalated-to-yt-dlp',
      errorMessage: null
    }).catch(() => {});
    recordRunOutcome(downloadTask.pageUrl, downloadTask.canonicalKey, 'skipped', 'escalated-to-yt-dlp', downloadTask.url);
    noteRunSettled(downloadTask.pageUrl);
    logNativeEvent('escalated-to-ytdlp', {
      page,
      downloadId: downloadTask.id,
      reason: String(reason || '').slice(0, 200)
    });
    console.log('Direct lanes exhausted — handed the page to yt-dlp:', page);
    return true;
  } catch (error) {

    return false;
  }
}

async function startYtDlpDownload(urlOrUrls, playlist, force, pageUrl = null, pageTitle = null, tabId = null, mimeType = '') {
  if (await torBuildReady()) {
    return {
      success: false,
      error: 'native tools are disabled in the Tor build (yt-dlp and ffmpeg would leave the Tor circuit)',
      torBuild: true,
      downloadId: null
    };
  }
  const input = (Array.isArray(urlOrUrls) ? urlOrUrls : [urlOrUrls]).filter(Boolean);
  if (input.length === 0) {
    throw new Error('no URL to download');
  }
  const requested = [];
  let queuedProfiles = 0;
  for (const raw of input) {
    const profile = await resolveXProfile(raw);
    if (!profile) {
      requested.push(raw);
    } else if (profile.posts.length) {
      requested.push(...profile.posts);
    } else {
      for (const media of profile.media) {
        const id = await downloadEngine.addToQueue({
          url: media.url, filename: filenameFromUrl(media.url),
          pageUrl: raw, tabId: profile.tabId, force: force === true
        });
        if (id) queuedProfiles++;
      }
    }
  }
  if (!requested.length) {
    return { success: true, count: queuedProfiles, viaInternal: true };
  }






  const recent = force ? {} : await getRecentDownloadKeys();
  const urls = [];
  let skipped = 0;
  for (const raw of requested) {


    const url = epornerDirectUrl(raw) || (await redGifsFileFor(raw));
    const key = normalizeMediaUrl(url);
    if (key && recent[key]) {
      skipped++;
      continue;
    }
    urls.push(url);
  }
  if (urls.length === 0) {
    return { success: true, skippedAll: true, downloadId: null, count: 0, skipped };
  }

  const origin = new URL(urls[0]).origin;
  if (!challengeBroker.hydrated && challengeBroker.ready) {
    await challengeBroker.ready.catch(() => {});
  }


  const handoff = challengeBroker.hasSession(origin)
    ? await challengeBroker.exportSession(origin, urls[0])
    : {
      ok: true,
      required: false,
      userAgent: browserUserAgent(),
      proxy: null,
      cookieHeader: null,
      cookieRecords: null
    };
  if (handoff.required && !handoff.ok) {
    return {
      success: false,
      error: `browser session could not be verified: ${handoff.reason}`,
      viaInternal: true
    };
  }

  const settings = await chrome.storage.local.get(['ytDlpOutputDir', 'filenameTemplate', 'ytDlpCookiesBrowser', 'embedMetadata']);
  const outputDir = settings.ytDlpOutputDir || DEFAULT_SETTINGS.ytDlpOutputDir;
  let template = settings.filenameTemplate || DEFAULT_SETTINGS.filenameTemplate;



  if (urls.length === 1 && isManifestMedia({ url: urls[0], mimeType }) && pageUrl &&
      template === DEFAULT_SETTINGS.filenameTemplate) {
    const title = pageTitle || await fallbackPageTitle(pageUrl, tabId).catch(() => null);
    const manifestTemplate = ytDlpManifestTemplate(pageUrl, title, urls[0]);
    if (manifestTemplate) template = manifestTemplate;
  }


  const siteEntry = (await getSiteAuthMap())[new URL(urls[0]).origin];

  const downloadId = await downloadEngine.storage.createDownload();
  await downloadEngine.storage.updateDownload(downloadId, {
    id: downloadId,
    url: urls[0],
    urls: urls.length > 1 ? urls : null,
    filename: urls.length > 1 ? `yt-dlp (${urls.length} videos)` : 'yt-dlp',
    pageUrl: pageUrl || null,
    status: 'downloading',
    viaYtDlp: true,
    progress: 0,
    startTime: Date.now()
  });
  for (const url of urls) {
    const key = normalizeMediaUrl(url);
    if (key) {
      await rememberDownloadKey(key, 'downloading');
    }
  }



  let jobId;
  try {
    jobId = await sendNativeJob({
      action: 'download',
      url: urls[0],
      urls: urls.length > 1 ? urls : null,
      outputDir,
      template,
      cookiesBrowser: settings.ytDlpCookiesBrowser || null,
      cookieHeader: handoff.cookieHeader || (siteEntry && siteEntry.cookieHeader) || null,
      cookieRecords: handoff.cookieRecords || (siteEntry && siteEntry.cookieRecords) || null,
      userAgent: handoff.userAgent,
      torSocks: handoff.proxy,
      embedMetadata: settings.embedMetadata !== false,
      playlist
    }, (event) => {
      handleYtDlpEvent(downloadId, event).catch(error => {
        console.warn('yt-dlp progress update failed:', error.message);
      });
    });
  } catch (error) {



    const reason = `yt-dlp could not be started: ${error.message}`;
    await downloadEngine.storage.updateDownload(downloadId, {
      status: 'failed',
      errorMessage: reason
    }).catch(() => {});
    for (const url of urls) {
      const key = normalizeMediaUrl(url);
      if (key) {
        await forgetDownloadKey(key);
      }
    }
    safeSendMessage({ action: 'downloadFailed', downloadId, error: reason });
    return { success: false, error: reason, downloadId };
  }




  await downloadEngine.storage.updateDownload(downloadId, { jobId });

  return { success: true, downloadId, jobId, outputDir, count: urls.length, skipped };
}

async function handleYtDlpEvent(downloadId, event) {
  if (event.state === 'item') {


    const label = event.total > 1
      ? `${event.index || '?'}/${event.total} - ${event.title || 'video'}`
      : (event.title || null);
    if (label) {
      await downloadEngine.storage.updateDownload(downloadId, { filename: label, progress: 0 });
      safeSendMessage({ action: 'downloadProgress', downloadId, progress: 0, label });
    }
    return;
  }

  if (event.state === 'downloading') {
    await downloadEngine.storage.updateDownload(downloadId, { progress: event.percent || 0 });
    safeSendMessage({
      action: 'downloadProgress',
      downloadId,
      progress: event.percent || 0,
      speed: event.speed || null,
      eta: event.eta || null
    });
    return;
  }

  if (event.state === 'done') {
    const files = event.files || [];


    const name = files.length === 1
      ? files[0].split(/[\\/]/).pop()
      : `yt-dlp (${files.length} videos)`;
    await downloadEngine.storage.updateDownload(downloadId, {
      status: 'complete',
      filename: name,
      savedPath: files.length === 1 ? files[0] : null,
      progress: 100,
      warning: event.warning || null,
      direct: event.direct === true,
      directReason: event.directReason || null,
      directMatched: event.directMatched || null
    });








    try {
      const record = await downloadEngine.storage.getDownload(downloadId);
      const requested = (record && record.urls && record.urls.length) || (record && record.url ? 1 : 0);
      if (requested > 0 && files.length >= requested) {
        for (const key of dedupKeysForRecord(record)) {
          await rememberDownloadKey(key, 'complete', {
            size: null,
            path: files.length === 1 ? files[0] : null,
            direct: event.direct === true
          });
        }
      } else if (requested > 0) {
        logNativeEvent('ytdlp-partial', {
          downloadId,
          requested,
          delivered: files.length
        });
      }
    } catch (error) {

    }
    safeSendMessage({
      action: 'downloadComplete',
      downloadId,
      files,
      warning: event.warning || null
    });
    return;
  }

  if (event.state === 'failed') {
    const message = event.error || 'yt-dlp failed';



    if (await fallbackToDetectedPageMedia(downloadId)) {
      return;
    }


    if (/Unsupported URL/i.test(message) && await fallbackToInternalEngine(downloadId)) {
      return;
    }



    try {
      const record = await downloadEngine.storage.getDownload(downloadId);
      for (const key of dedupKeysForRecord(record)) {
        await forgetDownloadKey(key);
      }
    } catch (error) {

    }
    await downloadEngine.storage.updateDownload(downloadId, {
      status: 'failed',
      errorMessage: message,
      direct: event.direct === true,
      directReason: event.directReason || null,
      directMatched: event.directMatched || null
    });
    safeSendMessage({ action: 'downloadFailed', downloadId, error: message });
  }
}

async function fallbackPageTitle(pageUrl, tabId = null) {
  const ownerTabId = Number.isFinite(tabId)
    ? tabId
    : await tabIdForPageUrl(pageUrl).catch(() => null);
  const tab = Number.isFinite(ownerTabId)
    ? await chrome.tabs.get(ownerTabId).catch(() => null)
    : null;
  return (tab && tab.title) || slugTitleFromUrl(pageUrl || '') || null;
}






async function fallbackToDetectedPageMedia(downloadId) {
  let record;
  try {
    record = await downloadEngine.storage.getDownload(downloadId);
  } catch (error) {
    return false;
  }
  if (!record) return false;
  const pageUrl = record.pageUrl || (looksLikePageUrl(record.url || '') ? record.url : null);
  if (!pageUrl) return false;
  const tabId = await tabIdForPageUrl(pageUrl).catch(() => null);
  if (!Number.isFinite(tabId)) return false;
  const detected = getDetectedMediaForTab(tabId).filter(media =>
    !isImageMedia(media) && !isSegmentMedia(media));
  if (detected.length === 0) return false;
  const sharedFallbackTitle = await fallbackPageTitle(pageUrl, tabId);
  const queuedFromTab = [];
  for (const [index, media] of detected.entries()) {
    await forgetDownloadKey(normalizeMediaUrl(media.url)).catch(() => {});
    const id = await downloadEngine.addToQueue({
      url: media.url,
      filename: media.filename || filenameFromUrl(media.url),
      title: media.itemTitle || media.title || null,
      sharedFallbackTitle,
      contentDispositionName: media.contentDispositionName || null,
      mimeType: media.mimeType || media.contentType || null,
      pageUrl,
      tabId,
      index,
      uniqueSuffix: detected.length > 1
    }).catch(() => null);
    if (id) queuedFromTab.push(id);
  }
  if (queuedFromTab.length === 0) return false;
  await downloadEngine.storage.updateDownload(downloadId, {
    status: 'complete', progress: 100, errorMessage: null,
    savedPath: `built-in engine (${queuedFromTab.length})`
  }).catch(() => {});
  safeSendMessage({ action: 'downloadProgress', downloadId, progress: 0,
    label: `built-in engine (${queuedFromTab.length})` });
  return true;
}





async function fallbackToInternalEngine(downloadId) {
  let record;
  try {
    record = await downloadEngine.storage.getDownload(downloadId);
  } catch (error) {
    return false;
  }
  if (!record || !record.url) {
    return false;
  }

  const candidates = record.urls && record.urls.length ? record.urls : [record.url];
  const queued = [];
  for (const [index, raw] of candidates.entries()) {
    if (xProfileName(raw)) {
      const profile = await resolveXProfile(raw).catch(() => null);
      if (!profile) continue;
      const sharedFallbackTitle = await fallbackPageTitle(raw, profile.tabId);
      for (const [mediaIndex, media] of profile.media.entries()) {
        await forgetDownloadKey(normalizeMediaUrl(media.url));
        const id = await downloadEngine.addToQueue({
          url: media.url,
          filename: media.filename || filenameFromUrl(media.url),
          title: media.itemTitle || media.title || null,
          sharedFallbackTitle,
          contentDispositionName: media.contentDispositionName || null,
          mimeType: media.mimeType || media.contentType || null,
          pageUrl: raw,
          tabId: profile.tabId,
          index: mediaIndex,
          uniqueSuffix: profile.media.length > 1
        });
        if (id) queued.push(id);
      }
      continue;
    }
    let target = raw;
    let resolved = null;
    if (looksLikePageUrl(raw)) {
      resolved = await resolvePageToMedia(raw).catch(() => null);
      if (!resolved || !resolved.url) {
        if (candidates.length === 1) {
          return false;
        }
        continue;
      }
      target = resolved.url;
    }

    const key = normalizeMediaUrl(target);
    if (key) {
      await forgetDownloadKey(key);
    }
    const pageUrl = looksLikePageUrl(raw) ? raw : (record.pageUrl || null);
    const queuedId = await downloadEngine.addToQueue({
      url: target,
      filename: (resolved && resolved.filename) || filenameFromUrl(target),
      title: (resolved && (resolved.itemTitle || resolved.title)) || null,
      sharedFallbackTitle: await fallbackPageTitle(pageUrl),
      contentDispositionName: (resolved && resolved.contentDispositionName) || null,
      mimeType: (resolved && (resolved.mimeType || resolved.contentType)) || null,
      pageUrl,
      index,
      uniqueSuffix: candidates.length > 1
    });
    if (queuedId) {
      queued.push(queuedId);
    }
  }
  if (queued.length === 0) {
    return false;
  }

  await downloadEngine.storage.updateDownload(downloadId, {
    status: 'complete',
    progress: 100,
    errorMessage: null,
    savedPath: 'built-in engine'
  });
  safeSendMessage({
    action: 'downloadProgress',
    downloadId,
    progress: 0,
    label: `built-in engine (${queued.length})`
  });
  return true;
}





let nativePort = null;
const nativePending = new Map();


const lateNativeRequests = new Map();
const lateNativeAnswers = new Map();
const nativeJobs = new Map();










function getNativePort() {
  if (nativePort) {
    return nativePort;
  }

  nativePort = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  nativePort.onMessage.addListener(handleNativeMessage);
  nativePort.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError;
    console.warn('Native host disconnected:', (error && error.message) || 'no reason reported');
    nativePort = null;

    for (const [requestId, pending] of nativePending) {
      clearTimeout(pending.timer);
      pending.reject(new Error((error && error.message) || 'Native host disconnected'));
      nativePending.delete(requestId);
    }
    for (const [jobId, job] of nativeJobs) {
      job.onEvent({ state: 'failed', success: false, error: 'Native host disconnected' });
      nativeJobs.delete(jobId);
    }
  });

  return nativePort;
}

function handleNativeMessage(message) {
  if (!message) {
    return;
  }

  if (message.action === 'job' && message.jobId) {
    const job = nativeJobs.get(message.jobId);
    if (!job) {
      return;
    }
    job.onEvent(message);
    if (message.state === 'done' || message.state === 'failed') {
      nativeJobs.delete(message.jobId);
    }
    return;
  }

  const pending = message.requestId ? nativePending.get(message.requestId) : null;
  if (!pending) {


    const lateFor = lateNativeRequests.get(message.requestId);
    if (lateFor) {
      lateNativeRequests.delete(message.requestId);
      lateNativeAnswers.set(lateFor, message);
    }
    return;
  }
  clearTimeout(pending.timer);
  nativePending.delete(message.requestId);
  pending.resolve(message);
}






async function stopYtDlpJob(jobId, downloadId) {
  let host;
  try {
    host = await nativeRequest({ action: 'cancel', jobId }, 15000);
  } catch (killError) {
    host = { success: false, error: killError.message };
  }
  if (downloadId) {


    const record = (await downloadEngine.storage.getAllDownloads())
      .find(entry => entry && entry.id === downloadId);
    await downloadEngine.cancelDownload(downloadId);
    if (record) {
      for (const pageUrl of (record.urls && record.urls.length ? record.urls : [record.url])) {
        const key = normalizeMediaUrl(pageUrl);
        if (key) {
          await forgetDownloadKey(key);
        }
      }
    }
  }
  return host;
}





function writeDownloadSidecar(downloadTask) {
  const savedPath = downloadTask && downloadTask.savedPath;
  if (!savedPath || savedPath === 'built-in engine') {
    return;
  }
  const record = {
    title: downloadTask.title || null,
    site: downloadTask.site || null,
    pageUrl: downloadTask.pageUrl || null,
    sourceUrl: downloadTask.url || null,
    videoId: downloadTask.videoId || null,
    kind: downloadTask.kind || null,
    tags: downloadTask.tags || null,
    thumbnail: downloadTask.thumbnail || null,
    sizeBytes: downloadTask.totalSize || null
  };
  nativeRequest({ action: 'writeMetadata', path: savedPath, metadata: record }, 15000)
    .catch((error) => console.warn('Sidecar write skipped:', error.message));
}

async function nativeRequest(message, timeoutMs = 30000) {





  if (await torBuildReady() && message.action !== 'arsenalRequest') {
    return Promise.reject(new Error(
      'native tools are disabled in the Tor build (yt-dlp and ffmpeg would leave the Tor circuit)'));
  }
  return new Promise((resolve, reject) => {
    let port;
    try {
      port = getNativePort();
    } catch (error) {
      reject(error);
      return;
    }

    const requestId = crypto.randomUUID();



    currentTorSocks()
      .then((torSocks) => {




        const pending = { resolve, reject, timer: null };
        nativePending.set(requestId, pending);
        try {
          port.postMessage({ ...message, requestId, torSocks });
        } catch (error) {
          nativePending.delete(requestId);
          reject(error);
          return;
        }
        pending.timer = setTimeout(() => {
          nativePending.delete(requestId);
          reject(new Error(`Native host timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      })
      .catch((error) => {
        reject(error);
      });
  });
}





const ARTICLE_HEADERS = {
  'Accept-Language': 'en-US,en;q=0.9',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
};

const RSS_FEED_PATHS = ['/feed', '/rss', '/feed/rss', '/wp-json/wp/v2/posts'];

function extractArticleText(html, pageUrl) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const tag of doc.querySelectorAll('script, style, noscript')) {
    tag.remove();
  }
  const article = doc.querySelector('article') ||
    doc.querySelector('[class*="article-body"]') ||
    doc.querySelector('#story-content') ||
    doc.querySelector('main');
  const text = (article || doc.body).textContent.replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text.length > 200 ? { url: pageUrl, text } : null;
}


function extractRssItemText(xml, pageUrl) {
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  const items = [...doc.querySelectorAll('item, entry')];
  if (items.length === 0) {
    return null;
  }
  const slug = decodeURIComponent((pageUrl.split('/').pop() || '')).toLowerCase();
  const item = items.find(entry => (entry.querySelector('link')?.textContent || '')
      .toLowerCase().includes(slug.slice(0, 40))) ||
    items[0];
  const encoded = item.getElementsByTagName('content:encoded')[0]?.textContent;
  const body = encoded || item.querySelector('description, summary, content')?.textContent;
  if (!body || body.length < 1000) {
    return null;
  }
  const feedDoc = new DOMParser().parseFromString(body, 'text/html');
  const text = feedDoc.body.textContent.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return text.length > 1000 ? { url: pageUrl, text } : null;
}

function ampVariants(pageUrl) {
  const url = new URL(pageUrl);
  const variants = [`${pageUrl}${pageUrl.includes('?') ? '&' : '?'}amp=1`];
  if (!/\/amp\/?$/i.test(url.pathname)) {
    variants.push(`${url.origin}${url.pathname.replace(/\/$/, '')}/amp`);
  }
  return variants;
}


const BOT_USER_AGENT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';

function resetMeterCookies(pageUrl) {
  return chrome.cookies.getAll({ url: pageUrl }).then(cookies => Promise.all(
    cookies
      .filter(cookie => /view|meter|read|article|impression/i.test(cookie.name))
      .map(cookie => chrome.cookies.set({
        url: `https://${cookie.domain.replace(/^\./, '')}${cookie.path || '/'}`,
        name: cookie.name,
        value: '0'
      }))
  ));
}



function extractEmbeddedJsonText(html, pageUrl) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const tag of doc.querySelectorAll('script')) {
    const src = tag.getAttribute('src') || '';


    if (src && !/article|story|content|embed/i.test(src)) {
      continue;
    }
    try {
      const data = JSON.parse(tag.textContent);
      const body = (data.article && (data.article.body || data.article.content)) ||
        (data.content && (data.content.body || data.content.text));
      if (typeof body === 'string' && body.length > 1000) {
        const jsonDoc = new DOMParser().parseFromString(body, 'text/html');
        const text = jsonDoc.body.textContent.replace(/[ \t]+/g, ' ').trim();
        if (text.length > 1000) {
          return { url: pageUrl, text };
        }
      }
    } catch (error) {

    }
  }
  return null;
}

async function fetchArticleText(pageUrl) {
  if (typeof DOMParser === 'undefined') {










    return {
      success: false,
      error: 'in-page HTML extraction is unavailable in this build (service workers '
        + 'have no DOM parser) - install the native host for full-text parsing'
    };
  }




  const lastSignal = { status: null, text: '' };
  const remember = (response, text) => {
    lastSignal.status = response && response.status;
    lastSignal.text = String(text || '').slice(0, 200000);
  };

  const articleFrom = async (target, options = {}) => {
    const response = await fetchWithTimeout(target, {
      headers: options.headers || ARTICLE_HEADERS,
      credentials: options.credentials,
      timeoutMs: FETCH_PAGE_TIMEOUT_MS
    });


    const html = await response.text().catch(() => '');
    remember(response, html);
    if (!response.ok) {
      return null;
    }
    const isFeed = options.isFeed || /rss|feed|wp-json/i.test(target);
    const article = isFeed
      ? extractRssItemText(html, pageUrl)
      : extractArticleText(html, target);
    if (!article) {
      return null;
    }
    return {
      source: options.source || new URL(target).hostname,
      url: article.url,
      text: article.text
    };
  };



  const lanes = {
    'amp': async () => {
      for (const target of ampVariants(pageUrl)) {
        const article = await articleFrom(target);
        if (article) {
          return article;
        }
      }
      return null;
    },
    'rss': async () => {
      for (const path of RSS_FEED_PATHS) {
        const article = await articleFrom(new URL(path, pageUrl).href, { isFeed: true });
        if (article) {
          return article;
        }
      }
      return null;
    },
    'archive-ph': async () => articleFrom(`https://archive.ph/newest/${pageUrl}`),
    'wayback': async () => {
      const availability = await (await fetchWithTimeout(
        `https://archive.org/wayback/available?url=${encodeURIComponent(pageUrl)}`)).json();
      const snapshot = availability && availability.archived_snapshots
        && availability.archived_snapshots.closest;
      return snapshot ? articleFrom(snapshot.url) : null;
    },
    'session': async () => {


      const response = await fetchWithTimeout(pageUrl, {
        timeoutMs: FETCH_PAGE_TIMEOUT_MS,
        headers: { ...ARTICLE_HEADERS, ...(await authHeadersFor(pageUrl)) },
        credentials: 'include'
      });
      const html = await response.text().catch(() => '');
      remember(response, html);
      if (!response.ok) {
        return null;
      }
      const article = extractArticleText(html, pageUrl);
      if (article) {
        return { source: new URL(pageUrl).hostname, url: article.url, text: article.text };
      }
      const embedded = extractEmbeddedJsonText(html, pageUrl);
      if (embedded) {
        return { source: `${new URL(pageUrl).hostname} (api)`, url: embedded.url, text: embedded.text };
      }
      return null;
    },
    'meter-reset': async () => {

      await resetMeterCookies(pageUrl);
      const response = await fetchWithTimeout(pageUrl, {
        headers: ARTICLE_HEADERS,
        timeoutMs: FETCH_PAGE_TIMEOUT_MS
      });
      const html = await response.text().catch(() => '');
      remember(response, html);
      if (!response.ok) {
        return null;
      }
      const article = extractArticleText(html, pageUrl);
      if (article) {
        return {
          source: `${new URL(pageUrl).hostname} (meter reset)`,
          url: article.url,
          text: article.text
        };
      }
      return null;
    },
    'bot-ua': async () => {

      const response = await fetchWithTimeout(pageUrl, {
        timeoutMs: FETCH_PAGE_TIMEOUT_MS,
        headers: { ...ARTICLE_HEADERS, 'User-Agent': BOT_USER_AGENT }
      });
      const html = await response.text().catch(() => '');
      remember(response, html);
      if (!response.ok) {
        return null;
      }
      const article = extractArticleText(html, pageUrl);
      if (article) {
        return {
          source: `${new URL(pageUrl).hostname} (bot)`,
          url: article.url,
          text: article.text
        };
      }
      return null;
    }
  };





  const advisor = new LaneAdvisor();
  const host = hostFromBypassUrl(pageUrl);
  const order = await advisor.order(host, BYPASS_LANE_ORDER);

  for (const lane of order) {
    const run = lanes[lane];
    if (!run) {
      continue;
    }
    let article = null;
    try {
      article = await run();
    } catch (error) {
      console.warn(`Article lane ${lane} failed:`, error.message);
    }
    await advisor.note(host, lane, Boolean(article));
    if (article) {
      return { success: true, source: article.source, url: article.url, text: article.text };
    }
  }



  const status = classifyArticleMiss(lastSignal);
  return {
    success: false,
    status,
    error: `No full text found (${order.join(', ')}) — ${BYPASS_REASON_WORDS[status] || status}`
  };
}

async function sendNativeJob(message, onEvent) {
  const jobId = crypto.randomUUID();
  const port = getNativePort();
  nativeJobs.set(jobId, { onEvent });
  const torSocks = message.torSocks || await currentTorSocks();



  try {
    port.postMessage({
      ...message,
      jobId,
      torSocks,
      concurrency: message.concurrency || Math.max(1, Number(downloadEngine.concurrentDownloads) || 2)
    });
  } catch (error) {
    nativeJobs.delete(jobId);
    throw new Error(`native host is not accepting jobs (${error.message})`);
  }
  return jobId;
}





const AUTO_DOWNLOAD_SETTLE_MS = 3000;
const autoDownloadTimers = new Map();




function compareMediaQuality(a, b) {
  const purity = compareContentQuality(a, b);
  if (purity !== 0) return purity > 0 ? -1 : 1;
  if (ASSET_IDENTITY.better(a, b)) return -1;
  if (ASSET_IDENTITY.better(b, a)) return 1;
  return 0;
}

function pickBestCandidate(candidates) {
  const usable = (candidates || []).filter(media =>
    media && media.url && !isSegmentMedia(media));
  if (usable.length === 0) return null;
  const pageUrl = usable.find(item => item.pageUrl) || {};
  const partitioned = partitionContentItems(usable, {
    pageUrl: pageUrl.pageUrl || null,
    detailPage: true
  });


  return selectBestVariant(partitioned.keep);
}




async function resolvePageToMedia(pageUrl, tabId) {


  const plan = planScraping({ pageUrl, tabId, exclude: ["sniff", "harvest", "native"] });
  const found = await scrapeByMethod(plan[0]);



  let media = captureGateAndConsolidate(
    found.filter(v => v.kind === 'media' && v.url), pageUrl);
  if (media.length === 0 && tabId != null) {



    const detected = captureGateAndConsolidate(
      getDetectedMediaForTab(tabId).filter(m => m.url), pageUrl);
    if (detected.length > 0) {
      media = detected;
    }
  }
  if (media.length === 0) {
    return null;
  }

  const best = pickBestCandidate(media);
  return best && best.url ? best : null;
}





const siteTitleCache = new Map();
const siteMediaCache = new Map();
let redGifsToken = null;
let redGifsTokenExpiry = 0;






let ADAPTERS_CACHE = null;
async function loadAdapters() {
  if (ADAPTERS_CACHE) return ADAPTERS_CACHE;
  try {
    const response = await fetchWithTimeout(chrome.runtime.getURL('adapters.json'), { timeoutMs: 5000 });
    if (response && response.ok) {
      const parsed = await response.json();
      ADAPTERS_CACHE = (parsed && parsed.sites) || null;
    }
  } catch (error) {

  }
  return ADAPTERS_CACHE;
}

function escapeRe(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function redgifsApi() {
  const entry = ADAPTERS_CACHE && ADAPTERS_CACHE.redgifs;
  const api = (entry && entry.api) || null;
  return {
    base: (api && api.base) || 'https://api.redgifs.com',
    tokenPath: (api && api.token_path) || '/v2/auth/temporary',
    gifPath: (api && api.gif_path) || '/v2/gifs/',
    searchPath: (api && api.search_path) || '/v2/gifs/search',
    mediaPath: (api && api.media_json_path) || 'urls.hd',
  };
}

function redgifsJsonUrlRe() {
  const { base, gifPath } = redgifsApi();
  const host = base.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const path = gifPath.split('/').filter(Boolean).join('/');
  return new RegExp(`${escapeRe(host)}/${path}`, 'i');
}

function redGifsSlug(url) {
  const text = String(url || '');
  const direct = text.match(/api\.redgifs\.com\/v2\/gifs\/([A-Za-z0-9]+)/);
  if (direct) {
    return direct[1];
  }
  const fromPage = text.match(/[?&]gif=([A-Za-z0-9]+)/);
  if (fromPage) {
    return fromPage[1];
  }
  const page = text.match(/redgifs\.com\/(?:watch|gifs)\/([A-Za-z0-9]+)/i);
  return page ? page[1] : null;
}

async function redGifsAuth() {
  if (redGifsToken && Date.now() < redGifsTokenExpiry) {
    return redGifsToken;
  }
  await loadAdapters();
  const api = redgifsApi();
  const response = await fetchWithTimeout(`${api.base}${api.tokenPath}`, {
    headers: { accept: 'application/json' }
  });
  if (!response.ok) {
    throw new Error(`temporary auth failed (${response.status})`);
  }
  const body = await response.json();
  if (!body || !body.token) {
    throw new Error('temporary auth returned no token');
  }
  redGifsToken = body.token;

  redGifsTokenExpiry = Date.now() + 20 * 60 * 60 * 1000;
  return redGifsToken;
}






async function redGifsMediaUrl(url) {
  const slug = redGifsSlug(url);
  if (!slug) {
    return null;
  }
  if (siteMediaCache.has(slug)) {
    return siteMediaCache.get(slug);
  }
  const token = await redGifsAuth();
  const api = redgifsApi();
  const response = await fetchWithTimeout(`${api.base}${api.gifPath}${slug}`, {
    headers: { accept: 'application/json', authorization: `Bearer ${token}` }
  });
  if (!response.ok) {
    throw new Error(`gif lookup failed (${response.status})`);
  }
  const body = await response.json();
  const gif = (body && body.gif) || {};
  const [mediaObj, mediaField] = redgifsApi().mediaPath.split('.');
  const bucket = gif[mediaObj] || {};
  const sources = bucket[mediaField] || bucket.sd || bucket.silent || null;
  const resolved = typeof sources === 'string' ? sources : null;
  if (resolved) {
    siteMediaCache.set(slug, resolved);
  }
  return resolved;
}










async function redGifsFileFor(url) {
  await loadAdapters();
  if (!url || !redgifsJsonUrlRe().test(url)) {
    return url;
  }
  const direct = await redGifsMediaUrl(url).catch(() => null);
  logNativeEvent('redgifs-resolve', direct ? { from: redactUrl(url), to: redactUrl(direct) } : { from: redactUrl(url), error: 'resolve failed' });
  return direct || url;
}




async function tabIdForPageUrl(pageUrl) {
  let target = null;
  try {
    target = new URL(pageUrl);
  } catch (error) {
    return null;
  }
  if (!/^https?:$/.test(target.protocol)) {
    return null;
  }
  const key = (value) => {
    try {
      const parsed = new URL(value);
      return `${parsed.host}${parsed.pathname}`;
    } catch (error) {
      return null;
    }
  };
  const wanted = key(pageUrl);
  const tabs = (await chrome.tabs.query({}).catch(() => [])) || [];
  const usable = tabs.filter(tab => tab && Number.isFinite(tab.id) && /^https?:/i.test(tab.url || ''));
  const exact = usable.find(tab => key(tab.url) === wanted);
  if (exact) return exact.id;
  const sameHost = usable.find((tab) => {
    try {
      return new URL(tab.url).host === target.host;
    } catch (error) {
      return false;
    }
  });
  return sameHost ? sameHost.id : null;
}

async function activeTabUrl() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    return (tab && /^https?:/i.test(tab.url || '')) ? tab.url : null;
  } catch (error) {
    return null;
  }
}

async function resolveSiteTitle(url) {
  const slug = redGifsSlug(url);
  if (!slug) {
    return null;
  }
  if (siteTitleCache.has(slug)) {
    return siteTitleCache.get(slug);
  }
  const token = await redGifsAuth();
  const response = await fetchWithTimeout(`${redgifsApi().base}/v2/gifs/${slug}`, {
    headers: { accept: 'application/json', authorization: `Bearer ${token}` }
  });
  if (!response.ok) {
    throw new Error(`gif lookup failed (${response.status})`);
  }
  const body = await response.json();
  const gif = (body && body.gif) || {};


  const described = gif.title
    ? String(gif.title).trim()
    : (Array.isArray(gif.tags) ? gif.tags.filter(Boolean).join(' ') : '');
  const clean = described ? stripSiteSuffix(described.slice(0, 140), url) : null;
  siteTitleCache.set(slug, clean);
  return clean;
}







function captureGateAndConsolidate(list, pageUrl, context = {}) {
  const partitioned = partitionContentItems(list || [], {
    pageUrl,
    detailPage: context.detailPage !== false
  });
  const survivors = partitioned.keep.concat(partitioned.needsDetail.map(item => ({ ...item, needsDetail: true })));
  let gated = 0;
  let collapsed = 0;
  for (const entry of partitioned.drops) {
    if (entry.dropClass === DROP_CLASSES.DUPLICATE || entry.dropClass === DROP_CLASSES.PREVIEW_SUPERSEDED) collapsed += 1;
    else gated += 1;
  }
  if (pageUrl && (gated || collapsed)) {
    funnelStage(pageUrl, 'postFilter', gated);
    funnelStage(pageUrl, 'dedupe', collapsed);
  }
  return survivors;
}

async function queueBestForTab(tabId, mediaInfo) {
  const settings = await chrome.storage.local.get('autoDownloadEnabled');
  if (settings.autoDownloadEnabled === false) {
    return null;
  }








  const plan = planScraping({ tabId, exclude: ['scrape', 'native'] });
  const raw = [];
  for (const method of plan) {
    let found = [];
    try {
      const result = await scrapeByMethod(method);



      found = method.method === 'harvest'
        ? getDetectedMediaForTab(method.tabId) || []
        : (Array.isArray(result) ? result : []);
    } catch (error) {
      console.warn('Auto-download candidate method failed:', method.method, error.message);
      continue;
    }
    raw.push(...found);
  }
  const domUrl = mediaInfo && mediaInfo.detectedUrl;
  if (domUrl) {

    raw.push({ url: domUrl, size: null, mimeType: '' });
  }



  const candidates = captureGateAndConsolidate(raw, mediaInfo && mediaInfo.pageUrl, {
    detailPage: chaseDetailPage(mediaInfo && mediaInfo.pageUrl)
  });




  reportRunStart(mediaInfo && mediaInfo.pageUrl, candidates.length);


  funnelStage(mediaInfo && mediaInfo.pageUrl, 'scanned', lastHarvestScanned.get(tabId) || candidates.length); funnelStage(mediaInfo && mediaInfo.pageUrl, 'candidates', candidates.length);



  let seen = seenAutoDownloadUrls.get(tabId);
  if (!seen) {
    seen = await hydrateSeenSet(tabId);
    seenAutoDownloadUrls.set(tabId, seen);
  }




  const unseen = candidates.filter((media) => {



    const candidateKey = ASSET_IDENTITY.identityFor(media.url, mediaInfo && mediaInfo.pageUrl).key;
    return candidateKey && !seen.has(candidateKey);
  });

  const winner = pickBestCandidate(unseen);
  if (!winner) {
    return null;
  }
  if (seen.size >= MAX_AUTO_DOWNLOADS_PER_TAB) {
    console.log('Auto-download cap reached for tab', tabId);
    return null;
  }
  if (winner.needsDetail || IMAGE_ENDPOINT_PATTERN.test(winner.url)) {
    console.log('Auto-download: detail page must confirm this candidate before queueing', winner.url.slice(0, 80));
    return null;
  }
  const identity = ASSET_IDENTITY.identityFor(winner.url, mediaInfo && mediaInfo.pageUrl);
  const key = normalizeMediaUrl(winner.url);
  seen.add(identity.key);
  persistSeenSet(tabId, seen);



  const currentTab = Number.isFinite(tabId) && chrome.tabs && typeof chrome.tabs.get === 'function'
    ? await chrome.tabs.get(tabId).catch(() => null)
    : null;
  const currentPageUrl = currentTab && currentTab.url;


  const title = mediaInfo && mediaInfo.itemTitle &&
    (!currentPageUrl || mediaInfo.pageUrl === currentPageUrl)
    ? mediaInfo.itemTitle
    : null;
  let uniqueSuffix = false;
  if (title) {
    if (!autoDownloadTitles.has(tabId)) {
      autoDownloadTitles.set(tabId, new Map());
    }
    const titles = autoDownloadTitles.get(tabId);
    const hash = shortUrlHash(winner.url);
    uniqueSuffix = titles.has(title) && titles.get(title) !== hash;
    titles.set(title, hash);
  }
  console.log('Auto-download: chose', key.slice(0, 80), 'size', winner.size || 'unknown');


  let downloadUrl = winner.url;
  try {
    const variants = await discoverQualityVariants(winner.url, tabId);
    if (variants.best !== winner.url) {
      console.log('Quality upgrade found:', variants.best.slice(0, 80));
      downloadUrl = variants.best;
    }
  } catch (e) {
    console.warn('Quality variant detection failed:', e.message);
  }

  return downloadEngine.addToQueue({
    url: downloadUrl,
    urls: winner.urls || null,
    filename: filenameFromUrl(winner.url),
    title,
    uniqueSuffix,
    site: mediaInfo && mediaInfo.site,
    tags: mediaInfo && mediaInfo.tags,
    pageUrl: currentPageUrl || (mediaInfo && mediaInfo.pageUrl) || null,
    tabId,
    scan: true
  });
}





const CARD_CRAWL_POOL_SIZE = 3;



const CARD_CRAWL_CARD_LEDGER_MAX = 200;







const CARD_CRAWL_REUSE_TAB = true;




const CARD_TAB_REUSE_SETTLE_MS = 2500;


const CARD_MEDIA_TS_SKEW_MS = 500;




const CARD_CRAWL_MAX_ALL = -1;
const CARD_CRAWL_MAX_LIMIT = 500;


const CARD_TAB_LOAD_TIMEOUT_MS = 20000;
const CARD_MEDIA_POLL_INTERVAL_MS = 300;
const CARD_MEDIA_POLL_TIMEOUT_MS = 6000;







const CARD_MANIFEST_POLL_TIMEOUT_MS = 12000;






const CARD_MEDIA_CLAIM_MIN_WAIT_MS = 3000;






const PROGRESSIVE_FINAL_MIN_BYTES = 8 * 1024 * 1024;


const CARD_TAB_TIMEOUT_MS = 40000;




const CARD_CRAWL_OVERALL_TIMEOUT_MS = 300000;



const CARD_CRAWL_COLLECTION_TIMEOUT_MS = 45000;
const CARD_TAB_LOAD_POLL_MS = 100;

const activeCardCrawls = new Map();








const LISTING_CRAWL_STAGGER_MS = 4000;
const LISTING_CRAWL_CONCURRENCY = 1;
const LISTING_CRAWL_TAB_LIMIT = 40;


const LISTING_CRAWL_OVERALL_TIMEOUT_MS = 1500000;
const COMPLETED_TAB_GROUP_TITLE = 'Completed';



const CRAWL_LEDGER_LIMIT = 120;
const crawlLedger = [];





function crawlIntParam(value, fallback, min, max) {
  const numeric = Number(value);
  const chosen = Number.isFinite(numeric) ? Math.floor(numeric) : fallback;
  return Math.max(min, Math.min(max, chosen));
}






function cardCrawlBudgetMs(cardCount) {
  const n = Number.isFinite(cardCount) ? Math.max(0, Math.floor(cardCount)) : 0;
  return Math.min(4 * 3600 * 1000, Math.max(CARD_CRAWL_OVERALL_TIMEOUT_MS, n * 25000));
}



function listingCrawlBudgetMs(tabCount) {
  const n = Number.isFinite(tabCount) ? Math.max(0, Math.floor(tabCount)) : 0;
  return Math.min(4 * 3600 * 1000, Math.max(LISTING_CRAWL_OVERALL_TIMEOUT_MS, n * 1800000));
}

function makeCardCrawlJob(id) {
  const job = {
    id: id || `cards-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    cancelled: false,
    openTabs: new Map(),
    done: 0,
    total: 0,
    queued: 0,
    cards: [],




    gate: hubGateRecord(),



    cardQueueIds: [],
    finished: null
  };
  job.cancellation = new Promise(resolve => { job.resolveCancellation = resolve; });
  return job;
}

function noteCrawlLedger(row) {
  crawlLedger.push({ ...row, at: new Date().toISOString() });
  while (crawlLedger.length > CRAWL_LEDGER_LIMIT) {
    crawlLedger.shift();
  }



  try {
    sessionArea().set({ crawlLedger: crawlLedger.slice(-CRAWL_LEDGER_LIMIT) }).catch(() => {});
  } catch (error) {
    logFailure('noteCrawlLedger', error, { tabId: row.tabId });
  }
  return row;
}

let crawlLedgerHydrated = null;
function hydrateCrawlLedger() {
  if (!crawlLedgerHydrated) {
    crawlLedgerHydrated = sessionArea().get('crawlLedger')
      .then(stored => {
        const saved = stored && stored.crawlLedger;
        if (Array.isArray(saved) && crawlLedger.length === 0) {
          crawlLedger.push(...saved.slice(-CRAWL_LEDGER_LIMIT));
        }
        return crawlLedger.length;
      })
      .catch(() => crawlLedger.length);
  }
  return crawlLedgerHydrated;
}

function listingTabKey(tab) {
  const url = (tab && tab.url) || '';
  return `${(tab && tab.id) || 0}|${normalizeMediaUrl(url) || url}`;
}

function listingAlreadyScraped(tab) {
  const key = listingTabKey(tab);



  return crawlLedger.some(row => row.key === key && row.verdict !== 'FAILED' && row.verdict !== 'CAPPED');
}




async function moveTabToCompleted(tabId, title) {
  const name = title || COMPLETED_TAB_GROUP_TITLE;
  if (!chrome.tabs || typeof chrome.tabs.group !== 'function' ||
      tabId === null || tabId === undefined) {
    return false;
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      let groupId = null;
      if (chrome.tabGroups && typeof chrome.tabGroups.query === 'function') {
        const groups = await chrome.tabGroups.query({ title: name });
        if (Array.isArray(groups) && groups.length > 0) {
          groupId = groups[0].id;
        }
      }
      const grouped = await chrome.tabs.group(
        groupId === null || groupId === undefined ? { tabIds: [tabId] } : { tabIds: [tabId], groupId });
      if (chrome.tabGroups && typeof chrome.tabGroups.update === 'function') {
        await chrome.tabGroups.update(grouped, { title: name });
      }
      return true;
    } catch (error) {
      const message = String((error && error.message) || error);


      if (/No tab with id/i.test(message)) return false;
      if (/Tabs cannot be edited right now|user may be dragging a tab/i.test(message)) {
        if (attempt === 0) {
          await new Promise(resolve => setTimeout(resolve, 250));
          continue;
        }
        logNativeEvent('tab-group-deferred', { tabId, title: name, reason: 'tab-busy' });
        return false;
      }
      logFailure('moveTabToCompleted', error, { tabId, title: name });
      return false;
    }
  }
  return false;
}

function cardCrawlDelay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function cardCrawlTimeout(promise, ms, message, onTimeout) {
  let timer = null;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      if (onTimeout) {
        onTimeout();
      }
      reject(new Error(message));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function stopCardCrawl(job) {
  if (!job.cancelled) {
    job.cancelled = true;
    job.resolveCancellation();
  }
}

function ensureCardCrawlActive(job, tabState) {
  if (job.cancelled || (tabState && tabState.stopped)) {
    throw new Error('Card crawl stopped');
  }
}





async function closeCardCrawlTab(job, tabState, force) {
  if (!tabState || tabState.tabId == null) {
    return;
  }
  if (!force && tabState.keepAlive) {
    return;
  }
  const tabId = tabState.tabId;
  if (!tabState.removal) {
    tabState.removal = Promise.resolve()
      .then(() => chrome.tabs.remove(tabId))
      .catch(() => {})
      .finally(() => job.openTabs.delete(tabId));
  }
  await tabState.removal;
}

async function closeCardCrawlTabs(job) {


  await Promise.all(Array.from(job.openTabs.values(), tabState => {
    tabState.stopped = true;
    return closeCardCrawlTab(job, tabState, true);
  }));
}






const SICRY_LINK_LIMIT = 2000;









async function sicryLinksFor(pageUrl) {
  try {
    const answer = await nativeRequest({ action: 'sicryLinks', url: pageUrl }, 30000);
    const links = (answer && answer.success === true && Array.isArray(answer.links)) ? answer.links : [];
    return links
      .map(link => String(typeof link === 'string' ? link : ((link && link.href) || '')))
      .filter(Boolean)
      .slice(0, SICRY_LINK_LIMIT);
  } catch (error) {
    logNativeEvent('sicry-unavailable', {
      pageUrl: redactUrl(pageUrl),
      error: String((error && error.message) || error).slice(0, 120)
    });
    return [];
  }
}
























const HUB_GATE_MAX_DEPTH = 4;
const HUB_GATE_POLL_MS = 15000;
const HUB_GATE_MAX_WAIT_MS = 20 * 60 * 1000;
const HUB_GATE_MAX_FAILURES = 3;
let hubGateFailures = 0;




async function hubGateAwaitSlot(job, pageUrl) {
  if (hubGateFailures >= HUB_GATE_MAX_FAILURES) {
    return null;
  }
  let settings = null;
  try {
    settings = await chrome.storage.local.get(
      ['useHub', 'hubUrl', 'hubToken', 'hubGateMaxDepth', 'hubGatePollMs']
    );
  } catch (error) {


    return null;
  }
  if (!settings || settings.useHub === false) {
    return null;
  }


  const knobDepth = Number(settings.hubGateMaxDepth);
  const maxDepth = Number.isFinite(knobDepth) && knobDepth >= 1
    ? Math.min(knobDepth, 64) : HUB_GATE_MAX_DEPTH;
  const knobPoll = Number(settings.hubGatePollMs);
  const pollMs = Number.isFinite(knobPoll) && knobPoll >= 250
    ? Math.min(knobPoll, 120000) : HUB_GATE_POLL_MS;
  const started = Date.now();
  let depth = null;
  let polls = 0;
  let gaveUp = false;
  for (;;) {
    let read;
    try {
      read = await hubQueueBacklog(settings);
      hubGateFailures = 0;
    } catch (error) {


      hubGateFailures += 1;
      logNativeEvent('hub-gate-off', {
        error: String((error && error.message) || error).slice(0, 120),
        failures: hubGateFailures
      });
      return null;
    }
    if (read === null) {
      return null;
    }
    depth = read;
    polls += 1;
    const decision = hubGateDecision(depth, maxDepth, Date.now() - started, HUB_GATE_MAX_WAIT_MS);
    if (decision === 'go') {
      break;
    }
    if (decision === 'gave-up') {


      gaveUp = true;
      break;
    }
    await cardCrawlDelay(pollMs);
    ensureCardCrawlActive(job, null);
  }
  const waitedMs = Date.now() - started;






  const deferred = polls > 1;
  if (job && job.gate) {
    job.gate.cap = maxDepth;
    hubGateAccount(job.gate, { polls, depth, deferred, gaveUp, ms: waitedMs });
  }
  if (deferred || gaveUp) {
    logNativeEvent('hub-gate', { pageUrl: redactUrl(pageUrl), depth, waitedMs, polls, gaveUp });
  }
  return { depth, waitedMs, polls, deferred, gaveUp };
}












const CARD_CRAWL_DESCEND_MIN_SHELVES = 3;
const CARD_CRAWL_DESCEND_MAX_PAGES = 40;
const CARD_CRAWL_DESCEND_BUDGET_MS = 240000;






async function descendListingPages(shelfUrls, rootUrl, options) {
  const pageCap = (options && options.descendPages) || CARD_CRAWL_DESCEND_MAX_PAGES;
  const budgetMs = (options && options.descendBudgetMs) || CARD_CRAWL_DESCEND_BUDGET_MS;
  const started = Date.now();
  let headers = {};
  try {
    headers = await authHeadersFor(rootUrl) || {};
  } catch (error) {
    headers = {};
  }
  const links = [];
  const seen = new Set();
  let pages = 0;
  let failed = 0;
  let viaSicry = 0;
  let budgetStop = false;
  for (const shelfUrl of shelfUrls.slice(0, pageCap)) {
    if (Date.now() - started >= budgetMs) {
      budgetStop = true;
      break;
    }
    let found = [];
    try {
      const response = await fetchWithTimeout(shelfUrl, {
        timeoutMs: FETCH_PAGE_TIMEOUT_MS,
        headers,
        credentials: 'include'
      });
      if (response && response.ok) {
        found = extractVideoPageLinks(await response.text(), shelfUrl)
          .map(link => link.url);
      }
    } catch (error) {
      found = [];
    }
    if (found.length === 0) {
      if (Date.now() - started >= budgetMs) {
        budgetStop = true;
        break;
      }
      const rescued = await sicryLinksFor(shelfUrl);
      let origin = '';
      try {
        origin = new URL(shelfUrl).origin;
      } catch (error) {
        origin = '';
      }
      found = rescued
        .map(href => {
          try {
            const url = new URL(href, shelfUrl);
            if (origin && url.origin !== origin) {
              return null;
            }
            url.hash = '';
            return isVideoPageUrl(url) ? url.href : null;
          } catch (error) {
            return null;
          }
        })
        .filter(Boolean);
      if (found.length > 0) {
        viaSicry += 1;
      }
    }
    if (found.length === 0) {
      failed += 1;
      continue;
    }
    pages += 1;
    for (const href of found) {
      const key = normalizeMediaUrl(href) || href;
      if (!seen.has(key)) {
        seen.add(key);
        links.push(href);
      }
    }
  }
  const ms = Date.now() - started;
  logNativeEvent('card-descend', {
    root: redactUrl(rootUrl),
    shelves: Math.min(shelfUrls.length, pageCap),
    pages,
    pagesFailed: failed,
    pagesSicry: viaSicry,
    links: links.length,
    budgetStop,
    ms,
    ...boundedSample(links)
  });
  return { links, pages, pagesFailed: failed, viaSicry, budgetStop, ms };
}










async function collectCardCrawlLinks(pageUrl, max, suppliedLinks, stats, options) {
  if (max === 0) {
    return [];
  }
  const cap = (!Number.isFinite(max) || max < 0) ? Infinity : max;
  let rawLinks;
  let viaSicry = false;
  let descendPages = 0;




  const descend = !options || options.descend !== false;
  let listingHtml = null;
  const useDom = Array.isArray(suppliedLinks) && suppliedLinks.length > 0;
  if (useDom) {
    rawLinks = suppliedLinks;
  } else {
    const response = await fetchWithTimeout(pageUrl, {
      timeoutMs: FETCH_PAGE_TIMEOUT_MS,
      headers: await authHeadersFor(pageUrl),
      credentials: 'include'
    });
    if (!response.ok) {


      const rescued = await sicryLinksFor(pageUrl);
      if (rescued.length === 0) {
        throw new Error(`Could not read listing (HTTP ${response.status})`);
      }
      rawLinks = rescued;
      viaSicry = true;
    } else {
      listingHtml = await response.text();
      rawLinks = extractVideoPageLinks(listingHtml, pageUrl).map(link => link.url);
      if (rawLinks.length === 0) {
        const rescued = await sicryLinksFor(pageUrl);
        if (rescued.length > 0) {
          rawLinks = rescued;
          viaSicry = true;
        }
      }
    }
  }



  if (descend && !useDom && listingHtml !== null) {
    const shelves = extractListingPageLinks(listingHtml, pageUrl).map(link => link.url);
    if (shelves.length >= CARD_CRAWL_DESCEND_MIN_SHELVES && rawLinks.length <= shelves.length) {
      const expanded = await descendListingPages(shelves, pageUrl, options);
      if (expanded.links.length > 0) {
        rawLinks = rawLinks.concat(expanded.links);
        descendPages = expanded.pages;
      }
    }
  }
  let page = null;
  try {
    page = new URL(pageUrl);
  } catch (error) {
    page = null;
  }
  const pageKey = normalizeMediaUrl(pageUrl) || pageUrl;
  const unique = new Map();
  const seenKeys = new Set();
  for (const raw of rawLinks) {
    let url = raw;
    if (useDom) {
      let link;
      try {
        link = new URL(raw, pageUrl);
      } catch (error) {
        continue;
      }


      if (!page || link.origin !== page.origin || SHARE_HOST_PATTERN.test(link.hostname) || !isVideoPageUrl(link)) {
        continue;
      }
      link.hash = '';
      url = link.href;
    }
    const key = normalizeMediaUrl(url) || url;
    if (!key || key === pageKey) {
      continue;
    }
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    if (unique.size < cap) {
      unique.set(key, url);
    }
  }
  const selected = Array.from(unique.values());
  if (stats && typeof stats === 'object') {
    stats.seen = seenKeys.size;
    stats.raw = rawLinks.length;
    stats.capped = selected.length < seenKeys.size;
  }
  if (stats && typeof stats === 'object') {
    stats.sicry = viaSicry;
    stats.descendPages = descendPages;
  }
  logNativeEvent('card-links', { pageUrl: redactUrl(pageUrl), via: useDom ? 'dom' : (viaSicry ? 'sicry' : 'fetch'), links: rawLinks.length, unique: seenKeys.size, cap, descendPages, ...boundedSample(selected) });
  return selected;
}

async function waitForCardTabComplete(job, tabState, nav) {
  const started = Date.now();
  while (Date.now() - started < CARD_TAB_LOAD_TIMEOUT_MS) {
    ensureCardCrawlActive(job, tabState);
    const tab = await chrome.tabs.get(tabState.tabId);
    if (tab && tab.status === 'complete') {





      if (!nav || !nav.reused) {
        return tab;
      }
      const moved = tab.url && nav.preUrl && tab.url !== nav.preUrl;
      if (moved || (Date.now() - started) >= nav.settleMs) {
        return tab;
      }
    }
    await cardCrawlDelay(CARD_TAB_LOAD_POLL_MS);
  }
  throw new Error('Card tab load timed out');
}












function cardMediaPollVerdict(media, elapsedMs) {
  const real = (media || []).filter((item) =>
    item && item.url && (isManifestMedia(item) ||
      (!isImageMedia(item) && !PREVIEW_URL_PATTERN.test(item.url))));
  if (real.some(item => isManifestMedia(item))) {
    return 'manifest';
  }
  if (real.length > 0) {
    const sized = real.some(item =>
      item.size !== null && item.size !== undefined &&
      item.size >= PROGRESSIVE_FINAL_MIN_BYTES);
    if (sized) {
      return 'final';
    }



    const claimed = real.some(item =>
      /^(?:video|audio)\//i.test(String(item.mimeType || '')));
    return (claimed && elapsedMs >= CARD_MEDIA_CLAIM_MIN_WAIT_MS) ? 'final' : 'wait';
  }
  return elapsedMs >= CARD_MEDIA_POLL_TIMEOUT_MS ? 'nothing' : 'wait';
}







function resetTabMedia(tabId) {
  if (tabId == null) {
    return false;
  }
  detectedMediaByTab.set(tabId, new Map());





  return true;
}






function freshSince(list, tabState) {
  const floor = (tabState && tabState.navStartedAt) ?
    tabState.navStartedAt - CARD_MEDIA_TS_SKEW_MS : 0;
  const all = list || [];
  if (!floor) {
    return all;
  }
  const fresh = all.filter(item =>
    !item || !item.timestamp || item.timestamp >= floor);




  return fresh.length > 0 ? fresh : all;
}

async function detectCardMedia(job, tabState) {
  const started = Date.now();












  let previews = [];
  while (Date.now() - started < CARD_MANIFEST_POLL_TIMEOUT_MS) {
    ensureCardCrawlActive(job, tabState);
    const media = freshSince(sniffMedia(tabState.tabId), tabState);
    if (media.length > 0) {


      if (cardMediaPollVerdict(media, Date.now() - started) !== 'wait') {
        return media;
      }
      previews = media;
    }
    await cardCrawlDelay(CARD_MEDIA_POLL_INTERVAL_MS);
  }
  return previews;
}









function isPageShapedCandidate(item, mediaUrl, segmentUrls) {
  if (!looksLikePageUrl(mediaUrl)) {
    return false;
  }
  if (isManifestMedia(item || {})) {
    return false;
  }
  if (Array.isArray(segmentUrls) && segmentUrls.length > 1) {
    return false;
  }
  const mime = String((item && item.mimeType) || '').toLowerCase();
  if (/^(video|audio)\//.test(mime)) {
    return false;
  }
  const stream = String((item && item.streamType) || '').toLowerCase();
  return stream !== 'hls' && stream !== 'dash';
}

async function queueCardMedia(job, tabState, media, pageUrl, idSink, reportSink) {
  const videos = (media || []).filter(item => item && item.url && !isImageMedia(item));
  const hasRealVideo = videos.some(item => !PREVIEW_URL_PATTERN.test(item.url));
  let selected = hasRealVideo
    ? videos.filter(item => !PREVIEW_URL_PATTERN.test(item.url))
    : videos;







  if (selected.some(isManifestMedia)) {
    const withoutTeasers = selected.filter(item => isManifestMedia(item) ||
      (item.size !== null && item.size !== undefined &&
        item.size >= PROGRESSIVE_FINAL_MIN_BYTES));
    if (withoutTeasers.length > 0) {
      selected = withoutTeasers;
    }
  }
  let queued = 0;
  const ids = [];




  const pageSlug = slugTitleFromUrl(pageUrl);





  const reports = [];
  for (const item of selected) {
    ensureCardCrawlActive(job, tabState);




    let mediaUrl = item.url;
    let segmentUrls = item.urls || null;
    if (segmentUrls && segmentUrls.length === 1 && looksLikePageUrl(segmentUrls[0])) {
      if (looksLikePageUrl(mediaUrl)) {
        mediaUrl = segmentUrls[0];
      }
      segmentUrls = null;
    }
    if (isPageShapedCandidate(item, mediaUrl, segmentUrls)) {


      reports.push({ url: mediaUrl.slice(0, 120), why: 'pageOnly' });
      continue;
    }
    const ownTitle = item.pageUrl && pageUrl && item.pageUrl !== pageUrl
      ? null
      : item.itemTitle && item.itemTitle !== item.pageTitle
        ? item.itemTitle
        : null;
    const report = {};
    const id = await downloadEngine.addToQueue({
      url: mediaUrl,
      urls: segmentUrls,
      filename: item.filename || filenameFromUrl(mediaUrl),
      title: ownTitle || pageSlug || item.title || item.pageTitle || null,


      uniqueSuffix: !ownTitle,
      site: item.site || deriveSiteName(pageUrl),
      tags: item.tags || null,
      pageUrl,





      tabId: Number.isFinite(tabState.tabId) ? tabState.tabId : null,
      scan: true
    }, report);
    if (id) {
      ids.push(id);
      queued += 1;
    } else {
      reports.push({ url: mediaUrl.slice(0, 120), why: Object.keys(report).length ? report : 'none' });
    }
  }
  logNativeEvent('card-queued', {
    pageUrl,
    tab: tabState.tabId,
    candidates: selected.length,
    queued,
    rejected: selected.length - queued,
    ids,
    reasons: reports.slice(0, 6),
    ...boundedSample(selected.map(item => item.url))
  });






  if (job && Array.isArray(job.cardQueueIds)) {
    job.cardQueueIds.push(...ids);
  }
  if (Array.isArray(idSink)) {
    idSink.push(...ids);
  }




  if (Array.isArray(reportSink)) {
    reportSink.push(...reports);
  }
  return queued;
}










async function suppressPageDialogs(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: 'MAIN',
      func: () => {
        if (globalThis.__ablieratedAlertSuppressed === true) {
          return true;
        }
        globalThis.__ablieratedAlertSuppressed = true;



        globalThis.alert = () => {};
        return true;
      }
    });
    return true;
  } catch (error) {




    return false;
  }
}





async function crawlCardInTab(job, url, lane) {
  const reuse = CARD_CRAWL_REUSE_TAB && !!lane;
  const tabState = reuse ? lane : { tabId: null, stopped: false, removal: null };


  tabState.stopped = false;
  tabState.removal = null;
  tabState.keepAlive = reuse;
  const work = (async () => {
    ensureCardCrawlActive(job, tabState);
    let tabId = null;
    let nav = null;
    const alive = (tabState.tabId != null) ?
      await chrome.tabs.get(tabState.tabId).catch(() => null) : null;
    if (alive) {
      tabId = tabState.tabId;
      const preUrl = alive.url || '';
      tabState.navStartedAt = Date.now();



      resetTabMedia(tabId);
      await chrome.tabs.update(tabId, { url, active: false });
      nav = { reused: true, preUrl, settleMs: CARD_TAB_REUSE_SETTLE_MS };
    } else {
      const tab = await chrome.tabs.create({ url, active: false });
      tabId = tab.id;
      tabState.tabId = tabId;
      tabState.navStartedAt = Date.now();
      job.openTabs.set(tabId, tabState);
    }
    ensureCardCrawlActive(job, tabState);

    const loaded = await waitForCardTabComplete(job, tabState, nav);
    ensureCardCrawlActive(job, tabState);
    const pageUrl = (loaded && loaded.url) || url;
    logNativeEvent('card-page', {
      pageUrl: redactUrl(pageUrl),
      requested: redactUrl(url),
      tab: tabId,
      reused: nav ? nav.reused : false
    });



    const dialogs = await suppressPageDialogs(tabId);
    ensureCardCrawlActive(job, tabState);



    const wake = await chrome.tabs.sendMessage(tabId, { action: 'wakeForSniff' }).catch(() => null);
    logNativeEvent('card-wake', {
      pageUrl,
      tab: tabId,
      answered: wake !== null && wake !== undefined,
      started: (wake && wake.started) || 0,
      dialogs
    });
    ensureCardCrawlActive(job, tabState);





    const plan = planScraping({ tabId, pageUrl, exclude: ['native'] });
    let media = [];
    let downloadable = [];
    let scrapedFrom = false;
    let sniffed = 0;
    for (const method of plan) {
      if (method.method === 'sniff') {

        media = await detectCardMedia(job, tabState);
        ensureCardCrawlActive(job, tabState);
        sniffed = media.length;
        continue;
      }
      const result = await scrapeByMethod(method);
      if (method.method === 'harvest') {



        media = freshSince(sniffMedia(method.tabId), tabState);
        downloadable = captureGateAndConsolidate(
          media.filter(item => item && item.url && !isImageMedia(item)), pageUrl);
        scrapedFrom = downloadable.length === 0;
        continue;
      }
      if (method.method === 'scrape') {





        if (!scrapedFrom) {
          continue;
        }
        downloadable = captureGateAndConsolidate(
          result.filter(item => item && item.kind === 'media' &&
            item.url && !isImageMedia(item)), pageUrl);
        continue;
      }
    }
    const mediaDetail = {
      pageUrl,
      tab: tabId,
      reused: nav ? nav.reused : false,
      sniffed,
      downloadable: downloadable.length,




      manifests: downloadable.filter(item => isManifestMedia(item)).length,
      sizes: downloadable.slice(0, 6).map(item =>
        (item.size === null || item.size === undefined ? '?' : item.size)),
      scraped: scrapedFrom ? downloadable.length : 0,
      ...boundedSample(downloadable.map(item => item.url))
    };
    logNativeEvent('card-media', mediaDetail);
    ensureCardCrawlActive(job, tabState);
    if (downloadable.length === 0) {



      logNativeEvent('card-empty', { pageUrl: redactUrl(pageUrl), tab: tabId, sniffed });
    }



    if (downloadable.length > 0) {
      await hubGateAwaitSlot(job, pageUrl);
    }
    const cardIds = [];
    const cardReports = [];
    const queuedCount = await queueCardMedia(job, tabState, downloadable, pageUrl, cardIds, cardReports);








    if (Array.isArray(job.cards) && job.cards.length < CARD_CRAWL_CARD_LEDGER_MAX) {
      job.cards.push({
        pageUrl: redactUrl(pageUrl),
        sniffed,
        downloadable: downloadable.length,
        manifests: mediaDetail.manifests,
        sizes: mediaDetail.sizes,




        reasons: cardReports.slice(0, 4).map(item => (
          typeof item.why === 'string' ? item.why : JSON.stringify(item.why)
        )),
        queued: queuedCount,
        ids: cardIds
      });
    }
    return queuedCount;
  })();

  const timed = cardCrawlTimeout(work, CARD_TAB_TIMEOUT_MS, 'Card tab timed out', () => {
    tabState.stopped = true;
  });
  const cancelled = job.cancellation.then(() => {
    throw new Error('Card crawl cancelled');
  });
  let failed = false;
  try {
    return await Promise.race([timed, cancelled]);
  } catch (error) {
    failed = true;
    throw error;
  } finally {




    tabState.stopped = true;
    await closeCardCrawlTab(job, tabState,
      !tabState.keepAlive || failed || job.cancelled);
  }
}

function reportCardCrawlProgress(job) {
  safeSendMessage({
    action: 'crawlCardsProgress',
    jobId: job.id,
    done: job.done,
    total: job.total,
    queued: job.queued
  });
}

async function runCardCrawl(job, links) {
  let next = 0;
  const worker = async () => {



    const lane = CARD_CRAWL_REUSE_TAB ?
      { tabId: null, stopped: false, removal: null, keepAlive: true } :
      null;
    while (!job.cancelled) {
      const index = next;
      next += 1;
      if (index >= links.length) {
        return;
      }
      try {
        const count = await crawlCardInTab(job, links[index], lane);
        job.queued += count;
      } catch (error) {
        if (!job.cancelled) {
          console.warn('Card tab crawl failed:', redactUrl(links[index]), error.message);
          logNativeEvent('card-failed', { pageUrl: redactUrl(links[index]), stage: 'card', error: error.message });
        }
      } finally {
        job.done += 1;
        reportCardCrawlProgress(job);
      }
    }
  };
  const workers = Array.from(
    { length: Math.min(CARD_CRAWL_POOL_SIZE, links.length) },
    () => worker()
  );
  await Promise.all(workers);
  await closeCardCrawlTabs(job);
}

async function cancelCardCrawls(jobId) {
  const jobs = Array.from(activeCardCrawls.values())
    .filter(job => !jobId || job.id === jobId);
  for (const job of jobs) {
    stopCardCrawl(job);
  }
  await Promise.all(jobs.map(job => closeCardCrawlTabs(job)));
  await Promise.all(jobs.map(job => job.finished && job.finished.catch(() => {})).filter(Boolean));
  return jobs.length;
}

chrome.runtime.onMessage.addListener(handleMessage);



if (chrome.contextMenus) {
  installContextMenus(chrome.contextMenus);
}
if (chrome.commands) {
  chrome.commands.onCommand.addListener((command) => {
    Promise.resolve(handleCommand(command)).catch(() => null);
  });
}
if (chrome.omnibox) {
  chrome.omnibox.onInputChanged.addListener((text, suggest) => {
    Promise.resolve(handleOmniboxInput(text)).then(suggest).catch(() => suggest([]));
  });
  chrome.omnibox.onInputEntered.addListener((text) => {
    Promise.resolve(handleOmniboxEnter(text)).catch(() => null);
  });
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'hubMint') {
    try {
      await hubMintPass();
    } catch (error) {
      console.warn('Hub mint pass failed:', error && error.message);
    }
  }
  if (alarm.name === 'storageQuotaCheck') {


    try {
      await downloadEngine.storage.checkStorageQuota();
      await memoryManager.checkMemoryUsage();


      await gcHostRefererRules().catch(() => {});
    } catch (error) {
      console.warn('Storage quota pass failed:', error.message);
    }
  }
});

















async function maybeSelfReload(details) {
  const version = chrome.runtime.getManifest().version;
  const stored = await chrome.storage.local.get(['selfReloadVersion']);
  if (stored && stored.selfReloadVersion === version) {

    return false;
  }
  await chrome.storage.local.set({ selfReloadVersion: version });
  logNativeEvent('self-reload',
    `restarting worker for version ${version} reason=${(details && details.reason) || 'unknown'}`);
  chrome.runtime.reload();
  return true;
}

if (chrome.runtime.onInstalled && chrome.runtime.reload) {
  chrome.runtime.onInstalled.addListener((details) => {


    Promise.resolve(maybeSelfReload(details)).catch(() => null);
  });
}

async function initialize() {
  try {



    await clearHostRules().catch(() => {});
    if (challengeBroker.ready) await challengeBroker.ready.catch(() => {});
    await downloadEngine.initialize();
    await restoreDetectedMedia();




    const parkedRows = await downloadEngine.storage.getAllDownloads().catch(() => []);
    const activeRows = (parkedRows || []).filter(row => row && row.status === 'hub-queued');
    hubActiveJobIds.clear();
    for (const row of activeRows) {
      const key = String(row.hubHandoffItem || (row.hubJobId ? `item-${row.id}` : row.id) || '');
      if (key) {
        hubActiveJobIds.add(key);
        hubSettledJobIds.delete(key);
      }
    }
    hubActiveJobs = hubActiveJobIds.size;
    updateActionBadge();

    const settings = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
    await chrome.storage.local.set({ ...DEFAULT_SETTINGS, ...settings });

    await adFilterEngine.syncWithSettings();

    chrome.alarms.create('storageQuotaCheck', { periodInMinutes: 5 });


    chrome.alarms.create('hubMint', { periodInMinutes: 0.5 });





    connectHubEvents().catch(() => {});

    console.log('Ablierated Media Downloader initialized');



    if (!(await torBuildReady())) {
      logNativeEvent('worker-start',
        `version ${chrome.runtime.getManifest().version} host reachable`);
    }
  } catch (error) {
    await logFailure('initialize', error);
  }
}





function toFileUrl(candidate) {
  const raw = String(candidate || '').replace(/\\/g, '/');
  if (!raw) return null;
  const windows = /^[a-zA-Z]:\//.test(raw);
  const posix = raw.startsWith('/') && !raw.startsWith('//');
  if (!windows && !posix) return null;
  return encodeURI(windows ? `file:///${raw}` : `file://${raw}`);
}





const MESSAGE_HANDLERS = {
  'downloadProgress': handleMsgSelfBroadcast,
  'downloadComplete': handleMsgSelfBroadcast,
  'downloadFailed': handleMsgSelfBroadcast,
  'crawlCardsProgress': handleMsgSelfBroadcast,
  'chaseProgress': handleMsgSelfBroadcast,
  'chaseComplete': handleMsgSelfBroadcast,
  'downloadScope': handleMsgDownloadScope,
  'chaseStatus': handleMsgChaseStatus,
  'retryChase': handleMsgRetryChase,
  'driveScroll': handleMsgDriveScroll,
  'runStart': handleMsgRunStart,
  'funnelReport': handleMsgFunnelReport,
  'ensureSniffer': handleMsgEnsureSniffer,
  'download': handleMsgDownload,
  'saveSiteTokens': handleMsgSaveSiteTokens,
  'downloadInlineData': handleMsgDownloadInlineData,
  'mediaDetected': handleMsgMediaDetected,
  'adDetected': handleMsgAdDetected,
  'arsenalRun': handleMsgArsenalRun,
  'testNativeHost': handleMsgNativeStatus,
  'nativeStatus': handleMsgNativeStatus,
  'downloadWithYtDlp': handleMsgDownloadWithYtDlp,
  'downloadRelatedWithYtDlp': handleMsgDownloadRelatedWithYtDlp,
  'cancelYtDlp': handleMsgCancelYtDlp,
  'cancelAllDownloads': handleMsgCancelAllDownloads,
  'openFolderNative': handleMsgOpenFolderNative,
  'retryAllFailed': handleMsgRetryAllFailed,
  'getHlsVariants': handleMsgGetHlsVariants,
  'logDiagnostic': handleMsgLogDiagnostic,
  'getFailureLog': handleMsgGetFailureLog,
  'clearFailureLog': handleMsgClearFailureLog,
  'crawlCardsInTabs': handleMsgCrawlCardsInTabs,
  'crawlCardsAcrossTabs': handleMsgCrawlCardsAcrossTabs,
  'crawlCardsLedger': handleMsgCrawlCardsLedger,
  'cancelCrawlCardsInTabs': handleMsgCancelCrawlCardsInTabs,
  'scanLinks': handleMsgScanLinks,
  'enqueuePagesToHub': handleMsgEnqueuePagesToHub,
  'toggleAdBlocking': handleMsgToggleAdBlocking,
  'toggleTrackers': handleMsgToggleAdBlocking,
  'popupVisible': handleMsgPopupVisible,
  'openSidePanel': handleMsgOpenSidePanel,
  'openSidePanelPopup': handleMsgOpenSidePanelPopup,
  'contextDownload': handleMsgContextDownload,
  'contextRelated': handleMsgContextRelated,
  'hubLinkPeek': handleMsgHubLinkPeek,
  'widepipeTargets': handleMsgWidepipeTargets,
  'acquireWithWidepipe': handleMsgAcquireWithWidepipe,
  'contextWidepipe': handleMsgContextWidepipe,
  'toggleAutoDownload': handleMsgToggleAutoDownload,
  'toggleAutoScrollFeeds': handleMsgToggleAutoScrollFeeds,
  'pauseDownload': handleMsgPauseDownload,
  'resumeDownload': handleMsgResumeDownload,
  'cancelDownload': handleMsgCancelDownload,
  'getLibraryDownloads': handleMsgGetLibraryDownloads,
  'openDownload': handleMsgOpenDownload,
  'retryDownload': handleMsgRetryDownload,
  'bypassDownload': handleMsgBypassDownload,
  'removeDownload': handleMsgRemoveDownload,
  'getActiveDownloads': handleMsgGetActiveDownloads,
  'getStats': handleMsgGetStats,
  'clearStatistics': handleMsgClearStatistics,
  'clearFailedDownloads': handleMsgClearFailedDownloads,
  'clearFinishedDownloads': handleMsgClearFinishedDownloads,
  'widevineDeviceImport': handleMsgWidevineDeviceImport,
  'widevineDeviceClear': handleMsgWidevineDeviceClear,
  'widevineDeviceFingerprint': handleMsgWidevineDeviceFingerprint,
  'updateSettings': handleMsgUpdateSettings,
  'storageLocation': handleMsgStorageLocation,
  'suppressDialogs': handleMsgSuppressDialogs,
  'ensureContentScript': handleMsgEnsureContentScript,
  'scrapeAllTabs': handleMsgScrapeAllTabs,
  'fetchArticle': handleMsgFetchArticle,
  'getRemoteStorageCredentials': handleMsgGetRemoteStorageCredentials,
  'redGifsResolve': handleMsgRedGifsResolve,
  'resolveTitle': handleMsgResolveTitle,
  'getDetectedMedia': handleMsgGetDetectedMedia,
  'getSentinelStreams': handleMsgGetSentinelStreams,
  'getAllDetectedMedia': handleMsgGetAllDetectedMedia,
  'initiateGoogleAuth': handleMsgInitiateGoogleAuth,
  'revokeGoogleDrive': handleMsgRevokeGoogleDrive,
};

function handleMessage(request, sender, sendResponse) {
  const respond = (payload) => {
    try {
      sendResponse(payload);
    } catch (error) {

    }
  };




  if (sender && sender.id && sender.id !== chrome.runtime.id) {
    respond({ success: false, error: 'unauthorized sender' });
    return;
  }

  (async () => {
    const handler = MESSAGE_HANDLERS[request.action];
    if (handler) {
      await handler(request, respond, sender);
    } else {
      respond({ success: false, error: `Unknown action: ${request.action}` });
    }
  })().catch(error => {


    logFailure(`message:${(request && request.action) || 'unknown'}`, error);
    respond({ success: false, error: error.message });
  });






  return true;
}
















const CENC_SCHEME_CTR = new Set(['cenc', 'cens']);



function readU32(bytes, offset) {
  return ((bytes[offset] << 24) >>> 0) + (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) + bytes[offset + 3];
}

function readU64(bytes, offset) {
  return readU32(bytes, offset) * 0x100000000 + readU32(bytes, offset + 4);
}

function boxType(bytes, offset) {
  return String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
}




function walkBoxes(bytes, start, end) {
  const out = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = readU32(bytes, offset);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > end) break;
      size = readU64(bytes, offset + 8);
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header) break;
    const boxEnd = Math.min(offset + size, end);
    out.push({ type: boxType(bytes, offset), start: offset, bodyStart: offset + header, end: boxEnd });
    offset = boxEnd;
  }
  return out;
}

function findBox(bytes, start, end, type) {
  return walkBoxes(bytes, start, end).find(box => box.type === type) || null;
}

function findPath(bytes, start, end, path) {
  let box = { bodyStart: start, end };
  for (const type of path) {
    box = findBox(bytes, box.bodyStart, box.end, type);
    if (!box) return null;
  }
  return box;
}


function fullBoxVersion(bytes, box) {
  return bytes[box.bodyStart];
}







function parseTenc(bytes, box) {
  const body = bytes.subarray(box.bodyStart, box.end);
  if (body.length < 20) {
    return null;
  }
  const version = body[0];





  let cursor = 4;
  let pattern = 0;
  if (version === 1) {
    pattern = body[cursor + 1];
    cursor += 2;
  } else {






    if (body.length === 23) {
      cursor += 1;
    } else if (body.length === 24) {
      cursor += 2;
    } else {
      const nextProtected = body[cursor + 1];
      const nextIvSize = body[cursor + 2];
      const oneBytePlausible = (nextProtected === 0 || nextProtected === 1) &&
        [0, 8, 16].includes(nextIvSize);
      cursor += oneBytePlausible ? 1 : 2;
    }
  }
  const isProtected = body[cursor];
  let ivSize = body[cursor + 1];
  cursor += 2;
  const kid = body.subarray(cursor, cursor + 16);
  cursor += 16;

  let constantIv = null;
  if (isProtected === 1 && ivSize === 0 && cursor < body.length) {
    const length = body[cursor];
    constantIv = body.subarray(cursor + 1, cursor + 1 + length);

  }

  return {
    version,
    ivSize,
    isProtected,
    pattern,
    constantIv,
    kid: Array.from(kid, byte => byte.toString(16).padStart(2, '0')).join('')
  };
}




function parseInitSegment(bytes) {
  const moov = findBox(bytes, 0, bytes.length, 'moov');
  if (!moov) return null;
  const tracks = [];
  for (const trak of walkBoxes(bytes, moov.bodyStart, moov.end).filter(b => b.type === 'trak')) {
    const tkhd = findBox(bytes, trak.bodyStart, trak.end, 'tkhd');
    let trackId = 0;
    if (tkhd) {
      trackId = readU32(bytes, tkhd.bodyStart + (fullBoxVersion(bytes, tkhd) === 1 ? 20 : 12));
    }
    const stsd = findPath(bytes, trak.bodyStart, trak.end, ['mdia', 'minf', 'stbl', 'stsd']);
    if (!stsd) continue;
    for (const sample of walkBoxes(bytes, stsd.bodyStart + 8, stsd.end)) {
      if (sample.type !== 'encv' && sample.type !== 'enca') continue;



      const childStart = sample.type === 'encv'
        ? sample.bodyStart + 78
        : sample.bodyStart + 28;
      const sinf = findBox(bytes, childStart, sample.end, 'sinf');
      if (!sinf) continue;
      const schm = findBox(bytes, sinf.bodyStart, sinf.end, 'schm');
      const schi = findBox(bytes, sinf.bodyStart, sinf.end, 'schi');
      if (!schm || !schi) continue;

      const scheme = String.fromCharCode(
        bytes[schm.bodyStart + 4], bytes[schm.bodyStart + 5],
        bytes[schm.bodyStart + 6], bytes[schm.bodyStart + 7]);
      const tenc = findBox(bytes, schi.bodyStart, schi.end, 'tenc');
      if (!tenc) continue;
      const info = parseTenc(bytes, tenc);
      if (!info) continue;
      tracks.push({
        trackId,
        scheme: scheme || 'cenc',
        ivSize: info.ivSize === undefined ? 8 : info.ivSize,
        pattern: info.pattern || 0,
        constantIv: info.constantIv || null,
        kid: info.kid
      });
    }
  }
  return tracks;
}


function parseSenc(bytes, box, ivSize) {
  const flags = readU32(bytes, box.bodyStart) & 0xffffff;
  const sampleCount = readU32(bytes, box.bodyStart + 4);
  let cursor = box.bodyStart + 8;
  const entries = [];
  for (let i = 0; i < sampleCount; i++) {
    if (cursor + ivSize > box.end) break;
    const iv = bytes.subarray(cursor, cursor + ivSize);
    cursor += ivSize;
    const subsamples = [];
    if (flags & 0x2) {

      if (cursor + 2 > box.end) break;
      const count = (bytes[cursor] << 8) + bytes[cursor + 1];
      cursor += 2;
      for (let s = 0; s < count; s++) {
        if (cursor + 6 > box.end) break;
        const clear = (bytes[cursor] << 8) + bytes[cursor + 1];
        const protectedBytes = readU32(bytes, cursor + 2);
        cursor += 6;
        subsamples.push({ clear, protected: protectedBytes });
      }
      entries.push({ iv, subsamples });
    } else {
      entries.push({ iv, subsamples: [] });
    }
  }
  return entries;
}

function hexToBytes(hex) {
  const clean = String(hex || '').replace(/[^0-9a-f]/gi, '');


  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return out;
}




function counterBlock(ivBytes) {
  const block = new Uint8Array(16);
  const slice = ivBytes.length >= 16 ? ivBytes.subarray(0, 16) : ivBytes;
  block.set(slice, 0);
  return block;
}

async function aesCtrDecrypt(keyBytes, ivBytes, data) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CTR' }, false, ['decrypt']);
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-CTR', counter: counterBlock(ivBytes), length: 64 }, key, data));
}






const AES_SBOX = new Uint8Array(256);
const AES_INV_SBOX = new Uint8Array(256);

function gmul(a, b) {
  let r = 0;
  for (let i = 0; i < 8; i++) {
    if (b & 1) r ^= a;
    const high = a & 0x80;
    a = (a << 1) & 0xff;
    if (high) a ^= 0x1b;
    b >>= 1;
  }
  return r;
}

(() => {
  for (let value = 0; value < 256; value++) {
    let inverse = 0;
    if (value) {
      for (let candidate = 1; candidate < 256; candidate++) {
        if (gmul(value, candidate) === 1) { inverse = candidate; break; }
      }
    }
    const rot = (n) => ((inverse << n) | (inverse >>> (8 - n))) & 0xff;
    AES_SBOX[value] = (inverse ^ rot(1) ^ rot(2) ^ rot(3) ^ rot(4) ^ 0x63) & 0xff;
  }
  for (let i = 0; i < 256; i++) AES_INV_SBOX[AES_SBOX[i]] = i;
})();

function aes128ExpandKey(key) {
  if (key.length !== 16) {
    return null;
  }
  const w = new Uint8Array(176);
  w.set(key);
  let rcon = 1;
  for (let i = 16; i < 176; i += 4) {
    let t0 = w[i - 4], t1 = w[i - 3], t2 = w[i - 2], t3 = w[i - 1];
    if (i % 16 === 0) {
      const tmp = t0;
      t0 = AES_SBOX[t1] ^ rcon; t1 = AES_SBOX[t2]; t2 = AES_SBOX[t3]; t3 = AES_SBOX[tmp];
      rcon = ((rcon << 1) ^ ((rcon & 0x80) ? 0x1b : 0)) & 0xff;
    }
    w[i] = w[i - 16] ^ t0;
    w[i + 1] = w[i - 15] ^ t1;
    w[i + 2] = w[i - 14] ^ t2;
    w[i + 3] = w[i - 13] ^ t3;
  }
  return w;
}

function aes128DecryptBlock(roundKey, input) {

  const state = [];
  for (let c = 0; c < 4; c++) {
    state[c] = [];
    for (let r = 0; r < 4; r++) state[c][r] = input[r + 4 * c] ^ roundKey[160 + r + 4 * c];
  }

  for (let round = 9; round >= 1; round--) {

    const shifted = [];
    for (let c = 0; c < 4; c++) shifted[c] = state[c].slice();
    for (let r = 1; r < 4; r++) {
      for (let c = 0; c < 4; c++) shifted[(c + r) % 4][r] = state[c][r];
    }
    for (let c = 0; c < 4; c++) {

      for (let r = 0; r < 4; r++) state[c][r] = AES_INV_SBOX[shifted[c][r]] ^ roundKey[round * 16 + r + 4 * c];
    }

    for (let c = 0; c < 4; c++) {
      const a = state[c].slice();
      state[c][0] = gmul(a[0], 14) ^ gmul(a[1], 11) ^ gmul(a[2], 13) ^ gmul(a[3], 9);
      state[c][1] = gmul(a[0], 9) ^ gmul(a[1], 14) ^ gmul(a[2], 11) ^ gmul(a[3], 13);
      state[c][2] = gmul(a[0], 13) ^ gmul(a[1], 9) ^ gmul(a[2], 14) ^ gmul(a[3], 11);
      state[c][3] = gmul(a[0], 11) ^ gmul(a[1], 13) ^ gmul(a[2], 9) ^ gmul(a[3], 14);
    }
  }

  const shifted = [];
  for (let c = 0; c < 4; c++) shifted[c] = state[c].slice();
  for (let r = 1; r < 4; r++) {
    for (let c = 0; c < 4; c++) shifted[(c + r) % 4][r] = state[c][r];
  }
  const out = new Uint8Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) out[r + 4 * c] = AES_INV_SBOX[shifted[c][r]] ^ roundKey[r + 4 * c];
  }
  return out;
}

async function aesCbcDecrypt(keyBytes, ivBytes, data) {
  const roundKey = aes128ExpandKey(keyBytes);
  if (!roundKey) {
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
    return new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-CBC', iv: ivBytes }, key, data));
  }
  const out = new Uint8Array(data.length);
  let previous = ivBytes.subarray(0, 16);
  const block = new Uint8Array(16);
  const blocks = Math.floor(data.length / 16);
  for (let index = 0; index < blocks; index++) {
    const start = index * 16;
    block.set(data.subarray(start, start + 16));
    const plain = aes128DecryptBlock(roundKey, block);
    for (let i = 0; i < 16; i++) out[start + i] = plain[i] ^ previous[i];
    previous = data.subarray(start, start + 16);
  }
  if (data.length % 16) out.set(data.subarray(blocks * 16), blocks * 16);
  return out;
}





async function cbcPatternDecrypt(keyBytes, iv, data, crypt, skip) {
  if (!crypt || !skip) {
    return aesCbcDecrypt(keyBytes, iv.subarray(0, 16), data);
  }
  const out = new Uint8Array(data);
  const blocks = Math.floor(data.length / 16);
  let chain = iv.subarray(0, 16);
  for (let block = 0; block < blocks; block++) {
    if (block % (crypt + skip) >= crypt) {
      continue;
    }
    const slice = data.subarray(block * 16, block * 16 + 16);
    out.set(await aesCbcDecrypt(keyBytes, chain, slice), block * 16);
    chain = slice;
  }
  return out;
}










async function decryptSample(sample, entry, keyBytes, scheme, _ivSize, track) {
  const isCtr = CENC_SCHEME_CTR.has(scheme);

  if (isCtr) {


    const constantIv = track && track.constantIv ? track.constantIv : null;
    const sampleIv = (entry && entry.iv && entry.iv.length)
      ? entry.iv
      : (constantIv || new Uint8Array(8));
    const wholePlain = await aesCtrDecrypt(keyBytes, sampleIv.subarray(0, 8), sample);
    if (!entry.subsamples || entry.subsamples.length === 0) {
      return wholePlain;
    }


    const out = new Uint8Array(sample.length);
    let at = 0;
    for (const sub of entry.subsamples) {
      const clear = Math.min(sub.clear, sample.length - at);
      out.set(sample.subarray(at, at + clear), at);
      at += clear;
      const protectedEnd = Math.min(at + sub.protected, sample.length);
      out.set(wholePlain.subarray(at, protectedEnd), at);
      at = protectedEnd;
    }
    if (at < sample.length) {
      out.set(sample.subarray(at), at);
    }
    return out;
  }



  const constantIv = track && track.constantIv ? track.constantIv : null;
  const pattern = (track && track.pattern) || 0;
  const crypt = pattern >> 4;
  const skip = pattern & 0x0f;
  const sampleIv = (entry && entry.iv && entry.iv.length >= 16)
    ? entry.iv
    : (constantIv || new Uint8Array(16));

  if (!entry.subsamples || entry.subsamples.length === 0) {
    return cbcPatternDecrypt(keyBytes, sampleIv, sample, crypt, skip);
  }
  const out = new Uint8Array(sample.length);
  let iv = sampleIv;
  let s2 = 0;
  let d2 = 0;
  for (const sub of entry.subsamples) {
    const clear = Math.min(sub.clear, sample.length - s2);
    out.set(sample.subarray(s2, s2 + clear), d2);
    s2 += clear; d2 += clear;
    const protectedEnd = Math.min(s2 + sub.protected, sample.length);
    const slice = sample.subarray(s2, protectedEnd);
    if (slice.length > 0) {
      const plain = await cbcPatternDecrypt(keyBytes, iv, slice, crypt, skip);
      out.set(plain, d2);
      d2 += plain.length;




      if (slice.length >= 16) {
        iv = sample.subarray(protectedEnd - 16, protectedEnd);
      }
    }
    s2 = protectedEnd;
  }
  if (s2 < sample.length) {
    out.set(sample.subarray(s2), d2);
  }
  return out;
}



async function decryptSegment(segment, initTracks, keysByKid) {
  const bytes = segment instanceof Uint8Array ? segment : new Uint8Array(segment);
  const output = new Uint8Array(bytes);
  let written = 0;

  const moofs = walkBoxes(bytes, 0, bytes.length).filter(b => b.type === 'moof');
  for (const moof of moofs) {
    for (const traf of walkBoxes(bytes, moof.bodyStart, moof.end).filter(b => b.type === 'traf')) {
      const tfhd = findBox(bytes, traf.bodyStart, traf.end, 'tfhd');
      if (!tfhd) continue;
      const tfFlags = readU32(bytes, tfhd.bodyStart) & 0xffffff;
      let c = tfhd.bodyStart + 4;
      const trackId = readU32(bytes, c);
      const track = initTracks.find(t => t.trackId === trackId);
      if (!track) continue;
      const key = keysByKid.get(track.kid);
      if (!key) continue;

      const senc = findBox(bytes, traf.bodyStart, traf.end, 'senc');
      if (!senc) continue;
      const entries = parseSenc(bytes, senc, track.ivSize ?? 8);
      const truns = walkBoxes(bytes, traf.bodyStart, traf.end).filter(b => b.type === 'trun');
      if (!truns.length) continue;



      let defaultSize;
      if (tfFlags & 0x10) {
        let tfPos = tfhd.bodyStart + 4 + 4;
        if (tfFlags & 0x1) tfPos += 8;
        if (tfFlags & 0x2) tfPos += 4;
        if (tfFlags & 0x8) tfPos += 4;
        if (tfFlags & 0x10) { defaultSize = readU32(bytes, tfPos); }
      }



      let entryIndex = 0;
      for (const trun of truns) {
        const trVersion = fullBoxVersion(bytes, trun);
        const trFlags = readU32(bytes, trun.bodyStart) & 0xffffff;
        const sampleCount = readU32(bytes, trun.bodyStart + 4);
        let pos = trun.bodyStart + 8;
        let baseDataOffset = (tfFlags & 0x1) ? readU64(bytes, tfhd.bodyStart + 8) : moof.start;
        if (trFlags & 0x1) {

          const raw = readU32(bytes, pos);
          const signed = raw & 0x80000000 ? raw - 0x100000000 : raw;
          baseDataOffset += signed;
          pos += 4;
        }
        if (trFlags & 0x4) pos += 4;

        let dataPos = baseDataOffset;
        for (let i = 0; i < sampleCount && entryIndex < entries.length; i++) {
          const entry = entries[entryIndex++];
          let size = defaultSize;
          if (trFlags & 0x100) { pos += 4; }
          if (trFlags & 0x200) { size = readU32(bytes, pos); pos += 4; }
          if (trFlags & 0x400) { pos += 4; }
          if (trFlags & 0x800) {



            pos += trVersion === 1 ? 8 : 4;
          }
          if (size === undefined) break;
          const end = Math.min(dataPos + size, bytes.length);
          if (end <= dataPos) break;
          const plain = await decryptSample(
            bytes.subarray(dataPos, end), entry, key, track.scheme, track.ivSize, track);


          if (dataPos + plain.length > output.length) {
            throw new RangeError(
              `sample at ${dataPos} decrypts to ${plain.length} bytes but only ` +
              `${output.length - dataPos} remain in the output buffer`);
          }
          output.set(plain, dataPos);
          written += plain.length;
          dataPos = end;
        }
      }
    }
  }
  return { bytes: output, written };
}


function keysByKidFromLicense(keys) {
  const map = new Map();
  for (const entry of keys || []) {
    if (!entry || !entry.key) continue;
    if (entry.type && entry.type !== 'CONTENT') continue;
    map.set(String(entry.kid || '').toLowerCase(), hexToBytes(entry.key));
  }
  return map;
}
















const MAX_REQUESTS_PER_SECOND_PER_HOST = 10;
const TOKEN_BUCKET_REFILL_MS = 1000 / MAX_REQUESTS_PER_SECOND_PER_HOST;
const hostBuckets = new Map();




const HOST_BUCKET_IDLE_MS = 10 * 60 * 1000;
const HOST_BUCKET_SWEEP_MS = 60 * 1000;
let lastBucketSweep = 0;

const throttleHosts = (typeof module !== 'undefined' && module.exports)
  ? require('./host-normalizer.js')
  : { normalizeHost };

async function paceForHost(url) {
  let host;
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return;
    }
    host = throttleHosts.normalizeHost(parsed.host);
  } catch (error) {
    return;
  }

  const now = Date.now();
  let bucket = hostBuckets.get(host);
  if (!bucket) {
    bucket = { tokens: MAX_REQUESTS_PER_SECOND_PER_HOST, lastRefill: now };
    hostBuckets.set(host, bucket);
  }
  bucket.lastSeen = now;
  if (now - lastBucketSweep > HOST_BUCKET_SWEEP_MS) {
    lastBucketSweep = now;
    for (const [seenHost, seenBucket] of hostBuckets) {
      if (now - (seenBucket.lastSeen || seenBucket.lastRefill) > HOST_BUCKET_IDLE_MS) {
        hostBuckets.delete(seenHost);
      }
    }
  }
  const elapsed = now - bucket.lastRefill;
  bucket.tokens = Math.min(
    MAX_REQUESTS_PER_SECOND_PER_HOST,
    bucket.tokens + elapsed / TOKEN_BUCKET_REFILL_MS);
  bucket.lastRefill = now;

  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    return;
  }

  const waitMs = Math.ceil((1 - bucket.tokens) * TOKEN_BUCKET_REFILL_MS);
  await new Promise(resolve => setTimeout(resolve, waitMs));
  bucket.tokens = 0;
}



function retryBackoffMs(attempt, retryAfterMs) {
  const base = Math.min(30000, 1000 * Math.pow(2, attempt));
  const jitter = Math.floor(Math.random() * (base / 2 + 250));
  const retryAfter = Number(retryAfterMs) || 0;
  return Math.max(retryAfter, base + jitter);
}



if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    MAX_REQUESTS_PER_SECOND_PER_HOST,
    TOKEN_BUCKET_REFILL_MS,
    hostBuckets,
    paceForHost,
    retryBackoffMs
  };
}























const failureMemory = new Map();
const reScrapeCycles = new Map();





function blockedReasonFor(error) {

  if (error && error.dropClass) {
    return error.dropClass;
  }
  const message = String((error && error.message) || error || '');
  const match = message.match(/\b(401|403|404|410|429)\b/);
  return match ? `blocked-${match[1]}` : 'blocked-403';
}

function noteFailureMemory(canonicalKey, reason, pageUrl) {
  if (!canonicalKey) return;
  const existing = failureMemory.get(canonicalKey);
  failureMemory.set(canonicalKey, {
    reason: reason || blockedReasonFor(null),
    at: Date.now(),
    pageUrl: pageUrl || null,
    attempts: (existing ? existing.attempts : 0) + 1
  });
}

function clearFailureMemory(canonicalKey) {
  if (canonicalKey) failureMemory.delete(canonicalKey);
}

function failureMemoryEntry(canonicalKey) {
  return failureMemory.get(canonicalKey) || null;
}







function reScrapePageKey(pageUrl) {
  if (typeof runPageKey === 'function') return runPageKey(pageUrl);
  return String(pageUrl || '').trim() || '(no page)';
}

function notePageReScrape(pageUrl) {
  const key = reScrapePageKey(pageUrl);
  reScrapeCycles.set(key, (reScrapeCycles.get(key) || 0) + 1);
}

function pageReScrapeExhausted(pageUrl) {
  const key = reScrapePageKey(pageUrl);
  return (reScrapeCycles.get(key) || 0) >= 1;
}



if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    failureMemory,
    reScrapeCycles,
    blockedReasonFor,
    noteFailureMemory,
    clearFailureMemory,
    failureMemoryEntry,
    notePageReScrape,
    pageReScrapeExhausted
  };
}















var DROP_CLASSES = globalThis.DROP_CLASSES || Object.freeze({

  BELOW_FLOOR: 'below-size-floor',
  DUPLICATE: 'dup',
  VISIBILITY: 'visibility',

  SITE_ART: 'decor/siteArt',
  SIGNATURE_EXPIRED: 'signature-expired-on-select',




  STILL_IMAGE: 'still-image',

  AWAITING_SESSION: 'awaiting-session',
  REFERER_DEFEATED: 'referer-defeated',




  LINK_EXPIRED: 'link-expired',



  PAYLOAD_NOT_MEDIA: 'payload-not-media',
  UNRECOVERABLE_403: 'unrecoverable-403',




  DRM_UNARMED: 'drm-unarmed',


  CHASE_BUDGET_EXCEEDED: 'chase-budget-exceeded',
  CHASE_LOAD_FAILED: 'chase-load-failed',
  CHASE_NO_VIDEO_FOUND: 'chase-no-video-found',

  PREVIEW_SUPERSEDED: 'preview-superseded',
  STORYBOARD_ARTIFACT: 'storyboard-artifact',
  AD_NETWORK: 'ad-network',
  AD_SLOT: 'ad-slot',
  AD_CREATIVE: 'ad-creative',
  SITE_CHROME: 'site-chrome',
  QUALITY_DOWNGRADE: 'quality-downgrade',
  QUALITY_UPGRADE: 'quality-upgrade'
});

var CHASE_FUNNEL_STAGES = globalThis.CHASE_FUNNEL_STAGES || Object.freeze({
  CHASED: 'chased',
  CHASED_YIELD: 'chasedYield'
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { DROP_CLASSES, CHASE_FUNNEL_STAGES };
}





















function dropClasses() {
  if (typeof module !== 'undefined' && module.exports) {
    return require('./drop-classes.js').DROP_CLASSES;
  }
  return DROP_CLASSES;
}

const FUNNEL_TERMINAL_STAGES = new Set([
  'complete', 'failed', 'expired', 'skipped', 'cancelled',
  dropClasses().CHASE_LOAD_FAILED,
  dropClasses().CHASE_NO_VIDEO_FOUND
]);
const FUNNEL_RENDER_STAGES = new Set([
  'rendered',
  'filtered',
  'alreadyKnown',
  dropClasses().SITE_ART,
  'rejected',
  'dedupe',
  dropClasses().SIGNATURE_EXPIRED,
  dropClasses().CHASE_BUDGET_EXCEEDED
]);

function funnelStageClass(stage) {
  const value = String(stage || '');
  if (FUNNEL_TERMINAL_STAGES.has(value)) return 'terminal';
  if (FUNNEL_RENDER_STAGES.has(value)) return 'render';



  return 'in-flight';
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { FUNNEL_TERMINAL_STAGES, FUNNEL_RENDER_STAGES, funnelStageClass };
}































const FORBIDDEN_DOWNLOAD_HEADERS = /^(accept-encoding|access-control-request-headers|access-control-request-method|connection|content-length|dnt|expect|keep-alive|permissions-policy|te|trailer|transfer-encoding|upgrade|via|host)$/i;








const HOST_RULE_IDLE_MS = 5 * 60 * 1000;
const hostRefererRules = new Map();
let hostRuleSeq = 0;

const headerHosts = (typeof module !== 'undefined' && module.exports)
  ? require('./host-normalizer.js')
  : { normalizeHost, hostFromUrl };

function hostFor(url) {
  return headerHosts.hostFromUrl(url) || null;
}

async function gcHostRefererRules() {
  const now = Date.now();
  for (const [host, rule] of [...hostRefererRules.entries()]) {
    if (now - rule.lastUsedAt > HOST_RULE_IDLE_MS) {
      try {
        await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [rule.ruleId] });
      } catch (error) {

      }
      hostRefererRules.delete(host);
    }
  }
}

async function ensureHostRule(host, refererPageUrl, tabId) {
  const key = headerHosts.normalizeHost(host);
  if (!key || !refererPageUrl) {
    return null;
  }
  const pageHost = headerHosts.hostFromUrl(refererPageUrl);
  if (!pageHost) {
    return null;
  }
  await gcHostRefererRules().catch(() => {});
  const existing = hostRefererRules.get(key);
  if (existing && existing.referer === refererPageUrl && existing.tabId === tabId) {
    existing.lastUsedAt = Date.now();
    return existing.ruleId;
  }
  if (existing) {
    try {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [existing.ruleId] });
    } catch (error) {

    }
    hostRefererRules.delete(key);
  }
  const id = 20000 + (++hostRuleSeq % 900);
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [id],
      addRules: [{
        id,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: [{ name: 'Referer', value: refererPageUrl }] },
        condition: {
          requestDomains: [key],
          initiatorDomains: [pageHost],
          ...(Number.isFinite(tabId) ? { tabIds: [tabId] } : {})
        }
      }]
    });
    hostRefererRules.set(key, {
      ruleId: id,
      referer: refererPageUrl,
      pageHost,
      tabId: Number.isFinite(tabId) ? tabId : null,
      lastUsedAt: Date.now()
    });
    return id;
  } catch (error) {
    return null;
  }
}

async function clearHostRules() {
  for (const [host, rule] of [...hostRefererRules.entries()]) {
    try {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [rule.ruleId] });
    } catch (error) {

    }
    hostRefererRules.delete(host);
  }
}





async function armHostRuleForTask(downloadOptions) {
  const pageUrl = downloadOptions && downloadOptions.pageUrl;
  const tabId = Number.isFinite(downloadOptions && downloadOptions.tabId) ? downloadOptions.tabId : null;
  if (!pageUrl) {
    return null;
  }
  const primaryUrl = downloadOptions.url ||
    (Array.isArray(downloadOptions.urls) && downloadOptions.urls[0]) || '';
  const host = hostFor(primaryUrl);
  if (!host) {
    return null;
  }
  return ensureHostRule(host, pageUrl, tabId).catch(() => null);
}

async function downloadHeaderPairs(url, pageUrl) {
  if (!/^https?:/i.test(String(url))) {

    return [];
  }
  const merged = await mediaHeadersFor(url, pageUrl);
  const pairs = [];
  for (const [name, value] of Object.entries(merged)) {
    if (FORBIDDEN_DOWNLOAD_HEADERS.test(name)) {

      continue;
    }
    if (typeof value === 'string' && value.length > 0) {
      pairs.push({ name, value });
    }
  }
  return pairs.slice(0, 12);
}

let downloadRuleSeq = 0;

async function applyDownloadHeaders(url, pairs) {
  if (!pairs || pairs.length === 0) {
    return null;
  }
  const dnr = chrome.declarativeNetRequest;
  if (!dnr || typeof dnr.updateSessionRules !== 'function') {
    return null;
  }


  const id = 9000 + (++downloadRuleSeq % 900);
  try {
    await dnr.updateSessionRules({
      removeRuleIds: [id],
      addRules: [{
        id,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: pairs },












        condition: { urlFilter: String(url).replace(/[\x00-\x1f]/g, '').slice(0, 1000).replace(/([*|^()+#!=,\\])/g, '\\$1') }
      }]
    });
    return id;
  } catch (error) {
    return null;
  }
}

async function clearDownloadHeaders(ruleId) {
  if (ruleId === null || ruleId === undefined) {
    return;
  }
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
  } catch (error) {

  }
}






let sendRefererHeaders = true;

function hotlinkHeadersFor(pageUrl, mediaUrl) {
  const headers = {};
  if (!pageUrl || !sendRefererHeaders) {
    return headers;
  }
  try {
    const page = new URL(pageUrl);
    const media = new URL(mediaUrl);
    headers.Referer = page.origin + '/';
    if (page.origin !== media.origin) {
      headers.Origin = page.origin;
    }


    if (page.pathname && page.pathname !== '/') {
      headers.Referer = page.origin + page.pathname;
    }
  } catch (error) {

  }
  return headers;
}



async function mediaHeadersFor(url, pageUrl, extra) {
  return {
    ...hotlinkHeadersFor(pageUrl, url),
    ...(await authHeadersFor(url)),
    ...(extra || {})
  };
}


if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    HOST_RULE_IDLE_MS,
    hostRefererRules,
    hostFor,
    gcHostRefererRules,
    ensureHostRule,
    clearHostRules,
    armHostRuleForTask,
    downloadHeaderPairs,
    applyDownloadHeaders,
    clearDownloadHeaders,
    hotlinkHeadersFor,
    mediaHeadersFor
  };
}

































function collectPageMediaHistory() {
  const found = [];
  const pattern = /\.(mp4|webm|m4v|mkv|mov|mp3|m4a|ogg|opus|m3u8|mpd|gif|jpe?g|png|webp|avif|ts|m2ts|ism)([?#]|$)/i;

  try {
    for (const entry of performance.getEntriesByType('resource')) {
      const name = entry && entry.name;
      const contentType = String(entry.contentType || '');
      const mediaResponse = /^(?:video|audio)\/|mpegurl|dash\+xml/i.test(contentType);
      const mediaElement = /^(?:video|audio|media)$/i.test(String(entry.initiatorType || ''));
      const mediaQuery = /[?&](?:format|type|container)=(?:m3u8|mpd|mp4|webm|mp3|m4a)(?:&|$)/i.test(name || '');
      if (name && (pattern.test(name) || mediaResponse || mediaElement || mediaQuery)) {



        found.push({ url: name, size: entry.transferSize > 0 ? entry.transferSize : null });
      }
    }
  } catch (error) {

  }

  try {
    const nodes = document.querySelectorAll(
      'video, audio, source, meta[property="og:video"], meta[property="og:video:url"], link[rel="preload"][as="video"]'
    );
    for (const node of nodes) {



      const value = node.currentSrc || node.src || node.content || node.href;
      if (value) found.push({ url: String(value), size: null });
    }
  } catch (error) {

  }

  return found;
}




function collectPageOuterHtml() {
  return document.documentElement ? document.documentElement.outerHTML : '';
}









function fetchMediaBytesInPage(url, startByte, endByte, budgetMs = 120000) {
  const PAGE_FETCH_MAX_BYTES = 128 * 1024 * 1024;
  return (async () => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller && typeof setTimeout === 'function'
      ? setTimeout(() => controller.abort(), budgetMs)
      : null;
    try {
      const headers = {};
      if (Number.isFinite(startByte) && Number.isFinite(endByte)) {
        headers.Range = `bytes=${startByte}-${endByte}`;
      }
      const response = await fetch(url, {
        credentials: 'include', headers,
        ...(controller ? { signal: controller.signal } : {})
      });
      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          retryAfter: response.headers.get('Retry-After') || null
        };
      }




      const declared = Number(response.headers.get('Content-Length'));
      if (Number.isFinite(declared) && declared > PAGE_FETCH_MAX_BYTES) {
        return {
          ok: false,
          error: `body ${declared} bytes exceeds the page fetch cap`
        };
      }
      let blob;
      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const parts = [];
        let size = 0;
        for (;;) {
          const piece = await reader.read();
          if (piece.done) {
            break;
          }
          parts.push(piece.value);
          size += piece.value.byteLength;
          if (size > PAGE_FETCH_MAX_BYTES) {
            try { await reader.cancel(); } catch (cancelError) {   }
            return {
              ok: false,
              error: `body over ${size} bytes exceeds the page fetch cap`
            };
          }
        }
        blob = new Blob(parts, { type: response.headers.get('Content-Type') || '' });
      } else {
        blob = await response.blob();
      }




      if (blob.size > PAGE_FETCH_MAX_BYTES) {
        return {
          ok: false,
          error: `body ${blob.size} bytes exceeds the page fetch cap`
        };
      }
      const base64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
      const prefix = base64.indexOf(',');
      return {
        ok: true,
        status: response.status,
        contentType: response.headers.get('Content-Type') || '',
        contentRange: response.headers.get('Content-Range') || '',
        base64: prefix >= 0 ? base64.slice(prefix + 1) : base64
      };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  })();
}





function fetchTextInPage(url, budgetMs = 120000) {
  const PAGE_TEXT_MAX_BYTES = 4 * 1024 * 1024;
  return (async () => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller && typeof setTimeout === 'function'
      ? setTimeout(() => controller.abort(), budgetMs)
      : null;
    try {
      const response = await fetch(url, {
        credentials: 'include',
        ...(controller ? { signal: controller.signal } : {})
      });
      const declared = Number(response.headers.get('Content-Length'));
      if (Number.isFinite(declared) && declared > PAGE_TEXT_MAX_BYTES) {
        if (controller) controller.abort();
        return { ok: false, status: response.status,
          error: `body ${declared} bytes exceeds the page text cap` };
      }
      if (response.body && typeof response.body.getReader === 'function' &&
          typeof TextDecoder === 'function') {
        const reader = response.body.getReader();
        const parts = [];
        let size = 0;
        for (;;) {
          const piece = await reader.read();
          if (piece.done) break;
          parts.push(piece.value);
          size += piece.value.byteLength;
          if (size > PAGE_TEXT_MAX_BYTES) {
            try { await reader.cancel(); } catch (cancelError) {   }
            return { ok: false, status: response.status,
              error: `body over ${size} bytes exceeds the page text cap` };
          }
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) {
          bytes.set(part, offset);
          offset += part.byteLength;
        }
        return {
          ok: response.ok,
          status: response.status,
          contentType: response.headers.get('Content-Type') || '',
          text: new TextDecoder().decode(bytes)
        };
      }


      const text = await response.text();
      return {
        ok: response.ok,
        status: response.status,
        contentType: response.headers.get('Content-Type') || '',
        text: text.slice(0, PAGE_TEXT_MAX_BYTES),
        truncated: text.length > PAGE_TEXT_MAX_BYTES
      };
    } catch (error) {
      return { ok: false, status: 0, error: String((error && error.message) || error) };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  })();
}




async function fetchTextInPageContext(tabId, url, budgetMs) {
  if (!Number.isFinite(tabId)) return null;
  const budget = Number.isFinite(budgetMs) && budgetMs > 0
    ? budgetMs
    : FETCH_CHUNK_TIMEOUT_MS * fetchWindowScale();
  let timer = null;
  const expiry = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), budget);
  });
  let settled = false;
  const roundTrip = Promise.resolve()
    .then(() => chrome.scripting.executeScript({
      target: { tabId },
      func: fetchTextInPage,
      args: [url, budget]
    }))
    .then((value) => { settled = true; injection = value; return value; },
      () => { settled = true; return null; });
  let injection = null;
  try {
    injection = await Promise.race([roundTrip, expiry]);
  } finally {
    clearTimeout(timer);
  }


  for (let turn = 0; turn < 8 && !settled; turn++) {
    await Promise.resolve();
  }
  if (!settled) return null;
  const result = injection && injection[0] && injection[0].result;
  if (!result || !result.ok || typeof result.text !== 'string') return null;
  return result.text;
}





function witnessMediaLoad(url) {
  return (async () => {


    let witnessProtocol = '';
    try {
      witnessProtocol = new URL(String(url || ''), document.baseURI).protocol;
    } catch (error) {
      return { ok: false, scheme: 'unparseable' };
    }
    if (witnessProtocol !== 'http:' && witnessProtocol !== 'https:') {
      return { ok: false, scheme: witnessProtocol };
    }
    const isVideo = /.(mp4|webm|m4v|mkv|mov|ts|m2ts|ism)([?#]|$)/i.test(String(url || ''));
    const probe = document.createElement(isVideo ? 'video' : 'img');
    if (isVideo) {
      probe.preload = 'auto';
      probe.muted = true;
      probe.playsInline = true;
    }
    probe.style.display = 'none';
    probe.alt = '';
    document.body.appendChild(probe);
    try {
      return await new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ ok: false, timeout: true }), 10000);
        const done = (ok) => { clearTimeout(timer); resolve({ ok }); };
        if (isVideo) {
          probe.addEventListener('loadeddata', () => done(true), { once: true });
          probe.addEventListener('error', () => done(false), { once: true });
        } else {
          probe.addEventListener('load', () => done(true), { once: true });
          probe.addEventListener('error', () => done(false), { once: true });
        }
        probe.src = String(url || '');
      });
    } finally {
      probe.remove();
    }
  })();
}

async function fetchHtmlInPageContext(tabId) {
  const injection = await chrome.scripting.executeScript({
    target: { tabId },
    func: collectPageOuterHtml
  });
  const result = injection && injection[0] && injection[0].result;
  return typeof result === 'string' && result ? result : null;
}





async function fetchBytesInPageContext(tabId, url, startByte, endByte, budgetMs) {
  if (!Number.isFinite(tabId)) return null;




  const budget = Number.isFinite(budgetMs) && budgetMs > 0
    ? budgetMs
    : FETCH_CHUNK_TIMEOUT_MS * fetchWindowScale();
  let timer = null;
  const expiry = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), budget);
  });
  let settled = false;
  let injection = null;
  let failure = null;
  const roundTrip = Promise.resolve()
    .then(() => chrome.scripting.executeScript({
      target: { tabId },
      func: fetchMediaBytesInPage,
      args: [url, startByte, endByte, budget]
    }))
    .then((value) => { settled = true; injection = value; return value; },
      (error) => { settled = true; failure = error; return null; });
  try {
    await Promise.race([roundTrip, expiry]);
  } finally {
    clearTimeout(timer);
  }



  for (let turn = 0; turn < 8 && !settled; turn++) {
    await Promise.resolve();
  }
  if (!settled) return null;
  if (failure) return null;
  if (!injection) return null;
  const result = injection && injection[0] && injection[0].result;
  if (!result) return null;
  if (!result.ok) {
    return { ok: false, status: Number.isFinite(result.status) ? result.status : 0, retryAfter: result.retryAfter || null };
  }
  let bytes = null;
  try {
    const bin = atob(String(result.base64 || ''));
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch (error) {
    bytes = null;
  }
  if (!bytes) return null;
  return {
    ok: true,
    status: Number.isFinite(result.status) ? result.status : 200,
    contentType: result.contentType || '',
    contentRange: result.contentRange || '',
    bytes
  };
}





function probeMediaHeaders(url) {
  return (async () => {
    try {
      const head = await fetch(url, { method: 'HEAD', credentials: 'include' });
      const length = head.headers.get('Content-Length');
      const type = head.headers.get('Content-Type') || '';
      if (head.ok && length && Number(length) > 0) {
        return {
          status: head.status,
          size: Number(length),
          supportsRange: head.headers.get('Accept-Ranges') === 'bytes',
          contentType: type
        };
      }
      const ranged = await fetch(url, { headers: { Range: 'bytes=0-0' }, credentials: 'include' });
      const rangedType = ranged.headers.get('Content-Type') || type;
      if (ranged.status >= 400) {
        return { status: ranged.status, size: 0, supportsRange: false, contentType: rangedType };
      }
      if (ranged.status === 206) {
        const total = (ranged.headers.get('Content-Range') || '').match(/\/(\d+)\s*$/);
        return { status: 206, size: total ? Number(total[1]) : 0, supportsRange: true, contentType: rangedType };
      }
      return { status: ranged.status, size: 0, supportsRange: false, contentType: rangedType };
    } catch (error) {
      return { status: 0, size: 0, supportsRange: false, contentType: '' };
    }
  })();
}




async function probeMediaInPage(tabId, url) {
  if (!Number.isFinite(tabId)) return null;
  let injection = null;
  try {
    injection = await chrome.scripting.executeScript({
      target: { tabId },
      func: probeMediaHeaders,
      args: [url]
    });
  } catch (error) {
    return null;
  }
  const result = injection && injection[0] && injection[0].result;
  if (!result || typeof result !== 'object') return null;
  return {
    status: Number.isFinite(result.status) ? result.status : 0,
    size: Number.isFinite(result.size) ? result.size : 0,
    supportsRange: result.supportsRange === true,
    contentType: result.contentType || ''
  };
}




async function domWitnessReload(tabId, url) {
  if (!Number.isFinite(tabId)) return null;
  let injection = null;
  try {
    injection = await chrome.scripting.executeScript({
      target: { tabId },
      func: witnessMediaLoad,
      args: [url]
    });
  } catch (error) {
    return null;
  }
  const result = injection && injection[0] && injection[0].result;
  return result && typeof result === 'object' ? result : null;
}





async function reHarvestFromOwningTab(tabId, downloadTask) {
  let injection = null;
  try {
    injection = await chrome.scripting.executeScript({
      target: { tabId },
      func: collectPageMediaHistory
    });
  } catch (error) {
    return [];
  }
  const collected = injection && injection[0] && injection[0].result;
  if (!Array.isArray(collected)) return [];
  const dead = String(downloadTask.url || '');
  const fresh = [];
  const seen = new Set();
  for (const item of collected) {
    const url = String(item && item.url || '');
    if (!/^https?:/i.test(url)) continue;


    if (url === dead || seen.has(url)) continue;
    seen.add(url);
    fresh.push({ url, size: item.size === undefined ? null : item.size, mimeType: '' });
  }





  return fresh;
}






async function mediaUrlInHtml(url) {
  const response = await fetchWithTimeout(url, {
    timeoutMs: FETCH_PAGE_TIMEOUT_MS,
    headers: await mediaHeadersFor(url, url),
    credentials: 'include'
  });
  if (!response.ok) {
    return null;
  }
  const html = decodeMediaText(await response.text());
  const base = response.url || url;
  const patterns = [
    /<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"'\s>]+)/i,
    /<meta[^>]+(?:property|name)=["'](?:og:video(?::url)?|twitter:player:stream)["'][^>]+content=["']([^"']+)/i,
    /<(?:video|source)[^>]+src=["']([^"']+)/i,
    /"(?:contentUrl|file|hls|mp4|videoUrl)"\s*:\s*"([^"]+\.(?:mp4|m3u8|mpd|webm)[^"]*)"/i
  ];
  for (const pattern of patterns) {
    const hit = html.match(pattern);
    if (!hit || !hit[1]) continue;
    try {


      const resolved = new URL(hit[1].replace(/&amp;/g, '&').replace(/\\\//g, '/'), base).href;
      if (/^https?:/i.test(resolved) && resolved !== url) {
        return resolved;
      }
    } catch (error) {

    }
  }
  return null;
}



async function mediaLinksInPage(pageUrl) {
  const response = await fetchWithTimeout(pageUrl, {
    timeoutMs: FETCH_PAGE_TIMEOUT_MS,
    headers: await authHeadersFor(pageUrl),
    credentials: 'include'
  });
  if (!response.ok) {


    console.warn('media link scan got HTTP', response.status, 'for', pageUrl);
    return [];
  }
  const html = decodeMediaText(await response.text());
  notePaywall(pageUrl, html);
  const out = [];
  const seen = new Set();
  const pattern = /(?:https?:)?\/\/[^"'\s<>\\]+?\.(?:mp4|webm|m4v|mkv|mov|m3u8|mpd|mp3|m4a|ogg|opus)(?:[?#][^"'\s<>\\]*)?/gi;
  let match;
  while ((match = pattern.exec(html)) !== null) {
    let url = match[0];
    if (url.startsWith('//')) {
      url = 'https:' + url;
    }
    const clean = url.replace(/[),;]+$/, '');
    if (seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    out.push({ url: clean, size: 0, mimeType: '' });
  }
  return out;
}




async function retryViaPageResolution(engine, downloadTask, pageOverride) {
  if (downloadTask.resolvedFromPage) {
    return false;
  }
  downloadTask.resolvedFromPage = true;




  const page = pageOverride || downloadTask.url;





  const tabId = Number.isFinite(downloadTask.tabId) ? downloadTask.tabId : null;
  let found = [];
  if (tabId != null) {
    found = await engine.reHarvestFromOwningTab(tabId, downloadTask).catch(() => []);
  }
  if (found.length === 0) {




    found = await engine.mediaLinksInPage(page).catch(() => []);
  }
  if (found.length === 0) {


    let viaScraper = null;
    if (isOnionUrl(page) && tabId != null) {
      viaScraper = await engine.videoScraper.scrapeVideoPage(page, tabId).catch(() => null);
    } else {
      viaScraper = await resolvePageToMedia(page).catch(() => null);
    }
    if (!viaScraper || !viaScraper.url) {
      return false;
    }
    found.push({ url: viaScraper.url, size: 0 });
  }



  const candidates = found.filter(entry => !isImageMedia(entry));
  const best = pickBestCandidate(candidates);
  const progressive = candidates.filter(entry =>
    !isManifestMedia(entry) && !PREVIEW_URL_PATTERN.test(entry.url || ''));
  const target = (best && SEXCOM_MASTER_URL.test(best.url || '') && progressive.length > 0)
    ? progressive[0].url
    : (best || {}).url;
  if (!target) {
    return false;
  }
  if (String(target || '') === String(downloadTask.url || '')) {
    return false;
  }
  const key = normalizeMediaUrl(target);
  if (key) {
    await forgetDownloadKey(key);
  }
  const fromOwnerPage = String(page) !== String(downloadTask.pageUrl || downloadTask.url);
  await engine.addToQueue({
    url: target,
    filename: filenameFromUrl(target),


    title: fromOwnerPage
      ? (slugTitleFromUrl(page) || downloadTask.title || null)
      : (downloadTask.title || null),
    pageUrl: page,
    force: true
  });
  await engine.updateDownloadIgnoreMissing(downloadTask.id, {
    status: 'skipped',
    skipReason: 'resolved-to-media',
    savedPath: null
  });
  recordRunOutcome(downloadTask.pageUrl, downloadTask.canonicalKey, 'skipped', 'resolved-to-media', downloadTask.url);
  noteRunSettled(downloadTask.pageUrl);
  safeSendMessage({
    action: 'downloadProgress',
    downloadId: downloadTask.id,
    progress: 0,
    label: 'resolved to media, re-queued'
  });
  return true;
}


if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    collectPageMediaHistory,
    collectPageOuterHtml,
    fetchMediaBytesInPage,
    fetchTextInPage,
    witnessMediaLoad,
    fetchHtmlInPageContext,
    fetchBytesInPageContext,
    fetchTextInPageContext,
    domWitnessReload,
    reHarvestFromOwningTab,
    mediaLinksInPage,
    retryViaPageResolution
  };
}





















const SITE_AUTH_MAX = 12;





const SITE_AUTH_COOKIE_TTL_MS = 10 * 60 * 1000;



const SITE_AUTH_HEADER_TTL_MS = 60 * 60 * 1000;
const lastAuthHeader = new Map();

async function getSiteAuthMap() {
  const { siteAuth } = await chrome.storage.local.get('siteAuth');
  return siteAuth && typeof siteAuth === 'object' ? siteAuth : {};
}

async function saveSiteAuth(origin, patch) {
  const map = await getSiteAuthMap();
  map[origin] = { ...(map[origin] || {}), ...patch, capturedAt: Date.now() };
  const origins = Object.keys(map);
  if (origins.length > SITE_AUTH_MAX) {
    origins.sort((a, b) => (map[a].capturedAt || 0) - (map[b].capturedAt || 0));
    for (const stale of origins.slice(0, origins.length - SITE_AUTH_MAX)) {
      delete map[stale];
    }
  }
  await chrome.storage.local.set({ siteAuth: map });
}






async function getAllCookies(query, firstPartyDomain) {
  try {
    return (await chrome.cookies.getAll(query)) || [];
  } catch (error) {
    if (!firstPartyDomain || query.firstPartyDomain) throw error;
    return (await chrome.cookies.getAll({ ...query, firstPartyDomain })) || [];
  }
}

function sessionCookieRecord(cookie, targetUrl) {
  if (typeof scopedCookieRecord === 'function') {
    return scopedCookieRecord(cookie, '', targetUrl);
  }
  let domain = String(cookie.domain || '');
  if (!domain) {
    try { domain = new URL(targetUrl).hostname; } catch (error) {   }
  }
  return {
    name: String(cookie.name), value: String(cookie.value == null ? '' : cookie.value),
    domain, path: String(cookie.path || '/'), secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly),
    hostOnly: cookie.hostOnly === undefined ? !domain.startsWith('.') : Boolean(cookie.hostOnly),
    storeId: String(cookie.storeId || ''),
    sameSite: cookie.sameSite,
    expirationDate: cookie.expirationDate,
    partitionKey: cookie.partitionKey
  };
}

function sessionCookieMatches(record, url) {
  try {
    const target = new URL(url);
    const host = target.hostname.toLowerCase().replace(/\.$/, '');
    const rawDomain = String(record.domain || '').toLowerCase();
    const domain = rawDomain.replace(/^\./, '').replace(/\.$/, '');
    if (!host || !domain) return false;
    const hostOnly = record.hostOnly === undefined ? !rawDomain.startsWith('.') : Boolean(record.hostOnly);
    if (hostOnly ? host !== domain : host !== domain && !host.endsWith(`.${domain}`)) return false;
    const requestPath = target.pathname || '/';
    const cookiePath = String(record.path || '/');
    if (!requestPath.startsWith(cookiePath)) return false;
    if (!cookiePath.endsWith('/') && requestPath.length > cookiePath.length &&
        requestPath[cookiePath.length] !== '/') return false;
    if (record.secure && target.protocol !== 'https:') return false;
    if (record.expirationDate !== undefined && Number(record.expirationDate) <= Date.now() / 1000) return false;
    return true;
  } catch (error) {
    return false;
  }
}

function sessionCookieHeader(entry, url) {
  if (Array.isArray(entry.cookieRecords) && entry.cookieRecords.length) {
    const pairs = [];
    const seen = new Set();
    for (const record of entry.cookieRecords) {
      if (!record || !record.name || !sessionCookieMatches(record, url)) continue;
      const key = JSON.stringify([record.name, record.value, record.domain,
        record.path, record.partitionKey || null]);
      if (seen.has(key)) continue;
      seen.add(key);
      pairs.push(`${record.name}=${record.value == null ? '' : record.value}`);
      if (pairs.length >= 40) break;
    }
    return pairs.length ? pairs.join('; ') : null;
  }
  return entry.cookieHeader || null;
}

async function captureSiteAuth(url, pageUrl) {
  try {
    const target = new URL(url);

    let topLevelHost = target.hostname;
    try {
      const page = pageUrl ? new URL(pageUrl) : null;
      if (page && page.hostname) topLevelHost = page.hostname;
    } catch (error) {

    }
    const cookies = [];
    const seen = new Set();
    const addCookies = (list) => {
      for (const cookie of list || []) {
        if (!cookie || !cookie.name) continue;




        const key = `${cookie.name}|${cookie.value}|${cookie.partitionKey ? JSON.stringify(cookie.partitionKey) : ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        cookies.push(cookie);
      }
    };
    addCookies(await getAllCookies({ url }, topLevelHost));



    try {
      const stores = await chrome.cookies.getAllCookieStores();
      for (const store of stores || []) {
        if (!store || !store.id) continue;
        addCookies(await getAllCookies({ url, storeId: store.id }, topLevelHost));
      }
    } catch (error) {


    }
    if (!cookies || cookies.length === 0) {
      return;
    }
    const jar = typeof mediaCookieJarFor === 'function'
      ? await mediaCookieJarFor(url, pageUrl)
      : null;
    const records = jar ? jar.records : cookies.map(cookie => sessionCookieRecord(cookie, url));
    const legacy = jar ? jar.cookies : cookies.reduce((out, cookie) => {
      if (!Object.prototype.hasOwnProperty.call(out, cookie.name)) out[cookie.name] = cookie.value;
      return out;
    }, {});
    await saveSiteAuth(target.origin, {
      cookieHeader: Object.entries(legacy).map(([name, value]) => `${name}=${value}`).join('; '),
      cookieRecords: records
    });


    await resumeAwaitingSessionTasks(target.origin);
  } catch (error) {
    console.warn('Site auth capture failed:', error.message);
  }
}








function urlSignatureExpired(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }

  const validTo = parsed.searchParams.get('validto');
  if (validTo && /^\d+$/.test(validTo)) {
    return signatureIsPast(Number(validTo));
  }



  const match = parsed.pathname.match(/(?:^|[/,])end=(\d+)(?=[/?#]|$)/);
  if (match) {
    return signatureIsPast(Number(match[1]));
  }
  return false;
}



function signatureIsPast(value) {
  const millis = value > 1e12 ? value : value * 1000;
  return millis < Date.now();
}


















async function probeSessionGatedHost(downloadTask) {
  let origin = null;
  try { origin = new URL(downloadTask.url).origin; } catch (error) { return null; }
  const siteAuth = await getSiteAuthMap();
  const entry = origin && siteAuth[origin];
  if (!entry) {
    return null;
  }
  if (Date.now() - (entry.capturedAt || 0) >= SITE_AUTH_COOKIE_TTL_MS) {
    await captureSiteAuth(downloadTask.url).catch(() => {});
  }
  try {
    const response = await fetchWithTimeout(downloadTask.url, {
      method: 'HEAD',
      credentials: 'include',






      headers: await mediaHeadersFor(downloadTask.url, downloadTask.pageUrl),
      timeoutMs: 15000
    });
    if (response.status === 401 || response.status === 403) {
      return 'awaiting-session';
    }
  } catch (error) {

    return null;
  }
  return null;
}











let sessionResumeDraining = false;
let sessionResumeDeferred = new Set();
async function resumeAwaitingSessionTasks(origin) {
  if (sessionResumeDraining) {
    sessionResumeDeferred.add(origin);
    return;
  }
  sessionResumeDraining = true;
  try {
    const resumed = [];
    for (const task of [...downloadEngine.downloadQueue.items]) {
      if (task.status !== 'awaiting-session') continue;
      let taskOrigin = null;
      try { taskOrigin = new URL(task.url).origin; } catch (error) { continue; }
      if (taskOrigin !== origin) continue;
      task.status = 'pending';
      task.reason = null;



      task.linkExpired = false;
      resumed.push(task);
    }
    for (const task of resumed) {
      await downloadEngine.updateDownloadIgnoreMissing(task.id, { status: 'pending', reason: null }).catch(() => {});
    }
    Promise.resolve(downloadEngine.processQueue()).catch(() => {});
  } catch (error) {


  } finally {
    sessionResumeDraining = false;
    if (sessionResumeDeferred.size > 0) {
      const deferred = sessionResumeDeferred;
      sessionResumeDeferred = new Set();



      setTimeout(() => {
        for (const deferredOrigin of deferred) {
          Promise.resolve(resumeAwaitingSessionTasks(deferredOrigin)).catch(() => {});
        }
      }, 0);
    }
  }
}

async function authHeadersFor(url) {
  try {
    const map = await getSiteAuthMap();
    const origin = new URL(url).origin;
    const exact = map[origin];
    let cookieEntry = exact;



    if (!cookieEntry || (Array.isArray(cookieEntry.cookieRecords) &&
        cookieEntry.cookieRecords.length && !sessionCookieHeader(cookieEntry, url))) {
      cookieEntry = Object.values(map).find(candidate => candidate !== exact &&
        Array.isArray(candidate.cookieRecords) && candidate.cookieRecords.length &&
        sessionCookieHeader(candidate, url));
    }
    const entry = exact || cookieEntry;
    if (!entry) {
      return {};
    }
    const headers = {};
    if (cookieEntry && Date.now() - (cookieEntry.capturedAt || 0) < SITE_AUTH_COOKIE_TTL_MS) {
      const cookie = sessionCookieHeader(cookieEntry, url);
      if (cookie) headers.Cookie = cookie;
    }
    if (exact && exact.authHeader &&
        Date.now() - (exact.capturedAt || 0) < SITE_AUTH_HEADER_TTL_MS) {


      const at = exact.authHeader.indexOf(':');
      if (at > 0) {
        const name = exact.authHeader.slice(0, at).trim();
        if (name) {
          headers[name] = exact.authHeader.slice(at + 1).trim();
        }
      }
    }
    return headers;
  } catch (error) {
    return {};
  }
}


if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    SITE_AUTH_MAX,
    SITE_AUTH_COOKIE_TTL_MS,
    SITE_AUTH_HEADER_TTL_MS,
    lastAuthHeader,
    getSiteAuthMap,
    saveSiteAuth,
    captureSiteAuth,
    authHeadersFor,
    probeSessionGatedHost,
    resumeAwaitingSessionTasks,
    urlSignatureExpired
  };
}













if (typeof globalThis.chrome === 'undefined' && typeof globalThis.browser !== 'undefined') {
  globalThis.chrome = globalThis.browser;
}

















const PAYWALL_SCHEMA_PATTERNS = [
  /"isAccessibleForFree"\s*:\s*(?:false|"False")/i,
  /"type"\s*:\s*"Paywall"/i,
  /"hasPart"\s*:\s*\{[^}]*"isAccessibleForFree"\s*:\s*false/i
];

const PAYWALL_META_PATTERNS = [
  /<meta[^>]+(?:property|name)=["'](?:article:)?isAccessibleForFree["'][^>]+content=["']\s*false/i,
  /<meta[^>]+(?:property|name)=["'](?:og:)?paywall["'][^>]+content=["']\s*(?:true|1)["']/i,
  /<meta[^>]+name=["'](?:subscriber|premium|paid)["']/i
];

const PAYWALL_CLASS_PATTERNS = [
  /class=["'][^"']*\b(?:paywall|paywall-content|subscriber-only|premium-content|members-only)\b/i
];


const PREVIEW_CONFIG_PATTERNS = [
  /"isPreview"\s*:\s*true/i,
  /"preview"\s*:\s*true/i,
  /"access"\s*:\s*"(?:preview|teaser|trailer)"/i
];






const LD_JSON_BLOCKS = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;


const PLAYER_CONFIG_GLOBALS =
  /\b(?:window\.)?(?:[A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)?\s*=\s*(\{[\s\S]*?\})\s*;?\s*(?:<\/script>|$)/g;

function scriptSignalText(raw) {
  const parts = [];
  let match;
  LD_JSON_BLOCKS.lastIndex = 0;
  while ((match = LD_JSON_BLOCKS.exec(raw)) !== null) {
    parts.push(match[1]);
  }
  PLAYER_CONFIG_GLOBALS.lastIndex = 0;


  while ((match = PLAYER_CONFIG_GLOBALS.exec(raw)) !== null && parts.join('').length < 200000) {
    parts.push(match[1].slice(0, 20000));
  }
  return parts.join('\n');
}

function paywallSignals(html) {
  const raw = String(html || '');





  const markup = raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ');




  const scriptText = scriptSignalText(raw) + '\n' + raw;



  const reasons = [];
  if (PAYWALL_SCHEMA_PATTERNS.some((re) => re.test(scriptText))) reasons.push('schema');
  if (markup.length >= 10) {
    if (PAYWALL_META_PATTERNS.some((re) => re.test(markup))) reasons.push('meta');
    if (PAYWALL_CLASS_PATTERNS.some((re) => re.test(markup))) reasons.push('markup');
  }
  const preview = PREVIEW_CONFIG_PATTERNS.some((re) => re.test(scriptText));
  if (preview) reasons.push('preview-config');
  return { paywalled: reasons.length > 0, preview, reasons };
}



const PREVIEW_SIZE_RATIO = 0.5;
const PREVIEW_MIN_SECONDS = 90;

function looksLikePreview({ paywalled, bytes, claimedBytes, seconds }) {
  if (!paywalled) return false;
  if (Number.isFinite(seconds) && seconds > 0 && seconds < PREVIEW_MIN_SECONDS) return true;
  if (Number.isFinite(claimedBytes) && claimedBytes > 0 && Number.isFinite(bytes) &&
      bytes < claimedBytes * PREVIEW_SIZE_RATIO) {
    return true;
  }
  return false;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { paywallSignals, looksLikePreview, PREVIEW_SIZE_RATIO, PREVIEW_MIN_SECONDS };
}








const SBOX = new Uint8Array([
  0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
  0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
  0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
  0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
  0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
  0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
  0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
  0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
  0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
  0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
  0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
  0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
  0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
  0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
  0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
  0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16
]);
const INV_SBOX = new Uint8Array(256);
for (let i = 0; i < 256; i++) INV_SBOX[SBOX[i]] = i;

const RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

function aesExpandKey(key) {
  if (key.length !== 16) throw new Error('AES-128 needs a 16-byte key');
  const w = new Uint8Array(176);
  w.set(key);
  for (let i = 16, r = 0; i < 176; i += 4) {
    let t = w.subarray(i - 4, i);
    if (i % 16 === 0) {
      t = Uint8Array.from([SBOX[t[1]] ^ RCON[r++], SBOX[t[2]], SBOX[t[3]], SBOX[t[0]]]);
    }
    for (let j = 0; j < 4; j++) w[i + j] = w[i - 16 + j] ^ t[j];
  }
  return w;
}

function mul(a, b) {
  let p = 0;
  for (let i = 0; i < 8; i++) {
    if (b & 1) p ^= a;
    const hi = a & 0x80;
    a = (a << 1) & 0xff;
    if (hi) a ^= 0x1b;
    b >>= 1;
  }
  return p;
}

function shiftRows(s, inverse) {
  const out = new Uint8Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      const from = inverse ? (c - r + 4) % 4 : (c + r) % 4;
      out[c * 4 + r] = s[from * 4 + r];
    }
  }
  return out;
}

function mixColumns(s, inverse) {
  const m = inverse ? [14, 11, 13, 9] : [2, 3, 1, 1];
  const out = new Uint8Array(16);
  for (let c = 0; c < 4; c++) {
    const col = s.subarray(c * 4, c * 4 + 4);
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] = mul(col[0], m[(4 - r) % 4]) ^ mul(col[1], m[(5 - r) % 4]) ^
        mul(col[2], m[(6 - r) % 4]) ^ mul(col[3], m[(7 - r) % 4]);
    }
  }
  return out;
}

function addRoundKey(s, w, round) {
  for (let i = 0; i < 16; i++) s[i] ^= w[round * 16 + i];
}

function aesEncryptBlock(w, block) {
  const s = Uint8Array.from(block);
  addRoundKey(s, w, 0);
  for (let round = 1; round < 10; round++) {
    for (let i = 0; i < 16; i++) s[i] = SBOX[s[i]];
    s.set(shiftRows(s, false));
    s.set(mixColumns(s, false));
    addRoundKey(s, w, round);
  }
  for (let i = 0; i < 16; i++) s[i] = SBOX[s[i]];
  s.set(shiftRows(s, false));
  addRoundKey(s, w, 10);
  return s;
}

function aesDecryptBlock(w, block) {
  const s = Uint8Array.from(block);
  addRoundKey(s, w, 10);
  for (let round = 9; round > 0; round--) {
    s.set(shiftRows(s, true));
    for (let i = 0; i < 16; i++) s[i] = INV_SBOX[s[i]];
    addRoundKey(s, w, round);
    s.set(mixColumns(s, true));
  }
  s.set(shiftRows(s, true));
  for (let i = 0; i < 16; i++) s[i] = INV_SBOX[s[i]];
  addRoundKey(s, w, 0);
  return s;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { aesExpandKey, aesEncryptBlock, aesDecryptBlock };
}
















const AES = (typeof module !== 'undefined' && module.exports)
  ? require('./aes-ecb.js')
  : { aesExpandKey, aesEncryptBlock, aesDecryptBlock };

const WV_STREAMING = 1;
const WV_LICENSE = 2;



const LICENSE_REQUEST = 1;



function varint(value) {
  const out = [];
  let v = value >>> 0;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Uint8Array.from(out);
}

function tag(field, wire) {
  return varint((field << 3) | wire);
}

function encBytes(field, payload) {
  return concat(tag(field, 2), varint(payload.length), payload);
}

function encInt(field, value) {
  return concat(tag(field, 0), varint(value));
}

function concat(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}


function decodeMessage(buf) {
  const fields = {};
  let at = 0;
  while (at < buf.length) {
    let [key, next] = readVarint(buf, at);
    if (next === null) break;
    at = next;
    const field = key >>> 3;
    const wire = key & 7;
    if (wire === 0) {
      const [value, after] = readVarint(buf, at);
      if (after === null) break;
      at = after;
      (fields[field] = fields[field] || []).push(value);
    } else if (wire === 2) {
      const [len, after] = readVarint(buf, at);
      if (after === null || after + len > buf.length) break;
      at = after;
      (fields[field] = fields[field] || []).push(buf.subarray(at, at + len));
      at += len;
    } else if (wire === 5) {
      at += 4;
    } else if (wire === 1) {
      at += 8;
    } else {
      break;
    }
  }
  return fields;
}

function readVarint(buf, at) {
  let value = 0;
  let shift = 0;
  let pos = at;
  while (pos < buf.length) {
    const byte = buf[pos++];
    value += (byte & 0x7f) * Math.pow(2, shift);
    if (!(byte & 0x80)) return [value, pos];
    shift += 7;
    if (shift > 56) break;
  }
  return [0, null];
}

function first(buf, field) {
  const list = decodeMessage(buf)[field];
  return list && list.length ? list[0] : null;
}

function firstBytes(buf, field) {
  const value = first(buf, field);
  return value instanceof Uint8Array ? value : new Uint8Array(0);
}

function firstInt(buf, field) {
  const value = first(buf, field);
  return typeof value === 'number' ? value : 0;
}



function parseDevice(raw) {
  const bytes = new Uint8Array(raw);
  if (bytes.length < 8 || bytes[0] !== 0x57 || bytes[1] !== 0x56 || bytes[2] !== 0x44) {
    throw new Error('not a WVD device file');
  }
  const version = bytes[3];
  if (version !== 1 && version !== 2) {
    throw new Error(`unsupported WVD version ${version}`);
  }
  let at = 7;
  const keyLen = (bytes[at] << 8) | bytes[at + 1];
  at += 2;
  const der = bytes.slice(at, at + keyLen);
  at += keyLen;
  const clientLen = (bytes[at] << 8) | bytes[at + 1];
  at += 2;
  const clientId = bytes.slice(at, at + clientLen);
  return { type: bytes[4], level: bytes[5], der, clientId };
}


const RSA_ALGORITHM_ID = Uint8Array.from([
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00
]);

function derLength(length) {
  if (length < 0x80) return Uint8Array.from([length]);
  const bytes = [];
  let v = length;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v >>>= 8;
  }
  return Uint8Array.from([0x80 | bytes.length, ...bytes]);
}

function pkcs1ToPkcs8(pkcs1) {
  const version = Uint8Array.from([0x02, 0x01, 0x00]);
  const privateKey = concat(Uint8Array.from([0x04]), derLength(pkcs1.length), pkcs1);
  const body = concat(version, RSA_ALGORITHM_ID, privateKey);
  return concat(Uint8Array.from([0x30]), derLength(body.length), body);
}

async function importDeviceKeys(der) {
  const pkcs8 = pkcs1ToPkcs8(der);
  const unwrap = await crypto.subtle.importKey(
    'pkcs8', pkcs8, { name: 'RSA-OAEP', hash: 'SHA-1' }, false, ['decrypt']);
  const signer = await crypto.subtle.importKey(
    'pkcs8', pkcs8, { name: 'RSA-PSS', hash: 'SHA-1' }, false, ['sign']);
  return { unwrap, signer };
}



function contextFor(message, label, bits) {
  const tail = new Uint8Array(4);
  new DataView(tail.buffer).setUint32(0, bits, false);
  return concat(ascii(label), Uint8Array.from([0]), message, tail);
}

function ascii(text) {
  return Uint8Array.from([...text].map((c) => c.charCodeAt(0) & 0xff));
}

async function buildChallenge(device, psshData, keys, requestId) {
  const nowSec = Math.floor(Date.now() / 1000);
  const nonce = Math.floor(Math.random() * 0x7ffffffe) + 1;

  const psshBlock = concat(
    encBytes(1, psshData),
    encInt(2, WV_STREAMING),
    encBytes(3, requestId));
  const contentId = encBytes(1, psshBlock);

  const clientIdBlock = encBytes(1, device.clientId);


  const request = concat(
    contentId,
    encInt(2, 1),
    encInt(3, nowSec),
    encInt(4, 1),
    encInt(5, nonce),
    encBytes(6, clientIdBlock));

  const encContext = contextFor(request, 'ENCRYPTION', 128);
  const macContext = contextFor(request, 'AUTHENTICATION', 512);

  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: 'RSA-PSS', saltLength: 20 }, keys.signer, request));

  const signed = concat(
    encInt(1, LICENSE_REQUEST),
    encBytes(2, request),
    encBytes(3, signature));

  return { body: signed, encContext, macContext, requestId };
}



function blockEncrypt(schedule, block) {
  return AES.aesEncryptBlock(schedule, block);
}

function dbl(block) {
  const out = new Uint8Array(16);
  let carry = 0;
  for (let i = 15; i >= 0; i--) {
    out[i] = ((block[i] << 1) | carry) & 0xff;
    carry = block[i] >> 7;
  }
  if (carry) out[15] ^= 0x87;
  return out;
}

async function cmac(key, data) {
  const schedule = AES.aesExpandKey(key);
  const zero = new Uint8Array(16);
  const k1 = dbl(blockEncrypt(schedule, zero));
  const k2 = dbl(k1);

  const blocks = Math.max(1, Math.ceil(data.length / 16));
  const lastComplete = data.length % 16 === 0 && data.length > 0;
  let state = new Uint8Array(16);
  for (let i = 0; i < blocks; i++) {
    const block = new Uint8Array(16);
    const start = i * 16;
    const slice = data.subarray(start, Math.min(start + 16, data.length));
    block.set(slice);
    if (i === blocks - 1) {
      if (lastComplete) {
        for (let j = 0; j < 16; j++) block[j] ^= k1[j];
      } else {
        block[slice.length] = 0x80;
        for (let j = 0; j < 16; j++) block[j] ^= k2[j];
      }
    }
    for (let j = 0; j < 16; j++) state[j] ^= block[j];
    state = blockEncrypt(schedule, state);
  }
  return state;
}

async function deriveKeys(encContext, macContext, sessionKey) {
  const one = Uint8Array.from([1]);
  const two = Uint8Array.from([2]);
  const encKey = await cmac(sessionKey, concat(one, encContext));
  const macKey = concat(
    await cmac(sessionKey, concat(one, macContext)),
    await cmac(sessionKey, concat(two, macContext)));
  return { encKey, macKey };
}

async function hmacSha256(key, ...parts) {
  const imported = await crypto.subtle.importKey(
    'raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const data = concat(...parts);
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, data));
}

function equal(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}





async function unwrapKey(encKey, wrapped) {
  if (wrapped.length < 32 || wrapped.length % 16 !== 0) {
    throw new Error('wrapped key length is not a multiple of 16');
  }
  const schedule = AES.aesExpandKey(encKey);
  const plain = new Uint8Array(wrapped.length - 16);
  for (let at = 0; at + 16 <= plain.length; at += 16) {
    plain.set(AES.aesDecryptBlock(schedule, wrapped.subarray(at, at + 16)), at);
  }
  return plain;
}

async function parseLicense(licenseBytes, keys, encContext, macContext, requestId) {
  const signed = decodeMessage(licenseBytes);
  if (firstInt(licenseBytes, 1) !== WV_LICENSE) {
    throw new Error('licence response is not a LICENSE message');
  }
  const payload = firstBytes(licenseBytes, 2);
  const signature = firstBytes(licenseBytes, 3);
  const wrappedSession = firstBytes(licenseBytes, 4);
  const signedBody = firstBytes(licenseBytes, 5);

  let sessionKey;
  try {
    sessionKey = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'RSA-OAEP', hash: 'SHA-1' }, keys.unwrap, wrappedSession));
  } catch (e) {


    console.log('DBG wrapped', wrappedSession.length,
      'payload', payload.length, 'sig', signature.length);
    throw e;
  }

  const { encKey, macKey } = await deriveKeys(encContext, macContext, sessionKey);

  const expected = await hmacSha256(macKey, signedBody, payload);
  if (!equal(expected, signature)) {
    throw new Error('licence signature mismatch');
  }

  const echoed = firstBytes(firstBytes(payload, 1), 3) || new Uint8Array(0);
  if (requestId && echoed.length && !equal(echoed, requestId)) {
    throw new Error('licence request_id does not match this challenge');
  }

  const out = [];
  for (const container of decodeMessage(payload)[3] || []) {
    const kid = firstBytes(container, 1);
    const type = firstInt(container, 4);
    const raw = firstBytes(container, 3);
    if (!raw.length) continue;
    out.push({
      type: { 1: 'SIGNING', 2: 'CONTENT', 3: 'KEY_CONTROL', 4: 'OPERATOR_SESSION',
        5: 'ENTITLEMENT', 6: 'OEM_CONTENT' }[type] || String(type),
      kid: toHex(kid),
      key: toHex(await unwrapKey(encKey, raw))
    });
  }
  void signed;
  return out;
}

function toHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomRequestId(deviceType) {
  const id = new Uint8Array(16);
  crypto.getRandomValues(id);
  if (deviceType === 2) {
    const counter = new Uint8Array(8);
    return ascii(toHex(concat(id.subarray(0, 4), new Uint8Array(4), counter)).toUpperCase());
  }
  return id;
}

async function licenseKeys({ deviceBlob, psshBase64, licenseUrl, headers }) {
  const raw = typeof deviceBlob === 'string' ? base64ToBytes(deviceBlob) : deviceBlob;
  const device = parseDevice(raw);
  const keys = await importDeviceKeys(device.der);
  const pssh = base64ToBytes(psshBase64);
  const requestId = randomRequestId(device.type);
  const challenge = await buildChallenge(device, pssh, keys, requestId);
  return {
    challenge,
    requestId,
    parse: (licenseBytes) => parseLicense(
      licenseBytes, keys, challenge.encContext, challenge.macContext, requestId),
    licenseUrl,
    headers
  };
}

function base64ToBytes(value) {
  const bin = atob(String(value || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    parseDevice, pkcs1ToPkcs8, buildChallenge, parseLicense, licenseKeys,
    decodeMessage, encBytes, encInt, cmac, deriveKeys, toHex, bytesToBase64, base64ToBytes,
    importDeviceKeys, contextFor, randomRequestId
  };
}














const hubClientHosts = (typeof module !== 'undefined' && module.exports)
  ? require('./host-normalizer.js')
  : { hostFromUrl };

const HUB_DEFAULT_URL = 'http://127.0.0.1:18789';







const HUB_CANDIDATE_PORTS = [18789, 18790, 18791, 18792, 18793, 18794, 18795, 18821];
const HUB_PROBE_TIMEOUT_MS = 1500;
const HUB_SESSION_TTL_MS = 60000;

const HUB_EVENT_MIN_RETRY_MS = 5000;
const HUB_EVENT_MAX_RETRY_MS = 60000;
const HUB_WARN_MIN_INTERVAL_MS = 60000;


const HUB_PAIR_COOLDOWN_MS = 65000;


function hubTimeoutSignal() {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(HUB_PROBE_TIMEOUT_MS);
  }
  const controller = new AbortController();
  setTimeout(() => controller.abort(), HUB_PROBE_TIMEOUT_MS);
  return controller.signal;
}




async function readHubJson(response) {
  const type = String(response.headers.get('content-type') || '').toLowerCase();
  if (!type.includes('application/json')) {
    throw new Error(`not a hub (content-type ${type || 'missing'})`);
  }
  return response.json().catch(() => null);
}

function hubLoopbackCandidates(configured) {
  const host = hubClientHosts.hostFromUrl(configured);
  if (!host) {
    return [];
  }
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {

    return [];
  }
  return HUB_CANDIDATE_PORTS.map((port) => `http://127.0.0.1:${port}`);
}

function hubCandidates(settings) {
  const configured = String(settings.hubUrl || HUB_DEFAULT_URL).replace(/\/+$/, '');
  const urls = [configured];
  for (const url of hubLoopbackCandidates(configured)) {
    if (!urls.includes(url)) urls.push(url);
  }
  return urls;
}

async function hubTokenFromPair(hubUrl) {









  const { hubNonce } = await chrome.storage.local.get(['hubNonce']);
  const nonce = String(hubNonce || '').trim();



  const pairUrl = nonce
    ? `${hubUrl}/pair?nonce=${encodeURIComponent(nonce)}`
    : `${hubUrl}/pair`;
  const probe = await fetch(pairUrl, {
    method: 'POST',
    signal: hubTimeoutSignal()
  });
  const probeBody = await readHubJson(probe);
  if (probe.status === 200) {
    if (!probeBody || !probeBody.token) {
      throw new Error('hub pairing returned no token');
    }
    return probeBody.token;
  }



  throw new Error(probe.status === 403 && probeBody && probeBody.code === 'bad-nonce'
    ? 'pairing nonce rejected — read the current nonce from the hub tray tooltip and re-enter it in options'
    : `pairing refused (HTTP ${probe.status}${probeBody && probeBody.code ? ` ${probeBody.code}` : ''})`);
}

async function hubHealth(hubUrl, token) {
  const response = await fetch(`${hubUrl}/health`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    signal: hubTimeoutSignal()
  });
  if (!response.ok) return null;
  const health = await readHubJson(response);
  if (!health || health.status !== 'ok') return null;
  return health;
}



async function hubAuthenticate(hubUrl, settings) {
  const token = settings.hubToken || null;
  if (token) {
    const health = await hubHealth(hubUrl, token);
    if (health) {
      return { hubUrl, token, version: health.version || null };
    }


  }




  if (Date.now() < hubPairCooldownUntil) {
    throw new Error('pairing rate-limited; cooling down before another handshake');
  }
  const fresh = await hubTokenFromPair(hubUrl);
  const health = await hubHealth(hubUrl, fresh);
  if (!health) {
    throw new Error('paired, but /health rejected the new token');
  }
  await chrome.storage.local.set({ hubToken: fresh });
  return { hubUrl, token: fresh, version: health.version || null };
}

let hubSessionCache = null;
let hubPairCooldownUntil = 0;





let hubLastFailures = [];

function hubFailureSummary() {
  if (hubLastFailures.length === 0) return null;
  return hubLastFailures.map((entry) => `${entry.hubUrl}: ${entry.reason}`).join('; ');
}



function forgetHubSession() {
  hubSessionCache = null;
}

async function hubSession(settings, options) {
  if (!settings || !settings.useHub) {
    return null;
  }
  const refresh = Boolean(options && options.refresh);
  const configured = String(settings.hubUrl || HUB_DEFAULT_URL).replace(/\/+$/, '');
  if (!refresh && hubSessionCache
      && hubSessionCache.hubUrl === configured
      && Date.now() - hubSessionCache.at < HUB_SESSION_TTL_MS) {
    return hubSessionCache;
  }

  const failures = [];
  for (const hubUrl of hubCandidates(settings)) {
    let session = null;
    try {
      session = await hubAuthenticate(hubUrl, settings);
    } catch (error) {
      const reason = String((error && error.message) || error);
      failures.push({ hubUrl, reason });

      if (/pairing refused \(HTTP 429|rate-limited/i.test(reason)) {
        hubPairCooldownUntil = Date.now() + HUB_PAIR_COOLDOWN_MS;
      }
      session = null;
    }
    if (!session) continue;
    if (hubUrl !== configured) {


      await chrome.storage.local.set({ hubUrl });
      console.warn(`Hub found at ${hubUrl}; saved it as the hub URL`);
    }
    hubLastFailures = [];
    hubPairCooldownUntil = 0;
    hubSessionCache = Object.assign({ at: Date.now() }, session);
    return hubSessionCache;
  }
  hubLastFailures = failures;
  forgetHubSession();
  return null;
}









let hubEventSource = null;
let hubEventRetryTimer = null;
let hubEventRetryDelay = HUB_EVENT_MIN_RETRY_MS;
let hubEventWarnedAt = 0;
let hubEventHandlers = {};

function hubCloseEvents() {
  if (hubEventRetryTimer) {
    clearTimeout(hubEventRetryTimer);
    hubEventRetryTimer = null;
  }
  if (hubEventSource) {
    hubEventSource.close();
    hubEventSource = null;
  }
}

function hubScheduleEventRetry() {
  if (hubEventRetryTimer) return;
  const delay = hubEventRetryDelay;
  hubEventRetryDelay = Math.min(hubEventRetryDelay * 2, HUB_EVENT_MAX_RETRY_MS);
  hubEventRetryTimer = setTimeout(() => {
    hubEventRetryTimer = null;
    hubConnectEvents().catch(() => {});
  }, delay);
}

async function hubEventTicket(session) {
  const send = typeof fetchWithTimeout === 'function' ? fetchWithTimeout : fetch;
  const response = await send(`${session.hubUrl}/events-ticket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${session.token}` }
  });


  if (response.status === 404 || response.status === 405) return '';
  if (!response.ok) {
    throw new Error(`hub ticket mint failed: HTTP ${response.status}`);
  }
  const body = await response.json().catch(() => null);
  if (!body || !body.ticket) {
    throw new Error('hub ticket mint returned no ticket');
  }
  return String(body.ticket);
}

async function hubConnectEvents(handlers) {
  if (handlers) {
    hubEventHandlers = handlers;
  }
  hubCloseEvents();
  const settings = await chrome.storage.local.get(['useHub', 'hubUrl', 'hubToken']);
  if (!settings.useHub) return null;

  const session = await hubSession(settings);
  if (!session) {
    const summary = hubFailureSummary();



    const now = Date.now();
    if (now - hubEventWarnedAt >= HUB_WARN_MIN_INTERVAL_MS) {
      hubEventWarnedAt = now;
      console.warn(
        `Hub event stream not opened at ${settings.hubUrl || HUB_DEFAULT_URL}`
        + `${summary ? ` (${summary})` : ' (no candidate answered)'}`
        + '; retrying in the background'
      );
    }
    hubScheduleEventRetry();
    return null;
  }

  try {
    const ticket = await hubEventTicket(session);
    const credential = ticket
      ? `ticket=${encodeURIComponent(ticket)}`
      : `token=${encodeURIComponent(session.token)}`;
    hubEventSource = new EventSource(`${session.hubUrl}/events?${credential}`);
  } catch (error) {
    console.warn('Failed to connect to hub events:', error.message);
    hubScheduleEventRetry();
    return null;
  }

  hubEventSource.onopen = () => {

    hubEventRetryDelay = HUB_EVENT_MIN_RETRY_MS;




    if (typeof hubEventHandlers.onReconnected === 'function') {
      try {
        hubEventHandlers.onReconnected();
      } catch (error) {
        console.warn('Hub resync handler error:', error.message);
      }
    }
  };
  hubEventSource.onerror = () => {


    hubCloseEvents();
    forgetHubSession();
    hubScheduleEventRetry();
  };
  hubEventSource.onmessage = (event) => {
    let data = null;
    try {
      data = JSON.parse(event.data);
    } catch (error) {
      console.warn('Hub event parse error:', error.message);
      return;
    }
    if (!data) return;
    if (data.type === 'status' && hubEventHandlers.onStatus) {
      hubEventHandlers.onStatus(data);
    } else if (data.type === 'progress' && hubEventHandlers.onProgress) {
      hubEventHandlers.onProgress(data);
    } else if (data.type === 'telemetry-gap') {



      console.warn(`Hub dropped events for this subscriber (seq ${data.seq}); resyncing hub rows`);
      if (typeof hubEventHandlers.onGap === 'function') {
        try {
          hubEventHandlers.onGap(data);
        } catch (error) {
          console.warn('Hub gap handler error:', error.message);
        }
      }
    }
  };
  return session;
}






const hubWarnAt = new Map();



const HUB_WARN_MAX_KEYS = 256;
const HUB_WARN_TTL_MS = 60 * 60 * 1000;

function warnHubUnreachable(downloadTask, hubUrl) {
  const key = `${hubUrl}|${downloadTask.pageUrl || ''}`;
  const now = Date.now();
  if (now - (hubWarnAt.get(key) || 0) < HUB_WARN_MIN_INTERVAL_MS) return;
  hubWarnAt.set(key, now);
  if (hubWarnAt.size > HUB_WARN_MAX_KEYS) {
    for (const [staleKey, staleAt] of hubWarnAt) {
      if (now - staleAt > HUB_WARN_TTL_MS) {
        hubWarnAt.delete(staleKey);
      }
    }
  }
  while (hubWarnAt.size > HUB_WARN_MAX_KEYS) {
    hubWarnAt.delete(hubWarnAt.keys().next().value);
  }
  console.warn(
    `Hub not reachable as a hub at ${hubUrl} (no authenticated session: `
    + `${hubFailureSummary() || 'no candidate answered'}) — `
    + `falling back to a direct download for ${downloadTask.url || downloadTask.id}`
  );
}

function hubPostEnqueue(session, jobId, item, downloadRoot) {


  const send = typeof fetchWithTimeout === 'function' ? fetchWithTimeout : fetch;
  return send(`${session.hubUrl}/enqueue`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.token}`
    },



    body: JSON.stringify({ ...(downloadRoot ? { downloadRoot } : {}), jobId, items: [item], deferred: true })
  });
}





async function hubCancelItem(itemId) {
  const settings = await chrome.storage.local.get(['useHub', 'hubUrl', 'hubToken']);
  if (!settings.useHub || !itemId) return null;
  const session = await hubSession(settings);
  if (!session) return null;
  const send = typeof fetchWithTimeout === 'function' ? fetchWithTimeout : fetch;
  return send(`${session.hubUrl}/cancel`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.token}`
    },
    body: JSON.stringify({ itemId })
  });
}






async function hubItemStates(itemIds) {
  if (!Array.isArray(itemIds) || itemIds.length === 0) return [];
  const settings = await chrome.storage.local.get(['useHub', 'hubUrl', 'hubToken']);
  if (!settings.useHub) return null;
  const session = await hubSession(settings);
  if (!session) return null;
  const send = typeof fetchWithTimeout === 'function' ? fetchWithTimeout : fetch;
  const response = await send(`${session.hubUrl}/items/state`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.token}`
    },
    body: JSON.stringify({ itemIds })
  });
  if (!response || !response.ok) return null;
  const payload = await response.json().catch(() => null);
  return payload && Array.isArray(payload.events) ? payload.events : null;
}




async function hubLinkPeek(url) {
  const settings = await chrome.storage.local.get(['useHub', 'hubUrl', 'torProxy', 'hubToken']);
  if (!settings.useHub) return { ok: false, reason: 'hub disabled' };
  const session = await hubSession(settings).catch(() => null);
  if (!session) return { ok: false, reason: 'hub unreachable' };
  try {
    const response = await fetch(`${session.hubUrl}/link-peek?url=${encodeURIComponent(url)}`, {
      headers: { Authorization: `Bearer ${session.token}` },
      signal: hubTimeoutSignal()
    });
    if (!response.ok) return { ok: false, reason: `HTTP ${response.status}` };
    return { ok: true, ...(await response.json()) };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}





async function hubDownloadRoot(absoluteTarget) {
  const target = absoluteTarget;
  if (!target || typeof globalThis.hostLibraryTarget !== 'function') return null;
  let root = null;
  try {
    root = await globalThis.hostLibraryTarget();
  } catch (error) {
    return null;
  }
  if (!root) return null;
  const norm = (s) => String(s).replace(/\\/g, '/').replace(/\/+$/, '');
  const targetDir = norm(target).replace(/\/[^/]*$/, '');
  const rootDir = norm(root);
  if (!rootDir || targetDir.length <= rootDir.length) return null;
  if (targetDir.slice(0, rootDir.length).toLowerCase() !== rootDir.toLowerCase() ||
      targetDir[rootDir.length] !== '/') return null;



  const rel = targetDir.slice(rootDir.length + 1)
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .join('/');
  return rel.length ? rel : null;
}




function scopedCookieRecord(cookie, storeId, targetUrl) {
  let rawDomain = String(cookie.domain || '');
  if (!rawDomain && targetUrl) {
    try { rawDomain = new URL(targetUrl).hostname; } catch (error) {   }
  }
  const record = {
    name: String(cookie.name),
    value: String(cookie.value == null ? '' : cookie.value),
    domain: rawDomain,
    path: String(cookie.path || '/'),
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly),
    hostOnly: cookie.hostOnly === undefined ? !rawDomain.startsWith('.') : Boolean(cookie.hostOnly),
    storeId: String(cookie.storeId || storeId || '')
  };
  for (const field of ['sameSite', 'expirationDate', 'partitionKey']) {
    if (cookie[field] !== undefined) record[field] = cookie[field];
  }
  return record;
}

function scopedCookieIdentity(record) {
  return JSON.stringify([
    record.name, record.domain, record.path, record.storeId,
    record.partitionKey || null
  ]);
}

function flatCookieJar(records) {
  const jar = {};
  for (const record of records) {


    if (!Object.prototype.hasOwnProperty.call(jar, record.name)) {
      jar[record.name] = record.value;
    }
  }
  return jar;
}

async function mediaCookieRecordsFor(url, pageUrl) {
  if (!chrome.cookies || !chrome.cookies.getAll) return null;
  const records = new Map();
  const addCookies = (list, storeId, targetUrl) => {
    for (const cookie of list || []) {
      if (!cookie || !cookie.name) continue;
      const record = scopedCookieRecord(cookie, storeId, targetUrl);
      const key = scopedCookieIdentity(record);
      if (!records.has(key)) records.set(key, record);
    }
  };
  const getAll = async (query, firstPartyDomain) => {
    try {
      return (await chrome.cookies.getAll(query)) || [];
    } catch (error) {
      if (!firstPartyDomain || query.firstPartyDomain) throw error;
      return (await chrome.cookies.getAll({ ...query, firstPartyDomain })) || [];
    }
  };
  const targets = [...new Set([url, pageUrl].filter(Boolean))];
  let firstPartyDomain = null;
  try {
    firstPartyDomain = new URL(pageUrl || url).hostname;
  } catch (error) {

  }



  for (const target of targets) {
    try {
      addCookies(await getAll({ url: target }, firstPartyDomain), '', target);
    } catch (error) {

    }
  }
  if (chrome.cookies.getAllCookieStores) {
    try {
      const stores = await chrome.cookies.getAllCookieStores();
      for (const store of stores || []) {
        if (!store || !store.id) continue;
        for (const target of targets) {
          try {
            addCookies(await getAll({ url: target, storeId: store.id }, firstPartyDomain), store.id, target);
          } catch (error) {

          }
        }
      }
    } catch (error) {

    }
  }
  return records.size ? [...records.values()] : null;
}

async function mediaCookieJarFor(url, pageUrl) {
  const records = await mediaCookieRecordsFor(url, pageUrl);
  return records ? { cookies: flatCookieJar(records), records } : null;
}

async function mediaCookiesFor(url, pageUrl) {
  const jar = await mediaCookieJarFor(url, pageUrl);
  return jar ? jar.cookies : null;
}



let drmCandidateFor = (typeof isDrmCandidate === 'function') ? isDrmCandidate : null;
if (!drmCandidateFor && typeof require === 'function') {
  try {
    drmCandidateFor = require('./drm-candidates.js').isDrmCandidate;
  } catch (error) {
    drmCandidateFor = null;
  }
}




function hubLaneTagFor(downloadTask) {
  if (typeof drmCandidateFor === 'function' && drmCandidateFor(downloadTask.url, {
    pageUrl: downloadTask.pageUrl,
    pageText: downloadTask.pageText,
    drm: downloadTask.drm,
    contentProtection: downloadTask.contentProtection
  })) {
    return 'widepipe';
  }
  return /\.(m3u8|mpd)([?#]|$)/i.test(String(downloadTask.url || '')) ? 'advanced' : 'server-safe';
}



async function hubEnqueue(downloadTask) {
  const settings = await chrome.storage.local.get(['useHub', 'hubUrl', 'torProxy', 'hubToken']);
  if (!settings.useHub) return null;

  let session = await hubSession(settings);
  if (!session) {
    warnHubUnreachable(downloadTask, settings.hubUrl || HUB_DEFAULT_URL);
    return null;
  }

  const jobId = `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const laneTag = hubLaneTagFor(downloadTask);
  const item = {
    itemId: `item-${downloadTask.id}`,
    url: downloadTask.url,
    urls: downloadTask.urls,


    namingHint: downloadTask.title || downloadTask.filename,
    referer: downloadTask.pageUrl,
    pageUrl: downloadTask.pageUrl,
    laneTag
  };

  if (settings.torProxy) {
    item.proxy = settings.torProxy;
  } else if (typeof isOnionUrl === 'function' && typeof currentTorSocks === 'function'
      && [downloadTask.url, ...(downloadTask.urls || [])].some(isOnionUrl)) {



    const socks = await currentTorSocks().catch((routeError) => {
      console.warn('Tor route lookup failed for onion enqueue:', routeError && routeError.message);
      return null;
    });
    if (socks) {
      item.proxy = socks;
    }
  }
  const cookieJar = await mediaCookieJarFor(downloadTask.url, downloadTask.pageUrl);
  if (cookieJar) {
    item.cookies = cookieJar.cookies;
    item.cookieRecords = cookieJar.records;
  }














  const headers = typeof mediaHeadersFor === 'function'
    ? await mediaHeadersFor(downloadTask.url, downloadTask.pageUrl)
      .catch((headerError) => {
        console.warn('Header set for hub enqueue failed:', headerError && headerError.message);
        return null;
      })
    : null;
  if (headers && Object.keys(headers).length > 0) {
    item.headers = headers;
  }



  const metadata = Object.assign({}, downloadTask.metadata || {});
  if (laneTag === 'widepipe') metadata.drmCandidate = true;
  if (downloadTask.title) metadata.title = downloadTask.title;
  if (downloadTask.pageUrl) metadata.pageUrl = downloadTask.pageUrl;
  if (downloadTask.site) metadata.site = downloadTask.site;
  if (Object.keys(metadata).length > 0) {
    item.metadata = metadata;
  }







  const folder = typeof globalThis.pickDownloadFolder === 'function'
    ? await globalThis.pickDownloadFolder()
    : null;
  const downloadRoot = downloadTask.smartDirectory || (folder && folder.mode === 'subdir'
    ? folder.sub
    : await hubDownloadRoot(downloadTask.absoluteTarget || (folder && folder.absolute) || null));

  try {
    let response = await hubPostEnqueue(session, jobId, item, downloadRoot);
    if (response.status === 401 || response.status === 403) {


      await chrome.storage.local.remove('hubToken');
      session = await hubSession(Object.assign({}, settings, { hubToken: null }), { refresh: true });
      if (!session) {
        warnHubUnreachable(downloadTask, settings.hubUrl || HUB_DEFAULT_URL);
        return null;
      }
      response = await hubPostEnqueue(session, jobId, item, downloadRoot);
    }
    if (!response.ok) {
      console.warn(`Hub enqueue failed: ${response.status}`);
      return null;
    }
    const result = await response.json();
    console.log('Download enqueued on hub:', result.jobId);
    return result;
  } catch (error) {
    console.warn('Hub download failed:', error.message);
    return null;
  }
}









const HUB_ACTIVE_STATUSES = new Set(['queued', 'connecting', 'downloading', 'resuming']);
const HUB_BACKLOG_FETCH_TIMEOUT_MS = 8000;




function hubActiveBacklog(rows) {
  if (!Array.isArray(rows)) {
    throw new Error('hub backlog: unexpected body');
  }
  let active = 0;
  for (const row of rows) {
    if (row && HUB_ACTIVE_STATUSES.has(row.status)) {
      active += 1;
    }
  }
  return active;
}




async function hubQueueBacklog(settings) {
  const cfg = settings || {};




  if (cfg.useHub === false || !cfg.hubToken) {
    return null;
  }
  const session = await hubSession(cfg);
  if (!session || !session.hubUrl || !session.token) {
    return null;
  }
  const signal = (typeof AbortSignal !== 'undefined' && AbortSignal.timeout)
    ? AbortSignal.timeout(HUB_BACKLOG_FETCH_TIMEOUT_MS)
    : undefined;
  const headers = { Authorization: `Bearer ${session.token}` };





  let summaryResponse;
  try {
    summaryResponse = await fetch(`${session.hubUrl}/api/summary`, {
      headers, cache: 'no-store', signal
    });
  } catch (error) {
    throw new Error(`hub backlog: ${error && error.message ? error.message : 'summary read failed'}`);
  }
  if (summaryResponse.ok) {
    const summary = await summaryResponse.json();
    const backlog = summary ? Number(summary.activeBacklog) : Number.NaN;
    if (!Number.isFinite(backlog)) {


      throw new Error('hub backlog: summary without activeBacklog');
    }
    return backlog;
  }
  if (summaryResponse.status !== 404) {
    if (summaryResponse.status === 401) {
      forgetHubSession();
    }
    throw new Error(`hub backlog: HTTP ${summaryResponse.status}`);
  }

  const response = await fetch(`${session.hubUrl}/api/jobs`, {
    headers, cache: 'no-store', signal
  });
  if (!response.ok) {


    if (response.status === 401) {
      forgetHubSession();
    }
    throw new Error(`hub backlog: HTTP ${response.status}`);
  }
  return hubActiveBacklog(await response.json());
}







function hubGateDecision(depth, maxDepth, waitedMs, maxWaitMs) {
  if (!(depth >= maxDepth)) {
    return 'go';
  }
  if (waitedMs >= maxWaitMs) {
    return 'gave-up';
  }
  return 'wait';
}


function hubGateRecord() {
  return { checks: 0, polls: 0, waits: 0, ms: 0, peak: 0, gaveUp: 0, lastDepth: null, cap: null };
}







function hubGateAccount(gate, outcome) {
  if (!gate || !outcome) {
    return gate;
  }
  const polls = Number(outcome.polls) || 0;
  const depth = Number.isFinite(outcome.depth) ? outcome.depth : null;
  gate.checks += 1;
  gate.polls = (gate.polls || 0) + polls;
  gate.ms = (gate.ms || 0) + (Number(outcome.ms) || 0);
  if (outcome.deferred) {
    gate.waits = (gate.waits || 0) + 1;
  }
  if (outcome.gaveUp) {
    gate.gaveUp = (gate.gaveUp || 0) + 1;
  }
  if (depth !== null) {
    gate.peak = Math.max(gate.peak || 0, depth);
    gate.lastDepth = depth;
  }
  return gate;
}











const MINT_LEASE_MS = 20000;
const MINT_BATCH = 3;
const mintPending = new Map();

function mintPathKey(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.host}${parsed.pathname}`;
  } catch (error) {
    return '';
  }
}

function mintMatch(tabId, url) {
  const list = mintPending.get(tabId);
  if (!list || !list.length) return;
  const key = mintPathKey(url);
  if (!key) return;
  const hit = list.find(entry => entry.key === key);
  if (!hit) return;
  clearTimeout(hit.timer);
  list.splice(list.indexOf(hit), 1);
  if (!list.length) mintPending.delete(tabId);
  hit.resolve(url);
}

function mintWait(tabId, key) {
  return new Promise((resolve) => {
    const entry = { key, resolve };
    const list = mintPending.get(tabId) || [];
    list.push(entry);
    mintPending.set(tabId, list);
    entry.timer = setTimeout(() => {
      const current = mintPending.get(tabId) || [];
      const index = current.indexOf(entry);
      if (index >= 0) current.splice(index, 1);
      resolve(null);
    }, MINT_LEASE_MS);
  });
}

async function hubRemint(session, itemId, url) {
  const send = typeof fetchWithTimeout === 'function' ? fetchWithTimeout : fetch;
  return send(`${session.hubUrl}/remint`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
    body: JSON.stringify({ itemId, url })
  }).catch(() => null);
}

function mintFallbackUrl(item) {


  return item.pageUrl || item.referer || item.url;
}

async function hubMintOne(session, item, state = {}) {
  const key = mintPathKey(item.url);
  if (!key) return false;
  let hostname = '';
  try { hostname = new URL(item.url).hostname; } catch {   }
  if (hostname.endsWith('.onion')) {



    const fallback = mintFallbackUrl(item);
    const response = await hubRemint(session, item.itemId, fallback);
    return Boolean(response && response.ok);
  }
  let tab = null;
  try {
    const tabs = await chrome.tabs.query({});
    tab = tabs.find(candidate => candidate.url && mintPathKey(candidate.url) === key) || null;
  } catch (error) {
    tab = null;
  }


  if (!tab && state.tab) tab = state.tab;
  if (!tab && chrome.tabs && typeof chrome.tabs.create === 'function') {


    tab = await chrome.tabs.create({ url: 'about:blank', active: false })
      .catch(() => null);
    if (tab && tab.id != null) {
      state.tab = tab;
      state.created = true;
    }
  }


  if (!tab || tab.id == null) {
    const fallback = mintFallbackUrl(item);
    const response = await hubRemint(session, item.itemId, fallback);
    return Boolean(response && response.ok);
  }
  const freshPromise = mintWait(tab.id, key);
  const target = mintFallbackUrl(item);
  if (typeof chrome.tabs.update === 'function') {
    await chrome.tabs.update(tab.id, { url: target }).catch(() => null);
  } else if (typeof chrome.tabs.reload === 'function') {
    await chrome.tabs.reload(tab.id).catch(() => null);
  }
  const fresh = await freshPromise;


  const fallback = mintFallbackUrl(item);
  const response = await hubRemint(session, item.itemId, fresh || fallback);
  return Boolean(response && response.ok);
}

let hubMintBusy = false;

async function hubMintPass() {
  if (hubMintBusy) return;
  const settings = await chrome.storage.local.get(['useHub', 'hubUrl', 'hubToken']);






  if (!settings.useHub) return;
  const session = await hubSession(settings);
  if (!session) {


    const why = hubFailureSummary();
    if (why) console.warn('Hub mint pass: no hub answered —', why);
    return;
  }
  const send = typeof fetchWithTimeout === 'function' ? fetchWithTimeout : fetch;
  hubMintBusy = true;
  const mintState = { tab: null, created: false };
  try {


    for (const browser of ['chrome', 'tor']) {
      const response = await send(`${session.hubUrl}/next`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
        body: JSON.stringify({ limit: MINT_BATCH, browser })
      }).catch(() => null);
      if (!response || !response.ok) continue;
      const body = await response.json().catch(() => null);
      for (const item of (body && body.items) || []) {
        await hubMintOne(session, item, mintState);
      }
    }
  } finally {
    if (mintState.created && mintState.tab && mintState.tab.id != null &&
        chrome.tabs && typeof chrome.tabs.remove === 'function') {
      try { await chrome.tabs.remove(mintState.tab.id); } catch (error) {   }
    }
    hubMintBusy = false;
  }
}



if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    hubSession,
    hubTokenFromPair,
    forgetHubSession,
    hubConnectEvents,
    hubEventTicket,
    mediaCookieJarFor,
    mediaCookieRecordsFor,
    mediaCookiesFor,
    hubCloseEvents,
    hubEnqueue,
    hubQueueBacklog,
    hubActiveBacklog,
    hubGateDecision,
    hubGateRecord,
    hubGateAccount,
    HUB_ACTIVE_STATUSES,
    hubCancelItem,
    hubItemStates,
    hubMintPass,
    hubMintOne,
    mintFallbackUrl,
    mintMatch,
    hubLinkPeek,
    hubFailureSummary,
    HUB_DEFAULT_URL
  };
}






const xProfileHosts = (typeof module !== 'undefined' && module.exports)
  ? require('./host-normalizer.js')
  : { normalizeHost, hostFromUrl };

function xProfileName(value) {
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || !['x.com', 'twitter.com'].includes(xProfileHosts.normalizeHost(url.host))) return null;
    const match = url.pathname.match(/^\/([a-z0-9_]{1,15})(?:\/media)?\/?$/i);
    if (!match || /^(home|explore|search|notifications|messages|settings|i|intent|login|logout)$/i.test(match[1])) return null;
    return match[1].toLowerCase();
  } catch (error) {
    return null;
  }
}












async function scrollXVideoPosts(username, opts) {
  const options = Object.assign(
    { maxScrolls: 150, maxPosts: 500, idleLimit: 4, waitMs: 900 },
    opts || {}
  );
  const seen = new Set();
  const collect = () => {
    for (const article of document.querySelectorAll('article')) {
      if (!article.querySelector('video')) continue;
      for (const link of article.querySelectorAll('a[href]')) {
        try {
          const url = new URL(link.href, location.href);
          if (!/^(?:www\.)?(?:x|twitter)\.com$/i.test(url.hostname)) continue;
          const match = url.pathname.match(/^\/([a-z0-9_]+)\/status\/(\d+)(?:\/|$)/i);
          if (match && match[1].toLowerCase() === username.toLowerCase()) {
            seen.add(`https://x.com/${match[1]}/status/${match[2]}`);
          }
        } catch (error) {   }
      }
      if (seen.size >= options.maxPosts) break;
    }
  };

  const startY = window.scrollY;
  let idle = 0;
  try {
    for (let i = 0; i < options.maxScrolls && idle < options.idleLimit && seen.size < options.maxPosts; i++) {
      const before = seen.size;
      collect();
      window.scrollBy(0, Math.max(400, Math.round(window.innerHeight * 0.9)));
      await new Promise((resolve) => setTimeout(resolve, options.waitMs));
      collect();


      idle = seen.size === before ? idle + 1 : 0;
    }
  } finally {



    window.scrollTo(0, startY);
  }
  return [...seen];
}

async function resolveXProfile(value) {
  const username = xProfileName(value);
  if (!username) return null;
  const tabs = (await chrome.tabs.query({}).catch(() => [])) || [];
  const tab = tabs.find(item => Number.isFinite(item.id) && xProfileName(item.url) === username);
  if (!tab) {
    throw new Error('X profile downloads need the matching profile open in a tab. Open its Media tab, then retry; or download an individual /status/ post.');
  }
  let posts = [];
  try {
    const frames = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, func: scrollXVideoPosts, args: [username]
    });
    posts = [...new Set(frames.flatMap(frame => Array.isArray(frame.result) ? frame.result : []))];
  } catch (error) {   }


  await harvestTabHistory(tab.id);
  const media = getDetectedMediaForTab(tab.id).filter(item => {
    return xProfileHosts.hostFromUrl(item.url) === 'video.twimg.com' && !isSegmentMedia(item);
  });
  if (!posts.length && !media.length) {
    throw new Error('No video posts found while scrolling this profile. Open its Media tab and make sure videos play, then retry; or download an individual /status/ post.');
  }
  return { posts, media, tabId: tab.id };
}





if (typeof module !== 'undefined' && module.exports) {
  module.exports = { xProfileName, scrollXVideoPosts, resolveXProfile };
}


























const DRM_MANIFEST = /\.(?:mpd|m3u8)(?:[?#]|$)/i;
const DRM_ENCRYPTION_PARAM = /[?&]encryption(?:=|&|$)/i;
const DRM_KEY_ENDPOINT = /(?:video-key\.php|\/(?:licen[cs]e|widevine|clearkey)(?:[/?#.]|$))/i;
const DRM_PAGE_HINT = /contentprotection|widevine|encrypted[-_ ]?media/i;



const DRM_MEDIA_SHAPE = /\.(?:mp4|m4v|webm|mkv|mov|ts|m4s|m3u8|mpd|mp3|m4a|aac|ogg|opus|wav|flac)(?:[?#]|$)/i;

function isDrmCandidate(url, context) {
  const value = String(url || '');
  if (!value) return false;
  if (DRM_MANIFEST.test(value)) return true;
  if (DRM_ENCRYPTION_PARAM.test(value)) return true;
  if (DRM_KEY_ENDPOINT.test(value)) return true;









  if (!DRM_MEDIA_SHAPE.test(value)) return false;
  const ctx = context || {};
  if (ctx.drm === true || ctx.contentProtection === true) return true;
  if (typeof ctx.pageText === 'string' && DRM_PAGE_HINT.test(ctx.pageText.slice(0, 20000))) {
    return true;
  }
  return false;
}


if (typeof module !== 'undefined' && module.exports) {
  module.exports = { isDrmCandidate };
}






















const SENTINEL_MAX_PER_TAB = 20;




const SENTINEL_SKIP_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

const SENTINEL_MANIFEST_RE = /\.(?:mpd|m3u8)(?:[?#]|$)/i;
const SENTINEL_MEDIA_RE = /\.(?:mp4|webm)(?:[?#]|$)/i;
const SENTINEL_MPD_RE = /\.mpd(?:[?#]|$)/i;
const SENTINEL_WEBM_RE = /\.webm(?:[?#]|$)/i;






const SENTINEL_URL_FILTERS = [
  '*://*/*.mpd*',
  '*://*/*.m3u8*',
  '*://*/*.mp4*',
  '*://*/*.webm*'
];





let sentinelDrmFor = (typeof isDrmCandidate === 'function') ? isDrmCandidate : null;
if (!sentinelDrmFor && typeof require === 'function') {
  try {
    sentinelDrmFor = require('./drm-candidates.js').isDrmCandidate;
  } catch (error) {
    sentinelDrmFor = null;
  }
}



const sentinelStreamsByTab = new Map();





function sentinelClassify(url) {
  const value = String(url || '');
  let type = null;
  if (SENTINEL_MANIFEST_RE.test(value)) {
    type = SENTINEL_MPD_RE.test(value) ? 'mpd' : 'm3u8';
  } else if (SENTINEL_MEDIA_RE.test(value)) {
    type = SENTINEL_WEBM_RE.test(value) ? 'webm' : 'mp4';
  }
  let drm = false;
  if (typeof sentinelDrmFor === 'function') {
    drm = Boolean(sentinelDrmFor(value));
  } else {
    drm = SENTINEL_MANIFEST_RE.test(value);
  }
  return { type, drm };
}

const sentinelHosts = (typeof module !== 'undefined' && module.exports)
  ? require('./host-normalizer.js')
  : { hostFromUrl };



function sentinelMatchUrl(url) {
  const value = String(url || '');
  if (!value) return null;
  const host = sentinelHosts.hostFromUrl(value);
  if (!host) return null;
  if (SENTINEL_SKIP_HOSTS.has(host)) return null;
  const match = sentinelClassify(value);
  return match.type ? match : null;
}





function sentinelRecord(tabId, url, pageUrl) {
  if (!Number.isInteger(tabId) || tabId < 0) return null;
  const match = sentinelMatchUrl(url);
  if (!match) return null;
  let tabStreams = sentinelStreamsByTab.get(tabId);
  if (!tabStreams) {
    tabStreams = new Map();
    sentinelStreamsByTab.set(tabId, tabStreams);
  }
  const entry = {
    url: String(url),
    type: match.type,
    drm: match.drm,
    pageUrl: pageUrl || null,
    at: Date.now()
  };
  tabStreams.delete(entry.url);
  tabStreams.set(entry.url, entry);
  while (tabStreams.size > SENTINEL_MAX_PER_TAB) {
    tabStreams.delete(tabStreams.keys().next().value);
  }
  return entry;
}



function sentinelList(tabId) {
  const tabStreams = sentinelStreamsByTab.get(tabId);
  if (!tabStreams) return [];
  return Array.from(tabStreams.values()).reverse();
}



function sentinelWipe(tabId) {
  sentinelStreamsByTab.delete(tabId);
}

function sentinelClearAll() {
  sentinelStreamsByTab.clear();
}



function sentinelTabCount() {
  let count = 0;
  for (const tabStreams of sentinelStreamsByTab.values()) {
    if (tabStreams.size > 0) count += 1;
  }
  return count;
}





function sentinelOnBeforeRequest(details) {
  const tabId = details && details.tabId;
  if (!Number.isInteger(tabId) || tabId < 0) return null;
  const entry = sentinelRecord(tabId, details && details.url, details && details.pageUrl);
  if (entry) {
    sentinelNotify(tabId, entry);
  }
  return entry;
}





let sentinelOnChange = null;

function sentinelNotify(tabId, entry) {
  if (typeof sentinelOnChange !== 'function') return;
  try {
    sentinelOnChange(tabId, entry);
  } catch (error) {


  }
}

function sentinelSetChangeListener(fn) {
  sentinelOnChange = typeof fn === 'function' ? fn : null;
}



function attachStreamSentinel() {
  if (typeof chrome === 'undefined' || !chrome.webRequest || !chrome.webRequest.onBeforeRequest) {
    return false;
  }
  chrome.webRequest.onBeforeRequest.addListener(
    sentinelOnBeforeRequest,
    { urls: SENTINEL_URL_FILTERS },
    []
  );
  if (chrome.tabs && chrome.tabs.onUpdated) {



    chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
      if (changeInfo && changeInfo.status === 'loading') {
        sentinelWipe(tabId);
        sentinelNotify(tabId, null);
      }
    });
  }
  if (chrome.tabs && chrome.tabs.onRemoved) {
    chrome.tabs.onRemoved.addListener((tabId) => {
      sentinelWipe(tabId);
      sentinelNotify(tabId, null);
    });
  }
  return true;
}



if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    SENTINEL_MAX_PER_TAB,
    SENTINEL_URL_FILTERS,
    sentinelClassify,
    sentinelMatchUrl,
    sentinelRecord,
    sentinelList,
    sentinelWipe,
    sentinelClearAll,
    sentinelTabCount,
    sentinelOnBeforeRequest,
    sentinelSetChangeListener,
    attachStreamSentinel
  };
}









attachStreamSentinel();
sentinelSetChangeListener((tabId) => {
  safeSendMessage({ action: 'sentinelUpdated', tabId: Number.isInteger(tabId) ? tabId : null });


  updateActionBadge();
});










async function handleMsgSaveSiteTokens(_request, respond, _sender) {
{

  respond({ success: true });
  return;
}
}

async function handleMsgHubLinkPeek(request, respond, _sender) {
{
  respond(await hubLinkPeek(String(request.url || '')).catch((error) => (
    { ok: false, reason: error.message })));
  return;
}
}

async function handleMsgGetRemoteStorageCredentials(request, respond, _sender) {
{
  const credentials = await videoScraper.getRemoteStorageSettings();
  respond({ success: true, credentials });
  return;
}
}

async function handleMsgInitiateGoogleAuth(request, respond, _sender) {
{
  if (await torBuildReady()) {
    respond({ success: false, error: 'Cloud uploads are disabled in the Tor build' });
    return;
  }

  const tokenResult = await chrome.identity.getAuthToken({
    interactive: true,
    scopes: [GOOGLE_OAUTH.scope]
  });
  const accessToken = typeof tokenResult === 'string' ? tokenResult : tokenResult && tokenResult.token;
  if (!accessToken) {
    throw new Error('Google did not return an access token');
  }

  let email = null;
  try {
    const userInfo = await fetchWithTimeout('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { 'Authorization': `Bearer ${accessToken}` }
    });
    if (userInfo.ok) {
      email = (await userInfo.json()).email || null;
    }
  } catch (error) {
    console.warn('Could not fetch Google account email:', error);
  }

  await chrome.storage.local.set({
    googleDriveAccessToken: accessToken,
    googleDriveEmail: email,
    googleDriveRefreshToken: (tokenResult && tokenResult.refreshToken) || null,
    googleDriveTokenExpiry: googleDriveExpiryFromResult(tokenResult)
  });

  respond({ success: true, email });
  return;
}
}

function googleDriveExpiryFromResult(result) {
  if (!result || typeof result === 'string') return null;
  if (result.expirationTime) {
    const value = Number(result.expirationTime);
    return value < 1000000000000 ? value * 1000 : value;
  }
  if (result.expiresIn) return Date.now() + Number(result.expiresIn) * 1000;
  return null;
}

async function googleDriveAccessToken(forceRefresh = false) {
  const settings = await chrome.storage.local.get([
    'googleDriveAccessToken', 'googleDriveRefreshToken', 'googleDriveTokenExpiry'
  ]);
  const expiry = Number(settings.googleDriveTokenExpiry || 0);
  if (!forceRefresh && settings.googleDriveAccessToken && (!expiry || expiry > Date.now())) {
    return settings.googleDriveAccessToken;
  }
  if (!chrome.identity || typeof chrome.identity.getAuthToken !== 'function') {
    throw new Error('Google Drive grant expired; reconnect');
  }
  const result = await chrome.identity.getAuthToken({
    interactive: false,
    scopes: [GOOGLE_OAUTH.scope]
  });
  const token = typeof result === 'string' ? result : result && result.token;
  if (!token) throw new Error('Google Drive grant expired; reconnect');
  await chrome.storage.local.set({
    googleDriveAccessToken: token,
    googleDriveRefreshToken: (result && result.refreshToken) || settings.googleDriveRefreshToken || null,
    googleDriveTokenExpiry: googleDriveExpiryFromResult(result)
  });
  return token;
}

async function handleMsgRevokeGoogleDrive(_request, respond, _sender) {
  const settings = await chrome.storage.local.get([
    'googleDriveAccessToken', 'googleDriveRefreshToken'
  ]);
  const token = settings.googleDriveRefreshToken || settings.googleDriveAccessToken;
  try {
    if (token) {
      const response = await fetchWithTimeout(
        `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`,
        { method: 'POST', timeoutMs: FETCH_TIMEOUT_MS }
      );
      if (!response.ok) throw new Error(`Google revocation failed: ${response.status}`);
    }
    await chrome.storage.local.remove([
      'googleDriveAccessToken', 'googleDriveRefreshToken',
      'googleDriveTokenExpiry', 'googleDriveEmail'
    ]);
    respond({ success: true, revoked: Boolean(token) });
  } catch (error) {


    respond({ success: false, error: error.message });
  }
  return;
}











async function handleMsgAdDetected(request, respond, sender) {
  const info = request.mediaInfo || {};
  const url = String(info.detectedUrl || info.url || '');
  const dropClass = info.dropClass || DROP_CLASSES.AD_SLOT;
  if (/^https?:/i.test(url)) {


    learnContentAdEvidence(url, dropClass);
    const tabId = sender && sender.tab && sender.tab.id;
    const tabMedia = tabId != null ? detectedMediaByTab.get(tabId) : null;
    const existing = tabMedia && tabMedia.get(url);
    if (existing) existing.dropClass = dropClass;
    logNativeEvent('ad-detected', { url: redactUrl(url), dropClass, tabId: tabId == null ? null : tabId });
  }
  respond({ success: true });
}

async function handleMsgMediaDetected(request, respond, sender) {
{
  const settings = await chrome.storage.local.get('autoDownloadEnabled');



  const tabId = sender && sender.tab && sender.tab.id;
  const detectedTabUrl = sender && sender.tab && sender.tab.url;
  if (detectedTabUrl) {
    captureSiteAuth(detectedTabUrl, detectedTabUrl);
  }





  const domInfo = request.mediaInfo || {};
  if (tabId != null && /^https?:/i.test(domInfo.detectedUrl || '')) {
    let domTabMedia = detectedMediaByTab.get(tabId);
    if (!domTabMedia) {
      domTabMedia = new Map();
      detectedMediaByTab.set(tabId, domTabMedia);
    }
    const domPrior = domTabMedia.get(domInfo.detectedUrl) || {};



    const nextPageUrl = detectedTabUrl || domInfo.pageUrl || domPrior.pageUrl || null;
    const priorTitle = domPrior.pageUrl && nextPageUrl && domPrior.pageUrl !== nextPageUrl
      ? null
      : domPrior.itemTitle || null;
    if (domInfo.metadata && domInfo.metadata.mainMedia && domInfo.thumbnail) {
      learnContentMainPoster(domInfo.thumbnail, nextPageUrl || domInfo.pageUrl);
    }
    domTabMedia.set(domInfo.detectedUrl, {
      ...domPrior,
      url: domInfo.detectedUrl,
      mimeType: domPrior.mimeType || domInfo.streamType || 'unknown',
      thumbnail: domInfo.thumbnail || domPrior.thumbnail || null,
      itemTitle: domInfo.itemTitle || priorTitle || null,
      metadata: domInfo.metadata || domPrior.metadata || null,
      contentDispositionName: domInfo.contentDispositionName || domPrior.contentDispositionName || null,
      pageUrl: nextPageUrl,
      timestamp: Date.now()
    });
    scheduleDetectedMediaPersist();
  }




  const chaseContext = tabId != null && typeof chaseContexts !== 'undefined'
    ? chaseContexts.get(tabId) : null;
  if (chaseContext && chaseContext.chaseDepth >= 1) {
    respond({ success: true, downloadId: null, chaseDepth: chaseContext.chaseDepth, suppressed: true });
    return;
  }

  if (settings.autoDownloadEnabled === false) {
    console.log('Auto-download disabled; not queuing download');
    respond({ success: true, downloadId: null });
    return;
  }





  const timerKey = tabId != null ? tabId : -1;
  if (autoDownloadTimers.has(timerKey)) {
    clearTimeout(autoDownloadTimers.get(timerKey));
  }
  const detectedInfo = request.mediaInfo || {};
  autoDownloadTimers.set(timerKey, setTimeout(() => {
    autoDownloadTimers.delete(timerKey);
    queueBestForTab(timerKey, detectedInfo).catch((error) => {
      console.warn('Auto-download failed:', error.message);
    });
  }, AUTO_DOWNLOAD_SETTLE_MS));
  respond({ success: true, downloadId: null, scheduled: true });
  return;
}
}

async function handleMsgGetHlsVariants(request, respond, _sender) {
{
  if (!request.url || !/\.m3u8([?#]|$)/i.test(request.url)) {
    respond({ success: false, error: 'Not an HLS playlist URL' });
    return;
  }
  const variants = await parseHlsVariants(request.url);
  respond({ success: true, variants });
  return;
}
}

async function handleMsgCrawlCardsInTabs(request, respond, _sender) {
{
  if (!request.url || !/^https?:/i.test(request.url)) {
    respond({ success: false, error: 'crawlCardsInTabs requires an HTTP(S) url' });
    return;
  }
  const numericMax = Number(request.max === undefined ? CARD_CRAWL_MAX_ALL : request.max);




  const max = Number.isFinite(numericMax)
    ? (numericMax < 0 ? CARD_CRAWL_MAX_ALL : Math.min(CARD_CRAWL_MAX_LIMIT, Math.floor(numericMax)))
    : CARD_CRAWL_MAX_ALL;
  const job = makeCardCrawlJob(request.jobId);
  activeCardCrawls.set(job.id, job);
  const operation = (async () => {


    const links = await cardCrawlTimeout(
      collectCardCrawlLinks(request.url, max, Array.isArray(request.links) ? request.links : null),
      CARD_CRAWL_COLLECTION_TIMEOUT_MS, 'Card crawl overall timeout (listing read)',
      () => stopCardCrawl(job));
    ensureCardCrawlActive(job);
    job.total = links.length;




    job.budgetMs = cardCrawlBudgetMs(links.length);
    reportCardCrawlProgress(job);
    await cardCrawlTimeout(Promise.race([runCardCrawl(job, links), job.cancellation]), job.budgetMs,
      'Card crawl overall timeout', () => stopCardCrawl(job));
  })();
  job.finished = operation
    .then(() => ({
      success: true,
      jobId: job.id,


      pageUrl: redactUrl(request.url),
      cancelled: job.cancelled,
      done: job.done,
      total: job.total,
      queued: job.queued,
      budgetMs: job.budgetMs,
      cards: job.cards
    }))
    .finally(async () => {
      stopCardCrawl(job);
      await closeCardCrawlTabs(job);
      activeCardCrawls.delete(job.id);
    });
  try {
    respond(await job.finished);
  } catch (error) {
    logNativeEvent('card-failed', { pageUrl: redactUrl(request.url), stage: 'listing', jobId: job.id, error: error.message });


    respond({ success: false, jobId: job.id, error: error.message, done: job.done, total: job.total, queued: job.queued });
  }
  return;
}
}

async function handleMsgCancelCrawlCardsInTabs(request, respond, _sender) {
{
  const cancelled = await cancelCardCrawls(request.jobId || null);
  respond({ success: true, cancelled });
  return;
}
}

async function handleMsgScanLinks(request, respond, sender) {
{
  const startedAt = Date.now();


  if (!request.url) {
    respond({ success: false, error: 'scanLinks requires url' });
    return;
  }
  try {


    const tabId = request.tabId != null
      ? request.tabId
      : (sender && sender.tab && sender.tab.id);
    const listing = isListingPageUrl(request.url);
    const maxLinks = Math.min(request.maxLinks || (listing ? 20 : 25), listing ? 20 : 50);
    const kinds = Array.isArray(request.kinds) && request.kinds.length > 0
      ? request.kinds
      : ['video', 'shorts', 'gallery', 'page'];
    const listingMeta = new Map();
    let links = [];
    try {
      const response = await fetchWithTimeout(request.url, {
        timeoutMs: FETCH_PAGE_TIMEOUT_MS,
        headers: await authHeadersFor(request.url),
        credentials: 'include'
      });
      if (response.ok) {
        const html = await response.text();
        if (typeof DOMParser === 'undefined') {
          links = extractVideoPageLinks(html, request.url).map(link => link.url);
        } else {
          const doc = new DOMParser().parseFromString(html, 'text/html');



          const found = videoScraper.findListingLinks(doc, request.url, kinds);
          for (const link of found) {
            if (link && link.url && !listingMeta.has(link.url)) {
              listingMeta.set(link.url, {
                title: link.title || null,
                thumbnail: link.thumbnail || null
              });
            }
          }
          links = found.map(link => link.url);
        }

      } else {


        const failure = new Error(`listing fetch returned HTTP ${response.status}`);
        console.warn('Link listing fetch failed:', failure.message);
        noteScrapeFailure('listing', request.url, failure);
      }
    } catch (error) {
      console.warn('Link listing fetch failed:', error.message);
      noteScrapeFailure('listing', request.url, error);
    }
    if (links.length === 0 && tabId != null) {
      const live = await chrome.tabs.sendMessage(tabId, { action: 'collectMediaLinks' })
        .catch(() => null);
      if (live && Array.isArray(live.links)) {
        links = live.links.filter(link => typeof link === 'string' && /^https?:/i.test(link));
      }
    }
    if (links.length === 0) {
      noteScrapeFailure('listing-empty', request.url,
        new Error('listing returned no links in static HTML or the rendered tab'));
    }

    const pages = listing
      ? [request.url, ...[...new Set(links)].slice(0, maxLinks)]
      : [...new Set([request.url, ...links])].slice(0, maxLinks);






    let useNative = true;

    const media = [];
    for (const url of pages) {


      const pageMedia = {
        pageUrl: url,
        site: deriveSiteName(url) || null,
        hls_streams: [],
        video_sources: [],
        images: [],
        items: []
      };
      const listingEntry = listingMeta.get(url);
      if (listingEntry) {
        pageMedia.listingTitle = listingEntry.title;
        pageMedia.listingThumbnail = listingEntry.thumbnail;
      }
      const structuredKeys = new Set();
      const addStructuredItem = (item, fallbackKind) => {
        if (!item || !item.url) return;
        const kind = item.kind || fallbackKind || 'media';
        const key = `${kind}\0${item.url}`;
        if (structuredKeys.has(key)) return;
        structuredKeys.add(key);
        pageMedia.items.push({
          url: item.url,
          kind,
          title: item.title || pageMedia.listingTitle || null,
          contentType: item.contentType || item.mimeType || null,
          mimeType: item.mimeType || item.contentType || null,
          thumbnail: item.thumbnail || pageMedia.listingThumbnail || null,
          filename: item.filename || item.serverFilename || null,
          contentDispositionName: item.contentDispositionName || item.serverFilename || item.filename || null,
          size: Number.isFinite(item.size) ? item.size : null,
          metadata: item.metadata || null,
          scan: true
        });
      };




      const plan = planScraping({
        pageUrl: url,
        tabId: tabId != null && url === request.url ? tabId : null,
        exclude: ['sniff', 'harvest']
      });
      for (const method of plan) {
        if (method.method === 'native' && !useNative) {
          continue;
        }
        try {
          const result = await scrapeByMethod(method);
          if (method.method === 'scrape') {
            for (const item of result) {
              if (!item || !item.url) continue;
              if (item.kind === 'media') {
                const bucket = /\.m3u8(?:[?#]|$)/i.test(item.url) ? 'hls_streams' : 'video_sources';
                pageMedia[bucket].push(item.url);
                addStructuredItem(item, 'media');
              } else if (item.kind === 'image' || item.kind === 'gif') {
                pageMedia.images.push(item.url);
                addStructuredItem(item, item.kind);
              }
            }
          } else if (method.method === 'native') {
            if (result && result.success) {
              pageMedia.hls_streams.push(...(result.hls_streams || []));
              pageMedia.video_sources.push(...(result.video_sources || []));
              pageMedia.images.push(...(result.images || []));
              for (const [key, kind] of [['hls_streams', 'media'], ['video_sources', 'media'], ['images', 'image']]) {
                for (const itemUrl of result[key] || []) {
                  addStructuredItem({
                    url: itemUrl,
                    title: result.title || null,
                    contentType: result.contentType || null,
                    filename: result.filename || result.serverFilename || null
                  }, kind);
                }
              }
            }
          }
        } catch (error) {
          if (method.method === 'scrape') {
            console.warn('In-extension scrape failed for', url, error.message);
          } else {
            console.warn('Link scan failed for', url, error.message);
            if (/native host|connect/i.test(error.message)) {
              useNative = false;
            }
          }
        }
      }
      for (const key of ['hls_streams', 'video_sources', 'images']) {
        pageMedia[key] = [...new Set(pageMedia[key])];
      }
      if (pageMedia.hls_streams.length > 0 || pageMedia.video_sources.length > 0 ||
        pageMedia.images.length > 0) {
        media.push(pageMedia);
      }
    }
    respond({
      success: true,
      pages: media,
      scanned: media.length,
      linksFound: pages.length,
      failures: drainScrapeFailures(startedAt).slice(0, 5)
    });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgScrapeAllTabs(request, respond, _sender) {
{




  const tabs = (await chrome.tabs.query({}))
    .filter(tab => /^https?:/i.test(tab.url || ''));




  const maxTabs = Math.min(request.maxTabs || tabs.length, tabs.length);
  const budgetMs = Math.min(request.budgetMs || SCRAPE_ALL_TABS_BUDGET_MS, 60000);
  const concurrency = Math.max(1,
    Math.min(request.concurrency || SCRAPE_ALL_TABS_CONCURRENCY, 8));
  const startedAt = Date.now();
  const queue = tabs.slice(0, maxTabs);
  const results = new Array(queue.length).fill(null);
  let nextIndex = 0;
  let scanned = 0;
  let partial = false;




  let injectedTabs = 0;
  let emptyTabs = 0;
  let junkDropped = 0;




  let harvestedTabs = 0;
  let harvestedItems = 0;







  const reviveTab = async (tab) => {
    let lastError = null;
    for (const allFrames of [true, false]) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id, allFrames },
          files: ['lib/drop-classes.js', 'lib/host-normalizer.js', 'content.js']
        });
        return true;
      } catch (error) {
        lastError = error;
      }
    }



    noteScrapeFailure('revive', tab.url,
      lastError || new Error('content script injection rejected on both passes'));
    return false;
  };

  const scrapeOneTab = async (tab) => {
    captureSiteAuth(tab.url, tab.url);



    if (isListingPageUrl(tab.url)) {
      await chrome.tabs.sendMessage(tab.id, { action: 'driveScroll' }, { frameId: 0 }).catch(() => null);
    }




    let injected = false;
    let harvested = 0;
    let scraped = [];
    let sniffed = [];
    const plan = planScraping({
      tabId: tab.id,
      pageUrl: tab.url,
      exclude: ['native'],
      order: ['harvest', 'scrape', 'sniff']
    });
    for (const method of plan) {
      if (method.method === 'sniff' && injected) {
        await new Promise(resolve => setTimeout(resolve, SNIFF_SETTLE_MS));
      }
      const result = await scrapeByMethod(method);
      if (method.method === 'harvest') {
        harvested = result;
        if (harvested > 0) {
          harvestedTabs++;
          harvestedItems += harvested;
        }



        if (getDetectedMediaForTab(tab.id).length === 0 &&
          Date.now() - startedAt < budgetMs) {
          injected = await reviveTab(tab);
        }
        continue;
      }
      if (method.method === 'scrape') {
        scraped = result;
        continue;
      }
      if (method.method === 'sniff') {
        sniffed = result.map(media => ({
          url: media.url,
          urls: media.urls || null,
          synthetic: media.synthetic,
          kind: 'media',
          scan: true,
          title: null,
          site: deriveSiteName(tab.url),
          tags: [],
          pageUrl: tab.url
        }));
        continue;
      }
    }
    return { items: scraped.concat(sniffed), injected };
  };





  const worker = async () => {
    while (nextIndex < queue.length) {



      if (Date.now() - startedAt > budgetMs) {
        partial = true;
        return;
      }
      const index = nextIndex++;
      const tab = queue[index];
      const outcome = await scrapeOneTab(tab).catch(error => {
        noteScrapeFailure('tab', tab.url, error);
        return { items: [], injected: false };
      });
      results[index] = { tab, items: outcome.items };
      scanned++;
      if (outcome.injected) {
        injectedTabs++;
      }
      if (outcome.items.length === 0) {
        emptyTabs++;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, () => worker())
  );




  const seen = new Set();
  const seenPages = new Set();
  const videos = [];





  const pages = [];
  for (const entry of results) {
    if (!entry) {
      continue;
    }
    const tab = entry.tab;
    const tabItems = entry.items;
    const tabMediaCount = tabItems.filter(item => item.kind === 'media').length;
    for (const item of tabItems) {
      if (item.kind === 'page') {
        const pageKey = normalizeMediaUrl(item.url) || item.url;
        if (pageKey && !seenPages.has(pageKey)) {
          seenPages.add(pageKey);
          pages.push({ url: item.url, pageUrl: tab.url, title: item.title || null });
        }
        continue;
      }
      if (item.kind !== 'media') {
        continue;
      }
      const key = normalizeMediaUrl(item.url) || item.url;
      if (seen.has(key)) {
        continue;
      }


      if (tabMediaCount > 1 &&
        (PREVIEW_URL_PATTERN.test(item.url) || GIF_ENDPOINT_PATTERN.test(item.url))) {
        continue;
      }


      if (isImageMedia({ url: item.url }) && siteArtKeyword(item.url)) {
        junkDropped++;
        continue;
      }
      seen.add(key);
      videos.push({ ...item, tabTitle: tab.title || null, pageUrl: tab.url });
    }
  }
  logNativeEvent('scrape-all-tabs', {
    scanned,
    openTabs: tabs.length,
    found: videos.length,
    pages: pages.length,
    partial,
    harvestedTabs,
    harvestedItems,
    injectedTabs,
    emptyTabs,
    junkDropped,
    ms: Date.now() - startedAt
  });
  respond({
    success: true,
    videos,
    count: videos.length,
    pages,
    tabs: scanned,
    openTabs: tabs.length,
    partial,
    harvestedTabs,
    harvestedItems,
    injectedTabs,
    emptyTabs
  });
  return;
}
}

async function handleMsgFetchArticle(request, respond, _sender) {
{
  if (!request.url) {
    respond({ success: false, error: 'fetchArticle requires url' });
    return;
  }
  try {


    let article = null;
    const siteEntry = (await getSiteAuthMap())[new URL(request.url).origin];
    try {
      article = await nativeRequest({
        action: 'fetchArticle',
        url: request.url,
        mode: request.mode || null,
        cookieHeader: (siteEntry && siteEntry.cookieHeader) || null,
        cookieRecords: (siteEntry && siteEntry.cookieRecords) || null,
        authHeader: (siteEntry && siteEntry.authHeader) || null
      }, 45000);
    } catch (error) {
      console.warn('bypass.py unavailable, using in-extension fetcher:', error.message);
    }
    if (!article || !article.success) {
      article = await fetchArticleText(request.url);
    }
    if (article.success && request.mode !== 'media') {

      const filename = `${deriveSiteName(request.url)}-article.txt`;
      await chrome.downloads.download({
        url: `data:text/plain;charset=utf-8,${encodeURIComponent(article.text)}`,
        filename,
        saveAs: false
      });
    }
    respond(article);
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgResolveTitle(request, respond, _sender) {
{
  try {
    const slug = redGifsSlug(request.url);
    respond({ success: true, slug, title: slug ? await resolveSiteTitle(request.url) : null });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgGetDetectedMedia(request, respond, _sender) {
{
  const media = await getFreshDetectedMedia(request.tabId);
  const pageUrlForWall = request.pageUrl || (media[0] && media[0].pageUrl) || null;
  const wall = pageUrlForWall ? pagePaywall.get(String(pageUrlForWall)) : null;
  respond({ success: true, media, paywall: wall });
  return;
}
}

async function handleMsgGetSentinelStreams(request, respond, _sender) {



{
  respond({ success: true, streams: sentinelList(request.tabId) });
  return;
}
}

async function handleMsgGetAllDetectedMedia(request, respond, _sender) {
{
  const tabs = await chrome.tabs.query({});
  const tabById = new Map(tabs.map(tab => [tab.id, tab]));
  const result = [];
  for (const tabId of detectedMediaByTab.keys()) {
    const tab = tabById.get(tabId);
    if (!tab) {
      continue;
    }
    const media = getDetectedMediaForTab(tabId);
    if (media.length > 0) {
      result.push({ tabId, tabTitle: tab.title || null, tabUrl: tab.url || null, media });
    }
  }
  respond({ success: true, tabs: result });
  return;
}
}








async function handleMsgEnqueuePagesToHub(request, respond, _sender) {
{
  const pages = Array.isArray(request.pages) ? request.pages : [];
  let enqueued = 0;
  let skipped = 0;
  for (const page of pages) {
    const url = String((page && page.url) || '');
    if (!/^https?:\/\//i.test(url)) {
      skipped += 1;
      continue;
    }
    const downloadTask = {
      id: `page-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      url,
      title: (page && page.title) || null,
      pageUrl: (page && page.pageUrl) || url,
      site: null
    };





    const result = await hubEnqueue(downloadTask).catch(() => null);
    if (result) {
      enqueued += 1;
    } else {
      skipped += 1;
    }
  }
  logNativeEvent('enqueue-pages-to-hub', { enqueued, skipped });
  respond({ success: true, enqueued, skipped });
  return;
}
}













async function handleMsgCrawlCardsAcrossTabs(request, respond, _sender) {
{



  const max = crawlIntParam(request.max, CARD_CRAWL_MAX_ALL, -1, CARD_CRAWL_MAX_LIMIT);
  const staggerMs = crawlIntParam(request.staggerMs, LISTING_CRAWL_STAGGER_MS, 0, 120000);
  const concurrency = crawlIntParam(request.concurrency, LISTING_CRAWL_CONCURRENCY, 1, 6);
  const tabLimit = crawlIntParam(request.tabLimit, LISTING_CRAWL_TAB_LIMIT, 1, 200);
  const groupTitle = (typeof request.groupTitle === 'string' && request.groupTitle.trim())
    ? request.groupTitle.trim().slice(0, 40)
    : COMPLETED_TAB_GROUP_TITLE;
  const moveOnCompletion = request.moveOnCompletion !== false;


  const descend = request.descend !== false;

  await hydrateCrawlLedger();

  let tabs;
  if (Array.isArray(request.tabIds) && request.tabIds.length > 0) {
    const wanted = new Set(request.tabIds.map(Number));
    tabs = (await chrome.tabs.query({})).filter(tab => wanted.has(Number(tab && tab.id)));
  } else {
    tabs = await chrome.tabs.query({});
  }
  const candidates = (tabs || []).filter(tab => tab && tab.id &&
    typeof tab.url === 'string' && /^https?:/i.test(tab.url));
  const fresh = request.rescrape ? candidates : candidates.filter(tab => !listingAlreadyScraped(tab));
  const pending = fresh.slice(0, tabLimit);

  if (pending.length === 0) {
    respond({
      success: true,
      skipped: 'no unscrapped tabs',
      seen: candidates.length,
      tabs: [],
      totals: { tabs: 0, links: 0, pageLinks: 0, capped: 0, incomplete: 0, done: 0, total: 0, queued: 0, moved: 0, failed: 0, descendPages: 0, deduped: 0, gateChecks: 0, gatePolls: 0, gateWaits: 0, gateMs: 0, gatePeak: 0, gateGaveUp: 0 },
      ledger: crawlLedger.slice(-12)
    });
    return;
  }

  const sweepId = request.jobId || `sweep-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const sweepJobs = [];
  const rows = [];
  let next = 0;
  let nextStartAt = 0;



  const releaseGate = async () => {
    const now = Date.now();
    const at = Math.max(now, nextStartAt);
    nextStartAt = at + staggerMs;
    const wait = at - now;
    if (wait > 0) {
      await cardCrawlDelay(wait);
    }
  };

  const scrapeOne = async (tab) => {
    const row = {
      sweepId,
      tabId: tab.id,
      pageUrl: redactUrl(tab.url),
      links: 0,
      pageLinks: 0,
      descendPages: 0,
      capped: false,
      truncated: false,
      incomplete: false,
      budgetMs: 0,
      done: 0,
      total: 0,
      queued: 0,
      itemIds: [],
      moved: false,
      verdict: null,
      error: null,
      ms: 0
    };
    const started = Date.now();
    let job = null;
    try {
      const linkStats = {};
      const links = await collectCardCrawlLinks(tab.url, max, null, linkStats, { descend });
      row.links = links.length;
      row.descendPages = linkStats.descendPages || 0;


      row.pageLinks = typeof linkStats.seen === 'number' ? linkStats.seen : links.length;
      row.capped = !!linkStats.capped;
      if (links.length === 0) {


        row.verdict = 'NO LINKS';
        return row;
      }
      job = makeCardCrawlJob(`${sweepId}-t${tab.id}`);
      job.total = links.length;
      sweepJobs.push(job);
      activeCardCrawls.set(job.id, job);




      job.budgetMs = cardCrawlBudgetMs(links.length);
      row.budgetMs = job.budgetMs;
      try {
        await cardCrawlTimeout(Promise.race([runCardCrawl(job, links), job.cancellation]), job.budgetMs,
          'Listing crawl budget', () => stopCardCrawl(job));
      } catch (budgetError) {



        row.truncated = true;
        row.error = String((budgetError && budgetError.message) || budgetError);
      }
      row.done = job.done;
      row.total = job.total;
      row.queued = job.queued;


      row.gate = job.gate;


      row.cards = job.cards.slice();


      row.itemIds = job.cardQueueIds.slice();



      row.incomplete = row.capped || row.truncated;





      row.deduped = job.cards.reduce((n, card) => (
        !card.queued && (card.reasons || []).some(reason => String(reason).indexOf('deduped') !== -1)
          ? n + 1 : n
      ), 0);
      row.verdict = row.incomplete ? 'CAPPED'
        : (job.queued > 0 ? 'QUEUED' : (row.deduped > 0 ? 'IN LIBRARY' : 'NO MEDIA'));
      if (moveOnCompletion && !row.incomplete) {
        row.moved = await moveTabToCompleted(tab.id, groupTitle);
      }
    } catch (error) {
      row.verdict = 'FAILED';
      row.error = String((error && error.message) || error);
    } finally {
      if (job) {
        stopCardCrawl(job);
        await closeCardCrawlTabs(job).catch(() => {});
        activeCardCrawls.delete(job.id);
      }
      row.ms = Date.now() - started;
    }
    return row;
  };

  const worker = async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= pending.length) {
        return;
      }
      await releaseGate();
      const tab = pending[index];
      const row = await scrapeOne(tab);
      rows.push(row);
      noteCrawlLedger({
        key: listingTabKey(tab),
        sweepId,
        tabId: row.tabId,
        pageUrl: row.pageUrl,
        links: row.links,
        pageLinks: row.pageLinks,
        capped: row.capped,
        truncated: row.truncated,
        incomplete: row.incomplete,
        budgetMs: row.budgetMs,
        done: row.done,
        total: row.total,
        queued: row.queued,
        descendPages: row.descendPages,
        deduped: row.deduped || 0,
        gateChecks: (row.gate && row.gate.checks) || 0,
        gatePolls: (row.gate && row.gate.polls) || 0,
        gateWaits: (row.gate && row.gate.waits) || 0,
        gateMs: (row.gate && row.gate.ms) || 0,
        gatePeak: (row.gate && row.gate.peak) || 0,
        verdict: row.verdict,
        moved: row.moved,
        ms: row.ms
      });
      logNativeEvent('listing-crawl-summary', {
        sweepId, tabId: row.tabId, pageUrl: row.pageUrl, links: row.links,
        pageLinks: row.pageLinks, capped: row.capped, truncated: row.truncated,
        incomplete: row.incomplete, budgetMs: row.budgetMs,
        done: row.done, total: row.total, queued: row.queued,
        descendPages: row.descendPages,
        deduped: row.deduped || 0,
        gate: row.gate || null,
        verdict: row.verdict, moved: row.moved, ms: row.ms
      });
      safeSendMessage({
        action: 'crawlCardsProgress',
        jobId: sweepId,
        listing: row.pageUrl,
        done: rows.length,
        total: pending.length,
        queued: rows.reduce((sum, item) => sum + item.queued, 0)
      });
    }
  };

  try {
    await cardCrawlTimeout(
      Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, () => worker())),
      listingCrawlBudgetMs(pending.length),
      'Listing crawl overall timeout',
      () => sweepJobs.forEach(job => stopCardCrawl(job))
    );
    const totals = rows.reduce((acc, row) => ({
      tabs: acc.tabs + 1,
      links: acc.links + row.links,
      pageLinks: acc.pageLinks + (row.pageLinks || 0),
      capped: acc.capped + (row.capped ? 1 : 0),
      incomplete: acc.incomplete + (row.incomplete ? 1 : 0),
      done: acc.done + row.done,
      total: acc.total + row.total,
      queued: acc.queued + row.queued,
      moved: acc.moved + (row.moved ? 1 : 0),
      failed: acc.failed + (row.verdict === 'FAILED' ? 1 : 0),


      descendPages: acc.descendPages + (row.descendPages || 0),
      deduped: acc.deduped + (row.deduped || 0),
      gateChecks: acc.gateChecks + ((row.gate && row.gate.checks) || 0),
      gatePolls: acc.gatePolls + ((row.gate && row.gate.polls) || 0),
      gateWaits: acc.gateWaits + ((row.gate && row.gate.waits) || 0),
      gateMs: acc.gateMs + ((row.gate && row.gate.ms) || 0),
      gatePeak: Math.max(acc.gatePeak, (row.gate && row.gate.peak) || 0),
      gateGaveUp: acc.gateGaveUp + ((row.gate && row.gate.gaveUp) || 0)
    }), { tabs: 0, links: 0, pageLinks: 0, capped: 0, incomplete: 0, done: 0, total: 0, queued: 0, moved: 0, failed: 0, descendPages: 0, deduped: 0, gateChecks: 0, gatePolls: 0, gateWaits: 0, gateMs: 0, gatePeak: 0, gateGaveUp: 0 });
    respond({
      success: true,
      sweepId,
      concurrency,
      staggerMs,
      groupTitle,
      seen: candidates.length,
      skipped: candidates.length - fresh.length,
      tabs: rows,
      totals,
      ledger: crawlLedger.slice(-12)
    });
  } catch (error) {
    logNativeEvent('card-failed', {
      pageUrl: sweepId, stage: 'sweep', sweepId, error: String((error && error.message) || error)
    });
    respond({
      success: false,
      sweepId,
      error: String((error && error.message) || error),
      tabs: rows,
      skipped: candidates.length - fresh.length
    });
  }
  return;
}
}




async function handleMsgCrawlCardsLedger(request, respond, _sender) {
{
  await hydrateCrawlLedger();
  const limit = crawlIntParam(request.limit, 40, 1, CRAWL_LEDGER_LIMIT);
  const ledger = crawlLedger.slice(-limit);
  respond({
    success: true,
    ledger,
    scrapedTabs: new Set(ledger.filter(row => row.verdict !== 'FAILED' && row.verdict !== 'NO LINKS')
      .map(row => row.key)).size,
    payloads: ledger.reduce((sum, row) => sum + (row.queued || 0), 0)
  });
  return;
}
}











async function handleMsgSelfBroadcast(request, respond, _sender) {

  respond({ success: true });
  return;
}

async function handleMsgRunStart(request, respond, _sender) {
{



  reportRunStart(request.pageUrl, request.detected);
  respond({ success: true });
  return;
}
}

async function handleMsgFunnelReport(request, respond, _sender) {
{
  funnelReport(request.pageUrl, request.payload);
  respond({ success: true });
  return;
}
}

async function handleMsgNativeStatus(request, respond, _sender) {
{
  if (await torBuildReady()) {
    respond({
      success: false,
      torBuild: true,
      error: 'native tools disabled in this build (yt-dlp and ffmpeg would leave the Tor circuit)'
    });
    return;
  }
  try {
    const response = await nativeRequest({ action: 'ping' }, 15000);






    const library = await hostLibraryTarget();
    respond({ ...response, success: response.success !== false, response, library });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgLogDiagnostic(request, respond, _sender) {
{



  logNativeEvent(request.event || 'diagnostic', request.detail || null);
  respond({ success: true });
  return;
}
}

async function handleMsgGetFailureLog(request, respond, _sender) {
{
  respond({ success: true, entries: await getFailureLog() });
  return;
}
}

async function handleMsgClearFailureLog(request, respond, _sender) {
{
  await clearFailureLog();
  respond({ success: true });
  return;
}
}














async function tabIdForDownloadRetry(record) {
  const url = record && (record.url || (record.urls && record.urls[0]));
  if (!url) return null;
  if (!isOnionUrl(url)) {
    return Number.isFinite(record.tabId) ? record.tabId : null;
  }


  return await tabIdForPageUrl(record.pageUrl || url).catch(() => null);
}

async function handleMsgDownloadInlineData(request, respond, _sender) {
{
  const mediaInfo = request.mediaInfo || {};
  const url = typeof mediaInfo.url === 'string' ? mediaInfo.url : '';
  const filename = typeof mediaInfo.filename === 'string' ? mediaInfo.filename : '';
  if (!/^data:(?:image|video|audio)\/[a-z0-9][a-z0-9.+-]*;base64,/i.test(url) || url.length < 15000) {
    respond({ success: false, error: 'Not a supported inline media payload' });
    return;
  }
  if (!/^[a-z0-9_-]+\/[a-z0-9_-]+\.[a-z0-9]+$/i.test(filename)) {
    respond({ success: false, error: 'Invalid inline media filename' });
    return;
  }
  const settings = await chrome.storage.local.get('autoDownloadEnabled');
  if (settings.autoDownloadEnabled === false) {
    respond({ success: true, skipped: true });
    return;
  }
  const blob = await (await fetchWithTimeout(url, { timeoutMs: FETCH_CHUNK_TIMEOUT_MS })).blob();
  const hash = await hashBlob(blob);
  const existing = await findContentHash(hash);
  if (existing) {
    respond({
      success: true,
      skipped: true,
      reason: 'duplicate-content',
      savedPath: existing.savedPath,
      unverified: existing.receiptVerified === false
    });
    return;
  }



  while (contentHashesInFlight.has(hash)) {
    const completion = contentHashCompletions.get(hash);
    if (!completion) {
      respond({
        success: true,
        skipped: true,
        reason: 'duplicate-content',
        savedPath: null
      });
      return;
    }
    await completion;
    const landed = await findContentHash(hash);
    if (landed) {
      respond({
        success: true,
        skipped: true,
        reason: 'duplicate-content',
        savedPath: landed.savedPath,
        unverified: landed.receiptVerified === false
      });
      return;
    }
  }
  contentHashesInFlight.add(hash);
  let completeInflight;
  contentHashCompletions.set(hash, new Promise(resolve => { completeInflight = resolve; }));
  try {
    let outputFilename = filename;
    const title = sanitizeFilename(mediaInfo.title || '').replace(/[. ]+$/, '');
    if (title && title !== 'downloaded_media' && !GENERIC_FILENAME_PATTERN.test(title)) {
      const folder = filename.split('/')[0];
      const extension = filename.split('.').pop();
      outputFilename = `${folder}/${title} [${shortUrlHash(url).slice(0, 8)}].${extension}`;
    }


    let downloadUrl = url;
    try {
      downloadUrl = URL.createObjectURL(blob);
    } catch (error) {
      console.warn('URL.createObjectURL failed; falling back to data URL:', error.message);
    }
    const headerPairs = await downloadHeaderPairs(url, mediaInfo.pageUrl);
    const headerRuleId = await applyDownloadHeaders(url, headerPairs);
    try {
      if (headerPairs.length > 0) {
        await chrome.downloads.download({
          url: downloadUrl,
          filename: outputFilename,
          saveAs: false,
          headers: headerPairs
        });
      } else {
        await chrome.downloads.download({ url: downloadUrl, filename: outputFilename, saveAs: false });
      }
    } catch (error) {


      await chrome.downloads.download({ url: downloadUrl, filename: outputFilename, saveAs: false });
    }



    setTimeout(() => clearDownloadHeaders(headerRuleId), 15000);


    if (downloadUrl !== url) {
      setTimeout(() => {
        try { URL.revokeObjectURL(downloadUrl); } catch (error) {   }
      }, 30000);
    }


    await rememberContentHash(hash, outputFilename, outputFilename, false);
    respond({ success: true });
  } finally {
    contentHashesInFlight.delete(hash);
    completeInflight();
    contentHashCompletions.delete(hash);
  }
  return;
}
}

async function handleMsgDownloadWithYtDlp(request, respond, _sender) {
{
  if (!request.url) {
    respond({ success: false, error: 'downloadWithYtDlp requires url' });
    return;
  }
  try {
    const result = await startYtDlpDownload(request.url, request.playlist === true, request.force === true);
    respond(result);
  } catch (error) {
    logFailure('downloadWithYtDlp', error, { url: request.url });
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgDownloadRelatedWithYtDlp(request, respond, _sender) {
{




  if (!request.url) {
    respond({ success: false, error: 'downloadRelatedWithYtDlp requires url' });
    return;
  }
  try {
    const settings = await chrome.storage.local.get('maxRelatedPages');
    const limit = request.limit !== undefined
      ? Number(request.limit)
      : (settings.maxRelatedPages !== undefined
        ? Number(settings.maxRelatedPages)
        : DEFAULT_SETTINGS.maxRelatedPages);
    if (!Number.isFinite(limit) || limit <= 0) {
      respond({ success: false, error: 'Related downloads are disabled: set "Max Related Pages" above 0 in Options' });
      return;
    }

    const pageResponse = await fetchWithTimeout(request.url, { credentials: 'include', timeoutMs: FETCH_PAGE_TIMEOUT_MS });
    if (!pageResponse.ok) {
      throw new Error(`Could not read the page (HTTP ${pageResponse.status})`);
    }
    const links = extractVideoPageLinks(await pageResponse.text(), request.url).slice(0, limit);
    if (links.length === 0) {
      respond({ success: false, error: 'No related video pages found on this page' });
      return;
    }




    const direct = [];
    const pageLinks = [];
    for (const link of links) {
      const file = epornerDirectUrl(link.url);
      if (file) {
        direct.push({ file, title: link.title });
      } else {
        pageLinks.push(link);
      }
    }

    let queuedDirectly = 0;
    for (const item of direct) {
      const id = await downloadEngine.addToQueue({
        url: item.file,
        pageUrl: request.url,
        title: item.title || null,
        site: deriveSiteName(item.file),
        force: request.force === true
      });
      if (id) {
        queuedDirectly += 1;
      }
    }

    const result = pageLinks.length > 0
      ? await startYtDlpDownload(pageLinks.map(link => link.url), false, request.force === true)
      : { success: true, downloadId: null, count: 0, skipped: 0 };
    console.log('Related download queued:', queuedDirectly, 'direct,', pageLinks.length, 'page(s)');
    respond({
      ...result,
      count: direct.length + pageLinks.length,
      queuedDirectly,
      titles: links.map(link => link.title).filter(Boolean)
    });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgCancelYtDlp(request, respond, _sender) {
{
  try {
    respond(await stopYtDlpJob(request.jobId, request.downloadId));
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgCancelAllDownloads(request, respond, _sender) {
{
  try {
    respond(Object.assign({ success: true }, await downloadEngine.cancelAll()));
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgOpenFolderNative(request, respond, _sender) {


{
  try {
    const host = await nativeRequest({ action: 'openFolder', path: request.path }, 15000);
    respond(host && host.success === false ? host : { success: true });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgRetryAllFailed(request, respond, _sender) {
{
  try {
    respond(Object.assign({ success: true }, await downloadEngine.retryAllFailed()));
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgPauseDownload(request, respond, _sender) {
  await downloadEngine.pauseDownload(request.downloadId);
  respond({ success: true });
  return;
}

async function handleMsgResumeDownload(request, respond, _sender) {
  await downloadEngine.resumeDownload(request.downloadId);
  respond({ success: true });
  return;
}

async function handleMsgCancelDownload(request, respond, _sender) {
  await downloadEngine.cancelDownload(request.downloadId);
  respond({ success: true });
  return;
}

async function handleMsgGetLibraryDownloads(request, respond, _sender) {
{


  const all = await downloadEngine.storage.getAllDownloads();
  all.sort((a, b) => (b.startTime || 0) - (a.startTime || 0));
  respond({ success: true, downloads: all });
  return;
}
}

async function handleMsgOpenDownload(request, respond, _sender) {
{


  const all = await downloadEngine.storage.getAllDownloads();
  const download = all.find(entry => entry.id === request.downloadId);
  if (!download) {
    respond({ success: false, error: 'Unknown download' });
    return;
  }
  const filename = download.savedPath || download.filename;
  const results = await new Promise(resolve =>
    chrome.downloads.search({ filename, limit: 1 }, resolve));
  if (results && results.length > 0) {
    try {
      if (typeof chrome.downloads.open === 'function') {
        chrome.downloads.open(results[0].id);
      } else {




        const fileUrl = toFileUrl(results[0].filename);
        if (!fileUrl) {
          respond({ success: false, error: 'saved path is not an absolute file path' });
          return;
        }
        chrome.tabs.create({ url: fileUrl, active: true });
      }
      respond({ success: true });
    } catch (openError) {
      respond({ success: false, error: 'Failed to open download: ' + openError.message });
    }
  } else {
    respond({ success: false, error: 'File not found in browser downloads' });
  }
  return;
}
}

async function handleMsgRetryDownload(request, respond, _sender) {
{




  const all = await downloadEngine.storage.getAllDownloads();
  const record = all.find(entry => entry.id === request.downloadId);
  if (!record) {
    respond({ success: false, error: 'Unknown download' });
    return;
  }
  if (!record.url && !(record.urls && record.urls.length > 0)) {
    respond({ success: false, error: 'This record has no URL left to retry' });
    return;
  }
  const retried = await downloadEngine.addToQueue({
    url: record.url,
    urls: record.urls || null,
    kind: record.kind || null,
    mimeType: record.mimeType || null,
    title: record.title || null,
    sharedFallbackTitle: record.sharedFallbackTitle || null,
    metadata: record.metadata || null,
    contentDispositionName: record.contentDispositionName || null,
    site: record.site || null,
    tags: record.tags || null,
    origin: record.origin || null,
    chaseDepth: record.chaseDepth || 0,
    chaseUrl: record.chaseUrl || null,
    runId: record.runId || null,
    sourceTabs: record.sourceTabs || null,
    sourceTabIds: record.sourceTabIds || null,
    quality: record.quality || null,
    qualityMetadata: record.qualityMetadata || null,
    qualityAlternatives: record.qualityAlternatives || null,



    pageUrl: record.pageUrl || (await activeTabUrl()),
    tabId: await tabIdForDownloadRetry(record),
    thumbnail: record.thumbnail || null,
    force: true
  });
  if (!retried) {
    respond({ success: false, error: 'Could not queue the retry' });
    return;
  }

  await downloadEngine.deleteDownload(record.id).catch(() => {});
  respond({ success: true, downloadId: retried });
  return;
}
}

async function handleMsgBypassDownload(request, respond, _sender) {
{




  const all = await downloadEngine.storage.getAllDownloads();
  const record = all.find(entry => entry.id === request.downloadId);
  if (!record) {
    respond({ success: false, error: 'Unknown download' });
    return;
  }
  if (!record.url && !(record.urls && record.urls.length > 0)) {
    respond({ success: false, error: 'This record has no URL left to bypass' });
    return;
  }
  const queued = await downloadEngine.addToQueue({
    url: record.url,
    urls: record.urls || null,
    kind: record.kind || null,
    mimeType: record.mimeType || null,
    title: record.title || null,
    sharedFallbackTitle: record.sharedFallbackTitle || null,
    metadata: record.metadata || null,
    contentDispositionName: record.contentDispositionName || null,
    site: record.site || null,
    tags: record.tags || null,
    origin: record.origin || null,
    chaseDepth: record.chaseDepth || 0,
    chaseUrl: record.chaseUrl || null,
    runId: record.runId || null,
    sourceTabs: record.sourceTabs || null,
    sourceTabIds: record.sourceTabIds || null,
    quality: record.quality || null,
    qualityMetadata: record.qualityMetadata || null,
    qualityAlternatives: record.qualityAlternatives || null,
    pageUrl: record.pageUrl || (await activeTabUrl()),
    tabId: await tabIdForDownloadRetry(record),
    thumbnail: record.thumbnail || null,
    bypass: true,
    force: true
  });
  if (!queued) {
    respond({ success: false, error: 'Could not queue the bypass' });
    return;
  }
  await downloadEngine.deleteDownload(record.id).catch(() => {});
  respond({ success: true, downloadId: queued });
  return;
}
}

async function handleMsgRemoveDownload(request, respond, _sender) {
{




  const all = await downloadEngine.storage.getAllDownloads();
  const download = all.find(entry => entry.id === request.downloadId);
  await downloadEngine.deleteDownload(request.downloadId);
  if (download) {
    for (const key of dedupKeysForRecord(download)) {
      await forgetDownloadKey(key);
    }
  }
  respond({ success: true });
  return;
}
}

async function handleMsgGetActiveDownloads(request, respond, _sender) {
{

  await downloadEngine.recoverPendingDownloads();





  const hubReconcile = await reconcileHubRows().catch(() => null);
  const active = await downloadEngine.getActiveDownloads();




  const all = await downloadEngine.storage.getAllDownloads();
  const finished = all
    .filter(download => download.status !== 'pending' && download.status !== 'downloading')
    .sort((a, b) => (b.startTime || 0) - (a.startTime || 0))
    .slice(0, 8);


  const finishedCount = all.filter(download =>
    ['complete', 'complete-no-path', 'failed', 'cancelled', 'skipped'].includes(download.status)).length;




  const statusCounts = {};
  for (const download of all) {
    statusCounts[download.status] = (statusCounts[download.status] || 0) + 1;
  }
  respond({
    success: true,
    downloads: active.concat(finished),
    finishedCount,
    statusCounts,
    hubReconcile,





    engineConcurrency: downloadEngine.concurrentDownloads,
    engineConcurrencyBase: downloadEngine.configuredConcurrency,
    engineConcurrencyHalved: downloadEngine.torHalvedConcurrency === true
  });
  return;
}
}

async function handleMsgGetStats(request, respond, _sender) {
{
  const stats = await downloadEngine.storage.getStats();
  respond({ success: true, stats });
  return;
}
}

async function handleMsgClearStatistics(request, respond, _sender) {
{



  await chrome.storage.local.set({ statsResetAt: Date.now() });
  respond({ success: true });
  return;
}
}

async function handleMsgClearFailedDownloads(request, respond, _sender) {
{




  const all = await downloadEngine.storage.getAllDownloads();
  const failed = all.filter(record =>
    record && (record.status === 'failed' || record.status === 'cancelled'));
  for (const record of failed) {
    for (const key of dedupKeysForRecord(record)) {
      await forgetDownloadKey(key);
    }
    await downloadEngine.cancelDownload(record.id);
  }
  respond({ success: true, count: failed.length });
  return;
}
}

async function handleMsgClearFinishedDownloads(request, respond, _sender) {
{


  const all = await downloadEngine.storage.getAllDownloads();
  const finished = all.filter(record => record && [
    'complete', 'complete-no-path', 'failed', 'cancelled', 'skipped'
  ].includes(record.status));
  let cleared = 0;
  for (const record of finished) {


    try {
      if (record.status === 'failed' || record.status === 'cancelled') {
        for (const key of dedupKeysForRecord(record)) {
          await forgetDownloadKey(key);
        }
      }
      await downloadEngine.deleteDownload(record.id);
      cleared += 1;
    } catch (error) {
      console.warn('Could not clear record', record.id, error.message);
    }
  }
  const browserHistory = await chrome.downloads.search({});
  const extensionHistory = browserHistory.filter(item =>
    item.byExtensionId === chrome.runtime.id && item.state !== 'in_progress');
  let browserCleared = 0;
  for (const item of extensionHistory) {


    try {
      await chrome.downloads.erase({ id: item.id });
      browserCleared += 1;
    } catch (error) {
      console.warn('Could not erase download entry', item.id, error.message);
    }
  }
  respond({
    success: true,
    count: cleared,
    browserCount: browserCleared,
    browserFound: extensionHistory.length
  });
  return;
}
}











async function handleMsgToggleAdBlocking(request, respond, _sender) {
{
  const key = request.action === 'toggleAdBlocking' ? 'adBlockingEnabled' : 'trackersEnabled';
  await chrome.storage.local.set({ [key]: request.enabled });
  await adFilterEngine.syncWithSettings();
  respond({ success: true });
  return;
}
}

async function handleMsgToggleAutoDownload(request, respond, _sender) {
{
  await chrome.storage.local.set({ autoDownloadEnabled: request.enabled });
  respond({ success: true });
  return;
}
}

async function handleMsgToggleAutoScrollFeeds(request, respond, _sender) {
{
  await chrome.storage.local.set({ autoScrollFeeds: request.enabled });
  respond({ success: true });
  return;
}
}

async function handleMsgUpdateSettings(request, respond, _sender) {
{






  const stored = {};
  const rejected = [];
  for (const [key, value] of Object.entries(request.settings || {})) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) {
      rejected.push(key);
      continue;
    }



    if (key === 'hubUrl' && typeof value === 'string' && value) {
      let parsed = null;
      try { parsed = new URL(value); } catch { parsed = null; }
      if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
        rejected.push(key);
        continue;
      }
    }
    if (key === 'torProxy' && typeof value === 'string' && value &&


        !/^socks(?:4a?|5h?):\/\/[^\s/]+:\d+$/.test(value)) {
      rejected.push(key);
      continue;
    }
    stored[key] = NUMERIC_SETTING_RANGES[key] ? coerceNumericSetting(value, key) : value;
  }
  if (Object.keys(stored).length > 0) {
    await chrome.storage.local.set(stored);
  }
  await downloadEngine.loadSettings();


  if (request.settings.torSocks !== undefined) {
    torSocksCache = null;
  }
  if (request.settings.adBlockingEnabled !== undefined ||
      request.settings.trackersEnabled !== undefined) {
    await adFilterEngine.syncWithSettings();
  }
  respond({ success: true, rejected });
  return;
}
}

async function handleMsgStorageLocation(request, respond, _sender) {
{
  await chrome.storage.local.set({ storageLocation: request.location });
  respond({ success: true });
  return;
}
}

async function handleMsgSuppressDialogs(request, respond, _sender) {
{




  if (request.tabId == null) {
    respond({ success: false, error: 'suppressDialogs requires tabId' });
    return;
  }
  respond({ success: await suppressPageDialogs(request.tabId) });
  return;
}
}











async function handleMsgDriveScroll(request, respond, sender) {
{


  const target = request.tabId || (sender && sender.tab && sender.tab.id);
  if (!target) {
    respond({ success: false, error: 'driveScroll needs a tab' });
    return;
  }
  try {
    respond(await chrome.tabs.sendMessage(target, { action: 'driveScroll' }, { frameId: 0 }) || { success: true });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgEnsureSniffer(request, respond, _sender) {
{








  await restoreDetectedMedia();
  respond({ success: true });
  return;
}
}

async function handleMsgDownload(request, respond, sender) {
{


  let tabId = sender && sender.tab && sender.tab.id;
  const dlOpts = request.downloadOptions || {};




  if (tabId == null && dlOpts.pageUrl) {
    tabId = await tabIdForPageUrl(dlOpts.pageUrl).catch(() => null);
  }


  dlOpts.tabId = tabId != null ? tabId : null;
  request.downloadOptions = dlOpts;


  if (tabId != null) {
    const preferred = preferFullStream(tabId, dlOpts.url);
    if (preferred && preferred !== dlOpts.url) {
      dlOpts.url = preferred;
      if (Array.isArray(dlOpts.urls)) { dlOpts.urls = [preferred]; }
      request.downloadOptions = dlOpts;
    }
  }


  if (dlOpts.url && !dlOpts.urls && /^https?:/i.test(dlOpts.url) && looksLikePageUrl(dlOpts.url)) {
    const resolved = await resolvePageToMedia(dlOpts.url, dlOpts.tabId);
    if (resolved && resolved.url) {
      dlOpts.url = resolved.url;
      if (!dlOpts.title && resolved.title) { dlOpts.title = resolved.title; }
      if (!dlOpts.site && resolved.site) { dlOpts.site = resolved.site; }
      if (!dlOpts.tags && resolved.tags) { dlOpts.tags = resolved.tags; }
      if (!dlOpts.pageUrl && resolved.pageUrl) { dlOpts.pageUrl = resolved.pageUrl; }
      request.downloadOptions = dlOpts;
    }
  }

  if (dlOpts.url && !dlOpts.urls) {
    const direct = epornerDirectUrl(dlOpts.url);
    if (direct) {
      dlOpts.url = direct;
      request.downloadOptions = dlOpts;
    }
  }
  const dedupeReport = {};
  const downloadId = await downloadEngine.addToQueue(request.downloadOptions, dedupeReport);
  respond({
    success: true,
    downloadId,
    deduped: dedupeReport.deduped || null,
    junk: dedupeReport.junk || null,
    dropClass: dedupeReport.dropClass || null,
    qualityUpgrade: dedupeReport.qualityUpgrade || null,
    signatureExpired: dedupeReport.signatureExpired === true
  });
  return;
}
}

async function handleMsgPopupVisible(request, respond, _sender) {
{
  markPopupVisible();
  respond({ success: true });
  return;
}
}

async function handleMsgOpenSidePanel(request, respond, _sender) {
{
  respond({ success: await openSidePanel().catch(() => false) });
  return;
}
}

async function handleMsgOpenSidePanelPopup(request, respond, _sender) {
{


  try {
    await chrome.action.openPopup();
    respond({ success: true });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgContextDownload(request, respond, sender) {
{
  const dlUrl = String(request.url || '');
  if (!dlUrl) {
    respond({ success: false, error: 'contextDownload requires url' });
    return;
  }
  try {
    const tabId = request.tabId != null ? request.tabId : (sender && sender.tab && sender.tab.id);
    const downloadId = await downloadEngine.addToQueue({
      url: dlUrl,
      pageUrl: request.pageUrl || null,
      tabId: tabId != null ? tabId : null,
      title: request.title || null,
      fromSurface: 'context-menu'
    }, {});
    respond({ success: true, downloadId });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgContextRelated(request, respond, sender) {
{

  const pageUrl = String(request.url || request.pageUrl || '');
  if (!pageUrl) {
    respond({ success: false, error: 'contextRelated requires url' });
    return;
  }
  respond(await new Promise(resolve =>
    handleMessage({ action: 'downloadRelatedWithYtDlp', url: pageUrl }, sender, resolve)));
  return;
}
}

async function handleMsgContextWidepipe(request, respond, _sender) {
{

  const url = String(request.url || '');
  if (!url) {
    respond({ success: false, error: 'contextWidepipe requires url' });
    return;
  }
  await chrome.storage.local.set({
    pendingWidepipeUrl: url,
    pendingWidepipePage: request.pageUrl || null
  });
  const opened = await openSidePanel().catch(() => false);
  respond({ success: true, opened, url });
  return;
}
}

async function handleMsgEnsureContentScript(request, respond, _sender) {
{




  if (request.tabId == null) {
    respond({ success: false, error: 'ensureContentScript requires tabId' });
    return;
  }
  try {




    await chrome.scripting.executeScript({
      target: { tabId: request.tabId, allFrames: true },
      files: ['lib/drop-classes.js', 'lib/host-normalizer.js', 'content.js']
    });
    respond({ success: true });
  } catch (frameError) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: request.tabId, allFrames: false },
        files: ['lib/drop-classes.js', 'lib/host-normalizer.js', 'content.js']
      });
      respond({ success: true });
    } catch (error) {
      respond({ success: false, error: error.message });
    }
  }
  return;
}
}

async function handleMsgRedGifsResolve(request, respond, _sender) {
{



  try {
    const slug = redGifsSlug(request.slug ? `https://www.redgifs.com/watch/${request.slug}` : request.url);
    if (!slug) {
      respond({ success: false, error: 'no redgifs id in that url' });
      return;
    }
    const watchUrl = `https://www.redgifs.com/watch/${slug}`;
    const [media, title] = await Promise.all([
      redGifsMediaUrl(watchUrl),
      resolveSiteTitle(watchUrl).catch(() => null)
    ]);
    respond({ success: Boolean(media), media, title, slug });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}











async function handleMsgWidepipeTargets(request, respond, _sender) {
{
  const targets = await fetchWidepipeTargets();
  respond({ success: true, target: widepipeTargetFor(request.url, targets), targets });
  return;
}
}

async function handleMsgAcquireWithWidepipe(request, respond, _sender) {
{
  try {
    const jobId = await startWidepipeAcquire(request);
    respond({ success: true, jobId });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgWidevineDeviceImport(request, respond, _sender) {



{
  const b64 = String(request.bytes || '').trim();
  if (!b64) {
    respond({ success: false, error: 'no device bytes' });
    return;
  }
  widevineDeviceMemory = b64;
  await chrome.storage.local.set({
    widevineDeviceFingerprint: String(request.fingerprint || '')
  }).catch(() => {});
  respond({ success: true });
  return;
}
}

async function handleMsgWidevineDeviceClear(request, respond, _sender) {
{
  widevineDeviceMemory = null;
  await chrome.storage.local.remove('widevineDeviceB64').catch(() => {});
  await chrome.storage.local.remove('widevineDeviceFingerprint').catch(() => {});
  respond({ success: true });
  return;
}
}

async function handleMsgWidevineDeviceFingerprint(request, respond, _sender) {
{



  if (!widevineDeviceMemory) {
    await takeWidevineDeviceBlob();
  }
  if (widevineDeviceMemory) {
    const have = await chrome.storage.local
      .get('widevineDeviceFingerprint').catch(() => ({}));
    if (!have.widevineDeviceFingerprint) {
      await chrome.storage.local.set({
        widevineDeviceFingerprint:
          `Device blob migrated from storage (${widevineDeviceMemory.length} chars).`
      }).catch(() => {});
    }
  }
  const stored = await chrome.storage.local
    .get('widevineDeviceFingerprint').catch(() => ({}));
  respond({
    success: true,
    fingerprint: stored.widevineDeviceFingerprint || null,
    inMemory: Boolean(widevineDeviceMemory)
  });
  return;
}
}


























const OFFSCREEN_MERGE_BATCH_BYTES = 4 * 1024 * 1024;
const OFFSCREEN_MERGE_ANSWER_MS = 120000;

function offscreenMergeLaneAvailable() {





  return Boolean(chrome.offscreen
    && typeof chrome.offscreen.createDocument === 'function'
    && chrome.runtime
    && typeof chrome.runtime.connect === 'function');
}

let offscreenMergeDocument = null;

function resetOffscreenMergeDocument() {


  offscreenMergeDocument = null;
}

async function ensureOffscreenMergeDocument() {
  if (offscreenMergeDocument) {
    return offscreenMergeDocument;
  }
  offscreenMergeDocument = (async () => {



    if (typeof chrome.offscreen.hasDocument === 'function'
        && await chrome.offscreen.hasDocument()) {
      return;
    }
    try {
      await chrome.offscreen.createDocument({
        url: chrome.runtime.getURL('offscreen-merge.html'),
        reasons: ['BLOBS'],
        justification: 'Merged blob downloads: a service worker cannot call URL.createObjectURL, so the offscreen document mints the blob URL for chrome.downloads.'
      });
    } catch (error) {
      if (!/duplicate/i.test(String((error && error.message) || error))) {
        throw error;
      }
    }
  })().catch((error) => {

    resetOffscreenMergeDocument();
    throw error;
  });
  return offscreenMergeDocument;
}






function mergeBytesView(part) {
  if (part && part.buffer && typeof part.byteLength === 'number') {
    return new Uint8Array(part.buffer, part.byteOffset || 0, part.byteLength);
  }
  if (part && typeof part.byteLength === 'number') {
    return new Uint8Array(part);
  }
  return new Uint8Array(0);
}

function encodeMergePart(part) {
  let binary = '';
  for (let offset = 0; offset < part.byteLength; offset += 0x8000) {
    binary += String.fromCharCode.apply(null, part.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

async function downloadViaOffscreenDocument(chunks, mime, downloadOptions) {
  await ensureOffscreenMergeDocument();
  let port;
  try {
    port = chrome.runtime.connect();
  } catch (error) {
    resetOffscreenMergeDocument();
    throw error;
  }
  if (port.onDisconnect && typeof port.onDisconnect.addListener === 'function') {
    port.onDisconnect.addListener(resetOffscreenMergeDocument);
  }
  let keepPort = false;
  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      let backstop = null;
      const finish = (fn, value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const revokeRemote = (url) => {
        try { port.postMessage({ type: 'revoke', url }); } catch (error) {

        }
      };
      const startBackgroundDownload = (message) => {



        if (!chrome.downloads || typeof chrome.downloads.download !== 'function') {
          revokeRemote(message.url);
          finish(reject, new Error('chrome.downloads unavailable in the worker'));
          return;
        }
        keepPort = true;
        Promise.resolve().then(() => chrome.downloads.download({
          url: message.url,
          filename: message.filename,
          conflictAction: message.conflictAction || 'uniquify',
          saveAs: false
        })).then((chromeDownloadId) => {
          const onChange = (delta) => {
            if (delta.id !== chromeDownloadId || !delta.state) {
              return;
            }
            const state = delta.state.current;
            if (state !== 'complete' && state !== 'interrupted') {
              return;
            }
            if (backstop !== null) { clearTimeout(backstop); backstop = null; }
            chrome.downloads.onChanged.removeListener(onChange);
            revokeRemote(message.url);
            try { port.disconnect(); } catch (error) {   }
          };
          if (chrome.downloads.onChanged) {
            chrome.downloads.onChanged.addListener(onChange);
          }
          backstop = setTimeout(() => {
            if (chrome.downloads.onChanged) {
              chrome.downloads.onChanged.removeListener(onChange);
            }
            revokeRemote(message.url);
            try { port.disconnect(); } catch (error) {   }
          }, OBJECT_URL_BACKSTOP_MS);
          finish(resolve, chromeDownloadId);
        }).catch((error) => {
          revokeRemote(message.url);
          finish(reject, new Error(String((error && error.message) || error)));
        });
      };
      const onMessage = (message) => {
        if (!message || typeof message !== 'object') {
          return;
        }
        if (message.type === 'saved') {
          finish(resolve, message.chromeDownloadId);
        } else if (message.type === 'blob-url') {
          startBackgroundDownload(message);
        } else if (message.type === 'error') {
          finish(reject, new Error(String(message.message || 'offscreen document refused')));
        }
      };
      const timer = setTimeout(() => {
        finish(reject, new Error(`offscreen document did not answer within ${OFFSCREEN_MERGE_ANSWER_MS}ms`));
      }, OFFSCREEN_MERGE_ANSWER_MS);
      port.onMessage.addListener(onMessage);
      let batch = [];
      let bytes = 0;
      const flush = () => {
        if (!batch.length) { return; }
        port.postMessage({ type: 'chunk-batch', parts: batch.map(encodeMergePart) });
        batch = [];
        bytes = 0;
      };
      try {
        for (const part of chunks) {
          const view = mergeBytesView(part);
          for (let offset = 0; offset < view.byteLength; offset += OFFSCREEN_MERGE_BATCH_BYTES) {
            const slice = view.subarray(offset, Math.min(offset + OFFSCREEN_MERGE_BATCH_BYTES, view.byteLength));
            if (batch.length && bytes + slice.byteLength > OFFSCREEN_MERGE_BATCH_BYTES) {
              flush();
            }
            batch.push(slice);
            bytes += slice.byteLength;
            if (bytes === OFFSCREEN_MERGE_BATCH_BYTES) {
              flush();
            }
          }
        }
        flush();
        port.postMessage({
          type: 'save',
          mime: mime || 'application/octet-stream',
          filename: downloadOptions.filename,
          conflictAction: downloadOptions.conflictAction || 'uniquify'
        });
      } catch (error) {
        finish(reject, error);
      }
    });
  } finally {


    resetOffscreenMergeDocument();
    if (!keepPort) {
      try {
        port.disconnect();
      } catch (error) {

      }
    }
  }
}






const objectUrlRevocations = new Map();
const OBJECT_URL_BACKSTOP_MS = 600000;

function scheduleObjectUrlRevocation(downloadId, objectUrl) {
  if (!objectUrl) {
    return;
  }
  if (downloadId !== null && downloadId !== undefined &&
      chrome.downloads && chrome.downloads.onChanged) {
    objectUrlRevocations.set(downloadId, objectUrl);
    return;
  }
  setTimeout(() => URL.revokeObjectURL(objectUrl), OBJECT_URL_BACKSTOP_MS);
}




if (typeof chrome !== 'undefined' && chrome.downloads && chrome.downloads.onChanged) {
  chrome.downloads.onChanged.addListener((delta) => {
    const url = objectUrlRevocations.get(delta.id);
    if (url === undefined) {
      return;
    }
    const state = delta.state && delta.state.current;
    if (state === 'complete' || state === 'interrupted') {
      objectUrlRevocations.delete(delta.id);
      try {
        URL.revokeObjectURL(url);
      } catch (error) {

      }
    }
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    OFFSCREEN_MERGE_BATCH_BYTES,
    OFFSCREEN_MERGE_ANSWER_MS,
    offscreenMergeLaneAvailable,
    ensureOffscreenMergeDocument,
    resetOffscreenMergeDocument,
    downloadViaOffscreenDocument,
    scheduleObjectUrlRevocation
  };
}















function looksLikeImageHead(b) {
  if (b[0] === 0xff && b[1] === 0xd8) return true;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true;
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return true;
  return b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;
}

function looksLikeSvgHead(b) {
  const head = new TextDecoder().decode(b.subarray(0, 512));
  return /<svg[\s>]/i.test(head);
}

function looksLikeJsonHead(b) {
  let i = 0;
  while (i < b.length && (b[i] === 9 || b[i] === 10 || b[i] === 13 || b[i] === 32)) i++;
  return b[i] === 0x7b || b[i] === 0x5b;
}



function looksLikeMarkupHead(b) {
  for (let i = 0; i < Math.min(b.length, 16); i++) {
    const c = b[i];
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
      continue;
    }
    return c === 0x3c;
  }
  return false;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    looksLikeImageHead,
    looksLikeSvgHead,
    looksLikeJsonHead,
    looksLikeMarkupHead
  };
}















const BYPASS_MEMORY_KEY = 'bypassLaneMemory';
const BYPASS_MEMORY_TTL_MS = 7 * 24 * 3600 * 1000;
const BYPASS_DEMOTE_AFTER = 3;



const BYPASS_BLOCKED_MARKERS = [
  'just a moment', 'cf-chl', 'enable javascript and cookies',
  'captcha', 'unusual traffic', 'access denied'
];
const BYPASS_ENTITLEMENT_MARKERS = [
  'hit subscribe', 'subscribe to unlock', 'pay-per-view',
  'members-only', 'member only', 'start free trial',
  'this video is for subscribers'
];

const BYPASS_STATUS = {
  ok: 'ok',
  noMedia: 'no-media',
  blocked: 'blocked',
  entitlement: 'entitlement',
  noExtractor: 'no-extractor'
};



const BYPASS_REASON_WORDS = {
  'ok': 'found text',
  'no-media': 'no readable text on any lane',
  'blocked': 'the site blocked the request (bot wall or hotlink gate)',
  'entitlement': 'members-only content — this needs the site session, not a bypass lane',
  'no-extractor': 'the page is an unrendered shell (no server-rendered text to read)'
};


const BYPASS_LANE_ORDER = [
  'amp', 'rss', 'archive-ph', 'wayback', 'session', 'meter-reset', 'bot-ua'
];

const bypassHosts = (typeof module !== 'undefined' && module.exports)
  ? require('./host-normalizer.js')
  : { normalizeHost, hostFromUrl };

function normalizeBypassHost(raw) {
  return bypassHosts.normalizeHost(raw);
}

function hostFromBypassUrl(url) {
  return bypassHosts.hostFromUrl(url);
}




function classifyArticleMiss(signal) {
  const status = signal && signal.status;
  const low = String((signal && signal.text) || '').slice(0, 200000).toLowerCase();
  const blocked = status === 401 || status === 403 || status === 429
    || BYPASS_BLOCKED_MARKERS.some(marker => low.includes(marker));
  const entitlement = BYPASS_ENTITLEMENT_MARKERS.some(marker => low.includes(marker));
  const shell = status === 200 && low.length < 20000
    && !low.includes('<video') && !low.includes('mediadefinitions')
    && !low.includes('plyr') && !low.includes('jwplayer');
  if (entitlement) {
    return BYPASS_STATUS.entitlement;
  }
  if (blocked) {
    return BYPASS_STATUS.blocked;
  }
  if (shell) {
    return BYPASS_STATUS.noExtractor;
  }
  return BYPASS_STATUS.noMedia;
}





class LaneAdvisor {
  constructor(store) {
    this.store = store
      || (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local)
      || null;
  }

  async _load() {
    if (!this.store) {
      return {};
    }
    try {
      const all = await this.store.get(BYPASS_MEMORY_KEY);
      const data = all && all[BYPASS_MEMORY_KEY];
      return data && typeof data === 'object' ? data : {};
    } catch (error) {
      return {};
    }
  }

  async _save(memory) {
    if (!this.store) {
      return;
    }
    try {
      await this.store.set({ [BYPASS_MEMORY_KEY]: memory });
    } catch (error) {

    }
  }

  async order(host, lanes) {
    const names = Array.isArray(lanes) ? lanes.slice() : [];
    if (!host || names.length === 0) {
      return names;
    }
    const memory = await this._load();
    const perHost = memory[host] || {};
    const now = Date.now();
    const fresh = {};
    for (const [lane, record] of Object.entries(perHost)) {
      if (!record || typeof record !== 'object') {
        continue;
      }
      const ts = Number(record.ts) || 0;
      if (now - ts < BYPASS_MEMORY_TTL_MS) {
        fresh[lane] = record;
      }
    }
    const counts = (record) => [Number(record.ok) || 0, Number(record.fail) || 0];
    const good = Object.entries(fresh)
      .filter(([, record]) => counts(record)[0] > 0 && counts(record)[1] < BYPASS_DEMOTE_AFTER)
      .sort((a, b) => (Number(b[1].ts) || 0) - (Number(a[1].ts) || 0))
      .map(([lane]) => lane)
      .filter(lane => names.includes(lane));
    const bad = Object.entries(fresh)
      .filter(([, record]) => counts(record)[1] >= BYPASS_DEMOTE_AFTER)
      .map(([lane]) => lane)
      .filter(lane => names.includes(lane));
    const rest = names.filter(lane => !good.includes(lane) && !bad.includes(lane));
    const ordered = good.concat(rest, bad);
    return ordered.length ? ordered : names;
  }

  async note(host, lane, ok) {
    if (!host || !lane) {
      return;
    }
    const memory = await this._load();
    const perHost = memory[host] || (memory[host] = {});
    let record = perHost[lane];
    if (!record || typeof record !== 'object') {
      record = { ok: 0, fail: 0, ts: 0 };
    }
    if (ok) {
      record.ok = (Number(record.ok) || 0) + 1;
      record.fail = 0;
    } else {
      record.fail = (Number(record.fail) || 0) + 1;
    }
    record.ts = Date.now();
    perHost[lane] = record;
    await this._save(memory);
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    normalizeBypassHost,
    hostFromBypassUrl,
    classifyArticleMiss,
    LaneAdvisor,
    BYPASS_STATUS,
    BYPASS_REASON_WORDS,
    BYPASS_LANE_ORDER,
    BYPASS_BLOCKED_MARKERS,
    BYPASS_ENTITLEMENT_MARKERS,
    BYPASS_MEMORY_KEY,
    BYPASS_MEMORY_TTL_MS,
    BYPASS_DEMOTE_AFTER
  };
}





function normalizeHost(raw) {
  let host = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!host) {
    return '';
  }
  host = host.split('/')[0].split('?')[0].split('#')[0];
  if (host.includes('@')) {
    host = host.split('@').pop();
  }
  if (host.startsWith('[')) {
    host = host.split(']')[0].replace(/^\[/, '');
  } else {
    host = host.split(':')[0];
  }
  host = host.replace(/\.+$/, '');
  if (host.startsWith('www.')) {
    host = host.slice(4);
  }
  try {
    const parsed = new URL('http://' + host);
    if (parsed.hostname) {
      host = parsed.hostname;
    }
  } catch (error) {

  }
  return host;
}

function hostFromUrl(url) {
  try {
    return normalizeHost(new URL(String(url || '')).host);
  } catch (error) {
    return '';
  }
}

function hostIs(rawHost, domain) {
  const host = normalizeHost(rawHost);
  const expected = normalizeHost(domain);
  return Boolean(host && expected && (host === expected || host.endsWith('.' + expected)));
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { normalizeHost, hostFromUrl, hostIs };
}



























const DROP_VOCAB = (typeof module !== 'undefined' && module.exports)
  ? require('./drop-classes.js').DROP_CLASSES
  : (typeof DROP_CLASSES !== 'undefined' ? DROP_CLASSES : null);

const ASSET_IDENTITY = Object.freeze({


  VOLATILE_QUERY: Object.freeze([
    'rnd', 'rand', 'random', 'token', 'ts', 'time', 'timestamp', '_',
    'license_code', 'expire', 'expires', 'expiry', 'signature', 'sig',
    'auth', 'nonce', 'sign', 'exp', 'acl', 'auth_key', 'authmod', 'ipoverride',
    'hmac', 'md5', 'policy', 'hdnts', 'keypairid', 'key_pair_id',
    'x-amz-credential', 'x-amz-date', 'x-amz-security-token', 'x-goog-credential',
    'x-goog-date', 'x-goog-signature', 'x-goog-expires',
  ]),


  CHROME_RE: /(?:^|[/._-])(?:logo|banners?|covers?|emoji|avatars?|sprites?|favicon|og-image|placeholder|spinner|loading|badge|icons?)(?:[/._-]|$)/i,




  AD_PATH_RE: /(?:^|\/)(?:ads?|advert(?:ising)?|sponsor(?:ed)?|promoted)(?:[/._-]|$)/i,
  AD_HOST_RE: /(?:^|\.)(?:doubleclick\.net|googlesyndication\.com|adnxs\.com|googleadservices\.com|adservice\.google\.com|creative\.sexchatters\.com|exdynsrv\.com)$/i,


  AD_PAGE_RE: /(?:^|[?&])(?:trafficType=interstitial|usePreroll=1|campaignType=easylink|creativeId=|smartpopId=|masterSmartpopId=|idzone=)/i,


  resolutionOf(url) {
    const text = String(url || '');
    const match = text.match(/(\d{3,4})p(?=[._/?#]|$)/i)
      || text.match(/x(\d{3,4})(?=[._/?#]|$)/)
      || text.match(/[._-](\d{3,4})(?=[._/?#]|$)/);
    if (!match) return null;
    const value = Number(match[1]);
    return value >= 144 && value <= 4320 ? value : null;
  },



  canonicalUrl(url) {
    let parsed;
    try {
      parsed = new URL(String(url || ''), 'https://relative.invalid/');
    } catch {
      return String(url || '');
    }
    const volatile = new Set(ASSET_IDENTITY.VOLATILE_QUERY);
    const kept = [];
    for (const [name, value] of parsed.searchParams.entries()) {
      if (!volatile.has(name.toLowerCase())) kept.push(`${name}=${value}`);
    }
    kept.sort();
    const query = kept.length ? `?${kept.join('&')}` : '';
    return `${parsed.pathname}${query}`;
  },



  hash64(text) {
    let hash = 5381;
    const str = String(text || '');
    for (let i = 0; i < str.length; i += 1) {
      hash = ((hash * 33) ^ str.charCodeAt(i)) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
  },



  videoIdFor(pageUrl) {
    const match = String(pageUrl || '').match(
      /\/(?:video|videos|watch|gifs|v)\/([A-Za-z0-9_-]{4,64})(?:[/?#]|$)/);
    return match ? match[1] : null;
  },

  siteFor(url) {
    try {
      return new URL(String(url || '')).hostname.toLowerCase();
    } catch {
      return '';
    }
  },





  familyOf(url) {
    const canonical = ASSET_IDENTITY.canonicalUrl(url);
    const slash = canonical.lastIndexOf('/');
    const dir = canonical.slice(0, slash + 1);
    const base = canonical.slice(slash + 1);
    const stem = base
      .replace(/\.[A-Za-z0-9]{2,5}$/, '')
      .replace(/(?:[._-]|\b)?\d{3,4}(?:p|x\d{3,4})?(?:\.\d+)?$/i, '');
    return { dir, stem: stem || base };
  },






  identityFor(url, pageUrl) {
    const site = ASSET_IDENTITY.siteFor(url);
    const family = ASSET_IDENTITY.familyOf(url);
    const canonical = ASSET_IDENTITY.canonicalUrl(url);
    return {
      site,
      videoId: ASSET_IDENTITY.videoIdFor(pageUrl),
      canonical,
      key: `${site}|${family.dir}${family.stem}`,
    };
  },



  consolidate(assets, pageUrl) {
    const order = [];
    const byKey = new Map();
    for (const asset of assets || []) {
      if (!asset || !asset.url) continue;
      const identity = ASSET_IDENTITY.identityFor(asset.url, pageUrl);
      const existing = byKey.get(identity.key);
      if (!existing) {
        byKey.set(identity.key, { asset, identity, variants: 1 });
        order.push(identity.key);
        continue;
      }
      existing.variants += 1;
      if (ASSET_IDENTITY.better(asset, existing.asset)) existing.asset = asset;
    }
    return order.map((key) => {
      const entry = byKey.get(key);
      return { ...entry.asset, variants: entry.variants, identity: entry.identity };
    });
  },


  better(candidate, current) {
    const rank = (asset) => {
      const resolution = ASSET_IDENTITY.resolutionOf(asset && asset.url);
      const size = Number(asset && asset.size) || 0;
      return [(resolution || 0), size];
    };
    const [candidateRank, candidateSize] = rank(candidate);
    const [currentRank, currentSize] = rank(current);
    if (candidateRank !== currentRank) return candidateRank > currentRank;
    return candidateSize > currentSize;
  },



  isAdAsset(asset, pageUrl) {
    const url = String((asset && asset.url) || '');
    const metadata = asset && asset.metadata;
    const contextUrl = String(pageUrl || (asset && (
      asset.pageUrl || asset.referer ||
      (metadata && typeof metadata === 'object' && (metadata.pageUrl || metadata.referer)) ||
      ''
    )) || '');
    for (const candidate of [url, contextUrl].filter(Boolean)) {
      try {
        const parsed = new URL(candidate);
        if (ASSET_IDENTITY.AD_PATH_RE.test(parsed.pathname) ||
            ASSET_IDENTITY.AD_HOST_RE.test(parsed.hostname) ||
            ASSET_IDENTITY.AD_PAGE_RE.test(parsed.search)) return true;
      } catch {
        if (ASSET_IDENTITY.AD_PATH_RE.test(candidate) ||
            ASSET_IDENTITY.AD_PAGE_RE.test(candidate)) return true;
      }
    }
    return false;
  },

  kindGate(asset, pageUrl) {
    const url = String((asset && asset.url) || '');
    if (ASSET_IDENTITY.CHROME_RE.test(url) || ASSET_IDENTITY.isAdAsset(asset, pageUrl)) {
      return { keep: false, drop: DROP_VOCAB ? DROP_VOCAB.SITE_ART : null };
    }
    return { keep: true, drop: null };
  },
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = ASSET_IDENTITY;
}









const PLATFORM_CAPABILITIES = Object.freeze([
  'webRequest',
  'scripting',
  'downloads',
  'cookies',
  'offscreen',
  'nativeMessaging',
  'identity',
  'declarativeNetRequest',
  'sidePanel',
  'storage'
]);




function probeCapabilities(api) {
  const has = (path) => path.split('.').reduce(
    (node, key) => (node && typeof node === 'object') ? node[key] : undefined,
    api) !== undefined;
  const caps = {};
  for (const name of PLATFORM_CAPABILITIES) {
    caps[name] = has(name);
  }
  caps.nativeMessaging = caps.nativeMessaging
    || has('runtime.connectNative') || has('runtime.sendNativeMessage');
  caps.webRequest = caps.webRequest || has('webRequest.onResponseStarted');
  caps.offscreen = caps.offscreen || has('offscreen.createDocument');
  caps.identity = caps.identity || has('identity.getLaunchDetails')
    || has('identity.getRedirect');
  return caps;
}




function lanePlan(caps) {
  return {
    inPage: Boolean(caps.scripting),
    direct: Boolean(caps.webRequest),
    manifest: Boolean(caps.webRequest
      && (caps.offscreen || caps.nativeMessaging)),
    extractor: Boolean(caps.nativeMessaging),
    sessionRide: Boolean(caps.cookies),
    driveSink: Boolean(caps.identity),
  };
}





const PLATFORM_PROFILES = Object.freeze({
  chrome: Object.freeze({
    webRequest: true, scripting: true, downloads: true, cookies: true,
    offscreen: true, nativeMessaging: true, identity: true,
    declarativeNetRequest: true, sidePanel: true, storage: true
  }),
  gecko: Object.freeze({
    webRequest: true, scripting: true, downloads: true, cookies: true,
    offscreen: false, nativeMessaging: true, identity: false,
    declarativeNetRequest: true, sidePanel: false, storage: true
  })
});

const PLATFORM_PROBE = Object.freeze({
  PLATFORM_CAPABILITIES,
  probeCapabilities,
  lanePlan,
  PLATFORM_PROFILES
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = PLATFORM_PROBE;
}









async function handleMsgArsenalRun(request, respond, _sender) {
  try {
    const target = String(request.target || 'http://127.0.0.1:8378/');
    let targetHost = '127.0.0.1';
    try { targetHost = new URL(target).hostname || targetHost; } catch (ignored) {   }
    const scopeResponse = await nativeRequest({
      action: 'arsenalRequest',
      method: 'POST',
      path: '/api/scopes',
      body: { target: targetHost, authorized: true },
    }, 10000);
    if (!scopeResponse || scopeResponse.success === false) {
      respond(scopeResponse || { success: false, error: 'could not authorize BLACK ARSENAL target' });
      return;
    }
    const response = await nativeRequest({
      action: 'arsenalRequest',
      method: 'POST',
      path: '/api/jobs',
      body: { module: 'vulns', target, authorize: true, egress_allow: [targetHost] },
    }, 20000);
    respond(response);
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}











const CHASE_PATTERNS = Object.freeze({
  WATCH: 'watch-query',
  VIDEO: 'video',
  VIDEOS: 'videos-slug-id',
  VIEW: 'view',
  EMBED: 'embed',
  NUMERIC: 'numeric-terminal',
  SLUG_ID: 'slug-id'
});

const CHASE_DROP_PARAM = /^(?:utm_[a-z0-9_]+|sort|order|orderby|page|p|ref|referrer|source|campaign|fbclid|gclid)$/i;
const CHASE_ASSET_PATH = /\.(?:mp4|webm|m4v|mkv|mov|mp3|m4a|ogg|opus|m3u8|mpd|ts|m4s|jpe?g|png|webp|avif|gif|svg|css|js|json|xml|ico)(?:$|\/)/i;
const CHASE_NAV_PATH = /(?:^|\/)(?:login|signin|signout|signup|register|account|settings|profile|profiles|author|authors|model|models|performer|performers|pornstar|pornstars|channel|channels|tag|tags|category|categories|search|page|pages|playlists?|rewind|about|faq|contact|upload|uploads)(?:\/|$)/i;
const CHASE_AD_HOST = /(?:^|\.)(?:doubleclick\.net|googlesyndication\.com|adnxs\.com|googleadservices\.com|adservice\.google\.com|adserver\.com|tracking\.com|analytics\.com|exdynsrv\.com)$/i;
const CHASE_SIBLING_LABEL = /^(?:www|m|mobile|media|video|videos|view|watch)$/i;

function chaseHosts(url, pageUrl, knownHosts = []) {
  let link;
  let page;
  try {
    link = new URL(String(url || ''), pageUrl);
    page = new URL(String(pageUrl || ''));
  } catch (error) {
    return { ok: false, reason: 'bad-url' };
  }
  if (!/^https?:$/.test(link.protocol)) return { ok: false, reason: 'scheme' };
  const host = link.hostname.toLowerCase().replace(/^www\./, '');
  const source = page.hostname.toLowerCase().replace(/^www\./, '');
  const known = new Set((knownHosts || []).map(value => String(value).toLowerCase().replace(/^www\./, '')));
  if (host === source || known.has(host) || known.has(link.hostname.toLowerCase())) {
    return { ok: true, link, page };
  }
  const sourceParts = source.split('.');
  const hostParts = host.split('.');
  const sameRegistrable = sourceParts.length >= 2 && hostParts.length >= 2 &&
    sourceParts.slice(-2).join('.') === hostParts.slice(-2).join('.');
  const sibling = sameRegistrable && hostParts.length === sourceParts.length + 1 &&
    CHASE_SIBLING_LABEL.test(hostParts[0]);
  return sibling ? { ok: true, link, page } : { ok: false, reason: 'host' };
}



function chaseLinkPattern(candidate) {
  let url;
  try {
    url = candidate instanceof URL ? candidate : new URL(String(candidate || ''));
  } catch (error) {
    return { pattern: null, id: null, reason: 'bad-url' };
  }
  const path = url.pathname;
  const lower = path.toLowerCase();
  if (CHASE_AD_HOST.test(url.hostname)) return { pattern: null, id: null, reason: 'ad-host' };
  if (CHASE_ASSET_PATH.test(lower)) return { pattern: null, id: null, reason: 'asset' };
  if (CHASE_NAV_PATH.test(lower)) return { pattern: null, id: null, reason: 'navigation' };

  let match = lower.match(/^\/watch\/?$/);
  if (match && (url.searchParams.get('v') || url.searchParams.get('viewkey'))) {
    return { pattern: CHASE_PATTERNS.WATCH, id: url.searchParams.get('v') || url.searchParams.get('viewkey') };
  }
  match = path.match(/\/video\/([^/]+)\/?$/i);
  if (match) return { pattern: CHASE_PATTERNS.VIDEO, id: decodeURIComponent(match[1]) };
  match = path.match(/\/videos\/([a-z0-9][a-z0-9-]*-(?:\d{3,}|[0-9a-f]{6,}))\/?$/i);
  if (match) return { pattern: CHASE_PATTERNS.VIDEOS, id: decodeURIComponent(match[1]) };
  match = path.match(/\/view\/([^/]+)\/?$/i);
  if (match) return { pattern: CHASE_PATTERNS.VIEW, id: decodeURIComponent(match[1]) };
  match = path.match(/\/embed\/([^/]+)\/?$/i);
  if (match) return { pattern: CHASE_PATTERNS.EMBED, id: decodeURIComponent(match[1]) };
  match = path.match(/\/(\d{3,})\/?$/);
  if (match) return { pattern: CHASE_PATTERNS.NUMERIC, id: match[1] };
  match = path.match(/\/([a-z0-9]+(?:-[a-z0-9]+)*-(?:\d{3,}|[0-9a-f]{6,}))\/?$/i);
  if (match) return { pattern: CHASE_PATTERNS.SLUG_ID, id: decodeURIComponent(match[1]) };

  const queryOnly = ['page', 'p', 'sort', 'order', 'orderby', 'search', 'q', 'tag', 'category']
    .some(key => url.searchParams.has(key));
  return { pattern: null, id: null, reason: queryOnly ? 'navigation-query' : 'grammar' };
}

function chaseDetailUrl(url, found, counts) {
  const cleaned = new URL(url.href);
  cleaned.hash = '';
  for (const key of [...cleaned.searchParams.keys()]) {
    if (CHASE_DROP_PARAM.test(key)) cleaned.searchParams.delete(key);
  }
  if (found.pattern !== CHASE_PATTERNS.EMBED) return cleaned.href;




  const id = encodeURIComponent(found.id || '');
  const priority = [CHASE_PATTERNS.WATCH, CHASE_PATTERNS.VIDEO, CHASE_PATTERNS.VIEW,
    CHASE_PATTERNS.VIDEOS, CHASE_PATTERNS.NUMERIC, CHASE_PATTERNS.SLUG_ID];
  const target = priority.find(pattern => (counts[pattern] || 0) > 0);
  if (!target) return cleaned.href;
  if (target === CHASE_PATTERNS.WATCH) {
    cleaned.pathname = '/watch';
    cleaned.search = `?v=${id}`;
  } else {
    const directory = target === CHASE_PATTERNS.VIDEO ? 'video'
      : target === CHASE_PATTERNS.VIEW ? 'view'
        : target === CHASE_PATTERNS.VIDEOS ? 'videos' : 'video';
    cleaned.pathname = `/${directory}/${id}`;
    cleaned.search = '';
  }
  return cleaned.href;
}

function chaseLinkInput(entry, pageUrl) {
  const value = typeof entry === 'string' ? { url: entry } : (entry || {});
  const raw = String(value.url || value.href || '');
  let url;
  try {
    url = new URL(raw, pageUrl);
  } catch (error) {
    return { ...value, url: raw, valid: false };
  }
  const container = value.container || {};
  const metadata = value.metadata || {};
  const thumbnail = value.thumbnail || value.poster || container.thumbnail || container.poster || null;
  return {
    ...value,
    url: url.href,
    title: value.title || metadata.title || metadata.alt || null,
    thumbnail,
    hasMediaThumb: value.hasMediaThumb === true || value.containerMedia === true ||
      Boolean(thumbnail || container.hasMediaThumb || container.mediaThumb),
    metadata
  };
}

function classifyChaseLinks(entries, pageUrl, options = {}) {
  const inputs = (entries || []).map(entry => chaseLinkInput(entry, pageUrl));
  const counts = {};
  const parsed = inputs.map(entry => {
    const hosts = chaseHosts(entry.url, pageUrl, options.knownHosts || []);
    const found = hosts.ok ? chaseLinkPattern(hosts.link) : { pattern: null, id: null, reason: hosts.reason };
    if (found.pattern) counts[found.pattern] = (counts[found.pattern] || 0) + 1;
    return { entry, hosts, found };
  });
  const byKey = new Map();
  const excluded = [];
  for (const item of parsed) {
    const { entry, hosts, found } = item;
    if (!entry.valid && entry.valid !== undefined) {
      excluded.push({ ...entry, reason: 'bad-url' });
      continue;
    }
    if (!hosts.ok || !found.pattern) {
      excluded.push({ ...entry, reason: found.reason || hosts.reason || 'grammar' });
      continue;
    }
    const url = chaseDetailUrl(hosts.link, found, counts);
    let self = false;
    try {
      self = url === new URL(pageUrl).href;
    } catch (error) {   }
    if (self) {
      excluded.push({ ...entry, url, reason: 'self' });
      continue;
    }
    const prior = byKey.get(url);
    if (prior) {
      prior.hasMediaThumb = prior.hasMediaThumb || entry.hasMediaThumb;
      prior.thumbnail = prior.thumbnail || entry.thumbnail;
      prior.title = prior.title || entry.title;
      prior.metadata = { ...entry.metadata, ...prior.metadata };
      prior.sources.push(entry.url);
      continue;
    }
    byKey.set(url, {
      ...entry,
      url,
      canonicalKey: url,
      pattern: found.pattern,
      patternId: found.id,
      sources: [entry.url]
    });
  }



  const uniqueCounts = {};
  for (const entry of byKey.values()) {
    uniqueCounts[entry.pattern] = (uniqueCounts[entry.pattern] || 0) + 1;
  }
  const qualified = [];
  const weak = [];
  for (const entry of byKey.values()) {
    const repeated = (uniqueCounts[entry.pattern] || 0) >= 2;
    const strong = repeated && entry.hasMediaThumb;
    const classified = {
      ...entry,
      confidence: strong ? 'strong' : 'weak',
      repeated,
      needsProbe: !strong
    };
    if (strong) qualified.push(classified);
    else weak.push(classified);
  }
  return { qualified, weak, excluded, patterns: uniqueCounts, total: inputs.length };
}

function scoreChaseClassification(classified, annotations) {
  const expected = new Map((annotations || []).map(entry => [
    String(entry.url || entry), entry.chaseable !== false
  ]));
  const actual = new Set((classified.qualified || []).map(entry => entry.url));
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (const [url, chaseable] of expected) {
    if (chaseable && actual.has(url)) tp += 1;
    else if (chaseable) fn += 1;
    else if (actual.has(url)) fp += 1;
  }
  const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
  return { tp, fp, fn, precision, recall };
}





function collectChasePageData() {
  const links = [];
  const media = [];
  const clean = value => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  const attr = (node, name) => {
    try { return clean(node && node.getAttribute && node.getAttribute(name)); } catch (error) { return ''; }
  };
  const pageMetadata = {
    title: clean(document.title) || null,
    ogTitle: null,
    ogType: null,
    jsonLdName: null,
    nextDataAlt: null
  };
  const ogTitle = document.querySelector('meta[property="og:title"],meta[name="twitter:title"]');
  const ogType = document.querySelector('meta[property="og:type"]');
  pageMetadata.ogTitle = attr(ogTitle, 'content') || null;
  pageMetadata.ogType = attr(ogType, 'content') || null;

  const walkObject = (value, visit, depth = 0, seen = new Set()) => {
    if (!value || typeof value !== 'object' || depth > 7 || seen.has(value)) return;
    seen.add(value);
    visit(value);
    for (const child of Object.values(value)) {
      if (child && typeof child === 'object') walkObject(child, visit, depth + 1, seen);
    }
  };
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const data = JSON.parse(script.textContent || 'null');
      walkObject(data, entry => {
        const type = String(entry['@type'] || entry.type || '');
        if (!pageMetadata.jsonLdName && /video/i.test(type)) {
          pageMetadata.jsonLdName = clean(entry.name || entry.headline || entry.title) || null;
        }
      });
    } catch (error) {   }
  }
  const frameworkRoots = [];
  const next = document.querySelector('script#__NEXT_DATA__');
  if (next) {
    try { frameworkRoots.push(JSON.parse(next.textContent || 'null')); } catch (error) {   }
  }
  frameworkRoots.push(window.__NUXT__, window.INITIAL_STATE);
  for (const root of frameworkRoots) {
    if (!root) continue;
    walkObject(root, entry => {
      if (!pageMetadata.nextDataAlt) {
        pageMetadata.nextDataAlt = clean(entry.alt || entry.altText || entry.alt_description || entry.title || entry.name) || null;
      }
      for (const value of Object.values(entry)) {
        if (typeof value !== 'string' || value.length > 2048) continue;
        if (!/^(?:https?:\/\/|\/)/i.test(value)) continue;
        try {
          const url = new URL(value, location.href);
          if (!/^https?:$/.test(url.protocol)) continue;
          links.push({ url: url.href, title: pageMetadata.nextDataAlt, hasMediaThumb: false, metadata: { nextDataAlt: pageMetadata.nextDataAlt } });
        } catch (error) {   }
      }
    });
  }

  const metadataFor = (node, container) => {
    const scope = container || node;
    const figcaption = scope && scope.querySelector && scope.querySelector('figcaption');
    const figure = scope && scope.closest && scope.closest('figure');
    const figureCaption = figure && figure.querySelector && figure.querySelector('figcaption');
    const detailAnchor = scope && scope.closest && scope.closest('a[href]') ||
      scope && scope.querySelector && scope.querySelector('a[href]');
    let detailUrl = null;
    try {
      const href = attr(detailAnchor, 'href');
      if (href) detailUrl = new URL(href, location.href).href;
    } catch (error) {   }
    const metadata = {
      detailUrl,
      figcaption: clean(figcaption && figcaption.textContent) || null,
      figure: clean(figureCaption && figureCaption.textContent) || null,
      alt: attr(node, 'alt') || attr(scope, 'alt') || attr(scope, 'title') || null,
      ariaLabel: attr(node, 'aria-label') || attr(scope, 'aria-label') || null,
      datasetName: attr(node, 'data-name') || attr(node, 'data-title') || attr(scope, 'data-title') || null,
      jsonLdName: pageMetadata.jsonLdName,
      nextDataAlt: pageMetadata.nextDataAlt,
      title: attr(node, 'title') || clean(node && node.textContent).slice(0, 180) || null
    };
    if (node.closest && node.closest('.gff-player, .jtg-watch, .watch-main, .video-container')) {
      metadata.mainMedia = true;
    }
    return metadata;
  };
  const walkDom = root => {
    if (!root || !root.querySelectorAll) return;
    for (const anchor of root.querySelectorAll('a[href]')) {
      const raw = attr(anchor, 'href');
      if (!raw || /^(?:javascript|mailto|data):|^#/i.test(raw)) continue;
      try {
        const url = new URL(raw, location.href);
        if (!/^https?:$/.test(url.protocol)) continue;
        const container = anchor.closest && anchor.closest('article,figure,li,[data-title],[data-video-id],[data-id]');
        const thumb = container && container.querySelector && container.querySelector('img[src],video[poster],[poster]');
        const thumbnail = thumb ? (thumb.currentSrc || thumb.src || attr(thumb, 'poster') || attr(thumb, 'src')) : null;
        links.push({
          url: url.href,
          title: attr(anchor, 'title') || attr(anchor, 'aria-label') || clean(anchor.textContent).slice(0, 180) || null,
          thumbnail: thumbnail ? new URL(thumbnail, location.href).href : null,
          hasMediaThumb: Boolean(thumb),
          metadata: metadataFor(anchor, container)
        });
      } catch (error) {   }
    }
    for (const node of root.querySelectorAll('video,audio,source,img,meta[property="og:video"],meta[property="og:video:url"]')) {
      const container = node.closest && node.closest('article,figure,li,[data-title],[data-video-id],[data-id]');
      const metadata = metadataFor(node, container);
      const srcset = attr(node, 'srcset') || String(node.srcset || '');
      for (const part of srcset.split(',')) {
        const match = part.trim().match(/^(\S+)(?:\s+(\d+(?:\.\d+)?)(w|x))?$/i);
        if (!match) continue;
        try {
          const url = new URL(match[1], location.href);
          const amount = match[2] ? Number(match[2]) : 1;
          const widthDescriptor = match[3] && match[3].toLowerCase() === 'w';
          media.push({
            url: url.href,
            metadata,
            width: widthDescriptor ? amount : 0,
            height: widthDescriptor ? amount : 0,
            density: !widthDescriptor && match[3] ? amount : 0
          });
        } catch (error) {   }
      }
      const raw = node.currentSrc || node.src || attr(node, 'src') || attr(node, 'content');
      if (!raw) continue;
      try {
        const url = new URL(raw, location.href);
        const poster = attr(node, 'poster');
        media.push({
          url: url.href,
          metadata,
          thumbnail: poster ? new URL(poster, location.href).href : null
        });
      } catch (error) {   }
    }
    for (const node of root.querySelectorAll('*')) {
      if (node.shadowRoot) walkDom(node.shadowRoot);
    }
  };
  walkDom(document);
  return {
    links: links.slice(0, 2000),
    media: media.slice(0, 500),
    pageMetadata,
    href: location.href
  };
}




function settleChasePageInPage(budgetMs = 12000, quietMs = 900) {
  return new Promise(resolve => {
    const startedAt = Date.now();
    let lastMutationAt = startedAt;
    let observer = null;
    let timer = null;
    const finish = () => {
      if (observer) observer.disconnect();
      if (timer !== null) clearInterval(timer);
      const elapsedMs = Date.now() - startedAt;
      const quiet = Date.now() - lastMutationAt >= quietMs;
      resolve({ settled: quiet, quietMs, elapsedMs, capped: elapsedMs >= budgetMs && !quiet });
    };
    const noteMutations = mutations => {
      for (const mutation of mutations) {
        if (mutation.type === 'attributes') {
          lastMutationAt = Date.now();
          continue;
        }
        for (const node of mutation.addedNodes || []) {
          if (!node || node.nodeType !== 1) continue;
          const element = node;
          if (element.matches && element.matches('a,video,audio,source,img,article,figure,li')) {
            lastMutationAt = Date.now();
            break;
          }
          if (element.querySelector && element.querySelector('a,video,audio,source,img,article,figure,li')) {
            lastMutationAt = Date.now();
            break;
          }
        }
      }
    };
    try {
      if (typeof MutationObserver === 'function' && document.documentElement) {
        observer = new MutationObserver(noteMutations);
        observer.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['src', 'poster', 'href', 'data-src']
        });
      }
    } catch (error) {   }
    timer = setInterval(() => {
      if (Date.now() - lastMutationAt >= quietMs || Date.now() - startedAt >= budgetMs) finish();
    }, 250);
  });
}



function peekChasePageInPage(url, budgetMs = 5000) {
  return (async () => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), budgetMs) : null;
    try {
      const response = await fetch(url, {
        credentials: 'include',
        headers: { Range: 'bytes=0-131071' },
        ...(controller ? { signal: controller.signal } : {})
      });
      if (!response.ok) return { ok: false, status: response.status, ogType: null };
      let text = '';
      if (response.body && response.body.getReader && typeof TextDecoder === 'function') {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let size = 0;
        while (size < 131072) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          text += decoder.decode(part.value, { stream: true });
        }
        try { await reader.cancel(); } catch (error) {   }
      } else {
        text = (await response.text()).slice(0, 131072);
      }
      const doc = new DOMParser().parseFromString(text, 'text/html');
      const meta = name => {
        const node = doc.querySelector(`meta[property="${name}"],meta[name="${name}"]`);
        return node ? String(node.getAttribute('content') || '').trim() : null;
      };
      return {
        ok: true,
        status: response.status,
        ogType: meta('og:type'),
        title: meta('og:title') || (doc.title || null),
        text: text.slice(0, 4096)
      };
    } catch (error) {
      return { ok: false, status: 0, ogType: null, error: String((error && error.message) || error) };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  })();
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    CHASE_PATTERNS,
    chaseLinkPattern,
    classifyChaseLinks,
    scoreChaseClassification,
    collectChasePageData,
    settleChasePageInPage,
    peekChasePageInPage
  };
}















const CONTENT_AD_HOSTS = Object.freeze([
  'doubleclick.net', 'googlesyndication.com', 'exoclick.com', 'exdynsrv.com',
  'juicyads.com', 'trafficjunky.com', 'trafficjunky.net', 'plugrush.com',
  'adnium.com', 'popads.net', 'popcash.net', 'revcontent.com', 'outbrain.com',
  'taboola.com', 'adnxs.com', 'googleadservices.com', 'adservice.google.com'
]);

const CONTENT_PREVIEW_RE = /(?:^|[/._-])(?:preview|previews|trailer|teaser|short|thumbs?|thumbnails?|sprite|sprites|heatmap|tr\d{2,4}|pv_[0-9a-f]{8,})(?:[/._-]|$)/i;
const CONTENT_STORYBOARD_RE = /(?:^|\/)(?:storyboards?|sprites?|vtt|scrub|scrubbers)(?:\/|$)/i;
const CONTENT_CHROME_RE = /(?:^|[/._-])(?:logos?|favicons?|icons?|svg|header|footer|avatars?|performers?|android-chrome|apple-touch-icon|lqip|placeholders?|spinners?|ratings?|stars?|payment|app-?store|badges?)(?:[/._-]|$)/i;
const CONTENT_AD_TREE_RE = /(?:^|\/)(?:ads?|banners?|promo|promos|sponsored)(?:\/|$)/i;
const CONTENT_ROTATING_BANNER_RE = /(?:^|[/._-])(?:rotating|banner)[-_.]?\d+(?:[/._-]|$)/i;
const CONTENT_ORIGINAL_RE = /(?:^|[/._-])(?:original|source|raw)(?:[/._-]|$)/i;
const learnedContentAdHosts = new Set();
const contentAdEvidence = new Map();
const contentMainPosters = new Map();

function contentTools() {
  if (typeof module !== 'undefined' && module.exports) {
    const identity = require('./asset-identity.js');
    const naming = require('./media-naming.js');
    const classifier = require('./chase-classifier.js');
    return {
      identity,
      deriveVideoId: naming.deriveVideoId,
      deriveSiteName: naming.deriveSiteName,
      normalizeMediaUrl: naming.normalizeMediaUrl,
      isImageMedia: naming.isImageMedia,
      classifier,
      drops: require('./drop-classes.js').DROP_CLASSES
    };
  }
  return {
    identity: ASSET_IDENTITY,
    deriveVideoId,
    deriveSiteName,
    normalizeMediaUrl,
    isImageMedia,
    classifier: { chaseLinkPattern },
    drops: DROP_CLASSES
  };
}

function contentHostname(url) {
  try {
    return new URL(String(url || '')).hostname.toLowerCase().replace(/^www\./, '');
  } catch (error) {
    return '';
  }
}

function contentHostMatches(host, domain) {
  return Boolean(host && domain && (host === domain || host.endsWith(`.${domain}`)));
}

function learnContentAdHost(urlOrHost) {
  const host = String(urlOrHost || '').toLowerCase().replace(/^www\./, '').split('/')[0];
  if (host) learnedContentAdHosts.add(host);
  return host;
}

function clearLearnedContentAdHosts() {
  learnedContentAdHosts.clear();
  contentAdEvidence.clear();
  contentMainPosters.clear();
}

function learnContentMainPoster(posterUrl, pageUrl) {
  const poster = String(posterUrl || '');
  const page = String(pageUrl || '');
  if (poster && page) contentMainPosters.set(poster, page);
  return page || null;
}

function contentMainMediaFor(url) {
  return contentMainPosters.get(String(url || '')) || null;
}

function learnContentAdEvidence(url, dropClass) {
  const value = String(url || '');
  if (value && dropClass) contentAdEvidence.set(value, dropClass);
  return dropClass || null;
}

function contentAdDropFor(url) {
  return contentAdEvidence.get(String(url || '')) || null;
}

function contentNumber(...values) {
  for (const value of values) {
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return number;
  }
  return 0;
}

function contentQuality(item) {
  const value = item || {};
  const metadata = value.metadata && typeof value.metadata === 'object' ? value.metadata : {};
  const explicit = value.quality && typeof value.quality === 'object'
    ? value.quality
    : (value.qualityMetadata && typeof value.qualityMetadata === 'object' ? value.qualityMetadata : {});
  const url = String(value.url || '');
  let pathname = url;
  let query = '';
  try {
    const parsed = new URL(url);
    pathname = parsed.pathname;
    query = parsed.search;
  } catch (error) {   }
  const qualityText = typeof value.quality === 'string' ? value.quality : '';
  const resolution = contentTools().identity.resolutionOf(url);
  const heightMatch = `${qualityText} ${pathname}`.match(/(?:^|[^0-9])(\d{3,4})p(?:[^0-9]|$)/i);
  const widthMatch = pathname.match(/(\d{3,4})x(\d{3,4})(?:[/._-]|$)/i);
  const height = contentNumber(explicit.height, value.height, metadata.height,
    resolution, heightMatch && heightMatch[1], widthMatch && widthMatch[2]);
  const width = contentNumber(explicit.width, value.width, metadata.width,
    widthMatch && widthMatch[1]);
  const bandwidth = contentNumber(explicit.bandwidth, value.bandwidth, metadata.bandwidth,
    explicit.bitrate, value.bitrate, metadata.bitrate,
    (query.match(/[?&](?:bandwidth|bitrate|br)=(\d+)/i) || [])[1]);
  const density = contentNumber(explicit.density, value.density, metadata.density);
  const codec = String(explicit.codec || value.codec || value.videoCodec || metadata.codec ||
    (query.match(/[?&](?:codec|codecs)=([^&]+)/i) || [])[1] || '').trim() || null;
  const original = explicit.original === true || value.original === true ||
    CONTENT_ORIGINAL_RE.test(pathname) || /[?&](?:quality|rendition|download|format)=(?:original|source|raw)(?:&|$)/i.test(query);
  const manifest = /\.(?:m3u8|mpd)(?:[?#]|$)/i.test(url) ||
    /mpegurl|dash\+xml/i.test(String(value.mimeType || value.contentType || ''));
  return {
    original,
    width,
    height,
    resolution: height,
    density,
    bandwidth,
    bitrate: bandwidth,
    codec,
    manifest,
    size: contentNumber(value.size, value.claimedBytes)
  };
}



function compareContentQuality(a, b) {
  const left = contentQuality(a);
  const right = contentQuality(b);
  for (const key of ['original', 'height', 'density', 'bandwidth']) {
    const av = key === 'original' ? Number(left[key]) : left[key];
    const bv = key === 'original' ? Number(right[key]) : right[key];
    if (av !== bv) return av > bv ? 1 : -1;
  }
  if (left.manifest !== right.manifest) return left.manifest ? 1 : -1;
  if (left.size !== right.size) return left.size > right.size ? 1 : -1;
  return 0;
}

function qualityMarker(item) {
  const quality = contentQuality(item);
  const bits = [];
  if (quality.original) bits.push('original');
  if (quality.height) bits.push(`${quality.height}p`);
  if (quality.density) bits.push(`${quality.density}x`);
  if (quality.bandwidth) bits.push(`${Math.round(quality.bandwidth / 1000)}kbps`);
  if (quality.codec) bits.push(quality.codec);
  return bits.length > 0 ? bits.join(' · ') : 'unknown';
}

function materialQualityUpgrade(candidate, current) {
  const next = contentQuality(candidate);
  const prior = contentQuality(current);
  if (next.original !== prior.original) return next.original;
  if (next.height !== prior.height) {
    return prior.height === 0 ? next.height > 0 : next.height - prior.height >= 120;
  }
  if (next.density !== prior.density) return next.density > prior.density;
  if (next.bandwidth !== prior.bandwidth) {
    return prior.bandwidth === 0 ? next.bandwidth > 0 : next.bandwidth >= prior.bandwidth * 1.25;
  }
  return false;
}

function selectBestVariant(items) {
  let best = null;
  for (const item of items || []) {
    if (!item || !item.url) continue;
    if (!best || compareContentQuality(item, best) > 0) best = item;
  }
  return best;
}

function parseSrcset(value, baseUrl) {
  const out = [];
  for (const part of String(value || '').split(',')) {
    const match = part.trim().match(/^(\S+)(?:\s+(\d+(?:\.\d+)?)(w|x))?$/i);
    if (!match) continue;
    try {
      const url = new URL(match[1], baseUrl).href;
      const amount = match[2] ? Number(match[2]) : 1;
      out.push({
        url,
        width: match[3] && match[3].toLowerCase() === 'w' ? amount : 0,
        height: match[3] && match[3].toLowerCase() === 'w' ? amount : 0,
        density: match[3] && match[3].toLowerCase() === 'x' ? amount : 0
      });
    } catch (error) {   }
  }
  return out;
}

function contentIdentityKeys(item, pageUrl) {
  if (!item || !item.url) return [];
  const tools = contentTools();
  const keys = new Set();
  const imageItem = tools.isImageMedia(item);
  const preview = previewEvidence(item);
  const explicitRendition = Boolean(item.qualityMetadata || item.height || item.width ||
    item.density || item.bandwidth || item.bitrate || item.original);



  const metadata = item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
  const mainMedia = item.mainMedia === true || metadata.mainMedia === true || Boolean(contentMainMediaFor(item.url));
  const linkedDetail = item.chaseUrl || metadata.detailUrl || (mainMedia ? (contentMainMediaFor(item.url) || pageUrl || item.pageUrl) : null);
  if (imageItem && !preview && !explicitRendition && !linkedDetail) {
    return [`url:${tools.normalizeMediaUrl(item.url) || item.url}`];
  }
  const site = tools.deriveSiteName(pageUrl || item.pageUrl || item.url) || '';
  const derived = tools.deriveVideoId(item.url, pageUrl || item.pageUrl);
  if (derived && derived.id && (derived.fromLeaf !== false || preview)) {
    keys.add(`video:${site}:${derived.id}`);
  }
  for (const candidate of [pageUrl, item.pageUrl, metadata.detailUrl, item.chaseUrl]) {
    if (!candidate) continue;
    const ownDetail = candidate === metadata.detailUrl || candidate === item.chaseUrl || mainMedia;
    if (imageItem && !ownDetail) continue;
    try {
      const parsed = new URL(candidate);
      const found = tools.classifier.chaseLinkPattern(parsed);
      if (found.pattern) keys.add(`detail:${tools.normalizeMediaUrl(parsed.href) || parsed.href}`);
    } catch (error) {   }
  }
  const family = tools.identity.identityFor(item.url, pageUrl || item.pageUrl || item.url);
  if (family.key) keys.add(`asset:${family.key}`);
  return [...keys];
}

function previewEvidence(item) {
  const value = item || {};
  const metadata = value.metadata && typeof value.metadata === 'object' ? value.metadata : {};
  if (metadata.detailUrl && (metadata.mainMedia !== true || contentTools().isImageMedia(value))) return true;
  const url = String(value.url || '');
  if (value.preview === true || value.isPreview === true) return true;
  if (value.segmentedLoop === true || value.mutedLowBitrate === true) return true;
  return CONTENT_PREVIEW_RE.test(url) || /[?&](?:preview|trailer|teaser)=1(?:&|$)/i.test(url);
}

function classifyContentItem(item, context = {}) {
  const value = item || {};
  const tools = contentTools();
  const url = String(value.url || '');
  const host = contentHostname(url);
  const learned = context.learnedAdHosts || learnedContentAdHosts;
  const learnedList = typeof learned.has === 'function' ? [...learned] : (Array.isArray(learned) ? learned : []);
  const adHost = CONTENT_AD_HOSTS.some(domain => contentHostMatches(host, domain)) ||
    learnedList.some(domain => contentHostMatches(host, domain));
  if (adHost) {
    learnContentAdHost(host);
    return tools.drops.AD_NETWORK;
  }
  const evidence = contentAdDropFor(url);
  if (evidence) return evidence;

  let pathname = url;
  try { pathname = new URL(url).pathname; } catch (error) {   }
  const animatedWebp = /\.webp(?:$|\?)/i.test(pathname) &&
    /(?:animated|preview|sprite|storyboard|thumb)/i.test(pathname);
  if (/\.vtt(?:$|\?)/i.test(pathname) || CONTENT_STORYBOARD_RE.test(pathname) || animatedWebp) {
    return tools.drops.STORYBOARD_ARTIFACT;
  }

  const metadata = value.metadata && typeof value.metadata === 'object' ? value.metadata : {};
  const container = value.container && typeof value.container === 'object' ? value.container : {};
  const inlineAd = value.adContainer === true || value.dataAd === true || value.sponsored === true ||
    metadata.adContainer === true || metadata.sponsored === true || container.ad === true ||
    container.sponsored === true || /\bdata-ad\b/i.test(String(container.id || value.containerId || ''));
  if (inlineAd) return tools.drops.AD_CREATIVE;
  if (CONTENT_ROTATING_BANNER_RE.test(pathname)) return tools.drops.AD_CREATIVE;
  if (CONTENT_AD_TREE_RE.test(pathname)) {
    return /\/(?:promo|promos|sponsored)(?:\/|$)/i.test(pathname) ? tools.drops.AD_CREATIVE : tools.drops.AD_SLOT;
  }



  const gate = tools.identity.kindGate(value, context.pageUrl || value.pageUrl);
  if (!gate.keep || CONTENT_CHROME_RE.test(pathname)) return tools.drops.SITE_CHROME;
  return null;
}

function chasePointsElsewhere(item, context) {
  const metadata = item && item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
  const owner = item && item.chaseUrl || metadata.detailUrl;
  const current = context.pageUrl || item && item.pageUrl;
  if (!owner || !current) return false;
  try {
    return new URL(owner).href !== new URL(current).href;
  } catch (error) {
    return String(owner) !== String(current);
  }
}






function partitionContentItems(items, context = {}) {
  const keep = [];
  const drops = [];
  const groups = [];
  for (const item of items || []) {
    if (!item || !item.url) continue;
    const dropClass = classifyContentItem(item, context);
    if (dropClass) {
      drops.push({ item, dropClass });
      continue;
    }
    const keys = new Set(contentIdentityKeys(item, context.pageUrl || item.pageUrl));
    if (keys.size === 0) keys.add(`url:${item.url}`);
    const group = groups.find(candidate => contentIdentityMatch(item, candidate.items[0], keys, candidate.keys));
    if (group) {
      group.items.push(item);
      for (const key of keys) group.keys.add(key);
    } else {
      groups.push({ keys, items: [item] });
    }
  }
  const needsDetail = [];
  for (const { items: group } of groups) {
    const full = group.filter(item => !previewEvidence(item));
    if (full.length > 0) {
      for (const item of group) {
        if (previewEvidence(item)) drops.push({ item, dropClass: contentTools().drops.PREVIEW_SUPERSEDED });
      }
      const best = selectBestVariant(full);
      if (best) keep.push(best);
      for (const item of full) {
        if (item !== best) drops.push({ item, dropClass: contentTools().drops.DUPLICATE });
      }
      continue;
    }
    const best = selectBestVariant(group);
    if (!best) continue;
    if (previewEvidence(best) && (context.detailPage !== true || chasePointsElsewhere(best, context))) {
      needsDetail.push(best);
    } else {
      keep.push(best);
    }
    for (const item of group) {
      if (item !== best) drops.push({ item, dropClass: contentTools().drops.DUPLICATE });
    }
  }
  return { keep, drops, needsDetail };
}

function contentQualityEvent(dropClass, from, to, reason = null) {
  return {
    dropClass,
    from: qualityMarker(from),
    to: qualityMarker(to),
    fromQuality: contentQuality(from),
    toQuality: contentQuality(to),
    reason,
    at: Date.now()
  };
}

function contentIdentityMatch(candidate, record, candidateKeys, recordKeys) {
  const shared = [...candidateKeys].filter(key => recordKeys.has(key));
  if (shared.some(key => !key.startsWith('detail:'))) return true;
  const candidateVideo = [...candidateKeys].filter(key => key.startsWith('video:'));
  const recordVideo = [...recordKeys].filter(key => key.startsWith('video:'));



  if (candidateVideo.length > 0 && recordVideo.length > 0) return false;
  if (!shared.some(key => key.startsWith('detail:'))) return false;
  if (previewEvidence(candidate) !== previewEvidence(record)) return true;
  const candidateSpecific = [...candidateKeys].some(key => !key.startsWith('detail:'));
  const recordSpecific = [...recordKeys].some(key => !key.startsWith('detail:'));
  return !candidateSpecific && !recordSpecific;
}

function contentQualityContest(candidate, records) {
  const keys = new Set(contentIdentityKeys(candidate, candidate && candidate.pageUrl));
  if (candidate && candidate.canonicalKey) keys.add(candidate.canonicalKey);
  if (candidate && candidate.assetKey) keys.add(candidate.assetKey);
  let existing = null;
  for (const record of records || []) {
    if (!record || !['pending', 'downloading', 'complete', 'hub-queued', 'queued'].includes(record.status)) continue;
    const recordKeys = new Set(contentIdentityKeys(record, record.pageUrl));
    if (record.canonicalKey) recordKeys.add(record.canonicalKey);
    if (record.assetKey) recordKeys.add(record.assetKey);
    if (!contentIdentityMatch(candidate, record, keys, recordKeys)) continue;
    if (!existing || compareContentQuality(record, existing) > 0) existing = record;
  }
  if (!existing) return { verdict: 'admit', identityKeys: [...keys], quality: contentQuality(candidate) };
  const candidatePreview = previewEvidence(candidate);
  const existingPreview = previewEvidence(existing);
  const base = {
    existing,
    identityKeys: [...keys],
    quality: contentQuality(candidate),
    existingQuality: contentQuality(existing),
    from: qualityMarker(existing),
    to: qualityMarker(candidate)
  };
  if (candidatePreview && !existingPreview) {
    return { ...base, verdict: 'drop', dropClass: contentTools().drops.PREVIEW_SUPERSEDED };
  }
  if (existingPreview && !candidatePreview) {
    return { ...base, verdict: 'upgrade', material: true };
  }
  const comparison = compareContentQuality(candidate, existing);
  const material = comparison > 0 && (existing.status !== 'complete' || materialQualityUpgrade(candidate, existing));
  return comparison > 0 && material
    ? { ...base, verdict: 'upgrade', material: true }
    : { ...base, verdict: 'duplicate', material: false };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    CONTENT_AD_HOSTS,
    learnContentAdHost,
    clearLearnedContentAdHosts,
    learnContentAdEvidence,
    contentAdDropFor,
    learnContentMainPoster,
    contentMainMediaFor,
    contentQuality,
    compareContentQuality,
    qualityMarker,
    materialQualityUpgrade,
    selectBestVariant,
    parseSrcset,
    contentIdentityKeys,
    previewEvidence,
    classifyContentItem,
    partitionContentItems,
    contentQualityContest,
    contentQualityEvent
  };
}















const CHASE_DEFAULTS = Object.freeze({
  capPerTab: 50,
  poolSize: 2,
  loadTimeoutMs: 90000,
  maxDepth: 1
});

const CHASE_DROP = (typeof module !== 'undefined' && module.exports)
  ? require('./drop-classes.js').DROP_CLASSES
  : DROP_CLASSES;
const CHASE_STAGE_VOCAB = (typeof module !== 'undefined' && module.exports)
  ? require('./drop-classes.js').CHASE_FUNNEL_STAGES
  : CHASE_FUNNEL_STAGES;

function chaseClassifier() {
  return (typeof module !== 'undefined' && module.exports)
    ? require('./chase-classifier.js')
    : { classifyChaseLinks };
}

function chasePurity() {
  return (typeof module !== 'undefined' && module.exports)
    ? require('./content-purity.js')
    : { contentIdentityKeys, previewEvidence };
}




function chaseMediaIdentities(media, pageUrl) {
  return chasePurity().contentIdentityKeys(media, pageUrl);
}

function isChasePreview(media) {
  return chasePurity().previewEvidence(media);
}

function suppressChasePreview(direct, chasedIdentities) {
  if (!isChasePreview(direct)) return false;
  const yielded = chasedIdentities instanceof Set ? chasedIdentities : new Set(chasedIdentities || []);
  return chaseMediaIdentities(direct, direct && direct.pageUrl)
    .some(key => yielded.has(key));
}

function chaseSourceKey(tab) {
  return String((tab && tab.tabId) || (tab && tab.pageUrl) || 'unknown');
}

function addChaseSource(claim, tab) {
  if (!claim || !tab) return;
  claim.sources.set(chaseSourceKey(tab), {
    tabId: Number.isFinite(tab.tabId) ? tab.tabId : null,
    pageUrl: tab.pageUrl || null
  });
}

class ChaseScheduler {
  constructor(options = {}) {
    this.capPerTab = Number.isFinite(options.capPerTab)
      ? Math.max(0, Math.floor(options.capPerTab)) : CHASE_DEFAULTS.capPerTab;
    this.poolSize = Number.isFinite(options.poolSize)
      ? Math.max(1, Math.floor(options.poolSize)) : CHASE_DEFAULTS.poolSize;
    this.loadTimeoutMs = Number.isFinite(options.loadTimeoutMs) && options.loadTimeoutMs > 0
      ? options.loadTimeoutMs : CHASE_DEFAULTS.loadTimeoutMs;
    this.hooks = options.hooks || {};
    this.claims = new Map();
    this.active = 0;
    this.waiters = [];
    this.runId = options.runId || `chase-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  claim(key, tab) {
    const existing = this.claims.get(key);
    if (existing) {
      addChaseSource(existing, tab);
      return { claimed: false, claim: existing };
    }
    const claim = {
      key,
      sources: new Map(),
      aliases: new Set(),
      state: 'claimed',
      managedTabId: null,
      downloadId: null
    };
    addChaseSource(claim, tab);
    this.claims.set(key, claim);
    return { claimed: true, claim };
  }

  claimAlias(claim, alias, tab) {
    const existing = this.claims.get(alias);
    if (existing && existing !== claim) {
      addChaseSource(existing, tab);
      return { claimed: false, claim: existing };
    }
    if (!existing) this.claims.set(alias, claim);
    claim.aliases.add(alias);
    addChaseSource(claim, tab);
    return { claimed: true, claim };
  }

  sourcesFor(key) {
    const claim = this.claims.get(key);
    return claim ? Array.from(claim.sources.values()) : [];
  }

  async schedule(task) {
    if (this.active >= this.poolSize) {
      await new Promise(resolve => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }

  async mapPool(entries, worker) {
    return Promise.all((entries || []).map(entry => this.schedule(() => worker(entry))));
  }

  drop(summary, tab, entry, dropClass, error, count = 1, claim = null) {
    summary.drops[dropClass] = (summary.drops[dropClass] || 0) + count;
    if (this.hooks.drop) {
      return this.hooks.drop({ tab, entry, dropClass, error: error || null, count, claim, runId: this.runId });
    }
    return null;
  }

  progress(tab, summary) {
    if (this.hooks.progress) {
      return this.hooks.progress({
        runId: this.runId,
        tabId: tab.tabId,
        pageUrl: tab.pageUrl,
        done: summary.done,
        total: summary.selected,
        qualified: summary.qualified,
        chasedYield: summary.yield,
        deduped: summary.deduped,
        drops: { ...summary.drops }
      });
    }
    return null;
  }

  async probeWeak(weak, tab, summary) {
    const confirmed = new Array(weak.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < weak.length) {
        const index = cursor++;
        const entry = weak[index];
        let proof = null;
        try {
          proof = this.hooks.probe ? await this.hooks.probe(entry, tab) : null;
        } catch (error) {
          proof = null;
        }
        const ogType = typeof proof === 'string' ? proof : proof && proof.ogType;
        if (proof === true || /^video(?:\.|$)/i.test(String(ogType || ''))) {
          confirmed[index] = {
            ...entry,
            confidence: 'probed',
            needsProbe: false,
            metadata: { ...(entry.metadata || {}), ...(proof && proof.metadata ? proof.metadata : {}) },
            title: entry.title || (proof && proof.title) || null
          };
        } else {
          summary.probeRejected += 1;
        }
      }
    };
    const width = Math.max(1, Math.min(this.poolSize, weak.length));
    await Promise.all(Array.from({ length: width }, () => worker()));
    return confirmed.filter(Boolean);
  }

  async runTab(tab) {
    const summary = {
      tabId: tab.tabId,
      pageUrl: tab.pageUrl,
      chaseDepth: Number(tab.chaseDepth) || 0,
      scanned: Array.isArray(tab.links) ? tab.links.length : 0,
      qualified: 0,
      selected: 0,
      done: 0,
      yield: 0,
      deduped: 0,
      probeRejected: 0,
      suppressed: false,
      drops: {}
    };

    if (summary.chaseDepth >= CHASE_DEFAULTS.maxDepth) {
      summary.suppressed = true;
      await this.progress(tab, summary);
      return summary;
    }

    const classify = this.hooks.classify || (links => chaseClassifier().classifyChaseLinks(links, tab.pageUrl, tab.classifierOptions));
    const classified = await classify(tab.links || [], tab.pageUrl, tab.classifierOptions || {});
    const candidates = [...(classified.qualified || [])];
    candidates.push(...await this.probeWeak(classified.weak || [], tab, summary));
    summary.qualified = candidates.length;
    if (this.hooks.qualified) {
      await this.hooks.qualified({ tab, classified, candidates, count: candidates.length, runId: this.runId });
    }

    const excess = Math.max(0, candidates.length - this.capPerTab);
    if (excess > 0) {
      const entries = candidates.slice(this.capPerTab);
      await this.drop(summary, tab, { entries, url: tab.pageUrl }, CHASE_DROP.CHASE_BUDGET_EXCEEDED, null, excess);
    }
    const selected = candidates.slice(0, this.capPerTab);
    summary.selected = selected.length;
    await this.progress(tab, summary);
    await this.mapPool(selected, entry => this.process(entry, tab, summary));

    if (summary.qualified >= 10 && summary.yield / Math.max(1, summary.qualified) < 0.2 && this.hooks.starvation) {
      await this.hooks.starvation({
        runId: this.runId,
        tab,
        scanned: summary.scanned,
        qualified: summary.qualified,
        chasedYield: summary.yield,
        signature: 'classifier-under-selecting'
      });
    }
    return summary;
  }

  async process(entry, tab, summary) {
    const key = entry.canonicalKey || entry.url;
    const claimed = this.claim(key, tab);
    if (!claimed.claimed) {
      summary.deduped += 1;
      if (this.hooks.duplicate) {
        await this.hooks.duplicate({ tab, entry, claim: claimed.claim, runId: this.runId });
      }
      summary.done += 1;
      await this.progress(tab, summary);
      return { deduped: true, claim: claimed.claim };
    }

    const claim = claimed.claim;
    let result = null;
    try {
      const loading = Promise.resolve(this.hooks.load ? this.hooks.load(entry, tab, claim) : null);
      let timer = null;
      const expiry = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Chase load timed out after ${this.loadTimeoutMs}ms`)), this.loadTimeoutMs);
        timer.unref?.();
      });
      try {
        result = await Promise.race([loading, expiry]);
      } finally {
        clearTimeout(timer);
      }
      const media = result && result.media ? result.media : result;
      if (!media || !media.url) {
        await this.drop(summary, tab, entry, CHASE_DROP.CHASE_NO_VIDEO_FOUND, null, 1, claim);
      } else {
        const pageUrl = (result && result.pageUrl) || entry.url;
        const identities = chaseMediaIdentities(media, pageUrl);
        let aliased = true;
        for (const alias of identities) {
          const answer = this.claimAlias(claim, alias, tab);
          if (!answer.claimed) {
            aliased = false;
            summary.deduped += 1;
            if (this.hooks.duplicate) {
              await this.hooks.duplicate({ tab, entry, claim: answer.claim, alias, runId: this.runId });
            }
            break;
          }
        }
        if (aliased) {
          claim.state = 'yielded';
          summary.yield += 1;
          if (this.hooks.yield) {
            await this.hooks.yield({
              media,
              pageUrl,
              entry,
              tab,
              claim,
              result,
              pageData: result && result.pageData,
              identities,
              sourceTabs: this.sourcesFor(key),
              chaseDepth: 1,
              runId: this.runId
            });
          }
        }
      }
    } catch (error) {
      await this.drop(summary, tab, entry, CHASE_DROP.CHASE_LOAD_FAILED, error, 1, claim);
    } finally {


      if (this.hooks.close) {
        try {
          await this.hooks.close({ entry, tab, claim, result, runId: this.runId });
        } catch (error) {
          if (this.hooks.closeError) await this.hooks.closeError({ entry, tab, claim, error });
        }
      }
      claim.state = claim.state === 'yielded' ? 'closed' : 'closed-failed';
      summary.done += 1;
      await this.progress(tab, summary);
    }
    return { claim, result };
  }

  async run(tabs) {
    const summaries = [];


    for (const tab of tabs || []) summaries.push(await this.runTab(tab));
    return summaries;
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    CHASE_DEFAULTS,
    CHASE_FUNNEL_STAGES: CHASE_STAGE_VOCAB,
    ChaseScheduler,
    chaseMediaIdentities,
    isChasePreview,
    suppressChasePreview
  };
}







const chaseRuns = new Map();
const CHASE_RUN_LIMIT = 20;
let chasePoolLimit = 2;
let chasePoolActive = 0;
const chasePoolWaiters = [];

function setChasePoolLimit(value) {
  const numeric = Number(value);
  chasePoolLimit = Number.isFinite(numeric) ? Math.max(1, Math.min(8, Math.floor(numeric))) : 2;
}

async function acquireChaseContext() {
  if (chasePoolActive >= chasePoolLimit) {
    await new Promise(resolve => chasePoolWaiters.push(resolve));
  }
  chasePoolActive += 1;
}

function releaseChaseContext() {
  chasePoolActive = Math.max(0, chasePoolActive - 1);
  const next = chasePoolWaiters.shift();
  if (next) next();
}

function chaseTools() {
  if (typeof module !== 'undefined' && module.exports) {
    const scheduler = require('./chase-scheduler.js');
    const purity = require('./content-purity.js');
    const naming = require('./media-naming.js');
    const classifier = require('./chase-classifier.js');
    return {
      defaults: scheduler.CHASE_DEFAULTS,
      Scheduler: scheduler.ChaseScheduler,
      stages: scheduler.CHASE_FUNNEL_STAGES,
      drops: require('./drop-classes.js').DROP_CLASSES,
      purity,
      naming,
      classifier
    };
  }
  return {
    defaults: CHASE_DEFAULTS,
    Scheduler: ChaseScheduler,
    stages: CHASE_FUNNEL_STAGES,
    drops: DROP_CLASSES,
    purity: {
      partitionContentItems,
      previewEvidence,
      selectBestVariant,
      contentIdentityKeys,
      contentQuality,
      contentQualityEvent,
      contentQualityContest,
      qualityMarker
    },
    naming: {
      chaseTitleCandidate,
      chaseCollisionSuffix,
      previewOwnerUrl,
      slugTitleFromUrl,
      filenameFromUrl,
      normalizeMediaUrl,
      deriveSiteName
    },
    classifier: { collectChasePageData, settleChasePageInPage, peekChasePageInPage, chaseLinkPattern }
  };
}

function chaseDelay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function chaseSources(value) {
  if (value == null) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.filter(Boolean).map(source => typeof source === 'object'
    ? { tabId: Number.isFinite(source.tabId) ? source.tabId : null, pageUrl: source.pageUrl || null }
    : { tabId: Number.isFinite(source) ? source : null, pageUrl: null });
}

function mergeChaseSources(...groups) {
  const merged = new Map();
  for (const source of groups.flatMap(group => chaseSources(group))) {
    const key = String(source.tabId == null ? source.pageUrl || 'unknown' : source.tabId);
    const prior = merged.get(key) || source;
    merged.set(key, { tabId: source.tabId, pageUrl: source.pageUrl || prior.pageUrl || null });
  }
  return [...merged.values()];
}

function chaseSourceIds(sources) {
  return chaseSources(sources).map(source => source.tabId).filter(Number.isFinite);
}

function createChaseRunState(runId, mode) {
  return {
    runId,
    mode,
    active: true,
    sourceTabIds: new Set(),
    pageUrls: new Set(),
    managedTabs: new Set(),
    progress: new Map(),
    drops: {},
    purityDrops: {},
    directFullCount: 0,
    directQueued: 0,
    chased: 0,
    chasedYield: 0,
    chasedQueued: 0,
    deduped: 0,
    displayCount: 0,
    displayCandidates: new Map(),
    chasedIdentities: new Set(),
    directIdentities: new Map(),
    naming: { titles: new Map() },
    nextIndex: 0,
    errors: []
  };
}

function chasePublicStatus(state) {
  if (!state) return null;
  return {
    runId: state.runId,
    active: state.active,
    mode: state.mode,
    displayCount: state.displayCount,
    directFullCount: state.directFullCount,
    directQueued: state.directQueued,
    chased: state.chased,
    chasedYield: state.chasedYield,
    chasedQueued: state.chasedQueued,
    deduped: state.deduped,
    drops: { ...state.drops },
    purityDrops: { ...state.purityDrops },
    managedTabs: state.managedTabs.size,
    progress: [...state.progress.values()],
    errors: state.errors.slice(-5)
  };
}

function directDisplayKey(item, identities = null) {
  const keys = identities || chaseTools().purity.contentIdentityKeys(item, item && item.pageUrl);
  return `direct:${keys[0] || (item && item.url) || 'unknown'}`;
}

function chaseDisplayKey(entry) {
  return `chase:${entry.canonicalKey || entry.url}`;
}

function addDirectDisplayCandidates(state, items) {
  for (const item of items || []) {
    if (!item || !item.url || chaseTools().purity.previewEvidence(item)) continue;
    const identities = chaseTools().purity.contentIdentityKeys(item, item.pageUrl);
    const key = directDisplayKey(item, identities);
    const prior = state.displayCandidates.get(key);
    state.displayCandidates.set(key, {
      origin: 'direct',
      identities: new Set([...(prior ? prior.identities : []), ...identities])
    });
  }
}

function addChaseDisplayCandidates(state, entries) {
  for (const entry of entries || []) {
    const key = chaseDisplayKey(entry);
    if (!state.displayCandidates.has(key)) {
      state.displayCandidates.set(key, { origin: 'chase', identities: new Set() });
    }
  }
}

function reconcileChaseDisplayYield(state, payload) {
  const key = chaseDisplayKey(payload.entry);
  const identities = new Set(payload.identities || []);
  for (const [candidateKey, candidate] of [...state.displayCandidates.entries()]) {
    if (candidateKey !== key && [...candidate.identities].some(identity => identities.has(identity))) {
      state.displayCandidates.delete(candidateKey);
    }
  }
  state.displayCandidates.set(key, { origin: 'chase', identities });
}

function updateChaseDisplay(state) {
  state.displayCount = state.displayCandidates.size;
  state.directFullCount = [...state.displayCandidates.values()]
    .filter(candidate => candidate.origin === 'direct').length;
  return state.displayCount;
}

async function chaseSettings() {
  const tools = chaseTools();
  const stored = await chrome.storage.local.get(['chaseCapPerTab', 'chasePoolSize']).catch(() => ({}));
  const cap = Number(stored.chaseCapPerTab);
  const pool = Number(stored.chasePoolSize);
  const settings = {
    capPerTab: Number.isFinite(cap) ? Math.max(0, Math.min(500, Math.floor(cap))) : tools.defaults.capPerTab,
    poolSize: Number.isFinite(pool) ? Math.max(1, Math.min(8, Math.floor(pool))) : tools.defaults.poolSize,
    loadTimeoutMs: tools.defaults.loadTimeoutMs
  };
  setChasePoolLimit(settings.poolSize);
  return settings;
}

async function chaseExecuteFrames(tabId, func, args = []) {
  for (const allFrames of [true, false]) {
    try {
      return await chrome.scripting.executeScript({ target: { tabId, allFrames }, func, args }) || [];
    } catch (error) {   }
  }
  return [];
}

async function ensureChaseContentScript(tabId) {
  for (const allFrames of [true, false]) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames },
        files: ['lib/drop-classes.js', 'lib/host-normalizer.js', 'content.js']
      });
      return true;
    } catch (error) {   }
  }
  return false;
}

async function waitForChaseTab(tabId, timeoutMs) {
  const startedAt = Date.now();
  for (;;) {
    const tab = await chrome.tabs.get(tabId);
    if (tab && tab.status === 'complete') return tab;
    if (Date.now() - startedAt >= timeoutMs) throw new Error(`Chase load timed out after ${timeoutMs}ms`);
    await chaseDelay(100);
  }
}

async function reviveChaseSourceTab(tab) {
  let current = await chrome.tabs.get(tab.id);
  if (current.discarded === true) {


    await chrome.tabs.reload(tab.id);
    current = await waitForChaseTab(tab.id, chaseTools().defaults.loadTimeoutMs);
  }
  await ensureChaseContentScript(tab.id);
  return chrome.tabs.get(tab.id).catch(() => current);
}

async function collectChaseData(tabId) {
  const tools = chaseTools();
  const frames = await chaseExecuteFrames(tabId, tools.classifier.collectChasePageData);
  const merged = { links: [], media: [], pageMetadata: {}, href: null };
  for (const frame of frames) {
    const data = frame && frame.result;
    if (!data) continue;
    merged.links.push(...(data.links || []));
    merged.media.push(...(data.media || []));
    merged.href = merged.href || data.href || null;
    for (const [key, value] of Object.entries(data.pageMetadata || {})) {
      if (!merged.pageMetadata[key] && value) merged.pageMetadata[key] = value;
    }
  }
  return merged;
}

async function settleChaseContext(tabId) {
  const tools = chaseTools();
  await chrome.tabs.sendMessage(tabId, { action: 'wakeForSniff' }).catch(() => null);
  await chaseExecuteFrames(tabId, tools.classifier.settleChasePageInPage, [12000, 900]);
}

function enrichChaseMedia(items, data, pageUrl) {
  const metadata = new Map((data.media || []).map(item => [item.url, item.metadata || {}]));
  const enriched = (items || []).map(item => {
    const found = metadata.get(item.url) || {};
    const combined = { ...(data.pageMetadata || {}), ...found, ...(item.metadata || {}) };
    if (combined.mainMedia && item.thumbnail) learnContentMainPoster(item.thumbnail, pageUrl);
    return {
      ...item,
      pageUrl: item.pageUrl || pageUrl,
      metadata: combined,
      itemTitle: item.itemTitle || found.title || found.alt || found.figcaption || null
    };
  });
  const known = new Set(enriched.map(item => item.url));
  for (const item of data.media || []) {
    if (known.has(item.url)) continue;
    if (item.metadata && item.metadata.mainMedia && item.thumbnail) {
      learnContentMainPoster(item.thumbnail, pageUrl);
    }
    enriched.push({
      ...item,
      kind: item.kind || 'media',
      scan: true,
      pageUrl,
      metadata: { ...(data.pageMetadata || {}), ...(item.metadata || {}) },
      itemTitle: item.itemTitle || item.metadata && (item.metadata.title || item.metadata.alt) || null
    });
  }
  return enriched;
}

async function getFreshDetectedMedia(tabId) {
  const legacy = getDetectedMediaForTabLegacy(tabId);
  if (legacy.length === 0) return legacy;
  const pageUrl = (legacy.find(item => item && item.pageUrl) || {}).pageUrl || null;
  try {
    const data = await collectChaseData(tabId);
    const enriched = enrichChaseMedia(legacy, data, data.href || pageUrl);
    const partitioned = chaseTools().purity.partitionContentItems(enriched, {
      pageUrl: data.href || pageUrl,
      detailPage: chaseDetailPage(data.href || pageUrl)
    });
    return partitioned.keep.concat(partitioned.needsDetail.map(item => ({ ...item, needsDetail: true })))
      .filter(item => item && /^https?:/i.test(item.url || '') && !isSegmentMedia(item) &&
        (!looksLikePageUrl(item.url) || isManifestMedia(item)));
  } catch (error) {
    return getDetectedMediaForTab(tabId);
  }
}

async function harvestChaseContext(tabId, pageUrl, detailPage) {



  const earlyData = await collectChaseData(tabId).catch(() => ({ links: [], media: [], pageMetadata: {}, href: null }));
  await ensureChaseContentScript(tabId);
  await suppressPageDialogs(tabId).catch(() => false);
  await settleChaseContext(tabId);
  const raw = [];
  const plan = planScraping({ tabId, pageUrl, exclude: ['native'], order: ['harvest', 'scrape', 'sniff'] });
  for (const method of plan) {
    try {
      const result = await scrapeByMethod(method);
      if (method.method === 'harvest' || method.method === 'sniff') {
        raw.push(...getDetectedMediaForTab(tabId));
      } else if (Array.isArray(result)) {
        raw.push(...result);
      }
    } catch (error) {
      noteScrapeFailure(`chase-${method.method}`, pageUrl, error);
    }
  }




  const lateData = await collectChaseData(tabId);
  const navigatedAway = Boolean(earlyData.href && pageUrl &&
    earlyData.href === pageUrl && lateData.href !== pageUrl);
  const data = navigatedAway ? earlyData : lateData;
  const enriched = enrichChaseMedia(raw, data, pageUrl);
  const partitioned = chaseTools().purity.partitionContentItems(enriched, { pageUrl, detailPage });
  return { ...partitioned, data, pageUrl, raw: enriched };
}

function recordPurityDrops(state, pageUrl, drops, origin = 'direct') {
  const tools = chaseTools();
  for (const entry of drops || []) {
    const dropClass = entry.dropClass;
    state.purityDrops[dropClass] = (state.purityDrops[dropClass] || 0) + 1;
    funnelStage(pageUrl, dropClass, 1);
    funnelItem(pageUrl, { url: entry.item.url, key: entry.item.canonicalKey || entry.item.url, kind: entry.item.kind }, dropClass, dropClass);
    logNativeEvent('content-drop', { pageUrl: redactUrl(pageUrl), url: redactUrl(entry.item.url), dropClass, origin });
    if (dropClass === tools.drops.PREVIEW_SUPERSEDED) {


      createChaseDropRecord(state, {
        tab: { tabId: null, pageUrl },
        entry: entry.item,
        dropClass,
        origin,
        sourceTabs: []
      }).catch(() => {});
    }
  }
}

function chaseDetailPage(url) {
  try {
    return Boolean(chaseTools().classifier.chaseLinkPattern(new URL(url)).pattern);
  } catch (error) {
    return false;
  }
}

async function loadChaseDestination(entry, tab, claim, state) {
  const created = await chrome.tabs.create({ url: entry.url, active: false });
  claim.managedTabId = created.id;
  state.managedTabs.add(created.id);
  chaseContexts.set(created.id, { chaseDepth: 1, runId: state.runId, sourceTabs: chaseSources(tab) });
  const loaded = await waitForChaseTab(created.id, chaseTools().defaults.loadTimeoutMs);
  const pageUrl = loaded.url || entry.url;
  const harvested = await harvestChaseContext(created.id, pageUrl, true);
  recordPurityDrops(state, tab.pageUrl, harvested.drops, 'chased');
  const usable = harvested.keep.filter(item => item && item.url && !isImageMedia(item) && !isSegmentMedia(item) &&
    (!looksLikePageUrl(item.url) || isManifestMedia(item)));
  let winner = pickBestCandidate(usable);
  if (!winner) return { media: null, pageUrl, managedTabId: created.id, pageData: harvested.data };
  try {
    const variants = await discoverQualityVariants(winner.url, created.id);
    if (variants.best && variants.best !== winner.url) winner = { ...winner, url: variants.best };
  } catch (error) {   }
  winner = {
    ...winner,
    pageUrl,
    qualityAlternatives: usable,
    qualityMetadata: chaseTools().purity.contentQuality(winner)
  };
  return { media: winner, pageUrl, managedTabId: created.id, pageData: harvested.data };
}

async function closeChaseDestination(state, tab, claim, result) {
  const tabId = claim.managedTabId || (result && result.managedTabId);
  if (!Number.isFinite(tabId) || tabId === tab.tabId) return;
  await chrome.tabs.remove(tabId).catch(() => {});
  chaseContexts.delete(tabId);
  state.managedTabs.delete(tabId);
}





async function mintChaseUrlAtDispatch(downloadTask) {
  if (!(downloadTask.chaseDepth > 0 && downloadTask.chaseUrl) || downloadTask.dispatchFresh === true) {
    return downloadTask;
  }
  const tools = chaseTools();
  await acquireChaseContext();
  let tabId = null;
  try {
    const created = await chrome.tabs.create({ url: downloadTask.chaseUrl, active: false });
    tabId = created.id;
    chaseContexts.set(tabId, {
      chaseDepth: 1,
      runId: downloadTask.runId || 'dispatch',
      sourceTabs: chaseSources(downloadTask.sourceTabs)
    });
    const loaded = await waitForChaseTab(tabId, tools.defaults.loadTimeoutMs);
    const pageUrl = loaded.url || downloadTask.chaseUrl;
    const harvested = await harvestChaseContext(tabId, pageUrl, true);
    const usable = harvested.keep.filter(item => item && item.url && !isImageMedia(item) && !isSegmentMedia(item) &&
      (!looksLikePageUrl(item.url) || isManifestMedia(item)));
    let winner = pickBestCandidate(usable);
    if (!winner) throw new Error(tools.drops.CHASE_NO_VIDEO_FOUND);
    try {
      const variants = await discoverQualityVariants(winner.url, tabId);
      if (variants.best && variants.best !== winner.url) winner = { ...winner, url: variants.best };
    } catch (error) {   }

    const previousCanonical = downloadTask.canonicalKey;
    const canonicalKey = tools.naming.normalizeMediaUrl(winner.url) || winner.url;
    const sourceTabId = chaseSourceIds(downloadTask.sourceTabs)[0];
    const quality = tools.purity.qualityMarker(winner);
    const qualityMetadata = tools.purity.contentQuality(winner);
    Object.assign(downloadTask, {
      url: winner.url,
      urls: winner.urls || null,
      canonicalKey,
      tabId: Number.isFinite(sourceTabId) ? sourceTabId : null,
      quality,
      qualityMetadata,
      qualityAlternatives: usable,
      mimeType: winner.mimeType || winner.contentType || (winner.metadata && winner.metadata.contentType) || downloadTask.mimeType || null,
      dispatchFresh: true,
      resolvedFromPage: true
    });
    await rememberDownloadKey(canonicalKey, 'pending', { quality, qualityMetadata });
    if (previousCanonical && previousCanonical !== canonicalKey) {
      await forgetDownloadKey(previousCanonical);
    }
    await downloadEngine.updateDownloadIgnoreMissing(downloadTask.id, {
      url: winner.url,
      urls: winner.urls || null,
      canonicalKey,
      tabId: downloadTask.tabId,
      quality,
      qualityMetadata,
      qualityAlternatives: usable,
      mimeType: winner.mimeType || winner.contentType || (winner.metadata && winner.metadata.contentType) || downloadTask.mimeType || null,
      dispatchFresh: true,
      resolvedFromPage: true
    }).catch(() => {});
    notePageReScrape(downloadTask.pageUrl || pageUrl);
    return downloadTask;
  } finally {
    if (tabId != null) {
      await chrome.tabs.remove(tabId).catch(() => {});
      chaseContexts.delete(tabId);
    }
    releaseChaseContext();
  }
}

async function tagChaseRecord(state, { downloadId = null, identities = [], sourceTabs = [] }) {
  const all = await downloadEngine.storage.getAllDownloads().catch(() => []);
  const keys = new Set(identities || []);
  const record = all.find(row => row && row.id === downloadId) || all.find(row => {
    if (!row) return false;
    const own = chaseTools().purity.contentIdentityKeys(row, row.pageUrl);
    if (row.canonicalKey) own.push(row.canonicalKey);
    if (row.assetKey) own.push(row.assetKey);
    return own.some(key => keys.has(key));
  });
  if (!record) return null;
  const sourceTabsMerged = mergeChaseSources(record.sourceTabs, sourceTabs);
  const patch = {
    sourceTabs: sourceTabsMerged,
    sourceTabIds: chaseSourceIds(sourceTabsMerged),
    runId: record.runId || state.runId
  };
  await downloadEngine.storage.updateDownload(record.id, patch).catch(() => {});
  return record.id;
}

async function queueChaseYield(state, payload) {
  const tools = chaseTools();
  const media = payload.media;
  const pageData = payload.pageData || { pageMetadata: {}, media: [] };
  const naming = tools.naming.chaseTitleCandidate(media, pageData.pageMetadata, payload.pageUrl);
  const key = payload.entry.canonicalKey || payload.entry.url;
  const uniqueSuffix = tools.naming.chaseCollisionSuffix(state.naming, naming, key);
  for (const identity of payload.identities || []) state.chasedIdentities.add(identity);
  reconcileChaseDisplayYield(state, payload);
  state.chasedYield += 1;
  const report = {};
  const id = await downloadEngine.addToQueue({
    url: media.url,
    urls: media.urls || null,
    kind: 'video',
    filename: media.filename || tools.naming.filenameFromUrl(media.url),
    title: naming.title,
    sharedFallbackTitle: naming.sharedFallbackTitle,
    metadata: naming.metadata,
    contentDispositionName: media.contentDispositionName || media.serverFilename || media.filename || naming.metadata.contentDispositionName || null,
    mimeType: media.mimeType || media.contentType || null,
    size: media.size || null,
    site: media.site || tools.naming.deriveSiteName(payload.pageUrl),
    tags: media.tags || null,
    pageUrl: payload.pageUrl,
    tabId: payload.claim.managedTabId,
    thumbnail: media.thumbnail || null,
    uniqueSuffix,
    index: state.nextIndex++,
    scan: true,
    origin: 'chased',
    chaseDepth: 1,
    chaseUrl: payload.entry.url,
    runId: state.runId,
    sourceTabs: payload.sourceTabs,
    sourceTabIds: chaseSourceIds(payload.sourceTabs),
    quality: tools.purity.qualityMarker(media),
    qualityMetadata: tools.purity.contentQuality(media),
    qualityAlternatives: media.qualityAlternatives || [media],
    targetFormat: state.targetFormat || null,
    extractAudio: state.extractAudio === true,
    force: payload.force === true
  }, report);
  payload.claim.downloadId = id || payload.claim.downloadId;
  if (id && !report.deduped) state.chasedQueued += 1;
  await tagChaseRecord(state, {
    downloadId: id,
    identities: payload.identities,
    sourceTabs: payload.sourceTabs
  });
  return { id, report };
}

async function createChaseDropRecord(state, payload) {
  const tools = chaseTools();
  const entry = payload.entry || {};
  const url = entry.url || entry.canonicalKey || payload.tab.pageUrl;
  const pageUrl = payload.tab.pageUrl || entry.pageUrl || url;
  const naming = tools.naming.chaseTitleCandidate(entry, entry.pageMetadata || {}, url);
  const dropClass = payload.dropClass;
  const canonicalKey = tools.naming.normalizeMediaUrl(url) || url;
  const existingRecords = await downloadEngine.storage.getAllDownloads().catch(() => []);
  const existing = existingRecords.find(record => record && record.runId === state.runId &&
    record.dropClass === dropClass &&
    (tools.naming.normalizeMediaUrl(record.chaseUrl || record.url) || record.chaseUrl || record.url) === canonicalKey);
  if (existing) {
    const sourceTabs = mergeChaseSources(existing.sourceTabs, payload.sourceTabs, payload.tab);
    await downloadEngine.storage.updateDownload(existing.id, {
      sourceTabs,
      sourceTabIds: chaseSourceIds(sourceTabs)
    }).catch(() => {});
    return existing.id;
  }
  const id = await downloadEngine.storage.createDownload();
  const skipped = dropClass === tools.drops.CHASE_BUDGET_EXCEEDED ||
    dropClass === tools.drops.PREVIEW_SUPERSEDED || dropClass === tools.drops.DUPLICATE;
  const sourceTabs = mergeChaseSources(payload.sourceTabs, payload.tab);
  const record = {
    id,
    url,
    canonicalKey,
    assetKey: null,
    kind: entry.kind || 'video',
    filename: tools.naming.filenameFromUrl(url),
    title: naming.title || tools.naming.slugTitleFromUrl(url) || null,
    metadata: naming.metadata,
    pageUrl,
    chaseUrl: entry.chaseUrl || url,
    status: skipped ? 'skipped' : 'failed',
    reason: dropClass,
    dropClass,
    skipReason: skipped ? dropClass : null,
    errorMessage: skipped ? null : `${dropClass}${payload.error && payload.error.message ? `: ${payload.error.message}` : ''}`,
    origin: payload.origin || 'chased',
    chaseDepth: payload.origin === 'direct' ? 0 : 1,
    runId: state.runId,
    sourceTabs,
    sourceTabIds: chaseSourceIds(sourceTabs),
    quality: tools.purity.qualityMarker(entry),
    qualityMetadata: tools.purity.contentQuality(entry),
    statusTime: Date.now(),
    startTime: Date.now(),
    retryCount: 0
  };
  await downloadEngine.storage.updateDownload(id, record);
  safeSendMessage({ action: skipped ? 'downloadSkipped' : 'downloadFailed', downloadId: id, reason: dropClass });
  return id;
}

async function recordChaseDrop(state, payload) {
  const tools = chaseTools();
  const entries = Array.isArray(payload.entry && payload.entry.entries)
    ? payload.entry.entries : [payload.entry || { url: payload.tab.pageUrl }];
  state.drops[payload.dropClass] = (state.drops[payload.dropClass] || 0) + payload.count;
  const claimSources = payload.claim ? [...payload.claim.sources.values()] : [];
  for (const entry of entries) {
    const url = entry.url || entry.canonicalKey || payload.tab.pageUrl;
    if (payload.dropClass === tools.drops.CHASE_LOAD_FAILED ||
        payload.dropClass === tools.drops.CHASE_NO_VIDEO_FOUND) {
      state.displayCandidates.delete(chaseDisplayKey(entry));
    }
    funnelStage(payload.tab.pageUrl, payload.dropClass, 1);
    funnelItem(payload.tab.pageUrl, { url, key: entry.canonicalKey || url, kind: 'video' }, payload.dropClass, payload.dropClass);
    await createChaseDropRecord(state, {
      tab: payload.tab,
      entry,
      dropClass: payload.dropClass,
      error: payload.error,
      origin: 'chased',
      sourceTabs: mergeChaseSources(claimSources, payload.tab)
    });
  }
  logNativeEvent('chase-drop', {
    runId: state.runId,
    pageUrl: redactUrl(payload.tab.pageUrl),
    dropClass: payload.dropClass,
    count: payload.count,
    error: payload.error && payload.error.message || null
  });
}

async function queueDirectItems(state, tab, harvested, kind) {
  const tools = chaseTools();
  const candidates = [...harvested.keep, ...harvested.needsDetail];
  for (const item of candidates) {
    if (!item || !item.url || isSegmentMedia(item)) continue;
    if (kind !== 'auto' && isImageMedia(item)) continue;
    if (looksLikePageUrl(item.url) && !isManifestMedia(item)) continue;
    const identities = tools.purity.contentIdentityKeys(item, item.pageUrl || tab.pageUrl);
    const chasedHit = identities.some(key => state.chasedIdentities.has(key));
    if (chasedHit) {
      const dropClass = tools.purity.previewEvidence(item) ? tools.drops.PREVIEW_SUPERSEDED : tools.drops.DUPLICATE;
      state.deduped += 1;
      state.displayCandidates.delete(directDisplayKey(item, identities));
      funnelStage(tab.pageUrl, dropClass, 1);
      funnelItem(tab.pageUrl, { url: item.url, key: item.canonicalKey || item.url, kind: item.kind }, dropClass, dropClass);
      await tagChaseRecord(state, { identities, sourceTabs: [tab] });
      continue;
    }
    if (tools.purity.previewEvidence(item)) {


      const owner = item.metadata && item.metadata.detailUrl || item.chaseUrl ||
        tools.naming.previewOwnerUrl(item.url, item.pageUrl || tab.pageUrl) || item.pageUrl || tab.pageUrl;
      await recordChaseDrop(state, {
        tab,
        entry: { ...item, url: owner, chaseUrl: owner },
        dropClass: tools.drops.CHASE_NO_VIDEO_FOUND,
        count: 1,
        error: null
      });
      continue;
    }
    const priorKey = identities.find(key => state.directIdentities.has(key));
    if (priorKey) {
      state.deduped += 1;
      state.displayCandidates.delete(directDisplayKey(item, identities));
      await tagChaseRecord(state, {
        downloadId: state.directIdentities.get(priorKey),
        identities,
        sourceTabs: [tab]
      });
      continue;
    }
    const pageData = harvested.data || { pageMetadata: {} };
    const report = {};
    const id = await downloadEngine.addToQueue({
      url: item.url,
      urls: item.urls || null,
      kind: kind === 'auto' ? classifyMedia(item) : 'video',
      filename: item.filename || tools.naming.filenameFromUrl(item.url),
      title: item.itemTitle || item.title || null,
      sharedFallbackTitle: pageData.pageMetadata.title || null,
      metadata: item.metadata || null,
      contentDispositionName: item.contentDispositionName || item.serverFilename || item.filename || null,
      mimeType: item.mimeType || item.contentType || null,
      size: item.size || null,
      site: item.site || tools.naming.deriveSiteName(tab.pageUrl),
      tags: item.tags || null,
      pageUrl: item.pageUrl || tab.pageUrl,
      tabId: tab.tabId,
      thumbnail: item.thumbnail || null,
      uniqueSuffix: !item.title && !item.itemTitle,
      index: state.nextIndex++,
      scan: true,
      origin: 'direct',
      chaseDepth: 0,
      chaseUrl: item.pageUrl || tab.pageUrl,
      runId: state.runId,
      sourceTabs: [tab],
      sourceTabIds: [tab.tabId],
      quality: tools.purity.qualityMarker(item),
      qualityMetadata: tools.purity.contentQuality(item),
      qualityAlternatives: [item],
      targetFormat: state.targetFormat || null,
      extractAudio: state.extractAudio === true
    }, report);
    if (id && !report.deduped) state.directQueued += 1;
    for (const identity of identities) {
      if (!state.directIdentities.has(identity)) state.directIdentities.set(identity, id);
    }
    await tagChaseRecord(state, { downloadId: id, identities, sourceTabs: [tab] });
    if (report.deduped || report.junk || report.dropClass || report.previewSuperseded) {
      state.displayCandidates.delete(directDisplayKey(item, identities));
    }
    updateChaseDisplay(state);
  }
}

async function knownChaseHosts() {
  const adapters = await loadAdapters().catch(() => null);
  return Object.values(adapters || {}).flatMap(entry => entry.hosts || []);
}

async function handleMsgDownloadScope(request, respond, _sender) {
  const tools = chaseTools();
  const scope = request.scope;
  if (scope !== 'tab' && scope !== 'tabs') {
    respond({ success: false, error: 'downloadScope requires tab or tabs; Mode 1 uses the existing single-item path' });
    return;
  }
  const settings = await chaseSettings();
  const state = createChaseRunState(`chase-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, scope === 'tab' ? 2 : 3);
  state.targetFormat = request.targetFormat || null;
  state.extractAudio = request.extractAudio === true;
  chaseRuns.set(state.runId, state);
  while (chaseRuns.size > CHASE_RUN_LIMIT) chaseRuns.delete(chaseRuns.keys().next().value);
  let tabs;
  if (scope === 'tab') {
    const active = await chrome.tabs.query({ active: true, currentWindow: true });
    const tabId = Number.isFinite(request.tabId) ? request.tabId : (active[0] || {}).id;
    const tab = Number.isFinite(tabId) ? await chrome.tabs.get(tabId).catch(() => null) : null;
    tabs = tab && /^https?:/i.test(tab.url || '') ? [tab] : [];
  } else {
    tabs = (await chrome.tabs.query({})).filter(tab => /^https?:/i.test(tab.url || ''));
  }
  if (tabs.length === 0) {
    state.active = false;
    respond({ success: false, error: 'No open HTTP(S) tab is available to harvest' });
    return;
  }

  const knownHosts = await knownChaseHosts();
  const scheduler = new tools.Scheduler({
    capPerTab: settings.capPerTab,
    poolSize: settings.poolSize,
    loadTimeoutMs: settings.loadTimeoutMs,
    runId: state.runId,
    hooks: {
      classify: (links, pageUrl, options) => tools.classifier.classifyChaseLinks
        ? tools.classifier.classifyChaseLinks(links, pageUrl, options)
        : classifyChaseLinks(links, pageUrl, options),
      probe: async (entry, tab) => {
        const frames = await chaseExecuteFrames(tab.tabId, tools.classifier.peekChasePageInPage, [entry.url, 5000]);
        const proof = frames.map(frame => frame && frame.result).find(result => result && result.ok);
        return proof || { ok: false, ogType: null };
      },
      qualified: async ({ tab, count, candidates }) => {
        state.chased += count;
        addChaseDisplayCandidates(state, candidates.slice(0, settings.capPerTab));
        funnelStage(tab.pageUrl, tools.stages.CHASED, count);
      },
      load: async (entry, tab, claim) => {
        await acquireChaseContext();
        try {
          return await loadChaseDestination(entry, tab, claim, state);
        } catch (error) {
          releaseChaseContext();
          throw error;
        }
      },
      yield: async payload => {
        funnelStage(payload.tab.pageUrl, tools.stages.CHASED_YIELD, 1);
        await queueChaseYield(state, { ...payload, pageData: payload.pageData || (payload.result && payload.result.pageData) });
      },
      drop: payload => recordChaseDrop(state, payload),
      duplicate: async ({ claim, alias }) => {
        state.deduped += 1;
        await tagChaseRecord(state, {
          downloadId: claim.downloadId,
          identities: alias ? [alias] : [claim.key],
          sourceTabs: [...claim.sources.values()]
        });
      },
      close: async ({ tab, claim, result }) => {
        try {
          await closeChaseDestination(state, tab, claim, result);
        } finally {
          releaseChaseContext();
        }
      },
      progress: payload => {
        state.progress.set(String(payload.tabId), payload);
        updateChaseDisplay(state);
        safeSendMessage({ action: 'chaseProgress', ...payload, displayCount: state.displayCount, status: chasePublicStatus(state) });
      },
      starvation: payload => {
        logNativeEvent('chase-starvation', payload);
        console.warn('[chase] classifier-under-selecting', JSON.stringify(payload));
      }
    }
  });

  const summaries = [];
  try {
    for (const source of tabs) {
      state.sourceTabIds.add(source.id);
      state.pageUrls.add(source.url);
      let tab = { tabId: source.id, pageUrl: source.url };
      try {
        const live = await reviveChaseSourceTab(source);
        tab = { tabId: live.id, pageUrl: live.url || source.url };
        await captureSiteAuth(tab.pageUrl, tab.pageUrl).catch(() => {});
        const detailPage = chaseDetailPage(tab.pageUrl);
        const harvested = await harvestChaseContext(tab.tabId, tab.pageUrl, detailPage);
        recordPurityDrops(state, tab.pageUrl, harvested.drops, 'direct');
        const directFull = harvested.keep.filter(item => !chaseTools().purity.previewEvidence(item) &&
          (request.kind === 'auto' || !isImageMedia(item)) && !isSegmentMedia(item) &&
          (!looksLikePageUrl(item.url) || isManifestMedia(item)));
        addDirectDisplayCandidates(state, directFull);
        updateChaseDisplay(state);
        reportRunStart(tab.pageUrl, directFull.length + harvested.needsDetail.length);
        const ownerLinks = harvested.needsDetail.map(item => ({
          url: chaseTools().naming.previewOwnerUrl(item.url, item.pageUrl || tab.pageUrl) || item.pageUrl || tab.pageUrl,
          hasMediaThumb: true,
          title: item.itemTitle || item.title || null,
          metadata: item.metadata || null
        }));
        const summary = await scheduler.runTab({
          ...tab,
          links: [...(harvested.data.links || []), ...ownerLinks],
          chaseDepth: 0,
          classifierOptions: { knownHosts }
        });
        summaries.push(summary);
        await queueDirectItems(state, tab, harvested, request.kind || 'video');
      } catch (error) {
        state.errors.push({ tabId: tab.tabId, pageUrl: tab.pageUrl, error: error.message });
        await recordChaseDrop(state, {
          tab,
          entry: { url: tab.pageUrl },
          dropClass: tools.drops.CHASE_LOAD_FAILED,
          error,
          count: 1
        });
      }
    }
  } finally {
    for (const tabId of [...state.managedTabs]) {
      await chrome.tabs.remove(tabId).catch(() => {});
      chaseContexts.delete(tabId);
      state.managedTabs.delete(tabId);
    }
    state.active = false;
    updateChaseDisplay(state);
  }

  safeSendMessage({ action: 'chaseComplete', status: chasePublicStatus(state) });
  const result = {
    success: true,
    runId: state.runId,
    mode: state.mode,
    tabs: summaries.length,
    directQueued: state.directQueued,
    chased: state.chased,
    chasedYield: state.chasedYield,
    chasedQueued: state.chasedQueued,
    deduped: state.deduped,
    drops: state.drops,
    purityDrops: state.purityDrops,
    displayCount: state.displayCount,
    managedTabs: state.managedTabs.size,
    errors: state.errors,
    status: chasePublicStatus(state)
  };
  logNativeEvent('chase-run', result);
  respond(result);
}

async function handleMsgChaseStatus(request, respond, _sender) {
  let found = null;
  for (const state of chaseRuns.values()) {
    if (Number.isFinite(request.tabId) && state.sourceTabIds.has(request.tabId)) found = state;
    else if (request.pageUrl && state.pageUrls.has(request.pageUrl)) found = state;
    if (request.runId && state.runId === request.runId) found = state;
  }
  respond({ success: true, run: chasePublicStatus(found) });
}

async function handleMsgRetryChase(request, respond, _sender) {
  const tools = chaseTools();
  const all = await downloadEngine.storage.getAllDownloads();
  const record = all.find(entry => entry.id === request.downloadId);
  if (!record) {
    respond({ success: false, error: 'Unknown chase entry' });
    return;
  }
  const state = createChaseRunState(`chase-retry-${Date.now()}`, 2);
  state.targetFormat = record.targetFormat || null;
  state.extractAudio = record.extractAudio === true;
  const url = record.chaseUrl || record.url;
  const tab = {
    tabId: chaseSourceIds(record.sourceTabs)[0] || null,
    pageUrl: record.pageUrl || url
  };
  state.sourceTabIds.add(tab.tabId);
  state.pageUrls.add(tab.pageUrl);
  const entry = { url, canonicalKey: record.canonicalKey || url, title: record.title, metadata: record.metadata || {} };
  const claim = { key: entry.canonicalKey, managedTabId: null, sources: new Map(), aliases: new Set(), downloadId: null };
  claim.sources.set(String(tab.tabId || tab.pageUrl), tab);
  await acquireChaseContext();
  try {
    let timer = null;
    const expiry = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Chase load timed out after ${tools.defaults.loadTimeoutMs}ms`)), tools.defaults.loadTimeoutMs);
      timer.unref?.();
    });
    const result = await Promise.race([loadChaseDestination(entry, tab, claim, state), expiry]).finally(() => clearTimeout(timer));
    if (!result.media) throw new Error(tools.drops.CHASE_NO_VIDEO_FOUND);
    const payload = {
      media: result.media,
      pageUrl: result.pageUrl,
      pageData: result.pageData,
      entry,
      tab,
      claim,
      identities: tools.purity.contentIdentityKeys(result.media, result.pageUrl),
      sourceTabs: mergeChaseSources(record.sourceTabs, tab),
      force: true
    };
    const queued = await queueChaseYield(state, payload);
    if (!queued.id) throw new Error('Could not queue the chase retry');
    await downloadEngine.deleteDownload(record.id).catch(() => {});
    respond({ success: true, downloadId: queued.id });
  } catch (error) {
    await downloadEngine.storage.updateDownload(record.id, {
      status: 'failed',
      reason: tools.drops.CHASE_LOAD_FAILED,
      dropClass: tools.drops.CHASE_LOAD_FAILED,
      errorMessage: error.message
    }).catch(() => {});
    respond({ success: false, error: error.message });
  } finally {
    await closeChaseDestination(state, tab, claim, null);
    releaseChaseContext();
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    mergeChaseSources,
    chaseSourceIds,
    setChasePoolLimit,
    acquireChaseContext,
    releaseChaseContext,
    mintChaseUrlAtDispatch,
    createChaseRunState,
    chasePublicStatus,
    harvestChaseContext,
    getFreshDetectedMedia,
    queueChaseYield,
    createChaseDropRecord,
    handleMsgDownloadScope,
    handleMsgChaseStatus,
    handleMsgRetryChase
  };
}












const CHALLENGE_HTML_MARKERS = [
  'just a moment', 'cf-chl', 'challenge-platform', 'cf-browser-verification',
  'enable javascript and cookies', 'captcha', 'checking your browser',
  'verify you are human', 'attention required'
];

function challengeOrigin(url) {
  return new URL(String(url || '')).origin;
}

function challengeHtml(text) {
  const low = String(text || '').slice(0, 200000).toLowerCase();
  return CHALLENGE_HTML_MARKERS.some(marker => low.includes(marker));
}

function challengeHeader(response) {
  const value = response && response.headers && response.headers.get
    ? response.headers.get('cf-mitigated') : null;
  return value && value.toLowerCase().includes('challenge') ? value : null;
}

async function responseText(response) {
  if (response && typeof response.clone === 'function') {
    const copy = response.clone();
    if (copy && typeof copy.text === 'function') return copy.text();
  }
  if (response && typeof response.text === 'function') return response.text();
  return '';
}



function validateChallengePayload(url, payload) {
  const value = payload || {};
  const text = String(value.text || '');
  const status = value.status == null ? 200 : Number(value.status);
  const contentType = String(value.contentType || '');
  if (challengeHtml(text)) return { ok: false, reason: 'challenge' };
  if (status === 0) return { ok: false, reason: 'http-0' };
  if (status >= 400) return { ok: false, reason: `http-${status}` };
  if (/\.m3u8(?:[?#]|$)/i.test(url) && !/#EXTM3U|#EXT-X-/m.test(text)) {
    return { ok: false, reason: 'not-hls' };
  }
  if (/\.mpd(?:[?#]|$)/i.test(url) && !/<MPD(?:\s|>)/m.test(text)) {
    return { ok: false, reason: 'not-dash' };
  }
  if (/text\/html/i.test(contentType) && text.length < 1000 && !value.hasVideo) {
    return { ok: false, reason: 'thin-html' };
  }
  return { ok: true, reason: null };
}

class ChallengeBroker {
  constructor(adapters = {}) {
    this.normalFetch = adapters.normalFetch || ((url, options) => fetch(url, options));
    this.sessionFetch = adapters.sessionFetch || this.normalFetch;
    this.openVisibleTab = adapters.openVisibleTab || (async url => ({ tabId: null, url }));
    this.waitForDestination = adapters.waitForDestination || (async () => ({ ok: true }));
    this.getSession = adapters.getSession || (async () => null);
    this.saveSession = adapters.saveSession || (async () => {});
    this.getCookies = adapters.getCookies || (async () => []);
    this.getUserAgent = adapters.getUserAgent || (() => (globalThis.navigator && globalThis.navigator.userAgent) || '');
    this.getProxy = adapters.getProxy || (async () => null);
    this.acquire = adapters.acquire || (async () => {});
    this.release = adapters.release || (() => {});
    this.timeoutMs = Number.isFinite(adapters.timeoutMs) ? adapters.timeoutMs : 120000;
    this.now = adapters.now || (() => Date.now());
    this.queues = new Map();
    this.sessionHints = new Map();
    this.hydrated = false;
  }

  async detect(url, response) {
    const mitigated = challengeHeader(response);
    if (mitigated) return { challenge: true, reason: 'cf-mitigated', response };
    const contentType = response && response.headers && response.headers.get
      ? response.headers.get('content-type') || '' : '';
    if (!/text\/html/i.test(contentType)) return { challenge: false, response };
    const status = Number(response.status || 200);
    const declared = Number(response.headers.get('content-length') || 0);


    if (status === 200 && declared > 200000) return { challenge: false, response };
    if (status !== 200 && ![401, 403, 429, 503].includes(status)) return { challenge: false, response };
    const text = await responseText(response);
    return { challenge: challengeHtml(text), reason: 'html-signature', response, text };
  }

  async readPayload(url, response) {
    if (response && response.__challengePayload) return response.__challengePayload;
    const contentType = response && response.headers && response.headers.get
      ? response.headers.get('content-type') || '' : '';
    const needsText = /text\/html|mpegurl|dash\+xml|text\/plain/i.test(contentType) ||
      /\.(?:m3u8|mpd)(?:[?#]|$)/i.test(url);
    const text = needsText ? await responseText(response) : '';
    return {
      text,
      status: response && response.status != null ? Number(response.status) : 200,
      contentType,
      hasVideo: false
    };
  }

  async validate(url, response) {
    if (challengeHeader(response)) return { ok: false, reason: 'challenge' };
    return validateChallengePayload(url, await this.readPayload(url, response));
  }

  hasSession(origin) {
    return this.sessionHints.has(origin);
  }

  rememberSession(session) {
    if (session && session.origin) this.sessionHints.set(session.origin, session);
  }

  async solve(url, detection) {
    const origin = challengeOrigin(url);
    const previous = this.queues.get(origin) || Promise.resolve();
    const task = previous.then(() => this.solveOrigin(url, detection));
    this.queues.set(origin, task.catch(() => {}));
    return task;
  }

  async solveOrigin(url, detection) {
    const origin = challengeOrigin(url);
    await this.acquire(origin);
    try {
      let session = await this.getSession(origin);
      if (session) this.rememberSession(session);
      if (!session || !session.tabId || session.url !== url) {
        session = await this.openVisibleTab(url, origin, session && session.tabId);
        await this.saveSession(session);
      }
      const ready = await this.waitForDestination(session.tabId, url, this.timeoutMs);
      if (!ready || ready.ok === false) {
        throw new Error(`Cloudflare destination was not validated for ${origin}: ${(ready && ready.reason) || 'timeout'}`);
      }
      session.lastVerifiedAt = this.now();
      session.detection = detection.reason;
      await this.saveSession(session);
      this.rememberSession(session);
      return session;
    } finally {
      this.release(origin);
    }
  }

  async retrySession(url, options, session) {
    let retry = await this.sessionFetch(session.tabId, url, options);
    let validation = await this.validate(url, retry);
    if (!validation.ok) {


      const ready = await this.waitForDestination(session.tabId, url, this.timeoutMs);
      if (!ready || ready.ok === false) {
        throw new Error(`Cloudflare challenge persisted for ${challengeOrigin(url)}: ${validation.reason}`);
      }
      retry = await this.sessionFetch(session.tabId, url, options);
      validation = await this.validate(url, retry);
      if (!validation.ok) {
        throw new Error(`Cloudflare challenge persisted for ${challengeOrigin(url)}: ${validation.reason}`);
      }
    }
    return retry;
  }

  async fetch(url, options = {}) {
    const origin = challengeOrigin(url);
    const hint = this.sessionHints.get(origin);
    if (hint) {
      const session = await this.getSession(origin).catch(() => null);
      if (!session || !session.tabId) {
        this.sessionHints.delete(origin);
      } else {
        this.rememberSession(session);
        const reused = await this.sessionFetch(session.tabId, url, options).catch(() => null);
        if (reused) {
          const validation = await this.validate(url, reused);
          if (validation.ok) return reused;
          if (['challenge', 'thin-html', 'not-hls', 'not-dash'].includes(validation.reason)) {
            const solved = await this.solve(url, { reason: 'session-revalidation', response: reused });
            return this.retrySession(url, options, solved);
          }
        }
      }
    }
    const response = await this.normalFetch(url, options);
    const detection = await this.detect(url, response);
    if (!detection.challenge) return response;
    if (response.body && typeof response.body.cancel === 'function') {
      response.body.cancel().catch(() => {});
    }
    const session = await this.solve(url, detection);
    return this.retrySession(url, options, session);
  }

  async exportSession(origin, url) {
    const session = await this.getSession(origin);
    if (session) this.rememberSession(session);
    else this.sessionHints.delete(origin);
    const cookies = await this.getCookies(origin);
    const base = {
      userAgent: this.getUserAgent(),
      proxy: await this.getProxy(),
      cookieHeader: cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; '),
      cookieRecords: cookies
    };
    if (!session || !session.tabId) return { ...base, ok: true, required: false };
    const response = await this.sessionFetch(session.tabId, url, { method: 'GET' });
    const validation = await this.validate(url, response);
    return {
      ...base,
      ok: validation.ok,
      required: true,
      reason: validation.reason,
      status: response.status,
      validatedAt: this.now()
    };
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    CHALLENGE_HTML_MARKERS,
    challengeOrigin,
    challengeHtml,
    challengeHeader,
    responseText,
    validateChallengePayload,
    ChallengeBroker
  };
}











const CHALLENGE_SESSION_KEY = 'challengeSessions';
const CHALLENGE_SESSION_LIMIT = 12;

function browserUserAgent() {
  return (globalThis.navigator && globalThis.navigator.userAgent) || '';
}

function readChallengeDestination() {
  const text = String((document.body && document.body.innerText) ||
    (document.documentElement && document.documentElement.innerHTML) || '').slice(0, 200000);
  return {
    href: location.href,
    title: document.title,
    text,
    status: 200,
    contentType: document.contentType || 'text/html',
    hasVideo: Boolean(document.querySelector(
      'video,audio,source,meta[property="og:video"],meta[property="og:video:url"],script#__NEXT_DATA__'
    )),
    framework: {
      next: Boolean(document.querySelector('#__NEXT_DATA__')),
      nuxt: Boolean(window.__NUXT__),
      initialState: Boolean(window.INITIAL_STATE)
    }
  };
}

async function getChallengeSession(origin) {
  const stored = await chrome.storage.local.get(CHALLENGE_SESSION_KEY);
  const session = stored[CHALLENGE_SESSION_KEY] && stored[CHALLENGE_SESSION_KEY][origin];
  if (!session || !Number.isFinite(session.tabId)) return null;
  const tab = await chrome.tabs.get(session.tabId).catch(() => null);
  return tab ? session : null;
}

async function saveChallengeSession(session) {
  const stored = await chrome.storage.local.get(CHALLENGE_SESSION_KEY);
  const sessions = { ...(stored[CHALLENGE_SESSION_KEY] || {}), [session.origin]: session };
  const origins = Object.keys(sessions);
  if (origins.length > CHALLENGE_SESSION_LIMIT) {
    origins.sort((a, b) => (sessions[a].lastVerifiedAt || sessions[a].createdAt || 0) -
      (sessions[b].lastVerifiedAt || sessions[b].createdAt || 0));
    for (const stale of origins.slice(0, origins.length - CHALLENGE_SESSION_LIMIT)) {
      delete sessions[stale];
    }
  }
  await chrome.storage.local.set({ [CHALLENGE_SESSION_KEY]: sessions });
}

async function openChallengeTab(url, origin, tabId = null) {
  const tab = Number.isFinite(tabId)
    ? await chrome.tabs.update(tabId, { url, active: true })
    : await chrome.tabs.create({ url, active: true });
  const session = {
    origin,
    tabId: tab.id,
    url,
    userAgent: browserUserAgent(),
    proxy: await currentTorSocks(),
    createdAt: Date.now(),
    lastVerifiedAt: null,
    detection: null
  };
  await saveChallengeSession(session);
  return session;
}

async function waitChallengeDestination(tabId, url, timeoutMs) {
  const startedAt = Date.now();
  for (;;) {
    const frames = await chrome.scripting.executeScript({
      target: { tabId },
      func: readChallengeDestination
    }).catch(() => []);
    const probe = frames && frames[0] && frames[0].result;
    if (probe) {
      const validation = validateChallengePayload(url, probe);
      if (validation.ok) return { ok: true, probe };
      if (!/timeout/i.test(validation.reason || '')) {


      }
    }
    if (Date.now() - startedAt >= timeoutMs) {
      return { ok: false, reason: 'timeout', probe };
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}

function challengeRange(options) {
  try {
    const range = new Headers(options && options.headers || {}).get('range') || '';
    const match = range.match(/bytes=(\d+)-(\d+)?/i);
    if (!match) return { startByte: 0, endByte: 128 * 1024 * 1024 - 1 };
    return {
      startByte: Number(match[1]) || 0,
      endByte: match[2] ? Number(match[2]) : 128 * 1024 * 1024 - 1
    };
  } catch (error) {
    return { startByte: 0, endByte: 128 * 1024 * 1024 - 1 };
  }
}

async function fetchChallengeSession(tabId, url, options = {}) {
  const range = challengeRange(options);
  const budget = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 120000;
  const result = await fetchBytesInPageContext(tabId, url, range.startByte, range.endByte, budget);
  if (result && result.ok && result.bytes) {
    return new Response(result.bytes, {
      status: result.status || 200,
      headers: {
        'content-type': result.contentType || 'application/octet-stream',
        ...(result.contentRange ? { 'content-range': result.contentRange } : {})
      }
    });
  }
  if (result && result.ok === false) {
    return new Response(null, { status: result.status || 403 });
  }


  const response = await fetch(url, options);
  response.__challengeTransport = 'worker-fallback';
  return response;
}

async function getChallengeCookies(origin) {
  return (await chrome.cookies.getAll({ url: origin })) || [];
}

const challengeBroker = new ChallengeBroker({
  normalFetch: (url, options) => fetch(url, options),
  sessionFetch: fetchChallengeSession,
  openVisibleTab: openChallengeTab,
  waitForDestination: waitChallengeDestination,
  getSession: getChallengeSession,
  saveSession: saveChallengeSession,
  getCookies: getChallengeCookies,
  getUserAgent: browserUserAgent,
  getProxy: () => currentTorSocks(),
  acquire: acquireChaseContext,
  release: releaseChaseContext,
  timeoutMs: 120000
});

async function hydrateChallengeBroker() {
  try {
    const stored = await chrome.storage.local.get(CHALLENGE_SESSION_KEY);
    const sessions = stored[CHALLENGE_SESSION_KEY] || {};
    for (const session of Object.values(sessions)) challengeBroker.rememberSession(session);
  } catch (error) {


  } finally {
    challengeBroker.hydrated = true;
  }
}

challengeBroker.ready = hydrateChallengeBroker();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    CHALLENGE_SESSION_KEY,
    readChallengeDestination,
    getChallengeSession,
    saveChallengeSession,
    openChallengeTab,
    waitChallengeDestination,
    fetchChallengeSession,
    getChallengeCookies,
    browserUserAgent,
    hydrateChallengeBroker,
    challengeBroker
  };
}


if (typeof self !== 'undefined') {
  initialize();
}





if (typeof self !== 'undefined') {
  chrome.storage.local.get(['ablDebug'])
    .then(({ ablDebug }) => {
      if (ablDebug !== true) return;
      self.__abl = {
    detectedMediaByTab,
    downloadEngine,
    handleMessage,
    queueBestForTab,
    getDetectedMediaForTab,
    normalizeMediaUrl,
    authHeadersFor,
    mediaHeadersFor,
    hubSession,
    hubFailureSummary,
    hubConnectEvents,
    hubEnqueue,
    resolveXProfile,
    scrollXVideoPosts,
      startYtDlpDownload,
      escalateToYtDlp
      };
    })
    .catch(() => {});
}

