'use strict';

const NATIVE_HOST_NAME = 'com.ablierated.media_downloader';

// Per-tab dedup: prevents queueing the same media URL more than once per tab
const seenAutoDownloadUrls = new Map();
const autoDownloadTitles = new Map();

// W5: an MV3 service worker can be evicted between harvest batches, and the
// in-memory seen map dies with it — already-queued assets re-enter the queue on
// the next batch. Mirror each tab's identity-key set into chrome.storage.session
// (survives eviction, cleared when the browser exits) and hydrate from it on a
// miss. Read-modify-write races are accepted: the worst case is one lost key,
// which costs one duplicate queue entry — still better than a re-queue storm.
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
    // Storage unavailable: dedup degrades to the in-memory map, as before.
  }
}

// Safety net: a page that keeps handing out fresh URLs must not be able to queue
// unbounded downloads on its own.
const MAX_AUTO_DOWNLOADS_PER_TAB = 25;

// --- Failure memory (R1): lives in lib/failure-memory.js (inlined here by
// scripts/build-background.mjs). The run-ledger wrappers reference runPageKey,
// which stays in this file.

// RT-001 residual: the host confines writes to its roots. Only the explicit
// toggle widens that — a custom directory used to imply it, which made the
// exception invisible.
const DEFAULT_SETTINGS = {
  autoDownloadEnabled: true,
  // Background completions raise a system notification; a completion while the
  // popup is open is already visible there and stays quiet.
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
  storageLocation: 'browser',
  customLocationPath: '',
  // Filename template; empty means the built-in "Title [id]" form. Tokens: {title} {id}
  // {site} {ext} {date} {quality} {page}
  namingTemplate: '',
  // VDH smartnaming.toml equivalent: a JSON array of
  // {url, template, max_length, directory, selector}; first match wins and an
  // empty list keeps the built-in naming path untouched.
  smartNamingRules: [],
  useYtDlp: true,
  // Empty means "let the native host resolve the OS Downloads folder". Hardcoding a
  // machine-specific path made every other install write nowhere useful.
  ytDlpOutputDir: '',
  // RT-001 residual: writing outside the host's roots is explicit, not a side
  // effect of setting a custom directory.
  // Tags/cover art written into the file by yt-dlp. Off keeps the served bytes.
  embedMetadata: true,
  // Referer/Origin are what get past hotlink protection, but they also tell the CDN
  // which page sent the request. Tor users may prefer the quieter default.
  sendReferer: true,
  // yt-dlp's own name, plus the video id: without it two clips sharing a title
  // differ only by Chrome's "(1)" counter.
  filenameTemplate: '%(title)s [%(id)s].%(ext)s',
  // Every yt-dlp call is routed here so the native host never fetches from the real IP.
  // 9050 is the hosted daemon this machine runs (GoonVault starts it); Tor
  // Browser's 9150 is the fallback in TOR_SOCKS_CANDIDATES when this one is down.
  torSocks: 'socks5h://127.0.0.1:9050',
  // Tor proxy for non-browser byte paths (native host, hub lane-2).
  // When set, all external tool calls route through this SOCKS proxy.
  // Default null = off (use system proxy or direct).
  torProxy: null,
  // Download hub: when enabled and reachable, sends jobs to the hub for
  // downloading instead of using the browser's download API. The hub can
  // route through Tor's SOCKS proxy and use yt-dlp/ffmpeg.
  // On by default: with no hub listening, hubEnqueue returns null and the queue
  // downloads each item directly, so enabling it costs nothing until a hub answers.
  useHub: true,
  hubUrl: 'http://127.0.0.1:18789',
  // Widevine L3: path to the .wvd device blob and the licence-server URL to POST
  // challenges to. Both are site-specific, so they are operator settings rather
  // than constants.
  widevineDevice: '',
  widevineLicenseUrl: ''
};

// Numeric settings come back from hand-editable sliders and from whatever storage
// holds after a crash: a 'abc' concurrentDownloads stalls the queue (every numeric
// comparison against NaN is false), chunkSize 0 used to slip through the
// `|| DEFAULT` zero-trap and corrupt range math. Both the load path and the save
// path coerce through this one helper, so a bad value can never be stored either.
const NUMERIC_SETTING_RANGES = {
  concurrentDownloads: { min: 1, max: 8 },
  chunkSize: { min: 0.05 },
  retryAttempts: { min: 0, max: 10 }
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

// Gecko builds (Firefox / Tor Browser) get this extension via tor/build.mjs. There is no
// native messaging host in those builds, and routing media through yt-dlp would leave the
// Tor circuit, so every native code path is refused outright.
//
// The Gecko manifest entry is a synchronous engine signal; current Chromium versions can
// also expose a `browser` namespace, so its presence must not classify Chrome as Tor.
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

// M-21: tor-build.json lands asynchronously, so the first synchronous
// isTorBuild() call can cache the gecko-only guess before the marker exists.
// Lane-deciding callers await torBuildReady() — the marker promise settled —
// and only then read the cache; the synchronous form stays for callers that
// only annotate.
let torMarkerPromise = Promise.resolve(false);

function torBuildReady() {
  return torMarkerPromise.then(() => isTorBuild());
}

// Every network call in this worker is bounded. An unbounded fetch in MV3 parks
// one of the concurrentDownloads slots forever: the tab detects the media, the
// queue never frees, and the download never starts. AbortSignal.timeout() needs
// Chrome 103 and this manifest claims 96, so the timer is driven by hand.
//
// The window is measured in two halves. The first covers the request until the
// response headers land; at that point the timer is re-armed with a fresh
// window, so the caller's body read gets its own full budget instead of the
// remainder of one shared deadline. A single total window was the regression:
// a chunk that downloads fine but needs 130s of body time was killed at 120s,
// retried four times, and the task sat 'downloading' for the better part of an
// hour. A stalled read still dies, which is the bug this helper exists for.
// timeoutMs rides in the RequestInit we synthesise: fetch() ignores unknown
// members, so a call site reads as fetchWithTimeout(url, { ..., timeoutMs }).
const FETCH_TIMEOUT_MS = 30000; // probes, manifests, license/JSON APIs
const FETCH_PAGE_TIMEOUT_MS = 60000; // full HTML pages and listings
const FETCH_CHUNK_TIMEOUT_MS = 120000; // ranged media chunks and cloud blobs
const FETCH_UPLOAD_TIMEOUT_MS = 300000; // whole-file uploads to OneDrive/Drive

// The per-host token bucket and the retry backoff live in lib/adaptive-throttle.js (inlined below).

// A file with a single chunk used to have exactly one progress tick: the bar sat
// at zero for the whole body, then jumped to 100. Chrome hands the body back as a
// live stream, so reading it piecewise reports where the download actually is.
// Ticks are wall-clock throttled because a 4 KB read loop over 60 MB is thousands
// of reads, and every read would otherwise post its own message.
const PROGRESS_TICK_MS = 250;

async function readBodyWithProgress(response, onBytes) {
  const reader = onBytes && response.body && typeof response.body.getReader === 'function'
    ? response.body.getReader()
    : null;
  if (!reader) {
    // No stream to observe (cached body, non-observable body): the old path,
    // which still returns the same ArrayBuffer.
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

// A mid-download tick never claims completion: 99.9 caps at the byte count the
// stream reported, and the byte counts ride along so the popup can draw "12.3 MB
// of 23.2 MB" rather than a bare percentage.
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
  // Tor Browser routes every request over a deliberately slow circuit, so the
  // 30s window that clears in Chrome kills a probe that Tor needs 45s for.
  // Gecko builds (Firefox / Tor) get twice the budget on every window.
  return geckoEngine() ? 2 : 1;
}

// The token bucket itself lives in lib/adaptive-throttle.js (inlined below):
// paceForHost is called from fetchWithTimeout, so one check paces chunks, probes,
// page fetches and scrapes alike. Non-http(s) URLs are left unpaced.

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
        // Body already consumed: nothing left to abort.
      }
    }, timeoutMs);
  };

  arm();
  options.signal = controller.signal;
  return fetch(url, options).then((response) => {
    // Headers in hand: the body read starts here, so it gets a fresh window
    // rather than whatever was left of the round-trip one. The timer stays
    // armed after the read completes on purpose; aborting a finished response
    // is a no-op and the catch above swallows it.
    arm();
    // Streaming readers call this before each read, so a slow-but-progressing
    // body keeps getting fresh windows instead of being killed by the one armed
    // when its headers arrived. Frozen responses just keep the single window.
    try {
      response.keepAlive = arm;
    } catch (error) {
      // Nothing left to do: the response cannot take the hook.
    }
    return response;
  }, (error) => {
    // M-128: a rejected fetch settles the fetch; the armed window was for a
    // body read that never began. Clear it instead of letting it fire into an
    // already-settled controller. (After a settled response the armed timer
    // stays a no-op by design: aborting a finished response cannot hurt, and
    // the callback nulls itself when it fires.)
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    throw error;
  });
}

// Object-URL availability in the background context. A Chrome MV3 service
// worker has no URL.createObjectURL at all — the static lives in document
// contexts only — while a Gecko event page does have it. So this check
// classifies the runtime, not a "Firefox configuration": false means the
// merged blob needs the offscreen-document lane (lib/offscreen-merge-lane.js)
// to become a download URL, and the data-URL / source-URL chain is what is
// left when even that lane is unavailable or fails.
let hasObjectUrl = typeof URL.createObjectURL === 'function';

// Read the build marker once at startup. Chrome ships it with torBuild: false.

// Hub event stream: the transport (pairing, token, reconnects, MIME guard) lives
// in lib/hub-client.js. This file only says what to do with an event. The stream
// is opened from initialize(), after the inlined hub-client block has run.
function connectHubEvents() {
  const opened = hubConnectEvents({
    onStatus: handleHubStatusUpdate,
    onProgress: handleHubProgressUpdate,
    onGap: handleHubEventGap,
    // A stream that drops mid-batch misses terminal events; every reopen
    // asks the hub what became of the parked rows instead of trusting the
    // silence until the next worker restart.
    onReconnected: () => reconcileHubRows().catch(() => ({ checked: 0, settled: 0 }))
  });
  // The stream that settles hub rows died with the old worker; the rows it
  // should have settled are parked. Ask once at startup, not only on events.
  return Promise.resolve(opened)
    .then(() => reconcileHubRows())
    .catch(() => ({ checked: 0, settled: 0 }));
}

// The hub says out loud when it dropped events for a lagging subscriber
// (telemetry-gap). A gap means terminal states may be missing: name it in the
// log and resync the parked rows through the same handler the stream feeds.
function handleHubEventGap(data) {
  console.warn(`Hub event gap at seq ${(data && data.seq) || '?'}; resyncing hub rows`);
  reconcileHubRows().catch(() => ({ checked: 0, settled: 0 }));
}

// The hub names items "item-<downloadId>" so one job can carry several; every
// other message in this worker keys on the bare download id.
function hubDownloadId(data) {
  const itemId = String((data && data.itemId) || '');
  return itemId.startsWith('item-') ? itemId.slice('item-'.length) : itemId;
}

// Hub records are the source of truth for a hub-run download, so a terminal
// event lands in the same store the popup reads - and pays the same bookkeeping
// the direct engine pays at completion: the dedup index graduates from its
// queue-time 'pending' promise to a receipt, a failure drops the claims so a
// retry is possible, and the run summary's per-page tally settles. Without
// this, hub jobs left run summaries 'unfinished' forever, their index entries
// expired after the staleness window (inviting re-downloads), and a successful
// download left its failure-memory marker standing. Safe to call from the event
// stream: only opened from initialize(), after downloadEngine exists.
// A preview kept aside by the queue rule is the fallback when the full stream
// dies: signing, a paywall, a dead rendition. Re-queue it rather than leaving the
// row failed with nothing on disk, and drop the skipped row so it cannot dedupe
// the revival away.
async function revivePreviewFor(record) {
  if (!record || PREVIEW_URL_PATTERN.test(record.url || '')) return;
  const ownerId = (deriveVideoId(record.url, record.pageUrl) || {}).id;
  if (!ownerId) return;
  const rows = await downloadEngine.storage.getAllDownloads().catch(() => []);
  const preview = rows.find((row) => row && row.status === 'skipped' &&
    row.skipReason === 'preview-superseded' &&
    PREVIEW_URL_PATTERN.test(row.url || '') &&
    (deriveVideoId(row.url, row.pageUrl) || {}).id === ownerId);
  if (!preview) return;
  await downloadEngine.deleteDownload(preview.id).catch(() => {});
  await downloadEngine.addToQueue({
    url: preview.url,
    pageUrl: preview.pageUrl,
    title: preview.title || null,
    force: true
  }).catch(() => null);
  console.log('Full stream failed; preview re-queued for', shortKey(record.url));
}

async function settleHubDownload(downloadId, { patch, status, reason, receipt }) {
  if (!downloadId) return;
  let record = null;
  try {
    record = await downloadEngine.storage.getDownload(downloadId);
  } catch (error) {
    // Already gone (removed mid-job); the store write below stays harmless.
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

// The hub's fetch rides the cookie jar, not the page: a session-gated onion
// host answers it with its access wall (a tiny markup body, now a named hub
// failure). When that happens and the owning tab is still open, re-queue once
// through the page lane — the tab's own session is what the player uses, and
// an in-page fetch inherits it. One relay per record: the relayed row skips
// the hub, so no hub event can come back to relay again.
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
  // The badge is the status light: a terminal event takes its job out of the
  // count (and a completion flashes green) before anything else runs, so the
  // light is right even while the settle below is still awaiting storage.
  noteHubJobSettled(data && data.state);
  const downloadId = hubDownloadId(data);
  if (!downloadId) return;
  if (data.state === 'complete') {
    await settleHubDownload(downloadId, {
      patch: {
        status: 'complete',
        completedAt: Date.now(),
        size: data.bytesDone || null,
        // The hub's own absolute landing path: without it the row names no
        // folder and "show in folder" has nothing to open.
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
    const status = data.state === 'failed' ? 'failed' : 'cancelled';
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

// The event stream is the only way a hub-run row settles at the worker. A
// worker or hub restart between enqueue and settle strands the row at
// "queued on the hub" forever: the hub finished (or lost) the item and nobody
// asks. One pass over the parked rows, asking, settles them through the same
// handler the stream feeds — complete, failed, expired, cancelled — and a row
// the hub's store no longer knows is failed, not queued, because retry exists.
async function reconcileHubRows() {
  // The whole store, not the active view: a parked row is a storage row, and
  // the active view is a cache the worker repopulates by its own rules — a row
  // it never re-registers would reconcile as nothing to reconcile.
  const rows = await downloadEngine.storage.getAllDownloads().catch(() => []);
  const parked = (rows || []).filter(row => row && row.status === 'hub-queued' && row.hubJobId);
  if (!parked.length) {
    return { checked: 0, settled: 0 };
  }
  const settings = await chrome.storage.local.get(['useHub']).catch(() => ({}));
  if (!settings.useHub) {
    return { checked: parked.length, settled: 0, reason: 'hub-off' };
  }
  const events = await hubItemStates(parked.map(row => `item-${row.id}`))
    .catch(() => null);
  if (!events) {
    return { checked: parked.length, settled: 0, reason: 'hub-unreachable' };
  }
  const byId = new Map(events.map(event => [event.itemId, event]));
  const terminal = new Set(['complete', 'failed', 'expired', 'cancelled']);
  let settled = 0;
  for (const row of parked) {
    const event = byId.get(`item-${row.id}`);
    if (!event) {
      await settleHubDownload(row.id, {
        patch: { status: 'failed', error: 'hub-item-unknown' },
        status: 'failed',
        reason: 'hub-item-unknown'
      }).catch(() => {});
      settled++;
      continue;
    }
    if (terminal.has(event.state)) {
      await handleHubStatusUpdate(event).catch(() => {});
      settled++;
    }
  }
  return { checked: parked.length, settled };
}

function handleHubProgressUpdate(data) {
  const downloadId = hubDownloadId(data);
  if (!downloadId) return;
  const bytesDone = Number(data.bytesDone) || 0;
  const bytesTotal = Number.isFinite(data.bytesTotal) ? data.bytesTotal : null;
  // A hub tick must never claim completion: the file is not on disk yet.
  const progress = bytesTotal ? Math.max(0, Math.min(99.9, (bytesDone / bytesTotal) * 100)) : undefined;
  safeSendMessage({
    action: 'downloadProgress',
    downloadId,
    // Indeterminate-total streams must not hand the UI a bare undefined to
    // call .toFixed on; tickProgress floors at 0 everywhere else, so match it.
    progress: Number.isFinite(progress) ? progress : 0,
    bytesDone,
    totalBytes: bytesTotal === null ? undefined : bytesTotal,
    hubJobId: data.jobId
  });
}

// --- Toolbar badge: the status light ---------------------------------------
//
// One badge, three faces, in priority order: a brief green flash when a
// download completes (the front door's only notification — the hub panel
// stays the detail view), then the number of active hub jobs, then the
// number of tabs holding detected videos, then nothing. No notification
// spam anywhere: the light answers "is anything happening?" at a glance.

const SENTINEL_BADGE_FLASH_MS = 3000;
const SENTINEL_BADGE_COLOR = '#1a73e8';
const SENTINEL_BADGE_DONE_COLOR = '#2e7d32';

let hubActiveJobs = 0;
let badgeFlashing = false;
let badgeFlashTimer = null;

function hubJobTerminal(state) {
  return state === 'complete' || state === 'failed' || state === 'expired' || state === 'cancelled';
}

// Repaint the toolbar badge. Never throws: a badge is glue, and a missing
// chrome.action (Gecko differences, stubbed harnesses) must not break a
// queue over cosmetics.
function updateActionBadge() {
  if (!chrome.action || !chrome.action.setBadgeText) return;
  let text = '';
  let color = SENTINEL_BADGE_COLOR;
  // The flash is a flag, not a timestamp: the timer below is the only thing
  // that ends it, so a repaint mid-flash can never outlive the window by a
  // clock read and the harness can run the expiry on demand.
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
    // The badge is the least important surface in the worker.
  }
}

// The hub took a job: it joins the count while it runs.
function noteHubJobAccepted() {
  hubActiveJobs += 1;
  updateActionBadge();
}

// A hub event arrived: a terminal state takes the job out of the count, and a
// completion flashes the badge green for a beat. Non-terminal states (progress
// ticks) change nothing but cost one comparison.
function noteHubJobSettled(state) {
  if (hubJobTerminal(state)) {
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

// The Tor SOCKS address is user-configurable. The default is the standalone daemon
// (9050); Tor Browser's bundled 9150 stays ahead in the candidate scan so a machine
// without the daemon still works. Resolved once per worker, then reused.
let torSocksCache = null;

const TOR_SOCKS_CANDIDATES = [
  'socks5h://127.0.0.1:9150',   // Tor Browser (bundled Tor)
  'socks5h://127.0.0.1:9050'    // standalone Tor daemon / Expert Bundle
];

let torSocksInFlight = null;

async function currentTorSocks() {
  if (torSocksCache) {
    return torSocksCache;
  }
  // Every message used to probe independently, so a burst of requests ran the
  // same port scan N times before any of them could post.
  if (!torSocksInFlight) {
    torSocksInFlight = resolveTorSocks().finally(() => { torSocksInFlight = null; });
  }
  return torSocksInFlight;
}

async function resolveTorSocks() {
  const configured = await configuredTorSocks();

  // If the configured address works, use it and pay for no extra round trip.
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

  // Nothing answered. Return the configured value; the host will refuse the job with a
  // clear message rather than falling back to a direct connection.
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

// Whether the SOCKS endpoint answers can only be determined by the native host - an
// extension cannot open a raw socket. This asks the host directly rather than going through
// nativeRequest, which would call back into currentTorSocks and recurse.
function hostAcceptsTorSocks(socksUrl) {
  return new Promise((resolve) => {
    let port;
    try {
      port = getNativePort();
    } catch (error) {
      resolve(false);
      return;
    }

    // M-129: a host that answers after the window is not wrong, it is late.
    // The answer is remembered under the endpoint so the next probe to the
    // same SOCKS URL consumes it instead of asking again and throwing the
    // reply away.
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

// The library index walks the share, and the share is a filesystem fact the worker
// cannot observe: no fs API, no mount table, and a mapped drive letter that only exists
// in the session that mapped it. The native host is the only component that can answer,
// so the destination is asked for once per session instead of typed into a settings box
// on every machine. A dead host (Tor build, unregistered manifest, missing node) resolves
// to null, which means "stay in the browser folder" rather than an error.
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

// Fire and forget: the reply is the log line, and a host that cannot answer must never
// cost the user a click. This is what makes the other machine's behaviour readable from
// this one after the fact, which no amount of console.warn in a service worker does.
function logNativeEvent(event, detail) {
  nativeRequest({ action: 'logEvent', event, detail }, 5000).catch(() => null);
}

// --- Failure log ------------------------------------------------------------------
// console.error dies with the service worker, and the host log only carries what a
// code path thinks to report. This writes each wired failure to storage.local with
// the code path that threw and the stack Chrome hands back, so a problem is findable
// from the popup without inspecting a worker nobody keeps open. The host log gets the
// same line, so the durable record on the share matches what the popup shows.
const FAILURE_LOG_LIMIT = 100;

async function logFailure(where, error, extra) {
  const message = error && error.message ? String(error.message) : String(error);  const entry = {
    at: new Date().toISOString(), where, message,
    // The stack is what names the line; keep the top frames only, so one failure cannot eat the storage quota.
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
    // Storage down (context invalidated mid-reload): the console and host lines
    // above still carry the failure.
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

// A card page lists hundreds of links, and one inline data: URL once turned a single
// diagnostic line into a 6.6 MB file. The host clips the line after the fact; this
// keeps the part worth reading in front of the cut, so a crawl stage still names the
// page and the URLs it chose rather than a count nobody can check.
// M-64: one redaction rule for every log emit site in the worker. A signed
// CDN token lives in the query string; the query never enters a log line.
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

// --- Run summary ------------------------------------------------------------------
// The host log carries one line per decision, so a 31-asset run is 31 lines that
// still answer no question: how many were there, how many landed, and why did the
// rest not? The caller reports how many it detected per page (run-start), the
// engine tallies every terminal outcome for that page's assets, and one run-summary
// line answers all three when the page's queue drains — or after the quiet window,
// for a page whose work was never queued in the first place. In memory only: the
// service worker is the only process that sees both the detection and the outcome,
// and a worker death loses the tally, which the individual event lines still carry.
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

// Terminal outcome for one asset. The last word wins, so an asset that was
// skipped, re-queued and skipped again is counted once, as its final state.
function recordRunOutcome(pageUrl, assetKey, status, reason, url) {
  const entry = runEntryFor(pageUrl); entry.outcomes.set(String(assetKey || '(unknown)'), { status, reason: reason || null }); entry.lastActivity = Date.now(); scheduleRunFlush(entry);
  // A completion clears the expiry marker: the marker is about the bytes, not the string.
  if (status === 'complete' && assetKey) { clearFailureMemory(assetKey); }
  // Funnel: the terminal stage. Ledger key is the canonical URL when passed, so it lines up with the popup's records.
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
  // Mirror of the quiet-window guard: a settle straggler can recreate the entry
  // after the timer already flushed and deleted it; emitting a zero-everything
  // summary would log a run that never happened.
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
  // Every detected item ends as exactly one of these, so the difference is the
  // items the caller filtered out before queueing (auto's image-under-video rule,
  // the static-asset filter, the kind filter) - reported, not left to guessing.
  const attempted = entry.queued + entry.junk + entry.dedup;
  const summary = {
    page: entry.page, detected: entry.detected,
    filteredOut: Math.max(0, entry.detected - attempted),
    queued: entry.queued, junk: entry.junk, dedup: entry.dedup,
    downloaded, skipped, failed, cancelled, unfinished: entry.pending  };
  if (failedMessages.size > 0) summary.failedMessages = [...failedMessages.entries()].slice(0, 4).map(([message, count]) => (count > 1 ? `${message} x${count}` : message));
  summary.funnel = funnelSummary(entry); logNativeEvent('run-summary', summary); if (summary.funnel) console.log('[funnel]', entry.page, JSON.stringify(summary.funnel));
}

// --- Funnel instrumentation ----------------------------------------------------------
// One funnel per page, flushed with the run summary. The popup reports the render
// side via funnelReport; the worker counts queued/dispatched/complete; the per-item
// ledger records where each item stopped. In memory only - a worker death loses it,
// which the host log line still carries.
function funnelFor(pageUrl) {
  const entry = runEntryFor(pageUrl);
  if (!entry.funnel) entry.funnel = { scanned: 0, candidates: 0, postFilter: 0, dedupe: 0, rendered: 0, dispatched: 0, complete: 0, failed: 0, skipped: 0, cancelled: 0, items: new Map() };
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
  // M-64: the funnel ledger is a log surface; the key keeps the raw URL for
  // dedupe, the stored record carries the redacted form.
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
  for (const s of ['scanned', 'candidates', 'postFilter', 'dedupe']) if (stages[s] !== undefined) f[s] = Math.max(f[s] || 0, Number(stages[s]) || 0);
  if (payload.rendered !== undefined) f.rendered = Math.max(f.rendered || 0, Number(payload.rendered) || 0);
  for (const item of Array.isArray(payload.items) ? payload.items : []) funnelItem(pageUrl, item, item.stage || 'rendered', item.reason);
}

function funnelSummary(entry) {
  const f = entry && entry.funnel;
  if (!f) return null;
  const items = Array.from(f.items.values());
  const stageCounts = {};
  for (const item of items) { const s = item.stage || 'unknown'; stageCounts[s] = (stageCounts[s] || 0) + 1; }
  // Unfinished is only what still has a worker task or is about to. Render-side
  // outcomes (rendered, filtered, alreadyKnown, decor/siteArt, rejected, dedupe) were
  // finished before the queue existed and are reported separately as notPursued:
  // counting them as unfinished made a page of filtered thumbnails read as a
  // stalled run.
  const unfinished = items.filter(i => funnelStageClass(i.stage) === 'in-flight');
  const notPursued = items.filter(i => funnelStageClass(i.stage) === 'render');
  const sample = (list) => list.slice(0, 8).map(i => ({ url: i.url && i.url.length > 160 ? i.url.slice(0, 160) + '...' : i.url, kind: i.kind, stage: i.stage, reason: i.reason }));
  const unfinishedSample = sample(unfinished);
  const notPursuedSample = sample(notPursued);
  // Why the dropped items died: one count per reason class, so the next run's
  // funnel says why each of the 5 died instead of only how many.
  const filteredReasons = {};
  for (const item of items) {
    if (item.stage !== 'filtered') continue;
    const reason = item.reason || 'unspecified';
    filteredReasons[reason] = (filteredReasons[reason] || 0) + 1;
  }
  return { scanned: f.scanned, candidates: f.candidates, postFilter: f.postFilter, dedupe: f.dedupe, rendered: f.rendered, queued: entry.queued, dispatched: f.dispatched, complete: f.complete, failed: f.failed, skipped: f.skipped, cancelled: f.cancelled, unfinished: unfinished.length, pending: entry.pending, itemStages: stageCounts, unfinishedCount: unfinished.length, unfinishedSample, notPursued: notPursued.length, notPursuedCount: notPursued.length, notPursuedSample, filteredReasons };
}

// Resolves where downloads should be written. A browser download destination cannot be an
// absolute path: Chrome documents that absolute paths "cause an error", and Firefox ignores
// the directory part outside its own download tree. So the file is always *written* inside
// the browser's download folder. What changed in 2.2.3 is what happens after it completes:
// a drive-rooted custom location is now a real destination, reached by asking the native
// host to move the finished file (mode 'move'), instead of being flattened into a mirror
// folder under Downloads. No browser API can relocate a completed download, so the host
// is the only route; without it the file stays in the download folder.
async function pickDownloadFolder() {
  const settings = await chrome.storage.local.get(
    ['storageLocation', 'customLocationPath', 'autoLibraryTarget']
  );
  const custom = (settings.customLocationPath || '').trim();

  if (settings.storageLocation === 'custom' && custom) {
    const absolute = absoluteDownloadTarget(custom);
    if (absolute) {
      // No subdirectory: writing into a mirror of the target path and then moving
      // the file leaves the copy double-nested when the move fails.
      return { mode: 'move', sub: null, absolute };
    }
    const sub = toSubdirectory(custom);
    if (!sub) {
      return { mode: 'browser', reason: `not a usable subdirectory: ${custom}`, rejected: custom };
    }
    return { mode: 'subdir', sub };
  }

  // "Browser download folder" is the default nobody chose deliberately, and it is the
  // reason a finished file can be invisible to the library: the index only walks the
  // share. When the user has not named a location, the host's answer is the location,
  // so downloads land where they get indexed, deduped and organised with no settings
  // work. autoLibraryTarget:false in storage restores the old behaviour for anyone who
  // wants the file to stay in the browser's own folder.
  if (settings.autoLibraryTarget !== false) {
    const target = await hostLibraryTarget();
    if (target) {
      return { mode: 'move', sub: null, absolute: target, source: 'host' };
    }
  }

  return { mode: 'browser' };
}

// Reduces a user-typed location to a relative subdirectory of the download folder.
// A drive-rooted path keeps only its trailing folders: "C:\Media\Video" -> "Media/Video".
// Anything that would escape the download folder is rejected, because browsers refuse it.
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

// Recognises a drive-rooted destination: "C:\Media\Video", "D:/Media", "/mnt/c/Media".
// Anything else is a folder *inside* the browser's download tree and stays a subdirectory.
function absoluteDownloadTarget(input) {
  const raw = String(input || '').trim().replace(/[\\/]+$/, '');
  if (!raw) {
    return null;
  }
  return /^(?:[A-Za-z]:[\\/]|[\\/])/.test(raw) ? raw : null;
}

// Joins a directory and a filename with the separator the directory already uses, so a
// Windows target does not end up with a mixed "C:\Media/Video\file.mp4" path.
function joinNativePath(dir, leaf) {
  const separator = dir.includes('\\') && !dir.includes('/') ? '\\' : '/';
  return `${dir.replace(/[\\/]+$/, '')}${separator}${leaf}`;
}

// Relocates a finished download to an absolute folder. This is the only way an extension
// can hand a file to something outside the browser's download tree - an indexer's watch
// folder, a library, a network drive. Neither engine can do it itself: chrome.downloads.download
// is confined to the download folder, and Chrome's downloads API has no move method at all
// (its schema lists removeFile, which deletes the file). The native host performs the move,
// so a runtime without the host - or a failed move - keeps the copy in the download folder
// rather than losing the download.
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
      // The scraped record only exists in the browser's IndexedDB, which is gone
      // the moment the profile moves or the service worker restarts. The host writes
      // it beside the file so the library keeps a copy that outlives the browser.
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

// What the library should know about a finished file once the browser forgets it.
// thumbnail is a URL rather than bytes, so the sidecar stays small; tags are already
// capped at 20 upstream. Kept separate from the download record because that record
// also carries chunk data and queue state nobody wants in a library folder.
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

// The file extension a sidecar download should keep, read from the URL's pathname.
// A URL with no usable extension falls back to the caller's default rather than
// inventing one.
function sidecarExtFromUrl(url, fallback) {
  try {
    const match = new URL(url).pathname.match(/\.([a-z0-9]{2,5})$/i);
    if (match) {
      return match[1].toLowerCase();
    }
  } catch {
    // fall through to the default
  }
  return fallback;
}

// A per-tab scrape is a network round trip, and a browser can hold 50+ tabs. 25 s is
// the point where a human has already given up on the popup; past it, return what was
// found rather than nothing.
const SCRAPE_ALL_TABS_BUDGET_MS = 25000;

// Chrome opens at most 6 connections per origin, so a 7th concurrent scrape just
// waits in the browser's own queue. Six workers is the ceiling that actually helps.
const SCRAPE_ALL_TABS_CONCURRENCY = 6;


// Chrome caps ~6 connections per origin; beyond that the browser's own queue eats
// the rest and the download looks frozen. A per-host gate keeps three in flight so
// the per-host limiter is ours to own, not the browser's.
const MAX_PER_HOST_CONCURRENCY = 3;

// A hub-accepted job never gets a browser worker that settles it, so the hub
// branch has to hand scheduling back itself. These constants cover the case
// where nobody ever does: a queue holding work but making no dispatch keeps
// prodding on a timer (instead of freezing at the first three items) until a
// real path — recovery, resume, a finally — takes over.
const QUEUE_DRAIN_MS = 5000, QUEUE_STALL_DRAINS = 6;

// Tor-aware timeout and concurrency settings. When the target host is .onion
// or the torProxy setting is active, use more conservative values to match
// Tor's latency and bandwidth characteristics.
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
  // Tor circuits are bandwidth-limited; reduce concurrency
  return Math.max(1, Math.floor(base / 2));
}


// Injecting content.js into a tab that predates the extension reload makes that tab
// re-scan its DOM and re-send mediaDetected; those messages are async round trips, so
// the pass needs a moment before reading the sniffer back. 250 ms covers a page with
// a handful of media elements and is paid once per dead tab, not once per pass.
const SNIFF_SETTLE_MS = 250;

// chrome.storage.session does not exist in Firefox; local storage is the fallback.
// Firefox exposes a chrome.storage.session object in some versions but does not implement
// its methods, so checking for the property is not enough - check the method itself.
function sessionArea() {
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session
      && typeof chrome.storage.session.set === 'function') {
    return chrome.storage.session;
  }
  return chrome.storage.local;
}

// Duplicate detection cannot rely on the download records: a successful download deletes
// its own record after merging the chunks, and under Tor Browser's read-only IndexedDB the
// whole store is in memory and dies with each event-page restart. So the dedup index lives
// in chrome.storage.local, which survives both.
const RECENT_DOWNLOAD_LIMIT = 5000;
// v2: raised from 1000: once the library outgrew the registry, evicted keys
// were exactly what let old assets re-download as (1)..(33) piles.

// M-19: the dedup index is a read-modify-write over one storage key. Two
// concurrent completions used to drop each other's entries. Same chain pattern
// as the content-hash writes at the hash-chain site: one tail, ordered.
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
    // v2.2.8: the entry carries the artifact it stands for, not just a status word.
    // A status alone can only claim "we once queued this", which is how one failed
    // relocate left an asset waving "already have them" forever.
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
    // One-escalation marker for a claim that was vetoed for what it could not prove
    // (see indexEntryIsStale). It has to survive the re-queue's own writes, or the
    // marker is lost the moment the fresh download marks the key pending and the
    // claim starts escalating on every visit.
    if (meta && meta.escalate) {
      entry.escalatedAt = Date.now();
    } else if (previous.escalatedAt) {
      entry.escalatedAt = previous.escalatedAt;
    }
    // A receipt that cannot say whether the bytes used Tor is a receipt that
    // invites a false claim later; carry the provenance with the entry.
    if (meta && meta.direct === true) {
      entry.direct = true;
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
      // M-127: a quota error used to swallow the hint whole. One retry at half
      // the limit usually fits what the profile will hold; if it does not, the
      // swallow stands — losing a dedup hint only costs a duplicate download —
      // but the console names the loss instead of hiding it.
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
    // Losing a dedup hint only costs a duplicate download.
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
    // Nothing to do; the entry will age out of the cap.
  }
}

// Every dedup key a record owns: its canonical key AND each batched URL. Batch
// rows (yt-dlp page jobs, card crawls) remember one key per URL, and the
// record's canonicalKey only covers urls[0] — removing by canonicalKey alone
// left N-1 of a 36-video batch marked 'downloading' forever, waving those pages
// off as already-downloaded for the life of the index. cancelYtDlp already
// iterated the full list; this makes the other paths agree with it.
function dedupKeysForRecord(record) {
  if (!record) return [];
  const batchUrls = Array.isArray(record.urls) && record.urls.length > 0
    ? record.urls
    : [record.url];
  return [...new Set([record.canonicalKey, ...batchUrls].filter(Boolean))]
    .map(raw => normalizeMediaUrl(raw) || raw)
    .filter(Boolean);
}

// A `pending`/`downloading` entry is a promise about work that may have died with
// the service worker, and a `complete` entry is a promise about a file that may
// have been deleted, renamed, or never relocated since. Neither used to be checked,
// so a single bad entry made an asset unqueueable for the life of the index.
// Steal from the downloaders that ship a receipt: Video Download Helper's download
// worker gates completion on content-length ("end_of_file" versus an error), and
// Internet Download Manager re-stats the target before it marks a job finished.
const STALE_INDEX_ENTRY_MS = 30 * 60 * 1000;

// A skip is a decision about one scan, not a receipt for a file that exists. Held
// forever, a single wrong byte-floor judgement retires an asset for the life of the
// index and every later sweep says "already in the library" about a file nobody has.
const SKIPPED_CLAIM_TTL_MS = 60 * 60 * 1000;
// The floor a library file has to clear before it counts as the film rather than the
// poster. Measured on this host's card pages: previews arrived at 52,377 / 61,653 /
// 103,518 bytes and one saved "film" was a 39,534-byte non-file (extensionless page
// bytes), while the smallest genuine film in the same library was 2,232,883 bytes.
// 1 MB sits clear of both bands, so the flag catches the preview era without
// challenging real short clips.
const LIBRARY_PREVIEW_FLOOR_BYTES = 1024 * 1024;

async function indexEntryIsStale(entry) {
  if (!entry) {
    return false;
  }

  if (entry.status === 'pending' || entry.status === 'downloading') {
    // Work that has not advanced in half an hour is not running: the worker that
    // queued it was replaced. The download record itself is the arbiter downstream,
    // so an expired hint must not hold the queue open.
    return (Date.now() - (entry.at || 0)) > STALE_INDEX_ENTRY_MS;
  }

  if (entry.status === 'skipped' && !entry.path) {
    return (Date.now() - (entry.at || 0)) > SKIPPED_CLAIM_TTL_MS;
  }

  if (!entry.path) {
    // Written before the artifact was recorded, or queued by a path whose receipt
    // never came back. Measured 2026-12-14 on the live index: 700 of 2288 entries
    // carried neither a path nor a size, and each one answered "already in library"
    // for a card with nothing on disk — the crawl's `deduped:index` with no file was
    // the "nothing happened" the operator kept hitting. A claim that cannot name its
    // artifact now gets exactly ONE escalation (the caller re-marks the entry rather
    // than deleting it), so a claim that stays undescribable cannot re-download the
    // library on every visit.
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
      // No host on this machine, or the host is busy. The index stays authoritative
      // rather than turning an infrastructure gap into a re-download storm.
      return false;
    }
    if (stat.exists && (stat.size === null || stat.size > 0)) {
      // A file by that name is not the same claim as the film. The preview era left
      // complete entries standing on 39 KB-190 KB artifacts, which vetoed the 40-250 MB
      // asset for the life of the index. Same one-escalation rule as an unbacked claim.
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
    // exists:false or size 0 means the library does not hold this asset, whatever
    // the index says, so the next visit is allowed to fetch it again.
    logNativeEvent('dedupe-stale', {
      status: entry.status,
      path: entry.path,
      exists: stat.exists === true,
      size: stat.size === undefined ? null : stat.size
    });
    return true;
  } catch (error) {
    // A host that cannot answer is not evidence the file is gone.
    return false;
  }
}

// M-130: the data-URL fallback gate. One V8 string plus a ~1.33x btoa inflate;
// 128 MB stays under the practical string ceiling.
const DATA_URL_MAX_BYTES = 128 * 1024 * 1024;
// Parity plan Phase 3: a port-carried merged blob stops here. Above it the hub
// takes the stream units disk-direct (staged segment parts, on-disk mux)
// instead of an offscreen document assembling the blob in memory.
const OFFSCREEN_MERGE_MAX_BYTES = 1024 * 1024;
const NATIVE_MERGE_CHUNK_BYTES = 1024 * 1024;

async function blobToDataUrl(blob) {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const step = 0x2000; // 8KB chunks to avoid apply() argument limits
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
// How long the terminal-event lane waits before declaring the wait is on the
// user (an unanswered Save As prompt) rather than on Chrome.
const PENDING_USER_GRACE_MS = 120000;
const contentHashCompletions = new Map();

async function hashBlob(blob) {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

// The hash index used to be one chrome.storage.local key holding a whole
// object. That has a hard ceiling: storage.local is 10 MB, the index only ever
// grew (6k entries measured on a working profile), and each save rewrote all of
// it. Once the quota is hit the write throws, the entry is lost, and the lost
// entry is exactly what lets the same bytes land again as "(1)".."(N)". It now
// lives in the same IndexedDB as the download records, keyed per hash, and the
// oldest rows are evicted past a cap.
const CONTENT_HASH_LIMIT = 20000;
// How many rows one insert may evict, so a large backlog trims gradually
// instead of stalling a download on a full-table sweep.
const CONTENT_HASH_TRIM_BATCH = 500;
const RECEIPT_VERIFICATION_CACHE_LIMIT = 1000;

// Still serialised: two inserts in the same tick would both see a count below
// the cap and both skip the trim, so the table could overshoot by the number of
// concurrent downloads.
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
    // Extension context invalidated or no listener; safe to ignore.
  }
  if (message && (message.action === 'downloadComplete' || message.action === 'downloadFailed')) {
    notifyOutcome(message).catch(() => {});
  }
}

// ---- Browser surfaces -------------------------------------------------------
// Context menus, the side panel, the omnibox, shortcuts and notifications all
// funnel into handleMessage, so a surface click behaves exactly like the popup
// button that owns the same action. Tests swap surfaceDispatch for a recorder
// and assert the exact (action, payload) pair each surface produces.
let surfaceDispatch = (action, payload) =>
  new Promise((resolve) => handleMessage({ action, ...payload }, {}, resolve));

// Exported for the surface tests only; production never replaces the seam.
// eslint-disable-next-line no-unused-vars
function setSurfaceDispatch(fn) {
  surfaceDispatch = fn;
}

const CONTEXT_MENUS = [
  { id: 'amd-download', title: 'Download with Ablierated', contexts: ['video', 'link', 'selection'] },
  { id: 'amd-related', title: 'Download related videos', contexts: ['link', 'page'] },
  { id: 'amd-widepipe', title: 'Send to widepipe', contexts: ['video', 'link', 'page'] }
];

// A selected URL wins over the element under the cursor: selecting the address
// of the thing you want is the least ambiguous target a right-click can carry.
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
  // removeAll first: every worker start re-runs this, and create() with an id
  // that already exists throws unless the old tree is gone.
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

// One shortcut for both directions: pause everything while something runs,
// otherwise resume what is paused. A single keystroke cannot ask which state
// the user is in, so the running state decides.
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

// scanLinks answers {pages: [{hls_streams, video_sources, site}]}; the omnibox
// flattens that into one suggestion per media URL, manifest entries first.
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

// A completion only earns a notification when the popup is not the surface the
// user is watching. The popup heartbeats popupVisible while it is open; a
// completion inside the grace window stays UI-only.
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

// Host allowlist for the UI. The host owns the parse (targets.toml lives on
// disk); the panel compares the pending manifest host against the answer and
// simply hides its affordance when the host is not listed — fail closed, with
// no loud error on sites that were never in scope.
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

// Secure acquire: run the widepipe pipeline for this manifest, stream its
// progress to the panel, then queue the download with the returned keys so the
// engine does not redo the exchange.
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


// >>> lib/media-kinds.js (generated by scripts/build-background.mjs -- edit lib/media-kinds.js) >>>
// lib/media-kinds.js -- what a media kind is, named once.
//
// Four lanes decide what counts as media: the popup classifies items under the
// kind chips, the naming layer guesses containers from URLs, the native host
// lists library downloads, and the hub scrapes pages for streams. They kept
// four hand-typed extension sets that drifted apart, so a container one lane
// knew and another did not simply vanished from the user's view. Every JS lane
// now reads this file and the hub mirrors it in Python (it cannot import JS);
// a name added here reaches every lane.
//
// Loaded three ways, same as the other lib modules: inlined into background.js
// by scripts/build-background.mjs (its block must precede lib/media-naming.js,
// which bridges these names), require()d by tests and the native host, and
// loaded as a plain script by popup.html before popup.js.
const KIND_CONTAINERS = Object.freeze({
  video: Object.freeze(['mp4', 'webm', 'm4v', 'mkv', 'mov', 'avi', 'flv', 'wmv', 'ts', 'm2ts', 'mts', 'ism', 'mss', 'm4s', 'm3u8', 'mpd']),
  image: Object.freeze(['jpg', 'jpeg', 'png', 'webp', 'avif', 'bmp', 'ico', 'svg', 'heic', 'heif', 'jxl', 'tiff', 'apng']),
  gif: Object.freeze(['gif', 'gifv']),
  audio: Object.freeze(['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac', 'mka'])
});

// The derived forms are built from the vocabulary, never retyped, so they
// cannot drift:
// a ".ext at the very end of a path/name" test, any case.
function suffixPattern(list) {
  const extensions = list.reduce((all, kind) => all.concat(KIND_CONTAINERS[kind]), []);
  return new RegExp('\\.(?:' + extensions.join('|') + ')$', 'i');
}
// Per-kind tests for the popup's chips and classifyMedia.
const KIND_EXTENSIONS = Object.freeze({
  video: suffixPattern(['video']),
  image: suffixPattern(['image']),
  gif: suffixPattern(['gif']),
  audio: suffixPattern(['audio'])
});
// "The name claims media": video, audio and stream manifests only. Deliberately
// excludes photos and GIFs -- looksLikePageUrl and the naming layer use this to
// tell a media file from a page, and a poster jpg on a video page must not
// count as that claim.
const KNOWN_MEDIA_EXTENSIONS = suffixPattern(['video', 'audio']);
// Photo containers plus GIFs: what the naming layer treats as an image asset.
const IMAGE_MEDIA_EXTENSIONS = suffixPattern(['image', 'gif']);
// Every container: what the native host lists in the library, and what the
// popup shows as a real filename instead of a generic stream label.
const MEDIA_EXTENSIONS = suffixPattern(['video', 'audio', 'gif', 'image']);
// Bare-extension test for deriveExtension: the caller already split the name,
// so this matches the extension itself, not ".ext".
const MEDIA_NAME_EXTENSIONS = new RegExp(
  '^(?:' +
  ['video', 'audio', 'gif', 'image'].reduce((all, kind) => all.concat(KIND_CONTAINERS[kind]), []).join('|') +
  ')$'
);

// GIF before image: image/gif is an image MIME but wants its own row. Sites
// such as Sex.com serve the animated items on GIF listings as WebP. (.gifv
// names are MP4 served under a GIF name; the naming layer re-labels by the
// content type when the bytes land.)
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

// Does the server actually claim a type? An absent or octet-stream Content-
// Type is the server saying "bytes, unidentified" -- the payload-not-media
// drop class is the instrument that judges an unidentified body, so an
// unnameable item without a claim stays a candidate instead of being vetoed
// by its name.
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
// <<< lib/media-kinds.js <<<
// >>> lib/media-naming.js (generated by scripts/build-background.mjs -- edit lib/media-naming.js) >>>
// lib/media-naming.js -- what a URL, a filename and a container *are*.
//
// Extracted from background.js so this can be require()d directly instead of
// reached through a whole-sandbox VM load. Both browser targets still get one
// copy: scripts/build-background.mjs inlines this file into background.js
// between its sentinels, exactly as it does for cenc.js. Edit here, then run
// `node scripts/build-background.mjs` (npm run build does it for you).
const GENERIC_FILENAME_PATTERN = /^(downloaded_media|playlist|manifest|master|index|video|stream|media|output|out|file|track|hls|dash|chunk|seg|segment|frag|fragment|preview|trailer|sample|heatmap|thumb|thumbnail|poster|sprite|\d+|[0-9a-f]{8,}|\d{3,4}p|\d{3,4}x\d{3,4})$/i;
// Windows refuses a file whose final component ends in a dot or a space, and one
// that is exactly a device name ("CON.mp4" is fine, "CON" written as "CON" plus an
// extension the caller appends later is not). Both came from ordinary titles.
const WINDOWS_ILLEGAL_FINAL_CHARS = /[. ]+$/;
const WINDOWS_RESERVED_NAME = /^(CON|PRN|AUX|CLOCK\$|NUL|COM[0-9]|LPT[0-9])$/i;
// A literal "null"/"undefined"/"NaN"/"alt=" is not a name: it is the absence of
// one. The sanitizer rejects these so the cascade falls through to the next tier
// instead of naming a file "null.mp4".
const JUNK_LITERALS = /^(null|undefined|nan|empty\s*string|alt\s*=|n\/a|none|nil|void|nothing|no\s*title|missing)$/i;
// slice() counts UTF-16 code units, so a title with an emoji could be cut in half
// a pair and hand the downloads API a lone surrogate.
function isJunkName(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return true;
  return JUNK_LITERALS.test(raw);
}
// Site titles carry furniture: the series parenthetical belongs to the video,
// the id paren ("( 6c204ccd)") does not — the asset registry and the URL
// already keep two same-titled videos apart on disk and in the library.
function tidyTitle(raw) {
  let t = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  t = t.replace(/\s*\(\s*[0-9a-f]{6,16}\s*\)\s*$/i, '');
  t = t.replace(/\s*\(\s*[0-9a-f]{6,16}\s*$/i, '');
  return t.trim();
}

// A character-exact cut mid-token leaves a fragment that reads as corruption
// ("... Credits ( 6c204ccd"). Cut at the last space when one is near enough,
// so a truncated title ends on a word, not a stub.
function truncateTitle(cleaned, limit) {
  // Codepoints, not UTF-16 units: a slice in the middle of an emoji pair
  // leaves a lone surrogate on disk.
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
    // M-139: the control-character class is the point of the strip — pinned
    // inline so the global no-control-regex rule can stay on.
    // eslint-disable-next-line no-control-regex
    // M-139: control-character class is the point of the sanitizer; pinned
    // inline so the global rule can stay on.
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  cleaned = truncateTitle(cleaned, 100);
  // A truncation (or a site title) can end on an unclosed paren with a partial
  // id inside; nothing legitimate ends a file name that way.
  cleaned = cleaned.replace(/\s*\([^()]*$/, '');
  cleaned = cleaned.replace(WINDOWS_ILLEGAL_FINAL_CHARS, '');
  if (WINDOWS_RESERVED_NAME.test(cleaned)) {
    cleaned += '_';
  }
  return cleaned || '';
}
// Tokenised media URLs hide the real id at the end of the path
// (/get_file/5/<hash>/14843703.mp4) or in a query parameter. That id is what
// keeps two different videos sharing a page title apart on disk.
// Returns { id, fromPage }. `fromPage` matters: an id carried by the page URL is the
// same string for every asset on that page, so the caller has to mix in the asset's own
// hash or five images become one name and one dedup identity.
function deriveVideoId(url, pageUrl) {
  const candidates = [url, pageUrl].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const params = new URL(candidate).searchParams;
      for (const key of ['viewkey', 'videoid', 'video_id', 'gif', 'id']) {
        const found = params.get(key);
        if (found && /^[A-Za-z0-9_-]{3,}$/.test(found)) {
          // A query id names this exact resource, so it is always leaf-grade.
          return { id: found, fromPage: candidate === pageUrl, fromLeaf: true };
        }
      }
    } catch (error) {
      // Not a parseable URL; fall through to the path scan.
    }
  }
  for (const candidate of candidates) {
    try {
      const segments = new URL(candidate).pathname.split('/').filter(Boolean);
      for (let i = segments.length - 1; i >= 0; i--) {
        const segment = segments[i].replace(/\.[a-z0-9]{1,5}$/i, '');
        // Long lowercase slugs (/v2/gifs/celebratedpotablelizard/hd.m3u8) identify one
        // asset just as well as a numeric id does.
        if (/^\d{3,}$/.test(segment) || /^[0-9a-f]{8,}$/i.test(segment) || /^[a-z]{8,}$/.test(segment)) {
          // fromLeaf says whether the id names THIS file or a directory above it.
          // /album/9f8e7d6c/1.mp4 and /album/9f8e7d6c/2.mp4 both yield the post id,
          // which is the right name for a post's assets but the wrong identity: as a
          // dedupe key it makes every file in the directory the same asset, so the
          // second one onward is waved off as already downloaded. Callers that build a
          // claim key must add their own discriminator when fromLeaf is false.
          return { id: segment, fromPage: candidate === pageUrl, fromLeaf: i === segments.length - 1 };
        }
      }
    } catch (error) {
      // Not a parseable URL.
    }
  }
  return null;
}
// The file is named its item title. The asset id stays available through the {id}
// template token, and buildDownloadFilename adds it to later same-title feed items.
// A generic title ("video", "download") alone falls back to the id.
function composeTitleWithId(title, videoId) {
  const base = sanitizeFilename(title || '').slice(0, 90);
  const cleanId = videoId ? sanitizeFilename(String(videoId)).slice(0, 40) : '';
  if (!base || base === 'downloaded_media' || GENERIC_FILENAME_PATTERN.test(base)) {
    return cleanId || null;
  }
  return base.replace(/[. ]+$/, '');
}
// Derives a short site label for template use: "www.pvvstream.pro" -> "pvvstream".
// Returns '' when there is nothing usable, so an empty token stays empty rather than
// inheriting sanitizeFilename's "downloaded_media" fallback.
function deriveSiteName(url) {
  try {
    const host = mediaHosts().hostFromUrl(url);
    // An IP literal has no registrable label, so splitting it on dots leaves "0" for
    // 127.0.0.1. Keep the whole address instead.
    if (/^[\d.]+$/.test(host) || host.startsWith('[')) {
      return host;
    }
    const parts = host.split('.').filter(Boolean);
    if (parts.length === 0) {
      return '';
    }
    let label = parts[0];
    if (parts.length >= 2) {
      // Two-part public suffixes ("co.uk", "com.au") would otherwise yield "co".
      const twoPart = /^(co|com|org|net|gov|ac|edu)\.[a-z]{2}$/i.test(parts.slice(-2).join('.'));
      const index = twoPart && parts.length >= 3 ? parts.length - 3 : parts.length - 2;
      label = parts[index] || parts[0];
    }
    // M-139: control-char strip — the point of the replace; pinned inline.
    // eslint-disable-next-line no-control-regex
    // M-139: control-character class is the point of the sanitizer; pinned
    // inline so the global rule can stay on.
    // eslint-disable-next-line no-control-regex
    return String(label).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').trim().slice(0, 40);
  } catch (error) {
    return '';
  }
}
// Bridge to lib/media-kinds.js: Node require()s the sibling file; the bundles
// (background.js and popup.html) read the inlined module's globals instead.
// Read lazily so a regenerated block can never land before its declarations.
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
  // The path is the one place the extension lives: a query parameter value like
  // "q=.jpg" is a parameter, not a container. A non-URL text is treated as a path.
  let path = text;
  try {
    path = new URL(text).pathname;
  } catch (error) {
    // Not a URL: strip the query/fragment by hand and treat the rest as a path.
    path = text.split('#')[0].split('?')[0];
  }
  const match = path.match(/\.([a-z0-9]{2,5})$/i);
  const ext = match ? match[1].toLowerCase() : '';
  // Photo containers and manifests count too: the URL guess is the pre-download
  // placeholder, and a webp photo must not fall back to the mp4 default.
  return mediaKinds().mediaNameExtensions.test(ext) ? ext : '';
}
// The observed content-type is the one authority the naming layer cannot trust
// before the bytes land. Mapped through EXTENSION_BY_CONTENT_TYPE, which covers
// photo containers and manifests too, so a webp photo named .mp4 by the URL
// guess re-labels honestly at confirm stage.
function extensionFromContentType(contentType) {
  const ext = EXTENSION_BY_CONTENT_TYPE[String(contentType || '').split(';')[0].trim().toLowerCase()];
  return ext ? ext.replace(/^\./, '') : '';
}
// The content-type noun: the fallback name tier when no real metadata survives.
function contentTypeNoun(contentType) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (/^video\//.test(type)) return 'video';
  if (/^audio\//.test(type)) return 'audio';
  if (/^image\//.test(type)) return 'photo';
  if (/mpegurl|dash\+xml/i.test(type)) return 'stream';
  return 'media';
}
// One enriched entry, read by the naming pipeline. The cascade is the only place
// a name is decided: figcaption/figure context, then alt, aria-label, dataset.name,
// JSON-LD name, the plain item title, page-title-with-index, content-type-derived
// fallback, and a sequential counter as the always-legal final tier. Every branch
// returns a non-empty sanitised name — never '', undefined, NaN or an unsortable string.
function resolveItemTitle(sources, index) {
  const i = Number.isFinite(index) ? Math.max(0, Math.floor(index)) : 0;
  const s = sources || {};
  const pageTitle = String(s.pageTitle || '').trim();
  const contentType = String(s.contentType || '').trim();
  const candidates = [s.figcaption, s.figure, s.contentDispositionName, s.alt, s.nextDataAlt, s.ariaLabel, s.datasetName, s.jsonLdName, s.title, pageTitle ? `${pageTitle}_${i + 1}` : null, contentType ? contentTypeNoun(contentType) : null, `item_${i + 1}`];
  for (const candidate of candidates) {
    const cleaned = sanitizeFilename(tidyTitle(candidate));
    if (cleaned) return cleaned;
  }
  return `item_${i + 1}`;
}
// Expands a user template into a filename. Unknown tokens are left visible rather than
// silently removed, so a typo in the template is obvious instead of quietly producing a
// blank name. Every substituted value is sanitised, so a title containing ".." or a slash
// cannot escape the download folder.
// ---------------------------------------------------------------------------
// Smart naming rules — stolen from Video DownloadHelper's smartnaming.toml.
// VDH lets the operator declare, per host, a template, a length cap and an
// output directory, with an optional CSS selector pulled out of the page:
//   [[rule]] url='foo.com' template='foobar-{title}' directory='foo/bar'
//            selector='h2.title' max_length=99
// We had the template engine (expandFilenameTemplate) but only ever one global
// template, no per-host table, no length cap and no per-rule directory. This is
// the table; the engine stays where it is so nothing that names files today
// changes name unless a rule actually matches.
const SMART_NAMING_DEFAULT_RULE = Object.freeze({ id: 'default', template: null, max_length: 0, directory: null, selector: null });

function smartRulesFromConfig(raw) {
  // Accept the stored JSON array, a JSON string, or nothing. A rule with no
  // `url` is the default rule and matches anything.
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch (error) {
      return [];
    }
  }
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter(rule => rule && typeof rule === 'object')
    .map((rule, index) => ({
      id: String(rule.id || `rule-${index}`),
      url: rule.url ? String(rule.url) : null,
      template: rule.template ? String(rule.template) : null,
      // VDH writes max_length; tolerate camelCase so the two spellings cannot
      // silently disable each other.
      max_length: Number(rule.max_length || rule.maxLength || 0) || 0,
      directory: rule.directory ? String(rule.directory) : null,
      selector: rule.selector ? String(rule.selector) : null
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
  let host = '';
  let href = String(url || '').toLowerCase();
  try {
    host = new URL(href).hostname;
  } catch (error) {
    href = '';
  }
  // VDH matches the host; a rule may also name a path prefix ("foo.com/bar"),
  // so fall back to substring matching on the whole URL.
  if (host === needle || host.endsWith(`.${needle}`)) {
    return true;
  }
  if (host.includes(needle)) {
    return true;
  }
  return Boolean(href && href.includes(needle));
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
  // 0/absent means "no opinion": every name that is legal today stays legal.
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

function smartDirectoryFor(rules, fields) {
  // Directory expansion is deliberately coarse: {site}, {date} and {title} are
  // the only tokens a directory can be trusted with, and separators are
  // normalised so a title cannot escape the download root.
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
    // Split-and-refilter, not just a leading trim: '../../../etc' is a rule
    // that would walk out of the download root, and '..' is the only form of
    // traversal a relative path can take.
    .split(/[\\/]+/)
    .map(segment => segment.trim())
    .filter(segment => segment && segment !== '.' && segment !== '..')
    .join('/')
    .trim();
  return expanded || null;
}

function expandFilenameTemplate(template, fields) {
  const raw = String(template || '').trim();
  if (!raw) {
    return null;
  }
  const today = new Date().toISOString().slice(0, 10);
  const values = {
    title: fields.title || '',
    id: fields.id || '',
    site: fields.site || '',
    // VDH's smartnaming.toml spells the hostname %hostname; our field is `site`.
    hostname: fields.site || '',
    // VDH's %selector: the content script hands back the text of the rule's
    // CSS selector and the name can use it (eporner-style "h2.title").
    selector: fields.selector || '',
    ext: fields.ext || 'mp4',
    date: today,
    quality: fields.quality || '',
    page: fields.page || ''
  };
  // VDH writes %title / %hostname / %selector; our engine reads {title}. Normalise
  // the leading-% form so a smartnaming.toml template drops in unchanged.
  const normalized = raw.replace(/%([A-Za-z_]+)(?![A-Za-z0-9_])/g, '{$1}');
  let expanded = normalized.replace(/\{([a-z]+)\}/gi, (whole, name) => {
    const key = String(name).toLowerCase();
    if (!(key in values)) {
      return whole;
    }
    // A field with no value must expand to nothing. sanitizeFilename maps empty input to
    // "downloaded_media", which would otherwise be pasted into the middle of the name.
    const value = String(values[key]).trim();
    return value ? sanitizeFilename(value) : '';
  })
    // Tokens that resolved to nothing leave separator noise like "Title []" or " - ".
    .replace(/\[\s*\]|\(\s*\)/g, '')
    .replace(/\s*-\s*(?=-|$)/g, '')
    .replace(/[\\/]+/g, '-')
    .replace(/\s+([.])/g, '$1')
    .replace(/\.{2,}/g, '.')
    .replace(/[\s.]+$/, '')
    .trim();
  return expanded || null;
}
// The last two parts of a URL path, decoded. Naming needs both: a shared
// directory is not an asset identity, and the file's own stem is.
function pathParts(url) {
  try {
    // Relative paths occur (a URL stub from a card); parse against a base.
    const segments = new URL(String(url || ''), 'https://local.invalid').pathname.split('/').filter(Boolean);
    return {
      file: segments.length > 0 ? decodeURIComponent(segments[segments.length - 1]) : '',
      parent: segments.length > 1 ? decodeURIComponent(segments[segments.length - 2]) : ''
    };
  } catch (error) {
    return { file: '', parent: '' };
  }
}
// Builds the name to save under, honouring the user's template when one is set.
function buildDownloadFilename(fields) {
  // Smart naming (VDH's model): one rule per host may supply a template, a
  // length cap and a directory. With no matching rule, the name is byte-for-byte
  // what it was before this existed — the cap defaults to 0 = no opinion.
  const rules = Array.isArray(fields.smartRules) ? fields.smartRules : null;
  const rule = rules ? matchSmartRule(rules, fields.pageUrl || fields.url) : null;
  const base = buildDownloadFilenameBase(
    rule ? { ...fields, template: rule.template || fields.template } : fields
  );
  return applySmartMaxLength(base, (rule && rule.max_length) || fields.maxLength);
}

function buildDownloadFilenameBase(fields) {
  // The enriched entry feeds one name: when sources are present, the cascade
  // decides the base title before anything else reads it — the active tab title
  // survives only as the indexed shared fallback, and the sequential counter
  // is the always-legal final tier.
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
  // Identity for the bracket. A path segment like "/2024/" is a poor id: many
  // different images on one page resolve to it and all land under the same name.
  // For images, and for a coarse all-numeric id generally, the URL hash is the
  // only thing that distinguishes one asset from the next.
  //
  // A directory name is the same problem in a worse form: every icon under
  // /cthumbnails/ resolved to the id "cthumbnails", so a 30-icon batch landed as
  // "Title [cthumbnails]" plus browser counters. The id can sit at any directory
  // level, not just the parent: a JustFor.Fans album photo
  // (.../media/8/1/9/<postkey>/<album>/0001-<uuid>.jpeg) derives its id from the
  // postkey two levels up, so a nine-photo album landed under one name and the
  // browser resolved the clash with "(1)".."(8)". Where the id is a directory,
  // the file's own stem carries the identity — with the hash behind it, because
  // two files may share a stem.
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
      // Not a parseable URL; nothing shared to detect.
    }
  }
  const coarseId = sharedDirectory || !fields.id || /^\d{1,6}$/.test(idString);
  let identity = fields.id;
  if (coarseId && fields.url) {
    const stem = parts.file
      .replace(/\.[a-z0-9]{1,5}$/i, '')
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    // A one- or two-letter stem ("a.jpg") adds nothing; go straight to the hash.
    identity = sharedDirectory && stem.length >= 3
      ? `${stem.slice(0, 6)}-${shortUrlHash(fields.url)}`
      : shortUrlHash(fields.url);
  }
  const base = composeTitleWithId(resolvedTitle, fields.id);
  if (base) {
    // A generic base collides with every other generic asset, so it always takes
    // the hash: otherwise the browser resolves the clash with "(1)", "(2)".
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
  // The fallback itself was junk: the URL is the last thing that identifies the
  // asset, so the name falls through to a hash rather than an empty string.
  if (!fallback) {
    fallback = fields.url ? `downloaded_media [${shortUrlHash(fields.url)}]` : 'downloaded_media';
  }
  // Last resort: without a hash every field-less asset becomes "downloaded_media"
  // and the browser resolves the clash with "(1)", "(2)".
  if (fallback === 'downloaded_media' && fields.url) {
    return `${fallback} [${shortUrlHash(fields.url)}]`;
  }
  return fallback;
}
// Sites append " - SiteName" to their titles. The hostname is the reliable
// source for that suffix, since og:site_name is often absent.
function stripSiteSuffix(title, pageUrl) {
  const raw = String(title || '').trim();
  if (!raw) {
    return null;
  }
  let label = '';
  try {
    label = mediaHosts().hostFromUrl(pageUrl).split('.')[0];
  } catch (error) {
    // No usable page URL; the raw title still stands.
  }
  // Sites append their brand with any of several separators: "Title - host",
  // "Title | RedGIFs", "Title — Brand". Only strip when the tail really is the site,
  // so a genuine "Artist - Track" title keeps its second half.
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
    // M-139: control-char strip — the point of the replace; pinned inline.
    // eslint-disable-next-line no-control-regex
    // M-139: control-character class is the point of the sanitizer; pinned
    // inline so the global rule can stay on.
    // eslint-disable-next-line no-control-regex
    const cleaned = raw.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 120);
    if (cleaned && /\.[a-z0-9]{2,5}$/i.test(cleaned)) {
      return cleaned;
    }
  } catch (error) {
    // fall through to default
  }
  return 'downloaded_media';
}
// Title-first: the page's title is the human-meaningful name, and a URL basename
// is only trusted when it is not a generic or opaque token. The title already
// carries its "[id]" suffix by the time it reaches here (see addToQueue).
// A card page's URL slug is the per-asset identity when the page <title> is the
// site's one generic headline. A 60-card Faphouse gallery is titled "Faphouse Gay
// VR Porn Videos" on every card, so the queue handed 60 items one name and only
// the browser's "(1)".."(60)" told them apart. The slug is what the site itself
// uses per asset: "/videos/amazing-gay-vr-12345" is "Amazing gay vr". Numbers-only
// and boilerplate slugs ("video", "watch") are rejected so a stub URL still falls
// through to the page title and its identity suffix.
const GENERIC_SLUG_WORDS = /^(videos?|watch|post|posts|item|items|index|home|page|p|media|download|gallery|galleries|embed|share|view)$/i;
const SLUG_ACRONYM = /^(vr|ar|hd|fhd|uhd|4k|8k|pmv|xxx|ts|pov|bbw)$/i;
function slugTitleFromUrl(url) {
  let raw = '';
  try {
    // Relative paths occur (a URL stub from a card); parse against a base.
    const segments = new URL(String(url || ''), 'https://local.invalid').pathname.split('/').filter(Boolean);
    raw = decodeURIComponent(segments[segments.length - 1] || '');
  } catch (error) {
    return '';
  }
  // A file URL's own extension is container, not name.
  raw = raw.replace(/\.[a-z0-9]{2,5}$/i, '');
  // Sites suffix the human slug with a database id: strip it, the id still rides
  // in the bracket suffix the caller adds.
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
// A hover preview is a short mp4 cut from the film, served from the CDN as
// ".../<two-char>/<id>/preview/big-720-x.mp4". A listing page never starts a
// player, so the queue sees only these and saves eight-second files with the
// listing's name. The path's id is the film's own page id, so the owner page
// can be rebuilt from it: <origin>/videos/<id>.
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
    const match = new URL(String(mediaUrl || '')).pathname.match(/\/([A-Za-z0-9]{4,12})\/preview\//);
    id = match ? match[1] : '';
  } catch (error) {
    return '';
  }
  return id ? `${origin}/videos/${id}` : '';
}

// sex.com serves the same master from two hosts and only one answers per video:
// the plain host 403s on some ids, the premium- one on others, and the page
// names whichever is live for that video. Nothing is signed, so probing costs
// two ranged GETs and saves the yt-dlp exits that came from queueing the dead
// one blind. Any other URL passes through untouched.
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
// A synthesized last-resort title (`item_1`, `item_1 [hash]`) must never beat
// an explicit filename from the caller. Without this, a URL with no metadata is
// saved as "item_1 [34736999].mp4" even though the caller passed a real name.
const GENERATED_TITLE_PATTERN = /^item_\d+(?:\s*\[[^\]]+\])?$/i;

function pickBaseFilename(candidateFilename, title, pageUrl) {
  const base = String(candidateFilename || '').replace(/\.[a-z0-9]{1,5}$/i, '');
  const cleanTitle = sanitizeFilename(title || '').slice(0, 90);
  let chosen;
  if (cleanTitle && cleanTitle !== 'downloaded_media' &&
      !GENERIC_FILENAME_PATTERN.test(cleanTitle) &&
      !GENERATED_TITLE_PATTERN.test(cleanTitle)) {
    chosen = cleanTitle;
  } else if (base && !GENERIC_FILENAME_PATTERN.test(base)) {
    chosen = base;
  } else {
    // A manifest's URL leaf names the packaging, not the film: master.m3u8,
    // 720p.m3u8 and index.mpd all collapsed to "master"/"720p"/"index" and the
    // browser numbered the repeats. The page the stream was queued from does
    // name it, so spend that before falling back to the placeholder.
    chosen = slugTitleFromUrl(pageUrl || '') || 'downloaded_media';
  }
  return chosen.replace(/[. ]+$/, '') || 'downloaded_media';
}
// The known-media and image-container tests live in lib/media-kinds.js, read
// through mediaKinds(): ThisVid-style thumbnail URLs lie about the container
// that arrives, so the image set must stay a single definition everywhere.
// v2: one identity per asset, not per URL. Token churn, quality swaps and
// re-opens of the same page collapse onto one registry key, which is how
// revisits stop becoming (1)..(N) download piles.
function assetRegistryKey(site, videoId) {
  if (!site || !videoId) {
    return null;
  }
  return 'v2:' + site + ':' + videoId;
}
// A gallery page gives every asset the same page title, and often no id at all,
// so a title-only filename is identical for all of them and the browser resolves
// the clash with "(1)".."(100)". The asset already has a unique identity — the
// registry key — so the fix is to spend it on the name when the item is an image
// (gallery content) rather than a titled video, which keeps its clean name.
function galleryAssetNeedsSuffix(downloadOptions, canonicalKey, assetKey) {
  if (!assetKey) {
    return false;
  }
  if (downloadOptions.kind === 'gif' || isImageMedia({ url: canonicalKey })) {
    return true;
  }
  // An untitled queue entry falls back to a generated name, which is exactly the
  // case where two assets collapse; a real title is trusted to be distinct.
  return !downloadOptions.title;
}
// A scrape result with no file extension (e.g. /shorts/twink-middle-GpYts4)
// is a page, not a file: the browser engine gets text/html back for it.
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
  // Stream endpoints are media URLs, not pages to scrape.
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
  // Photo containers belong here for the same reason the video ones do: without
  // an entry, `ensureMediaExtension` has nothing to correct the name with and the
  // caller appends ".mp4". That is how WebP bytes came to sit on disk as
  // "downloaded_media (2).mp4" and "…RedGIFs (7).mp4".
  'image/webp': '.webp',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'application/vnd.apple.mpegurl': '.m3u8',
  'application/x-mpegurl': '.m3u8',
  'application/dash+xml': '.mpd'
};
// A media-looking URL says nothing about what the server actually sent. These
// sites answer a video request with their HTML page when the request is blocked,
// logged out, or missing a session, and a 200 HTML response written to disk is
// junk named like a video. Reject page payloads; images are media now — photo-first
// sites (OnlyFans posts) save photos, and the signature gate below still keeps
// blocked requests and tracking pixels out.
function isMediaContentType(contentType) {
  const type = (contentType || '').split(';')[0].trim().toLowerCase();
  if (!type) {
    // No content type at all: let the size and range checks judge it.
    return true;
  }
  // A DASH manifest is served as application/xml by some CDNs (api.xvid.com does):
  // XML is not automatically an interstitial, and the payload guard below decides
  // what it actually was.
  if (/^(application|text)\/xml$/i.test(type)) {
    return true;
  }
  return !/^(text\/|application\/(json|javascript|xml))/i.test(type);
}
// A media content-type header is a claim, not proof: blocked requests come back
// as 200 with `video/mp4` and a JSON or HTML body. The first bytes of a real
// download have to look like a container, or the file is junk named like a video.
const MEDIA_SIGNATURES = [
  { name: 'mp4', offset: 4, bytes: [0x66, 0x74, 0x79, 0x70] }, // ....ftyp
  { name: 'matroska', offset: 0, bytes: [0x1a, 0x45, 0xdf, 0xa3] },
  { name: 'ogg', offset: 0, bytes: [0x4f, 0x67, 0x67, 0x53] },
  { name: 'flv', offset: 0, bytes: [0x46, 0x4c, 0x56] },
  { name: 'asf', offset: 0, bytes: [0x30, 0x26, 0xb2, 0x75] },
  { name: 'mpeg-ps', offset: 0, bytes: [0x00, 0x00, 0x01, 0xba] },
  { name: 'mpeg-ts', offset: 0, bytes: [0x47] },
  // Photo containers: image content types pass now, so real JPEG/PNG magic
  // bytes must gate them; GIF stays excluded (1x1 tracking pixels, see below).
  { name: 'jpeg', offset: 0, bytes: [0xff, 0xd8, 0xff] },
  { name: 'png', offset: 0, bytes: [0x89, 0x50, 0x4e, 0x47] },
  // Audio that arrives without an ID3 tag: MPEG frame sync, FLAC, ADTS AAC.
  { name: 'mp3', offset: 0, bytes: [0xff, 0xfb] },
  { name: 'mp3', offset: 0, bytes: [0xff, 0xfa] },
  { name: 'mp3', offset: 0, bytes: [0xff, 0xf3] },
  { name: 'mp3', offset: 0, bytes: [0xff, 0xf2] },
  { name: 'flac', offset: 0, bytes: [0x66, 0x4c, 0x61, 0x43] },
  { name: 'adts', offset: 0, bytes: [0xff, 0xf1] },
];
// GIF is excluded by default because 1x1 tracking pixels are GIFs, so it must not
// pass as a video. When the target is explicitly an image it is exactly what we want.
function looksLikeMediaPayload(bytes, { allowGif = false } = {}) {
  if (!bytes || bytes.byteLength === 0) {
    return false;
  }
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // Playlists are text by design; a manifest is a legitimate download target.
  const head = new TextDecoder().decode(view.subarray(0, 512));
  if (head.startsWith('#EXTM3U')) {
    return true;
  }
  // A DASH manifest is XML, so the "a leading < means interstitial" rule below
  // must not swallow it. Tokenised MPD URLs (justfor.fans/blurred/<token>) carry
  // no .mpd suffix, and this is the only thing between such a manifest and
  // "Server sent a non-media body" — which is what made those videos fail while
  // every other client simply saved the XML.
  if (/^[^<]*<(?:\?xml[\s\S]{0,200}?<)?MPD[\s>]/i.test(head)) {
    return true;
  }
  // JSON, HTML and XML bodies are error or interstitial pages, never media.
  let i = 0;
  while (i < view.length && (view[i] === 9 || view[i] === 10 || view[i] === 13 || view[i] === 32)) {
    i++;
  }
  const first = view[i];
  if (first === 0x7b || first === 0x3c || first === 0x5b) {
    return false;
  }
  // "GIF89a" starts with 0x47, the byte an MPEG-TS packet syncs on, so the GIF
  // test has to come first — a tracking pixel must never pass as a video.
  if (view.length >= 4 && view[0] === 0x47 && view[1] === 0x49 && view[2] === 0x46) {
    return allowGif;
  }
  // A lone 0x47 proves nothing; require the next TS packet header at 188 bytes.
  if (view[0] === 0x47) {
    return view.length >= 189 && view[188] === 0x47;
  }
  // RIFF containers: size field then 'AVI '/'WEBP'/'WAVE'.
  if (view.length >= 12 && view[0] === 0x52 && view[1] === 0x49 && view[2] === 0x46 && view[3] === 0x46) {
    return true;
  }
  // ID3-tagged audio.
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
// What a payload actually is, judged by walking the top-level boxes in its first
// bytes. looksLikeMediaPayload answers "is this media at all"; this answers
// "which container", which is what decides whether an MPEG-TS → MP4 remux is
// even the right instrument. A fragmented MP4 capture (styp/moof, no moov) is
// the case that used to be named .ts and handed to ffmpeg: a fragment has no
// init segment, so ffmpeg's "trun track id unknown, no tfhd was found" was the
// truth about the file, not a broken remux.
function sniffContainer(bytes) {
  if (!bytes || bytes.byteLength === 0) {
    return null;
  }
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // MPEG-TS first: packet sync must repeat at 188 bytes, and a leading 0x47 also
  // reads as a box size in the walk below.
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
    // A size below 8 is either "to end of file" (0) or a 64-bit size (1);
    // neither can be walked from here.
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

// A DASH/HLS init segment is ftyp + moov with NO media data at all. It is a
// legitimate thing to fetch when reconstructing a stream, but saving it alone
// produces a 786-byte "complete video" that plays nothing.
// Deliberately conservative: the box walk must consume the WHOLE body and the
// body must be small. A real MP4 with faststart moov at the front keeps its
// mdat in later chunks, so the first chunk must never be judged init-only.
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
  // Trailing bytes we could not walk means this is a prefix of something larger.
  return offset === view.length && sawFtyp && sawMoov && !sawData;
}

// Whether a saved file should go through the ffmpeg remux, and what to tell the
// user when it should not. Pure: the inputs are the landed path and the
// container the first chunk proved. Only MPEG-TS (or a body still named .ts whose
// container is unknown) has anything to gain; asking ffmpeg to open a fragment
// produced the "no tfhd was found" failure that read as a broken remux.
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

// The video pages linked from a page — the "Related Videos" grid and anything
// shaped like it. ThisVid cards are <a class="tumbpu" href="/videos/<slug>/">.
// Share links point at other hosts and the page's own video is skipped, so one
// click can hand the whole set to yt-dlp without re-fetching what is on screen.
const SHARE_HOST_PATTERN = /(?:blogger|twitter|reddit|tumblr|stumbleupon|plus\.google|facebook|pinterest|telegram|whatsapp|linkedin|addtoany|sharethis|vk)\./i;
function decodeEntities(text) {
  return String(text || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'");
}
// The ordered set of scraping methods a context should run, in the order in
// which they should run. Pure: no chrome.* globals, no async, no side effects.
// The caller runs each method in order and may skip any whose context is
// missing; the plan only says which methods exist, not which ones will find
// anything. `exclude` drops methods the caller knows it cannot use (a Tor
// build, a crawl that must stay in-extension).
function planScraping({ pageUrl, tabId, exclude = [], order = null } = {}) {
  const plan = [];
  const skip = new Set(exclude);
  // The sniffer is the only method that needs nothing but a tab: it is the
  // only source of media for a page that never rendered its player.
  if (tabId !== undefined && tabId !== null && !skip.has('sniff')) {
    plan.push({ method: 'sniff', tabId });
  }
  // The page's own resource timeline covers the case the sniffer structurally
  // cannot - a tab opened before the worker started.
  if (tabId !== undefined && tabId !== null && !skip.has('harvest')) {
    plan.push({ method: 'harvest', tabId });
  }
  // The HTML scrape is the only method that works without a live tab. When a
  // tab exists it rides along, so the scrape can read the page in-context
  // instead of through a SW fetch.
  if (pageUrl && !skip.has('scrape')) {
    plan.push({ method: 'scrape', pageUrl, ...(tabId !== undefined && tabId !== null ? { tabId } : {}) });
  }
  // The native host parses best (manifests, paywalled DOM) and is optional.
  if (pageUrl && !skip.has('native')) {
    plan.push({ method: 'native', pageUrl });
  }
  // The caller may name the order it wants; anything not named keeps its
  // canonical position.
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
      /^\/videos?\/[a-z0-9]{1,6}\/?$/i.test(path);
  } catch {
    return false;
  }
}
// Eporner hands out download links as /login/<base64 of the path>. yt-dlp's
// generic extractor cannot parse those ("Unsupported URL"), and the extension
// loses the extension it needs for classification and naming. The payload is
// just the file path, so decode it and use that.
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
  // /watch/<slug> nested under a listing path, not just at the root. Measured
  // 2026-12-14 on justthegays.tv: the playlist page committed 60 anchors of the
  // shape /playlists/2512-173/watch/<slug>, every one of them failed the root
  // test above, the crawl reported `total: 0`, and the operator's click ended
  // as "Queued 0 items from 0 cards" — nothing reached the hub at all.
  if (/\/watch\/[^/]/i.test(path)) {
    return true;
  }
  // RedGIFs gif pages are /gifs/<slug> (its categories live under /niches/ and
  // /users/), so a card listing's anchors only crawl if this shape is a page.
  if (/^\/gifs\/[^/]+\/?$/i.test(path)) {
    return true;
  }
  if (url.searchParams.has('v') || url.searchParams.has('viewkey')) {
    return true;
  }
  // Eporner wraps the file path in /login/<base64>; decode it to tell whether a
  // link names media at all (it has no extension to match on).
  if (epornerDirectUrl(url.toString())) {
    return true;
  }
  return /\.(?:mp4|webm|m4v|mkv|mov|m3u8|mpd)$/i.test(path);
}
function extractVideoPageLinks(rawHtml, pageUrl) {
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
    if (!isVideoPageUrl(url)) {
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
// A stable, short discriminator for a media URL. Used when a URL carries no id
// of its own, so two different assets on one page can never collapse onto the
// same filename — the failure that shows up as "Title.mp4", "Title (1).mp4", …
function shortUrlHash(url) {
  const text = normalizeMediaUrl(String(url || ''));
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = (hash * 31 + text.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}
// Tokenised media URLs carry parameters that are regenerated on every page load,
// so one video looks like a new URL each time and dedup never fires. Stripping
// them is what stops a single video being fetched dozens of times over.
const VOLATILE_QUERY_PARAMS = /^(rnd|rand|random|token|ts|time|timestamp|_|license_code|expire|expires|expiry|signature|sig|auth|nonce|sign|exp|acl|auth_key|authmod|ipoverride|hmac|md5|policy|hdnts|keypairid|key_pair_id|key-pair-id|x-amz-credential|x-amz-date|x-amz-expires|x-amz-security-token|x-goog-credential|x-goog-date|x-goog-expires)$/i;
function normalizeMediaUrl(url) {
  try {
    const parsed = new URL(url);
    // A signed URL's parameters are one credential: dropping `Signature` beside
    // `Policy` and `Key-Pair-Id` (CloudFront) leaves a URL that answers 403. Only
    // unsigned URLs get the volatile-parameter treatment.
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
// yt-dlp calls this clean_ext. These stems describe a *fragment or manifest* the
// URL pointed at, not the container that arrived: ".m4s" is an ISO fragmented-MP4
// segment, ".ism"/".mss" Smooth Streaming, ".mpd"/".m3u8" a manifest. Leaving one
// on the base name and then appending the container default is what produced
// "Title.m4s.mp4" in the library.
const STREAM_STEM_EXTENSIONS = /\.(m4s|ism|mss|m2ts|mpd|m3u8)$/i;
function ensureMediaExtension(filename, contentType) {
  const baseType = (contentType || '').split(';')[0].trim().toLowerCase();
  const extension = EXTENSION_BY_CONTENT_TYPE[baseType];
  // A name ending in an image extension describes the SOURCE URL (a thumbnail),
  // not the container that arrived. Video arriving under "…jpg.mp4" was Chrome
  // stacking extensions because we handed it the stale .jpg name — strip first.
  if (extension && mediaKinds().imageMediaExtensions.test(filename)) {
    return filename.replace(/\.[a-z0-9]{1,5}$/i, '') + extension;
  }
  // Stream names are not containers: a ".m3u8"/".ism"/".m4s" suffix describes
  // the playlist or segment the bytes were cut from, so it may not vouch for
  // the name here; the stem branch below strips it before the default lands.
  if (mediaKinds().knownMediaExtensions.test(filename) && !STREAM_STEM_EXTENSIONS.test(filename)) {
    // A media extension on the name is only trustworthy when it agrees with what
    // the server actually sent. "downloaded_media.mp4" carrying image/webp is
    // the name lying about the bytes: the header is the authority, so re-label.
    const current = (filename.match(/\.[a-z0-9]{1,5}$/i) || [''])[0].toLowerCase();
    if (extension && current && current !== extension) {
      return filename.slice(0, filename.length - current.length) + extension;
    }
    return filename;
  }
  if (extension) {
    return filename.replace(/\.[a-z0-9]{1,5}$/i, '') + extension;
  }
  // Type unmappable (octet-stream etc.). If the type itself says image, the
  // .jpg/.png name is honest and stays; otherwise an image suffix describes
  // a thumbnail URL and cannot be trusted — drop it so the caller appends
  // the container default exactly once, instead of Chrome stacking .jpg.mp4.
  if (mediaKinds().imageMediaExtensions.test(filename) && !/^image\//i.test(baseType)) {
    return filename.replace(/\.[a-z0-9]{1,5}$/i, '');
  }
  // A stream stem is not a container either, and the caller is about to append
  // ".mp4" because the name still does not look like media. Strip the fragment
  // marker so the container lands exactly once instead of stacking.
  if (STREAM_STEM_EXTENSIONS.test(filename)) {
    return filename.replace(/\.[a-z0-9]{1,5}$/i, '');
  }
  return filename;
}
function isImageMedia(media) {
  // Strip query/fragment by hand: the vocabulary tests anchor at the very end,
  // and the old pattern matched names at a URL end the same way.
  return /^image\//i.test(media.mimeType || '') ||
    mediaKinds().imageMediaExtensions.test(String(media.url || '').split('#')[0].split('?')[0]);
}
// The two ways a direct file can land: one body straight to chrome.downloads,
// or chunked in the worker. The chunk engine buffers the whole body in the
// worker's heap (a 2 GB file is a 2 GB ArrayBuffer, before the merge Blob and
// the SHA-256 pass copy it again), and a worker OOM dies mid-download with
// nothing on disk. Past this threshold the URL goes straight to chrome.downloads:
// the browser process streams it to disk.
const DIRECT_STREAM_MIN_BYTES = 256 * 1024 * 1024;
// Onion URLs require page-context fetch: direct HTTP from the service worker
// lacks the browser's session/cookies and gets HTML error pages back.
function isOnionUrl(url) {
  return mediaHosts().hostFromUrl(url).endsWith('.onion');
}

// A manifest is not a file to save: it is the thing that points at the files.
function isHlsUrl(url) {
  return /\.m3u8([?#]|$)/i.test(url || '');
}

function isDashUrl(url) {
  return /\.mpd([?#]|$)/i.test(url || '');
}
// The single download method a task should use. Pure: no chrome.* globals, no
// async, no side effects. Unlike the scraping plan — which runs every entry in
// order — a download task runs exactly one method, so the plan always carries
// at most one entry. An explicit segment list is a segments job by definition;
// a manifest is a manifest; everything else is a direct file.
function planDownload({ url, urls = null, exclude = [] } = {}) {
  const plan = [];
  const skip = new Set(exclude);
  const hasSegments = Array.isArray(urls) && urls.length > 0;
  if (hasSegments) {
    if (!skip.has('segments')) {
      plan.push({ method: 'segments' });
    }
    return plan;
  }
  if (!skip.has('dash') && isDashUrl(url)) {
    plan.push({ method: 'dash' });
    return plan;
  }
  if (!skip.has('hls') && isHlsUrl(url)) {
    plan.push({ method: 'hls' });
    return plan;
  }
  if (!skip.has('http')) {
    plan.push({ method: 'http' });
  }
  return plan;
}
// How a direct file should land, given the probe's answers. Pure: the inputs
// are the answers, never the probe itself. A non-Range host answers the whole
// file in one body; past the threshold that body must not be buffered in the
// worker.
function planHttpMode({ supportsRange, size } = {}) {
  if (!supportsRange && size >= DIRECT_STREAM_MIN_BYTES) {
    return 'direct';
  }
  return 'chunked';
}

// A live stream is a playlist that never ends: no EXT-X-ENDLIST means the
// window keeps rolling. Pure: the input is the playlist text.
function isLivePlaylist(text) {
  return !/#EXT-X-ENDLIST/i.test(String(text || ''));
}
// A live manifest is a rolling window: no mediaPresentationDuration (VOD
// manifests always carry it), a timeShiftBufferDepth, or a dynamic type. Pure:
// the input is the MPD text.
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
// The subtitle rendition to pick from a master's EXT-X-MEDIA list: DEFAULT=YES
// wins, then the first declared, else null. Pure.
function pickSubtitleRendition(renditions) {
  const list = Array.isArray(renditions) ? renditions : [];
  return list.find(r => r && r.isDefault) || list[0] || null;
}

// Only defined in Node. In the service worker this whole file is inlined and
// `module` does not exist, so the block is skipped there.
// W2: one probe run costs up to 8 HEAD requests per asset, and the same URL
// re-enters on every auto-download batch of the tab. Cache the verdict per URL
// — including the "no quality segment" early return (negative caching) — and
// evict the oldest key at the cap. tabId is accepted for call-site context but
// the cache is keyed on the URL alone: the probe result is host state, not tab
// state.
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

// Detect quality variants from a base URL. Sites like pedohub serve different
// qualities at /stream/ID/80p, /stream/ID/240p, etc. Given one variant URL,
// try to discover higher quality variants by probing common quality suffixes.
async function discoverQualityVariants(url, tabId) {
  if (QUALITY_VARIANT_CACHE.has(url)) {
    return QUALITY_VARIANT_CACHE.get(url);
  }
  const qualities = ['80p', '144p', '240p', '360p', '480p', '720p', '1080p', '1440p', '2160p'];
  const variants = [];
  
  // Try to find the quality segment in the URL
  let base = url;
  let foundQuality = null;
  for (const q of qualities) {
    if (url.includes('/' + q) || url.includes('/' + q + '/')) {
      foundQuality = q;
      base = url.replace('/' + q, '').replace('/' + q + '/', '/');
      break;
    }
  }
  
  if (!foundQuality) {
    return rememberQualityVariants(url, { variants: [url], best: url });
  }
  
  // Probe higher qualities
  for (const q of qualities) {
    if (qualities.indexOf(q) <= qualities.indexOf(foundQuality)) {
      continue;
    }
    const candidate = base + '/' + q;
    try {
      const response = await fetchWithTimeout(candidate, {
        method: 'HEAD',
        timeoutMs: 5000
      });
      if (response.ok) {
        variants.push({ url: candidate, quality: q });
      }
    } catch (e) {
      // Quality not available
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
    deriveVideoId,
    composeTitleWithId,
    deriveSiteName,
    deriveExtension,
    expandFilenameTemplate,
    buildDownloadFilename,
    smartRulesFromConfig,
    matchSmartRule,
    smartRuleMatchesUrl,
    applySmartMaxLength,
    smartDirectoryFor,
    SMART_NAMING_DEFAULT_RULE,
    stripSiteSuffix,
    filenameFromUrl,
    slugTitleFromUrl,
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
// <<< lib/media-naming.js <<<

// --- Scraping methods: one helper per method, dispatched through scrapeByMethod.
// The plan (lib/media-naming.js planScraping) says which methods exist for a
// context; the call site runs each in order and the helpers say what each one
// does. sniff/harvest are the tab-local sources; scrape works without a tab;
// native is the optional host parse.

// The sniffer's captured media for a tab: the only source of media for a page
// that never rendered its player.
function sniffMedia(tabId) {
  return getDetectedMediaForTab(tabId);
}

// The page's own resource timeline: the case the sniffer structurally cannot
// see (a tab opened before the worker started). Returns how many items were
// added.
async function harvestPageHistory(tabId) {
  return harvestTabHistory(tabId);
}

// The in-extension HTML scrape: the only method that works without a live tab.
// When a tab exists it is the primary HTML source (a same-origin read with the
// page's own session), with the SW fetch as fallback.
// Page-level paywall verdict, keyed by page URL for this session. The scrape is
// the one place a page's HTML is already in hand.
const pagePaywall = new Map();

function notePaywall(pageUrl, html) {
  const verdict = paywallSignals(html);
  if (verdict.paywalled || verdict.preview) {
    pagePaywall.set(String(pageUrl), verdict);
  }
  return verdict;
}

// A bounded ring of structured failures. noteScrapeFailure used to log only,
// so the popup could say "No media found" over a page whose listing fetch had
// returned 403 — the failure existed and nothing could show it.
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

// The native host's parse: manifests and paywalled DOM, optional and disabled
// in the Tor build.
async function nativeScan(pageUrl) {
  const site = await getSiteAuthMap();
  return nativeRequest({
    action: 'fetchArticle',
    url: pageUrl,
    mode: 'media',
    cookieHeader: ((site[new URL(pageUrl).origin] || {}).cookieHeader) || null,
    authHeader: ((site[new URL(pageUrl).origin] || {}).authHeader) || null
  }, 45000);
}

// Run one planned method. The plan entry carries its own parameters, so the
// dispatcher only has to pick the helper that matches.
async function scrapeByMethod(method) {
  switch (method.method) {
    case 'sniff': return sniffMedia(method.tabId);
    case 'harvest': return harvestPageHistory(method.tabId);
    case 'scrape': return scrapePageHtml(method.pageUrl, method.tabId);
    case 'native': return nativeScan(method.pageUrl);
    default: throw new Error(`Unknown scraping method: ${method.method}`);
  }
}

// Run one planned download method. The plan entry carries its own method, so
// the dispatcher only has to pick the helper that matches; the engine is passed
// explicitly because the download helpers are instance methods on it.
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
  // ISO 8601 durations: days and months/years are not seconds-only, and a
  // bare PT... match would silently drop them (P1DT2H is 93600, not 7200).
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

// Ported from Video Download Helper 10.7.1.2: it orders renditions by resolution
// first and bitrate only as the tiebreak. Bandwidth alone is wrong here, because a
// variant that omits BANDWIDTH (common on preview-only masters) would otherwise
// rank below a 360p variant that bothers to declare one.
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
      // skip malformed variant line
    }
  }

  return rankRenditions(variants);
}

// Chunks at or above this index belong to a separate rendition (the EXT-X-MEDIA
// audio track), so one download can stage video and audio in one chunk store
// without the index ranges colliding.
const AUDIO_SEGMENT_BASE = 1000000;

// A live stream never ends: no EXT-X-ENDLIST means the window keeps rolling.
// Record the window until the budget elapses, then finalize with what it has.
const LIVE_RECORD_BUDGET_MS = 30000;
const LIVE_POLL_MS = 2000;

// EXT-X-MEDIA renditions of a master playlist, keyed by GROUP-ID. Only AUDIO
// renditions carrying a URI participate, and within a group the DEFAULT=YES
// rendition wins over whichever line came first. URIs resolve against the master.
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
      // skip malformed rendition URI
    }
  }
  return groups;
}

// EXT-X-MEDIA renditions of a master playlist that carry subtitles or closed
// captions. Unlike audio, every rendition is returned (not keyed by group) so
// the caller can pick with pickSubtitleRendition; URIs resolve against the master.
// Media segments of a playlist, in order, tracking the current EXT-X-KEY and
// the current EXT-X-BYTERANGE. Shared by the main path and the live-window
// poll, which re-parses the same playlist as it grows.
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
      // skip malformed lines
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
      // skip malformed rendition URI
    }
  }
  return renditions;
}

// ---- Widevine / CENC ---------------------------------------------------------
// A DASH manifest or HLS playlist can declare DRM instead of AES-128. Both name
// the same things: a KID and the PSSH box a CDM needs to build a challenge.
const WIDEVINE_SYSTEM_ID = 'edef8ba979d64acea3c827dcd51d21ed';

// Pulls the Widevine PSSH payload (base64) out of a DASH ContentProtection node
// or an HLS EXT-X-KEY URI="data:text/plain;base64,..." attribute.
// ClearKey carries its key inside the manifest, so there is no licence server to
// talk to. The key and its KID are base64url; both become hex, which is what the
// CENC decryptor indexes by. This is the one DRM scheme that needs no CDM, no
// device blob and no configured licence URL.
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

  // Most ClearKey manifests carry no key at all, only a <clearkey:Laurl>: a key
  // server that answers the same JSON. Fetching it means a stream that needs no
  // CDM, no device blob and no configured licence URL.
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
    // Two shapes are in use: a JSON body, and the bare key as 16 octets keyed by
    // the KID in the request (api.xvid.com answers exactly that).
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

// The manifest's own licence endpoint, when the packager declares one. This is
// the standard place a player learns the URL from, and it is per-stream, so it
// beats the operator setting. Same shape as the ClearKey Laurl reader.
function widevineLaurlFromManifest(text) {
  const match = String(text || '').match(/<widevine:Laurl[^>]*>\s*([^<]+?)\s*<\/widevine:Laurl>/i);
  return match ? match[1].replace(/&amp;/g, '&').trim() : null;
}

// What a licence POST looks like on the wire: an octet-stream body to a path
// that says what it is. Used only to remember the URL a player just called.
// M-139: these were two raw backspace bytes where word boundaries were
// intended — the /wv/ and /drm/ hints never matched. Restored as \b.
const LICENSE_REQUEST_HINT = /(licen[cs]e|\/wv\b|widevine|playready|clearkey|\/drm\b|cenc)/i;
const LAST_LICENSE_TTL_MS = 10 * 60 * 1000;
const MAX_LICENSE_CANDIDATES = 64;
const lastLicenseRequest = new Map();
// The body is only visible to onBeforeRequest and the headers only to
// onBeforeSendHeaders (requestBody is not an allowed extraInfoSpec there), so a
// request is confirmed across the two listeners by its id.
const licenseCandidates = new Map();

// Anything big enough to be a challenge is parked; the send-headers listener
// decides whether it really is one. Legitimate challenges run a few hundred
// bytes, so the floor is deliberately low.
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

// Most one-time tokens live in the query string and expire, so a stale capture
// is worse than none: after ten minutes the setting wins again.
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

  // HLS: URI="data:text/plain;base64,<pssh>"
  const hls = source.match(/URI="data:[^;]*;base64,([A-Za-z0-9+/=]+)"/);
  if (hls) {
    return hls[1];
  }

  // DASH: <cenc:pssh>BASE64</cenc:pssh>
  const dash = source.match(/<cenc:pssh[^>]*>([A-Za-z0-9+/=\s]+)<\/cenc:pssh>/i);
  if (dash) {
    return dash[1].replace(/\s+/g, '');
  }

  // DASH without a pssh child: the systemId alone identifies Widevine but carries
  // no key ids, which is still enough to report DRM rather than guess.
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

// Asks the native host to run the licence exchange. Returns [{kid,key,type}] or
// [] when no device blob / licence URL is configured, so a DRM stream degrades to
// the existing "use yt-dlp" message instead of failing obscurely.
// The licence POST as a page runs it: same session, same Origin, no host. Used
// on Gecko, where every native path is refused.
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

// Licence destination trust model: the URL is whatever the stream or player
// most recently declared (stream manifest, player's last request on this
// site, or the operator setting) — choosing it is not re-checked here. What
// is sent to it is the device-identity challenge plus the page's own headers
// (cookies, Origin/Referer). Web-only builds post in the page with page
// credentials. Native builds hand the payload to the native host, which runs
// it through widepipe: the destination and any redirects have to pass the
// targets.toml allowlist, and a refusal comes back classified.
// M-05: the device blob is key-adjacent material. It used to live in
// chrome.storage.local forever; it now lives for the worker's life, like the
// content keys do, and storage keeps only a parse fingerprint for the status
// line. A worker restart costs one re-import — the alternative was a durable
// copy of device identity on disk with no reader that needed it to be durable.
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
  // Legacy migration: a blob stored by an older build moves into memory once
  // and leaves the disk behind it.
  widevineDeviceMemory = b64;
  await chrome.storage.local.remove('widevineDeviceB64').catch(() => {});
  return b64;
}

async function requestWidevineKeys(psshBase64, licenseUrl, manifestUrl, headers, pageUrl, tabId) {
  const settings = await chrome.storage.local.get(['widevineDevice', 'widevineLicenseUrl']);
  // A stored blob (bytes) works everywhere; the path only works where a host can
  // read it, which on Gecko is nowhere.
  const device = (settings.widevineDevice || '').trim();
  const deviceB64 = await takeWidevineDeviceBlob();
  // Most specific first: this stream's own manifest, then what the player just
  // called on this site, then the operator setting.
  const license = (licenseUrl || recentLicenseRequest(pageUrl) ||
    settings.widevineLicenseUrl || '').trim();
  if ((!device && !deviceB64) || !license) {
    return { keys: [], reason: 'no device blob or licence URL configured' };
  }
  // M-22: a manifest- or player-declared destination carries the device
  // challenge with the page's credentials; it is trusted only when it shares
  // the page's origin. The operator's explicit setting is always allowed.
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
    // The licence POST is made from the native host, which has no browser
    // session: cookies and the page's Origin/Referer have to travel with it or
    // token-gated endpoints answer 401/403.
    let requestHeaders = headers || [];
    if (requestHeaders.length === 0 && pageUrl) {
      const merged = await mediaHeadersFor(license, pageUrl);
      // A POST from a page always carries Origin, and some endpoints insist.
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

// One #EXT-X-KEY line: { method, keyUrl, iv|null }. METHOD=NONE yields null;
// SAMPLE-AES and non-identity key formats are refused with an explicit error,
// because letting an encrypted segment pose as the finished file is the
// silent-corruption failure this code path exists to prevent.
// #EXT-X-BYTERANGE:<len>[@<offset>]. An omitted offset continues from the previous
// sub-range of the same resource — how RedGifs and most fMP4 packagers address one
// .m4s file. Ignoring these makes every segment download the whole file.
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

// HLS IV when EXT-X-KEY carries no IV: the segment's media sequence number as a
// 128-bit big-endian integer (sequence numbers well under 2^53, so the low bytes).
function sequenceIvU8(sequence) {
  const iv = new Uint8Array(16);
  let value = sequence;
  for (let i = 15; i >= 7; i--) {
    iv[i] = value % 256;
    value = Math.floor(value / 256);
  }
  return iv;
}

// One AES-128-CBC decryption. WebCrypto pads and unpads PKCS7 automatically, but
// wild streams occasionally ship an unpadded final segment; when unpadding fails,
// the ciphertext is extended by one extra block chosen so extended decryption ends
// in a full padding block, and the surplus block is dropped on the floor.
async function decryptAesCbc(data, keyBytes, ivBytes) {
  // Both usages: the decrypt below, and the encrypt used to synthesise a full pad block
  // in the fallback. Importing with ['decrypt'] alone makes that fallback throw
  // "key.usage" for every unpadded segment.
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
    // E(C_last XOR pad-16): the block a full-block-padded ciphertext would append.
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
        'googleadservices.com'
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
      // Firefox has no dynamic declarativeNetRequest rule API. There, the same
      // domains ship as two static rulesets (rules/ads.json, rules/tracking.json)
      // and toggling them is all that is needed.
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

      // Dynamic rules persist across service worker restarts, but our
      // in-memory appliedRuleIds does not. Fetch the live rule set so we
      // always remove exactly what exists before adding, avoiding ID clashes.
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

// IndexedDB schema (dbVersion 3), the dedup anchors and the staging area:
//   downloads � one record per download task, keyPath 'id'. Holds the status,
//     filename, canonicalKey/assetKey (dedup keys), and the run outcome. This is
//     what a re-open of the library compares against, so it must outlive the file.
//   chunks    � keyPath ['downloadId', 'chunkIndex'], index byDownloadId. Staging
//     data for split downloads; deleted once the merge lands.
//   hashes    � keyPath 'hash', index byAt (insertion time). Drives the eviction
//     cursor; oldest insertion is evicted first.
// A schema change must bump dbVersion and add the new store/index in onupgradeneeded
// without dropping the existing ones � bumping the version without a migration is
// how a library silently forgets every file it has ever downloaded.
// The in-memory fallback is mirrored into chrome.storage.local: RAM alone dies with
// the background page, and in permanent private browsing that happens often. The
// mirror is keys + base64 (JSON-safe everywhere), and it is only ever used while
// IndexedDB is read-only - the normal path never touches it.
const MEM_DL_PREFIX = 'mem.dl.';
const MEM_DLS_KEY = 'mem.dls';
const MEM_CHUNK_PREFIX = 'mem.chunk.';
const MEM_CHUNK_INDEX_PREFIX = 'mem.chunkidx.';
// M-45: per-chunk mirror ceiling (base64 chars). storage.local quota eviction
// drops every row in the zone, so one huge chunk must not take the mirrors.
const MAX_MIRROR_CHUNK_CHARS = 8 * 1024 * 1024;

// A huge transfer can lawfully outrun the fixed 120 s landing window: null then
// read as "failed to land" while Chrome was still writing the file, failing a
// download that later completed - with its dedup claims dropped and its chunks
// already swept. Scale the window by byte count at an assumed ~2 MB/s with
// headroom, floored at the original window, capped at 30 minutes so a wedged
// download still resolves eventually.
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
    // Per-record write chains; see updateDownload.
    this.recordWrites = new Map();
  }

  // Tor Browser runs in permanent private browsing, where IndexedDB is opened read-only.
  // The first mutation then throws "a database that did not allow mutations", which would
  // otherwise break every download. Fall back to an in-memory store so the extension still
  // works; chunked downloads are limited by available RAM instead of disk.
  useMemoryStorage(reason) {
    if (this.usingMemory) {
      return;
    }
    if (this.db) {
      try { this.db.close(); } catch (error) { /* closing a dead handle is fine */ }
    }
    this.db = null;
    this.memory = DownloadStorage.createMemoryStore();
    this.usingMemory = true;
    console.warn('IndexedDB unavailable, using in-memory storage:', reason);
    // The popup says so: a session-only chunk store is the difference between a
    // download that survives a worker cycle and one that vanishes with it.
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
      // A mirror failure must never fail the download it mirrors.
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
      // Same.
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
    // The worker takes messages before this resolves — Gecko's IndexedDB open
    // is slow enough that a popup's first getActiveDownloads used to race it
    // and crash on `this.db is null` (TB console, 2026-12-06). The promise is
    // remembered so every db-touching method can wait for the open — or for
    // the memory fallback inside it — instead of reading a half-built store.
    if (!this.readyPromise) {
      this.readyPromise = this._initializeImpl();
    }
    return this.readyPromise;
  }

  async whenReady() {
    if (this.readyPromise && !this.db && !this.usingMemory) {
      try { await this.readyPromise; } catch { /* _initializeImpl falls back to memory */ }
    }
  }

  async _initializeImpl() {
    try {
      await new Promise((resolve, reject) => {
        const request = indexedDB.open(this.dbName, this.dbVersion);

        request.onerror = () => reject(request.error);
        // A page still holding an older version of this database blocks the open
        // until it closes. With no handler here the promise hung forever, so
        // initialize() never reached recoverPendingDownloads and every download
        // sat in the queue with nothing wrong visible in the UI.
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

          // byAt drives the eviction cursor: oldest insertion goes first.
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

    // A writable database is the normal case again: drop the session-only notice.
    Promise.resolve()
      .then(() => chrome.storage.local.remove('storageMemory'))
      .catch(() => {});

    // An upgrade on a read-only database reports success and only fails when written to,
    // so probe with a harmless write rather than trusting the open.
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
    // The immediate write is read-modify-write with the read and write in
    // SEPARATE transactions, so two interleaved patches both read the same
    // 'existing' and the later put silently dropped the earlier's fields - a
    // pause flip could be overwritten by the very progress write it raced.
    // Serialize per record; the chain orders the memory-store path too.
    const previous = this.recordWrites.get(downloadId) || Promise.resolve();
    const run = previous.then(() => this.updateDownloadImmediate(downloadId, patch));
    const tail = run.catch(() => {});
    this.recordWrites.set(downloadId, tail);
    tail.then(() => {
      // Self-clean, but only while this chain is still the tail: a queued
      // successor keeps the slot alive.
      if (this.recordWrites.get(downloadId) === tail) {
        this.recordWrites.delete(downloadId);
      }
    });
    return run;
  }

  // The serialized tail of updateDownload: runs only after every earlier patch
  // for this id has landed.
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
      // M-45: the mirror is a convenience, not the source of truth. An
      // enormous chunk must not balloon storage.local until quota eviction
      // drops every row in it, so past the cap the mirror is skipped and the
      // memory map keeps the bytes for this worker life. The base64 length is
      // 4 * ceil(N/3); checking it before encoding skips the per-byte encoding
      // loop for chunks the mirror would skip anyway.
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

  // One staged segment, by composite key. A resumed Widevine DASH download has to
  // read the init segment back to learn the track KIDs without pulling every
  // staged segment into memory.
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

  // Index-only scan for resume: which chunk indices are already staged, without
  // pulling their bytes. Runs once when a paused or interrupted download restarts.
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

  // One staged segment, by composite key. Used to drop bytes staged by a longer
  // earlier pass (a resumed download that shrinks) so stale chunks never reach
  // the merge.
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

  // Resolves where a chrome.downloads item actually landed on disk. The extension
  // previously discarded this, which is why there was no way to tell where a finished
  // download went.
  // Compatibility for callers that only need the path. Production callers use
  // the per-call result so concurrent downloads cannot overwrite each other's
  // outcome classification.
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
    // A pending Save As prompt or a stalled transfer has no usable path yet.
    // Neither is evidence of failure: wait for Chrome's terminal event instead.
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
        // A transient API/read failure. Returning here turned one failed
        // chrome.downloads.search into a failed download.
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
          // already gone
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
      // An unanswered Save As prompt produces no terminal event. The grace is
      // independent of the polling budget: timeoutMs=0 skips polling, but the
      // prompt still needs a bounded wait and an explicit receipt.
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
      // Best effort: a receipt that cannot be deleted is a receipt that cannot
      // mislead twice.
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

  // Only a definitive disk answer may suppress or permit a retry. An unavailable
  // host is unknown, not evidence that a good receipt is corrupt.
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
        // Map preserves insertion order, so the first key is the oldest.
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
      // A missing index entry only means a later identical item can be saved again.
    }
  }

  async trimHashes() {
    const count = await promisifyIdb(
      this.db.transaction(['hashes'], 'readonly').objectStore('hashes').count()
    );
    if (count <= CONTENT_HASH_LIMIT) {
      return;
    }
    // A quarter of the cap per pass, capped, so the table drains over a few
    // downloads instead of one long sweep blocking the merge.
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
    // M-131: declared beside the URL so the finally can reach the download id
    // the merged blob was handed to.
    let result;
    try {
      // Object URLs are the only way to download large files: data URLs
      // hit the JavaScript string length limit (~1 GB) and fail with
      // 'Invalid string length'. A Chrome service worker has no object URLs
      // at all, so the offscreen-document lane mints the URL first; the
      // data-URL and source-URL chain below is what is left when that lane
      // is unavailable or fails.
      // Check object URL availability at runtime, not just startup:
      // URL.createObjectURL may be defined but fail.
      let runtimeHasObjectUrl = hasObjectUrl;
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
        // The offscreen lane runs the whole save — folder choice included,
        // because the document needs the final download filename — and comes
        // back with the same result shape startDownload returns.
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
        // M-130: blobToDataUrl concatenates into one V8 string and btoa inflates
        // it ~1.33x; 128 MB stays under the practical string ceiling, 500 MB does
        // not. Past the gate the caller gets the named refusal below.
        if (!downloadUrl && blob.size < DATA_URL_MAX_BYTES) {
          downloadUrl = await blobToDataUrl(blob);
        } else if (!downloadUrl) {
          // No object-URL channel and the file is too large for a data URL:
          // when the source is a direct media file, hand the browser the
          // original URL and let it fetch the CDN itself — the chunks are
          // staging, so no object URL is needed. A manifest URL (HLS/DASH) is
          // not the media: the browser would download the playlist and save it
          // as the video, so those stay loud.
          if (sourceUrl && !isHlsUrl(sourceUrl) && !isDashUrl(sourceUrl)) {
            downloadUrl = sourceUrl;
          } else if (sourceUrl) {
            // Parity plan Phase 3: a large merged HLS/DASH with no object-URL
            // channel hands the stream units to the hub, which fetches them
            // disk-direct — staged segment parts and an on-disk mux — instead
            // of the worker porting a merged blob through an offscreen doc.
            // The row re-queues as hub-served; the caller's branch below keeps
            // it out of the failure ladder.
            const handed = await downloadViaHub({
              id: `${downloadId}-merge`,
              url: sourceUrl,
              filename,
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

        // `filename` is always relative to the browser's download folder. A subdirectory is
        // the only portable way to steer it; an absolute path makes Chrome error out.
        const folder = await pickDownloadFolder();
        const leaf = String(filename).replace(/^[\\/]+/, '');

        if (folder.mode === 'subdir') {
          try {
            result = await this.startDownload(downloadUrl, `${folder.sub}/${leaf}`, null, null, null, blob.size);
          } catch (error) {
            console.warn(`Download into "${folder.sub}" was rejected (${error.message}); retrying in the download folder root`);
            result = null;
          }

          // Subdirectory rejected for any reason. Rather than lose the file, retry at the
          // root of the download folder.
          if (!result) {
            result = await this.startDownload(downloadUrl, leaf, null, null, null, blob.size);
            result.fellBackFrom = folder.sub;
          }
        } else {
          // mode 'move': write at the download root, then relocate to the absolute
          // destination once the file is complete (see startDownload).
          result = await this.startDownload(downloadUrl, leaf, null, folder.absolute || null, metadata, blob.size);
        }
      }

      if (result.savedPath) {
        // Chrome reported a complete path. The next lookup still streams the
        // disk file through the host so later truncation or replacement is caught.
        await this.rememberHash(hash, filename, result.savedPath, true);
      }
      return result;
    } catch (error) {
      // Large-file merge failures are hard to diagnose from the message alone.
      // Log the stack so the exact source of 'Invalid string length' or similar
      // RangeErrors can be identified.
      if (error && typeof error === 'object' && error.stack) {
        console.error('mergeChunks failed:', error.message, error.stack);
      }
      throw error;
    } finally {
      completeInflight();
      contentHashCompletions.delete(hash);
      contentHashesInFlight.delete(hash);
      if (objectUrl) {
        // M-131: the terminal download event revokes it; the clock is the
        // backstop for a download that never reports one.
        scheduleObjectUrlRevocation(
          (result && result.chromeDownloadId) || null, objectUrl);
      }
    }
  }

  // The offscreen-document lane of mergeChunks: folder choice, the document
  // round-trip and the path resolve, mirroring startDownload's shape. The
  // header pairs startDownload computes are skipped on purpose — the document
  // downloads a blob: URL, so no CDN request ever leaves the machine and
  // hotlink headers have nothing to attach to.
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
      // Subdirectory rejected for any reason. Rather than lose the file, retry
      // at the root of the download folder — the same ladder startDownload runs.
      if (!result) {
        result = await save(leaf);
        result.fellBackFrom = folder.sub;
      }
      return Object.assign(result, { absoluteTarget: null, metadata });
    }
    // mode 'move': write at the download root, then relocate to the absolute
    // destination once the file is complete (the engine owns that move).
    result = await save(leaf);
    return Object.assign(result, { absoluteTarget: folder.absolute || null, metadata });
  }

  async startDownload(url, filename, pageUrl = null, absoluteTarget = null, metadata = null, expectedBytes = null) {
    // Whether chrome.downloads was reached at all is the question nobody can answer from
    // the UI: a scrape that found nothing and a download Chrome refused look identical
    // on screen, and only the machine that ran it has the answer.
    logNativeEvent('download-start', { url: redactUrl(url), filename, absoluteTarget: redactUrl(absoluteTarget) });
    // A hotlink-protected URL handed straight to chrome.downloads used to leave
    // with the extension's own referer and no cookie, which is the commonest cause
    // of a stream that plays in the tab returning 403 on disk.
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
      // The retry below fails for the SAME reason as often as not (an illegal
      // filename rejects both shapes), and its error used to replace the
      // original in the logs. Diagnose the first attempt before losing it.
      logNativeEvent('download-retry', {
        reason: error.message,
        filename: String(filename).slice(0, 200)
      });
      // Older runtimes reject the headers member outright; the session rule still
      // carries them, so retrying without it keeps the download alive.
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
        try { combined.cause = error; } catch (ignored) { /* older runtimes */ }
        throw combined;
      }
    }
    try {
      // Wait for it to land so the caller can report the real path. A timeout here only
      // costs the path, not the file. The relocate is deferred to the completion block:
      // the file is remuxed/muxed locally first, so the library receives the finished
      // bytes, never a pre-remux copy (staging policy: write, remux, relocate).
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

  // Chunks are only staging data: once merged they are dead weight. The download record
  // itself must survive, because it is what the dedup check compares against later.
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
    // The departed record's chain slot would linger; ids are UUIDs, so no
    // successor reuses it.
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
    // Whole-library wipe: records and staging together. This is never the right
    // surface for a statistics reset — the records are the dedup anchors, so only
    // user hooks that really mean "forget this library" should reach here.
    if (this.usingMemory) {
      this.memory.downloads.clear();
      this.memory.chunks.clear();
      // M-45: the mirrors are storage.local rows; clearing only memory leaves
      // them to reappear on the next worker life, which is exactly the
      // "rows reappear after a restart" complaint. Wipe them with the library.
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
    // The counters are derived from the records themselves — there is no separate
    // counter store. A statistics reset therefore persists only this marker and
    // excludes everything created before it; deleting the records (the dedup
    // anchors for files already on disk) must stay out of a statistics clear.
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
      // Memory storage is not subject to the disk quota, and swapping releases nothing.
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

      // Only the chunk staging is reclaimable under quota pressure. A completed
      // record is the dedup anchor for a file that already sits on disk; deleting
      // the record would make the next scrape re-download it from scratch.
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

  // Re-queueing an id that is already waiting replaces the old copy. resumeDownload
  // works from a record read out of storage, so without this a resumed task sat in
  // the queue twice: once as the copy just read, once as the stale 'paused' object
  // that nothing could ever start again.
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

// Hosts that publish both manifest forms and are cheaper as HLS. Listed so the
// twin is taken directly instead of spending a request on a probe.
const MPD_TO_M3U8_HOSTS = new Set(['justfor.fans']);

// True for the responses that mean "this URL is stale or refused us", as opposed to
// "this URL is bad". Only the former is worth re-resolving from the page: a 404 or a
// dead host will still be dead, and re-fetching the page for one costs a request.
function isRateLimited(error) {
  const message = String((error && error.message) || error);
  return /\b(?:status:|HTTP)\s*429\b/i.test(message) ||
    /\btoo many requests\b/i.test(message);
}

function isExpiredOrBlocked(error) {
  const message = String((error && error.message) || error);
  // A marked payload failure needs no message archaeology: the throw site already
  // proved the response was not the file (see payloadMismatch).
  if (error && error.blocked === true) {
    return true;
  }
  // 404 is the S3 signature for an expired pre-signed URL: the object is still
  // there, its token is not. It walks the same ladder a 403 does — the page hands
  // out a fresh string — instead of failing outright the way it used to.
  // 429 is handled separately (rate-limit backoff, not re-resolve).
  // A rate-limited signed URL is exactly the one that a fresh page visit
  // will hand out again with a new token — but we should wait for the
  // rate-limit window to expire first.
  return /\b(?:status:|HTTP)\s*(401|403|404|410)\b/i.test(message) ||
    /\b(unauthorized|forbidden|gone)\b/i.test(message);
}

// A 200 that is not the file is the commonest "blocked" shape: the CDN answers an
// HTML login page, a JSON stub or an empty body, often under a video
// content-type. The throw sites mark it, because the R1 ladder (page
// re-harvest, DOM witness, yt-dlp escalation) is the right response and the
// message alone cannot be told apart from a disk or quota failure.
function payloadMismatch(message) {
  const error = new Error(message);
  error.blocked = true;
  error.dropClass = DROP_CLASSES.PAYLOAD_NOT_MEDIA;
  return error;
}

// A blocked/mismatched response is the commonest terminal failure: the site
// answered with an HTML page instead of media. The raw message ("Server
// returned text/html instead of a media segment") is honest but tells the user
// nothing about what to do next; this is the one-liner that does.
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

// The DASH parse: pick the best representation, then enumerate its segment
// URLs plus the init URL. Pure: the input is the manifest text plus the task
// (its live budget). The init segment is NOT yet included in the segment list.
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
        if (!best || bandwidth > best.bandwidth) { best = { bandwidth, attrs, body: repMatch[2] || '' }; container = setText; }
      }
    }
    return best ? { best, container } : null;
  };

  // Prefer the highest-bandwidth video representation; fall back to any
  // representation (some manifests are muxed or lack explicit MIME types).
  const videoResult = collectBestRepresentation(true);
  const result = videoResult || collectBestRepresentation(false);
  if (!result) { throw new Error('No representations found in MPD'); }

  const { best: bestRep, container: repContainer } = result;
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
        // Live manifests carry no mediaPresentationDuration: use the window the
        // manifest offers (timeShiftBufferDepth), else the recording budget.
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
    // Single-file representation: BaseURL is the media itself.
    const url = resolveUrl(repBase, null);
    if (url) { segmentUrls.push(url); }
  }

  return { initUrl, segmentUrls };
}

// Download via the hub: the transport and the authentication gate live in
// lib/hub-client.js. /enqueue is authenticated — without a bearer token the hub
// answers 403, and an unrelated app on the same port answers 404 or 200 HTML.
// Returning null means "no hub", and the queue falls back to a direct download.
// A throw here is worse than a null: startDownload takes its browser and per-host
// slots before calling this, so an escaping error would leak both and leave nobody
// to schedule the rest of the queue. Swallow it and let the fallback lane run.
async function downloadViaHub(downloadTask) {
  try {
    // The onion page-lane relay sets this after the hub lane failed the item
    // without a session: the page lane is the stronger soldier for a
    // session-gated host, so it never goes back to the hub.
    if (downloadTask && downloadTask.hubSkipped === true) {
      return null;
    }
    return (await hubEnqueue(downloadTask)) || null;
  } catch (error) {
    console.warn('Hub enqueue threw, falling back to the browser engine:', error.message);
    return null;
  }
}

class DownloadEngine {
  constructor() {
    this.downloadQueue = new PriorityQueue();
    this.concurrentDownloads = DEFAULT_SETTINGS.concurrentDownloads;
    this.chunkSize = DEFAULT_SETTINGS.chunkSize * 1024 * 1024;
    this.maxRetryAttempts = DEFAULT_SETTINGS.retryAttempts;
    this.activeDownloads = new Map();
    this.hostActive = new Map();
    this.rateLimitedUntil = {};  // host -> timestamp when rate-limit expires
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

  // storage.local held the whole hash index before it moved into this database.
  // Import it once so an upgrade does not forget every file already downloaded —
  // a forgotten hash is a re-download.
  // The shipped yt-dlp template used to carry no id, so everything from that path
  // landed as "Title.mp4", "Title (1).mp4". Anyone still on the old default is
  // moved over; a customised template is left alone.
  async migrateFilenameTemplate() {
    try {
      const stored = await chrome.storage.local.get('filenameTemplate');
      if (stored.filenameTemplate === '%(title)s.%(ext)s') {
        await chrome.storage.local.set({
          filenameTemplate: DEFAULT_SETTINGS.filenameTemplate
        });
      }
    } catch (error) {
      // Keeping the old template only costs the id token.
    }
  }

  // The hub lane used to ship off, so an operator running a hub still had to find
  // the tick. Enabling it is now the safe default (a dead port falls back to the
  // browser engine), so a profile still sitting at the old value is moved once and
  // stamped; after the stamp an explicit opt-out means "off" rather than "untouched"
  // and stays off.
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
      // Leaving the stored value alone only costs the hub being off until ticked.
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
      // Leaving the old key behind only costs the quota it already used.
    }
    console.log(`Migrated ${rows.length} content hashes into the download database`);
  }

  // After a service worker restart, queued/in-flight tasks only exist in
  // IndexedDB. Re-enqueue them so downloads resume instead of sitting at 0%.
  // Idempotent: tasks already queued or active are skipped.
  async recoverPendingDownloads() {
    try {
      const known = new Set([
        ...Array.from(this.activeDownloads.keys()),
        ...this.downloadQueue.items.map(task => task.id)
      ]);

      const downloads = await this.storage.getAllDownloads();

      // yt-dlp rows are host-owned, not chunk-engine work. Re-enqueuing one
      // made the chunk engine fetch the page URL itself, clobber the row with
      // progress from a doomed HTML download, and left it never clearing.
      // After a service-worker restart the job's events are gone for good
      // (nativeJobs is per-worker), so mark such rows failed exactly once —
      // the process may still finish writing to the output folder. Fresh rows
      // are skipped until sendNativeJob has registered the job.
      const recoverable = []; const strandedYtDlp = [];
      for (const record of downloads) {
        // 'awaiting-session' rows persisted before a restart have no in-memory
        // queue left to sit in; resumeAwaitingSessionTasks only scans the live
        // queue, so without re-enqueueing here the row was unreachable until a
        // coincidental capture of the same origin. The dispatch probe re-runs.
        if (!['pending', 'downloading', 'awaiting-session'].includes(record.status)) continue;
        if (record.viaYtDlp || record.jobId) {
          if (!nativeJobs.has(record.jobId) && Date.now() - (record.startTime || 0) > 15000) strandedYtDlp.push(record);
          continue;
        }
        if (!known.has(record.id)) recoverable.push(record);
      }      for (const task of recoverable) {
        // Keep the stored resume point: the chunk store is the source of truth
        // for the actual bytes (the chunk engine re-derives downloadedChunks from
        // it on dispatch), but the stored value is what the popup shows and what
        // the progress writes carry, so resetting it to 0 showed a 45% download
        // as 0% until the engine re-read the store.
        task.status = 'pending';
        // Onion URLs need a live tab for the page session. If the recovered
        // task's tabId is stale (tab closed/navigated), resolve it from the pageUrl.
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
        // Forget the dedup hints so the user can retry these pages: the index
        // counts a stale 'downloading' entry as downloaded.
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
      // Always re-arm: a queue that still holds live items (paused, host-capped,
      // rate-limited, awaiting-session) has no owner once the drain net's
      // setTimeout dies with the worker, and re-enqueuing nothing is no reason
      // to leave it unowned. processQueue is bounded by its own breakers and
      // skips tasks already active, so this is safe to call every wake.
      Promise.resolve(this.processQueue()).catch(() => {});
    } catch (error) {
      console.error('Failed to recover pending downloads:', error);
    }
  }

  async loadSettings() {
    try {      const settings = await chrome.storage.local.get([
        'concurrentDownloads', 'chunkSize', 'retryAttempts', 'sendReferer', 'torProxy'
      ]);      this.concurrentDownloads = coerceNumericSetting(settings.concurrentDownloads, 'concurrentDownloads');
      // Apply Tor-aware concurrency if proxy is set
      if (settings.torProxy) {
        this.concurrentDownloads = torAwareConcurrency(this.concurrentDownloads, null, settings.torProxy);
      }
      this.chunkSize = coerceNumericSetting(settings.chunkSize, 'chunkSize') * 1024 * 1024;
      this.maxRetryAttempts = coerceNumericSetting(settings.retryAttempts, 'retryAttempts');
      sendRefererHeaders = settings.sendReferer !== false;
    } catch (error) {
      console.error('Failed to load download engine settings:', error);
    }
  }

  // `report` lets one caller ask *why* nothing was queued. Returning null covers
  // both "already in the library" and a genuine failure, which is how the popup
  // ended up claiming "already have them" for a request that never reached Chrome.
  async addToQueue(downloadOptions, report) {
    // A urls list built from page URLs is a malformed queue item: whatever hands
    // it here is the producer, and the only record of which one is the stack.
    if (Array.isArray(downloadOptions.urls) &&
        downloadOptions.urls.some(link => looksLikePageUrl(link))) {
      logNativeEvent('queue-anomaly-urls', {
        url: redactUrl(downloadOptions.url),
        urls: downloadOptions.urls.map(redactUrl),
        origin: (new Error().stack || '').split('\n').slice(1, 5).join(' | ')
      });
    }
    // Every path that reaches the queue funnels through here, so unwrapping the
    // RedGifs JSON endpoint at this single entry point is what covers the yt-dlp
    // row, the internal-engine fallback and cards the crawl queued. Resolving it
    // here also means the filename, title and extension are derived from the real
    // CDN file rather than from an API path that has no extension at all.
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
    // sex.com keeps two hosts for one master and only one answers per video; the
    // page names the live one. Probe here, the single funnel, so every caller
    // benefits and the canonical key is built from the URL that will be fetched.
    if (SEXCOM_MASTER_URL.test(downloadOptions.url || '')) {
      downloadOptions = {
        ...downloadOptions,
        url: await sexComReachableMaster(downloadOptions.url, downloadOptions.pageUrl)
      };
    }
    const primaryUrl = downloadOptions.url ||
      (downloadOptions.urls && downloadOptions.urls.length > 0 ? downloadOptions.urls[0] : '');

    // Every download path funnels through here, so this is the one place that can
    // stop the same asset being queued twice — the cause of duplicate rows and of
    // "Title (1).mp4" appearing on disk however many times a page gets scraped.
    const canonicalKey = normalizeMediaUrl(primaryUrl) || primaryUrl;
    const derived = downloadOptions.videoId ? null
      : deriveVideoId(primaryUrl, downloadOptions.pageUrl);
    const videoId = downloadOptions.videoId ||
      (derived ? (derived.fromPage ? `${derived.id}-${shortUrlHash(primaryUrl)}` : derived.id) : null) ||
      shortUrlHash(primaryUrl);
    const assetIdentity = isImageMedia({ url: primaryUrl })
      ? shortUrlHash(canonicalKey)
      // An id taken from a directory rather than the file itself identifies the post,
      // not this asset. Used raw it is one claim per post, so every file after the
      // first in the directory is waved off as already downloaded. Give those a
      // per-URL discriminator; a leaf id (or a query id) already names one file.
      : (derived && derived.fromLeaf === false
        ? `${videoId}-${shortUrlHash(primaryUrl)}`
        : videoId);
    const assetKey = assetRegistryKey(deriveSiteName(downloadOptions.pageUrl || primaryUrl), assetIdentity);

    // A still is not a video. The producer-side kind filter is the first line;
    // this is the worker's own, at the single funnel every path passes through:
    // a task claiming video whose URL is a bare still, with no video/audio type
    // claim from the wire, is a poster, avatar or thumbnail that leaked past a
    // producer. The 2026-12-09 pmvhaven run saved the uploader's avatar as
    // "Tight TikTok Teens vs Sloppy Porn PMV_1" because something upstream
    // stamped kind='video' on a .jpg URL. A wire claim (video/*, audio/*) or a
    // non-video kind outranks the URL: photo-first sites queue stills on purpose.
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

    // A card carries a hover preview beside the real stream, and both reach the
    // queue: the preview from the listing, the stream from the owner page. A
    // preview is a fallback, so drop it whenever the same film (same id in the
    // URL directory) is already queued, running or landed. An explicit click or
    // retry is `force` and keeps its preview.
    const isPreviewUrl = PREVIEW_URL_PATTERN.test(primaryUrl);
    const ownerMediaId = (deriveVideoId(primaryUrl, downloadOptions.pageUrl) || {}).id || null;
    if (isPreviewUrl && !downloadOptions.force) {
      const live = await this.storage.getAllDownloads().catch(() => []);
      const real = live.find((row) => row && !PREVIEW_URL_PATTERN.test(row.url || '') &&
        ['pending', 'downloading', 'complete'].includes(row.status) &&
        (ownerMediaId
          ? (deriveVideoId(row.url, row.pageUrl) || {}).id === ownerMediaId
          : (row.pageUrl && row.pageUrl === downloadOptions.pageUrl)));
      if (real) {
        console.log('Queue skip: preview of an asset already queued', shortKey(canonicalKey));
        logNativeEvent('queue-skip', {
          reason: 'preview-superseded',
          key: shortKey(canonicalKey)
        });
        if (report) {
          report.previewSuperseded = true;
        }
        return null;
      }
    }

    // A page scan drags a site's logos, badges and icons into the queue beside the
    // real media, and the sniffer cannot tell those from album art by container.
    // Only scan-derived callers set `scan`; a row a person clicked, a retry, and
    // anything `force`d stay intact, and the byte floor below catches the rest.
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
          report.junk = keyword;
        }
        return null;
      }
    }

    // A URL that 403'd this session is not re-requested immediately: the retry is
    // either a fresh URL from the re-harvest (force: true) or an expiry marker that
    // cleared. A same-URL retry with no re-harvest between is the pinwheel this
    // guard exists to kill.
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

    // The persistent index is authoritative: it outlives both the download records (which
    // are deleted on success) and in-memory storage (which dies with the event page).
    // v2: identity is checked per URL *and* per site+asset-id, so tokenised
    // re-queues of a file that already landed are waved off, not uniquified.
    const recent = await getRecentDownloadKeys();
    const indexHit = recent[canonicalKey] || (assetKey ? recent[assetKey] : null) || null;
    // `force` is for a caller that holds a genuinely different URL for an asset
    // that is already known — resolving a page to its stream, where both share
    // the page's video id and would otherwise dedupe into nothing.
    if (downloadOptions.force && indexHit) {
      // The caller holds a fresh intent for an asset the index already claims. The bypass
      // is logged because it re-queues work the path below would have waved off silently.
      logNativeEvent('queue-force', {
        key: shortKey(canonicalKey),
        status: indexHit.status || null
      });
    }
    if (!downloadOptions.force && indexHit) {
      if (await indexEntryIsStale(indexHit)) {
        // The index claimed the asset; the file or the work disagreed. Drop the
        // claim so the fresh download can rewrite it with a real path and size.
        console.log('Queue dedup: index claim is stale, re-queueing', shortKey(canonicalKey), indexHit.status);
        if (indexHit.unbackedClaim) {
          // The claim was rejected for what it could not prove (no artifact named, or
          // an artifact too small to be the film), not for a fact about the library.
          // Re-mark it with its own status/path plus escalatedAt so a second sighting
          // is trusted: one re-queue per claim, not one per visit.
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
      } else {
        console.log('Queue dedup: already downloaded', shortKey(canonicalKey));
        // The popup now says "already in library" on this path, so the host log needs the
        // matching line: without it a click that queued nothing leaves no trace at all.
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
      // A worker that died mid-download leaves a `pending`/`downloading` row
      // forever. The old check waved every later attempt off as "already in
      // library" — the popup read "24 detected, no downloads started". An
      // unfinished row with no live worker is stale, not a dedup hit: retire it
      // so the fresh request can actually run.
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
      const duplicate = current.find(record => record &&
        (record.canonicalKey === canonicalKey || (assetKey && record.assetKey === assetKey)) &&
        ['pending', 'downloading', 'complete'].includes(record.status));
      if (duplicate) {
        console.log('Queue dedup: already have', shortKey(canonicalKey), '(', duplicate.status, ')');
        logNativeEvent('queue-dedup', {
          reason: 'record',
          key: shortKey(canonicalKey),
          status: duplicate.status,
          id: duplicate.id
        });
        noteRunDedup(downloadOptions.pageUrl || null);
        // The id is returned so callers can point at the live record, but it is not
        // new work: the popup must not count it as queued.
        if (report) { report.deduped = 'record'; }
        return duplicate.id;
      }
    } catch (error) {
      console.warn('Queue dedup check failed; queueing anyway:', error.message);
    }

    const downloadId = await this.storage.createDownload();
    // Compose the title once so downstream filename builders get the final name.
    // The user's template takes priority; auto-feed duplicates can add an asset suffix.
    const naming = await chrome.storage.local.get(['namingTemplate', 'smartNamingRules']);
    // VDH's smartnaming.toml, in our store: a JSON array of
    // {url, template, max_length, directory, selector}. Unset means no rules,
    // which is byte-for-byte the old naming path.
    naming.smartRules = smartRulesFromConfig(naming.smartNamingRules);
    // A gallery hands 100 assets the page's one title and no per-item id, so a
    // title-only name makes every one of them the same filename and the browser
    // resolves the collision with "(1)".."(100)". The asset registry key already
    // distinguishes them; surfacing it as the suffix is what makes the name unique
    // at the source instead of 100 files deep in the browser's renaming.
    const needsAssetSuffix = downloadOptions.uniqueSuffix === true ||
      galleryAssetNeedsSuffix(downloadOptions, canonicalKey, assetKey);

    // The enrichment sweep: ONE entry carrying every metadata source the
    // naming cascade reads — the DOM's own sources (figure caption, JSON-LD,
    // __NEXT_DATA__, alt), the response header's filename, and the shared tab
    // title as the indexed last resort. The active tab title is never a shared
    // fallback except as the indexed page-title tier.
    const metadata = downloadOptions.metadata || {};
    const enriched = {
      figcaption: metadata.figcaption || null, figure: metadata.figure || null,
      alt: metadata.alt || null, ariaLabel: metadata.ariaLabel || null,
      datasetName: metadata.datasetName || null, jsonLdName: metadata.jsonLdName || null,
      nextDataAlt: metadata.nextDataAlt || null,
      contentDispositionName: downloadOptions.contentDispositionName || metadata.contentDispositionName || null,
      pageTitle: downloadOptions.sharedFallbackTitle || null,
      title: downloadOptions.title || null,
      contentType: downloadOptions.mimeType || metadata.contentType || null
    };
    // The observed content-type is the one authority the queue-time name cannot
    // trust before the bytes land; the URL guess is the pre-download placeholder.
    const observedExt = extensionFromContentType(enriched.contentType);
    const urlExt = deriveExtension(downloadOptions.filename || primaryUrl) || 'mp4';
    const composed = buildDownloadFilename({
      template: naming.namingTemplate,
      smartRules: naming.smartRules || null,
      selector: downloadOptions.selectorText || null,
      title: downloadOptions.title,
      id: videoId,
      // The URL is what the shared-directory check reads: without it an id
      // that names a directory two levels up (a JustFor.Fans album postkey)
      // is invisible, and every photo in the album collapses onto one name.
      url: primaryUrl,
      // Rule matching is by the page's host, not the CDN host: the operator
      // writes a rule for justthegays.tv, not for cdn.gff.network.
      pageUrl: downloadOptions.pageUrl || null,
      uniqueSuffix: needsAssetSuffix,
      site: deriveSiteName(downloadOptions.pageUrl || primaryUrl),
      ext: observedExt || urlExt,
      quality: downloadOptions.quality,
      page: downloadOptions.pageUrl,
      fallback: filenameFromUrl(primaryUrl),
      sources: enriched,
      index: Number.isFinite(downloadOptions.index) ? downloadOptions.index : 0
    });
    // Arm the per-host Referer rule for the asset's host before any lane runs:
    // the rule is scoped by the owning tab and the referencing page, so a later
    // download (any method) runs with the host's Referer already in place.
    await armHostRuleForTask(downloadOptions);
    const downloadTask = {
      id: downloadId,
      url: primaryUrl,
      urls: downloadOptions.urls || null,
      filename: downloadOptions.filename || filenameFromUrl(primaryUrl),
      kind: downloadOptions.kind || null,
      claimedBytes: Number(downloadOptions.size) || null,
      title: composed,
      videoId,
      canonicalKey,
      assetKey,
      // Scraped metadata travels with the record so the library (and any later
      // export) knows what the file is, not just where it came from.
      site: downloadOptions.site || deriveSiteName(downloadOptions.pageUrl || primaryUrl),
      tags: Array.isArray(downloadOptions.tags) && downloadOptions.tags.length > 0
        ? downloadOptions.tags.slice(0, 20)
        : null,
      // The enriched entry rides with the record: the library can read the
      // figure caption, JSON-LD name and Content-Disposition filename, and
      // the naming cascade can re-derive the title if the record is read later.
      metadata: metadata && Object.keys(metadata).length > 0 ? metadata : null,
      contentDispositionName: enriched.contentDispositionName || null,
      index: Number.isFinite(downloadOptions.index) ? downloadOptions.index : null,
      pageUrl: downloadOptions.pageUrl || null,
      tabId: Number.isFinite(downloadOptions.tabId) ? downloadOptions.tabId : null,
      // Set by the onion page-lane relay: this row must not re-enter the hub.
      hubSkipped: downloadOptions.hubSkipped === true,
      // Requested by the Bypass row action: spend the page's own session
      // (history tap, HTML sweep, cookie re-harvest) before the plain fetch.
      bypass: downloadOptions.bypass === true,
      // VDH-shape output choices: a target container (mp4/mkv/webm) the file is
      // converted into after it lands, and extractAudio to pull the track to MP3.
      // Both are post-landing ffmpeg work through the native host.
      targetFormat: downloadOptions.targetFormat || null,
      extractAudio: downloadOptions.extractAudio === true,
      thumbnail: downloadOptions.thumbnail || null,
      priority: downloadOptions.priority || 0,
      scan: downloadOptions.scan === true,
      // Provenance: 'widepipe' marks a pipe acquisition in the library; the
      // pre-acquired key map rides in memory only (a resume re-acquires).
      source: downloadOptions.fromSurface || null,
      widepipeTarget: downloadOptions.widepipeTarget || null,
      drmKeys: downloadOptions.drmKeys instanceof Map ? downloadOptions.drmKeys : null,
      status: 'pending',
      startTime: Date.now(),
      retryCount: 0
    };

    await this.storage.updateDownload(downloadId, downloadTask);
    await rememberDownloadKey(canonicalKey, 'pending');
    if (assetKey) {
      await rememberDownloadKey(assetKey, 'pending');
    }
    this.downloadQueue.enqueue(downloadTask);
    noteRunQueued(downloadTask.pageUrl);
    // Per-item ledger: from here the item is in-flight, not render-side. Without
    // this line a queued item still reads 'rendered' and a stalled queue would
    // look like a page nobody pursued.
    funnelItem(downloadTask.pageUrl, { url: downloadTask.url, key: canonicalKey || downloadTask.url, kind: downloadTask.kind }, 'queued', null);
    // The real stream can arrive after its preview (listing card first, owner
    // page second). Retire any preview of the same film that has not started;
    // one already running is a second of small bytes and finishes on its own.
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
          skipReason: 'preview-superseded'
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
    // slotHeld marks tasks that took a per-host slot in processQueue; direct callers
    // (tests, recovery) own no slot and must not decrement a counter they never took.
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

  // M-20: the window's expiry is the only event that un-blocks a 429'd host,
  // so the backoff schedules the pass that re-dispatches the host's rows.
  // Without the timer the rows wait on unrelated traffic, and a quiet install
  // strands them past the window.
  backOffHost(host, retryAfterMs) {
    this.rateLimitedUntil[host] = Date.now() + retryAfterMs;
    console.log(`Rate-limited by ${host}, backing off ${retryAfterMs}ms`);
    setTimeout(() => {
      Promise.resolve(this.processQueue()).catch(() => {});
    }, retryAfterMs + 50);
  }

  async processQueue() {
    // Bounded by the queue length at entry: a paused task is put straight back, and
    // an all-paused queue must not spin in here forever.
    // Counted so the drain net below can tell a queue that keeps spinning with
    // nobody making progress from one that is genuinely dispatching.
    let dispatched = 0;
    // M-20: a re-enqueue for host capacity, rate-limit or a parked session is
    // not progress, and the old pass counter charged it anyway — a host-blocked
    // queue spent its whole pass budget standing still and returned without
    // dispatching. Budget is now dispatches plus queue-shrink events, with an
    // idle-round breaker so a fully blocked queue ends the pass instead of
    // spinning through it.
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
      // A second dispatch of an owned id would double-count the host slot and
      // race two writers into one file.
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
        // The browser's own per-origin cap is not the thing to rely on; a host at
        // capacity waits for a slot instead of queueing inside the browser.
        this.downloadQueue.enqueue(downloadTask);
        idle++;
        continue;
      }
      // Rate-limit backoff: if this host was recently 429'd, wait until the
      // window expires before dispatching again.
      if (this.rateLimitedUntil && this.rateLimitedUntil[host] &&
          Date.now() < this.rateLimitedUntil[host]) {
        this.downloadQueue.enqueue(downloadTask);
        idle++;
        continue;
      }
      // R4: a session-gated host is probed before dispatch. A dead session
      // queues the job with 'awaiting-session' instead of 403-spamming the
      // asset; the resume path (a capture that succeeds) picks it back up.
      // A signed URL carries its own expiry — boyfriendtv's `key=<token>,end=<epoch>/`
      // path form, phncdn's `?validto=<epoch>` query form. Past that instant every
      // request answers 403, session alive or not, so the probe's 403 is the LINK's
      // death certificate, not the session's: parking those re-probes the dead
      // string every drain pass (the 2026-12-09 boyfriendtv flood — 5,511 HEADs in
      // 70 minutes, fifteen rows at 0% for hours, not one named outcome). An
      // expired URL is dispatched once — the ladder below the 403 path re-harvests
      // a fresh URL when the session is alive — and marked, so a dead session parks
      // the row once, named, instead of pinwheeling.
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
          // Fall through to dispatch: the ladder is the link's recovery path.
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
          // Persist the state so the popup (which reads the records) shows it.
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

    // Hub jobs return without a worker, so a queue holding work and making no
    // dispatch has no owner to re-arm it. The catch-up timers are the net: one
    // pending prod, one stall log, a bounded total for a paused backlog.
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
          // M-132: past the stall cap, keep a slow re-arm instead of stopping
          // outright — a host-capped queue with no completions must not stall
          // for good once a slot frees elsewhere.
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

  async startDownload(downloadTask) {
    this.activeDownloads.set(downloadTask.id, downloadTask);

    // An onion host's session lives in its tab. Resolve it before the hub's
    // cookie sweep and the page lane's fetch, so a row queued from a scan or a
    // crawl card rides the session without the operator reopening the page.
    if (isOnionUrl(downloadTask.url) && !Number.isFinite(downloadTask.tabId)) {
      const onionTabId = await tabIdForPageUrl(downloadTask.pageUrl || downloadTask.url).catch(() => null);
      if (onionTabId !== null) {
        downloadTask.tabId = onionTabId;
        await this.updateDownloadIgnoreMissing(downloadTask.id, { tabId: onionTabId });
      }
    }

    // Try the hub first: it can route through Tor and use yt-dlp/ffmpeg.
    const hubResult = await downloadViaHub(downloadTask);
    if (hubResult) {
      // The direct lane emits these after the hub branch returns; a hub job is
      // dispatched work all the same, so the funnel says so at the same stage.
      funnelStage(downloadTask.pageUrl, 'dispatched', 1);
      funnelItem(downloadTask.pageUrl, { url: downloadTask.url, key: downloadTask.canonicalKey || downloadTask.url, kind: downloadTask.kind }, 'dispatched', null);
      // Hub accepted the job � update status and return. The hub will
      // download the file and we'll get notified via events.
      downloadTask.status = 'hub-queued';
      downloadTask.hubJobId = hubResult.jobId;
      // The hub took the job: the badge counts it while it runs.
      noteHubJobAccepted();
      await this.updateDownloadIgnoreMissing(downloadTask.id, {
        status: 'hub-queued',
        hubJobId: hubResult.jobId
      });
      safeSendMessage({
        action: 'downloadHubQueued',
        downloadId: downloadTask.id,
        hubJobId: hubResult.jobId
      });
      // The hub does the fetching, so no browser worker will ever settle this
      // task: we own both a browser slot (claimed at the top of startDownload)
      // and, when dispatched from processQueue, a per-host slot. Releasing here
      // is what lets the next queued item start; leaving either counter behind
      // would freeze the queue at 'hub-queued' forever, with no finally block
      // reached on this path to clean up after us.
      this.releaseDispatchSlots(downloadTask);
      Promise.resolve(this.processQueue()).catch(() => {});
      return true;
    }
    // Funnel: the dispatch stage. The per-item ledger lines up with the popup's render record.
    const dispatchUrl = downloadTask.url || downloadTask.canonicalKey;
    funnelStage(downloadTask.pageUrl, 'dispatched', 1); funnelItem(downloadTask.pageUrl, { url: dispatchUrl, key: normalizeMediaUrl(dispatchUrl) || dispatchUrl, kind: downloadTask.kind }, 'dispatched', null);

    try {
      downloadTask.status = 'downloading';
      await this.updateDownloadIgnoreMissing(downloadTask.id, { status: 'downloading' });

      // The plan says which method this task should use; the dispatcher picks
      // the helper that matches. No URL shape is decided here.
      const plan = planDownload({ url: downloadTask.url, urls: downloadTask.urls });
      const planEntry = plan[0];
      if (!planEntry) {
        // Nothing survived the exclude list: fail loudly rather than silently
        // picking a method.
        throw new Error('no download method available for this task');
      }
      let finished;
      finished = await runDownloadByMethod(this, planEntry, downloadTask);

      if (!finished) {
        this.activeDownloads.delete(downloadTask.id);
        return;
      }

      downloadTask.downloadTime = Date.now() - downloadTask.startTime;
      // The completion claim moves to after the merge: claiming 'complete' before
      // the bytes land on disk turned every merge failure (worker death, quota, a
      // dropped object-URL read) into a ghost "already in library" that waved off
      // every later retry while no file existed.
      this.activeDownloads.delete(downloadTask.id);

      const mergeSetting = await chrome.storage.local.get('autoMergeChunks');
      let mergeFailure = null;
      let videoMerged = false;
      if (mergeSetting.autoMergeChunks !== false) {
        try {
          const hasAudioTrack = (downloadTask.audioSegmentCount || 0) > 0;
          // A direct download already landed via chrome.downloads: there is no
          // chunk store to merge, so the merge is a no-op and the path the
          // direct path reported is the finished file.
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
            // Parity plan Phase 3: the hub took the stream units disk-direct.
            // The worker's staged chunks are wreckage now; the row re-queues as
            // hub-served and startDownload's finally releases the slots.
            await this.storage.deleteChunks(downloadTask.id);
            downloadTask.status = 'queued';
            await this.updateDownloadIgnoreMissing(downloadTask.id, {
              status: 'queued',
              savedPath: null,
              hubHandoffItem: merged.itemId || null,
            });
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
          // Keep the download record (it is the dedup anchor), drop only the chunk data.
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
          // Remux any MPEG-TS output to MP4 via the native ffmpeg host.
          // Covers HLS TS streams and direct single-file .ts downloads. ffmpeg here only
          // touches local files, so this is safe in the Tor build too.
          } else if (savedPath && audioSavedPath) {
            // The stream carried separate video/audio renditions: mux both tracks into
            // one MP4 instead of saving a video-only file (the old silent-HLS defect).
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
            // What the bytes are decides whether ffmpeg is the right instrument.
            // A capture that is already MP4, or a fragmented MP4 segment whose
            // init segment was never in the stream, cannot be remuxed by anyone:
            // ffmpeg's "trun track id unknown, no tfhd was found" was a true
            // statement about the file, not a broken remux.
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
                // The file is kept whatever ffmpeg said; the note says why it was
                // not converted, so the row does not read as a silent failure.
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
        // The large-file/object-URL failure is the same class the chunk-fetch
        // path hands to yt-dlp: the internal lanes ran out of room. The page is
        // what yt-dlp can extract (it has extractors for pages, not one signed
        // string), so hand it over instead of going red. Only the video merge
        // failure escalates: the audio merge failure means the video already
        // landed, and yt-dlp would re-download it. Other failures — quota,
        // disk, the file not landing — stay loud: yt-dlp would hit the same
        // quota/disk error or re-download a file that may already be arriving
        // in chrome://downloads.
        const isLargeFileFailure = /^File is too large for data-URL download/i.test(String(mergeFailure && mergeFailure.message || ''));
        if (!videoMerged && isLargeFileFailure && await escalateToYtDlp(downloadTask, mergeFailure.message)) {
          return;
        }
        // The chunks are still in the store; what matters is that the index does
        // not claim the asset, or every later click is waved off as downloaded
        // with no file on disk.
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
      // The file is final here (post-remux/mux): give it the record the host
      // writes for moved files, so the library does not hold an opaque blob.
      writeDownloadSidecar(downloadTask);
      await this.updateDownloadIgnoreMissing(downloadTask.id, {
        status: 'complete',
        downloadTime: downloadTask.downloadTime
      });
      await rememberDownloadKey(downloadTask.canonicalKey, 'complete');
      if (downloadTask.assetKey) {
        await rememberDownloadKey(downloadTask.assetKey, 'complete');
      }
      // A completed file from a flagged page is still a preview when it is far
      // shorter than the page claimed. Record it, so "why is it 90 seconds?"
      // is answered in the ledger instead of guessed at.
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
            console.log('Uploaded to Google Drive:', result.url);
          } else {
            console.error('Google Drive upload failed:', result.error);
          }
        }
      } catch (error) {
        console.error('Remote save failed:', error);
      }

      // VDH-shape output: a chosen container or audio-to-MP3 is applied to the
      // file once it is final (after merge/remux/mux), then the record and the
      // library relocation see the converted bytes, not the source.
      if (downloadTask.savedPath && (downloadTask.extractAudio || downloadTask.targetFormat)) {
        const converted = await this.applyOutputConversion(downloadTask, downloadTask.savedPath);
        if (converted && converted !== downloadTask.savedPath) {
          downloadTask.savedPath = converted;
          await this.updateDownloadIgnoreMissing(downloadTask.id, { savedPath: converted });
          safeSendMessage({ action: 'downloadComplete', downloadId: downloadTask.id, savedPath: converted });
        }
      }

      await this.downloadSidecarAssets(downloadTask);

      // The staging policy's third step: relocate the finished bytes to the
      // library target. Deferred from startDownload so the share receives the
      // remuxed/muxed file, never a pre-remux copy. No library target configured
      // means this is a no-op and the file stays in the browser folder.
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

      // The index stops being a promise and becomes a receipt: the path the bytes
      // actually landed at plus their size, so a later wave-off can be checked
      // against the file on the share instead of against a key alone. This is the
      // point where savedPath is final - after merge, GIF conversion and mux.
      const artifactMeta = {
        size: downloadTask.totalSize || null,
        path: downloadTask.savedPath || null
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
      // A signed media URL is a few minutes from expiry the moment it is sniffed, so
      // a task that waited behind the queue reaches the CDN after its token died. The
      // page hands out a fresh one, and re-queueing from the page is the only repair:
      // retrying the same string fails the same way. (13 of the logged failures on
      // this install were exactly this 403.)
      let terminalReason = error.message;
      // 429 is rate-limit, not expiry: back off and retry later, don't re-resolve.
      if (isRateLimited(error)) {
        const host = hostFor(downloadTask.url);
        if (host) {
          this.backOffHost(host, error.retryAfterMs || 5000);
        }
        // Re-queue for later retry
        downloadTask.status = 'queued';
        this.downloadQueue.enqueue(downloadTask);
        return;
      }
      if (isExpiredOrBlocked(error) && downloadTask.pageUrl) {
        // M-23: 401/403/410 on a session-gated host is the session's death
        // certificate, not the link's. The file fetch already re-harvested the
        // jar once; walking the R1 ladder (page re-resolve, DOM witness, yt-dlp)
        // against a dead jar is four more requests with the same credentials.
        // Park like the dispatch gate does and let a successful capture resume
        // the row. Non-gated 403s (hotlink, signature churn) keep the full
        // ladder — yt-dlp is the honest last resort there.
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
        // The canonical URL that 403'd is remembered: the next selection of it is
        // waved off with the drop class, and the retry is either a fresh URL from
        // the re-harvest or an expiry marker that cleared — never an immediate
        // re-request of the same string (the 4x pinwheel).
        const canonicalKey = downloadTask.canonicalKey || normalizeMediaUrl(downloadTask.url) || downloadTask.url;
        // The engine is armed for the host: the Referer was injected and the
        // request still 403'd — that is 'referer-defeated', not a bare 403.
        const host = hostFor(downloadTask.url);
        const engineArmed = Boolean(host && hostRefererRules.has(host));
        noteFailureMemory(canonicalKey, error.dropClass
          || (engineArmed ? DROP_CLASSES.REFERER_DEFEATED : blockedReasonFor(error)), downloadTask.pageUrl);
        // 1. Page-lane fetch: the R1 re-harvest (the strongest soldier).
        if (!pageReScrapeExhausted(downloadTask.pageUrl) && !downloadTask.resolvedFromPage) {
          if (await this.retryViaPageResolution(downloadTask, downloadTask.pageUrl)) {
            notePageReScrape(downloadTask.pageUrl);
            console.log('Expired or blocked link: re-resolved from the page and re-queued', redactUrl(url));
            return;
          }
        }
        // 2. DOM-witness re-load: the browser performs the load with its own
        // headers and posture — the one lane nothing fingerprints. A dead link
        // fails the browser too; a live link loads. The witness is the gate that
        // distinguishes the two before the terminal verdict.
        const tabId = Number.isFinite(downloadTask.tabId) ? downloadTask.tabId : null;
        if (tabId !== null && engineArmed && !pageReScrapeExhausted(downloadTask.pageUrl)) {
          const witness = await this.domWitnessReload(tabId, downloadTask.url).catch(() => null);
          if (witness && witness.ok) {
            // The browser loaded the URL — the link is alive. Re-queue it,
            // forcing past the failure-memory marker (the bytes are provably
            // reachable).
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
        // 3. The external instrument. The internal lanes have now tried the same
        // string, a fresh URL from the page, and the browser's own load. yt-dlp
        // runs on its own transport with its own extractor, so it is the honest
        // last attempt — and it is what every message here used to tell the user
        // to go do by hand.
        if (await escalateToYtDlp(downloadTask, error.message)) {
          return;
        }
        // 4. Only then terminal-fail.
        terminalReason = error.dropClass
          || (pageReScrapeExhausted(downloadTask.pageUrl) ? DROP_CLASSES.UNRECOVERABLE_403 : 'expired');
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
      // A failure is not a download: drop it from the index so the next attempt retries
      // instead of being waved off as already-downloaded.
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
      // One call owns all the slot bookkeeping: it clears activeDownloads and,
      // only for tasks processQueue actually dispatched, decrements the host
      // counter (the direct test and recovery callers never took one).
      this.releaseDispatchSlots(downloadTask);
      Promise.resolve(this.processQueue()).catch(() => {});
    }
  }

  async remuxDownloadedFile(chromeDownloadId, knownPath, container) {
    const settings = await chrome.storage.local.get('remuxToMp4');
    if (settings.remuxToMp4 === false) {
      return;
    }
    // Belt and braces: the caller already asked remuxPlan, but this method is also
    // reachable on its own and must never spend a minute of ffmpeg on a fragment.
    if (container === 'mp4' || container === 'mp4-fragment' || container === 'matroska') {
      return;
    }

    // The path is already resolved after the merge, so polling is only a fallback for
    // callers that do not have it.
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
          // The host already read ffmpeg's stderr and knows this is not a remux
          // problem: the file cannot be opened at all. Say that, in those words.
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

  // HLS masters with an EXT-X-MEDIA audio rendition stage video and audio as two
  // merged TS files; the native host muxes them into one MP4. A failed mux keeps
  // the video-only file and logs why — it no longer pretends the sound arrived.
  async muxAudioTrack(chromeDownloadId, videoPath, audioPath) {
    if (!videoPath || !audioPath) {
      return videoPath;
    }
    const settings = await chrome.storage.local.get('remuxToMp4');
    if (settings.remuxToMp4 === false) {
      console.warn('Mux skipped: remuxToMp4 is off; audio stays a separate .audio.ts file');
      return videoPath;
    }

    // ffmpeg must never write over one of its own inputs: `-y` truncates the
    // output before the demuxer has finished reading it, and the failure path in
    // the host unlinks the output — which for an fMP4 stream *was* the video.
    // fMP4/fCMAF HLS stages its video as `.mp4`, so the `.ts` → `.mp4` replace
    // above was a no-op and the mux destroyed the file it was merging.
    const replaced = videoPath.replace(/\.(ts|m2ts)$/i, '.mp4');
    let outputPath = (replaced === videoPath || replaced === audioPath)
      ? `${videoPath.replace(/\.[^./\\]*$/, '')}.muxed.mp4`
      : replaced;
    // The naive `.ts`->`.mp4` rewrite can name a DIFFERENT task's finished file
    // (two videos whose stems agree): ffmpeg runs with -y and would destroy an
    // unrelated library file silently. Verify, and disambiguate by id if taken.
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

  // VDH-shape post-landing conversion: re-wrap the saved file into a chosen
  // container, or pull its audio track out to MP3. Best-effort — a conversion
  // failure keeps the original file and records why, it never fails the task.
  // The Tor/Gecko build has no ffmpeg (it would leave the circuit), so a native
  // rejection there is expected and silently kept as the source.
  async applyOutputConversion(downloadTask, savedPath, _noteField) {
    if (!savedPath) {
      return savedPath;
    }
    // extractAudio wins: it produces a new .mp3 and replaces the file.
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
          return savedPath;
        }
        console.warn('Audio extraction failed; original kept:', (response && response.error) || 'no response');
        return savedPath;
      } catch (error) {
        console.warn('Audio extraction unavailable (native host); original kept:', error.message);
        return savedPath;
      }
    }

    const format = downloadTask.targetFormat;
    if (!format || format === 'source') {
      return savedPath;
    }
    // Already in the wanted container: nothing to spend ffmpeg on.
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
      return savedPath;
    } catch (error) {
      console.warn(`Conversion to ${format} unavailable (native host); original kept:`, error.message);
      return savedPath;
    }
  }

  // Sidecar downloads: the thumbnail and the best subtitle track, saved beside the
  // main file. They never fail the task — a missing thumbnail or a broken subtitle
  // URL is a console.warn, not a failed download.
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

  async fetchArrayBufferWithRetry(url, attempts, range, pageUrl, onBytes) {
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
        // A marked payload mismatch is deterministic -- the same dead URL answers
        // the same HTML page every time. Retrying just burns 1-3s per attempt and
        // delays the recovery ladder; bail out so the ladder runs on the same error.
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

  // One range-read, three verdicts. The old two-way probe called every leading
  // '<' an image, so a hotlink login page retired the asset as "image under a
  // video name" — a silent skip that never reached the recovery ladder. That is
  // the "non-media body / use yt-dlp" failure in the field logs.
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
    // Markup or JSON under a media URL is a blocked/expired/hotlink response,
    // not a file. Mark it so the R1 ladder runs instead of writing junk.
    if (this.isMarkupHead(b) || this.isJsonHead(b)) {
      return 'markup';
    }
    return 'media';
  }

  // Magic-byte classifiers live in lib/content-signatures.js (inlined into
  // this bundle); the delegates keep the engine's call sites and tests.
  isRealImageHead(b) { return looksLikeImageHead(b); }

  isSvgHead(b) { return looksLikeSvgHead(b); }

  isJsonHead(b) { return looksLikeJsonHead(b); }

  async isImageByMagic(url, pageUrl, downloadTask) {
    return (await this.classifyPayloadByMagic(url, pageUrl, downloadTask)) === 'image';
  }

  isMarkupHead(b) { return looksLikeMarkupHead(b); }

  async runHttpDownload(downloadTask) {
    // The Bypass action: a plain fetch of this URL already failed once, so
    // spend the page's own session first — re-harvest its resource history,
    // sweep its HTML, re-read the cookie jar — and re-queue whatever media it
    // names. The page is the stronger soldier against a hotlink or login gate.
    if (downloadTask.bypass && !downloadTask.bypassTried) {
      downloadTask.bypassTried = true;
      if (downloadTask.pageUrl) {
        await captureSiteAuth(downloadTask.url, downloadTask.pageUrl).catch(() => {});
        if (await this.retryViaPageResolution(downloadTask, downloadTask.pageUrl)) {
          return false;
        }
      }
    }
    // A manifest can reach this lane when the enqueue classified it by page
    // kind rather than by URL. Parsing it is the difference between saving a
    // playlist as a video and downloading the stream it names.
    if (!downloadTask.manifestRouted && isHlsUrl(downloadTask.url)) {
      downloadTask.manifestRouted = true;
      return this.runHlsDownload(downloadTask);
    }
    if (!downloadTask.manifestRouted && isDashUrl(downloadTask.url)) {
      downloadTask.manifestRouted = true;
      return this.runDashDownload(downloadTask);
    }
    // A preview-only queue (a listing hands out hover trailers, since it never
    // starts a player) would save eight-second cuts. The preview URL names its
    // owner page, so resolve to the film's own media once before the bytes.
    if (PREVIEW_URL_PATTERN.test(downloadTask.url) && !downloadTask.ownerPageTried) {
      downloadTask.ownerPageTried = true;
      const owner = previewOwnerUrl(downloadTask.url, downloadTask.pageUrl);
      if (owner && owner !== downloadTask.pageUrl) {
        // Spend ownerPageTried, not the general resolvedFromPage one-shot: a
        // failed owner-page attempt used to lock the later non-media recovery
        // out of the ladder, collapsing the task straight to 'throw' with the
        // ladder's strongest remaining rung unused.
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
    // A 401/403/410 is the session's death certificate, not the link's: re-harvest
    // the live jar before declaring the URL dead, or an expired cookie turns a
    // perfectly good link into a hard failure.
    if (fileInfo.status === 401 || fileInfo.status === 403 || fileInfo.status === 410) {
      try {
        await captureSiteAuth(downloadTask.url, downloadTask.pageUrl);
      } catch (error) {
        // Best effort: the live jar may be empty, in which case the retry
        // simply answers the same status and the caller sees the real reason.
      }
      fileInfo = await this.getFileMetadata(downloadTask.url, downloadTask);
    }
    // Say what actually went wrong: an expired or re-hosted signed link answers
    // 403 with an XML body, which otherwise reads as a content-type complaint.
    if (fileInfo.status >= 400) {
      throw new Error(
        `HTTP ${fileInfo.status} for ${downloadTask.url.slice(0, 80)} — ` +
        'the link is expired, signed for a different host, or hotlink-blocked'
      );
    }
    if (!isMediaContentType(fileInfo.contentType)) {
      // A page or manifest was queued as if it were the file. Read it and queue
      // what it points at instead of failing: this is how a scraped post URL, a
      // site.webmanifest or an .html permalink becomes a video.
      //
      // A stream *endpoint* (…/stream/mpy) answers HTML to anything that is not
      // the player, so the owning page is what gets re-read — re-reading the
      // endpoint just fetches this wrapper again. Only when the page names
      // nothing does the wrapper's own markup get a look, because some carry the
      // file in a meta refresh or a hidden <source>.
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
      // Content type says HTML but the payload might still be real media — some
      // servers lie about the content type or wrap the media in a meta refresh.
      // Check the magic bytes before giving up.
      const verdict = await this.classifyPayloadByMagic(
        downloadTask.url, downloadTask.pageUrl, downloadTask);
      if (verdict === 'media' || verdict === 'image' || verdict === 'unknown') {
        // The payload is real media (or we can't tell); proceed with the download.
        console.log('Non-media content type but payload looks like media; downloading anyway:', redactUrl(downloadTask.url).slice(0, 80));
      } else {
        // The page says HTML and nothing in it resolved to media: yt-dlp's page
        // extractors are the last instrument before refusing. A page URL queued
        // as media (the pmvhaven shape) is exactly what they are for.
        if (await escalateToYtDlp(downloadTask, 'page-as-media')) {
          return false;
        }
        throw new Error(
          `Refusing to save non-media response (${(fileInfo.contentType || 'unknown').split(';')[0].trim()}) ` +
          'for ' + downloadTask.url.slice(0, 80)
        );
      }
    }
    // A manifest served from a URL with no .mpd suffix (justfor.fans/blurred/
    // <token>) is a DASH stream, not a file to save: parse it and pull the
    // representations. A lying content type falls back to the plain path.
    if (/application\/dash\+xml/i.test(fileInfo.contentType || '')) {
      try {
        return await this.runDashDownload(downloadTask);
      } catch (error) {
        console.warn('DASH parse failed, saving the manifest as a file:', error.message);
      }
    }

    downloadTask.totalSize = fileInfo.size;
    downloadTask.supportsRange = fileInfo.supportsRange;

    // The extension is taken from the original URL, which for tokenised media
    // often has none, so fall back to the content type and finally to .mp4.
    const urlExtension = (String(downloadTask.filename).match(/\.[a-z0-9]{1,5}$/i) || [''])[0];
    let finalName = ensureMediaExtension(
      pickBaseFilename(downloadTask.filename, downloadTask.title, downloadTask.pageUrl) + urlExtension,
      fileInfo.contentType
    );
    if (!KNOWN_MEDIA_EXTENSIONS.test(finalName) && !IMAGE_MEDIA_EXTENSIONS.test(finalName)) {
      finalName += '.mp4';
    }
    downloadTask.filename = finalName;

    // The bytes themselves have the final say — and the verdict has three
    // outcomes, not two. An image under a video name is preview spam (skip);
    // an HTML/JSON body is a blocked or expired link (payload mismatch, which
    // walks the re-harvest -> DOM witness -> yt-dlp ladder); real media proceeds.
    // Collapsing the second into the first is what made hotlink-gated videos
    // read as a silent "skipped" row with no reason.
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
        // Drop the queue-time claim instead of writing a 'skipped' one. This is
        // a verdict on the bytes of this response, not proof the library holds
        // the asset; a claim here makes the skip permanent, and a misread magic
        // header would retire a real file for the life of the index.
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

    // Mirror case of the block above: the name says image, and the probe says light.
    // Only the scan-derived queue is held to this floor, and a server that hides
    // Content-Length answers size 0, which saves rather than guesses.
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
      // Carry the relocate context so the completion block can relocate after the
      // file is fully processed (remuxed/muxed), not before.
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

    // A pause or interruption leaves finished chunks staged in storage; seed
    // progress from them and skip their indices instead of refetching from zero.
    // Chunks from a longer earlier pass are stale: drop them so they never reach
    // the merge.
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

  // Escalation ladder (R2c): lives in lib/page-acquisition.js; the seam stays
  // here so the callers and the tests keep naming an engine method.
  async retryViaPageResolution(downloadTask, pageOverride) {
    return retryViaPageResolution(this, downloadTask, pageOverride);
  }

  async runHlsDownload(downloadTask) {
    // A manifest is yt-dlp's home turf: it parses the playlist, picks the best
    // rendition and writes the file itself, with no chunk staging and no browser
    // port in the path — the 64 MiB port limit and the "did not land" readback
    // are both artifacts of the staging lane, not of the stream. The segment
    // lane below stays the fallback for builds that ship no host and for a
    // user who turned yt-dlp off.
    if (await escalateToYtDlp(downloadTask, 'hls-manifest')) {
      return false;
    }
    let playlistUrl = downloadTask.url;
    let playlistText = await this.fetchTextWithRetry(playlistUrl, this.maxRetryAttempts, downloadTask.pageUrl, downloadTask.tabId);

    // The task's kind decides whether the audio rendition is the main source:
    // a video task wants the video (with the audio muxed in), an audio task wants
    // the audio alone.
    const audioOnly = downloadTask.kind === 'audio';

    // Subtitles: the master carries them; keep the best URI for the sidecar
    // download after the merge. Parsed before the master reassigns playlistText.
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

    // Master playlist: pick the highest-bandwidth variant plus the audio rendition
    // its AUDIO= group references (EXT-X-MEDIA), so the muxed-in MP4 has sound.
    let audioPlaylistUrl = null;
    if (playlistText.includes('#EXT-X-STREAM-INF')) {
      const audioRenditions = parseHlsAudioRenditions(playlistText, playlistUrl);
      let best = null;
      let bestAudioGroup = null;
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
            // Same precedence as rankRenditions: resolution wins, bandwidth only breaks
            // a tie. A 1080p variant with no BANDWIDTH must not lose to a 360p one.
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
        const rendition = bestAudioGroup ? audioRenditions.get(bestAudioGroup) : null;
        audioPlaylistUrl = rendition ? rendition.uri : null;
        if (audioOnly && audioPlaylistUrl) {
          // An audio task wants the audio rendition as the main source: no video,
          // no mux. A stream with no audio group falls back to the video.
          playlistUrl = audioPlaylistUrl;
        } else {
          playlistUrl = best.url;
        }
        playlistText = await this.fetchTextWithRetry(playlistUrl, this.maxRetryAttempts, downloadTask.pageUrl, downloadTask.tabId);
      }
    }

    // Media playlist: collect segment URLs in order, tracking the current EXT-X-KEY
    // so AES-128 playlists get decrypted instead of saved as ciphertext.
    const segments = parseHlsSegments(playlistText, playlistUrl);

    // A live stream never ends: no EXT-X-ENDLIST means the window keeps
    // rolling. Poll until the budget elapses, then finalize with what it has.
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

    // fMP4 streams need the init segment first (EXT-X-MAP). Init segments are
    // conventionally left unencrypted. Attributes may be single- or double-quoted
    // and in any order, so the line is parsed attribute by attribute rather than
    // by one anchored regex — a missed EXT-X-MAP drops the init segment and the
    // merged file is bare media segments (ffmpeg: "no tfhd found").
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
        // skip broken init segment
      }
    }

    if (segments.length === 0) {
      throw new Error('No segments found in HLS playlist');
    }

    // The audio rendition downloads after the video segments. Its chunks live at
    // AUDIO_SEGMENT_BASE + i so they cannot collide with video indices, and a
    // stream missing its audio track is refused rather than shipped silent.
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
          // skip malformed lines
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
    // Declared, not sniffed: an fMP4 rendition is MP4 fragments (no init segment
    // in any single one), so the remux step must never be reached for it.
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

    // Resume support: which chunk indices are already staged (video and audio), so
    // a paused or interrupted pass continues where it left off. Chunks from a
    // longer earlier pass are stale: drop them so they never reach the merge.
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

    // AES-128 key bytes are fetched once per key URI; each segment then decrypts
    // with the key's explicit IV, or the sequence number when none is declared.
    const keyCache = new Map();
    const decryptSegment = async (data, key, sequence) => {
      let keyBytes = keyCache.get(key.keyUrl);
      if (!keyBytes) {
        keyBytes = new Uint8Array(
          await this.fetchArrayBufferWithRetry(key.keyUrl, this.maxRetryAttempts, null, downloadTask.pageUrl)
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
    // `partial` is how far into the current segment body the stream has read, so
    // a long segment moves the bar inside itself instead of leaving it frozen until
    // the segment lands.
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
          streamTotal > 0 ? bytes / streamTotal : 0));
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
    // Sites that publish both manifests are cheaper to serve as HLS: no DASH
    // parse, no representation pick, and the segment muxer already handles it.
    // One probe of the .m3u8 twin before committing to the MPD.
    const hlsTwin = downloadTask.url.replace(/\.mpd([?#]|$)/i, '.m3u8$1');
    if (hlsTwin !== downloadTask.url && MPD_TO_M3U8_HOSTS.has(hostFromUrl(downloadTask.url))) {
      // Known to serve the pair: skip the probe, go straight to the twin.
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
        // No twin: keep the MPD.
      }
    }

    const mpdText = await this.fetchTextWithRetry(downloadTask.url, this.maxRetryAttempts, downloadTask.pageUrl, downloadTask.tabId);

    const parsed = parseDashManifest(mpdText, downloadTask);
    let initUrl = parsed.initUrl;
    let segmentUrls = parsed.segmentUrls;

    // Live: a rolling window. Poll until the budget elapses, appending new
    // segments as the manifest grows; finalize with what it has.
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

    // DRM: ask the CDM for keys before any segment is fetched, so a stream that
    // cannot be decrypted fails with the reason rather than saving ciphertext.
    // A widepipe "Secure acquire" already holds the keys for this manifest;
    // only fall back to the in-worker exchange when it did not supply them.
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
        drmTracks = null; // parsed from the init segment once it is downloaded
        console.log('DASH: obtained', result.keys.length, 'content key(s)');
      }
    }

    downloadTask.isDash = true;
    downloadTask.totalChunks = segmentUrls.length;

    // Resume support: skip segment indices already staged from a previous pass.
    // Chunks from a longer earlier pass are stale: drop them so they never reach
    // the merge.
    const allIndices = await this.storage.getChunkIndices(downloadTask.id);
    for (const i of allIndices) {
      if (i >= segmentUrls.length) {
        await this.storage.deleteChunk(downloadTask.id, i);
      }
    }
    const savedChunks = new Set(allIndices.filter(i => i < segmentUrls.length));
    // What is already staged is part of the finished file. The loop below adds only
    // the bytes it fetches now, so zeroing the total here left every pre-pause
    // segment out of the record's size — and out of the quota math that reads it.
    downloadTask.totalSize = savedChunks.size > 0 ? (Number(downloadTask.totalSize) || 0) : 0;
    downloadTask.downloadedChunks = savedChunks.size;
    downloadTask.filename = pickBaseFilename(downloadTask.filename, downloadTask.title, downloadTask.pageUrl) + '.mp4';
    await this.updateDownloadIgnoreMissing(downloadTask.id, {
      totalChunks: segmentUrls.length,
      filename: downloadTask.filename,
      isDash: true
    });

    // Resume: the loop below skips every index already staged, including the init
    // segment at index 0 — and that skip is where the track table was parsed. A
    // resumed Widevine download therefore had no idea any track was encrypted and
    // staged every later segment as ciphertext: a paid-for licence and a file that
    // plays nothing. Read the staged init segment back instead.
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

      // Segment sizes are declared nowhere in a DASH playlist, so the byte totals
      // here are running estimates: bytes staged so far plus what this segment
      // says it weighs. The percentage uses the segment count, which is exact.
      const dashTick = (bytes, streamTotal) => {
        const whole = downloadTask.totalChunks > 0 ? downloadTask.totalChunks : 1;
        const partial = streamTotal > 0 ? Math.min(0.999, bytes / streamTotal) : 0;
        tickProgress(downloadTask,
          ((downloadTask.downloadedChunks + partial) / whole) * 100,
          downloadTask.totalSize + bytes, downloadTask.totalSize + streamTotal);
      };
      let data = await this.fetchArrayBufferWithRetry(segmentUrls[i], this.maxRetryAttempts, null,
        downloadTask.pageUrl, dashTick);

      // The init segment (index 0) declares each track's KID; decrypt every
      // following segment with the matching content key.
      if (drmKeys) {
        if (i === 0) {
          // A null here means the init box was not understood; that must not
          // take the download down, so it becomes "no encrypted tracks" and the
          // segments are saved as they arrive.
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

  // Download an explicit list of segment URLs in order, then merge them into
  // one file. Used for reconstructed streams where no playlist URL exists.
  async runSegmentsDownload(downloadTask) {
    const urls = downloadTask.urls;

    downloadTask.isSegments = true;
    downloadTask.totalChunks = urls.length;

    // Resume support: skip segment indices already staged from a previous pass.
    // Chunks from a longer earlier pass are stale: drop them so they never reach
    // the merge.
    const allIndices = await this.storage.getChunkIndices(downloadTask.id);
    for (const i of allIndices) {
      if (i >= urls.length) {
        await this.storage.deleteChunk(downloadTask.id, i);
      }
    }
    const savedChunks = new Set(allIndices.filter(i => i < urls.length));
    // Seed from what is already staged — see the DASH pass above.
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

      // Same reasoning as the DASH pass: the count is exact, the byte totals
      // are what the arriving segment declares.
      const segmentTick = (bytes, streamTotal) => {
        const whole = downloadTask.totalChunks > 0 ? downloadTask.totalChunks : 1;
        const partial = streamTotal > 0 ? Math.min(0.999, bytes / streamTotal) : 0;
        tickProgress(downloadTask,
          ((downloadTask.downloadedChunks + partial) / whole) * 100,
          downloadTask.totalSize + bytes, downloadTask.totalSize + streamTotal);
      };
      const data = await this.fetchArrayBufferWithRetry(urls[i], this.maxRetryAttempts, null,
        downloadTask.pageUrl, segmentTick);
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
        // Manifests sit behind the same session and hotlink guard as the media
        // itself: without credentials and the page referer they answer 403.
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
        // A worker fetch can die at the socket on hosts that fingerprint it.
        // The owning page's own fetch is the same request the player makes;
        // read the manifest there before spending another worker attempt.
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
          // Symmetry rule (R2): a 403 on the SW lane escalates to the page lane
          // before the same lane is retried - the page's own session is the
          // stronger soldier against a hostile host.
          if (isExpiredOrBlocked(error) && Number.isFinite(downloadTask.tabId)) {
            downloadTask.pageLaneEscalated = true;
          }
          // Exponential with jitter (non-zero variance: a fixed cadence is itself
          // a bot signal), and a server-stated Retry-After always wins.
          await new Promise(resolve => setTimeout(resolve, retryBackoffMs(attempt, lastError && lastError.retryAfterMs)));
        }
      }
    }

    throw lastError;
  }

  async downloadChunk(downloadTask, chunkIndex) {
    // An onion host has no anonymous lane: the worker's cross-site fetch sends no
    // SameSite=Lax session cookie and is answered with the sign-in page. Without
    // the owning tab there is nothing to fall back to, so say why.
    if (isOnionUrl(downloadTask.url) && !Number.isFinite(downloadTask.tabId)) {
      throw new Error('onion site needs the page session — reopen the page in a tab, then Retry');
    }
    const isRanged = downloadTask.totalChunks > 1;
    const startByte = chunkIndex * this.chunkSize;
    const endByte = Math.min(startByte + this.chunkSize - 1, downloadTask.totalSize - 1);

    // Page-context lane first (R2): the asset is fetched inside the owning tab —
    // same session, same posture as the player. The SW fetch is the fallback.
    const tabId = Number.isFinite(downloadTask.tabId) ? downloadTask.tabId : null;
    if (tabId !== null && !downloadTask.pageLaneBlocked) {
      const page = await this.fetchBytesInPageContext(tabId, downloadTask.url, startByte, endByte).catch(() => null);
      // A page-lane status 0 is the in-page fetch being rejected (CORS/hotlink),
      // not a verdict on the URL: change lane instead of failing the chunk.
      if (page && !(page.ok === false && page.status === 0)) {
        return this.savePageChunk(downloadTask, chunkIndex, page, isRanged, startByte);
      }
      // CORS is a property of the URL, not of this attempt: stop paying the
      // round trip on every retry and leave the SW lane as the only option.
      if (page && page.ok === false && page.status === 0) {
        downloadTask.pageLaneBlocked = true;
      }
      // The SW lane already proved itself incapable in this attempt: do not
      // fall back to it again — the page lane is the stronger soldier.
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
      // A 429/5xx with Retry-After states the exact price of the next attempt;
      // a constant-interval retry is both ruder and a fingerprint.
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

    // A Range request answered 200 means the server ignored the range and sent
    // the whole file: stitching every chunk would duplicate the body N times.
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

    // Byte-accurate for a ranged request, which already knows its own file offset:
    // finished chunks plus the bytes of this one give the popup a bar that creeps
    // while the body arrives, not only when a whole chunk lands.
    const onBytes = (bytes, streamTotal) => {
      const overall = downloadTask.totalSize > 0 ? downloadTask.totalSize : streamTotal;
      if (overall > 0) {
        const done = Math.min(startByte + bytes, overall);
        tickProgress(downloadTask, (done / overall) * 100, done, overall);
      } else {
        // Nothing declares a total length, so bytes are all that can honestly be
        // shown; the percentage stays at its floor instead of inventing progress.
        tickProgress(downloadTask,
          (chunkIndex / Math.max(1, downloadTask.totalChunks)) * 100, startByte + bytes, 0);
      }
    };

    const chunkData = await readBodyWithProgress(response, onBytes);

    // A 200 with no body passes every header check and then merges into a
    // 0-byte file the reader only discovers in their downloads folder. Segments
    // that answer this way are usually a range request the CDN ignored.
    if (chunkData.byteLength === 0) {
      throw payloadMismatch('Server returned an empty body (0 bytes) for this chunk');
    }

    // The header can claim video/mp4 over a JSON or login-page body, which is
    // exactly how 436-byte "videos" ended up on disk. Only the first chunk can
    // be judged this way, and a real container has a signature there.
    if (chunkIndex === 0 && !looksLikeMediaPayload(chunkData, {
      allowGif: IMAGE_MEDIA_EXTENSIONS.test(downloadTask.filename)
    })) {
      throw payloadMismatch(
        'Server sent a non-media body for a video URL (blocked, expired or hotlink-protected), ' +
        'so nothing was saved — use Download with yt-dlp for this page'
      );
    }
    // What the bytes actually are, recorded once: the remux decision after the
    // merge reads it, instead of asking ffmpeg to find out.
    if (chunkIndex === 0) {
      downloadTask.container = sniffContainer(chunkData);
      // A lone init segment (ftyp/moov, no mdat) is not a video. Walking the
      // ladder gets a fresh URL or yt-dlp instead of writing a 786-byte file
      // that reads as "complete" but plays nothing.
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

  // The page-context lane's chunk: the bytes already arrived base64-encoded, so
  // the same gates run — media content type, range discipline, non-empty body,
  // first-chunk payload sniff — then the chunk lands and progress ticks.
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
    // An onion host answers the worker's anonymous HEAD with the sign-in page. The
    // probe is what decides whether media is on the other side at all, so it has to
    // wear the same session the transfer will: probe inside the page first.
    if (isOnionUrl(url) && downloadTask && Number.isFinite(downloadTask.tabId)) {
      const pageProbe = await probeMediaInPage(downloadTask.tabId, url).catch(() => null);
      if (pageProbe && pageProbe.status !== 0) {
        return pageProbe;
      }
    }
    // HEAD dies with 403/405 (or no Content-Length) on plenty of sites that happily
    // serve GET; a dead probe must not kill the download before a byte is sent.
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
      // Fall through to the ranged GET probe.
    }
    return this.getFileMetadataByRange(url);
  }

  // Same credential posture as downloadChunk so the probe looks like the download
  // it stands in for, not a bare cross-origin hit a hotlink guard would eat.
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
        // 'Content-Range: bytes 0-0/TOTAL' is the only truthful size when HEAD lied.
        const total = (response.headers.get('Content-Range') || '').match(/\/(\d+)\s*$/);
        if (total) {
          return { size: parseInt(total[1], 10), supportsRange: true, contentType };
        }
      }

      // A bare 200 means Range was ignored; the single-chunk path needs no size.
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
        // Persist progress so the resumed pass (and the library list) know how far
        // the staged chunks go even before they are recounted.
        downloadedChunks: downloadTask.downloadedChunks || 0
      });
      this.activeDownloads.delete(downloadId);
    } else {
      // A task still waiting its turn is not in activeDownloads. Without flipping
      // the queued copy as well, processQueue picked it up a moment later and
      // overwrote the persisted 'paused' with 'downloading' — pausing in the queue
      // was a no-op.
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

    if (downloadTask && downloadTask.status === 'paused') {
      downloadTask.status = 'pending';
      await this.storage.updateDownload(downloadId, { status: 'pending' });
      this.downloadQueue.enqueue(downloadTask);
      Promise.resolve(this.processQueue()).catch(() => {});
    }
  }

  // The in-memory task is what the failure event reports, but a task whose URL
  // never reached memory (or was rewritten in flight) logs url:null while the
  // persisted record carries it. The record is the last word: read it before
  // giving the failure log a blank.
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

  // The running writer's own bookkeeping must not explode when its record was
  // removed under it (cancel tombstone, history clear mid-write). Only the
  // not-found case is swallowed; real storage errors still propagate.
  async updateDownloadIgnoreMissing(downloadId, patch) {
    try {
      await this.storage.updateDownload(downloadId, patch);
    } catch (error) {
      if (!/not found/i.test(String(error && error.message))) {
        throw error;
      }
    }
  }

  // handleMessage reaches the record store through the engine for the three record
  // actions (retry, remove, clear finished). deleteDownload lives on
  // DownloadStorage, and without this delegation each of those calls was a
  // TypeError — "Clear finished" answered success having deleted nothing.
  deleteDownload(downloadId) {
    return this.storage.deleteDownload(downloadId);
  }

  async cancelDownload(downloadId) {
    const activeTask = this.activeDownloads.get(downloadId);
    this.downloadQueue.remove(downloadId);
    if (activeTask) {
      // Tombstone: removing the record now would make the still-running writer's
      // next updateDownload throw and orphan the staged chunks. Flip both copies
      // to 'cancelled' (every loop stops on status !== 'downloading'), and sweep
      // the staging and drop the record only once the writer has released the task.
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
    // No in-flight task: either it never left the queue or it was paused, which
    // drops it from activeDownloads while its writer may still be parked in a
    // fetch. Nothing else deletes staged chunks on this path, so a paused-then-
    // cancelled download left its whole staging set behind in IndexedDB.
    try {
      const record = await this.storage.getDownload(downloadId);
      if (record) {
        recordRunOutcome(record.pageUrl, record.canonicalKey, 'cancelled', null, record.url);
        noteRunSettled(record.pageUrl);
        this.notifyHubCancel(record, downloadId);
      }
    } catch (error) {
      // Record already gone: nothing to settle.
    }
    await this.storage.deleteChunks(downloadId);
    await this.storage.deleteDownload(downloadId);
  }

  // Cancel-everything, in one worker pass: the popup had pause-all and
  // resume-all but no way to stop the whole list without walking the rows.
  // Live rows only — complete/failed/cancelled/skipped records are history and
  // stay until the operator clears them. yt-dlp rows ride the kill path the
  // per-row Stop uses, so a cancelled job's process dies with the row.
  async cancelAll() {
    const records = await this.storage.getAllDownloads().catch(() => []);
    const live = records.filter(record => record &&
      ['downloading', 'pending', 'paused', 'awaiting-session'].includes(record.status));
    const result = { cancelled: 0, ytDlpStopped: 0, errors: [] };
    for (const record of live) {
      const viaYtDlp = record.viaYtDlp === true || Boolean(record.jobId);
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

  // Retry-everything-failed, in one worker pass: the per-row Retry exists but
  // a dead session fails a whole page's rows at once and N clicks is N clicks.
  // Mirrors retryDownload's shape exactly — force past the dedup index, drop
  // the dead row only once the retry is queued — so a failed row never sits
  // beside its own successor. Rows with no URL left are skipped, not failed.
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

  // Tombstone, not delete: a cancelled queued row is the list's answer to
  // "what happened to my queue", and cancel-all used to erase that answer —
  // the rows vanished and the toast count was the only trace. Same settle
  // path as cancelDownload's non-active branch (staging goes, dedup hints are
  // the retry's business), minus the record.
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

  // A hub-queued row that dies locally must die at the hub too: the hub keeps
  // fetching bytes nobody will render otherwise, and its events then land on a
  // tombstone. The item id is deterministic (`item-<downloadId>`), so the
  // notify carries no extra state, and a dead hub never blocks the cancel.
  notifyHubCancel(source, downloadId) {
    if (!source || !source.hubJobId) return;
    if (typeof hubCancelItem !== 'function') return;
    hubCancelItem(`item-${downloadId}`).catch(error => {
      console.warn(`Hub cancel notify failed for ${downloadId}: ${error && error.message}`);
    });
  }

  // Detached: the writer may be parked inside a chunk fetch when the cancel lands,
  // so wait for startDownload's finally flag instead of guessing its progress.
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
      // hub-queued owns no browser fetch: the hub's event stream settles those.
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
      // Primary: read the live page in-context. A same-origin read with the
      // page's own session beats a SW fetch, which is what 403'd on x.com.
      // For onion URLs, page-context is mandatory (SW fetch gets HTML errors).
      let rawHtml = null;
      if (tabId !== null && tabId !== undefined || isOnionUrl(pageUrl)) {
        if (tabId !== null && tabId !== undefined) {
          rawHtml = await fetchHtmlInPageContext(tabId).catch(() => null);
        }
        // Onion URLs without a tabId cannot be scraped via SW fetch � fail
        // clearly instead of returning an HTML error page as media.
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

      // The page's own title for every item, same contract as the regex scraper:
      // related pages queue through here and must not inherit the open tab's name.
      const docPageTitle = stripSiteSuffix(
        doc.querySelector('meta[property="og:title"]')?.getAttribute('content') ||
        doc.title || '', pageUrl);

      videoElements.forEach(src => {
        videos.push({
          url: src,
          kind: 'media',
          scan: true,
          // On a listing page the page title describes the list, so stamp it
          // only when this page holds exactly one media element.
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
      // seenUrls was copied into local sets and never written back, so every
      // scrape re-walked the same URLs. Queue dedup stopped the duplicate
      // downloads; the repeat work was still paid.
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
    // Framework-rendered grids put their media in escaped props:
    // sources="[{&quot;src&quot;:&quot;https://…/preview.mp4&quot;}". Leaving the
    // entities in means the URL regexes see `[{&quot;src` and miss every card.
    const html = decodeMediaText(rawHtml);

    const srcPattern = /(?:src|data-src)\s*=\s*["']([^"']+)["']/gi;
    const hrefPattern = /href\s*=\s*["']([^"']*(?:\/video\/|\/watch\?v=|\/embed\/|\/shorts\/|\.(?:mp4|webm|m4v|mkv|mov|m3u8|mpd))[^"']*)["']/gi;
    // The same media, but as a JSON prop after unescaping: {"src":"https://…"}
    const jsonSrcPattern = /"src"\s*:\s*"([^"]+)"/gi;
    // Nuxt/SSR devalue payloads carry media as bare quoted strings — no
    // attribute, no "src" key: the key points at an array index and the URL
    // itself sits in the flat string table ("videoUrl": 75, …, "https://…").
    // decodeMediaText has already turned \u002F into /, so the URL is whole
    // by the time this runs; a rendition spelled "<file>.mp4/1080p.m3u8"
    // backtracks to its .m3u8 arm, and the standalone videoUrl yields the mp4.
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

    // The scraped page's own title, attached to every media item below. Related
    // pages queue through this same scrape, and their items must not fall back to
    // the open tab's title — that is what made every related short inherit the
    // page video's name.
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

    // Short-site cards ship preview mp4s next to the real file; when the real
    // file is present too, drop the previews so the queue holds actual videos
    // rather than the "cached video previews" the cards carry.
    const fullMedia = videos.filter((video) => !PREVIEW_URL_PATTERN.test(video.url));
    const result = fullMedia.length > 0 ? fullMedia : videos;

    // Only claim the page title when this page holds a single media URL. On a
    // listing page the title describes the whole list, so stamping it on every
    // item is what produced files sharing one name and picking up "(1)", "(2)".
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
        // Malformed JSON-LD is common; the meta tags above already cover most sites.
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

  async saveToGoogleDrive(fileUrl, filename, pageUrl) {
    if (await torBuildReady()) {
      return { success: false, error: 'Cloud uploads are disabled in the Tor build' };
    }

    try {
      const settings = await chrome.storage.local.get('googleDriveAccessToken');
      const accessToken = settings.googleDriveAccessToken;

      if (!accessToken) {
        throw new Error('Google Drive access token not found');
      }

      // The file is fetched from the same host the player used, so the same
      // hotlink/auth headers have to go out or the fetch 403s.
      const headers = await mediaHeadersFor(fileUrl, pageUrl);
      const response = await fetchWithTimeout(fileUrl, {
        timeoutMs: FETCH_CHUNK_TIMEOUT_MS,
        headers
      });
      if (!response.ok) {
        throw new Error(`Failed to fetch ${fileUrl}: ${response.status}`);
      }
      const blob = await response.blob();

      const metadata = JSON.stringify({
        name: filename,
        mimeType: blob.type || 'video/mp4'
      });

      const form = new FormData();
      form.append('metadata', new Blob([metadata], { type: 'application/json' }));
      form.append('file', blob);

      const uploadResponse = await fetchWithTimeout(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart',
        {
          timeoutMs: FETCH_UPLOAD_TIMEOUT_MS,
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${accessToken}`
          },
          body: form
        }
      );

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

  // Links on a listing/gallery/pagination page worth crawling one level deep:
  // video detail pages, gallery items, and ?page=N style pagination links.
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
          // The anchor's own text and image are the page's naming metadata;
          // flattening to a URL string threw them away, so every crawled item
          // had to be re-named from scratch and often got a generic one.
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
const MAX_MEDIA_PER_TAB = 100;

// The worker is torn down constantly, which used to silently discard every
// detection the moment it slept, leaving the popup reporting "no media detected"
// on a page that was actively playing. Mirror the map into session storage,
// which outlives worker restarts but not the browser session.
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
    // Promise.resolve wraps it because a storage area that answers without a
    // promise (older Chrome, a test double) used to throw from inside the persist
    // timer and take the timer queue with it.
    Promise.resolve(sessionArea().set({ detectedMediaByTab: serialised })).catch(() => {
      // Session storage is a cache; losing it only costs a re-scan.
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
    // Nothing cached yet on a cold start.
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
  // Photo sites (OnlyFans posts) serve their media as image/* — count real
  // photo extensions, not GIF: tracking pixels flood every page.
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
  tabMedia.set(details.url, {
    url: details.url,
    mimeType: (contentTypeHeader && contentTypeHeader.value) || 'unknown',
    contentType: (contentTypeHeader && contentTypeHeader.value) || null,
    size: contentLengthHeader ? parseInt(contentLengthHeader.value, 10) : (existing.size || null),
    contentDispositionName: contentDispositionName || existing.contentDispositionName || null,
    // The DOM's poster frame and card label outrank a bare sniffer record:
    // webRequest sees the same URL a moment later and must not erase them.
    thumbnail: existing.thumbnail || null,
    itemTitle: existing.itemTitle || null,
    pageUrl: existing.pageUrl || null,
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

  scheduleDetectedMediaPersist();
}

chrome.webRequest.onResponseStarted.addListener(
  recordMediaResponse,
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);


// Remember the licence endpoint the player is calling right now. The body,
// which only onBeforeRequest can see, is what makes this a licence POST.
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

// The player's own requests carry the freshest credentials — record the auth
// header per origin (only on change) so queued downloads reuse exactly what
// the site accepts right now.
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
  detectedMediaByTab.delete(tabId);
  seenAutoDownloadUrls.delete(tabId);
  autoDownloadTitles.delete(tabId);
  // W5: the mirror goes with the tab, or a recycled tab id inherits stale keys.
  if (sessionStoreAvailable()) {
    try {
      ignoreStorageError(chrome.storage.session.remove(seenStorageKey(tabId)));
    } catch (e) {
      // Nothing to clean; the map delete above already did the real work.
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

// The digit run that orders a reconstructed stream. Matching on the path only,
// because a query string is allowed to contain a slash (`?Signature=a/b`), and the
// original lookahead then found no digits at all for every segment in the stream —
// every index became MAX_SAFE_INTEGER and the merge fell back to a string compare
// that puts seg-10 before seg-2. A token URL whose id lives in the query
// (/seg.php?i=42) still resolves, via the fallback.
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
  // allFrames first: a player parked in an embedded iframe is the common case
  // on photo-first and clip-first sites. One inaccessible frame rejects the
  // whole call, so fall back to the top frame rather than losing the harvest.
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
  // The funnel reads this raw count before any size/class filter, so the
  // scanned stage names the blind eye rather than the filtered one.
  lastHarvestScanned.set(tabId, collected.length);

  let tabMedia = detectedMediaByTab.get(tabId);
  if (!tabMedia) {
    tabMedia = new Map();
    detectedMediaByTab.set(tabId, tabMedia);
  }

  let added = 0;
  for (const item of collected) {
    const url = String(item.url || '');
    // A blob: or data: URL is an in-page object, not a request the downloads API
    // can fetch; turning those into files is the MSE hook's job, not this one's.
    if (!/^https?:/i.test(url)) continue;
    if (tabMedia.has(url)) continue;
    // The cap drops the OLDEST entries, matching the sniffer's own prune in
    // recordDetectedMedia, instead of refusing the new URL. A crawl that reuses
    // one tab (CARD_CRAWL_REUSE_TAB) visits every card of the listing in it, so
    // the old `break` meant the 101st entry of a 178-card pass was never
    // recorded and the rest of the listing had nothing to sniff.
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

function getDetectedMediaForTab(tabId) {  const tabMedia = detectedMediaByTab.get(tabId);
  if (!tabMedia) return [];

  const all = Array.from(tabMedia.values())
    .sort((a, b) => b.timestamp - a.timestamp)
    // The 1 KB floor exists for tracking pixels (1x1 GIFs), not for video.
    // Applying it to every entry hid legitimate short clips, audio stubs and
    // any stream whose CDN reported Content-Length in the low hundreds. The
    // payload guard at download time is the right place to reject junk bytes.
    .filter(media => !isImageMedia(media) ||
      media.size === null || media.size === 0 || media.size >= 1024);
  const images = all.filter(isImageMedia);
  const streams = all.filter(media => !isImageMedia(media));
  const segmentEntries = streams.filter(isSegmentMedia);

  // X and other DASH/HLS hosts expose separate audio (32000/128000 bitrate
  // folders) and video (720x1090, 320x484) renditions for ONE post. Every one
  // is video/mp4, so the popup used to queue all of them: five files per post,
  // four of them audio-only or low-quality duplicates. Group by the post id in
  // the path and keep one downloadable item per post.
  // Only long numeric ids shared as a DIRECTORY group anything; URLs without
  // one (a gallery of /clip-01.mp4 ... /clip-24.mp4) pass through untouched.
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
    } catch (error) { /* not parseable: no grouping */ }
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
    pool.sort((a, b) => (b.size || 0) - (a.size || 0));
    consolidated = consolidated.concat(pool.slice(0, 1));
  }

  const consolidatedManifests = consolidated.filter(isManifestMedia);
  if (consolidatedManifests.length > 0) {
    // One manifest means one adaptive stream; it does NOT mean every other
    // video on the page is that stream's fragment. The old >= 50 MB gate kept
    // only the manifest and retired every normal-sized video alongside it —
    // "only 1 video detected" on multi-video pages. Keep the manifests, keep
    // every complete non-segment stream, and let the size/preview ranking
    // below decide what the popup puts first.
    const otherStreams = consolidated.filter(media =>
      !isSegmentMedia(media) && !isManifestMedia(media));
    return consolidatedManifests
      .concat(otherStreams.filter(media => !PREVIEW_URL_PATTERN.test(media.url) ||
        !otherStreams.some(other => other !== media && (other.size || 0) >= 5 * 1024 * 1024)))
      .concat(images);
  }

  if (segmentEntries.length >= 3) {
    // No manifest was sniffed (tokenized/untyped playlist URL), but the
    // segment trail is unmistakable. Reconstruct: one synthetic entry that
    // downloads all segments in order and merges them into one file.
    const sorted = segmentEntries.slice().sort((a, b) => segmentNumber(a.url) - segmentNumber(b.url) || a.url.localeCompare(b.url));
    const totalBytes = sorted.reduce((sum, s) => sum + (s.size || 0), 0);
    const synthetic = {
      url: sorted[0].url, urls: sorted.map(s => s.url), synthetic: true,
      mimeType: 'video/mp2t', size: totalBytes > 0 ? totalBytes : null,
      label: `Reconstructed stream (${sorted.length} segments)`, timestamp: sorted[0].timestamp
    };
    return streams.filter(media => !isSegmentMedia(media)).concat([synthetic], images);
  }

  // Use the rendition-consolidated list for the remaining ranking too, so a
  // page with no manifest still yields one item per post rather than five.
  const rankingPool = consolidated;
  const bySize = rankingPool.slice().sort((a, b) => (b.size || 0) - (a.size || 0));
  const hasRealCandidate = bySize.some(media => (media.size || 0) >= 5 * 1024 * 1024);
  const ranked = hasRealCandidate ? bySize.filter(media => !PREVIEW_URL_PATTERN.test(media.url)) : bySize;

  // One or two segments never reach the reconstruction threshold above, and a lone
  // fragment used to win this ranking: the user got "<title>.ts" on disk - one 8-10
  // second piece of the stream, named after the page - and read it as a missing or
  // broken download. Prefer any complete stream over fragments, and when fragments
  // are all the tab ever asked for, keep them but say they are partial.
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

// Trailer and preview assets are short clips; `_tr288.mp4` is a 288p trailer,
// which is what "20 second clips" look like on disk. `_240p` is deliberately not
// matched: that is the full video at lower quality, not a clip.
// Site icons/favicons are not media content � filter them out.
const SITE_ICON_PATTERN = /\/icons?\/|\/favicon\.|\/site\.(webp|png|jpe?g|ico|svg|webm|mp4)|\/static\/.*\.(webp|png|jpe?g|ico|svg|webm|mp4)$/i;
const PREVIEW_URL_PATTERN = /(preview|trailer|teaser|sample|promo|thumb|poster|sprite|heatmap|[._-]tr\d{2,4}(?![\d])|\/pv\/)/i;
// Site manifests and config files are never media content.
const MANIFEST_URL_PATTERN = /manifest\.webmanifest|site\.manifest|app\.manifest/i;

// v2.0.1: sites like ThisVid hand gallery animations as bare .gif or .gif.mp4
// endpoints; a media candidate *ending* in an image container is an inline
// gallery asset, never the page's stream. The double-extension arm covers
// the ".gif.mp4" naming disease these sites ship.
const IMAGE_ENDPOINT_PATTERN = /\.(gif|jpe?g|png|webp|avif)(\.[a-z0-9]{2,5})?$/i;

// v2.0.1: the gallery scrape keeps photo albums (a JPG/PNG on a page is the
// content), but a GIF endpoint on a busy page is an inline animation preview.
const GIF_ENDPOINT_PATTERN = /\.(gif(\.[a-z0-9]{2,5})?)$/i;

// Site art reaches the queue from page scans because the sniffer cannot tell a
// logo from an album photo by container alone. The name is the only tell, so it is
// matched as a whole path segment: `/gallery/logo-b.jpg` and `/icons/x.png` are
// brand chrome, while an album photo merely filed under `/photos/logo2/` is not.
// `gallery` and `media` stay out of the list — on a photo-first site those
// directories *are* the content.
const SITE_ART_PATTERN = /(^|[/._-])(logos?|icons?|favicon|badges?|avatars?|banners?|placeholders?|sprites?|thumbs?(?:nails?)?|posters?|widgets?|emotes?|emojis?|stickers?|profilepics?|profiles?)([/_?.-]|$)/i;

// A size-variant name (`_small.jpg`) is deliberately absent above: `small-dog.jpg`
// is a real photo. Weight catches those instead, and also the GUID-named
// thumbnails that carry no name tell at all (`90D8C4D7-...jpg`). The gate runs where
// the existing size probe has already answered, so a light image is waved off
// before a single byte is written. Scans only: an image a person targeted keeps its
// bytes whatever they weigh.
const MIN_SCANNED_IMAGE_BYTES = 100 * 1024;

// Pinterest serves each image at fixed public sizes; /736x/ and /originals/ are
// the largest the CDN will hand out, so a light file from those paths is the full
// image, not a preview of something bigger. The byte floor exists to shed the
// smaller variants, and it must not eat the top tier.
const PINIMG_MAX_PATH = /i\.pinimg\.com\/(?:736x|originals)\//i;

// Log keys keep the end of the URL, not the start. The origin is identical for
// every asset on a page, while the identity — file stem, album token — sits at
// the tail. A head slice of a media CDN URL shows only the host and the first
// directory, so the log line could not be matched to the file it described.
function shortKey(key) {
  const text = String(key || '');
  return text.length <= 80 ? text : '…' + text.slice(-80);
}

// The Content-Disposition filename is the one authoritative name the server
// hands out, and it is the one thing a network-layer path cannot get from the DOM.
// Both `filename=` and `filename*=UTF-8''…` are honoured, quoted or not.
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

// Returns the offending word so the host log and the row label can name it, or null.
function siteArtKeyword(url) {
  const match = SITE_ART_PATTERN.exec(String(url || ''));
  return match ? match[2] : null;
}

// Chooses the most complete stream captured for a tab. A sniffed manifest always
// wins, because it reconstructs the whole video; otherwise a captured file that
// is decisively larger than the DOM source wins, since a DOM <video src> is
// frequently only a trailer. Deliberately conservative: when the DOM candidate's
// size was never seen, only an obviously preview-named URL is replaced.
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

// One yt-dlp escalation per page per session. The internal lanes have given up by
// the time this runs, and yt-dlp's own "Unsupported URL" path re-queues the
// internal engine (fallbackToInternalEngine), so without a cap the two would hand
// the same page back and forth forever.
const ytDlpEscalations = new Map();

function ytDlpEscalated(pageUrl) {
  return (ytDlpEscalations.get(runPageKey(pageUrl)) || 0) >= 1;
}

function noteYtDlpEscalation(pageUrl) {
  const key = runPageKey(pageUrl);
  ytDlpEscalations.set(key, (ytDlpEscalations.get(key) || 0) + 1);
}

// The last instrument. yt-dlp parses the page with its own extractors and its own
// transport, which is exactly what a hotlink-gated, signature-churned or
// payload-swapped asset needs. Every error message in the direct lane used to end
// with "use Download with yt-dlp" and leave the user to go click it; this runs it.
// Returns true when the job was handed over, so the caller stops and lets the
// yt-dlp row own the download.
async function escalateToYtDlp(downloadTask, reason) {
  try {
    const settings = await chrome.storage.local.get(['useYtDlp']);
    if (settings.useYtDlp === false) {
      return false;
    }
    if (await torBuildReady()) {
      // The Gecko/Tor build ships no host by design: yt-dlp would leave the circuit.
      return false;
    }
    // yt-dlp has an extractor for pages, not for one signed CDN string, so the
    // page is what gets handed over. A task with no page has no escalation.
    const page = downloadTask.pageUrl;
    if (!page || !/^https?:/i.test(page) || page === downloadTask.url) {
      return false;
    }
    // An image has nothing to extract: the direct lane already held the only URL.
    if (isImageMedia({ url: downloadTask.url })) {
      return false;
    }
    if (!ytDlpEscalated(page)) {
      const result = await startYtDlpDownload(page, false, true);
      if (!result || result.success === false || result.skippedAll) {
        // Nothing was handed over, so the page stays unescalated and the failure
        // below is recorded as itself.
        return false;
      }
      noteYtDlpEscalation(page);
    }
    // Either this call handed the page over, or an earlier asset from the same
    // page already did. A yt-dlp page job fetches every video the page carries,
    // so this row is resolved by that job rather than dead — marking it failed
    // would show a red row over a file that is arriving.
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
    // Escalation is best-effort; the failure path below still records the loss.
    return false;
  }
}

async function startYtDlpDownload(urlOrUrls, playlist, force) {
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

  // Same index the chunked engine consults: a page scraped yesterday must not
  // be fetched again today just because the request went through yt-dlp.
  // A forced request is the Single button saying "this exact page, whatever the index
  // claims": without the bypass, a page whose first attempt deduped could never reach
  // yt-dlp again for the life of the index, because every click was waved off upstream.
  const recent = force ? {} : await getRecentDownloadKeys();
  const urls = [];
  let skipped = 0;
  for (const raw of requested) {
    // A RedGifs JSON endpoint would otherwise be handed to yt-dlp as the page URL,
    // and its fallback would re-queue that same endpoint for the chunk engine.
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

  const settings = await chrome.storage.local.get(['ytDlpOutputDir', 'filenameTemplate', 'ytDlpCookiesBrowser', 'embedMetadata']);
  const outputDir = settings.ytDlpOutputDir || DEFAULT_SETTINGS.ytDlpOutputDir;
  const template = settings.filenameTemplate || DEFAULT_SETTINGS.filenameTemplate;
  // Session cookies the tab is already using, so yt-dlp reaches member streams
  // even when the browser profile's cookie DB is locked by the running browser.
  const siteEntry = (await getSiteAuthMap())[new URL(urls[0]).origin];

  const downloadId = await downloadEngine.storage.createDownload();
  await downloadEngine.storage.updateDownload(downloadId, {
    id: downloadId,
    url: urls[0],
    urls: urls.length > 1 ? urls : null,
    filename: urls.length > 1 ? `yt-dlp (${urls.length} videos)` : 'yt-dlp',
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

  // The download is a separate process writing straight to disk, so it outlives
  // this service worker; these events exist only to drive the UI.
  let jobId;
  try {
    jobId = await sendNativeJob({
      action: 'download',
      url: urls[0],
      urls: urls.length > 1 ? urls : null,
      outputDir,
      template,
      cookiesBrowser: settings.ytDlpCookiesBrowser || null,
      cookieHeader: (siteEntry && siteEntry.cookieHeader) || null,
      embedMetadata: settings.embedMetadata !== false,
      playlist
    }, (event) => {
      handleYtDlpEvent(downloadId, event).catch(error => {
        console.warn('yt-dlp progress update failed:', error.message);
      });
    });
  } catch (error) {
    // The row and its dedup entries are already written. A job the host never took
    // has to be wound back here, or the row sits at "downloading" with no process
    // behind it and these pages read as downloaded for good.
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

  // Recorded so the popup can stop this job: the chunk engine's cancel path
  // knows nothing about a yt-dlp process, so without the job id there is no way
  // to act on a running download from the UI.
  await downloadEngine.storage.updateDownload(downloadId, { jobId });

  return { success: true, downloadId, jobId, outputDir, count: urls.length, skipped };
}

async function handleYtDlpEvent(downloadId, event) {
  if (event.state === 'item') {
    // A batch job says which video it is on, so a row covering 36 videos still
    // tells you what is downloading right now instead of a static count.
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
    // Naming a 36-video job after whichever file finished last is misleading;
    // only a single-file job gets its own name.
    const name = files.length === 1
      ? files[0].split(/[\\/]/).pop()
      : `yt-dlp (${files.length} videos)`;
    await downloadEngine.storage.updateDownload(downloadId, {
      status: 'complete',
      filename: name,
      progress: 100,
      warning: event.warning || null,
      direct: event.direct === true,
      directReason: event.directReason || null,
      directMatched: event.directMatched || null
    });
    // Receipt: the batch's index entries were written as 'downloading'
    // promises when the job started. But 'done' is not 'all delivered': a batch
    // whose file count falls short of its URL count had partial losses, and
    // stamping every key 'complete' would wave those pages off as downloaded
    // forever (no path = trusted with no staleness window). Leave the keys at
    // their 'downloading' promises; the staleness ladder keeps them retryable.
    // Only a job whose deliveries match its requests earns receipts - single
    // files get a stat-verifiable path, batches get the number check.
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
      // A lost receipt costs only the stale check's evidence, not the file.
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
    // A dead proxy, a missing tool or a non-zero exit can still leave real
    // files on the page that the sniffer already saw. Hand those to the
    // built-in engine first; this never retries the same failing asset URL.
    if (await fallbackToDetectedPageMedia(downloadId)) {
      return;
    }
    // "Unsupported URL" is the no-extractor case: resolve the page to its
    // media and give the internal engine one attempt before the failure stands.
    if (/Unsupported URL/i.test(message) && await fallbackToInternalEngine(downloadId)) {
      return;
    }
    // Terminal failure: drop the 'downloading' index entries the job start
    // wrote. Left alone they aged out only via the staleness window, during
    // which a retry of any batched page read as still in flight.
    try {
      const record = await downloadEngine.storage.getDownload(downloadId);
      for (const key of dedupKeysForRecord(record)) {
        await forgetDownloadKey(key);
      }
    } catch (error) {
      // The failed row stands either way.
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

// A yt-dlp job is created for the PAGE, while the sniffer holds the actual
// files that page requested. When the job fails, those files are the honest
// fallback — otherwise the user sees one red row and 24 untouched assets.
// Only page-owned jobs are eligible; a bare asset URL that just failed is never
// re-queued here.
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

// Retry a job the external engine refused through the internal one. Pages are
// resolved to their media first; the dedup key is cleared for each URL so the
// queue does not wave off something the yt-dlp attempt already marked.
// Returns false when there is nothing the internal engine could fetch either.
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

// One long-lived native messaging port, reused for every request. Streaming job
// events over a persistent port also keeps this service worker alive for the
// length of a yt-dlp job, and the host process keeps writing to disk even if
// this worker is torn down mid-download.
let nativePort = null;
const nativePending = new Map();
// M-129: request ids whose probe timed out, and the answers that arrived late
// anyway. Bounded by the number of probes in one window plus their replies.
const lateNativeRequests = new Map();
const lateNativeAnswers = new Map();
const nativeJobs = new Map();

// RT-001 residual (V3): existing profiles had a custom output directory that was
// allowed implicitly before the toggle existed. Once per profile, ask the host for
// the roots and widen only when the directory is actually inside them. A stamp
// means the profile was EVALUATED, not that it was widened: an outside directory is
// stamped too and never rechecked. No answer from the host means no stamp and a
// retry on the next connect.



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
  // fires on connect, not at startup: startup is when the host is absent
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
    // M-129: a reply to a probe that already timed out is still an answer.
    // Park it under the endpoint for the next probe to that endpoint.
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

// The yt-dlp kill path, extracted from the cancelYtDlp message case so
// cancel-all can spend it per row. The row clears either way: the process may
// already have ended, the host may not remember the job, or the worker died
// with the tab. Cancel is the user's intent, so drop the record once the kill
// is attempted (the process itself is stopped before that).
async function stopYtDlpJob(jobId, downloadId) {
  let host;
  try {
    host = await nativeRequest({ action: 'cancel', jobId }, 15000);
  } catch (killError) {
    host = { success: false, error: killError.message };
  }
  if (downloadId) {
    // Forget the dedup hints before the record is deleted, otherwise a
    // cancelled job's pages are skipped forever on the next retry.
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

// Best-effort: hand the task's scraped record to the native host so it lands as
// .metadata/<stem>.json beside the finished file. The extension's own DB dies
// with the profile; the sidecar does not. A Tor build, an absent host or a hub
// item simply leaves the media alone.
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
  // The Gecko/Tor build ships no host: yt-dlp and ffmpeg are OS processes that
  // would leave the circuit. Every call used to reach connectNative and fail
  // with "Attempt to postMessage on disconnected port", which read as a broken
  // install rather than a deliberate absence.
  // M-21: the marker may not have landed yet; await the truth before choosing.
  if (await torBuildReady()) {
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

    // The probe can take a second or three; counting it against the request's
    // timeout is what made a slow Tor check look like a slow host.
    currentTorSocks()
      .then((torSocks) => {
        // The pending entry is published before the message is posted: a host
        // that answers synchronously (a test port, a fast handshake) would
        // otherwise find nothing to resolve. The timer covers only the
        // host's answer, so it is armed after the message is on the wire.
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

// Full text for paywalled articles, cheapest source first. AMP variants and RSS
// feeds are unauthenticated channels publishers expose for SEO; archive.ph and
// Wayback cover pages those channels dropped. Soft (CSS) paywalls fall to a
// plain fetch with the captured session cookies.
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

// RSS <content:encoded> often carries the full article HTML for syndication.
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

// CDNs often serve the full page to search engine bots.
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

// Hard paywalls truncate server-side and hydrate the rest from an API; the
// embed JSON in the initial HTML often carries the full body.
function extractEmbeddedJsonText(html, pageUrl) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const tag of doc.querySelectorAll('script')) {
    const src = tag.getAttribute('src') || '';
    // Inline JSON has no src at all, so gating on the src regex skipped every
    // script this function exists to read. Only judge a script that has one.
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
      // Not JSON; the next script tag may be.
    }
  }
  return null;
}

async function fetchArticleText(pageUrl) {
  if (typeof DOMParser === 'undefined') {
    // MV3 service workers have no DOMParser (crbug.com/1056354, still open).
    // Every extractor below constructs one unguarded, so on Chromium without
    // the native host each lane failed inside its own try, and the caller
    // received the misleading 'No full text found ...'. Name the real
    // constraint instead; an offscreen-document extractor can layer on later.
    //
    // M-134, reviewed and held: the extractors are not dead code on Chromium —
    // they are the Gecko lane's implementation, alive wherever DOMParser
    // exists. The guard names the constraint for the build that lacks it;
    // deleting the extractors would kill the working lane to shorten the file.
    return {
      success: false,
      error: 'in-page HTML extraction is unavailable in this build (service workers '
        + 'have no DOM parser) - install the native host for full-text parsing'
    };
  }

  // What the last real fetch said. The lanes run in sequence, so this describes
  // the request that most recently explained the miss — the same signal
  // bypass.py's classify reads on the host.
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
    // The body is read even on a failure status: a 403 Cloudflare page carries
    // the markers that make the miss "blocked" instead of "no text".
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

  // One named lane per historical attempt group. The bodies are the original
  // ones; only the driving order and the recording around them changed.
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
      // Soft paywalls hide the rest of the DOM with CSS; the cookies captured
      // on scrape make the plain fetch see the server-rendered full text.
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
      // Cookie-metered sites: zero the view counter and refetch.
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
      // CDN bot variants often carry the untruncated page.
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

  // The advisor rotates this host's proven lanes to the front and demotes its
  // repeatedly-failing ones, on chrome.storage memory that outlives the worker
  // — the extension-side mirror of bypass.py's lane-memory.json. With empty
  // memory the order is exactly the historical one.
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

  // A miss says why rather than reading as "nothing found": the five kinds are
  // different facts and only one of them is the absence of text.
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
  const torSocks = await currentTorSocks();
  // The port can die during the await above — its onDisconnect has already run and
  // cleared nativePort — and postMessage on a dead port throws. Without this the
  // job stayed registered in nativeJobs forever with no events able to arrive.
  try {
    port.postMessage({ ...message, jobId, torSocks });
  } catch (error) {
    nativeJobs.delete(jobId);
    throw new Error(`native host is not accepting jobs (${error.message})`);
  }
  return jobId;
}

// Auto-download waits briefly before choosing. The player's own source is often
// a short preview that is visible to the sniffer before the real stream is, so
// deciding instantly is what saved 20-second clips. Explicit user downloads are
// never delayed or filtered by any of this.
const AUTO_DOWNLOAD_SETTLE_MS = 3000;
const autoDownloadTimers = new Map();

// The single best candidate for a page: a manifest if one was seen (it
// reconstructs the whole video), otherwise the largest real file. Trailers and
// previews are excluded while any real candidate exists.
function pickBestCandidate(candidates) {
  const usable = (candidates || []).filter(media =>
    media && media.url && !isSegmentMedia(media));
  if (usable.length === 0) {
    return null;
  }

  const manifest = usable.find(isManifestMedia);
  if (manifest) {
    return manifest;
  }

  const real = usable.filter(media => !PREVIEW_URL_PATTERN.test(media.url));
  const pool = real.length > 0 ? real : usable;
  return pool.slice().sort((a, b) => (b.size || 0) - (a.size || 0))[0];
}

// Scrape results include page links (e.g. /shorts/…); fetching one returns
// HTML, not a file. Fetch the page and return its best real media URL —
// full streams (manifests) rank above small preview clips via pickBestCandidate.
async function resolvePageToMedia(pageUrl, tabId) {
  // The HTML scrape is the only method that works without a live tab.
  // For onion URLs, the tabId is required so the scrape runs in-page.
  const plan = planScraping({ pageUrl, tabId, exclude: ["sniff", "harvest", "native"] });
  const found = await scrapeByMethod(plan[0]);
  // Phase 1 of docs/VDH-PARITY-PLAN.md: every capture path answers through the
  // same gate and consolidation, so a page link, a sniffer detection and a
  // scrape all fold renditions and refuse chrome the same way.
  let media = captureGateAndConsolidate(
    found.filter(v => v.kind === 'media' && v.url), pageUrl);
  if (media.length === 0 && tabId != null) {
    // Scrape failed (dynamic JS player). Fall back to the sniffer's detected
    // media for this tab — it watches for elements as they mount, which the
    // HTML scrape structurally cannot do.
    const detected = captureGateAndConsolidate(
      getDetectedMediaForTab(tabId).filter(m => m.url), pageUrl);
    if (detected.length > 0) {
      media = detected;
    }
  }
  if (media.length === 0) {
    return null;
  }
  // an array, not { media }: the ranking helper filters the list it is given.
  const best = pickBestCandidate(media);
  return best && best.url ? best : null;
}

// ---- Site titles -------------------------------------------------------------
// Some hosts describe the clip only in their own API. RedGifs is one: the page title
// names the niche, and the gif's real title comes from /v2/gifs/<slug>. Resolving it
// keeps filenames honest instead of "Niche page (3).mp4".
const siteTitleCache = new Map();
const siteMediaCache = new Map();
let redGifsToken = null;
let redGifsTokenExpiry = 0;

// Phase 2 of docs/VDH-PARITY-PLAN.md: the adapter knowledge base is read from
// the extension root at worker start (chrome's unpacked directory is the repo
// root; the firefox build stages a copy). The literals inside redgifsApi() are
// the fallback when the file is missing or the fetch fails, so the lane never
// hard-depends on the file.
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
    // The fallback literals keep the lane honest without the file.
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
  // The token lasts a day; refresh well before that.
  redGifsTokenExpiry = Date.now() + 20 * 60 * 60 * 1000;
  return redGifsToken;
}

// `api.redgifs.com/v2/gifs/<slug>` is a JSON metadata endpoint, not the clip. The
// sniffer sees it as the page's media because the player fetches it first, and
// downloading it directly is what produced "Server sent a non-media body for a
// video URL" on every RedGifs page. The JSON names the real file; return that.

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

// Only the JSON metadata endpoint is unwrapped: a /watch/ page URL is left alone
// so yt-dlp keeps its own RedGifs extractor, which also carries the title.
// 2.2.0 swapped this endpoint inside case 'download' only, which is why a RedGifs
// row still labelled "yt-dlp" kept failing: the yt-dlp row and the internal-engine
// fallback both reach the queue without passing that swap. Unwrapping in the queue
// entry point covers both, and the queue is where the extension name, the title
// and the extension are derived, so the row stops being called yt-dlp.mp4 too.


async function redGifsFileFor(url) {
  await loadAdapters();
  if (!url || !redgifsJsonUrlRe().test(url)) {
    return url;
  }
  const direct = await redGifsMediaUrl(url).catch(() => null);
  logNativeEvent('redgifs-resolve', direct ? { from: redactUrl(url), to: redactUrl(direct) } : { from: redactUrl(url), error: 'resolve failed' });
  return direct || url;
}

// The live tab showing a page, for a request that has no sender.tab. Exact page
// match first, then any tab on the same host: the tab is needed for its session
// and its resource history, not for its scroll position.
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
  // RedGifs has no title field; the clip is described by its tag list, which is
  // exactly what yt-dlp uses, so both paths name a clip the same way.
  const described = gif.title
    ? String(gif.title).trim()
    : (Array.isArray(gif.tags) ? gif.tags.filter(Boolean).join(' ') : '');
  const clean = described ? stripSiteSuffix(described.slice(0, 140), url) : null;
  siteTitleCache.set(slug, clean);
  return clean;
}

// Phase 1 of docs/VDH-PARITY-PLAN.md: capture-side gate and consolidation,
// one helper so every capture path answers the same way. The kind gate
// refuses site chrome at capture (named, counted in the funnel's postFilter
// stage); consolidation folds the renditions of one asset into a single
// entry (counted in the dedupe stage). Both counters ride the existing
// funnel shape — no new stage keys.
function captureGateAndConsolidate(list, pageUrl) {
  const kept = [];
  let gated = 0;
  for (const media of list || []) {
    const gate = ASSET_IDENTITY.kindGate(media);
    if (!gate.keep) {
      gated += 1;
      continue;
    }
    kept.push(media);
  }
  const consolidated = ASSET_IDENTITY.consolidate(kept, pageUrl);
  const collapsed = kept.length - consolidated.length;
  if (pageUrl && (gated || collapsed)) {
    funnelStage(pageUrl, 'postFilter', gated);
    funnelStage(pageUrl, 'dedupe', collapsed);
  }
  return consolidated;
}

async function queueBestForTab(tabId, mediaInfo) {
  const settings = await chrome.storage.local.get('autoDownloadEnabled');
  if (settings.autoDownloadEnabled === false) {
    return null;
  }

  // Every planned method contributes candidates, deduped by URL. The auto
  // path used to run the sniffer alone, which sees the DOM's <video> src and
  // not the player's own requests: a page whose player loads HLS behind a
  // low-quality fallback <video> offered nothing but the thumbnail rendition,
  // and that is what got queued and saved (6 minutes at 284x160). The
  // resource timeline carries the manifest the player actually used;
  // pickBestCandidate already ranks manifests above progressive files.
  const plan = planScraping({ tabId, exclude: ['scrape', 'native'] });
  const raw = [];
  for (const method of plan) {
    let found = [];
    try {
      found = await scrapeByMethod(method) || [];
    } catch (error) {
      console.warn('Auto-download candidate method failed:', method.method, error.message);
      continue;
    }
    raw.push(...found);
  }
  const domUrl = mediaInfo && mediaInfo.detectedUrl;
  if (domUrl) {
    // The DOM's own source still counts, even when the sniffer never saw it.
    raw.push({ url: domUrl, size: null, mimeType: '' });
  }
  // Phase 1 of docs/VDH-PARITY-PLAN.md: the kind gate refuses site chrome at
  // capture and consolidation folds the renditions of one asset into a single
  // entry, so the queue holds one asset per family instead of a fan-out.
  const candidates = captureGateAndConsolidate(raw, mediaInfo && mediaInfo.pageUrl);

  // The auto path is the only caller that does not go through the popup, so it
  // reports its own run-start; the popup does it for the buttons. A page that
  // keeps loading media re-reports on every batch, and the peak count stands.
  reportRunStart(mediaInfo && mediaInfo.pageUrl, candidates.length);
  // The auto path has no popup-side filter; the scanned stage carries the raw
  // page count, the candidates stage the post-filter count it actually saw.
  funnelStage(mediaInfo && mediaInfo.pageUrl, 'scanned', lastHarvestScanned.get(tabId) || candidates.length); funnelStage(mediaInfo && mediaInfo.pageUrl, 'candidates', candidates.length);

  // W5: on a miss, hydrate from session storage — after a worker eviction the
  // map is empty but the tab's history is not.
  let seen = seenAutoDownloadUrls.get(tabId);
  if (!seen) {
    seen = await hydrateSeenSet(tabId);
    seenAutoDownloadUrls.set(tabId, seen);
  }

  // A page that keeps loading more media (infinite scrolling) re-runs this pick
  // every batch, and the overall best has usually been claimed already: each
  // burst must take the best candidate not queued yet, up to the per-tab cap.
  const unseen = candidates.filter((media) => {
    // Identity, not raw url: token churn and rendition churn are the same
    // asset arriving twice, and the seen set must collapse them across
    // batches instead of queueing each fetch of it.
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
  if (PREVIEW_URL_PATTERN.test(winner.url) || IMAGE_ENDPOINT_PATTERN.test(winner.url)) {
    console.log('Auto-download: only a trailer/preview/image-endpoint was on offer, skipping', winner.url.slice(0, 80));
    return null;
  }
  const identity = ASSET_IDENTITY.identityFor(winner.url, mediaInfo && mediaInfo.pageUrl);
  const key = normalizeMediaUrl(winner.url);
  seen.add(identity.key);
  persistSeenSet(tabId, seen);

  // Prefer the item/card's own label. If two different assets in this tab still
  // share it, the later one gets an asset suffix instead of a browser "(1)".
  const title = mediaInfo && mediaInfo.itemTitle || null;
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

  // Check for higher quality variants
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
    pageUrl: mediaInfo && mediaInfo.pageUrl,
    tabId,
    scan: true
  });
}

// Three background tabs get players running without creating a large burst of
// media requests or making the user manage a window full of cards. Raised from 2
// to 3 on the operator's "3 at a time"; with CARD_CRAWL_REUSE_TAB the pool is a
// fixed set of tabs, not one tab per card.
const CARD_CRAWL_POOL_SIZE = 3;
// The operator's complaint is measured, not imagined: one crawl of a 178-card
// listing created 178 tabs, because crawlCardInTab opened a tab per card and
// closed it in its finally block. With reuse on, a pool slot keeps ONE tab and
// navigates it (chrome.tabs.update) for every card, so the ceiling on crawl tabs
// is CARD_CRAWL_POOL_SIZE for the whole job. The cost is state carry-over, which
// is why a reused tab gets its sniffer store cleared and a navigation floor
// (resetTabMedia + tabState.navStartedAt) before the next card is sniffed.
const CARD_CRAWL_REUSE_TAB = true;
// A reused tab is already status==='complete' from the previous card, so the
// load wait needs something other than the status flag to prove the new page is
// up. The URL moving off preUrl is the proof; this is the fallback grace for a
// card that navigates to a URL Chrome reports unchanged (redirect to itself).
const CARD_TAB_REUSE_SETTLE_MS = 2500;
// Clock slack allowed between navigation and the first sniffed entry, so a media
// request stamped a few ms before the nav decision survives the freshness floor.
const CARD_MEDIA_TS_SKEW_MS = 500;
// "Every video on this tab" is the promise the operator is owed. A 178-link listing
// capped at 60 leaves 118 videos nobody ever opened while the tab still says Completed,
// so callers can ask for the whole page: -1 (CARD_CRAWL_MAX_ALL) means no cap, and 0
// keeps meaning "none" for callers that switch the crawl off.
const CARD_CRAWL_MAX_ALL = -1;
const CARD_CRAWL_MAX_LIMIT = 500;
// Slow scripts get twenty seconds to load and six to expose media; polling at
// 300 ms catches lazy players promptly without constantly waking the worker.
const CARD_TAB_LOAD_TIMEOUT_MS = 20000;
const CARD_MEDIA_POLL_INTERVAL_MS = 300;
const CARD_MEDIA_POLL_TIMEOUT_MS = 6000;
// How long to keep waiting when the page has exposed a media URL that is
// obviously not the film. Measured on justthegays.tv with a real navigation and
// the page's own resource timeline (tmp/multi-from-one-tab.mjs): the manifest
// (`/p/<token>`, no extension, `application/vnd.apple.mpegurl`) arrived 2-10 s
// after load — 4 of 4 cards, worst 10 s — while the card's preview mp4 was
// already sniffed inside the first second. A 6 s wait therefore returned the
// preview on the slow cards, and the crawl queued a 52-103 KB clip as the film.
const CARD_MANIFEST_POLL_TIMEOUT_MS = 12000;
// A candidate the wire itself called video or audio is the strongest evidence
// there is that a page has a film. It still gets a short hold rather than an
// instant answer, because on this host the film URL is stamped
// `mimeType: "video/mp4"` (measured 2026-12-14 on cdn.gff.network/p/<token>) and
// a real HLS manifest would arrive within this window and outrank it. 3 s turns
// the 178-card cost of the unknown-size rule from 178 x 12 s into 178 x 3 s.
const CARD_MEDIA_CLAIM_MIN_WAIT_MS = 3000;
// A progressive asset at least this big is the film, not a teaser, so the wait
// may end without a manifest. Every preview measured on this host was 52,377 /
// 61,653 / 103,518 bytes; a 2-minute 720p progressive is ~15 MB, so 8 MB sits
// two orders of magnitude above the teasers and below any real short. A missing
// Content-Length is treated as final: holding an unknown-size direct mp4 for 12
// s every card costs 13 rounds x 12 s of crawl for no information.
const PROGRESSIVE_FINAL_MIN_BYTES = 8 * 1024 * 1024;
// A little slack beyond load + poll covers the HTML fallback and queue writes.
// Load (20 s) + manifest poll (12 s) + queue writes, with headroom for slow pages.
const CARD_TAB_TIMEOUT_MS = 40000;
// Twenty cards share two tabs; five minutes bounds a pass while allowing normal
// per-card retries. Expiry cancels the job instead of leaving workers running.
// Raised from 240 s with the manifest poll: 13 rounds x (20 s load + 12 s poll)
// is already over the old ceiling on the worst-case listing.
const CARD_CRAWL_OVERALL_TIMEOUT_MS = 300000;
// The listing read gets its own bound: the fetch behind it has a timeout, but a page
// that hangs the parser must not keep the job alive forever now that the crawl's own
// deadline is sized from the card count (which is only known after this read).
const CARD_CRAWL_COLLECTION_TIMEOUT_MS = 45000;
const CARD_TAB_LOAD_POLL_MS = 100;

const activeCardCrawls = new Map();

// One listing tab gets one scraper, and the scrapers are released with a gap
// between them. Releasing nine listing tabs at once means nine card pools and a
// hub that spends its entire worker budget inside the same second; the operator
// asked for slower-and-staggered over fast-and-colliding, so concurrency is 1 by
// default and the stagger is what stops the resulting downloads starting on the
// same tick. Both are per-request parameters, not constants, because the right
// number depends on how many listing tabs are open.
const LISTING_CRAWL_STAGGER_MS = 4000;
const LISTING_CRAWL_CONCURRENCY = 1;
const LISTING_CRAWL_TAB_LIMIT = 40;
// Twenty-five seconds of listing work per tab at the default ceiling; sized to
// the existing per-listing deadline (300 s) times a small sweep of tabs.
const LISTING_CRAWL_OVERALL_TIMEOUT_MS = 1500000;
const COMPLETED_TAB_GROUP_TITLE = 'Completed';
// The per-tab answers have to outlive the popup that asked for them: the worker
// sleeps between sweeps and "which tabs got scrapped, and how many payloads" is
// always asked after the fact.
const CRAWL_LEDGER_LIMIT = 120;
const crawlLedger = [];

// Numeric request parameters arrive from a popup, a harness, or a hand-typed
// DevTools call, so every one of them gets the same treatment: a fallback when
// absent or NaN, and a clamp. An unclamped concurrency of 400 is forty tabs
// opening at once, which is the exact behaviour this sweep exists to prevent.
function crawlIntParam(value, fallback, min, max) {
  const numeric = Number(value);
  const chosen = Number.isFinite(numeric) ? Math.floor(numeric) : fallback;
  return Math.max(min, Math.min(max, chosen));
}

// A fixed crawl deadline is a silent truncation: the page decides how long the crawl
// needs. Sized per card at 25 s — the measured worst case here is a 20 s load plus a
// 12 s manifest wait at pool 2, so two cards per 25 s of budget is generous but not
// unbounded — floored at the old 300 s constant and capped at four hours so a runaway
// listing still dies rather than owning the worker forever.
function cardCrawlBudgetMs(cardCount) {
  const n = Number.isFinite(cardCount) ? Math.max(0, Math.floor(cardCount)) : 0;
  return Math.min(4 * 3600 * 1000, Math.max(CARD_CRAWL_OVERALL_TIMEOUT_MS, n * 25000));
}

// Same argument one level up: one scraper per listing tab, each entitled to its own
// half hour, floored at the old sweep ceiling and capped at four hours.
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
    // Hub itemIds in queue order. A card's payload is only verifiable at the hub
    // by its itemId, and the hub has no lookup-by-URL route, so the ids have to
    // be carried out of the queue call or the read-back is impossible.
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
  // Session storage, not local: the ledger is this browser session's answer to
  // "what has already been scraped", and a browser restart retires the tabs it
  // refers to anyway. A tab id is only meaningful inside one Chrome process.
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
  // FAILED is retryable, and so is CAPPED: a tab whose page held more videos than the
  // run opened was not scraped, it was sampled. Filing it as done is how "Completed"
  // came to mean "a crawler visited" instead of "its videos are on disk".
  return crawlLedger.some(row => row.key === key && row.verdict !== 'FAILED' && row.verdict !== 'CAPPED');
}

// chrome.tabGroups does not exist on every runtime this extension runs on, and
// its permission is separate from `tabs`, so every call is guarded: a missing
// group API is a missing convenience, never a failed sweep.
async function moveTabToCompleted(tabId, title) {
  const name = title || COMPLETED_TAB_GROUP_TITLE;
  if (!chrome.tabs || typeof chrome.tabs.group !== 'function' ||
      tabId === null || tabId === undefined) {
    return false;
  }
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
    logFailure('moveTabToCompleted', error, { tabId, title: name });
    return false;
  }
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

// `force` is the teardown path (closeCardCrawlTabs) and the failed-card path.
// A pooled tab with keepAlive set survives an individual card, which is exactly
// what CARD_CRAWL_REUSE_TAB promises; without the force flag the pool would
// dissolve after its first card and the crawl would be back to a tab per card.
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
  // Teardown always forces: keepAlive is a per-card promise, not a job-lifetime
  // one, and a finished crawl must not leave its pool tabs open.
  await Promise.all(Array.from(job.openTabs.values(), tabState => {
    tabState.stopped = true;
    return closeCardCrawlTab(job, tabState, true);
  }));
}

const SICRY_LINK_LIMIT = 500;

// The listing's second link source: SICRY's Tor fetch, through the native host.
// It answers when the worker's own fetch is refused — Cloudflare serves the
// service worker a 403 challenge that the browser passes (measured on
// justthegays.tv) — and when the fetch is accepted but the page draws its cards
// by script. Absent host, absent SICRY, or a Tor timeout all degrade to "no
// extra links"; none of them fails the crawl. In the Tor build the native host
// is disabled by design, so this lane answers empty and the hub is the place
// that would have to run SICRY instead.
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

// Anchors the popup already read from the rendered page beat a static fetch:
// sites that need a click to draw their cards answer the fetch with a script
// shell and no hrefs at all. Empty supplied links fall back to the fetch, so
// the log keeps one event name and only the via field says which route ran.
// `stats` is an optional out-param the multi-tab sweep uses. The cap has always been
// applied while collecting, which made the reported link count mean "how many we chose
// to open" instead of "how many the page had" — an operator comparing a listing of 178
// against a row that said links=2 could not tell whether the page was thin or the cap
// was tight. stats.seen is every unique link found, stats.capped says the cap bit.
async function collectCardCrawlLinks(pageUrl, max, suppliedLinks, stats) {
  if (max === 0) {
    return [];
  }
  const cap = (!Number.isFinite(max) || max < 0) ? Infinity : max;
  let rawLinks;
  let viaSicry = false;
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
      // A refused fetch is not a page with no links. SICRY asks the same URL from
      // a Tor exit, which is a different principal to the WAF than the worker.
      const rescued = await sicryLinksFor(pageUrl);
      if (rescued.length === 0) {
        throw new Error(`Could not read listing (HTTP ${response.status})`);
      }
      rawLinks = rescued;
      viaSicry = true;
    } else {
      rawLinks = extractVideoPageLinks(await response.text(), pageUrl).map(link => link.url);
      if (rawLinks.length === 0) {
        const rescued = await sicryLinksFor(pageUrl);
        if (rescued.length > 0) {
          rawLinks = rescued;
          viaSicry = true;
        }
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
      // The same rules the static listing pass applies, because a page is free
      // to advertise anything its anchors point at.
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
  }
  logNativeEvent('card-links', { pageUrl: redactUrl(pageUrl), via: useDom ? 'dom' : (viaSicry ? 'sicry' : 'fetch'), links: rawLinks.length, unique: seenKeys.size, cap, ...boundedSample(selected) });
  return selected;
}

async function waitForCardTabComplete(job, tabState, nav) {
  const started = Date.now();
  while (Date.now() - started < CARD_TAB_LOAD_TIMEOUT_MS) {
    ensureCardCrawlActive(job, tabState);
    const tab = await chrome.tabs.get(tabState.tabId);
    if (tab && tab.status === 'complete') {
      // On a fresh tab 'complete' is the whole answer. On a reused tab it is not:
      // the tab has been 'complete' since the previous card, so the same flag
      // returns the OLD page the instant navigation is requested. Proof of the
      // new page is the URL having moved off preUrl; the settle grace covers a
      // card that redirects to its own URL, where the URL never differs.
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

// The wait decision for one poll of a card tab, factored out so testing the
// budget does not need twelve seconds of wall clock. A manifest ends the wait;
// otherwise a progressive is only the answer if it is big enough to be the film.
// An UNKNOWN size is deliberately not an answer any more. The old rule
// (`size === null` → final) was written for a direct mp4 whose Content-Length is
// missing, and it is what produced 178/178 NO PAYLOAD on justthegays.tv: that
// host sniffs its card preview inside the first second with `size: null`, so the
// wait ended at ~300 ms on every card (`manifests=0`, `sizes=["?"]` in the
// ledger), the preview was handed to the queue, isPageShapedCandidate vetoed the
// extension-less preview URL, and nothing downloaded. Holding those cards for
// the manifest window is the whole point of the budget.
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
    // Nothing but unknown-size candidates. A wire claim of video/* or audio/*
    // settles after the short hold; anything vaguer holds to the manifest
    // budget, which detectCardMedia enforces by returning the last list it saw.
    const claimed = real.some(item =>
      /^(?:video|audio)\//i.test(String(item.mimeType || '')));
    return (claimed && elapsedMs >= CARD_MEDIA_CLAIM_MIN_WAIT_MS) ? 'final' : 'wait';
  }
  return elapsedMs >= CARD_MEDIA_POLL_TIMEOUT_MS ? 'nothing' : 'wait';
}

// Clear one tab's sniffer store. The reused-tab path does NOT clear on
// navigation: freshness is a read-time decision (freshSince), harvest stamps at
// harvest time, the page's own resource timeline resets with the document, and
// the per-tab store is bounded by MAX_MEDIA_PER_TAB. This is the explicit reset
// for a caller that needs one, and it is what a tab's store looks like again when
// the crawl force-closes a failed lane's tab (chrome.tabs.onRemoved).
function resetTabMedia(tabId) {
  if (tabId == null) {
    return false;
  }
  detectedMediaByTab.set(tabId, new Map());
  // No scheduleDetectedMediaPersist() here on purpose: the session blob is a
  // cache that the next real media write on that tab rewrites anyway, and a
  // cleared-but-not-yet-persisted tab is a smaller risk than a persist call
  // inside the navigation path (a stubbed or non-promise storage.set used to
  // throw from inside the fake-timer queue in tests).
  return true;
}

// Freshness floor for a tab's sniffed media. On a reused crawl tab the store can
// still hold the previous card's entries (clearing is best-effort; harvest stamps
// at harvest time), and an entry stamped before THIS card's navigation is not
// evidence about this card. tabState.navStartedAt is set where the navigation is
// issued, so the floor needs no clock other than the worker's own.
function freshSince(list, tabState) {
  const floor = (tabState && tabState.navStartedAt) ?
    tabState.navStartedAt - CARD_MEDIA_TS_SKEW_MS : 0;
  const all = list || [];
  if (!floor) {
    return all;
  }
  const fresh = all.filter(item =>
    !item || !item.timestamp || item.timestamp >= floor);
  // The floor must never empty the list. An entry with no timestamp, or a store
  // whose clock predates this worker (media restored from session storage after
  // a worker restart), is better queued than thrown away — and a card that loses
  // its only candidate downloads nothing.
  return fresh.length > 0 ? fresh : all;
}

async function detectCardMedia(job, tabState) {
  const started = Date.now();
  // Returning on the first non-empty list was wrong: a card's preview is
  // sniffed within the first second, so the manifest arriving a moment later was
  // never seen and the preview got queued instead. Wait for a manifest or a
  // non-preview video; keep the previews only as the fallback.
  // The second half of that bug is the preview itself: this host's preview is
  // `/media/<2>/<64-hex>.mp4`, which matches neither PREVIEW_URL_PATTERN nor
  // isManifestMedia, so it counted as a real asset and ended the wait at ~300 ms.
  // Size is the only signal that separates it from a film, so the wait now ends
  // on a manifest, or on a progressive big enough to be the film, and otherwise
  // keeps polling to the manifest budget.
  // Freshness floor: on a reused tab, an entry stamped before this card's
  // navigation belongs to the card that had the tab before it.
  let previews = [];
  while (Date.now() - started < CARD_MANIFEST_POLL_TIMEOUT_MS) {
    ensureCardCrawlActive(job, tabState);
    const media = freshSince(sniffMedia(tabState.tabId), tabState);
    if (media.length > 0) {
      // 'manifest' / 'final' end the wait with this list, 'nothing' ends it once
      // the short budget is spent, 'wait' keeps polling for the manifest.
      if (cardMediaPollVerdict(media, Date.now() - started) !== 'wait') {
        return media;
      }
      previews = media;
    }
    await cardCrawlDelay(CARD_MEDIA_POLL_INTERVAL_MS);
  }
  return previews;
}

// The hub's own refusal, moved forward into the queue. A page-shaped URL that
// nothing claims as media — no container in the name, no video/audio MIME type,
// no manifest, no segment list — is a page the sniffer or the scrape walked past.
// Quoting the failure this prevents, from the live hub on 2026-12-14:
// url https://justthegays.tv/embed/blain-summers-...-duazm came back
// errorClass=hub-internal errorCode="not-a-file: markup body under a media URL
// (session-gated host? retry from the page tab)" with bytesDone 0 and a .part
// file left on disk. The hub was right; the queue should not have asked.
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
  // One film, two candidates: with the player up, the crawl saw the manifest and
  // the preview together and queued both — quoted at 10:26:30 as
  // `"candidates":2,"queued":2` for a single card — so the library gained a
  // 61 KB duplicate beside the real asset. When a manifest is present, a sibling
  // progressive under the teaser cutoff is that card's preview, not a second
  // asset, so it is dropped here rather than at the queue. A progressive large
  // enough to be a distinct video survives.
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
  // Every card on the site shares one <title>, so the page title alone names
  // the whole batch the same and the files land as "(1)".."(60)". The card
  // page's own slug is the per-asset identity; the page title stays only as
  // the last resort and then always takes the id suffix.
  const pageSlug = slugTitleFromUrl(pageUrl);
  // A card that queues nothing is the common complaint on this site and it used
  // to be undiagnosable: addToQueue returns null for six different reasons and
  // the crawl only logged the count. `report` is the reason slot the engine
  // already supports (junk / previewSuperseded / signatureExpired / stale /
  // deduped); collecting one per candidate is what puts the reason in the log.
  const reports = [];
  for (const item of selected) {
    ensureCardCrawlActive(job, tabState);
    // A urls list whose only entry is a page is not a segments job: the card
    // advertised the page it crawled, so a urls of [pageUrl] would fetch HTML
    // into the segment reader. Drop the segments and hand the page to the queue
    // instead, which is how a page-shaped card item is meant to be queued.
    let mediaUrl = item.url;
    let segmentUrls = item.urls || null;
    if (segmentUrls && segmentUrls.length === 1 && looksLikePageUrl(segmentUrls[0])) {
      if (looksLikePageUrl(mediaUrl)) {
        mediaUrl = segmentUrls[0];
      }
      segmentUrls = null;
    }
    if (isPageShapedCandidate(item, mediaUrl, segmentUrls)) {
      // Counted as rejected, so the card's own log line still balances: this is
      // a page the crawl passed, not a file it failed to fetch.
      reports.push({ url: mediaUrl.slice(0, 120), why: 'pageOnly' });
      continue;
    }
    const ownTitle = item.itemTitle || item.title || null;
    const report = {};
    const id = await downloadEngine.addToQueue({
      url: mediaUrl,
      urls: segmentUrls,
      filename: item.filename || filenameFromUrl(mediaUrl),
      title: ownTitle || pageSlug || item.pageTitle || null,
      // Only an explicit per-item title is trusted to stand alone: a slug can
      // repeat across cards, so it still takes the identity suffix.
      uniqueSuffix: !ownTitle,
      site: item.site || deriveSiteName(pageUrl),
      tags: item.tags || null,
      pageUrl,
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
  // Carry the ids up to the job as well as out to the log: the sweep's caller
  // cannot ask the hub "what became of this payload" without the itemId, and the
  // crawl response is the only thing that survives back at the caller. The flat
  // job list is the tab's total; per-card attribution needs idSink, because two
  // cards sharing the pool append to the same list and a slice of it is theirs
  // both (measured: one card reported the other card's id).
  if (job && Array.isArray(job.cardQueueIds)) {
    job.cardQueueIds.push(...ids);
  }
  if (Array.isArray(idSink)) {
    idSink.push(...ids);
  }
  // The reason each refused candidate was refused is the difference between
  // "this page has no video" and "we found it and the queue said no" — and
  // logNativeEvent only reaches the optional native host. reportSink carries it
  // back to the caller (the sweep's PER_CARD line) without the host.
  if (Array.isArray(reportSink)) {
    reportSink.push(...reports);
  }
  return queued;
}

// pmvhaven raises a blocking window.alert from its player init ("Unable to cast.
// Make sure you have a Chromecast on your network.") whenever its Chromecast
// discovery finds no device. A native dialog parks the page's JavaScript until
// someone presses OK, so the play-button click at content.js:587 never returns,
// the real player never starts, and the sniffer is left with only the preview
// rendition. Tor Browser has no Chromecast support at all, so this fires on
// every card there, which is a second reason Tor detection can come back empty.
// Content scripts run in an isolated world and cannot shadow a page's alert, so
// the stub has to be installed in the page's own world (world: 'MAIN').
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
        // Only alert: confirm/prompt carry return values the page depends on,
        // and silently answering them would change site behaviour further than
        // simply not blocking does.
        globalThis.alert = () => {};
        return true;
      }
    });
    return true;
  } catch (error) {
    // Runtimes that reject the world: 'MAIN' key (Chrome below 110, older Firefox
    // builds of the scripting API) keep the blocking dialog. The crawl still
    // runs because content.js defers the click, so this is a degradation and
    // not a failure.
    return false;
  }
}

// `lane` is the pool slot's persistent tab (runCardCrawl). With
// CARD_CRAWL_REUSE_TAB the lane's tab is navigated instead of recreated, so a
// 178-card pass leaves three tabs open instead of touching 178. Without a lane
// (or with reuse off) the old one-tab-per-card path runs unchanged.
async function crawlCardInTab(job, url, lane) {
  const reuse = CARD_CRAWL_REUSE_TAB && !!lane;
  const tabState = reuse ? lane : { tabId: null, stopped: false, removal: null };
  // The lane outlives the card: reset the per-card flags the timeout and close
  // paths set, or the second card on a lane is born already stopped.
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
      // A reused tab must not sniff the previous card: detectedMediaByTab is
      // keyed by tabId, so the store is cleared at navigation and the freshness
      // floor (freshSince) stays as the belt for entries the clear cannot see.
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
    // Install the page-world alert stub before the wake message, not after: the
    // site's dialog is raised by the click inside wakeForSniff, so by the time
    // that round trip returns the tab is already parked on the dialog.
    const dialogs = await suppressPageDialogs(tabId);
    ensureCardCrawlActive(job, tabState);
    // A content script that was never injected rejects sendMessage, which this
    // round trip used to discard; without the answer there is no way to tell a
    // page with no player from a page whose player nobody asked to start.
    const wake = await chrome.tabs.sendMessage(tabId, { action: 'wakeForSniff' }).catch(() => null);
    logNativeEvent('card-wake', {
      pageUrl,
      tab: tabId,
      answered: wake !== null && wake !== undefined,
      started: (wake && wake.started) || 0,
      dialogs
    });
    ensureCardCrawlActive(job, tabState);

    // The plan says which methods run for this context, in order; the helpers
    // say what each one does. The native host is skipped (the crawl stays in-
    // extension), and the scrape is conditional on nothing downloadable being
    // seen.
    const plan = planScraping({ tabId, pageUrl, exclude: ['native'] });
    let media = [];
    let downloadable = [];
    let scrapedFrom = false;
    let sniffed = 0;
    for (const method of plan) {
      if (method.method === 'sniff') {
        // The polling sniff: detectCardMedia waits for a manifest before giving up.
        media = await detectCardMedia(job, tabState);
        ensureCardCrawlActive(job, tabState);
        sniffed = media.length;
        continue;
      }
      const result = await scrapeByMethod(method);
      if (method.method === 'harvest') {
        // The page's own resource timeline also lists requests made before this
        // worker attached — the player's fetch is exactly that when the click
        // landed a moment after the tab was created. Re-read the sniff after it.
        media = freshSince(sniffMedia(method.tabId), tabState);
        downloadable = captureGateAndConsolidate(
          media.filter(item => item && item.url && !isImageMedia(item)), pageUrl);
        scrapedFrom = downloadable.length === 0;
        continue;
      }
      if (method.method === 'scrape') {
        // A card page requests 35-53 thumbnails long before it requests one frame
        // of video, so "did the sniffer see anything at all" was never false and
        // the scrape fallback never ran: 80 crawl tabs on this install each
        // reported sniffed:35-53 and queued:0. The question is whether anything
        // seen is a file to download.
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
      // The two numbers that were missing when the crawl queued a 52 KB teaser as
      // a 35-minute film: whether a manifest was seen at all, and how big the
      // candidates are. `downloadable:1` alone could not tell a teaser from a
      // feature, which is why every "nothing happened" needed a new probe.
      manifests: downloadable.filter(item => isManifestMedia(item)).length,
      sizes: downloadable.slice(0, 6).map(item =>
        (item.size === null || item.size === undefined ? '?' : item.size)),
      scraped: scrapedFrom ? downloadable.length : 0,
      ...boundedSample(downloadable.map(item => item.url))
    };
    logNativeEvent('card-media', mediaDetail);
    ensureCardCrawlActive(job, tabState);
    if (downloadable.length === 0) {
      // A tab that was visited, held open for the sniff window, and produced nothing
      // gets its own line: without it a crawl that found no video and a crawl that
      // never started look the same in the log.
      logNativeEvent('card-empty', { pageUrl: redactUrl(pageUrl), tab: tabId, sniffed });
    }
    const cardIds = [];
    const cardReports = [];
    const queuedCount = await queueCardMedia(job, tabState, downloadable, pageUrl, cardIds, cardReports);
    // The same numbers leave through the ledger as through the native port,
    // because the native port is optional here and "how many payloads did this
    // tab produce" has to be answerable from the extension alone.
    if (Array.isArray(job.cards) && job.cards.length < 80) {
      job.cards.push({
        pageUrl: redactUrl(pageUrl),
        sniffed,
        downloadable: downloadable.length,
        manifests: mediaDetail.manifests,
        sizes: mediaDetail.sizes,
        // Why a card that found something still queued nothing: addToQueue's own
        // refusal key (junk / previewSuperseded / signatureExpired / stale /
        // deduped) or 'pageOnly' from the queue-side veto. Without this the only
        // way to answer "did the page have a video?" was another probe run.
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
    // A card that threw — load timeout, wedged navigation, a tab that died —
    // forfeits its lane's tab: the next card on that slot gets a fresh one
    // instead of inheriting a page that just failed to finish. A healthy card
    // keeps the tab, which is the whole no-178-windows promise.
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
    // One lane object per worker: with reuse on, that object owns exactly one tab
    // for the whole job, so the number of tabs the crawl ever touches equals the
    // pool size (CARD_CRAWL_POOL_SIZE), not the card count.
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

// Surfaces are wired once per worker lifetime; listener registration dies with
// the worker and every start re-runs this block.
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
  if (alarm.name === 'storageQuotaCheck') {
    // Nothing is attached to this promise, so a rejection here is an unhandled
    // rejection at worker level and the pass is simply lost.
    try {
      await downloadEngine.storage.checkStorageQuota();
      await memoryManager.checkMemoryUsage();
      // Per-host Referer rules are idle-swept here too: a rule whose host has not
      // flowed for N minutes is dropped even if no new arm happens in between.
      await gcHostRefererRules().catch(() => {});
    } catch (error) {
      console.warn('Storage quota pass failed:', error.message);
    }
  }
});

// This extension is loaded UNPACKED from a network share, so a new version sits on disk
// until someone presses Reload in chrome://extensions. Three separate "it is still dead"
// reports were exactly that: the files were fixed and the worker was still running the
// old one. onInstalled fires on install and on update, and chrome.runtime.reload() restarts
// the extension, so the new worker is live without a manual click.
//
// The stored marker is what makes it safe. Chrome can fire onInstalled again after a
// reload of an unpacked extension, and an unguarded reload() is a loop that starves the
// download queue forever: one reload per version this worker has not already reloaded for.
// The write is awaited before the reload so the marker is committed even if the restart
// lands in the same tick.
//
// Cost, stated honestly: a reload mid-download drops this worker's in-memory task map,
// which leaves the file in the browser download folder instead of the library. That is
// the same shape as a worker death, and the size-and-path receipt plus statFile expiry
// make the next pass re-queue it instead of losing it.
async function maybeSelfReload(details) {
  const version = chrome.runtime.getManifest().version;
  const stored = await chrome.storage.local.get(['selfReloadVersion']);
  if (stored && stored.selfReloadVersion === version) {
    // Already reloaded for this version: nothing to do, and no second reload.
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
    // Fire and forget: a reload that fails must not leave an unhandled rejection, and
    // the worker that is already running keeps working either way.
    Promise.resolve(maybeSelfReload(details)).catch(() => null);
  });
}

async function initialize() {
  try {
    // A previous worker lifetime may have left per-host Referer session rules behind.
    // They are wiped here so the store starts clean; fresh rules are re-armed per
    // task by armHostRuleForTask.
    await clearHostRules().catch(() => {});
    await downloadEngine.initialize();
    await restoreDetectedMedia();

    // Seed the badge's hub count from the rows a previous worker life parked
    // on the hub: a job the hub is still running is still a job, and the SSE
    // stream will settle it one way or the other.
    const parkedRows = await downloadEngine.storage.getAllDownloads().catch(() => []);
    hubActiveJobs = (parkedRows || []).filter(row => row && row.status === 'hub-queued').length;
    updateActionBadge();

    const settings = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
    await chrome.storage.local.set({ ...DEFAULT_SETTINGS, ...settings });

    await adFilterEngine.syncWithSettings();

    chrome.alarms.create('storageQuotaCheck', { periodInMinutes: 5 });

    // Real-time hub progress/completion. It is a no-op unless the hub is enabled,
    // it re-pairs on its own when the hub restarts or moves port, and it is not
    // awaited: a dead hub must not hold up startup, and the probe budget across
    // every candidate port is longer than a worker start should ever block.
    connectHubEvents().catch(() => {});

    console.log('Ablierated Media Downloader initialized');
    // Which version is actually running was the fact that cost three rounds of arguing
    // in the field, and a console.log in a service worker nobody can read. The host log
    // survives the worker, so every later event line can be dated to a version.
    if (!(await torBuildReady())) {
      logNativeEvent('worker-start',
        `version ${chrome.runtime.getManifest().version} host reachable`);
    }
  } catch (error) {
    await logFailure('initialize', error);
  }
}

// M-13: a well-formed file:// URL from an absolute path, or null. Backslashes
// fold to slashes, a drive letter keeps the three-slash form, and spaces,
// '#' and non-ASCII ride percent-encoded so the player opens the file the
// record names and nothing beside it.
function toFileUrl(candidate) {
  const raw = String(candidate || '').replace(/\\/g, '/');
  if (!raw) return null;
  const windows = /^[a-zA-Z]:\//.test(raw);
  const posix = raw.startsWith('/') && !raw.startsWith('//');
  if (!windows && !posix) return null;
  return encodeURI(windows ? `file:///${raw}` : `file://${raw}`);
}

// The message router's table: one row per action, one handler per body. The
// handlers live in lib/msg-*.js (inlined into this file by the build); adding
// an action is a row here plus a handler there, not another branch in a giant
// switch. Keys are the wire contract: the UIs send these exact strings.
const MESSAGE_HANDLERS = {
  'downloadProgress': handleMsgSelfBroadcast,
  'downloadComplete': handleMsgSelfBroadcast,
  'downloadFailed': handleMsgSelfBroadcast,
  'crawlCardsProgress': handleMsgSelfBroadcast,
  'driveScroll': handleMsgDriveScroll,
  'runStart': handleMsgRunStart,
  'funnelReport': handleMsgFunnelReport,
  'ensureSniffer': handleMsgEnsureSniffer,
  'download': handleMsgDownload,
  'saveSiteTokens': handleMsgSaveSiteTokens,
  'downloadInlineData': handleMsgDownloadInlineData,
  'mediaDetected': handleMsgMediaDetected,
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
};

function handleMessage(request, sender, sendResponse) {
  const respond = (payload) => {
    try {
      sendResponse(payload);
    } catch (error) {
      // Port closed; safe to ignore.
    }
  };

  // M-10: only this extension's own contexts drive the worker. A foreign
  // sender.id (another extension that shares a connectable surface) gets
  // nothing — no tab inference, no storage credentials, no injection.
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
    // Last line: whatever threw inside a handler names its action here, so a
    // failure that no specific site wired still lands in the log with its entry point.
    logFailure(`message:${(request && request.action) || 'unknown'}`, error);
    respond({ success: false, error: error.message });
  });

  // M-133, reviewed and held: true is returned unconditionally because every
  // branch answers either synchronously or through respond() later, and the
  // port stays open until the worker dies either way. Per-branch tracking
  // would mean touching every branch boundary — a false for one of them
  // silently drops its later answer — to save one open-port entry per message.
  return true;
}

// >>> cenc.js (generated by scripts/build-background.mjs -- edit cenc.js) >>>
// cenc.js -- MPEG-CENC / cbc1 AES-CTR decryption of fragmented MP4, in-page.
//
// The Widevine licence hands back content keys; this turns those keys into
// plaintext samples. It parses the ISO-BMFF boxes it needs (moov/trak/mdia/minf/
// stbl/stsd/encv/sinf/schm/tenc for the default KID, sinf/senc or moof/trun+saiz+
// saio for the per-sample IVs and subsample map) and rewrites the sample data.
//
// Scope: 'cenc'/'cens' (AES-CTR, 8-byte IV) are the tested paths. 'cbcs' (AES-CBC,
// 16-byte IV) uses the same walker and decrypts via WebCrypto AES-CBC, but has not
// been exercised against a real cbcs stream — treat it as best-effort.
//
// No imports: this file is concatenated into background.js by the build so the
// Gecko target can keep loading a classic script.

const CENC_SCHEME_CTR = new Set(['cenc', 'cens']);
// cbcs/cbc1 route through the same code path with AES-CBC, but only cenc/cens
// are exercised by the tests, so treat them as the supported set.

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

// Walks the boxes at one level and returns {type, start, bodyStart, end} entries.
// Malformed lengths are clamped rather than trusted, so a lying size cannot walk
// the parser off the end of the buffer.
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

// FullBox: version and flags live in the first 4 body bytes.
function fullBoxVersion(bytes, box) {
  return bytes[box.bodyStart];
}

// tenc -> { ivSize, kid, constantIv }
//
// The box is version/flags(4), then four 1-byte fields (reserved or crypt/skip,
// isProtected, ivSize) and the 16-byte KID. Implementations disagree on whether
// one or two bytes precede isProtected in v0, so the KID is located from the end
// of the box, which is stable across both readings.
function parseTenc(bytes, box) {
  const body = bytes.subarray(box.bodyStart, box.end);
  if (body.length < 20) {
    return null;
  }
  const version = body[0];
  // Layout, forward from the full box: version/flags(4), reserved(1), and for v1
  // the crypt/skip pattern byte, then isProtected(1), ivSize(1), KID(16), and --
  // when isProtected && ivSize == 0 -- a length-prefixed constant IV. Reading the
  // KID back from the end of the box misreads it whenever a constant IV is
  // present, because that IV is the last 16 bytes and looks exactly like a KID.
  let cursor = 4;
  let pattern = 0;
  if (version === 1) {
    pattern = body[cursor + 1];
    cursor += 2;
  } else {
    // v0 has one reserved byte per spec, but muxers that write two are common
    // enough that the layout is detected instead of assumed. The box length
    // decides when there is no constant IV: one-byte + KID = 19 body bytes past
    // the version/flags word, two-byte = 20. With a constant IV the fields
    // decide, and the spec-conformant one-byte reading is preferred when the
    // fields fit it.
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
    // ivSize stays 0: with a constant IV, senc carries only the subsample map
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

// Locates the single encryption description in an init segment. Real streams
// carry one active KID per track; multi-KID playlists need lmsg/tenc switching,
// which is not handled here and is reported rather than guessed at.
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
      // VisualSampleEntry carries a fixed 78-byte field block before its child
      // boxes; AudioSampleEntry carries 28. Reading from the wrong offset finds
      // the payload half-way through and reads a KID out of video metadata.
      const childStart = sample.type === 'encv'
        ? sample.bodyStart + 78
        : sample.bodyStart + 28;
      const sinf = findBox(bytes, childStart, sample.end, 'sinf');
      if (!sinf) continue;
      const schm = findBox(bytes, sinf.bodyStart, sinf.end, 'schm');
      const schi = findBox(bytes, sinf.bodyStart, sinf.end, 'schi');
      if (!schm || !schi) continue;
      // schm is a FullBox: version/flags(4) then the 4-byte scheme.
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

// senc -> [{ iv, subsamples: [{clear, protected}] }]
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
      // subsample_count is uint16; each entry is clear(2) + protected(4).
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
  // Odd-length hex drops its final nibble; floor instead of letting the
  // constructor truncate so the intent is visible and the length is explicit.
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return out;
}

// CENC places the 8-byte IV at the START of the 16-byte counter block and
// counts blocks in the low 64 bits. Left-padding the IV instead puts it in the
// wrong half and every block after the first decrypts to noise.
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


// WebCrypto AES-CBC strips PKCS#7 padding from the last block, which is wrong for
// CENC: cbcs encrypts whole 16-byte blocks with no padding at all. A 16-byte-in,
// 16-byte-out block decrypt is required, so the AES-128 core is here (content
// keys are 16 bytes; anything else falls back to WebCrypto).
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
  // state[r][c] = byte r + 4c, as FIPS-197 defines it
  const state = [];
  for (let c = 0; c < 4; c++) {
    state[c] = [];
    for (let r = 0; r < 4; r++) state[c][r] = input[r + 4 * c] ^ roundKey[160 + r + 4 * c];
  }

  for (let round = 9; round >= 1; round--) {
    // InvShiftRows: row r rotates right by r
    const shifted = [];
    for (let c = 0; c < 4; c++) shifted[c] = state[c].slice();
    for (let r = 1; r < 4; r++) {
      for (let c = 0; c < 4; c++) shifted[(c + r) % 4][r] = state[c][r];
    }
    for (let c = 0; c < 4; c++) {
      // InvSubBytes + AddRoundKey
      for (let r = 0; r < 4; r++) state[c][r] = AES_INV_SBOX[shifted[c][r]] ^ roundKey[round * 16 + r + 4 * c];
    }
    // InvMixColumns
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


// cbcs pattern: only `crypt` of every `crypt + skip` 16-byte blocks are
// encrypted; the rest travel in the clear. Each encrypted block chains from the
// previous one, starting at the constant IV, so the chain is per sample.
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

// Decrypts one sample. For AES-CTR the keystream is a single stream over the
// sample: it starts at the sample IV and advances by BYTES, continuing across
// clear runs and across subsamples. Restarting it at block 0 for each protected
// run (or ignoring the intra-block offset after a clear prefix) corrupts
// everything after the first clear byte, which decodes as a broken first frame.
//
// Advancing by bytes is implemented by decrypting the whole sample from the IV
// and using only the bytes that land in protected runs — the keystream position
// is then correct by construction.
async function decryptSample(sample, entry, keyBytes, scheme, _ivSize, track) {
  const isCtr = CENC_SCHEME_CTR.has(scheme);

  if (isCtr) {
    const wholePlain = await aesCtrDecrypt(keyBytes, entry.iv.subarray(0, 8), sample);
    if (!entry.subsamples || entry.subsamples.length === 0) {
      return wholePlain;
    }
    // Splice: clear runs keep the original bytes, protected runs take the
    // decrypted byte at the same position.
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

  // cbcs/cbc1: each protected run is a CBC chain; the IV for the first is the
  // sample IV, and later runs continue from the previous block's ciphertext.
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
      // The next run chains from this run's last CIPHERTEXT block. Reading it
      // out of `out` took the plaintext, which decrypts the next run wrongly.
      // Only take the last 16 bytes when the run actually carries them: a short
      // run's last 16 bytes ending at protectedEnd would include clear-run bytes.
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

// Decrypts a whole fragmented segment. Returns { bytes, written } where a zero
// `written` means the segment carried no protected samples.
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

      // Sample data starts at tfhd's base_data_offset when present, otherwise at
      // the moof, then trun's own data_offset shifts it. Ignoring data_offset is
      // what pointed the reader at the mdat header and produced zero written.
      let baseDataOffset = (tfFlags & 0x1) ? readU64(bytes, tfhd.bodyStart + 8) : moof.start;
      const senc = findBox(bytes, traf.bodyStart, traf.end, 'senc');
      if (!senc) continue;
      const entries = parseSenc(bytes, senc, track.ivSize ?? 8);
      const trun = findBox(bytes, traf.bodyStart, traf.end, 'trun');
      if (!trun) continue;

      const trFlags = readU32(bytes, trun.bodyStart) & 0xffffff;
      const sampleCount = readU32(bytes, trun.bodyStart + 4);
      let pos = trun.bodyStart + 8;
      if (trFlags & 0x1) {
        // Signed offset from baseDataOffset; a negative value is legal.
        const raw = readU32(bytes, pos);
        const signed = raw & 0x80000000 ? raw - 0x100000000 : raw;
        baseDataOffset += signed;
        pos += 4;
      }
      if (trFlags & 0x4) pos += 4;  // first_sample_flags

      // tfhd default_sample_size, when present, applies to every sample that a
      // trun does not size itself.
      let defaultSize;
      if (tfFlags & 0x10) {
        let tfPos = tfhd.bodyStart + 4 + 4;            // version/flags + track_ID
        if (tfFlags & 0x1) tfPos += 8;                 // base_data_offset
        if (tfFlags & 0x2) tfPos += 4;                 // sample_description_index
        if (tfFlags & 0x8) tfPos += 4;                 // default_sample_duration
        if (tfFlags & 0x10) { defaultSize = readU32(bytes, tfPos); }
      }

      let dataPos = baseDataOffset;
      for (let i = 0; i < sampleCount && i < entries.length; i++) {
        let size = defaultSize;
        if (trFlags & 0x100) { pos += 4; }             // sample_duration
        if (trFlags & 0x200) { size = readU32(bytes, pos); pos += 4; }
        if (trFlags & 0x400) { pos += 4; }             // sample_flags
        if (trFlags & 0x800) { pos += 4; }             // sample_composition_time_offset
        if (size === undefined) break;
        const end = Math.min(dataPos + size, bytes.length);
        if (end <= dataPos) break;
        const plain = await decryptSample(
          bytes.subarray(dataPos, end), entries[i], key, track.scheme, track.ivSize, track);
        // M-32: a truncated or mis-sized sample used to surface as a bare
        // RangeError from output.set. Name the failure at the sample instead.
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
  return { bytes: output, written };
}

// Convenience: derive the key map the decryptor wants from a licence result.
function keysByKidFromLicense(keys) {
  const map = new Map();
  for (const entry of keys || []) {
    if (!entry || !entry.key) continue;
    if (entry.type && entry.type !== 'CONTENT') continue;
    map.set(String(entry.kid || '').toLowerCase(), hexToBytes(entry.key));
  }
  return map;
}
// <<< cenc.js <<<

// >>> lib/adaptive-throttle.js (generated by scripts/build-background.mjs -- edit lib/adaptive-throttle.js) >>>
// lib/adaptive-throttle.js -- per-host pacing: a token bucket plus the retry
// backoff with jitter.
//
// Extracted from background.js so this can be require()d directly instead of
// reached through a whole-sandbox VM load. Both browser targets still get one
// copy: scripts/build-background.mjs inlines this file into background.js
// between its sentinels, exactly as it does for lib/media-naming.js and cenc.js.
// Edit here, then run `node scripts/build-background.mjs` (npm run build does it).
//
// A burst of parallel chunks against one CDN is the cheapest way to earn a 429,
// and a 429 is the polite answer — the bucket exists so the polite answer is
// never needed. Non-http(s) URLs (blob:, data:, extension-internal) are
// extension-internal and are left unpaced.
const MAX_REQUESTS_PER_SECOND_PER_HOST = 10;
const TOKEN_BUCKET_REFILL_MS = 1000 / MAX_REQUESTS_PER_SECOND_PER_HOST;
const hostBuckets = new Map();
// M-118: one entry per hostname, never evicted: a long worker life against a
// long tail of one-hit hosts grows the map without bound. Idle hosts leave
// after ten minutes; the sweep runs at most once a minute because it is a
// loop over the whole map and the map is the thing being bounded.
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
  // Not enough budget: wait for the next token, then consume it.
  const waitMs = Math.ceil((1 - bucket.tokens) * TOKEN_BUCKET_REFILL_MS);
  await new Promise(resolve => setTimeout(resolve, waitMs));
  bucket.tokens = 0;
}

// Exponential with jitter (non-zero variance: a fixed cadence is itself a bot
// signal), and a server-stated Retry-After always wins.
function retryBackoffMs(attempt, retryAfterMs) {
  const base = Math.min(30000, 1000 * Math.pow(2, attempt));
  const jitter = Math.floor(Math.random() * (base / 2 + 250));
  const retryAfter = Number(retryAfterMs) || 0;
  return Math.max(retryAfter, base + jitter);
}

// Only defined in Node. In the service worker this whole file is inlined and
// `module` does not exist, so the block is skipped there.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    MAX_REQUESTS_PER_SECOND_PER_HOST,
    TOKEN_BUCKET_REFILL_MS,
    hostBuckets,
    paceForHost,
    retryBackoffMs
  };
}
// <<< lib/adaptive-throttle.js <<<

// >>> lib/failure-memory.js (generated by scripts/build-background.mjs -- edit lib/failure-memory.js) >>>
// lib/failure-memory.js -- the R1 failure ledger: a canonical URL that 403'd/410'd
// this session is remembered with its reason, so a re-select of the same dead link
// can be waved off instead of re-requested — that is what generated the 4x pinwheel
// in the live run.
//
// Extracted from background.js so this can be require()d directly instead of
// reached through a whole-sandbox VM load. Both browser targets still get one
// copy: scripts/build-background.mjs inlines this file into background.js
// between its sentinels, exactly as it does for lib/adaptive-throttle.js and
// lib/media-naming.js. Edit here, then run `node scripts/build-background.mjs`
// (npm run build does it for you).
//
// The ledger is keyed by canonical URL (normalizeMediaUrl strips the signed
// token), so a signed URL that rotates its token collapses onto one entry and
// the fresh URL from a re-harvest passes through the same key. The entry clears
// when the asset completes: the marker is about the bytes, not about the string.
//
// The per-page re-scrape counter lives here too: one full re-scrape cycle per
// page per session is enough, and a second 403 on the re-resolved item means
// the page is not handing out a live link either.
const failureMemory = new Map();
const reScrapeCycles = new Map();

// Parses the status out of an error and returns the reason code for the ledger.
// The roster's vocabulary is the status, not a bare 'blocked': a 410 and a 429
// are different answers to "what happened", and the next run's funnel should be
// able to tell them apart.
function blockedReasonFor(error) {
  // A throw site that already classified the failure wins over message archaeology.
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

// One full re-scrape cycle per page per session: after that the item is
// terminal-failed with 'unrecoverable-403'. A re-scrape is a re-harvest through
// the owning tab, not a re-request of the same string. runPageKey is funnel
// glue and stays in background.js: inside the inlined bundle scope the bare
// identifier resolves there; outside the bundle (a Node require) it does not
// exist, so derive the same key locally instead of raising a ReferenceError.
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

// Only defined in Node. In the service worker this whole file is inlined and
// `module` does not exist, so the block is skipped there.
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
// <<< lib/failure-memory.js <<<

// >>> lib/drop-classes.js (generated by scripts/build-background.mjs -- edit lib/drop-classes.js) >>>
// lib/drop-classes.js -- the canonical vocabulary for why an asset stopped.
//
// These strings are a wire contract twice over: they are written into the host
// log and the funnel ledger, and the popup renders them back as row labels. A
// rename here is a rename in every log line already on disk, so the strings are
// frozen. Add a new class by adding a key; never by editing a value.
//
// Loaded three ways, same as the other lib modules: inlined into background.js
// by scripts/build-background.mjs, require()d by tests, and loaded as a plain
// script by popup.html (popup.js runs as a classic script and reads the global).
const DROP_CLASSES = Object.freeze({
  // popup-side filters, applied before an item reaches the worker
  BELOW_FLOOR: 'below-size-floor',
  DUPLICATE: 'dup',
  VISIBILITY: 'visibility',
  // worker-side queue entry
  SITE_ART: 'decor/siteArt',
  SIGNATURE_EXPIRED: 'signature-expired-on-select',
  // A task that claims video but whose URL is a bare still — a poster, avatar
  // or thumbnail that leaked past a producer's kind filter. Refused at the
  // worker's single funnel, named, so no producer can make the library save a
  // still as a clip. A wire type claim (video/*, audio/*) outranks the URL.
  STILL_IMAGE: 'still-image',
  // dispatch-path
  AWAITING_SESSION: 'awaiting-session',
  REFERER_DEFEATED: 'referer-defeated',
  // The probe's 403 is the link's own death certificate, not the session's: the
  // signed URL is past its `end=`/`validto=` instant, so every request answers
  // 403 whatever the session. The row parks named, once, instead of
  // re-probing the dead string every drain pass.
  LINK_EXPIRED: 'link-expired',
  // The server answered the download with something that is not the file (HTML,
  // JSON, an empty body) under a media content-type. Different instrument from a
  // bare 403: the link worked, the site chose not to serve it to this request.
  PAYLOAD_NOT_MEDIA: 'payload-not-media',
  UNRECOVERABLE_403: 'unrecoverable-403',
  // A CENC/Widevine stream detected with no device blob and no licence URL
  // configured: the keys cannot be obtained, so the row stops named instead
  // of saving a junk file or reading as "no media". The remedy lives in the
  // humanized message; this word is the ledger and console contract.
  DRM_UNARMED: 'drm-unarmed'
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { DROP_CLASSES };
}
// <<< lib/drop-classes.js <<<

// >>> lib/funnel-classes.js (generated by scripts/build-background.mjs -- edit lib/funnel-classes.js) >>>
// lib/funnel-classes.js -- what a funnel stage *means*, so the summary never has
// to guess by string comparison in the middle of a flush.
//
// Three classes, and only three:
//   terminal  -- the item is done: complete/failed/skipped/cancelled
//   render    -- the popup decided about it and no worker task exists: rendered
//                (shown, not picked), filtered, alreadyKnown, decor/siteArt, rejected,
//                dedupe, signature-expired-on-select
//   in-flight -- a worker task exists or is about to: queued, awaiting-session,
//                dispatched, paused, downloading, and anything unrecognised
//
// Only in-flight counts as unfinished. Render-side outcomes are 'notPursued':
// nothing is still running for them, and calling them unfinished was what let a
// page of filtered thumbnails read as a stalled run.
// Bridge to lib/drop-classes.js: Node require()s the sibling file; the bundles
// inline drop-classes.js first, so the inlined scope resolves the global. Read
// through a function so a regenerated block can never land before its
// declarations (same pattern as lib/media-naming.js).
function dropClasses() {
  if (typeof module !== 'undefined' && module.exports) {
    return require('./drop-classes.js').DROP_CLASSES;
  }
  return DROP_CLASSES;
}

const FUNNEL_TERMINAL_STAGES = new Set(['complete', 'failed', 'skipped', 'cancelled']);
const FUNNEL_RENDER_STAGES = new Set([
  'rendered',
  'filtered',
  'alreadyKnown',
  dropClasses().SITE_ART,
  'rejected',
  'dedupe',
  dropClasses().SIGNATURE_EXPIRED
]);

function funnelStageClass(stage) {
  const value = String(stage || '');
  if (FUNNEL_TERMINAL_STAGES.has(value)) return 'terminal';
  if (FUNNEL_RENDER_STAGES.has(value)) return 'render';
  // queued / dispatched / awaiting-session / paused / downloading, and an
  // unknown stage: an unknown one may still be running, so it is not reported
  // as finished.
  return 'in-flight';
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { FUNNEL_TERMINAL_STAGES, FUNNEL_RENDER_STAGES, funnelStageClass };
}
// <<< lib/funnel-classes.js <<<

// >>> lib/header-engine.js (generated by scripts/build-background.mjs -- edit lib/header-engine.js) >>>
// lib/header-engine.js -- the per-host Referer engine (R3): rules generated
// from observed page->asset relations, the download-header rule pair, and the
// fetch header set.
//
// Extracted from background.js so the engine has one home and background.js
// stays orchestration glue. Inlined by scripts/build-background.mjs like the
// other lib modules; edit here and run `node scripts/build-background.mjs`.
//
// The DNR session-rule namespace is shared by two instruments: a HOST rule
// (coarse: one per asset host, injecting the Referer of the observed referencing
// page, scoped by tab + initiator host, expiring when idle) and a URL rule
// (exact: one header set for one download). Session rules live in their own
// store, so the ad/tracker blocklist refresh - which rewrites every dynamic rule
// id - cannot wipe them, and they die with the browser session so a captured
// cookie cannot leak into the next one.
//
// authHeadersFor is session-capture and stays in background.js (its own
// extraction next); this module references it as a bare identifier, resolved by
// the inlined scope.

// Ported from Video Download Helper 10.7.1.2 (service/main.js): it attaches the
// headers it sniffed to the request with a declarativeNetRequest *session* rule
// rather than a dynamic one. Session rules live in their own store, so the ad/tracker
// blocklist refresh - which rewrites every dynamic rule id in this file - cannot
// wipe them, and they die with the browser session so a captured cookie cannot leak
// into the next one.
// chrome.downloads.download also accepts a headers member, but it wants an ARRAY of
// {name, value} pairs, not the object shape fetch accepts.
const FORBIDDEN_DOWNLOAD_HEADERS = /^(accept-encoding|access-control-request-headers|access-control-request-method|connection|content-length|dnt|expect|keep-alive|permissions-policy|te|trailer|transfer-encoding|upgrade|via|host)$/i;

// --- Per-host Referer rules (R3) ---------------------------------------------
// The blanket URL-scoped rule below injects a Referer for one exact URL. A host
// rule is the coarser, cheaper instrument: one rule per asset host, injecting the
// Referer of the page that referenced it (the owner-tab observation, never a
// constant), scoped by the owning tab and the referencing page's host. Expired
// when no asset from the host has flowed for a while, so the store does not
// accrete.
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
        // A leftover session rule expires with the session; nothing to unwind.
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
      // A stale rule id is harmless; the fresh rule below replaces it.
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
      // Best effort: a leftover session rule expires with the session.
    }
    hostRefererRules.delete(host);
  }
}

// The page→asset relation is observed where the task is created (the queue
// funnel): the owner tab and the referencing page are the only honest sources.
// Arming a rule here means every downstream lane — downloads, chunked HTTP,
// yt-dlp — runs with the host's Referer already in place.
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
    // blob: and data: handoffs are extension-internal; there is nothing to authenticate.
    return [];
  }
  const merged = await mediaHeadersFor(url, pageUrl);
  const pairs = [];
  for (const [name, value] of Object.entries(merged)) {
    if (FORBIDDEN_DOWNLOAD_HEADERS.test(name)) {
      // VDH keeps the same list: fetch forbids these and DNR rejects them outright.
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
  // Session-rule ids are a separate namespace from the 1000+ block rules, so
  // reusing an id here cannot collide with the filter list.
  const id = 9000 + (++downloadRuleSeq % 900);
  try {
    await dnr.updateSessionRules({
      removeRuleIds: [id],
      addRules: [{
        id,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: pairs },
        // No resourceTypes on purpose: a chrome.downloads request is not a page
        // subresource, so restricting by type would miss the very request these
        // headers are meant for.
        // M-72: control characters in a URL break the rule add outright, and a
        // truncation must never land mid-escape. Strip, then clip, then escape.
        // M-139: this class is the point of the strip — the only control-
        // character regex in the tree, pinned here so the global rule can stay on.
        // DNR urlFilter treats * | ^ ( ) + # ! = , as metacharacters; escape the
        // whole set so a URL containing a literal ( or # (common in CDN paths and
        // anchors) produces a valid filter rather than a malformed one that makes
        // the rule add throw and the headers silently return null.
        // eslint-disable-next-line no-control-regex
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
    // A leftover session rule expires with the session; nothing to unwind.
  }
}

// CDNs hotlink-protect by rejecting any request whose Referer is absent or points
// at another origin. Sending none at all is the commonest cause of a media URL
// that works in the player returning 403 (or an HTML page) to a background fetch.
// Origin is sent too because several hosts check it as well as Referer.
// The setting can turn both off: they identify the page you came from.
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
    // A page-scoped referer beats the bare origin when the guard compares the
    // full path, which is the stricter of the two common checks.
    if (page.pathname && page.pathname !== '/') {
      headers.Referer = page.origin + page.pathname;
    }
  } catch (error) {
    // Unparsable URL: send nothing rather than a malformed header.
  }
  return headers;
}

// Full header set for one media request: credentials, site auth and hotlink
// protection, merged in the order that lets the specific win over the generic.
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
// <<< lib/header-engine.js <<<

// >>> lib/page-acquisition.js (generated by scripts/build-background.mjs -- edit lib/page-acquisition.js) >>>
// lib/page-acquisition.js -- the page-context acquisition lane (R2): the
// strongest soldier against hostile hosts. The service-worker fetch loses to
// hosts that fingerprint it; the owning page shares the player's session,
// posture and headers, and a page-history tap (performance resource entries)
// carries the current signed token.
//
// Extracted from background.js: inlined by scripts/build-background.mjs like
// the other lib modules, edit here and run `node scripts/build-background.mjs`.
//
// The `collectPage*` / `fetchMediaBytesInPage` / `witnessMediaLoad` bodies are
// serialized into the page by chrome.scripting.executeScript, so they cannot
// close over anything in this file — that is why the URL pattern is repeated
// inside them on purpose. Everything else here runs in the worker.
//
// Escalation ladder (R2c), strongest first, each step only when the previous
// returned nothing: page-lane fetch -> DOM-witness reload -> SW-fetch HTML
// sweep -> scraper. retryViaPageResolution takes the engine because the
// re-queue tail touches the queue and the ledger.

// The page keeps its own network history. performance.getEntriesByType('resource')
// lists every URL the document fetched, including the media it fetched *before this
// extension existed* — and before the service worker last restarted, which is the
// state the sniffer map cannot recover from. Reading it needs no content script, no
// injection of content.js and no settle wait, so it covers the whole class of tab
// that produced "found 3" out of 16 open tabs.
// Stolen from Video Download Helper's per-tab media history (content/history.js),
// with one difference: VDH builds that list from its own listeners, while Chrome
// already keeps the list inside the page, so reading it is the cheaper answer.
// Serialized into the page by chrome.scripting, so it cannot close over anything:
// the pattern is repeated here on purpose, and the return value is plain JSON.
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
        // transferSize is 0 for a cross-origin response without Timing-Allow-Origin,
        // which is the common case; a null size stays "unknown" rather than becoming
        // a 0-byte file that the size filter would then discard.
        found.push({ url: name, size: entry.transferSize > 0 ? entry.transferSize : null });
      }
    }
  } catch (error) {
    // Timing entries are hidden in some sandboxed frames; the DOM pass still runs.
  }

  try {
    const nodes = document.querySelectorAll(
      'video, audio, source, meta[property="og:video"], meta[property="og:video:url"], link[rel="preload"][as="video"]'
    );
    for (const node of nodes) {
      // currentSrc is what is actually playing; src is what the markup asked for.
      // og:video and a video preload are how a player advertises its file without
      // having fetched it yet.
      const value = node.currentSrc || node.src || node.content || node.href;
      if (value) found.push({ url: String(value), size: null });
    }
  } catch (error) {
    // Malformed selector list on an odd document; the timing pass already ran.
  }

  return found;
}

// Serialized into the page by chrome.scripting, so it cannot close over
// anything: the pattern is repeated here on purpose, and the return value is
// the raw HTML string, same contract as the SW fetch path.
function collectPageOuterHtml() {
  return document.documentElement ? document.documentElement.outerHTML : '';
}

// M-123/M-130: the page heap carries the whole body as a data URL and the worker
// atob's its own copy — a huge response is two heaps of it. The cap matches the
// worker's data-URL gate. Declared before fetchMediaBytesInPage, whose serialized
// body reads it, so the ceiling is in scope at the one site that enforces it.
const PAGE_FETCH_MAX_BYTES = 128 * 1024 * 1024;


// Serialized into the page by chrome.scripting: fetches the asset in the page's
// own context - same session, same referer posture as the player - and returns
// the bytes as base64 plus the response headers. The SW never touches a byte of
// media when a tab is alive; the page is the stronger soldier.
function fetchMediaBytesInPage(url, startByte, endByte) {
  return (async () => {
    try {
      const headers = {};
      if (Number.isFinite(startByte) && Number.isFinite(endByte)) {
        headers.Range = `bytes=${startByte}-${endByte}`;
      }
      const response = await fetch(url, { credentials: 'include', headers });
      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          retryAfter: response.headers.get('Retry-After') || null
        };
      }
      // Cap before reading: a full-body read that then rejects the cap makes
      // the worker fall back and re-fetch the same range — the page pays for
      // a body nobody will use, twice. Content-Length first, then a bounded
      // stream read that cancels the moment the ceiling is passed.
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
            try { await reader.cancel(); } catch (cancelError) { /* best effort */ }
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
      // M-123: the page heap carries the whole body as a data URL and the
      // worker atob's its own copy — a huge response is two heaps of it. The
      // cap matches the worker's data-URL gate (M-130). Safety net for
      // chunked responses whose Content-Length was absent or a lie.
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
    }
  })();
}

// Serialized into the page by chrome.scripting: the manifest fetch, in the
// page's own session. A worker fetch that Cloudflare/CORS kills at the socket
// still works here because it is the page talking to its own origin.
const PAGE_TEXT_MAX_BYTES = 4 * 1024 * 1024;

function fetchTextInPage(url) {
  return (async () => {
    try {
      const response = await fetch(url, { credentials: 'include' });
      const text = await response.text();
      return {
        ok: response.ok,
        status: response.status,
        contentType: response.headers.get('Content-Type') || '',
        text: text.length > PAGE_TEXT_MAX_BYTES ? text.slice(0, PAGE_TEXT_MAX_BYTES) : text
      };
    } catch (error) {
      return { ok: false, status: 0, error: String((error && error.message) || error) };
    }
  })();
}

// Same lane as fetchBytesInPageContext, but for the manifest text every HLS
// and DASH run starts with. Returns null when the tab is gone, the page fetch
// fails, or the request outruns its budget - the caller keeps its own retry.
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
      args: [url]
    }))
    .then((value) => { settled = true; injection = value; return value; },
      () => { settled = true; return null; });
  let injection = null;
  try {
    injection = await Promise.race([roundTrip, expiry]);
  } finally {
    clearTimeout(timer);
  }
  // A timer can beat a promise that was a turn from resolving (a sandbox whose
  // timers are microtasks does exactly that). Give the round trip a few turns.
  for (let turn = 0; turn < 8 && !settled; turn++) {
    await Promise.resolve();
  }
  if (!settled) return null;
  const result = injection && injection[0] && injection[0].result;
  if (!result || !result.ok || typeof result.text !== 'string') return null;
  return result.text;
}

// Serialized into the page by chrome.scripting: asks the browser to load the
// asset with its own headers and posture - the one lane nothing fingerprints.
// The probe element is removed after the verdict. Returns { ok } only.
// M-123: same ceiling as the worker's data-URL gate (M-130).
function witnessMediaLoad(url) {
  return (async () => {
    // M-124: callers filter schemes today; the probe itself is a request the
    // page makes, so a javascript:/data:/file: URL must not reach src.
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

// Page-context fetch lane (R2): the asset is fetched inside the owning tab —
// same session, same posture as the player. The SW never touches a byte of
// media when a tab is alive. Returns null when the tab is gone or the page
// refuses the load; the caller falls back to the SW fetch.
async function fetchBytesInPageContext(tabId, url, startByte, endByte, budgetMs) {
  if (!Number.isFinite(tabId)) return null;
  // The page fetch has no deadline of its own and executeScript waits on it:
  // a hung CDN request would park a concurrency slot forever. Race the round
  // trip against the chunk budget and treat a timeout as "lane unavailable" so
  // the caller falls through to the SW lane, which re-fetches the same range.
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
      args: [url, startByte, endByte]
    }))
    .then((value) => { settled = true; injection = value; return value; },
      (error) => { settled = true; failure = error; return null; });
  try {
    await Promise.race([roundTrip, expiry]);
  } finally {
    clearTimeout(timer);
  }
  // A timer can beat a promise that was a turn from resolving (a sandbox whose
  // timers are microtasks does exactly that). Give the round trip a few turns
  // before declaring the lane unavailable.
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

// The probe, taken inside the page for the same reason the bytes are: an onion
// host answers the worker's anonymous HEAD with the sign-in page, so the probe
// would call a live stream "text/html" and the chunk lane would never run.
// Serialized by chrome.scripting, so it closes over nothing.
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

/* exported probeMediaInPage */
// The page-lane probe. Null when the tab is gone or the injection fails; a status
// 0 answer means the page fetch itself was refused, never a verdict on the URL.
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

// DOM-witness re-load (R3): the browser performs the load with its own
// headers and posture — the one lane nothing fingerprints. Returns the
// witness's verdict, or null when the tab is gone.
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

// Re-harvest through the page-context lane of the owning tab: the history tap
// reads the page's own resource history, which carries the current signed token.
// Returns the fresh URLs for the same asset (the signed URL rotates, the
// asset-identity does not). Empty when the tab is gone or the tap finds nothing.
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
    // A fresh token IS a different URL, even when it normalizes to the same
    // canonical key: the whole point of the re-harvest is the new credential.
    if (url === dead || seen.has(url)) continue;
    seen.add(url);
    fresh.push({ url, size: item.size === undefined ? null : item.size, mimeType: '' });
  }
  // Progressive files first: a manifest is usually better, but sites that sign
  // their HLS variants per request hand out an unsigned master that then 403s,
  // while the plain mp4 beside it just works.
  const progressive = fresh.filter(entry => !isManifestMedia(entry));
  return progressive.length > 0 ? progressive : fresh;
}

/* exported mediaUrlInHtml */
// The first media URL named by an HTML wrapper: meta refresh, og:video, a
// <video>/<source> src, or a JSON-LD contentUrl. Used only when a stream
// endpoint answered HTML and the owning page named nothing — some endpoints
// answer a stub that carries the file instead of the player.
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
      // Escaped slashes from embedded JSON, same as mediaUrlInHtml: without the
      // unescape every such hit fails resolution and the page reads as empty.
      const resolved = new URL(hit[1].replace(/&amp;/g, '&').replace(/\\\//g, '/'), base).href;
      if (/^https?:/i.test(resolved) && resolved !== url) {
        return resolved;
      }
    } catch (error) {
      // Next pattern.
    }
  }
  return null;
}

// Absolute media links in a page body, whatever attribute syntax carries them
// (src=, data-src=, JSON blobs). Used by the page-resolution retry only.
async function mediaLinksInPage(pageUrl) {
  const response = await fetchWithTimeout(pageUrl, {
    timeoutMs: FETCH_PAGE_TIMEOUT_MS,
    headers: await authHeadersFor(pageUrl),
    credentials: 'include'
  });
  if (!response.ok) {
    // Returning [] over a 403/503 used to look like "the page has no media
    // links" — the same silence that made bot-walls read as empty pages.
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

// Resolves a queued page to the media it embeds and re-queues that, once per
// task. Returns false when the page names nothing the engine can fetch, so the
// caller's original failure still stands.
async function retryViaPageResolution(engine, downloadTask, pageOverride) {
  if (downloadTask.resolvedFromPage) {
    return false;
  }
  downloadTask.resolvedFromPage = true;

  // A signed CDN link is not a page, so the caller can name the page to read
  // instead of the failing URL. Without this the re-resolution re-fetches the dead
  // CDN path, which is exactly what 403'd a moment ago.
  const page = pageOverride || downloadTask.url;

  // The re-harvest runs through the page-context lane of the owning tab first:
  // the history tap reads the page's own resource history, which carries the
  // current signed token. A tab that is gone (closed, crashed, or navigated)
  // falls back to the SW-fetch HTML sweep.
  const tabId = Number.isFinite(downloadTask.tabId) ? downloadTask.tabId : null;
  let found = [];
  if (tabId != null) {
    found = await engine.reHarvestFromOwningTab(tabId, downloadTask).catch(() => []);
  }
  if (found.length === 0) {
    // The scraper skips URLs the sniffer already recorded for the tab, which is
    // exactly the case here (the page's own preview is always sniffed). So read
    // the page directly and sweep it for media links instead of asking the
    // scraper, whose de-duplication would hide them.
    found = await engine.mediaLinksInPage(page).catch(() => []);
  }
  if (found.length === 0) {
    // For onion URLs, the scraper must use tab context (SW fetch fails).
    // For clearnet URLs, resolvePageToMedia is fine.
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
  // Progressive files first: a manifest is usually better, but sites that sign
  // their HLS variants per request (sex.com) hand out an unsigned master that
  // then 403s, while the plain mp4 beside it just works.
  const progressive = found.filter(entry => !isManifestMedia(entry));
  const target = (progressive.length > 0 ? progressive[0] : pickBestCandidate(found) || {}).url;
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
    // A different page means the old name was the listing's; the owner page's
    // slug names this film instead.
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
// <<< lib/page-acquisition.js <<<

// >>> lib/session-capture.js (generated by scripts/build-background.mjs -- edit lib/session-capture.js) >>>
// lib/session-capture.js -- the site-auth lane (R4): the logins a page is
// already using, captured partition-aware, stored per-origin with a TTL, and
// probed cheaply before dispatch so a dead session queues the job instead of
// 403-spamming it.
//
// Extracted from background.js: inlined by scripts/build-background.mjs like
// the other lib modules, edit here and run `node scripts/build-background.mjs`.
//
// Cookies ride along on fetches and yt-dlp jobs; Authorization headers and
// localStorage tokens cover SPAs that keep their session outside cookies. A
// captured Cookie header replaces the live jar on the request (fetch does not
// merge the two), so past SITE_AUTH_COOKIE_TTL_MS the jar is re-captured before
// dispatch and the live jar (credentials: 'include') carries the session in the
// meantime; only headers the jar cannot supply keep riding from the capture.

// Site auth: the logins a page is already using. Cookies ride along on fetches
// and yt-dlp jobs; Authorization headers and localStorage tokens cover SPAs that
// keep their session outside cookies. Stored per-origin, newest wins, capped.
const SITE_AUTH_MAX = 12;
// A captured Cookie header replaces the live cookie jar on the request (fetch
// does not merge the two). Once the site rotates the session, the snapshot is
// what 403s a logged-in user, so past this TTL the live jar (credentials:
// 'include') carries the session instead and only headers the jar cannot
// supply (Authorization, x-api-key) keep riding from the capture.
const SITE_AUTH_COOKIE_TTL_MS = 10 * 60 * 1000;
// M-03: captured Authorization/x-api-key headers used to ride forever. They
// are session credentials too: one hour, then the live jar carries the session
// and the stale capture is dropped.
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

// Gecko with First-Party Isolation refuses a getAll() that omits
// firstPartyDomain ("First-Party Isolation is enabled..."), which silently
// killed the whole capture lane in Tor Browser. Retry under the top-level
// document's domain: that is the partition the page's own session lives in.
// Chromium ignores the extra key, so the first call is the whole story there.
async function getAllCookies(query, firstPartyDomain) {
  try {
    return (await chrome.cookies.getAll(query)) || [];
  } catch (error) {
    if (!firstPartyDomain || query.firstPartyDomain) throw error;
    return (await chrome.cookies.getAll({ ...query, firstPartyDomain })) || [];
  }
}

async function captureSiteAuth(url, pageUrl) {
  try {
    const target = new URL(url);
    // The partition key is the top-level page, not the asset host.
    let topLevelHost = target.hostname;
    try {
      const page = pageUrl ? new URL(pageUrl) : null;
      if (page && page.hostname) topLevelHost = page.hostname;
    } catch (error) {
      // Keep the asset host.
    }
    const cookies = [];
    const seen = new Set();
    const addCookies = (list) => {
      for (const cookie of list || []) {
        if (!cookie || !cookie.name) continue;
        // A CHIPS/Partitioned cookie is keyed by name, value and partition key:
        // the same name can carry two values across partitions, so the dedupe
        // must not collapse them. The flat list (no partition info) dedupes
        // against the same cookie without a partition key.
        const key = `${cookie.name}|${cookie.value}|${cookie.partitionKey ? JSON.stringify(cookie.partitionKey) : ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        cookies.push(cookie);
      }
    };
    addCookies(await getAllCookies({ url }, topLevelHost));
    // A flat getAll() can miss a partition that is only visible under its own
    // store: iterate the stores and re-ask per store so a CHIPS partition is
    // never dropped. Stores that do not exist answer an empty list.
    try {
      const stores = await chrome.cookies.getAllCookieStores();
      for (const store of stores || []) {
        if (!store || !store.id) continue;
        addCookies(await getAllCookies({ url, storeId: store.id }, topLevelHost));
      }
    } catch (error) {
      // The stores API is not available on every surface (older Chrome, the
      // test sandbox): the flat getAll() is the fallback and is enough.
    }
    if (!cookies || cookies.length === 0) {
      return;
    }
    await saveSiteAuth(target.origin, {
      cookieHeader: cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ')
    });
    // The session is alive again: anything queued for this host on a dead
    // session is no longer blocked and must not sit in the queue.
    await resumeAwaitingSessionTasks(target.origin);
  } catch (error) {
    console.warn('Site auth capture failed:', error.message);
  }
}

// A signed URL carries its own death: boyfriendtv's `key=<token>,end=<epoch>/`
// path form and phncdn's `?validto=<epoch|millis>` query form. Past the instant
// in the URL, every request answers 403 whatever the session — so the dispatch
// gate can name the park (LINK_EXPIRED) instead of re-probing a dead string.
// Only the two shipped forms are read; anything else answers "not expired" and
// the park stays the session's. Garbage answers "no", never throws: the
// probe's fail-open contract extends to the signature read.
function urlSignatureExpired(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  // Query form (phncdn): validto in seconds or milliseconds.
  const validTo = parsed.searchParams.get('validto');
  if (validTo && /^\d+$/.test(validTo)) {
    return signatureIsPast(Number(validTo));
  }
  // Path form (boyfriendtv): `key=<token>,end=<epoch>`. The comma or segment
  // boundary is what makes `end=` the signature and not part of a token —
  // `key=abcend=123` is a token that merely contains digits.
  const match = parsed.pathname.match(/(?:^|[/,])end=(\d+)(?=[/?#]|$)/);
  if (match) {
    return signatureIsPast(Number(match[1]));
  }
  return false;
}

// Ten digits are seconds, thirteen are milliseconds; the threshold keeps the
// two shipped forms apart without guessing per host.
function signatureIsPast(value) {
  const millis = value > 1e12 ? value : value * 1000;
  return millis < Date.now();
}

// R4: a host that previously needed auth is probed before dispatch. A 401/403
// is the session's death certificate, not the link's, so the job is queued with
// 'awaiting-session' instead of 403-spamming the asset. A stale jar is
// re-captured before the probe: a jar older than the TTL is not trusted
// blindly - the session may have rotated while the worker slept.
//
// FAIL-OPEN CONTRACT, deliberate: a probe that throws (timeout, DNS, a HEAD the
// host hates) is soft - it returns null and the upload is dispatched anyway,
// because a probe outage must never park a good asset. The download that then
// fails is hard: it lands in failure memory with its status reason and walks the
// R1 ladder (page re-harvest, DOM witness, terminal). Do not 'fix' the probe
// into fail-closed.
//
// Probing the asset URL itself is also deliberate: it is the only ground truth
// for the exact headers and session as they will actually fly. A known-good
// endpoint list would prove the session alive for a request shape the transfer
// does not use.
async function probeSessionGatedHost(downloadTask) {
  let origin = null;
  try { origin = new URL(downloadTask.url).origin; } catch (error) { return null; }
  const siteAuth = await getSiteAuthMap();
  const entry = origin && siteAuth[origin];
  if (!entry) {
    return null; // not a gated host - no probe needed
  }
  if (Date.now() - (entry.capturedAt || 0) >= SITE_AUTH_COOKIE_TTL_MS) {
    await captureSiteAuth(downloadTask.url).catch(() => {});
  }
  try {
    const response = await fetchWithTimeout(downloadTask.url, {
      method: 'HEAD',
      credentials: 'include',
      // The probe must wear the same posture as the transfer it stands in for.
      // authHeadersFor alone (Cookie + Authorization) made hotlink-guarded hosts
      // answer 403 to a HEAD the real download answers 200: every asset from a
      // captured origin parked as 'awaiting-session', then re-parked on each
      // capture/resume cycle. mediaHeadersFor adds Referer/Origin, which is the
      // difference the download itself relies on.
      headers: await mediaHeadersFor(downloadTask.url, downloadTask.pageUrl),
      timeoutMs: 15000
    });
    if (response.status === 401 || response.status === 403) {
      return 'awaiting-session';
    }
  } catch (error) {
    // A probe failure is not proof of a dead session - let the download try.
    return null;
  }
  return null;
}

// A capture that succeeds means the session is alive again: anything queued for
// this host on a dead session is no longer blocked and must not sit in the queue.
// The resumed tasks are re-enqueued through the normal funnel so they pick up
// the same ordering as a fresh queue entry.
//
// Re-entrancy: a capture can fire from several places at once (webRequest, a
// scrape, the queue probe's own TTL refresh), and each one calls this. A drain
// that a second caller re-enters inline would walk the same queue twice and
// double-enqueue the same task. The second caller defers to the next tick
// instead, then the deferred pass picks up whatever the running drain left.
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
      // The session is alive again: the dead-link marker goes with the status,
      // so the gate may probe and dispatch again and the ladder can re-harvest
      // a fresh URL for the row.
      task.linkExpired = false;
      resumed.push(task);
    }
    for (const task of resumed) {
      await downloadEngine.updateDownloadIgnoreMissing(task.id, { status: 'pending', reason: null }).catch(() => {});
    }
    Promise.resolve(downloadEngine.processQueue()).catch(() => {});
  } catch (error) {
    // Best effort: the queue is a best-effort resume; a failure here never
    // blocks the capture itself.
  } finally {
    sessionResumeDraining = false;
    if (sessionResumeDeferred.size > 0) {
      const deferred = sessionResumeDeferred;
      sessionResumeDeferred = new Set();
      // A macrotask, not a microtask: the deferred drain must start after the
      // running one has released every await it holds, and setTimeout survives
      // the worker's own bookkeeping in every runtime this ships to.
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
    const entry = (await getSiteAuthMap())[new URL(url).origin];
    if (!entry) {
      return {};
    }
    const headers = {};
    if (entry.cookieHeader &&
        Date.now() - (entry.capturedAt || 0) < SITE_AUTH_COOKIE_TTL_MS) {
      headers.Cookie = entry.cookieHeader;
    }
    if (entry.authHeader &&
        Date.now() - (entry.capturedAt || 0) < SITE_AUTH_HEADER_TTL_MS) {
      // M-03: a colon-less value once produced a header whose name was the
      // whole string and an empty value. No colon, no header.
      const at = entry.authHeader.indexOf(':');
      if (at > 0) {
        const name = entry.authHeader.slice(0, at).trim();
        if (name) {
          headers[name] = entry.authHeader.slice(at + 1).trim();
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
// <<< lib/session-capture.js <<<

// >>> lib/browser-shim.js (generated by scripts/build-background.mjs -- edit lib/browser-shim.js) >>>
// lib/browser-shim.js -- one namespace for both engines.
//
// Chrome defines `chrome`; Firefox defines `browser` (and, on most pages,
// also `chrome`, but not everywhere and not forever). This code is written
// against `chrome`, so on a Gecko build the missing namespace is aliased at
// the top of every entry point before the first reference. On Chromium the
// guard is false and nothing changes.
//
// Loaded three ways: inlined first into background.js, and as a plain script
// before popup.js / options.js.
if (typeof globalThis.chrome === 'undefined' && typeof globalThis.browser !== 'undefined') {
  globalThis.chrome = globalThis.browser;
}
// <<< lib/browser-shim.js <<<

// >>> lib/paywall-detect.js (generated by scripts/build-background.mjs -- edit lib/paywall-detect.js) >>>
// lib/paywall-detect.js -- does this page sell access to what it is showing?
//
// The bypasses beat transport defences (referer, CORS, header gates, expiring
// signatures, cookie checks) because they ride the tab's own session. None of
// them can mint entitlement. What they *can* do is tell the difference between
// "the page is showing me the file" and "the page is showing me a trailer and
// wants money", so the popup can say which, and the ledger can record it when
// a short file lands from a page that was flagged.
//
// Signal classes, strongest first:
//   schema  -- JSON-LD or microdata that states the access model outright
//   meta    -- og/paywall meta tags
//   class   -- paywall / subscriber / member-marked containers
// No signal means "not paywalled", never "free": absence proves nothing.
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

// Player config that carries an explicit preview/teaser marker next to the source.
const PREVIEW_CONFIG_PATTERNS = [
  /"isPreview"\s*:\s*true/i,
  /"preview"\s*:\s*true/i,
  /"access"\s*:\s*"(?:preview|teaser|trailer)"/i
];

// The strongest signals (JSON-LD access model, player preview flags) live *inside*
// script bodies, which the markup scan strips so that ordinary JS mentioning the
// word "paywall" cannot trip the detector. Harvest the script text first:
// application/ld+json blocks and inline player-config assignments are the two
// shapes that carry a paywall signal, so they are scanned before they leave.
const LD_JSON_BLOCKS = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
// A global assignment whose right-hand side is a JSON-shaped object: the
// framework's player config (window.playerConfig = {...}, __PRELOADED_STATE__ = ...).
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
  // Bound the pass: a pathological page can nest huge objects; the signal, if
  // present, is near the top of the config.
  while ((match = PLAYER_CONFIG_GLOBALS.exec(raw)) !== null && parts.join('').length < 200000) {
    parts.push(match[1].slice(0, 20000));
  }
  return parts.join('\n');
}

function paywallSignals(html) {
  const raw = String(html || '');
  // M-73: the patterns scanned every byte, script and style included: a page
  // whose JS merely mentioned the word paywall tripped the detector. Markup is
  // kept — the meta tags are signals — but ordinary script and style bodies are
  // not copy, so they leave the scan. The JSON-LD and player-config bodies are
  // the exception: they are scanned separately, where the real signals live.
  const markup = raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ');
  // A whole input that is itself a JSON config blob (the documented unit case)
  // carries no <script> wrapper, so the script harvest is empty; scan the raw
  // text too so a bare config still reports. A full page's markup never matches
  // these JSON-shaped patterns, so the extra pass is inert there.
  const scriptText = scriptSignalText(raw) + '\n' + raw;
  // The schema and preview-config patterns are JSON-shaped; they can only match
  // inside config/script bodies, so run them over the harvested text, not the
  // markup alone.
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

// A file that arrives from a paywalled page and is this much smaller than the
// player claimed is a trailer, not the scene.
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
// <<< lib/paywall-detect.js <<<

// >>> lib/aes-ecb.js (generated by scripts/build-background.mjs -- edit lib/aes-ecb.js) >>>
// lib/aes-ecb.js -- AES-128 block encrypt/decrypt, ECB, no padding.
//
// WebCrypto has neither ECB nor a way to disable CBC padding, and both the CMAC
// subkeys and the Widevine CMS key wrap need raw single-block ECB. ~90 lines of
// textbook AES-128 is the honest answer; it is only ever fed 16-byte blocks.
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
// <<< lib/aes-ecb.js <<<

// >>> lib/widevine-web.js (generated by scripts/build-background.mjs -- edit lib/widevine-web.js) >>>
// lib/widevine-web.js -- the Widevine L3 exchange, entirely in the worker.
//
// The native host does this today (native-host/widevine.py) and does it well.
// Gecko builds refuse every native path, so on Tor there was no licence
// exchange at all and every DRM stream was "unplayable". This is the same
// protocol translated: parse the .wvd, build and sign the challenge, unwrap the
// session key, verify the licence, unwrap the content keys.
//
// What it cannot do, stated once: L3 only. An L1 device blob will parse and
// then produce keys no CDM will accept, exactly as on the native path.

// The AES core is inlined beside this file in the worker and require()d in
// tests; there is no import in either context.
const AES = (typeof module !== 'undefined' && module.exports)
  ? require('./aes-ecb.js')
  : { aesExpandKey, aesEncryptBlock, aesDecryptBlock };

const WV_STREAMING = 1;
const WV_LICENSE = 2;
// The SignedMessage type for the outgoing license challenge is what pywidevine
// and the native host build (LICENSE_REQUEST = 1); WV_LICENSE is only for the
// incoming licence parse. They are the same varint as values, different roles.
const LICENSE_REQUEST = 1;

// ---- protobuf ------------------------------------------------------------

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

// { field: [values] } — values are Uint8Array for wire 2, numbers for wire 0.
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

// ---- device blob ---------------------------------------------------------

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

// PKCS#1 -> PKCS#8, so WebCrypto will import it.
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

// ---- challenge -----------------------------------------------------------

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

  // key_control_nonce is a varint field (5), not a length-delimited one.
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

// ---- licence -------------------------------------------------------------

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

// CMS-style AES-ECB unwrap: the last block is the wrapping IV, not key material.
// WebCrypto has no ECB, so each block is decrypted as a one-block CBC. A
// one-block CBC call would return nothing (the whole block is read as padding),
// so each call is handed the block plus a zero block and keeps the first half.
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
    // M-64: the wrapped session's byte prefix is key material; lengths alone
    // say everything a diagnosis needs.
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
// <<< lib/widevine-web.js <<<

// >>> lib/hub-client.js (generated by scripts/build-background.mjs -- edit lib/hub-client.js) >>>
// lib/hub-client.js -- transport for the local download hub: pairing, session,
// event stream and job enqueue.
//
// A hub is never trusted because something answers on its port: a different
// local application can return 200 HTML on every path. The client must complete
// the hub's nonce handshake and then pass an authenticated health check before
// any EventSource or job is allowed through.
//
// Extracted for scripts/build-background.mjs. Edit here, then rebuild.


const hubClientHosts = (typeof module !== 'undefined' && module.exports)
  ? require('./host-normalizer.js')
  : { hostFromUrl };

const HUB_DEFAULT_URL = 'http://127.0.0.1:18789';

// The hub defaults to 18789 and walks 18789-18795 when a port is taken, and any
// of those ports can belong to an unrelated local app instead. 18821 was a
// legacy extension-side default the hub never used; it stays in the list, last,
// so an old install is still found without delaying the current one. Candidates
// are probed in order, but only a responder that completes the nonce handshake
// and then passes an authenticated /health is accepted as the hub.
const HUB_CANDIDATE_PORTS = [18789, 18790, 18791, 18792, 18793, 18794, 18795, 18821];
const HUB_PROBE_TIMEOUT_MS = 1500;
const HUB_SESSION_TTL_MS = 60000;

const HUB_EVENT_MIN_RETRY_MS = 5000;
const HUB_EVENT_MAX_RETRY_MS = 60000;
const HUB_WARN_MIN_INTERVAL_MS = 60000;
// The hub's own /pair guard is 10 calls a minute; the probe walks eight ports,
// so one honest wait is cheaper than a storm that can never succeed.
const HUB_PAIR_COOLDOWN_MS = 65000;

// A probe against a dead port must not hang the queue behind it.
function hubTimeoutSignal() {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(HUB_PROBE_TIMEOUT_MS);
  }
  const controller = new AbortController();
  setTimeout(() => controller.abort(), HUB_PROBE_TIMEOUT_MS);
  return controller.signal;
}

// Reads a body as JSON only when the responder claims to be JSON. An SPA on the
// same port answers 200 text/html for every path; treating that as a hub
// response is how a text/html EventSource gets opened against a stranger.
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
    // A remote hub was configured on purpose: do not probe local ports instead.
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
  // M-09: the hub no longer echoes the nonce on a bad-nonce, so the client
  // cannot bootstrap from an echo. The operator reads the current nonce from
  // the hub's tray tooltip and enters it under Download hub in options; the
  // stored nonce is what the handshake spends.
  //
  // No stored nonce is not a dead end: the hub lets an origin it has already
  // paired re-pair without one, which is how an extension that lost its
  // storage (new profile, reinstall) heals itself. An origin the hub has
  // never seen still gets 403 bad-nonce, and the error below names the tray.
  const { hubNonce } = await chrome.storage.local.get(['hubNonce']);
  const nonce = String(hubNonce || '').trim();
  // POST, not GET: a browser extension's cross-site GET fetch carries no
  // Origin header (verified against a live service worker), and the hub's
  // front-runner guard requires one. Cross-site POSTs do carry it.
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
  // Every other status is its own fact. Collapsing a 429 into "not accepting
  // pairing" is how a rate limit became indistinguishable from a dead port.
  // A bad nonce is the operator's to fix: the tray shows the current one.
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

// One port, one verdict: a working session, or null. Never throws, because a
// dead candidate is the normal case for every port but one.
async function hubAuthenticate(hubUrl, settings) {
  const token = settings.hubToken || null;
  if (token) {
    const health = await hubHealth(hubUrl, token);
    if (health) {
      return { hubUrl, token, version: health.version || null };
    }
    // A token for another profile, another origin or a rotated secret cannot be
    // reused; it is replaced by a fresh handshake below.
  }
  // The hub allows ten /pair calls a minute and nothing else on that route. A
  // client that re-pairs on every probe spends that budget on its own retries
  // and then cannot pair at all, so a refused handshake parks the whole loop
  // instead of repeating it.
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

// Why the last probe of every candidate failed, so the caller can say what is
// actually wrong instead of "no authenticated hub". The old code discarded each
// candidate's error, which is how a rate-limited pairing looked identical to a
// dead port and cost an hour of guessing.
let hubLastFailures = [];

function hubFailureSummary() {
  if (hubLastFailures.length === 0) return null;
  return hubLastFailures.map((entry) => `${entry.hubUrl}: ${entry.reason}`).join('; ');
}

// Forget the cached session: the hub restarted, rotated its token, or closed a
// stream that this session said was authorised.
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
      // A rate-limited handshake is the hub asking for a pause, not a dead port.
      if (/pairing refused \(HTTP 429|rate-limited/i.test(reason)) {
        hubPairCooldownUntil = Date.now() + HUB_PAIR_COOLDOWN_MS;
      }
      session = null;
    }
    if (!session) continue;
    if (hubUrl !== configured) {
      // The hub moved, or the saved port belongs to a stranger: record where it
      // actually answered so the next call starts there instead of re-probing.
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

// ---------------------------------------------------------------- event stream

// EventSource cannot send headers, so the token rides in the query string (the
// hub accepts ?token= for exactly this case). The stream is only opened once
// hubSession has proved the responder is a hub: a stranger answering text/html
// aborts the stream with a MIME error, and EventSource would then retry that
// dead URL forever.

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
    // One line a minute, carrying the real cause. The stream retries on its own
    // schedule; printing per attempt turned one dead port into a page of stack
    // trace and hid the reason it was dead.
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
    hubEventSource = new EventSource(`${session.hubUrl}/events?token=${encodeURIComponent(session.token)}`);
  } catch (error) {
    console.warn('Failed to connect to hub events:', error.message);
    hubScheduleEventRetry();
    return null;
  }

  hubEventSource.onopen = () => {
    // A stream that opened proves the session is good: reset the backoff.
    hubEventRetryDelay = HUB_EVENT_MIN_RETRY_MS;
    // A reopened stream may have missed terminal events while it was down —
    // the rows it should have settled are parked. Fire the caller's resync on
    // every open (idempotent by contract), not only at startup: a hub that
    // comes up after the worker does still settles its rows on first open.
    if (typeof hubEventHandlers.onReconnected === 'function') {
      try {
        hubEventHandlers.onReconnected();
      } catch (error) {
        console.warn('Hub resync handler error:', error.message);
      }
    }
  };
  hubEventSource.onerror = () => {
    // Going back through the handshake is what lets the stream follow the hub
    // to a new port after a restart.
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
      // M-38's gap mark, read at last: the hub dropped events for this
      // subscriber (its queue filled). Terminal states may be among them, so
      // the silence gets a name here and the caller resyncs parked rows.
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

// ---------------------------------------------------------------- enqueue

// The hub leg fans out over every item on a page, so one bad hub setting used to
// print the same line dozens of times per scroll. One line a minute is enough to
// explain why the queue fell back to a direct download.
const hubWarnAt = new Map();
// M-121: one key per hub|page pair, never pruned: a long worker life against a
// crawling session grows the map without bound. Stale keys leave after the
// TTL; past the ceiling the oldest go first.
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
  // fetchWithTimeout is the bundle's paced fetch: a hub write to disk can take a
  // while, so the default window applies rather than the 1.5s probe window.
  const send = typeof fetchWithTimeout === 'function' ? fetchWithTimeout : fetch;
  return send(`${session.hubUrl}/enqueue`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.token}`
    },
    body: JSON.stringify(downloadRoot ? { jobId, items: [item], downloadRoot } : { jobId, items: [item] })
  });
}

// Tell the hub a cancelled row is cancelled. Without this the hub keeps
// fetching bytes nobody will ever render, and its event stream then lands on a
// tombstone. Best-effort by contract: the row is already cancelled locally when
// this runs, so a dead hub must not resurrect or block the cancel.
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

// The reconcile lane: parked hub-queued rows ask what became of them. The
// stream that settles a hub row can die with a worker or hub restart between
// enqueue and settle; without this ask the row sits "queued on the hub"
// forever while the hub finished (or lost) it. Returns the event-shaped rows,
// or null when the hub is not there to answer.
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

// Read-only preview of the hub's configured targets for a URL. No job is
// created, so repeating it changes nothing — the panel can call it on every
// open before committing.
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

// Placement intent for the hub protocol (downloadRoot is relative, never
// absolute): when a target inside the library share is given, return the folder
// under the library root so the hub writes there directly. hostLibraryTarget is
// background-side, so the typeof guard keeps this module testable standalone.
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
  // M-122: the hub's _dir sanitises each segment, so nothing escapes today;
  // normalise at the client too, so a rel carrying '.' or '..' segments never
  // reaches the wire as something the hub has to guess about.
  const rel = targetDir.slice(rootDir.length + 1)
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .join('/');
  return rel.length ? rel : null;
}

// Cookies the page already holds for the media host. A CloudFront-signed CDN
// answers the master and then 403s every variant with "Missing Key-Pair-Id"
// unless its signed cookies ride along, and the hub holds no jar of its own.
async function mediaCookiesFor(url) {
  if (!chrome.cookies || !chrome.cookies.getAll) return null;
  try {
    const list = await chrome.cookies.getAll({ url });
    if (!Array.isArray(list) || list.length === 0) return null;
    const jar = {};
    for (const cookie of list.slice(0, 40)) {
      if (cookie && cookie.name) jar[cookie.name] = cookie.value;
    }
    return Object.keys(jar).length > 0 ? jar : null;
  } catch (error) {
    return null;
  }
}

// The classifier is a sibling module in the browser bundle and a require() in
// Node tests; either way the lane decision is the same pure function.
let drmCandidateFor = (typeof isDrmCandidate === 'function') ? isDrmCandidate : null;
if (!drmCandidateFor && typeof require === 'function') {
  try {
    drmCandidateFor = require('./drm-candidates.js').isDrmCandidate;
  } catch (error) {
    drmCandidateFor = null;
  }
}

// A DRM-shaped URL (manifest, encryption=, key endpoint) is not a file: the
// hub routes those to the widepipe lane. Genuine non-DRM manifests keep the
// advanced lane; everything else stays server-safe.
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

// Sends one download task to the hub. Returns the hub's accepted job, or null so
// the caller can fall back to the direct download path.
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
    // The composed name, not the URL leaf: a manifest is otherwise "master",
    // and a numbered rendition "720p", for every video on the site.
    namingHint: downloadTask.title || downloadTask.filename,
    referer: downloadTask.pageUrl,
    pageUrl: downloadTask.pageUrl,
    laneTag
  };
  // Where the hub should route the fetch when it is not the browser doing it
  if (settings.torProxy) {
    item.proxy = settings.torProxy;
  } else if (typeof isOnionUrl === 'function' && typeof currentTorSocks === 'function'
      && [downloadTask.url, ...(downloadTask.urls || [])].some(isOnionUrl)) {
    // An .onion origin has no clearnet route at all: an untagged item's fetch
    // dies on DNS at the hub. When the operator has not pinned a hub-wide
    // torProxy, tag the item with the worker's resolved Tor SOCKS route.
    const socks = await currentTorSocks().catch((routeError) => {
      console.warn('Tor route lookup failed for onion enqueue:', routeError && routeError.message);
      return null;
    });
    if (socks) {
      item.proxy = socks;
    }
  }
  const cookies = await mediaCookiesFor(downloadTask.url);
  if (cookies) {
    item.cookies = cookies;
  }
  // The scraped record travels too, so the hub can write the same `.metadata`
  // sidecar the native host writes for a browser download instead of leaving an
  // opaque blob behind.
  const metadata = Object.assign({}, downloadTask.metadata || {});
  if (laneTag === 'widepipe') metadata.drmCandidate = true;
  if (downloadTask.title) metadata.title = downloadTask.title;
  if (downloadTask.pageUrl) metadata.pageUrl = downloadTask.pageUrl;
  if (downloadTask.site) metadata.site = downloadTask.site;
  if (Object.keys(metadata).length > 0) {
    item.metadata = metadata;
  }

  // Placement intent: the folder this task would use in the browser lane, as a
  // path relative to the library root. pickDownloadFolder already decides where
  // a file goes, so the hub must not decide it a second time — otherwise every
  // hub item lands flat in the hub root, which is where the last 8 GB went.
  // 'move' with no deeper target means the root itself, i.e. no subfolder.
  // Both helpers are background-side, hence the globalThis lookups.
  const folder = typeof globalThis.pickDownloadFolder === 'function'
    ? await globalThis.pickDownloadFolder()
    : null;
  const downloadRoot = folder && folder.mode === 'subdir'
    ? folder.sub
    : await hubDownloadRoot(downloadTask.absoluteTarget || (folder && folder.absolute) || null);

  try {
    let response = await hubPostEnqueue(session, jobId, item, downloadRoot);
    if (response.status === 401 || response.status === 403) {
      // Token for another profile or a rotated secret: drop it, re-pair, and try
      // this download once more before giving up on the hub.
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

/* exported hubSession, hubTokenFromPair, forgetHubSession, hubConnectEvents,
   hubCloseEvents, hubEnqueue, hubLinkPeek, hubFailureSummary, HUB_DEFAULT_URL */

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    hubSession,
    hubTokenFromPair,
    forgetHubSession,
    hubConnectEvents,
    hubCloseEvents,
    hubEnqueue,
    hubCancelItem,
    hubItemStates,
    hubLinkPeek,
    hubFailureSummary,
    HUB_DEFAULT_URL
  };
}
// <<< lib/hub-client.js <<<

// >>> lib/x-profile.js (generated by scripts/build-background.mjs -- edit lib/x-profile.js) >>>
/* exported resolveXProfile */
// X profiles are timelines, not yt-dlp video URLs. Resolve only the matching
// open profile tab; another X tab's session/history is not this user's media.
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

// Serialized into the page: no closure dependencies. X renders only the posts
// near the viewport and fetches a video only when its post approaches the
// screen, so a static read of the DOM sees one or two videos no matter how long
// the timeline is. The only honest harvest is to scroll: collect, advance one
// viewport, wait for the next slice to render, repeat until several viewports
// in a row add nothing (end of timeline or an X "Retry" wall).
//
// The author check stays: recommendations, ads and quoted posts carry status
// links to other accounts, and collecting those would turn a profile download
// into other people's videos. Retweets wrap the original author's status, so
// they are excluded by the same rule.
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
        } catch (error) { /* Ignore malformed page links. */ }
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
      // A viewport that adds nothing is progress toward the end; consecutive
      // empty viewports mean the timeline is done or blocked.
      idle = seen.size === before ? idle + 1 : 0;
    }
  } finally {
    // The scroller borrows the user's tab; leave it where it was found. The
    // posts collected are status URLs, not DOM nodes, so virtualization
    // discarding them afterwards costs nothing.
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
  } catch (error) { /* Network history may still contain playable media. */ }
  // The scroll also makes X fetch the manifests of everything it passed, so the
  // network tap below is a second harvest of the same pass, not a stale read.
  await harvestTabHistory(tab.id);
  const media = getDetectedMediaForTab(tab.id).filter(item => {
    return xProfileHosts.hostFromUrl(item.url) === 'video.twimg.com' && !isSegmentMedia(item);
  });
  if (!posts.length && !media.length) {
    throw new Error('No video posts found while scrolling this profile. Open its Media tab and make sure videos play, then retry; or download an individual /status/ post.');
  }
  return { posts, media, tabId: tab.id };
}

// Only defined in Node. In the service worker this whole file is inlined and
// `module` does not exist, so the block is skipped there. Same convention as
// lib/adaptive-throttle.js: M-126 — the file can be required for a unit test
// without leaning on the sandbox loader alone.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { xProfileName, scrollXVideoPosts, resolveXProfile };
}
// <<< lib/x-profile.js <<<

// The vm harness loads this bundle without `self`; a real worker always has
// it. Gating auto-initialize on that seam keeps the sandbox dormant until a
// test drives it — the harness's deep-stub IndexedDB would otherwise hang the
// storage layer's ready-gate (and the hub client's background flows) for the
// life of every test in the file. Production workers initialize exactly as
// before; this only stops the sandbox from half-initializing.
//
// The gate wraps ONLY the initialize() call: the inlined module blocks above
// it stay at program root. A module worker is strict, so a function declared
// inside this if-block would be block-scoped — invisible to every top-level
// caller (handleMessage's sentinel reads, the hub client's DRM classifier
// lookup) while the sloppy-mode vm harness still saw them through Annex B
// hoisting. The lint no-undef/no-inner-declarations errors on the bundle were
// this bug, not noise.
// >>> lib/drm-candidates.js (generated by scripts/build-background.mjs -- edit lib/drm-candidates.js) >>>
// lib/drm-candidates.js -- DRM-shaped URLs, classified once.
//
// A manifest or a key endpoint is not a file: lane 2's plain HTTP fetch cannot
// turn it into playable media. The extension tags these at enqueue time so the
// hub routes them to the widepipe lane instead of the normal download lane.
// Detection only; nothing here fetches or decrypts.
//
// Loaded three ways: inlined into background.js by scripts/build-background.mjs,
// require()d by tests, and available as a global in a plain-script page.
const DRM_MANIFEST = /\.(?:mpd|m3u8)(?:[?#]|$)/i;
const DRM_ENCRYPTION_PARAM = /[?&]encryption(?:=|&|$)/i;
const DRM_KEY_ENDPOINT = /(?:video-key\.php|\/(?:licen[cs]e|widevine|clearkey)(?:[/?#.]|$))/i;
const DRM_PAGE_HINT = /contentprotection|widevine|encrypted[-_ ]?media/i;
// The stream containers a context hint may promote. Audit 1.3: the hints
// below are the classifier's only promotion path, and promotion must not
// turn a bare page URL into a widepipe candidate.
const DRM_MEDIA_SHAPE = /\.(?:mp4|m4v|webm|mkv|mov|ts|m4s|m3u8|mpd|mp3|m4a|aac|ogg|opus|wav|flac)(?:[?#]|$)/i;

function isDrmCandidate(url, context) {
  const value = String(url || '');
  if (!value) return false;
  if (DRM_MANIFEST.test(value)) return true;
  if (DRM_ENCRYPTION_PARAM.test(value)) return true;
  if (DRM_KEY_ENDPOINT.test(value)) return true;

  // Audit 1.3: a context hint promotes a URL that could be media — the
  // player's video.mp4 the page says is DRM — never a bare page URL. Without
  // this shape gate, a page whose text says "Widevine" misroutes its own URL
  // (or any extensionless link) to the widepipe lane, where it fails
  // payload-not-media instead of lane 2's named failure. The URL-shaped rules
  // above stay unconditional; the gate binds only the hints. No producer sets
  // them in the tree today; when one lands it carries a media URL, which is
  // exactly what this permits.
  if (!DRM_MEDIA_SHAPE.test(value)) return false;
  const ctx = context || {};
  if (ctx.drm === true || ctx.contentProtection === true) return true;
  if (typeof ctx.pageText === 'string' && DRM_PAGE_HINT.test(ctx.pageText.slice(0, 20000))) {
    return true;
  }
  return false;
}

/* exported isDrmCandidate */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { isDrmCandidate };
}
// <<< lib/drm-candidates.js <<<

// >>> lib/stream-sentinel.js (generated by scripts/build-background.mjs -- edit lib/stream-sentinel.js) >>>
// lib/stream-sentinel.js -- the passive front door: watch what the browser
// loads, remember the video-shaped things, say nothing until asked.
//
// Video-DownloadHelper-style detection: a webRequest listener narrowed by
// match-pattern filters to video manifests (.mpd, .m3u8) and direct media
// (.mp4, .webm), so a page with no video traffic costs the browser one
// filter-table lookup per request and the worker nothing at all. Every
// request that does arrive is classified once, deduplicated by URL, and
// kept in a per-tab list capped at SENTINEL_MAX_PER_TAB entries. The list
// dies with the tab's navigation or its close.
//
// DRM marking delegates to the existing classifier (lib/drm-candidates.js):
// the sentinel decides what a stream IS, never how it is fetched. Nothing
// here fetches, decrypts, or phones home — the whole list is memory in the
// worker, and the popup reads it over the message port.
//
// Loaded three ways: inlined into background.js by scripts/build-background.mjs,
// require()d by tests, and never as a page script.

const SENTINEL_MAX_PER_TAB = 20;

// Hosts the sentinel never records: the hub, the native host's loopback, and
// any local dev server all live here, and their traffic is this extension's
// own plumbing, not a page's video.
const SENTINEL_SKIP_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

const SENTINEL_MANIFEST_RE = /\.(?:mpd|m3u8)(?:[?#]|$)/i;
const SENTINEL_MEDIA_RE = /\.(?:mp4|webm)(?:[?#]|$)/i;
const SENTINEL_MPD_RE = /\.mpd(?:[?#]|$)/i;
const SENTINEL_WEBM_RE = /\.webm(?:[?#]|$)/i;

// The webRequest filter table. Chrome matches these before the listener ever
// runs, which is what makes the sentinel nearly free: a page serving only
// images, scripts and HTML never enters this module at all. Query strings
// ride along (match patterns ignore them, and the regexes below see the
// full URL), so `master.m3u8?token=x` and `video.mp4#frag` both arrive.
const SENTINEL_URL_FILTERS = [
  '*://*/*.mpd*',
  '*://*/*.m3u8*',
  '*://*/*.mp4*',
  '*://*/*.webm*'
];

// The classifier is a sibling module in the browser bundle and a require() in
// Node tests; either way the DRM verdict is the same pure function. Fallback
// when neither is reachable: a manifest is DRM-shaped by definition, which
// is the classifier's own first rule.
let sentinelDrmFor = (typeof isDrmCandidate === 'function') ? isDrmCandidate : null;
if (!sentinelDrmFor && typeof require === 'function') {
  try {
    sentinelDrmFor = require('./drm-candidates.js').isDrmCandidate;
  } catch (error) {
    sentinelDrmFor = null;
  }
}

// tabId -> Map(url -> entry), insertion order = recency (re-recorded URLs are
// deleted and re-set to the back). One Map per tab, wiped on navigation.
const sentinelStreamsByTab = new Map();

// Classify a URL without recording it: { type, drm } where type is the
// container ('mpd' | 'm3u8' | 'mp4' | 'webm') or null when the URL is not
// video-shaped, and drm is the existing classifier's verdict for the same
// URLs it was written for (manifests, encryption= params, key endpoints).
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

// The recording gate: video-shaped, on a host worth watching. Loopback and
// the extension's own plumbing are skipped before any parsing cost.
function sentinelMatchUrl(url) {
  const value = String(url || '');
  if (!value) return null;
  const host = sentinelHosts.hostFromUrl(value);
  if (!host) return null;
  if (SENTINEL_SKIP_HOSTS.has(host)) return null;
  const match = sentinelClassify(value);
  return match.type ? match : null;
}

// Record one stream for a tab. Deduplicated by URL (a re-recorded URL moves
// to the back, never doubles), capped at the 20 most recent, and returned as
// the entry that now sits in the list — or null when the URL is not worth
// recording at all.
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

// The tab's list, newest first. A copy: the caller may render it, the list
// keeps mutating under it.
function sentinelList(tabId) {
  const tabStreams = sentinelStreamsByTab.get(tabId);
  if (!tabStreams) return [];
  return Array.from(tabStreams.values()).reverse();
}

// Wipe one tab's list (navigation away, tab closed) or every list (worker
// reset, tests).
function sentinelWipe(tabId) {
  sentinelStreamsByTab.delete(tabId);
}

function sentinelClearAll() {
  sentinelStreamsByTab.clear();
}

// How many tabs currently hold at least one detected stream — the number the
// toolbar badge shows.
function sentinelTabCount() {
  let count = 0;
  for (const tabStreams of sentinelStreamsByTab.values()) {
    if (tabStreams.size > 0) count += 1;
  }
  return count;
}

// The webRequest listener. Narrowed by the filter table above, so this runs
// only for video-shaped URLs; the host skip and the classifier are the
// second gate. pageUrl rides in from the main-frame record when the caller
// keeps one; best-effort, because the popup knows the real tab URL anyway.
function sentinelOnBeforeRequest(details) {
  const tabId = details && details.tabId;
  if (!Number.isInteger(tabId) || tabId < 0) return null;
  const entry = sentinelRecord(tabId, details && details.url, details && details.pageUrl);
  if (entry) {
    sentinelNotify(tabId, entry);
  }
  return entry;
}

// Set by the worker to react to detections (badge, popup push). One
// listener, called with (tabId, entry). webRequest listeners must not
// propagate, so a throwing consumer is swallowed here — the record already
// landed, and one bad badge must not mute the sniffer.
let sentinelOnChange = null;

function sentinelNotify(tabId, entry) {
  if (typeof sentinelOnChange !== 'function') return;
  try {
    sentinelOnChange(tabId, entry);
  } catch (error) {
    // The change listener is UI glue (badge, popup push); its failures are
    // its own.
  }
}

function sentinelSetChangeListener(fn) {
  sentinelOnChange = typeof fn === 'function' ? fn : null;
}

// Wire the listener once per worker lifetime. Guards keep the module
// require()-able in Node (no chrome) and lazy in tests (no webRequest).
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
    // A main-frame load means the page navigated (or reloaded): whatever was
    // detected belonged to the page that is gone. changeInfo.status needs no
    // "tabs" permission; only changeInfo.url would.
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

/* exported sentinelClassify, sentinelMatchUrl, sentinelRecord, sentinelList,
   sentinelWipe, sentinelClearAll, sentinelTabCount, sentinelOnBeforeRequest,
   sentinelSetChangeListener, attachStreamSentinel, SENTINEL_MAX_PER_TAB,
   SENTINEL_URL_FILTERS */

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
// <<< lib/stream-sentinel.js <<<

// The passive front door's wiring, here (after every inlined module, before
// the self-gate) because the sentinel's const filter table only exists once
// its block has run. The listener is narrowed by that table to video-shaped
// URLs, so pages with no video traffic never enter the module; the change
// listener pushes an open popup to repaint its stream list. Top-level like
// the sniffer registrations — the vm harness loads the bundle without a real
// chrome and the deep stub absorbs the call.
attachStreamSentinel();
sentinelSetChangeListener((tabId) => {
  safeSendMessage({ action: 'sentinelUpdated', tabId: Number.isInteger(tabId) ? tabId : null });
  // The tab count is one of the badge's faces: a detection adds, a navigation
  // or tab close takes away.
  updateActionBadge();
});

// >>> lib/msg-auth.js (generated by scripts/build-background.mjs -- edit lib/msg-auth.js) >>>
// lib/msg-auth.js -- handleMessage actions for the auth domain.
//
// site tokens, hub link peek, remote storage credentials and the Google auth flow.
//
// Extracted from the handleMessage switch so the router is a table and each
// domain is require()able in tests. Inlined into background.js between its
// sentinels by scripts/build-background.mjs -- edit here, then rebuild.

async function handleMsgSaveSiteTokens(_request, respond, _sender) {
{
  // F9: localStorage tokens are page-controlled and had no consumer; dropped.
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
    googleDriveEmail: email
  });
  await chrome.storage.local.remove([
    'googleDriveRefreshToken',
    'googleDriveTokenExpiry'
  ]);

  respond({ success: true, email });
  return;
}
}
// <<< lib/msg-auth.js <<<

// >>> lib/msg-detection.js (generated by scripts/build-background.mjs -- edit lib/msg-detection.js) >>>
// lib/msg-detection.js -- handleMessage actions for the detection domain.
//
// page detection and scraping: the sniffer map, card crawls, link scans, HLS variants, title resolution and article text.
//
// Extracted from the handleMessage switch so the router is a table and each
// domain is require()able in tests. Inlined into background.js between its
// sentinels by scripts/build-background.mjs -- edit here, then rebuild.

async function handleMsgMediaDetected(request, respond, sender) {
{
  const settings = await chrome.storage.local.get('autoDownloadEnabled');
  // With `request.sender` here (always undefined) every tab shared the `-1`
  // timer key, so a detection in one tab cancelled another tab's pending
  // auto-download, and queueBestForTab(-1) never saw the sniffer's streams.
  const tabId = sender && sender.tab && sender.tab.id;
  const detectedTabUrl = sender && sender.tab && sender.tab.url;
  if (detectedTabUrl) {
    captureSiteAuth(detectedTabUrl, detectedTabUrl);
  }

  // The DOM knows two things the sniffer never sees: the player's poster
  // frame and the card's own label. Fold them into the sniffer's entry so
  // the popup row gets a thumbnail and a real name before anything is
  // queued. This runs whether or not auto-download is on.
  const domInfo = request.mediaInfo || {};
  if (tabId != null && /^https?:/i.test(domInfo.detectedUrl || '')) {
    let domTabMedia = detectedMediaByTab.get(tabId);
    if (!domTabMedia) {
      domTabMedia = new Map();
      detectedMediaByTab.set(tabId, domTabMedia);
    }
    const domPrior = domTabMedia.get(domInfo.detectedUrl) || {};
    domTabMedia.set(domInfo.detectedUrl, {
      ...domPrior,
      url: domInfo.detectedUrl,
      mimeType: domPrior.mimeType || domInfo.streamType || 'unknown',
      thumbnail: domInfo.thumbnail || domPrior.thumbnail || null,
      itemTitle: domInfo.itemTitle || domPrior.itemTitle || null,
      pageUrl: domInfo.pageUrl || domPrior.pageUrl || detectedTabUrl || null,
      timestamp: Date.now()
    });
    scheduleDetectedMediaPersist();
  }

  if (settings.autoDownloadEnabled === false) {
    console.log('Auto-download disabled; not queuing download');
    respond({ success: true, downloadId: null });
    return;
  }

  // Detections arrive per element, and the full stream usually appears a
  // moment after the player's placeholder. Choosing instantly is what put
  // 20-second clips on disk, so the pick is deferred and made once per
  // page from every candidate seen in the meantime (see queueBestForTab).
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
  // Negative asks for the whole page (CARD_CRAWL_MAX_ALL); 0 still means "none", which
  // is what the crawl-off switch relies on. The old ceiling of 60 silently truncated a
  // 178-video listing, so the cap moved up to CARD_CRAWL_MAX_LIMIT and "all" became a
  // value a caller can actually ask for.
  const max = Number.isFinite(numericMax)
    ? (numericMax < 0 ? CARD_CRAWL_MAX_ALL : Math.min(CARD_CRAWL_MAX_LIMIT, Math.floor(numericMax)))
    : CARD_CRAWL_MAX_ALL;
  const job = makeCardCrawlJob(request.jobId);
  activeCardCrawls.set(job.id, job);
  const operation = (async () => {
    // Bounded on its own because the crawl's deadline is sized from the card count, and
    // the card count is only known once this read comes back.
    const links = await cardCrawlTimeout(
      collectCardCrawlLinks(request.url, max, Array.isArray(request.links) ? request.links : null),
      CARD_CRAWL_COLLECTION_TIMEOUT_MS, 'Card crawl overall timeout (listing read)',
      () => stopCardCrawl(job));
    ensureCardCrawlActive(job);
    job.total = links.length;
    // The deadline follows the page instead of the page being cut to the deadline. With
    // a fixed 300 s ceiling and a 2-wide pool, a 60-card listing ran out of budget mid
    // page and still answered success — the crawl died after its first few cards, which
    // is what "I scraped the tab and nothing downloaded" actually was.
    job.budgetMs = cardCrawlBudgetMs(links.length);
    reportCardCrawlProgress(job);
    await cardCrawlTimeout(Promise.race([runCardCrawl(job, links), job.cancellation]), job.budgetMs,
      'Card crawl overall timeout', () => stopCardCrawl(job));
  })();
  job.finished = operation
    .then(() => ({
      success: true,
      jobId: job.id,
      // Attribution: a caller driving several tabs has to know which listing this
      // answer belongs to, and which cards inside it produced what.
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
    // A crawl that ran out of budget is not a crawl that did nothing: the cards it
    // already queued stay queued, so the answer has to carry the count even on failure.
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
  // One-level crawl of the current page: every linked video/gallery/
  // pagination URL it lists, scraped for its media. "Page 1, get them all."
  if (!request.url) {
    respond({ success: false, error: 'scanLinks requires url' });
    return;
  }
  try {
    // The caller's tab is the only context an onion host trusts; it is used
    // for the page that tab is showing, never for a linked page.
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
          // findListingLinks keeps each anchor's title/thumbnail; a Set of
          // objects would not dedupe, so the metadata rides in a side map
          // keyed by URL and `links` stays a list of strings.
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
        // A 200 with zero links is checked against the rendered tab below.
      } else {
        // A 403/503 listing used to fall through silently and the scan then
        // reported "no links found" over an error the operator never saw.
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

    // The native host parses best (manifests, paywalled DOM), but it is
    // optional. With it down this used to return nothing at all and the
    // popup said "No videos found here" over a page full of them. The
    // in-extension scrape always runs; the native pass stops after the
    // first host-level failure instead of paying a timeout per page.
    let useNative = true;

    const media = [];
    for (const url of pages) {
      // Each crawled page can be a different host, and the popup labels every
      // candidate it yields with the site it came from.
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
      // The plan says which methods run for this page; the helpers say
      // what each one does. The tab-local methods (sniff, harvest) stay
      // excluded, but the scrape keeps the caller's tab when this is the
      // page it is showing - that is the only in-page context available.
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
  // One pass over every open tab: the scraped direct files *and* the
  // streams the sniffer captured, deduplicated across tabs by canonical
  // URL. Queueing each item through addToQueue applies the persistent
  // "already scraped" index, so repeat passes only fetch new media.
  const tabs = (await chrome.tabs.query({}))
    .filter(tab => /^https?:/i.test(tab.url || ''));
  // Sequential scraping over dozens of tabs is what made "all tabs" look broken:
  // the popup that asked for it closed long before the pass finished, and the
  // result was thrown away. So the pass is bounded by a wall-clock budget and
  // reports how far it got; the caller keeps whatever it collected.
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
  // "found 3" out of 16 tabs is not answerable from the old event line, so the
  // two ways a tab contributes nothing get counted separately: one is a tab whose
  // content script died with the previous worker session (fixable by injecting),
  // the other is a tab that genuinely holds no media.
  let injectedTabs = 0;
  let emptyTabs = 0;
  let junkDropped = 0;
  // The harvest counter is the one that answers "why was this tab empty before":
  // media the page fetched before the extension had any listeners to hear about
  // it. If harvestedTabs is large and found is still small, the loss is downstream
  // (preview filter or dedup index), not in detection.
  let harvestedTabs = 0;
  let harvestedItems = 0;

  // A tab opened before the extension reloaded has no content script at all, so
  // its DOM half of the scrape is silently gone and the sniffer has nothing for
  // it. content.js tolerates a second injection and re-sends mediaDetected on
  // load, so injecting revives the tab instead of scoring it as empty. allFrames
  // first because a player parked in an iframe is the common case; one
  // inaccessible frame rejects the whole call, so retry the top frame alone.
  const reviveTab = async (tab) => {
    let lastError = null;
    for (const allFrames of [true, false]) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id, allFrames },
          files: ['lib/host-normalizer.js', 'content.js']
        });
        return true;
      } catch (error) {
        lastError = error;
      }
    }
    // Both passes failed: a player parked in an inaccessible iframe is not
    // recoverable from the top frame, and the tab then reads as empty with no
    // record of why.
    noteScrapeFailure('revive', tab.url,
      lastError || new Error('content script injection rejected on both passes'));
    return false;
  };

  const scrapeOneTab = async (tab) => {
    captureSiteAuth(tab.url, tab.url);
    // A listing page that nobody scrolled has no items in the DOM yet, so its
    // scrape returns nothing. Drive the lazy loader first, on listing-ish pages
    // only, where scrolling is what reveals the items.
    if (isListingPageUrl(tab.url)) {
      await chrome.tabs.sendMessage(tab.id, { action: 'driveScroll' }, { frameId: 0 }).catch(() => null);
    }
    // The plan says which methods run for this tab, in order: the resource
    // timeline is durable (it covers the case the sniffer structurally
    // cannot), the scrape is the fallback, and the sniffer is read last so a
    // revived tab has settled.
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
        // Only revive tabs the sniffer knows nothing about: a tab with media already
        // captured has a live script, and re-injecting 16 healthy tabs is wasted
        // work inside a 25 s budget.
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

  // Tabs are independent network round trips, so the pool is what makes the
  // budget useful: sequential scraping covered ~12 tabs in 25 s and the rest
  // silently vanished. Six at a time is where a page's own connection limit
  // (6 per origin in Chrome) stops helping, and past it the waits just queue.
  const worker = async () => {
    while (nextIndex < queue.length) {
      // Checked before starting a tab, never mid-scrape: an in-flight scrape
      // completes instead of being abandoned, so `partial` means "tabs nobody
      // started", not "work thrown away".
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

  // Merged in tab order so the dedupe winner is deterministic: the earliest
  // tab holding a URL supplies the record, whatever order the workers finished
  // in. A Set filled during the race would make the winner depend on timing.
  const seen = new Set();
  const seenPages = new Set();
  const videos = [];
  // Linked video pages (kind:'page') are not media, but they are not junk
  // either: the hub's server-safe lane scrapes a page URL for its stream
  // (hub/lanes/lane2_direct.py). Collect them deduped so the popup can hand
  // them to the hub instead of the old `kind !== 'media'` drop throwing them
  // away — the same URLs findRelatedVideos worked to find.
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
      // v2: pages crowding several media elements yield their thumbnails
      // and gallery animations as junk, not downloads.
      if (tabMediaCount > 1 &&
        (PREVIEW_URL_PATTERN.test(item.url) || GIF_ENDPOINT_PATTERN.test(item.url))) {
        continue;
      }
      // The block above needs a crowded tab before it dares drop anything;
      // brand chrome never needs that permission.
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
    // The native host runs bypass.py (requests + BeautifulSoup) for the
    // best parsing; the in-extension fetcher is the no-Python fallback.
    let article = null;
    const siteEntry = (await getSiteAuthMap())[new URL(request.url).origin];
    try {
      article = await nativeRequest({
        action: 'fetchArticle',
        url: request.url,
        mode: request.mode || null,
        cookieHeader: (siteEntry && siteEntry.cookieHeader) || null,
        authHeader: (siteEntry && siteEntry.authHeader) || null
      }, 45000);
    } catch (error) {
      console.warn('bypass.py unavailable, using in-extension fetcher:', error.message);
    }
    if (!article || !article.success) {
      article = await fetchArticleText(request.url);
    }
    if (article.success && request.mode !== 'media') {
      // Data URL keeps it dependency-free; chrome.downloads writes it to disk.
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
  const media = getDetectedMediaForTab(request.tabId);
  const pageUrlForWall = request.pageUrl || (media[0] && media[0].pageUrl) || null;
  const wall = pageUrlForWall ? pagePaywall.get(String(pageUrlForWall)) : null;
  respond({ success: true, media, paywall: wall });
  return;
}
}

async function handleMsgGetSentinelStreams(request, respond, _sender) {
// The sentinel's per-tab list for the popup's "Videos on this page"
// panel: every stream the worker has seen this page load, newest first,
// each carrying its container type and the classifier's DRM verdict.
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

// The all-tabs scrape now collects linked video pages (kind:'page') that the
// old `kind !== 'media'` drop threw away. The hub's server-safe lane scrapes a
// page URL for its stream (hub/lanes/lane2_direct.py), so hand them over
// through the same hubEnqueue rail the media queue uses — the hub dedupes
// against its persistent index, and an .onion page rides the Tor SOCKS route
// hubEnqueue already tags. One hub job per page; counts go back so the popup
// can say what left for the hub instead of failing silently.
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
    // hubEnqueue returns null when the hub is off or unreachable (it logs the
    // warning itself); count that page as skipped rather than throwing.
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

// One scraper per listing tab, released one at a time with a gap between
// releases, and a tab only joins the Completed group once its scraper has
// finished. This is the operator's design, stated after a run where every
// listing was scraped at once: the downloads all started on the same tick,
// nothing could say which tab produced what, and no tab was ever marked done.
//
// Two rules that are load-bearing and easy to lose in a later edit:
//   * the release gate waits on a schedule, not on the previous tab finishing,
//     so raising concurrency keeps the stagger instead of collapsing it;
//   * a tab whose listing yielded no card links stays where it is. "Unscrapped"
//     is what the user reads; filing a tab that produced nothing under Completed
//     hides the work that did not happen.
async function handleMsgCrawlCardsAcrossTabs(request, respond, _sender) {
{
  // Default is the whole page: a tab scrape that quietly takes the first 60 videos of a
  // 178-video listing is not a tab scrape, it is a sample. Callers that want a smaller
  // bite pass max explicitly.
  const max = crawlIntParam(request.max, CARD_CRAWL_MAX_ALL, -1, CARD_CRAWL_MAX_LIMIT);
  const staggerMs = crawlIntParam(request.staggerMs, LISTING_CRAWL_STAGGER_MS, 0, 120000);
  const concurrency = crawlIntParam(request.concurrency, LISTING_CRAWL_CONCURRENCY, 1, 6);
  const tabLimit = crawlIntParam(request.tabLimit, LISTING_CRAWL_TAB_LIMIT, 1, 200);
  const groupTitle = (typeof request.groupTitle === 'string' && request.groupTitle.trim())
    ? request.groupTitle.trim().slice(0, 40)
    : COMPLETED_TAB_GROUP_TITLE;
  const moveOnCompletion = request.moveOnCompletion !== false;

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
      totals: { tabs: 0, links: 0, pageLinks: 0, capped: 0, incomplete: 0, done: 0, total: 0, queued: 0, moved: 0, failed: 0 },
      ledger: crawlLedger.slice(-12)
    });
    return;
  }

  const sweepId = request.jobId || `sweep-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const sweepJobs = [];
  const rows = [];
  let next = 0;
  let nextStartAt = 0;

  // The gate is a schedule, not a queue: each release is promised a slot
  // staggerMs after the last one, whatever the previous tab's scrape did.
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
      const links = await collectCardCrawlLinks(tab.url, max, null, linkStats);
      row.links = links.length;
      // What the page actually held, alongside what the cap allowed us to open. Without
      // this a 178-link listing and a 2-link listing both report links=2 under max=2.
      row.pageLinks = typeof linkStats.seen === 'number' ? linkStats.seen : links.length;
      row.capped = !!linkStats.capped;
      if (links.length === 0) {
        // No card links is not a completed scrape: leave the tab in place so the
        // operator can see it was reached and retry it.
        row.verdict = 'NO LINKS';
        return row;
      }
      job = makeCardCrawlJob(`${sweepId}-t${tab.id}`);
      job.total = links.length;
      sweepJobs.push(job);
      activeCardCrawls.set(job.id, job);
      // One scraper per tab, and the tab gets the time its page needs: 178 videos at a
      // 2-wide pool cannot fit a fixed five-minute ceiling, and a crawl truncated mid
      // page while still answering success is exactly what made a big listing look like
      // "nothing downloaded".
      job.budgetMs = cardCrawlBudgetMs(links.length);
      row.budgetMs = job.budgetMs;
      try {
        await cardCrawlTimeout(Promise.race([runCardCrawl(job, links), job.cancellation]), job.budgetMs,
          'Listing crawl budget', () => stopCardCrawl(job));
      } catch (budgetError) {
        // A budget that fired mid-page is a partial answer, not a failed tab: whatever
        // the cards already queued stays queued, and the row admits the page was not
        // covered instead of reporting a clean sweep.
        row.truncated = true;
        row.error = String((budgetError && budgetError.message) || budgetError);
      }
      row.done = job.done;
      row.total = job.total;
      row.queued = job.queued;
      row.cards = job.cards.slice(-20);
      // Every itemId this tab produced, not just the cards in the bounded sample:
      // the hub read-back has to cover each payload the tab queued.
      row.itemIds = job.cardQueueIds.slice();
      // CAPPED is the verdict the operator can hold this to: the page held more videos
      // than the run opened (cap) or than its budget allowed (truncation), so the tab is
      // not done and does not get filed under Completed.
      row.incomplete = row.capped || row.truncated;
      row.verdict = row.incomplete ? 'CAPPED' : (job.queued > 0 ? 'QUEUED' : 'NO MEDIA');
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
        verdict: row.verdict,
        moved: row.moved,
        ms: row.ms
      });
      logNativeEvent('listing-crawl-summary', {
        sweepId, tabId: row.tabId, pageUrl: row.pageUrl, links: row.links,
        pageLinks: row.pageLinks, capped: row.capped, truncated: row.truncated,
        incomplete: row.incomplete, budgetMs: row.budgetMs,
        done: row.done, total: row.total, queued: row.queued,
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
      failed: acc.failed + (row.verdict === 'FAILED' ? 1 : 0)
    }), { tabs: 0, links: 0, pageLinks: 0, capped: 0, incomplete: 0, done: 0, total: 0, queued: 0, moved: 0, failed: 0 });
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

// "Which tabs got scrapped, and how many payloads came out of them?" — answered
// from the worker, so the popup can say it after the sweep and after the worker
// has gone back to sleep.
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
// <<< lib/msg-detection.js <<<

// >>> lib/msg-diagnostics.js (generated by scripts/build-background.mjs -- edit lib/msg-diagnostics.js) >>>
// lib/msg-diagnostics.js -- handleMessage actions for the diagnostics domain.
//
// self-broadcast acknowledgements, run/funnel reporting, the diagnostic log, failure log and native-host probes.
//
// Extracted from the handleMessage switch so the router is a table and each
// domain is require()able in tests. Inlined into background.js between its
// sentinels by scripts/build-background.mjs -- edit here, then rebuild.

async function handleMsgSelfBroadcast(request, respond, _sender) {
  // Self-broadcasts from the download engine; already handled by UI listeners.
  respond({ success: true });
  return;
}

async function handleMsgRunStart(request, respond, _sender) {
{
  // The popup reports how many items it detected on a page before queueing
  // them, so the run summary can say what was found, what landed, and why
  // the rest did not - counts the worker alone could never see.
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
    // Flat fields for new callers, plus the original nested `response`
    // shape so the existing "Test FFmpeg Host" button keeps working.
    // The library folder rides along on the same probe so the popup can name
    // the destination where the user reads status. hostLibraryTarget() is cached
    // per worker and null when the host cannot answer, which means "stay in
    // the browser folder" rather than an error.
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
  // The page knows whether it actually clicked something; the worker only sees
  // a number. content.js reports its own click through this edge and the worker
  // forwards it to the host log unchanged.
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
// <<< lib/msg-diagnostics.js <<<

// >>> lib/msg-downloads.js (generated by scripts/build-background.mjs -- edit lib/msg-downloads.js) >>>
// lib/msg-downloads.js -- handleMessage actions for the downloads domain.
//
// the download queue lifecycle: queueing, the yt-dlp lane, pause/resume/cancel/retry, the library view and cleanup actions.
//
// Extracted from the handleMessage switch so the router is a table and each
// domain is require()able in tests. Inlined into background.js between its
// sentinels by scripts/build-background.mjs -- edit here, then rebuild.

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
  // An in-flight twin is not proof the file lands: it may fail after this
  // response said "duplicate". Wait for the twin to settle and re-check the
  // receipt, so a failed first save cannot permanently skip this one.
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
    // data: URLs are not accepted by downloads.download on Firefox;
    // convert to a blob URL so both runtimes can download the file.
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
      // A runtime that rejects the headers member still gets them from the
      // session rule; losing the member must not lose the file.
      await chrome.downloads.download({ url: downloadUrl, filename: outputFilename, saveAs: false });
    }
    // The rule must outlive the call rather than the request: download() returns
    // before Chrome has issued the request, so clearing here could strip the
    // headers before they are ever sent. Session rules expire with the session.
    setTimeout(() => clearDownloadHeaders(headerRuleId), 15000);
    // Revoke the blob URL after a delay to give downloads.download time
    // to start the download.
    if (downloadUrl !== url) {
      setTimeout(() => {
        try { URL.revokeObjectURL(downloadUrl); } catch (error) { /* ignore */ }
      }, 30000);
    }
    // Unverified on purpose: the receipt records the intent, and findHash's
    // streaming host check decides whether those bytes are actually on disk.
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
  // Related videos are pages, not files: the page is read, its video links
  // are collected, and the whole list goes to yt-dlp as one job. On sites
  // like ThisVid only yt-dlp can reach the video behind the player, so this
  // is the difference between "every related video" and "every preview".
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

    // A link that already names a file (eporner's /login wrappers do, once
    // decoded) needs no extractor: queueing it directly avoids a second
    // round of requests — and the 429 that ten extractor fetches earn.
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
// The row's Folder button: the host opens the directory in the platform
// file manager. A Gecko build has no host; the rejection is the answer.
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
  // The Library tab is the full history, not the popup's short list,
  // so it reads straight from storage: every record, newest first.
  const all = await downloadEngine.storage.getAllDownloads();
  all.sort((a, b) => (b.startTime || 0) - (a.startTime || 0));
  respond({ success: true, downloads: all });
  return;
}
}

async function handleMsgOpenDownload(request, respond, _sender) {
{
  // Open the finished file in the OS player via the browser's download entry,
  // located by the saved path we recorded at completion.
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
        // Firefox < 109: downloads.open is not available; open via URL.
        // M-13: re-validate the saved path — absolute shape, folded
        // backslashes, percent-encoded — instead of pasting it raw into
        // a URL a tab then trusts.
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
  // Re-queue a failed row from its own record. The dedup index still holds
  // the URL (forgetDownloadKey is only called on cancel), so the retry has
  // to force past it or addToQueue answers "already downloaded" with the id
  // of the dead record.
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
    title: record.title || null,
    site: record.site || null,
    tags: record.tags || null,
    // A row queued before pages were stamped on items has no pageUrl, and
    // without one no Referer goes out — the retry would 403 exactly like
    // the original. The tab on screen is the page it came from.
    pageUrl: record.pageUrl || (await activeTabUrl()),
    thumbnail: record.thumbnail || null,
    force: true
  });
  if (!retried) {
    respond({ success: false, error: 'Could not queue the retry' });
    return;
  }
  // The failed row would otherwise sit beside its own retry.
  await downloadEngine.deleteDownload(record.id).catch(() => {});
  respond({ success: true, downloadId: retried });
  return;
}
}

async function handleMsgBypassDownload(request, respond, _sender) {
{
  // The Bypass action: same re-queue as retry, but the task spends the page's
  // own session before the plain fetch (runHttpDownload's bypass branch). It is
  // for the row that failed because the host gates hotlinks or the login, where
  // another identical fetch would fail identically.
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
    title: record.title || null,
    site: record.site || null,
    tags: record.tags || null,
    pageUrl: record.pageUrl || (await activeTabUrl()),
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
  // Remove from the list and forget the dedup entries so it can be
  // re-downloaded. A batch is remembered under canonicalKey or under each of
  // its urls, so forgetting only record.url left every other page of that
  // batch marked as already downloaded.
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
  // Self-heal: re-enqueue anything stalled as pending/downloading.
  await downloadEngine.recoverPendingDownloads();
  // Hub rows settle on the event stream, and the stream died with the
  // worker that queued them. Ask the hub before rendering the list the
  // operator is about to read, or the stranded rows render stranded.
  // The reason travels with the response so the popup can say why rows
  // are still parked instead of leaving them silently "Queued on hub...".
  const hubReconcile = await reconcileHubRows().catch(() => null);
  const active = await downloadEngine.getActiveDownloads();
  // This list is what the popup renders, and finished downloads used to be
  // filtered out before display — so a failure showed as a bare "Error"
  // with no row explaining it, and a completed file vanished silently.
  // Active work stays first; recently finished work follows.
  const all = await downloadEngine.storage.getAllDownloads();
  const finished = all
    .filter(download => download.status !== 'pending' && download.status !== 'downloading')
    .sort((a, b) => (b.startTime || 0) - (a.startTime || 0))
    .slice(0, 8);
  // The list is capped at 8 finished rows, so the Clear button cannot count
  // what it can see; the total travels with the response instead.
  const finishedCount = all.filter(download =>
    ['complete', 'complete-no-path', 'failed', 'cancelled', 'skipped'].includes(download.status)).length;
  // The popup's tiles were counted from the capped list above, so "finished" could
  // never pass 8 and `skipped` rows appeared in no tile at all - a session that
  // waved off 21 duplicates read as "3 finished, 0 failed". The true totals travel
  // with the response so the tiles can be honest about the whole store.
  const statusCounts = {};
  for (const download of all) {
    statusCounts[download.status] = (statusCounts[download.status] || 0) + 1;
  }
  respond({ success: true, downloads: active.concat(finished), finishedCount, statusCounts, hubReconcile });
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
  // Reset counters only: getStats drops records created before statsResetAt,
  // so the library survives with its dedup index intact (wiping recentDownloads
  // here would re-download media whose records still block nothing else).
  await chrome.storage.local.set({ statsResetAt: Date.now() });
  respond({ success: true });
  return;
}
}

async function handleMsgClearFailedDownloads(request, respond, _sender) {
{
  // Whole-history clear: the popup only ever renders its short list, so
  // its Clear Failed button could previously sweep just those rows.
  // Forget the dedup hints along the way, otherwise the failed pages
  // stay marked as downloaded and can never be retried.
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
  // Clear extension records and this extension's Chrome history entries.
  // erase() removes history only; no local file is deleted or changed.
  const all = await downloadEngine.storage.getAllDownloads();
  const finished = all.filter(record => record && [
    'complete', 'complete-no-path', 'failed', 'cancelled', 'skipped'
  ].includes(record.status));
  let cleared = 0;
  for (const record of finished) {
    // One unreadable record must not abort the sweep: deleteDownload throws
    // when the record is already gone, and that used to leave the rest behind.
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
    // erase() rejects when the entry is already gone (another sweep or the
    // user cleared browsing data). One 404 must not strand the rest.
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
// <<< lib/msg-downloads.js <<<

// >>> lib/msg-settings.js (generated by scripts/build-background.mjs -- edit lib/msg-settings.js) >>>
// lib/msg-settings.js -- handleMessage actions for the settings domain.
//
// settings writes and the toggle family: ad blocking, trackers, auto-download, auto-scroll, dialog suppression, storage location.
//
// Extracted from the handleMessage switch so the router is a table and each
// domain is require()able in tests. Inlined into background.js between its
// sentinels by scripts/build-background.mjs -- edit here, then rebuild.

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
  // Coerce before persisting: a bad value that survives here would be loaded
  // verbatim by loadSettings on the next worker start.
  // M-84: the settings surface is the key set of DEFAULT_SETTINGS — the same
  // set loadSettings reads back. Anything else is a storage write wearing a
  // setting's clothes: a sender that reaches the worker must not re-point
  // hubUrl/torProxy (or plant arbitrary keys) through this door.
  const stored = {};
  const rejected = [];
  for (const [key, value] of Object.entries(request.settings || {})) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) {
      rejected.push(key);
      continue;
    }
    // M-84: the two keys that re-point network destinations are shape-
    // gated here, because a verbatim write lets a sender that reaches the
    // worker aim the hub or the byte path anywhere.
    if (key === 'hubUrl' && typeof value === 'string' && value) {
      let parsed = null;
      try { parsed = new URL(value); } catch { parsed = null; }
      if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
        rejected.push(key);
        continue;
      }
    }
    if (key === 'torProxy' && typeof value === 'string' && value &&
        // socks4a/socks4/socks5/socks5h — the h variant is what Tor
        // Browser hands out, and a character-class typo once rejected it.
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
  // The resolved Tor address is cached per worker; a settings change has to drop it
  // or the new value would not take effect until the worker restarted.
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
  // The popup asks the worker to install the page-world alert stub in a
  // tab before it wakes the player, so the pmvhaven cast dialog cannot
  // park the page. The manifest entry covers tabs that loaded after the
  // extension updated; this covers tabs that are still open.
  if (request.tabId == null) {
    respond({ success: false, error: 'suppressDialogs requires tabId' });
    return;
  }
  respond({ success: await suppressPageDialogs(request.tabId) });
  return;
}
}
// <<< lib/msg-settings.js <<<

// >>> lib/msg-surfaces.js (generated by scripts/build-background.mjs -- edit lib/msg-surfaces.js) >>>
// lib/msg-surfaces.js -- handleMessage actions for the surfaces domain.
//
// context-menu and popup/sidepanel surface actions: queueing a detected item, scrolling, panel control, sniffer and content-script assurance.
//
// Extracted from the handleMessage switch so the router is a table and each
// domain is require()able in tests. Inlined into background.js between its
// sentinels by scripts/build-background.mjs -- edit here, then rebuild.

async function handleMsgDriveScroll(request, respond, sender) {
{
  // Scroll a tab a pass so its lazy items mount; the popup sends this to the
  // content script directly, this route exists for bulk over several tabs.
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
  // The popup sends this before it wakes a player. Waking the tab is a
  // direct tabs.sendMessage, which does not start this worker: on a cold
  // worker the player's first manifest and segment requests would fly
  // past the webRequest listener unrecorded, and the first
  // getDetectedMedia answer — the message that does start the worker —
  // would come back empty. Awaiting the restore makes the answer a
  // barrier: when it lands, the listener is registered and the
  // session-cached detections are back in memory.
  await restoreDetectedMedia();
  respond({ success: true });
  return;
}
}

async function handleMsgDownload(request, respond, sender) {
{
  // `sender` is the listener's second argument; `request.sender` is always
  // undefined, which silently disabled the trailer->full-stream upgrade.
  let tabId = sender && sender.tab && sender.tab.id;
  const dlOpts = request.downloadOptions || {};
  // A popup request has no sender.tab. Without one, the page lane is never
  // tried and an onion host has no working lane at all (its session cookie
  // is SameSite=Lax, so the worker's cross-site fetch is anonymous). Recover
  // the owning tab from the row's page URL before giving up on it.
  if (tabId == null && dlOpts.pageUrl) {
    tabId = await tabIdForPageUrl(dlOpts.pageUrl).catch(() => null);
  }
  // Carry the owning tab with the task: the re-harvest needs it to re-run
  // the history tap in that tab, and a page URL cannot be resolved to a tab.
  dlOpts.tabId = tabId != null ? tabId : null;
  request.downloadOptions = dlOpts;
  // Prefer the most complete stream seen for this tab over the DOM
  // <video src>, which is only a trailer on many of these sites.
  if (tabId != null) {
    const preferred = preferFullStream(tabId, dlOpts.url);
    if (preferred && preferred !== dlOpts.url) {
      dlOpts.url = preferred;
      if (Array.isArray(dlOpts.urls)) { dlOpts.urls = [preferred]; }
      request.downloadOptions = dlOpts;
    }
  }
  // Resolve scraped page links to the page's real media file, so the
  // engine fetches video bytes instead of an HTML page.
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
  // Eporner download links are /login/<base64> wrappers around the file.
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
  // The panel's way back to the popup's controls; openPopup needs the
  // click gesture the panel button provides.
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
  // Same page crawl the popup runs; the surface only supplies the page.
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
  // Pre-arms the panel; the panel decides once it knows the target.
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
  // A tab that was open before the extension reloaded has no content
  // script, so every tabs.sendMessage to it fails and the DOM half of a
  // scrape silently disappears. Inject on demand; content.js is written to
  // tolerate a second injection.
  if (request.tabId == null) {
    respond({ success: false, error: 'ensureContentScript requires tabId' });
    return;
  }
  try {
    // The shipped declaration runs content.js in every frame, so the repair has
    // to cover frames too — a player parked in an iframe stayed dead. One
    // inaccessible frame rejects the whole call, so fall back to the top frame
    // rather than losing the repair altogether.
    await chrome.scripting.executeScript({
      target: { tabId: request.tabId, allFrames: true },
      files: ['lib/host-normalizer.js', 'content.js']
    });
    respond({ success: true });
  } catch (frameError) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: request.tabId, allFrames: false },
        files: ['lib/host-normalizer.js', 'content.js']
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
  // The clip lives behind the id; the API answers with the file. One action
  // for both the page's own gif and a listing's ids, so the popup never
  // has to know the API shape.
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
// <<< lib/msg-surfaces.js <<<

// >>> lib/msg-widevine.js (generated by scripts/build-background.mjs -- edit lib/msg-widevine.js) >>>
// lib/msg-widevine.js -- handleMessage actions for the widevine domain.
//
// Widevine device import/clear/fingerprint and the widepipe target/acquire lane.
//
// Extracted from the handleMessage switch so the router is a table and each
// domain is require()able in tests. Inlined into background.js between its
// sentinels by scripts/build-background.mjs -- edit here, then rebuild.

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
// M-05: the device blob rides a message into worker memory; storage keeps
// the parse fingerprint only, so the status line survives a restart
// without the bytes doing so.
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
  // M-05 remainder: a legacy blob sitting in storage must not wait for
  // the next download to leave it. A status read migrates it first, so
  // the bytes are out of storage the moment the operator looks.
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
// <<< lib/msg-widevine.js <<<

// >>> lib/offscreen-merge-lane.js (generated by scripts/build-background.mjs -- edit lib/offscreen-merge-lane.js) >>>
// lib/offscreen-merge-lane.js -- the merged-blob download lane for runtimes
// with no object URLs.
//
// The offscreen-document lane: a service worker cannot mint object URLs, so
// the merged blob is streamed over a runtime port to offscreen-merge.html --
// a document context that can -- which assembles it, starts the download and
// revokes the URL when that download finishes; the worker gets the
// chrome.downloads id back and resolves the path through its ordinary flow.
// The document side lives in offscreen-merge.js; Gecko builds ship no
// chrome.offscreen and keep their working direct path.
//
// Extracted from background.js so the lane can be require()d directly instead
// of reached through a whole-sandbox VM load. Both browser targets still get
// one copy: scripts/build-background.mjs inlines this file into background.js
// between its sentinels. Edit here, then run `node scripts/build-background.mjs`.

// The offscreen-document lane: a service worker cannot mint object URLs, so
// the merged blob is streamed over a runtime port to offscreen-merge.html —
// a document context that can — which assembles it, starts the download and
// revokes the URL when that download finishes; the worker gets the
// chrome.downloads id back and resolves the path through its ordinary flow.
// The document side lives in offscreen-merge.js; Gecko builds ship no
// chrome.offscreen and keep their working direct path.
const OFFSCREEN_MERGE_BATCH_BYTES = 4 * 1024 * 1024;
const OFFSCREEN_MERGE_ANSWER_MS = 120000;

function offscreenMergeLaneAvailable() {
  // The capability matrix (lib/platform-probe.js) is the boot-time source for
  // lane selection; this lane keeps a direct surface read because the merge
  // flow runs inside a vm sandbox whose chrome global does not survive the
  // probe's path walk the way the live runtime's does. The matrix still
  // gates boot-time degradation; this check stays honest per call.
  return Boolean(chrome.offscreen
    && typeof chrome.offscreen.createDocument === 'function'
    && chrome.runtime
    && typeof chrome.runtime.connect === 'function');
}

let offscreenMergeDocument = null;

async function ensureOffscreenMergeDocument() {
  if (offscreenMergeDocument) {
    return offscreenMergeDocument;
  }
  offscreenMergeDocument = (async () => {
    // hasDocument (Chrome 116+) reuses a document an earlier worker life left
    // open; without it, a duplicate create is the same answer — the document
    // is there, which is all the caller needs.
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
    // A failed document must not pin the lane off for the whole worker life.
    offscreenMergeDocument = null;
    throw error;
  });
  return offscreenMergeDocument;
}

// Streams the staged chunks to the offscreen document, which assembles the
// blob, mints the object URL the service worker lacks, starts the download
// itself and revokes the URL when that download finishes. Returns the
// chrome.downloads id. Throws on any step — the caller falls back to the
// data-URL / source-URL chain and logs which lane died.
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
  const port = chrome.runtime.connect();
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
          // The document is gone; its own disconnect cleanup revokes.
        }
      };
      const startBackgroundDownload = (message) => {
        // Offscreen documents do not expose chrome.downloads; the worker owns
        // the download and holds the port until it reaches a terminal state so
        // the document can keep the blob URL alive.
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
            try { port.disconnect(); } catch (error) { /* already closed */ }
          };
          if (chrome.downloads.onChanged) {
            chrome.downloads.onChanged.addListener(onChange);
          }
          backstop = setTimeout(() => {
            if (chrome.downloads.onChanged) {
              chrome.downloads.onChanged.removeListener(onChange);
            }
            revokeRemote(message.url);
            try { port.disconnect(); } catch (error) { /* already closed */ }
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
    if (!keepPort) {
      try {
        port.disconnect();
      } catch (error) {
        // A dead port is already the reason the caller is falling back.
      }
    }
  }
}

// M-131: a merged blob's object URL used to die on a 600 s clock whether the
// download had finished or not — an early clock cancelled a still-reading
// download, a late one held bytes for ten minutes. It now dies when the
// download reaches a terminal state; the clock stays only as the backstop for
// a download that never reports one (refused, or a build without the API).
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

// The typeof guard keeps the module require()able outside a worker (where
// `chrome` is undefined); in the bundle chrome always exists, so this is the
// same listener that ran at this spot before the extraction.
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
        // Already revoked; nothing left to clean.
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
    downloadViaOffscreenDocument,
    scheduleObjectUrlRevocation
  };
}
// <<< lib/offscreen-merge-lane.js <<<

// >>> lib/content-signatures.js (generated by scripts/build-background.mjs -- edit lib/content-signatures.js) >>>
// lib/content-signatures.js -- magic-byte classifiers for "is this payload
// actually the media the URL promised?".
//
// Extracted from background.js's DownloadEngine so the classifiers can be
// require()d and pinned directly instead of reached through a whole-sandbox
// VM load. Both browser targets still get one copy: scripts/build-background.mjs
// inlines this file into background.js between its sentinels. Edit here, then
// run `node scripts/build-background.mjs` (npm run build does it).
//
// The engine keeps same-named methods (isRealImageHead & co.) that delegate
// here, so call sites and engine-level tests keep working.

function looksLikeImageHead(b) {
  if (b[0] === 0xff && b[1] === 0xd8) return true;                 // JPEG
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true; // PNG
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return true; // GIF
  return b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;  // WEBP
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

// v2: SVG ships as text; a leading '<' after any whitespace is the only
// practical signature (binary video never starts with markup).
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
// <<< lib/content-signatures.js <<<

// >>> lib/bypass-advisor.js (generated by scripts/build-background.mjs -- edit lib/bypass-advisor.js) >>>
// lib/bypass-advisor.js -- the extension-side mirror of the host's learned bypass.
//
// The native host's bypass.py classifies a miss (ok / no-media / blocked /
// entitlement / no-extractor) and rotates a per-host lane order on durable
// memory. This module gives the extension the same two powers for the lanes it
// runs itself -- so a page it can reach without the host still gets a
// classified miss and a lane order that learns, instead of a static list that
// pays the same dead lanes on every visit.
//
// Inlined into background.js between its sentinels by scripts/build-background.mjs
// -- edit here, then rebuild.

const BYPASS_MEMORY_KEY = 'bypassLaneMemory';
const BYPASS_MEMORY_TTL_MS = 7 * 24 * 3600 * 1000;
const BYPASS_DEMOTE_AFTER = 3;

// Mirrors bypass.py's _BLOCKED_MARKERS / _ENTITLEMENT_MARKERS verbatim; the
// parity test in tests/bypass-advisor.test.js pins them against the python list.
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

// The words the failure carries back to the operator. A miss that says "your
// session is needed" is actionable; a miss that says "nothing found" is not.
const BYPASS_REASON_WORDS = {
  'ok': 'found text',
  'no-media': 'no readable text on any lane',
  'blocked': 'the site blocked the request (bot wall or hotlink gate)',
  'entitlement': 'members-only content — this needs the site session, not a bypass lane',
  'no-extractor': 'the page is an unrendered shell (no server-rendered text to read)'
};

// Default lane order, weakest-to-strongest, matching the pre-advisor ladder.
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

// Mirrors bypass.py's classify: entitlement first, then blocked, then the SPA
// shell, then plain no-media. `signal` is {status, text} — what the last real
// page fetch said, the same shape _record_response keeps on the host.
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

// Per-host lane memory with the host's semantics: proven lanes rotate to the
// front, a lane that fails BYPASS_DEMOTE_AFTER times goes to the back, memory
// expires after BYPASS_MEMORY_TTL_MS. Backed by chrome.storage.local so it
// outlives the service worker, exactly as lane-memory.json outlives the host.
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
      // Best effort: a full store must not break the ladder.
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
// <<< lib/bypass-advisor.js <<<

// >>> lib/host-normalizer.js (generated by scripts/build-background.mjs -- edit lib/host-normalizer.js) >>>
// Canonical host normalization for every JavaScript matcher. Keep the corpus in
// fixtures/host-normalizer-corpus.json synchronized with native-host/bypass.py.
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
    // Match bypass.py: retain an unparseable literal after the basic cleanup.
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
// <<< lib/host-normalizer.js <<<

// >>> lib/asset-identity.js (generated by scripts/build-background.mjs -- edit lib/asset-identity.js) >>>
// lib/asset-identity.js -- Phase 1 of docs/VDH-PARITY-PLAN.md: capture-side
// consolidation and stable asset identity.
//
// Quality variants of one asset (the 360p/720p/1080p renditions of one
// manifest, a low-quality <video> fallback sitting beside the real stream)
// are the same asset arriving at different moments. Per-batch dedup let them
// fan out across events -- the 284x160 class. This module gives capture one
// answer per asset:
//
//   identity  the asset's own site plus its family: canonical path with the
//             rendition suffix and extension stripped -- token churn,
//             rendition churn and packaging churn (manifest vs progressive)
//             collapse to one key, siblings and chrome do not;
//   consolidate  per identity keep the best variant seen (resolution first,
//             size second, capture order last), losers folded and counted;
//   kindGate  site chrome (logos, banners, emoji, avatars, sprites, og-image,
//             placeholders) is refused at capture, not filtered later.
//
// Loaded three ways, same as the other lib modules: inlined into background.js
// by scripts/build-background.mjs, require()d by tests, and as a plain script
// by popup.html.
// The drop-classes vocabulary is the single source for why an asset stopped;
// reference it, never retype it. Node gets the require, the bundle gets the
// inlined const from lib/drop-classes.js (earlier in MODULES order).
const DROP_VOCAB = (typeof module !== 'undefined' && module.exports)
  ? require('./drop-classes.js').DROP_CLASSES
  : (typeof DROP_CLASSES !== 'undefined' ? DROP_CLASSES : null);

const ASSET_IDENTITY = Object.freeze({
  // Query names that change per request without changing the asset. Mirrors
  // the volatile-param list the download engine strips before naming.
  VOLATILE_QUERY: Object.freeze([
    'rnd', 'rand', 'random', 'token', 'ts', 'time', 'timestamp', '_',
    'license_code', 'expire', 'expires', 'expiry', 'signature', 'sig',
    'auth', 'nonce', 'sign', 'exp', 'acl', 'auth_key', 'authmod', 'ipoverride',
    'hmac', 'md5', 'policy', 'hdnts', 'keypairid', 'key_pair_id',
    'x-amz-credential', 'x-amz-date', 'x-amz-security-token', 'x-goog-credential',
    'x-goog-date', 'x-goog-signature', 'x-goog-expires',
  ]),

  // Site chrome, not content: the "not logos, banners, emoji" gate at capture.
  CHROME_RE: /(?:^|[/._-])(?:logo|banners?|emoji|avatars?|sprites?|favicon|og-image|placeholder|spinner|loading|badge|icons?)(?:[/._-]|$)/i,

  // Rendition height in a url: 1080p, 1920x1080, _720. Null when absent.
  resolutionOf(url) {
    const text = String(url || '');
    const match = text.match(/(\d{3,4})p(?=[._/?#]|$)/i)
      || text.match(/x(\d{3,4})(?=[._/?#]|$)/)
      || text.match(/[._-](\d{3,4})(?=[._/?#]|$)/);
    if (!match) return null;
    const value = Number(match[1]);
    return value >= 144 && value <= 4320 ? value : null;
  },

  // The url with volatile query params removed and the rest sorted, so two
  // fetches of one asset canonicalize identically.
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

  // djb2-xor, 32-bit hex: deterministic, dependency-free, good enough to key
  // a canonical url that never becomes a filename.
  hash64(text) {
    let hash = 5381;
    const str = String(text || '');
    for (let i = 0; i < str.length; i += 1) {
      hash = ((hash * 33) ^ str.charCodeAt(i)) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
  },

  // The video id a page URL names, or null: /video/<slug>, /watch/<id>,
  // /gifs/<slug>, /videos/<id>, /v/<id>.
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

  // The asset's family: directory plus the basename stripped of its rendition
  // suffix (_1080p, .720p, _720x404, .1080) and of its extension, so the
  // manifest, its renditions and the progressive file of one asset are one
  // family while a sibling asset or a logo is another.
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

  // One entry per asset: the asset's own site plus its family. Token churn,
  // rendition churn and packaging churn (manifest vs progressive) collapse to
  // one key; siblings and chrome do not. The page's video id is reporting
  // context, not part of the key: a listing page names many assets and must
  // not fold them into one.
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

  // The page's own asset out of a batch: best variant per identity, first
  // appearance order, variant count attached. Input order is capture order.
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

  // Resolution first, size second, capture order last.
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

  // Capture-time kind gate: site chrome is refused here, named, and never
  // reaches the queue. Returns {keep, drop} with the drop-classes vocabulary.
  kindGate(asset) {
    const url = String((asset && asset.url) || '');
    if (ASSET_IDENTITY.CHROME_RE.test(url)) {
      return { keep: false, drop: DROP_VOCAB ? DROP_VOCAB.SITE_ART : null };
    }
    return { keep: true, drop: null };
  },
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = ASSET_IDENTITY;
}
// <<< lib/asset-identity.js <<<

// >>> lib/platform-probe.js (generated by scripts/build-background.mjs -- edit lib/platform-probe.js) >>>
// lib/platform-probe.js -- Phase 7's capability matrix: probe the runtime's
// own API surface, never assume it from the manifest (GP Pillar 8; the parity
// plan's platform gate). A Gecko build that ships without a native host or an
// offscreen document degrades explicitly here, at boot, instead of discovering
// the gap mid-download. Every consumer reads this matrix; nothing else asks
// the runtime what it can do.
const PLATFORM_CAPABILITIES = Object.freeze([
  'webRequest',          // request observers: capture authority #1
  'scripting',           // in-page lane execution (onion-only truth)
  'downloads',           // writing finished files
  'cookies',             // session ride
  'offscreen',           // the offscreen merge lane's host document
  'nativeMessaging',     // native host (extractor lane; Gecko routes via SOCKS)
  'identity',            // chrome.identity / Drive OAuth
  'declarativeNetRequest',
  'sidePanel',
  'storage'
]);

// Probe a runtime's API surface. `api` is the chrome/browser namespace; a
// missing namespace or member reads as absent, which is the point: absence is
// information, not an error.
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

// Lane availability derived from the matrix, keyed by this repo's lanes. A
// Gecko build without offscreen still has a manifest route through the
// native host (muxNative), and the in-page lane never needs either.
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

// The Chromium-vs-Gecko truth table, mirroring tor/build.mjs's deltas: Gecko
// keeps nativeMessaging (yt-dlp host over Tor SOCKS) and plain
// declarativeNetRequest, drops identity, offscreen and sidePanel. Tests and
// the service worker read it to pick a degradation path without probing twice.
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
// <<< lib/platform-probe.js <<<

if (typeof self !== 'undefined') {
  initialize();
}

// MV3 workers keep module scope private, so nothing here is reachable from the
// DevTools console or over CDP. The inspection mirror is OFF in shipped builds
// (M-11): an operator who needs the console turns on ablDebug in options, and
// the mirror then rides on self for that worker's life.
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

