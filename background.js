'use strict';

const NATIVE_HOST_NAME = 'com.ablierated.media_downloader';

// Per-tab dedup: prevents queueing the same media URL more than once per tab
const seenAutoDownloadUrls = new Map();
const autoDownloadTitles = new Map();

// Safety net: a page that keeps handing out fresh URLs must not be able to queue
// unbounded downloads on its own.
const MAX_AUTO_DOWNLOADS_PER_TAB = 25;

const DEFAULT_SETTINGS = {
  autoDownloadEnabled: true,
  autoScrollFeeds: false,
  autoMergeChunks: true,
  adBlockingEnabled: false,
  trackersEnabled: false,
  memoryOptimization: true,
  saveToGoogleDrive: false,
  saveToOneDrive: false,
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
  useYtDlp: true,
  // Empty means "let the native host resolve the OS Downloads folder". Hardcoding a
  // machine-specific path made every other install write nowhere useful.
  ytDlpOutputDir: '',
  // Tags/cover art written into the file by yt-dlp. Off keeps the served bytes.
  embedMetadata: true,
  // Referer/Origin are what get past hotlink protection, but they also tell the CDN
  // which page sent the request. Tor users may prefer the quieter default.
  sendReferer: true,
  // yt-dlp's own name, plus the video id: without it two clips sharing a title
  // differ only by Chrome's "(1)" counter.
  filenameTemplate: '%(title)s [%(id)s].%(ext)s',
  // Every yt-dlp call is routed here so the native host never fetches from the real IP.
  torSocks: 'socks5h://127.0.0.1:9150',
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

function fetchWithTimeout(url, init, hardDefault = FETCH_TIMEOUT_MS) {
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
  });
}

// Read the build marker once at startup. Chrome ships it with torBuild: false.
fetchWithTimeout(chrome.runtime.getURL('tor-build.json'))
  .then((response) => response.ok ? response.json() : null)
  .then((marker) => {
    torBuildCache = geckoEngine() || Boolean(marker && marker.torBuild === true);
  })
  .catch(() => {
    torBuildCache = geckoEngine();
  });

// The Tor SOCKS address is user-configurable: Tor Browser uses 9150, a standalone Tor
// daemon usually 9050. Resolved once per worker, then reused.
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

    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      nativePending.delete(requestId);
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

// A card page lists hundreds of links, and one inline data: URL once turned a single
// diagnostic line into a 6.6 MB file. The host clips the line after the fact; this
// keeps the part worth reading in front of the cut, so a crawl stage still names the
// page and the URLs it chose rather than a count nobody can check.
function boundedSample(values, max = 12, clip = 200) {
  const list = Array.from(values || []).filter((value) => typeof value === 'string' && value);
  const sample = list.slice(0, max).map((value) => value.length > clip
    ? `${value.slice(0, clip)}...`
    : value);
  return { sample, total: list.length, omitted: Math.max(0, list.length - sample.length) };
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
    sizeBytes: downloadTask.totalSize || null,
    downloadMs: downloadTask.downloadTime || null
  };
}

// A per-tab scrape is a network round trip, and a browser can hold 50+ tabs. 25 s is
// the point where a human has already given up on the popup; past it, return what was
// found rather than nothing.
const SCRAPE_ALL_TABS_BUDGET_MS = 25000;

// Chrome opens at most 6 connections per origin, so a 7th concurrent scrape just
// waits in the browser's own queue. Six workers is the ceiling that actually helps.
const SCRAPE_ALL_TABS_CONCURRENCY = 6;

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
    recent[canonicalKey] = entry;

    const entries = Object.entries(recent);
    if (entries.length > RECENT_DOWNLOAD_LIMIT) {
      entries.sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
      const trimmed = Object.fromEntries(entries.slice(0, RECENT_DOWNLOAD_LIMIT));
      await chrome.storage.local.set({ recentDownloads: trimmed });
      return;
    }
    await chrome.storage.local.set({ recentDownloads: recent });
  } catch (error) {
    // Losing a dedup hint only costs a duplicate download.
  }
}

async function forgetDownloadKey(canonicalKey) {
  if (!canonicalKey) {
    return;
  }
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

// A `pending`/`downloading` entry is a promise about work that may have died with
// the service worker, and a `complete` entry is a promise about a file that may
// have been deleted, renamed, or never relocated since. Neither used to be checked,
// so a single bad entry made an asset unqueueable for the life of the index.
// Steal from the downloaders that ship a receipt: Video Download Helper's download
// worker gates completion on content-length ("end_of_file" versus an error), and
// Internet Download Manager re-stats the target before it marks a job finished.
const STALE_INDEX_ENTRY_MS = 30 * 60 * 1000;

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

  if (!entry.path) {
    // Written before the artifact was recorded. Trust it: re-downloading a library
    // the index cannot describe is worse than one stale claim.
    return false;
  }

  try {
    const stat = await nativeRequest({ action: 'statFile', path: entry.path }, 15000);
    if (!stat || !stat.success) {
      // No host on this machine, or the host is busy. The index stays authoritative
      // rather than turning an infrastructure gap into a re-download storm.
      return false;
    }
    if (stat.exists && (stat.size === null || stat.size > 0)) {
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

async function blobToDataUrl(blob) {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`;
}

const contentHashesInFlight = new Set();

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

// Still serialised: two inserts in the same tick would both see a count below
// the cap and both skip the trim, so the table could overshoot by the number of
// concurrent downloads.
let contentHashWriteChain = Promise.resolve();

async function findContentHash(hash) {
  return downloadEngine.storage.findHash(hash);
}

async function rememberContentHash(hash, filename, savedPath) {
  const write = () => downloadEngine.storage.rememberHash(hash, filename, savedPath);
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
}

// >>> lib/media-naming.js (generated by scripts/build-background.mjs -- edit lib/media-naming.js) >>>
// lib/media-naming.js -- what a URL, a filename and a container *are*.
//
// Extracted from background.js so this can be require()d directly instead of
// reached through a whole-sandbox VM load. Both browser targets still get one
// copy: scripts/build-background.mjs inlines this file into background.js
// between its sentinels, exactly as it does for cenc.js. Edit here, then run
// `node scripts/build-background.mjs` (npm run build does it for you).

const GENERIC_FILENAME_PATTERN = /^(downloaded_media|playlist|manifest|master|index|video|stream|media|output|out|file|track|hls|dash|chunk|seg|segment|frag|fragment|preview|trailer|sample|heatmap|thumb|thumbnail|poster|sprite|\d+|[0-9a-f]{8,})$/i;

// Windows refuses a file whose final component ends in a dot or a space, and one
// that is exactly a device name ("CON.mp4" is fine, "CON" written as "CON" plus an
// extension the caller appends later is not). Both came from ordinary titles.
const WINDOWS_ILLEGAL_FINAL_CHARS = /[. ]+$/;
const WINDOWS_RESERVED_NAME = /^(CON|PRN|AUX|CLOCK\$|NUL|COM[0-9]|LPT[0-9])$/i;

// slice() counts UTF-16 code units, so a title with an emoji could be cut in half
// a pair and hand the downloads API a lone surrogate.
function truncateOnCodePoint(name, maxCodePoints) {
  const codePoints = Array.from(name);
  return codePoints.length <= maxCodePoints ? name : codePoints.slice(0, maxCodePoints).join('');
}

function sanitizeFilename(name) {
  let cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  cleaned = truncateOnCodePoint(cleaned, 100).replace(WINDOWS_ILLEGAL_FINAL_CHARS, '');
  if (WINDOWS_RESERVED_NAME.test(cleaned)) {
    cleaned += '_';
  }
  return cleaned || 'downloaded_media';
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
          return { id: found, fromPage: candidate === pageUrl };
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
          return { id: segment, fromPage: candidate === pageUrl };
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
    const host = new URL(url).hostname.replace(/^www\./i, '');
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

    return String(label).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').trim().slice(0, 40);
  } catch (error) {
    return '';
  }
}

function deriveExtension(urlOrName) {
  const match = String(urlOrName || '').match(/\.([a-z0-9]{2,5})(?:[?#]|$)/i);
  const ext = match ? match[1].toLowerCase() : '';
  // Query strings and path segments produce false matches; keep only real media containers.
  return /^(mp4|webm|m4v|mkv|mov|avi|flv|wmv|ts|m2ts|mp3|m4a|aac|ogg|opus|wav)$/.test(ext) ? ext : '';
}

// Expands a user template into a filename. Unknown tokens are left visible rather than
// silently removed, so a typo in the template is obvious instead of quietly producing a
// blank name. Every substituted value is sanitised, so a title containing ".." or a slash
// cannot escape the download folder.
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
    ext: fields.ext || 'mp4',
    date: today,
    quality: fields.quality || '',
    page: fields.page || ''
  };

  const expanded = raw.replace(/\{([a-z]+)\}/gi, (whole, name) => {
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
    const segments = new URL(String(url || '')).pathname.split('/').filter(Boolean);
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
  const template = fields.template;
  if (template) {
    const expanded = expandFilenameTemplate(template, fields);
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
  // "Title [cthumbnails]" plus browser counters. Where the id is the parent
  // directory, the file's own stem carries the identity — with the hash behind
  // it, because two files may share a stem.
  const parts = pathParts(fields.url);
  const sharedDirectory = Boolean(fields.id && parts.parent && parts.parent === String(fields.id));
  const coarseId = sharedDirectory || !fields.id || /^\d{1,6}$/.test(String(fields.id));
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

  const base = composeTitleWithId(fields.title, fields.id);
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
  const fallback = sanitizeFilename(fields.fallback || 'downloaded_media');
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
    label = new URL(pageUrl).hostname.replace(/^www\./i, '').split('.')[0].toLowerCase();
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
function pickBaseFilename(candidateFilename, title) {
  const base = String(candidateFilename || '').replace(/\.[a-z0-9]{1,5}$/i, '');
  const cleanTitle = sanitizeFilename(title || '').slice(0, 90);
  let chosen;

  if (cleanTitle && cleanTitle !== 'downloaded_media' && !GENERIC_FILENAME_PATTERN.test(cleanTitle)) {
    chosen = cleanTitle;
  } else if (base && !GENERIC_FILENAME_PATTERN.test(base)) {
    chosen = base;
  } else {
    chosen = base || 'downloaded_media';
  }

  return chosen.replace(/[. ]+$/, '') || 'downloaded_media';
}

const KNOWN_MEDIA_EXTENSIONS = /\.(mp4|webm|m4v|mkv|mov|ts|m2ts|mp3|m4a|aac|ogg|opus|m3u8|mpd|avi|flv|wmv|wav)$/i;

// Thumbnail URLs carry an image extension that lies about the container the
// video will actually arrive in (ThisVid serves the .mp4 under a .jpg URL).
const IMAGE_MEDIA_EXTENSIONS = /\.(jpe?g|png|gif|webp|avif|bmp|ico|svg)$/i;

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
  if (KNOWN_MEDIA_EXTENSIONS.test(path)) {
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

function isVideoPageUrl(url) {
  const path = url.pathname;
  if (/\/(?:videos?|embed|shorts)\/[^/]/i.test(path)) {
    return true;
  }
  if (/^\/watch\b/i.test(path)) {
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
const VOLATILE_QUERY_PARAMS = /^(rnd|rand|random|token|ts|t|time|timestamp|_|license_code|expire|expires|expiry|signature|sig|hash|key|auth|nonce|r|sign|exp|acl|auth_key|authmod|ipoverride|hmac|k|md5|policy|st|hdnts|keypairid|key_pair_id|key-pair-id|x-amz-credential|x-amz-date|x-amz-expires|x-amz-security-token|x-goog-credential|x-goog-date|x-goog-expires)$/i;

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
  if (extension && IMAGE_MEDIA_EXTENSIONS.test(filename)) {
    return filename.replace(/\.[a-z0-9]{1,5}$/i, '') + extension;
  }
  if (KNOWN_MEDIA_EXTENSIONS.test(filename)) {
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
  if (IMAGE_MEDIA_EXTENSIONS.test(filename) && !/^image\//i.test(baseType)) {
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
  return /^image\//i.test(media.mimeType || '') ||
    /\.(jpe?g|png|webp|avif|gif|bmp|svg)([?#]|$)/i.test(media.url || '');
}


// Only defined in Node. In the service worker this whole file is inlined and
// `module` does not exist, so the block is skipped there.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    GENERIC_FILENAME_PATTERN,
    KNOWN_MEDIA_EXTENSIONS,
    IMAGE_MEDIA_EXTENSIONS,
    EXTENSION_BY_CONTENT_TYPE,
    VOLATILE_QUERY_PARAMS,
    SHARE_HOST_PATTERN,
    sanitizeFilename,
    deriveVideoId,
    composeTitleWithId,
    deriveSiteName,
    deriveExtension,
    expandFilenameTemplate,
    buildDownloadFilename,
    stripSiteSuffix,
    filenameFromUrl,
    pickBaseFilename,
    assetRegistryKey,
    galleryAssetNeedsSuffix,
    looksLikePageUrl,
    isMediaContentType,
    looksLikeMediaPayload,
    decodeEntities,
    isListingPageUrl,
    isVideoPageUrl,
    extractVideoPageLinks,
    shortUrlHash,
    normalizeMediaUrl,
    ensureMediaExtension,
    isImageMedia
  };
}
// <<< lib/media-naming.js <<<

function expandSegmentTemplate(template, representationId, number) {
  return template
    .replace(/\$RepresentationID\$/g, representationId)
    .replace(/\$Number(?:%0(\d+)d)?\$/g, (m, pad) =>
      pad ? String(number).padStart(parseInt(pad, 10), '0') : String(number));
}

function parseIsoDuration(iso) {
  const match = String(iso || '').match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?/);
  if (!match) {
    return 0;
  }
  return (parseInt(match[1] || '0', 10) * 3600) +
    (parseInt(match[2] || '0', 10) * 60) +
    parseFloat(match[3] || '0');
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
const LICENSE_REQUEST_HINT = /(licen[cs]e|\/wv|widevine|playready|clearkey|\/drm|cenc)/i;
const LAST_LICENSE_TTL_MS = 10 * 60 * 1000;
const MAX_LICENSE_CANDIDATES = 64;
const lastLicenseRequest = new Map();
// The body is only visible to onBeforeRequest and the headers only to
// onBeforeSendHeaders (requestBody is not an allowed extraInfoSpec there), so a
// request is confirmed across the two listeners by its id.
const licenseCandidates = new Map();

// Anything big enough to be a challenge is parked; the send-headers listener
// decides whether it really is one.
function noteLicenseCandidate(details) {
  if (details.method !== 'POST' || !details.requestBody) {
    return;
  }
  const body = details.requestBody;
  const bodyBytes = (body.raw || []).reduce(
    (sum, part) => sum + ((part.bytes && part.bytes.byteLength) || 0), 0);
  if (bodyBytes < 1024 && !body.formData) {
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
async function requestWidevineKeys(psshBase64, licenseUrl, headers, pageUrl) {
  const settings = await chrome.storage.local.get(['widevineDevice', 'widevineLicenseUrl']);
  const device = (settings.widevineDevice || '').trim();
  // Most specific first: this stream's own manifest, then what the player just
  // called on this site, then the operator setting.
  const license = (licenseUrl || recentLicenseRequest(pageUrl) ||
    settings.widevineLicenseUrl || '').trim();
  if (!device || !license) {
    return { keys: [], reason: 'no device blob or licence URL configured' };
  }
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
    const response = await nativeRequest({
      action: 'widevine',
      device,
      pssh: psshBase64,
      licenseUrl: license,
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

class DownloadStorage {
  constructor() {
    this.dbName = 'AblieratedDownloadsDB';
    this.dbVersion = 3;
    this.db = null;
    this.usingMemory = false;
    this.memory = null;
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
  }

  static createMemoryStore() {
    return {
      downloads: new Map(),
      chunks: new Map(),
      hashes: new Map()
    };
  }

  static isReadOnlyError(error) {
    const name = error && error.name;
    const message = String((error && error.message) || '');
    return name === 'InvalidStateError'
      || /did not allow mutations/i.test(message)
      || /read-?only/i.test(message);
  }

  async initialize() {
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
    const id = crypto.randomUUID();
    if (this.usingMemory) {
      this.memory.downloads.set(id, { id, status: 'pending', created: Date.now() });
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
    if (this.usingMemory) {
      return this.memory.downloads.get(downloadId) || null;
    }
    const transaction = this.db.transaction(['downloads'], 'readonly');
    return (await promisifyIdb(transaction.objectStore('downloads').get(downloadId))) || null;
  }

  async updateDownload(downloadId, patch) {
    if (this.usingMemory) {
      const existing = this.memory.downloads.get(downloadId);
      if (!existing) {
        throw new Error(`Download ${downloadId} not found`);
      }
      this.memory.downloads.set(downloadId, { ...existing, ...patch, lastModified: Date.now() });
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
    if (this.usingMemory) {
      const key = `${downloadId}:${chunkIndex}`;
      this.memory.chunks.set(key, {
        downloadId,
        chunkIndex,
        data: new Uint8Array(data),
        timestamp: Date.now()
      });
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
    if (this.usingMemory) {
      return Array.from(this.memory.chunks.values())
        .filter(chunk => chunk.downloadId === downloadId)
        .sort((a, b) => a.chunkIndex - b.chunkIndex);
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
    if (this.usingMemory) {
      const chunk = this.memory.chunks.get(`${downloadId}:${chunkIndex}`);
      return chunk ? chunk.data : null;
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
    if (this.usingMemory) {
      const indices = [];
      for (const chunk of this.memory.chunks.values()) {
        if (chunk.downloadId === downloadId) {
          indices.push(chunk.chunkIndex);
        }
      }
      return indices;
    }

    const transaction = this.db.transaction(['chunks'], 'readonly');
    const keys = await promisifyIdb(
      transaction.objectStore('chunks').index('byDownloadId').getAllKeys(downloadId)
    );
    return keys.map(key => key[1]);
  }

  // Resolves where a chrome.downloads item actually landed on disk. The extension
  // previously discarded this, which is why there was no way to tell where a finished
  // download went.
  async resolveSavedPath(chromeDownloadId, timeoutMs = 120000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const results = await chrome.downloads.search({ id: chromeDownloadId });
        const item = results && results[0];
        if (item) {
          if (item.state === 'complete') {
            return item.absolutePath || item.filename || null;
          }
          if (item.state === 'interrupted') {
            return null;
          }
        }
      } catch (error) {
        return null;
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    return null;
  }

  async findHash(hash) {
    if (!hash) {
      return null;
    }
    if (!this.db && !this.usingMemory) {
      this.useMemoryStorage('no database handle');
    }
    if (this.usingMemory) {
      return this.memory.hashes.get(hash) || null;
    }
    try {
      const transaction = this.db.transaction(['hashes'], 'readonly');
      const row = await promisifyIdb(transaction.objectStore('hashes').get(hash));
      return row || null;
    } catch (error) {
      return null;
    }
  }

  async rememberHash(hash, filename, savedPath) {
    const row = { hash, filename, savedPath: savedPath || filename, at: Date.now() };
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

  async mergeChunks(downloadId, filename, indexFilter = null, metadata = null) {
    const allChunks = await this.getChunks(downloadId);
    const chunks = indexFilter
      ? allChunks.filter(chunk => indexFilter(chunk.chunkIndex))
      : allChunks;
    if (chunks.length === 0) {
      throw new Error('No chunks to merge');
    }

    const blob = new Blob(chunks.map(chunk => chunk.data), {
      type: 'application/octet-stream'
    });
    const hash = await hashBlob(blob);
    const existing = await this.findHash(hash);
    if (existing || contentHashesInFlight.has(hash)) {
      return {
        duplicate: true,
        savedPath: existing ? existing.savedPath : null,
        filename: existing ? existing.filename : null
      };
    }
    contentHashesInFlight.add(hash);

    let downloadUrl;
    let objectUrl = null;
    try {
      if (typeof URL.createObjectURL === 'function') {
        objectUrl = URL.createObjectURL(blob);
        downloadUrl = objectUrl;
      } else {
        downloadUrl = await blobToDataUrl(blob);
      }

      // `filename` is always relative to the browser's download folder. A subdirectory is
      // the only portable way to steer it; an absolute path makes Chrome error out.
      const folder = await pickDownloadFolder();
      const leaf = String(filename).replace(/^[\\/]+/, '');

      let result;
      if (folder.mode === 'subdir') {
        try {
          result = await this.startDownload(downloadUrl, `${folder.sub}/${leaf}`);
        } catch (error) {
          console.warn(`Download into "${folder.sub}" was rejected (${error.message}); retrying in the download folder root`);
          result = null;
        }

        // Subdirectory rejected for any reason. Rather than lose the file, retry at the
        // root of the download folder.
        if (!result || !result.savedPath) {
          result = await this.startDownload(downloadUrl, leaf);
          result.fellBackFrom = folder.sub;
        }
      } else {
        // mode 'move': write at the download root, then relocate to the absolute
        // destination once the file is complete (see startDownload).
        result = await this.startDownload(downloadUrl, leaf, null, folder.absolute || null, metadata);
      }

      await this.rememberHash(hash, filename, result.savedPath);
      return result;
    } finally {
      contentHashesInFlight.delete(hash);
      if (objectUrl) {
        // Revoking early cancels a download that has not finished reading the blob.
        setTimeout(() => URL.revokeObjectURL(objectUrl), 600000);
      }
    }
  }

  async startDownload(url, filename, pageUrl = null, absoluteTarget = null, metadata = null) {
    // Whether chrome.downloads was reached at all is the question nobody can answer from
    // the UI: a scrape that found nothing and a download Chrome refused look identical
    // on screen, and only the machine that ran it has the answer.
    logNativeEvent('download-start', { url, filename, absoluteTarget });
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
      // Older runtimes reject the headers member outright; the session rule still
      // carries them, so retrying without it keeps the download alive.
      chromeDownloadId = await chrome.downloads.download({
        url,
        filename,
        conflictAction: 'uniquify',
        saveAs: false
      });
    }
    try {
      // Wait for it to land so the caller can report the real path. A timeout here only
      // costs the path, not the file.
      const savedPath = await this.resolveSavedPath(chromeDownloadId);
      // The browser may only write inside its own download folder, so an absolute
      // destination is reached by asking the native host to move the finished file. A
      // missing host or a failed move keeps the copy where it is rather than losing
      // the download.
      const movedTo = absoluteTarget
        ? await relocateDownload(savedPath, absoluteTarget, metadata)
        : null;
      logNativeEvent('download-complete', {
        chromeDownloadId,
        savedPath,
        movedTo,
        where: movedTo ? 'library' : 'browser folder'
      });
      return { chromeDownloadId, savedPath: movedTo || savedPath, movedTo };
    } finally {
      await clearDownloadHeaders(ruleId);
    }
  }

  // Chunks are only staging data: once merged they are dead weight. The download record
  // itself must survive, because it is what the dedup check compares against later.
  async deleteChunks(downloadId) {
    if (this.usingMemory) {
      for (const [key, chunk] of this.memory.chunks) {
        if (chunk.downloadId === downloadId) {
          this.memory.chunks.delete(key);
        }
      }
      return;
    }

    const transaction = this.db.transaction(['chunks'], 'readwrite');
    const chunksStore = transaction.objectStore('chunks');
    const keys = await promisifyIdb(chunksStore.index('byDownloadId').getAllKeys(downloadId));
    await Promise.all(keys.map(key => promisifyIdb(chunksStore.delete(key))));
  }

  async deleteDownload(downloadId) {
    if (this.usingMemory) {
      this.memory.downloads.delete(downloadId);
      for (const [key, chunk] of this.memory.chunks) {
        if (chunk.downloadId === downloadId) {
          this.memory.chunks.delete(key);
        }
      }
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
    if (this.usingMemory) {
      return Array.from(this.memory.downloads.values());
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

class DownloadEngine {
  constructor() {
    this.downloadQueue = new PriorityQueue();
    this.concurrentDownloads = DEFAULT_SETTINGS.concurrentDownloads;
    this.chunkSize = DEFAULT_SETTINGS.chunkSize * 1024 * 1024;
    this.maxRetryAttempts = DEFAULT_SETTINGS.retryAttempts;
    this.activeDownloads = new Map();
    this.storage = new DownloadStorage();
  }

  async initialize() {
    await this.storage.initialize();
    await this.migrateContentHashIndex();
    await this.migrateFilenameTemplate();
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

  async migrateContentHashIndex() {
    let legacy;
    try {
      const stored = await chrome.storage.local.get('contentHashIndex');
      legacy = stored && stored.contentHashIndex;
    } catch (error) {
      return;
    }
    if (!legacy || typeof legacy !== 'object') {
      return;
    }
    const rows = Object.entries(legacy);
    if (rows.length === 0) {
      return;
    }
    for (let index = 0; index < rows.length; index++) {
      const [hash, entry] = rows[index];
      if (!/^[0-9a-f]{64}$/.test(hash) || !entry) {
        continue;
      }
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
      const recoverable = [];
      const strandedYtDlp = [];
      for (const record of downloads) {
        if (record.status !== 'pending' && record.status !== 'downloading') {
          continue;
        }
        if (record.viaYtDlp || record.jobId) {
          if (!nativeJobs.has(record.jobId) &&
              Date.now() - (record.startTime || 0) > 15000) {
            strandedYtDlp.push(record);
          }
          continue;
        }
        if (!known.has(record.id)) {
          recoverable.push(record);
        }
      }

      for (const task of recoverable) {
        task.status = 'pending';
        task.downloadedChunks = 0;
        await this.storage.updateDownload(task.id, {
          status: 'pending',
          downloadedChunks: 0
        });
        this.downloadQueue.enqueue(task);
      }

      for (const stale of strandedYtDlp) {
        // Forget the dedup hints so the user can retry these pages: the index
        // counts a stale 'downloading' entry as downloaded.
        for (const pageUrl of (stale.urls && stale.urls.length ? stale.urls : [stale.url])) {
          const key = normalizeMediaUrl(pageUrl);
          if (key) {
            await forgetDownloadKey(key);
          }
        }
        await this.storage.updateDownload(stale.id, {
          status: 'failed',
          errorMessage: 'The yt-dlp job ended when its browser tab closed; the file may still have finished in the output folder'
        });
      }
      if (strandedYtDlp.length > 0) {
        console.log(`Marked ${strandedYtDlp.length} stranded yt-dlp download(s) failed`);
      }

      if (recoverable.length > 0) {
        console.log(`Recovered ${recoverable.length} pending download(s)`);
        this.processQueue();
      }
    } catch (error) {
      console.error('Failed to recover pending downloads:', error);
    }
  }

  async loadSettings() {
    try {
      const settings = await chrome.storage.local.get([
        'concurrentDownloads',
        'chunkSize',
        'retryAttempts',
        'sendReferer'
      ]);

      this.concurrentDownloads = coerceNumericSetting(settings.concurrentDownloads, 'concurrentDownloads');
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
    // Every path that reaches the queue funnels through here, so unwrapping the
    // RedGifs JSON endpoint at this single entry point is what covers the yt-dlp
    // row, the internal-engine fallback and cards the crawl queued. Resolving it
    // here also means the filename, title and extension are derived from the real
    // CDN file rather than from an API path that has no extension at all.
    if (REDGIFS_JSON_URL.test(downloadOptions.url || '') ||
        (Array.isArray(downloadOptions.urls) && downloadOptions.urls.some(link => REDGIFS_JSON_URL.test(link)))) {
      const unwrapped = { ...downloadOptions };
      unwrapped.url = await redGifsFileFor(downloadOptions.url || '');
      if (Array.isArray(downloadOptions.urls)) {
        unwrapped.urls = await Promise.all(downloadOptions.urls.map(link => redGifsFileFor(link)));
      }
      downloadOptions = unwrapped;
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
      : videoId;
    const assetKey = assetRegistryKey(deriveSiteName(downloadOptions.pageUrl || primaryUrl), assetIdentity);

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
          key: canonicalKey.slice(0, 80)
        });
        if (report) {
          report.junk = keyword;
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
        key: canonicalKey.slice(0, 80),
        status: indexHit.status || null
      });
    }
    if (!downloadOptions.force && indexHit) {
      if (await indexEntryIsStale(indexHit)) {
        // The index claimed the asset; the file or the work disagreed. Drop the
        // claim so the fresh download can rewrite it with a real path and size.
        console.log('Queue dedup: index claim is stale, re-queueing', canonicalKey.slice(0, 80), indexHit.status);
        await forgetDownloadKey(canonicalKey);
        if (assetKey) {
          await forgetDownloadKey(assetKey);
        }
        if (report) {
          report.stale = indexHit.status;
        }
      } else {
        console.log('Queue dedup: already downloaded', canonicalKey.slice(0, 80));
        // The popup now says "already in library" on this path, so the host log needs the
        // matching line: without it a click that queued nothing leaves no trace at all.
        logNativeEvent('queue-dedup', {
          reason: 'index',
          key: canonicalKey.slice(0, 80),
          status: indexHit.status || null,
          path: indexHit.path || null
        });
        if (report) {
          report.deduped = 'index';
        }
        return null;
      }
    }

    try {
      const existing = await this.storage.getAllDownloads();
      const duplicate = existing.find(record => record &&
        (record.canonicalKey === canonicalKey || (assetKey && record.assetKey === assetKey)) &&
        ['pending', 'downloading', 'complete'].includes(record.status));
      if (duplicate) {
        console.log('Queue dedup: already have', canonicalKey.slice(0, 80), '(', duplicate.status, ')');
        logNativeEvent('queue-dedup', {
          reason: 'record',
          key: canonicalKey.slice(0, 80),
          status: duplicate.status,
          id: duplicate.id
        });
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
    const naming = await chrome.storage.local.get(['namingTemplate']);
    // A gallery hands 100 assets the page's one title and no per-item id, so a
    // title-only name makes every one of them the same filename and the browser
    // resolves the collision with "(1)".."(100)". The asset registry key already
    // distinguishes them; surfacing it as the suffix is what makes the name unique
    // at the source instead of 100 files deep in the browser's renaming.
    const needsAssetSuffix = downloadOptions.uniqueSuffix === true ||
      galleryAssetNeedsSuffix(downloadOptions, canonicalKey, assetKey);
    const composed = buildDownloadFilename({
      template: naming.namingTemplate,
      title: downloadOptions.title,
      id: videoId,
      uniqueSuffix: needsAssetSuffix,
      site: deriveSiteName(downloadOptions.pageUrl || primaryUrl),
      ext: deriveExtension(downloadOptions.filename || primaryUrl) || 'mp4',
      quality: downloadOptions.quality,
      page: downloadOptions.pageUrl,
      fallback: filenameFromUrl(primaryUrl)
    });
    const downloadTask = {
      id: downloadId,
      url: primaryUrl,
      urls: downloadOptions.urls || null,
      filename: downloadOptions.filename || filenameFromUrl(primaryUrl),
      kind: downloadOptions.kind || null,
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
      pageUrl: downloadOptions.pageUrl || null,
      thumbnail: downloadOptions.thumbnail || null,
      priority: downloadOptions.priority || 0,
      scan: downloadOptions.scan === true,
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
    this.processQueue();
    return downloadId;
  }

  processQueue() {
    // Bounded by the queue length at entry: a paused task is put straight back, and
    // an all-paused queue must not spin in here forever.
    let passes = this.downloadQueue.size();
    while (passes-- > 0 && this.downloadQueue.size() > 0 &&
           this.activeDownloads.size < this.concurrentDownloads) {
      const downloadTask = this.downloadQueue.dequeue();
      if (!downloadTask) {
        break;
      }
      if (downloadTask.status === 'paused') {
        this.downloadQueue.enqueue(downloadTask);
        continue;
      }
      this.startDownload(downloadTask).catch(error => {
        console.error('Download processor error:', error);
      });
    }
  }

  async startDownload(downloadTask) {
    this.activeDownloads.set(downloadTask.id, downloadTask);

    try {
      downloadTask.status = 'downloading';
      await this.updateDownloadIgnoreMissing(downloadTask.id, { status: 'downloading' });

      let finished;
      if (downloadTask.urls && downloadTask.urls.length > 0) {
        finished = await this.runSegmentsDownload(downloadTask);
      } else if (this.isDashUrl(downloadTask.url)) {
        finished = await this.runDashDownload(downloadTask);
      } else if (this.isHlsUrl(downloadTask.url)) {
        finished = await this.runHlsDownload(downloadTask);
      } else {
        finished = await this.runHttpDownload(downloadTask);
      }

      if (!finished) {
        this.activeDownloads.delete(downloadTask.id);
        return;
      }

      downloadTask.status = 'complete';
      downloadTask.downloadTime = Date.now() - downloadTask.startTime;
      await this.updateDownloadIgnoreMissing(downloadTask.id, {
        status: 'complete',
        downloadTime: downloadTask.downloadTime
      });
      await rememberDownloadKey(downloadTask.canonicalKey, 'complete');
      if (downloadTask.assetKey) {
        await rememberDownloadKey(downloadTask.assetKey, 'complete');
      }
      this.activeDownloads.delete(downloadTask.id);

      const mergeSetting = await chrome.storage.local.get('autoMergeChunks');
      if (mergeSetting.autoMergeChunks !== false) {
        try {
          const hasAudioTrack = (downloadTask.audioSegmentCount || 0) > 0;
          const merged = await this.storage.mergeChunks(
            downloadTask.id,
            downloadTask.filename,
            hasAudioTrack ? index => index < AUDIO_SEGMENT_BASE : null,
            sidecarRecord(downloadTask)
          );
          if (merged.duplicate) {
            await this.storage.deleteChunks(downloadTask.id);
            downloadTask.status = 'skipped';
            downloadTask.savedPath = merged.savedPath || null;
            await this.updateDownloadIgnoreMissing(downloadTask.id, {
              status: 'skipped',
              skipReason: 'duplicate-content',
              savedPath: downloadTask.savedPath
            });
            await rememberDownloadKey(downloadTask.canonicalKey, 'skipped');
            if (downloadTask.assetKey) {
              await rememberDownloadKey(downloadTask.assetKey, 'skipped');
            }
            safeSendMessage({
              action: 'downloadSkipped',
              downloadId: downloadTask.id,
              reason: 'duplicate-content',
              savedPath: downloadTask.savedPath
            });
            return;
          }
          const { chromeDownloadId, savedPath } = merged;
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
            try {
              const remuxed = await this.remuxDownloadedFile(chromeDownloadId, savedPath);
              if (remuxed) {
                await this.updateDownloadIgnoreMissing(downloadTask.id, { savedPath: remuxed });
                safeSendMessage({ action: 'downloadComplete', downloadId: downloadTask.id, savedPath: remuxed });
              }
            } catch (error) {
              console.warn('Remux skipped:', error.message);
            }
          }
        } catch (error) {
          console.error('Failed to merge chunks:', error);
        }
      }

      try {
        const remoteSetting = await chrome.storage.local.get([
          'saveToGoogleDrive',
          'googleDriveAccessToken'
        ]);
        if (remoteSetting.saveToGoogleDrive && remoteSetting.googleDriveAccessToken &&
            typeof videoScraper !== 'undefined' && videoScraper) {
          const result = await videoScraper.saveToGoogleDrive(
            downloadTask.url,
            downloadTask.filename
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
      console.error(`Download ${downloadTask.id} failed:`, error);
      downloadTask.status = 'failed';
      downloadTask.errorMessage = error.message;
      await this.updateDownloadIgnoreMissing(downloadTask.id, {
        status: 'failed',
        errorMessage: error.message
      });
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
        error: error.message
      });
    } finally {
      downloadTask.writerDone = true;
      this.activeDownloads.delete(downloadTask.id);
      this.processQueue();
    }
  }

  async remuxDownloadedFile(chromeDownloadId, knownPath) {
    const settings = await chrome.storage.local.get('remuxToMp4');
    if (settings.remuxToMp4 === false) {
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
      throw new Error(response ? response.error : 'No response from native host');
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
    const outputPath = (replaced === videoPath || replaced === audioPath)
      ? `${videoPath.replace(/\.[^.\\/]*$/, '')}.muxed.mp4`
      : replaced;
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

  isHlsUrl(url) {
    return /\.m3u8([?#]|$)/i.test(url);
  }

  isDashUrl(url) {
    return /\.mpd([?#]|$)/i.test(url);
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
          throw new Error(
            `Server returned ${segmentType.split(';')[0].trim()} instead of a media segment ` +
            '(the site blocked the request, so nothing was saved)'
          );
        }
        return await readBodyWithProgress(response, onBytes || null);
      } catch (error) {
        lastError = error;
        if (attempt < attempts) {
          await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
        }
      }
    }
    throw lastError;
  }

  // v2: magic-byte peek: range-read the first 4 KB and classify image vs not.
  async isImageByMagic(url, pageUrl) {
    try {
      const headers = await mediaHeadersFor(url, pageUrl);
      headers.Range = 'bytes=0-4095';
      const response = await fetchWithTimeout(url, { headers, credentials: 'include' });
      if (!response.ok) {
        return false;
      }
      const bytes = await response.arrayBuffer();
      const b = new Uint8Array(bytes);
      if (b.length < 12) {
        return false;
      }
      if (b[0] === 0xff && b[1] === 0xd8) {
        return true;
      }
      if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
        return true;
      }
      if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
        return true;
      }
      return b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
        b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50 ||
        this.isMarkupHead(b);
    } catch (error) {
      return false;
    }
  }

  // v2: SVG ships as text; a leading '<' after any whitespace is the only
  // practical signature (binary video never starts with markup).
  isMarkupHead(b) {
    for (let i = 0; i < Math.min(b.length, 16); i++) {
      const c = b[i];
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
        continue;
      }
      return c === 0x3c;
    }
    return false;
  }

  async runHttpDownload(downloadTask) {
    const fileInfo = await this.getFileMetadata(downloadTask.url);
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
      if (await this.retryViaPageResolution(downloadTask)) {
        return false;
      }
      throw new Error(
        `Refusing to save non-media response (${(fileInfo.contentType || 'unknown').split(';')[0].trim()}) ` +
        'for ' + downloadTask.url.slice(0, 80)
      );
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
      pickBaseFilename(downloadTask.filename, downloadTask.title) + urlExtension,
      fileInfo.contentType
    );
    if (!KNOWN_MEDIA_EXTENSIONS.test(finalName) && !IMAGE_MEDIA_EXTENSIONS.test(finalName)) {
      finalName += '.mp4';
    }
    downloadTask.filename = finalName;

    // v2: the bytes themselves have the final say. Gallery preview spam arrives
    // as image bytes wearing a video filename — check the magic box before a
    // single byte is saved, and log the asset as handled so a revisit skips it.
    if (!IMAGE_MEDIA_EXTENSIONS.test(finalName) && await this.isImageByMagic(downloadTask.url, downloadTask.pageUrl)) {
      await this.updateDownloadIgnoreMissing(downloadTask.id, { status: 'skipped' });
      await rememberDownloadKey(downloadTask.canonicalKey, 'skipped');
      if (downloadTask.assetKey) {
        await rememberDownloadKey(downloadTask.assetKey, 'skipped');
      }
      safeSendMessage({ action: 'downloadSkipped', downloadId: downloadTask.id, reason: 'image-under-video-name' });
      console.log('Preview sniff: image bytes under a video name, skipped:', downloadTask.url.slice(0, 80));
      return false;
    }

    // Mirror case of the block above: the name says image, and the probe says light.
    // Only the scan-derived queue is held to this floor, and a server that hides
    // Content-Length answers size 0, which saves rather than guesses.
    if (downloadTask.scan === true && IMAGE_MEDIA_EXTENSIONS.test(finalName) &&
        fileInfo.size > 0 && fileInfo.size < MIN_SCANNED_IMAGE_BYTES) {
      await this.updateDownloadIgnoreMissing(downloadTask.id, { status: 'skipped' });
      await rememberDownloadKey(downloadTask.canonicalKey, 'skipped');
      if (downloadTask.assetKey) {
        await rememberDownloadKey(downloadTask.assetKey, 'skipped');
      }
      logNativeEvent('image-junk', {
        reason: 'byte-floor',
        sizeBytes: fileInfo.size,
        key: downloadTask.canonicalKey.slice(0, 80)
      });
      safeSendMessage({ action: 'downloadSkipped', downloadId: downloadTask.id, reason: 'image-under-byte-floor' });
      console.log('Byte floor: scanned image of', fileInfo.size, 'bytes skipped:', downloadTask.url.slice(0, 80));
      return false;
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
    const savedChunks = new Set(
      (await this.storage.getChunkIndices(downloadTask.id)).filter(i => i < totalChunks)
    );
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

  // Absolute media links in a page body, whatever attribute syntax carries them
  // (src=, data-src=, JSON blobs). Used by the page-resolution retry only.
  async mediaLinksInPage(pageUrl) {
    const response = await fetchWithTimeout(pageUrl, {
      timeoutMs: FETCH_PAGE_TIMEOUT_MS,
      headers: await authHeadersFor(pageUrl),
      credentials: 'include'
    });
    if (!response.ok) {
      return [];
    }
    const html = decodeEntities(await response.text());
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
  async retryViaPageResolution(downloadTask) {
    if (downloadTask.resolvedFromPage) {
      return false;
    }
    downloadTask.resolvedFromPage = true;

    // The scraper skips URLs the sniffer already recorded for the tab, which is
    // exactly the case here (the page's own preview is always sniffed). So read
    // the page directly and sweep it for media links instead of asking the
    // scraper, whose de-duplication would hide them.
    const found = await this.mediaLinksInPage(downloadTask.url).catch(() => []);
    if (found.length === 0) {
      const viaScraper = await resolvePageToMedia(downloadTask.url).catch(() => null);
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
    if (normalizeMediaUrl(target) === normalizeMediaUrl(downloadTask.url)) {
      return false;
    }
    const key = normalizeMediaUrl(target);
    if (key) {
      await forgetDownloadKey(key);
    }
    await this.addToQueue({
      url: target,
      filename: filenameFromUrl(target),
      title: downloadTask.title || null,
      pageUrl: downloadTask.pageUrl || downloadTask.url,
      force: true
    });
    await this.updateDownloadIgnoreMissing(downloadTask.id, {
      status: 'skipped',
      skipReason: 'resolved-to-media',
      savedPath: null
    });
    safeSendMessage({
      action: 'downloadProgress',
      downloadId: downloadTask.id,
      progress: 0,
      label: 'resolved to media, re-queued'
    });
    return true;
  }

  async runHlsDownload(downloadTask) {
    let playlistUrl = downloadTask.url;
    let playlistText = await this.fetchTextWithRetry(playlistUrl, this.maxRetryAttempts, downloadTask.pageUrl);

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
        playlistUrl = best.url;
        playlistText = await this.fetchTextWithRetry(playlistUrl, this.maxRetryAttempts, downloadTask.pageUrl);
      }
    }

    // Media playlist: collect segment URLs in order, tracking the current EXT-X-KEY
    // so AES-128 playlists get decrypted instead of saved as ciphertext.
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

    // fMP4 streams need the init segment first (EXT-X-MAP). Init segments are
    // conventionally left unencrypted.
    const mapMatch = playlistText.match(/#EXT-X-MAP:URI="([^"]+)"(?:,BYTERANGE="([^"]+)")?/);
    const isFmp4 = !!mapMatch;
    if (mapMatch) {
      try {
        segments.unshift({
          url: new URL(mapMatch[1], playlistUrl).href,
          key: null,
          sequence: sequenceIndex,
          range: mapMatch[2] ? parseByteRange(mapMatch[2], 0) : null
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
    if (audioPlaylistUrl) {
      let audioText;
      try {
        audioText = await this.fetchTextWithRetry(audioPlaylistUrl, this.maxRetryAttempts, downloadTask.pageUrl);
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
    downloadTask.hasAudioTrack = audioSegments.length > 0;
    downloadTask.audioSegmentCount = audioSegments.length;
    downloadTask.totalSize = 0;
    downloadTask.totalChunks = segments.length;
    downloadTask.filename = pickBaseFilename(downloadTask.filename, downloadTask.title) +
      (isFmp4 ? '.mp4' : '.ts');
    if (audioSegments.length > 0) {
      downloadTask.audioFilename = pickBaseFilename(downloadTask.filename, downloadTask.title) + '.audio.ts';
    }

    // Resume support: which chunk indices are already staged (video and audio), so
    // a paused or interrupted pass continues where it left off.
    const savedChunks = new Set(await this.storage.getChunkIndices(downloadTask.id));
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
    if (hlsTwin !== downloadTask.url && MPD_TO_M3U8_HOSTS.has(new URL(downloadTask.url).hostname)) {
      // Known to serve the pair: skip the probe, go straight to the twin.
      downloadTask.url = hlsTwin;
      return this.runHlsDownload(downloadTask);
    }
    if (hlsTwin !== downloadTask.url) {
      try {
        const twinText = await this.fetchTextWithRetry(hlsTwin, 1, downloadTask.pageUrl);
        if (twinText.trimStart().startsWith('#EXTM3U')) {
          console.log('DASH: HLS twin answered, using it instead of the MPD');
          downloadTask.url = hlsTwin;
          return this.runHlsDownload(downloadTask);
        }
      } catch (error) {
        // No twin: keep the MPD.
      }
    }

    const mpdText = await this.fetchTextWithRetry(downloadTask.url, this.maxRetryAttempts, downloadTask.pageUrl);

    const resolveUrl = (raw, base) => {
      if (!raw) {
        return null;
      }
      try {
        return new URL(raw, base || downloadTask.url).href;
      } catch {
        return null;
      }
    };

    const collectBestRepresentation = (requireVideo) => {
      let best = null;
      let container = '';
      const adaptationRegex = /<AdaptationSet\b[^>]*>([\s\S]*?)<\/AdaptationSet>/g;
      let setMatch;
      while ((setMatch = adaptationRegex.exec(mpdText)) !== null) {
        const setText = setMatch[0];
        const setMime = (setText.match(/mimeType="([^"]+)"/) || [])[1] || '';
        if (requireVideo && !setMime.startsWith('video/')) {
          continue;
        }
        const repRegex = /<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/g;
        let repMatch;
        while ((repMatch = repRegex.exec(setText)) !== null) {
          const attrs = repMatch[1];
          const mimeType = (attrs.match(/mimeType="([^"]+)"/) || [])[1] || setMime;
          if (requireVideo && !mimeType.startsWith('video/')) {
            continue;
          }
          const bandwidth = parseInt((attrs.match(/bandwidth="(\d+)"/) || [])[1] || '0', 10);
          if (!best || bandwidth > best.bandwidth) {
            best = { bandwidth, attrs, body: repMatch[2] };
            container = setText;
          }
        }
      }
      return best ? { best, container } : null;
    };

    // Prefer the highest-bandwidth video representation; fall back to any
    // representation (some manifests are muxed or lack explicit MIME types).
    const videoResult = collectBestRepresentation(true);
    const result = videoResult || collectBestRepresentation(false);
    if (!result) {
      throw new Error('No representations found in MPD');
    }

    const { best: bestRep, container: repContainer } = result;
    const repId = (bestRep.attrs.match(/id="([^"]+)"/) || [])[1] || '';

    const repBase = (bestRep.body.match(/<BaseURL>([^<]+)<\/BaseURL>/) || [])[1] ||
      (repContainer.match(/<BaseURL>([^<]+)<\/BaseURL>/) || [])[1] ||
      (mpdText.match(/<BaseURL>([^<]+)<\/BaseURL>/) || [])[1];

    const expand = (template, number) =>
      expandSegmentTemplate(template, repId, number);

    let initUrl = null;
    let segmentUrls = [];

    const segmentListMatch = bestRep.body.match(/<SegmentList\b[^>]*>([\s\S]*?)<\/SegmentList>/) ||
      repContainer.match(/<SegmentList\b[^>]*>([\s\S]*?)<\/SegmentList>/);
    const templateMatch = bestRep.body.match(/<SegmentTemplate([^>]*?)(?:\/>|>([\s\S]*?)<\/SegmentTemplate>)/) ||
      repContainer.match(/<SegmentTemplate([^>]*?)(?:\/>|>([\s\S]*?)<\/SegmentTemplate>)/);

    if (segmentListMatch) {
      const block = segmentListMatch[0];
      const initAttr = block.match(/<Initialization[^>]*sourceURL=["']([^"']+)["']/);
      if (initAttr) {
        initUrl = resolveUrl(expand(initAttr[1], 0), repBase);
      }
      const urlRegex = /<SegmentURL[^>]*media=["']([^"']+)["']/g;
      let urlMatch;
      while ((urlMatch = urlRegex.exec(block)) !== null) {
        const url = resolveUrl(expand(urlMatch[1], 0), repBase);
        if (url) {
          segmentUrls.push(url);
        }
      }
    } else if (templateMatch) {
      const templateAttrs = templateMatch[1] || '';
      const templateBody = templateMatch[2] || '';
      const mediaTemplate = (templateAttrs.match(/media=["']([^"']+)["']/) || [])[1];
      const initTemplate = (templateAttrs.match(/initialization=["']([^"']+)["']/) || [])[1];
      if (initTemplate) {
        initUrl = resolveUrl(expand(initTemplate, 0), repBase);
      }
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
              if (url) {
                segmentUrls.push(url);
              }
              number++;
            }
          }
        } else {
          const duration = parseInt((templateAttrs.match(/duration="(\d+)"/) || [])[1] || '0', 10);
          const timescale = parseInt((templateAttrs.match(/timescale="(\d+)"/) || [])[1] || '1', 10);
          const durationAttr = (mpdText.match(/mediaPresentationDuration="([^"]+)"/) || [])[1];
          const totalSeconds = parseIsoDuration(durationAttr);
          const count = duration > 0 ? Math.ceil((totalSeconds * timescale) / duration) : 0;
          for (let i = 0; i < count; i++) {
            const url = resolveUrl(expand(mediaTemplate, startNumber + i), repBase);
            if (url) {
              segmentUrls.push(url);
            }
          }
        }
      }
    } else if (repBase) {
      // Single-file representation: BaseURL is the media itself.
      segmentUrls = [resolveUrl(repBase, null)].filter(Boolean);
    }

    if (segmentUrls.length === 0) {
      throw new Error('No segments found in MPD');
    }

    if (initUrl) {
      segmentUrls.unshift(initUrl);
    }

    // DRM: ask the CDM for keys before any segment is fetched, so a stream that
    // cannot be decrypted fails with the reason rather than saving ciphertext.
    let drmKeys = null;
    let drmTracks = null;
    if (manifestDeclaresDrm(mpdText)) {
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
          null,
          downloadTask.pageUrl
        );
        if (!result.keys.length) {
          throw new Error(
            `This stream is Widevine-encrypted and no content keys were obtained (${result.reason}) ` +
            '— set the device blob and licence URL in Options, or use Download with yt-dlp');
        }
        drmKeys = keysByKidFromLicense(result.keys);
        drmTracks = null; // parsed from the init segment once it is downloaded
        console.log('DASH: obtained', result.keys.length, 'content key(s)');
      }
    }

    downloadTask.isDash = true;
    downloadTask.totalChunks = segmentUrls.length;

    // Resume support: skip segment indices already staged from a previous pass.
    const savedChunks = new Set(
      (await this.storage.getChunkIndices(downloadTask.id)).filter(i => i < segmentUrls.length)
    );
    // What is already staged is part of the finished file. The loop below adds only
    // the bytes it fetches now, so zeroing the total here left every pre-pause
    // segment out of the record's size — and out of the quota math that reads it.
    downloadTask.totalSize = savedChunks.size > 0 ? (Number(downloadTask.totalSize) || 0) : 0;
    downloadTask.downloadedChunks = savedChunks.size;
    downloadTask.filename = pickBaseFilename(downloadTask.filename, downloadTask.title) + '.mp4';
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
    const savedChunks = new Set(
      (await this.storage.getChunkIndices(downloadTask.id)).filter(i => i < urls.length)
    );
    // Seed from what is already staged — see the DASH pass above.
    downloadTask.totalSize = savedChunks.size > 0 ? (Number(downloadTask.totalSize) || 0) : 0;
    downloadTask.downloadedChunks = savedChunks.size;
    downloadTask.filename = pickBaseFilename(downloadTask.filename, downloadTask.title) + '.ts';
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

  async fetchTextWithRetry(url, attempts, pageUrl) {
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
          await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
        }
      }
    }

    throw lastError;
  }

  async downloadChunk(downloadTask, chunkIndex) {
    const isRanged = downloadTask.totalChunks > 1;
    const startByte = chunkIndex * this.chunkSize;
    const endByte = Math.min(startByte + this.chunkSize - 1, downloadTask.totalSize - 1);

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
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    // A Range request answered 200 means the server ignored the range and sent
    // the whole file: stitching every chunk would duplicate the body N times.
    if (isRanged && response.status !== 206) {
      throw new Error(
        `Server ignored the byte range (answered ${response.status} instead of 206) — use yt-dlp for this URL`);
    }

    const chunkType = response.headers.get('Content-Type') || '';
    if (!isMediaContentType(chunkType)) {
      throw new Error(
        `Server returned ${chunkType.split(';')[0].trim()} instead of media ` +
        '(the site blocked the request, so nothing was saved)'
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
      throw new Error('Server returned an empty body (0 bytes) for this chunk');
    }

    // The header can claim video/mp4 over a JSON or login-page body, which is
    // exactly how 436-byte "videos" ended up on disk. Only the first chunk can
    // be judged this way, and a real container has a signature there.
    if (chunkIndex === 0 && !looksLikeMediaPayload(chunkData, {
      allowGif: IMAGE_MEDIA_EXTENSIONS.test(downloadTask.filename)
    })) {
      throw new Error(
        'Server sent a non-media body for a video URL (blocked, expired or hotlink-protected), ' +
        'so nothing was saved — use Download with yt-dlp for this page'
      );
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

  async getFileMetadata(url) {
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
      this.processQueue();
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
      this.sweepCancelledDownload(activeTask).catch(error => {
        console.warn('Cancelled download sweep failed:', error.message);
      });
      return;
    }
    // No in-flight task: either it never left the queue or it was paused, which
    // drops it from activeDownloads while its writer may still be parked in a
    // fetch. Nothing else deletes staged chunks on this path, so a paused-then-
    // cancelled download left its whole staging set behind in IndexedDB.
    await this.storage.deleteChunks(downloadId);
    await this.storage.deleteDownload(downloadId);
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

  async getQueueStatus() {
    return {
      queued: this.downloadQueue.size(),
      active: this.activeDownloads.size,
      activeDownloads: Array.from(this.activeDownloads.values())
    };
  }

  async getActiveDownloads() {
    const active = Array.from(this.activeDownloads.values());
    const stored = await this.storage.getActiveDownloads();
    const seen = new Set(active.map(d => d.id));
    return active.concat(stored.filter(d => !seen.has(d.id)));
  }

  cleanupFinishedTasks() {
    for (const [id, task] of this.activeDownloads.entries()) {
      if (task.status === 'complete' || task.status === 'failed' || task.status === 'cancelled') {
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

  async scrapeVideoPage(pageUrl) {
    try {
      console.log(`Scraper: Retrieving ${pageUrl}`);
      const response = await fetchWithTimeout(pageUrl, {
        timeoutMs: FETCH_PAGE_TIMEOUT_MS,
        headers: await authHeadersFor(pageUrl),
        credentials: 'include'
      });
      if (!response.ok) {
        throw new Error(`Failed to fetch ${pageUrl}: ${response.status}`);
      }

      const html = decodeEntities(await response.text());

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

      const allVideos = this.deduplicateAndSortVideos([...videos]);

      const relatedVideos = await this.findRelatedVideos(doc, pageUrl);
      return [...allVideos, ...relatedVideos];

    } catch (error) {
      console.error('Scrape error:', error);
      return [];
    }
  }

  scrapeHtmlWithRegex(rawHtml, pageUrl) {
    const videos = [];
    const seen = new Set(this.seenUrls);
    // Framework-rendered grids put their media in escaped props:
    // sources="[{&quot;src&quot;:&quot;https://…/preview.mp4&quot;}". Leaving the
    // entities in means the URL regexes see `[{&quot;src` and miss every card.
    const html = decodeEntities(String(rawHtml || ''));

    const srcPattern = /(?:src|data-src)\s*=\s*["']([^"']+)["']/gi;
    const hrefPattern = /href\s*=\s*["']([^"']*(?:\/video\/|\/watch\?v=|\/embed\/|\/shorts\/|\.(?:mp4|webm|m4v|mkv|mov|m3u8|mpd))[^"']*)["']/gi;
    // The same media, but as a JSON prop after unescaping: {"src":"https://…"}
    const jsonSrcPattern = /"src"\s*:\s*"([^"]+)"/gi;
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

    for (const pattern of [srcPattern, jsonSrcPattern, hrefPattern]) {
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

    url = url.trim();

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

  async saveToOneDrive(fileUrl, filename) {
    if (isTorBuild()) {
      return { success: false, error: 'Cloud uploads are disabled in the Tor build' };
    }

    try {
      const settings = await chrome.storage.local.get('onedriveAccessToken');
      const accessToken = settings.onedriveAccessToken;

      if (!accessToken) {
        throw new Error('OneDrive access token not found');
      }

      const response = await fetchWithTimeout(fileUrl, { timeoutMs: FETCH_CHUNK_TIMEOUT_MS });
      if (!response.ok) {
        throw new Error(`Failed to fetch ${fileUrl}: ${response.status}`);
      }
      const blob = await response.blob();

      const uploadResponse = await fetchWithTimeout(
        'https://graph.microsoft.com/v1.0/me/drive/root:/' +
        encodeURIComponent('Videos/' + filename) +
        ':/content',
        {
          timeoutMs: FETCH_UPLOAD_TIMEOUT_MS,
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${accessToken}`
          },
          body: blob
        }
      );

      if (!uploadResponse.ok) {
        throw new Error(`OneDrive upload failed: ${uploadResponse.status}`);
      }

      return { success: true, path: 'Videos/' + filename };
    } catch (error) {
      console.error('OneDrive save error:', error);
      return { success: false, error: error.message };
    }
  }

  async saveToGoogleDrive(fileUrl, filename) {
    if (isTorBuild()) {
      return { success: false, error: 'Cloud uploads are disabled in the Tor build' };
    }

    try {
      const settings = await chrome.storage.local.get('googleDriveAccessToken');
      const accessToken = settings.googleDriveAccessToken;

      if (!accessToken) {
        throw new Error('Google Drive access token not found');
      }

      const response = await fetchWithTimeout(fileUrl, { timeoutMs: FETCH_CHUNK_TIMEOUT_MS });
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
          links.push(normalized);
        }
      }
    }
    return links;
  }

  async scrapeMultiplePages(urlList, maxPages = 3) {
    const allVideos = [];
    const seen = new Set(this.seenUrls);
    const pagesProcessed = new Set();

    for (const url of urlList) {
      if (pagesProcessed.size >= maxPages) {
        break;
      }

      try {
        const videos = await this.scrapeVideoPage(url);
        // seenUrls was collected but never written back, so a later page in the
        // same run re-returned everything the first one found.
        const fresh = videos.filter((video) => {
          const normalized = this.normalizeUrl(video && video.url);
          return normalized && !seen.has(normalized);
        });
        allVideos.push(...fresh);

        fresh.forEach((video) => {
          const normalized = this.normalizeUrl(video && video.url);
          if (normalized) {
            seen.add(normalized);
          }
        });
        if (fresh.length > 0) {
          this.seenUrls = seen;
        }

        pagesProcessed.add(url);
      } catch (error) {
        console.warn(`Failed to scrape page ${url}:`, error.message);
      }
    }

    return allVideos;
  }
}

const videoScraper = new VideoScraper();
const adFilterEngine = new AdFilterEngine();
const downloadEngine = new DownloadEngine();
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
    sessionArea().set({ detectedMediaByTab: serialised }).catch(() => {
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

  const existing = tabMedia.get(details.url) || {};
  tabMedia.set(details.url, {
    url: details.url,
    mimeType: (contentTypeHeader && contentTypeHeader.value) || 'unknown',
    size: contentLengthHeader ? parseInt(contentLengthHeader.value, 10) : (existing.size || null),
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
      if (name && pattern.test(name)) {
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
      if (value) {
        found.push({ url: String(value), size: null });
      }
    }
  } catch (error) {
    // Malformed selector list on an odd document; the timing pass already ran.
  }

  return found;
}

async function harvestTabHistory(tabId) {
  let injection;
  try {
    injection = await chrome.scripting.executeScript({
      target: { tabId },
      func: collectPageMediaHistory
    });
  } catch (error) {
    // Restricted tab (chrome://, or navigated away between query and injection).
    return 0;
  }

  const collected = injection && injection[0] && injection[0].result;
  if (!Array.isArray(collected) || collected.length === 0) {
    return 0;
  }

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
    if (!/^https?:/i.test(url)) {
      continue;
    }
    if (tabMedia.has(url)) {
      continue;
    }
    if (tabMedia.size >= MAX_MEDIA_PER_TAB) {
      break;
    }
    tabMedia.set(url, {
      url,
      mimeType: 'unknown',
      size: item.size === undefined ? null : item.size,
      timestamp: Date.now()
    });
    added++;
  }

  if (added > 0) {
    scheduleDetectedMediaPersist();
  }
  return added;
}

function getDetectedMediaForTab(tabId) {
  const tabMedia = detectedMediaByTab.get(tabId);
  if (!tabMedia) {
    return [];
  }

  const all = Array.from(tabMedia.values())
    .sort((a, b) => b.timestamp - a.timestamp)
    .filter(media => media.size === null || media.size === 0 || media.size > 1024);
  const images = all.filter(isImageMedia);
  const streams = all.filter(media => !isImageMedia(media));
  const manifestEntries = streams.filter(isManifestMedia);
  const segmentEntries = streams.filter(isSegmentMedia);

  if (manifestEntries.length > 0) {
    // Only stream fragments and trailers are consolidated. Images and GIFs are
    // independent assets even when the same page also contains a video manifest.
    return streams.filter(media =>
      !isSegmentMedia(media) &&
      (isManifestMedia(media) || !media.size || media.size >= 50 * 1024 * 1024)
    ).concat(images);
  }

  if (segmentEntries.length >= 3) {
    // No manifest was sniffed (tokenized/untyped playlist URL), but the
    // segment trail is unmistakable. Reconstruct: one synthetic entry that
    // downloads all segments in order and merges them into one file.
    const sorted = segmentEntries.slice().sort((a, b) =>
      segmentNumber(a.url) - segmentNumber(b.url) || a.url.localeCompare(b.url)
    );
    const totalBytes = sorted.reduce((sum, s) => sum + (s.size || 0), 0);
    const synthetic = {
      url: sorted[0].url,
      urls: sorted.map(s => s.url),
      synthetic: true,
      mimeType: 'video/mp2t',
      size: totalBytes > 0 ? totalBytes : null,
      label: `Reconstructed stream (${sorted.length} segments)`,
      timestamp: sorted[0].timestamp
    };
    return streams.filter(media => !isSegmentMedia(media)).concat([synthetic], images);
  }

  // No manifest and no segment trail: rank what is left by size, so the caller
  // reaches the full video before any DOM-scraped trailer, and drop obvious
  // preview assets once a real candidate is on the table.
  const bySize = streams.slice().sort((a, b) => (b.size || 0) - (a.size || 0));
  const hasRealCandidate = bySize.some(media => (media.size || 0) >= 5 * 1024 * 1024);
  const ranked = hasRealCandidate
    ? bySize.filter(media => !PREVIEW_URL_PATTERN.test(media.url))
    : bySize;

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
const PREVIEW_URL_PATTERN = /(preview|trailer|teaser|sample|promo|thumb|poster|sprite|heatmap|[._-]tr\d{2,4}(?![\d]))/i;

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
const SITE_ART_PATTERN = /(^|[/._-])(logos?|icons?|favicon|badges?|avatars?|banners?|placeholders?|sprites?|thumbs?|posters?|widgets?|emotes?|emojis?|stickers?|profilepics?|profiles?)([/_?.-]|$)/i;

// A size-variant name (`_small.jpg`) is deliberately absent above: `small-dog.jpg`
// is a real photo. Weight catches those instead, and also the GUID-named
// thumbnails that carry no name tell at all (`90D8C4D7-...jpg`). The gate runs where
// the existing size probe has already answered, so a light image is waved off
// before a single byte is written. Scans only: an image a person targeted keeps its
// bytes whatever they weigh.
const MIN_SCANNED_IMAGE_BYTES = 100 * 1024;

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
    .filter(m => !isSegmentMedia(m) && !PREVIEW_URL_PATTERN.test(m.url))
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

// Site auth: the logins a page is already using. Cookies ride along on fetches
// and yt-dlp jobs; Authorization headers and localStorage tokens cover SPAs that
// keep their session outside cookies. Stored per-origin, newest wins, capped.
const SITE_AUTH_MAX = 12;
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

async function captureSiteAuth(url) {
  try {
    const cookies = await chrome.cookies.getAll({ url });
    if (!cookies || cookies.length === 0) {
      return;
    }
    await saveSiteAuth(new URL(url).origin, {
      cookieHeader: cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ')
    });
  } catch (error) {
    console.warn('Site auth capture failed:', error.message);
  }
}

// Ported from Video Download Helper 10.7.1.2 (service/main.js): it attaches the
// headers it sniffed to the request with a declarativeNetRequest *session* rule
// rather than a dynamic one. Session rules live in their own store, so the ad/tracker
// blocklist refresh - which rewrites every dynamic rule id in this file - cannot
// wipe them, and they die with the browser session so a captured cookie cannot leak
// into the next one.
// chrome.downloads.download also accepts a headers member, but it wants an ARRAY of
// {name, value} pairs, not the object shape fetch accepts.
const FORBIDDEN_DOWNLOAD_HEADERS = /^(accept-encoding|access-control-request-headers|access-control-request-method|connection|content-length|dnt|expect|keep-alive|permissions-policy|te|trailer|transfer-encoding|upgrade|via|host)$/i;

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
        condition: { urlFilter: String(url).slice(0, 1000) }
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

async function authHeadersFor(url) {
  try {
    const entry = (await getSiteAuthMap())[new URL(url).origin];
    if (!entry) {
      return {};
    }
    const headers = {};
    if (entry.cookieHeader) {
      headers.Cookie = entry.cookieHeader;
    }
    if (entry.authHeader) {
      const name = entry.authHeader.slice(0, entry.authHeader.indexOf(':'));
      headers[name] = entry.authHeader.slice(name.length + 1).trim();
    }
    return headers;
  } catch (error) {
    return {};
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

async function startYtDlpDownload(urlOrUrls, playlist, force) {
  const requested = (Array.isArray(urlOrUrls) ? urlOrUrls : [urlOrUrls]).filter(Boolean);
  if (requested.length === 0) {
    throw new Error('no URL to download');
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
      progress: 100
    });
    safeSendMessage({
      action: 'downloadComplete',
      downloadId,
      files
    });
    return;
  }

  if (event.state === 'failed') {
    const message = event.error || 'yt-dlp failed';
    // yt-dlp has no extractor for every host, and on the ones it does not know
    // it says exactly "Unsupported URL" and stops. That is not a dead end: the
    // built-in engine can still fetch a link the page already exposed, so give
    // it one attempt before the failure stands.
    if (/Unsupported URL/i.test(message) && await fallbackToInternalEngine(downloadId)) {
      return;
    }
    await downloadEngine.storage.updateDownload(downloadId, {
      status: 'failed',
      errorMessage: message
    });
    safeSendMessage({ action: 'downloadFailed', downloadId, error: message });
  }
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
  for (const raw of candidates) {
    let target = raw;
    if (looksLikePageUrl(raw)) {
      const resolved = await resolvePageToMedia(raw).catch(() => null);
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
    const queuedId = await downloadEngine.addToQueue({
      url: target,
      filename: filenameFromUrl(target),
      title: record.filename || null,
      pageUrl: looksLikePageUrl(raw) ? raw : (record.pageUrl || null)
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
    return;
  }
  clearTimeout(pending.timer);
  nativePending.delete(message.requestId);
  pending.resolve(message);
}

function nativeRequest(message, timeoutMs = 30000) {
  // The Gecko/Tor build ships no host: yt-dlp and ffmpeg are OS processes that
  // would leave the circuit. Every call used to reach connectNative and fail
  // with "Attempt to postMessage on disconnected port", which read as a broken
  // install rather than a deliberate absence.
  if (isTorBuild()) {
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
        const timer = setTimeout(() => {
          nativePending.delete(requestId);
          reject(new Error(`Native host timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        nativePending.set(requestId, { resolve, reject, timer });
        try {
          port.postMessage({ ...message, requestId, torSocks });
        } catch (error) {
          clearTimeout(timer);
          nativePending.delete(requestId);
          reject(error);
        }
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
  const attempts = [
    ampVariants(pageUrl),
    RSS_FEED_PATHS.map(path => new URL(path, pageUrl).href),
    [`https://archive.ph/newest/${pageUrl}`],
    [async () => {
      const availability = await (await fetchWithTimeout(
        `https://archive.org/wayback/available?url=${encodeURIComponent(pageUrl)}`)).json();
      const snapshot = availability && availability.archived_snapshots
        && availability.archived_snapshots.closest;
      return snapshot ? snapshot.url : null;
    }]
  ];

  for (const group of attempts) {
    for (const attempt of group) {
      try {
        const target = typeof attempt === 'function' ? await attempt() : attempt;
        if (!target) {
          continue;
        }
        const response = await fetchWithTimeout(target, { headers: ARTICLE_HEADERS, timeoutMs: FETCH_PAGE_TIMEOUT_MS });
        if (!response.ok) {
          continue;
        }
        const isFeed = /rss|feed|wp-json/i.test(target);
        const article = isFeed
          ? extractRssItemText(await response.text(), pageUrl)
          : extractArticleText(await response.text(), target);
        if (article) {
          return { success: true, source: new URL(target).hostname, ...article };
        }
      } catch (error) {
        console.warn('Article fetch attempt failed:', error.message);
      }
    }
  }

  // Soft paywalls hide the rest of the DOM with CSS; the cookies captured on
  // scrape make the plain fetch see the server-rendered full text.
  try {
    const response = await fetchWithTimeout(pageUrl, {
      timeoutMs: FETCH_PAGE_TIMEOUT_MS,
      headers: { ...ARTICLE_HEADERS, ...(await authHeadersFor(pageUrl)) },
      credentials: 'include'
    });
    if (response.ok) {
      const html = await response.text();
      const article = extractArticleText(html, pageUrl);
      if (article) {
        return { success: true, source: new URL(pageUrl).hostname, ...article };
      }
      const embedded = extractEmbeddedJsonText(html, pageUrl);
      if (embedded) {
        return { success: true, source: `${new URL(pageUrl).hostname} (api)`, ...embedded };
      }
    }
  } catch (error) {
    console.warn('Direct article fetch failed:', error.message);
  }

  // Cookie-metered sites: zero the view counter and refetch.
  try {
    await resetMeterCookies(pageUrl);
    const response = await fetchWithTimeout(pageUrl, { headers: ARTICLE_HEADERS, timeoutMs: FETCH_PAGE_TIMEOUT_MS });
    if (response.ok) {
      const article = extractArticleText(await response.text(), pageUrl);
      if (article) {
        return { success: true, source: `${new URL(pageUrl).hostname} (meter reset)`, ...article };
      }
    }
  } catch (error) {
    console.warn('Meter-reset article fetch failed:', error.message);
  }

  // CDN bot variants often carry the untruncated page.
  try {
    const response = await fetchWithTimeout(pageUrl, {
      timeoutMs: FETCH_PAGE_TIMEOUT_MS,
      headers: { ...ARTICLE_HEADERS, 'User-Agent': BOT_USER_AGENT }
    });
    if (response.ok) {
      const article = extractArticleText(await response.text(), pageUrl);
      if (article) {
        return { success: true, source: `${new URL(pageUrl).hostname} (bot)`, ...article };
      }
    }
  } catch (error) {
    console.warn('Bot-UA article fetch failed:', error.message);
  }

  return { success: false, error: 'No full text found in AMP, feeds, archives, meter reset, bot UA, or the page itself' };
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
async function resolvePageToMedia(pageUrl) {
  const found = await videoScraper.scrapeVideoPage(pageUrl).catch(() => []);
  const media = found.filter(v => v.kind === 'media' && v.url);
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

const REDGIFS_API = 'https://api.redgifs.com';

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
  const watch = text.match(/redgifs\.com\/watch\/([A-Za-z0-9]+)/i);
  return watch ? watch[1] : null;
}

async function redGifsAuth() {
  if (redGifsToken && Date.now() < redGifsTokenExpiry) {
    return redGifsToken;
  }
  const response = await fetchWithTimeout(`${REDGIFS_API}/v2/auth/temporary`, {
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

async function redGifsMediaUrl(url) {
  const slug = redGifsSlug(url);
  if (!slug) {
    return null;
  }
  if (siteMediaCache.has(slug)) {
    return siteMediaCache.get(slug);
  }
  const token = await redGifsAuth();
  const response = await fetchWithTimeout(`${REDGIFS_API}/v2/gifs/${slug}`, {
    headers: { accept: 'application/json', authorization: `Bearer ${token}` }
  });
  if (!response.ok) {
    throw new Error(`gif lookup failed (${response.status})`);
  }
  const body = await response.json();
  const gif = (body && body.gif) || {};
  const sources = (gif.urls && (gif.urls.hd || gif.urls.sd || gif.urls.silent)) || null;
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
const REDGIFS_JSON_URL = /api\.redgifs\.com\/v2\/gifs\//i;

async function redGifsFileFor(url) {
  if (!url || !REDGIFS_JSON_URL.test(url)) {
    return url;
  }
  const direct = await redGifsMediaUrl(url).catch(() => null);
  logNativeEvent('redgifs-resolve', direct ? { from: url, to: direct } : { from: url, error: 'resolve failed' });
  return direct || url;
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
  const response = await fetchWithTimeout(`${REDGIFS_API}/v2/gifs/${slug}`, {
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

async function queueBestForTab(tabId, mediaInfo) {
  const settings = await chrome.storage.local.get('autoDownloadEnabled');
  if (settings.autoDownloadEnabled === false) {
    return null;
  }

  const candidates = getDetectedMediaForTab(tabId);
  const domUrl = mediaInfo && mediaInfo.detectedUrl;
  if (domUrl && !candidates.some(media => media.url === domUrl)) {
    // The DOM's own source still counts, even when the sniffer never saw it.
    candidates.push({ url: domUrl, size: null, mimeType: '' });
  }

  if (!seenAutoDownloadUrls.has(tabId)) {
    seenAutoDownloadUrls.set(tabId, new Set());
  }
  const seen = seenAutoDownloadUrls.get(tabId);

  // A page that keeps loading more media (infinite scrolling) re-runs this pick
  // every batch, and the overall best has usually been claimed already: each
  // burst must take the best candidate not queued yet, up to the per-tab cap.
  const unseen = candidates.filter((media) => {
    const candidateKey = normalizeMediaUrl(media.url);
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
  const key = normalizeMediaUrl(winner.url);
  seen.add(key);

  // Prefer the item/card's own label. If two different assets in this tab still
  // share it, the later one gets an asset suffix instead of a browser "(1)".
  const title = mediaInfo && (mediaInfo.itemTitle ||
    (mediaInfo.mediaCount === 1 ? mediaInfo.title : null)) || null;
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

  return downloadEngine.addToQueue({
    url: winner.url,
    urls: winner.urls || null,
    filename: filenameFromUrl(winner.url),
    title,
    uniqueSuffix,
    site: mediaInfo && mediaInfo.site,
    tags: mediaInfo && mediaInfo.tags,
    pageUrl: mediaInfo && mediaInfo.pageUrl,
    scan: true
  });
}

// Two background tabs get players running without creating a large burst of
// media requests or making the user manage a window full of cards.
const CARD_CRAWL_POOL_SIZE = 2;
// Slow scripts get eight seconds to load and six to expose media; polling at
// 300 ms catches lazy players promptly without constantly waking the worker.
const CARD_TAB_LOAD_TIMEOUT_MS = 8000;
const CARD_MEDIA_POLL_INTERVAL_MS = 300;
const CARD_MEDIA_POLL_TIMEOUT_MS = 6000;
// A little slack beyond load + poll covers the HTML fallback and queue writes.
const CARD_TAB_TIMEOUT_MS = 16000;
// Twenty cards share two tabs; two minutes bounds a pass while allowing normal
// per-card retries. Expiry cancels the job instead of leaving workers running.
const CARD_CRAWL_OVERALL_TIMEOUT_MS = 120000;
const CARD_TAB_LOAD_POLL_MS = 100;

const activeCardCrawls = new Map();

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

async function closeCardCrawlTab(job, tabState) {
  if (!tabState || tabState.tabId == null) {
    return;
  }
  tabState.stopped = true;
  if (!tabState.removal) {
    const tabId = tabState.tabId;
    tabState.removal = Promise.resolve()
      .then(() => chrome.tabs.remove(tabId))
      .catch(() => {})
      .finally(() => job.openTabs.delete(tabId));
  }
  await tabState.removal;
}

async function closeCardCrawlTabs(job) {
  await Promise.all(Array.from(job.openTabs.values(), tabState => closeCardCrawlTab(job, tabState)));
}

// Anchors the popup already read from the rendered page beat a static fetch:
// sites that need a click to draw their cards answer the fetch with a script
// shell and no hrefs at all. Empty supplied links fall back to the fetch, so
// the log keeps one event name and only the via field says which route ran.
async function collectCardCrawlLinks(pageUrl, max, suppliedLinks) {
  if (max === 0) {
    return [];
  }
  let rawLinks;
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
      throw new Error(`Could not read listing (HTTP ${response.status})`);
    }
    rawLinks = extractVideoPageLinks(await response.text(), pageUrl).map(link => link.url);
  }
  let page = null;
  try {
    page = new URL(pageUrl);
  } catch (error) {
    page = null;
  }
  const pageKey = normalizeMediaUrl(pageUrl) || pageUrl;
  const unique = new Map();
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
    if (!unique.has(key)) {
      unique.set(key, url);
    }
    if (unique.size >= max) {
      break;
    }
  }
  const selected = Array.from(unique.values());
  logNativeEvent('card-links', { pageUrl, via: useDom ? 'dom' : 'fetch', links: rawLinks.length, ...boundedSample(selected) });
  return selected;
}

async function waitForCardTabComplete(job, tabState) {
  const started = Date.now();
  while (Date.now() - started < CARD_TAB_LOAD_TIMEOUT_MS) {
    ensureCardCrawlActive(job, tabState);
    const tab = await chrome.tabs.get(tabState.tabId);
    if (tab && tab.status === 'complete') {
      return tab;
    }
    await cardCrawlDelay(CARD_TAB_LOAD_POLL_MS);
  }
  throw new Error('Card tab load timed out');
}

async function detectCardMedia(job, tabState) {
  const started = Date.now();
  // Returning on the first non-empty list was wrong: a card's preview is
  // sniffed within the first second, so the manifest arriving a moment later was
  // never seen and the preview got queued instead. Wait for a manifest or a
  // non-preview video; keep the previews only as the fallback.
  let previews = [];
  while (Date.now() - started < CARD_MEDIA_POLL_TIMEOUT_MS) {
    ensureCardCrawlActive(job, tabState);
    const media = getDetectedMediaForTab(tabState.tabId);
    if (media.length > 0) {
      const real = media.filter((item) =>
        item && item.url && (isManifestMedia(item) ||
          (!isImageMedia(item) && !PREVIEW_URL_PATTERN.test(item.url))));
      if (real.length > 0) {
        return media;
      }
      previews = media;
    }
    await cardCrawlDelay(CARD_MEDIA_POLL_INTERVAL_MS);
  }
  return previews;
}

async function queueCardMedia(job, tabState, media, pageUrl) {
  const videos = (media || []).filter(item => item && item.url && !isImageMedia(item));
  const hasRealVideo = videos.some(item => !PREVIEW_URL_PATTERN.test(item.url));
  const selected = hasRealVideo
    ? videos.filter(item => !PREVIEW_URL_PATTERN.test(item.url))
    : videos;
  let queued = 0;
  const ids = [];
  for (const item of selected) {
    ensureCardCrawlActive(job, tabState);
    const id = await downloadEngine.addToQueue({
      url: item.url,
      urls: item.urls || null,
      filename: item.filename || filenameFromUrl(item.url),
      title: item.itemTitle || item.title || item.pageTitle || null,
      site: item.site || deriveSiteName(pageUrl),
      tags: item.tags || null,
      pageUrl,
      scan: true
    });
    if (id) {
      ids.push(id);
      queued += 1;
    }
  }
  logNativeEvent('card-queued', {
    pageUrl,
    tab: tabState.tabId,
    candidates: selected.length,
    queued,
    rejected: selected.length - queued,
    ids,
    ...boundedSample(selected.map(item => item.url))
  });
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
      target: { tabId },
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

async function crawlCardInTab(job, url) {
  const tabState = { tabId: null, stopped: false, removal: null };
  const work = (async () => {
    ensureCardCrawlActive(job, tabState);
    const tab = await chrome.tabs.create({ url, active: false });
    tabState.tabId = tab.id;
    job.openTabs.set(tab.id, tabState);
    ensureCardCrawlActive(job, tabState);

    const loaded = await waitForCardTabComplete(job, tabState);
    ensureCardCrawlActive(job, tabState);
    const pageUrl = (loaded && loaded.url) || url;
    logNativeEvent('card-page', { pageUrl, requested: url, tab: tab.id });
    // Install the page-world alert stub before the wake message, not after: the
    // site's dialog is raised by the click inside wakeForSniff, so by the time
    // that round trip returns the tab is already parked on the dialog.
    const dialogs = await suppressPageDialogs(tab.id);
    ensureCardCrawlActive(job, tabState);
    // A content script that was never injected rejects sendMessage, which this
    // round trip used to discard; without the answer there is no way to tell a
    // page with no player from a page whose player nobody asked to start.
    const wake = await chrome.tabs.sendMessage(tab.id, { action: 'wakeForSniff' }).catch(() => null);
    logNativeEvent('card-wake', {
      pageUrl,
      tab: tab.id,
      answered: wake !== null && wake !== undefined,
      started: (wake && wake.started) || 0,
      dialogs
    });
    ensureCardCrawlActive(job, tabState);

    let media = await detectCardMedia(job, tabState);
    ensureCardCrawlActive(job, tabState);
    const sniffed = media.length;
    if (sniffed === 0) {
      const scraped = await videoScraper.scrapeVideoPage(pageUrl);
      media = scraped.filter(item => item.kind === 'media');
    }
    logNativeEvent('card-media', {
      pageUrl,
      tab: tab.id,
      sniffed,
      scraped: media.length - sniffed,
      ...boundedSample(media.map(item => item.url))
    });
    ensureCardCrawlActive(job, tabState);
    return queueCardMedia(job, tabState, media, pageUrl);
  })();

  const timed = cardCrawlTimeout(work, CARD_TAB_TIMEOUT_MS, 'Card tab timed out', () => {
    tabState.stopped = true;
  });
  const cancelled = job.cancellation.then(() => {
    throw new Error('Card crawl cancelled');
  });
  try {
    return await Promise.race([timed, cancelled]);
  } finally {
    tabState.stopped = true;
    await closeCardCrawlTab(job, tabState);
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
    while (!job.cancelled) {
      const index = next;
      next += 1;
      if (index >= links.length) {
        return;
      }
      try {
        const count = await crawlCardInTab(job, links[index]);
        job.queued += count;
      } catch (error) {
        if (!job.cancelled) {
          console.warn('Card tab crawl failed:', links[index], error.message);
          logNativeEvent('card-failed', { pageUrl: links[index], stage: 'card', error: error.message });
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

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'storageQuotaCheck') {
    // Nothing is attached to this promise, so a rejection here is an unhandled
    // rejection at worker level and the pass is simply lost.
    try {
      await downloadEngine.storage.checkStorageQuota();
      await memoryManager.checkMemoryUsage();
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
    await downloadEngine.initialize();
    await restoreDetectedMedia();

    const settings = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
    await chrome.storage.local.set({ ...DEFAULT_SETTINGS, ...settings });

    await adFilterEngine.syncWithSettings();

    chrome.alarms.create('storageQuotaCheck', { periodInMinutes: 5 });

    console.log('Ablierated Media Downloader initialized');
    // Which version is actually running was the fact that cost three rounds of arguing
    // in the field, and a console.log in a service worker nobody can read. The host log
    // survives the worker, so every later event line can be dated to a version.
    if (!isTorBuild()) {
      logNativeEvent('worker-start',
        `version ${chrome.runtime.getManifest().version} host reachable`);
    }
  } catch (error) {
    console.error('Initialization failed:', error);
  }
}

function handleMessage(request, sender, sendResponse) {
  const respond = (payload) => {
    try {
      sendResponse(payload);
    } catch (error) {
      // Port closed; safe to ignore.
    }
  };

  (async () => {
    switch (request.action) {
      case 'downloadProgress':
      case 'downloadComplete':
      case 'downloadFailed':
      case 'crawlCardsProgress':
        // Self-broadcasts from the download engine; already handled by UI listeners.
        respond({ success: true });
        break;

      case 'driveScroll': {
        // Scroll a tab a pass so its lazy items mount; the popup sends this to the
        // content script directly, this route exists for bulk over several tabs.
        const target = request.tabId || (sender && sender.tab && sender.tab.id);
        if (!target) {
          respond({ success: false, error: 'driveScroll needs a tab' });
          break;
        }
        try {
          respond(await chrome.tabs.sendMessage(target, { action: 'driveScroll' }) || { success: true });
        } catch (error) {
          respond({ success: false, error: error.message });
        }
        break;
      }

      case 'download': {
        const tabId = request.sender && request.sender.tab && request.sender.tab.id;
        const dlOpts = request.downloadOptions || {};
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
          const resolved = await resolvePageToMedia(dlOpts.url);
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
          junk: dedupeReport.junk || null
        });
        break;
      }

      case 'saveSiteTokens': {
        const origin = sender.tab && sender.tab.url
          ? new URL(sender.tab.url).origin
          : null;
        if (origin && request.tokens && typeof request.tokens === 'object') {
          await saveSiteAuth(origin, { tokens: request.tokens }).catch(() => {});
        }
        respond({ success: true });
        break;
      }

      case 'downloadInlineData': {
        const mediaInfo = request.mediaInfo || {};
        const url = typeof mediaInfo.url === 'string' ? mediaInfo.url : '';
        const filename = typeof mediaInfo.filename === 'string' ? mediaInfo.filename : '';
        if (!/^data:(?:image|video|audio)\/[a-z0-9][a-z0-9.+-]*;base64,/i.test(url) || url.length < 15000) {
          respond({ success: false, error: 'Not a supported inline media payload' });
          break;
        }
        if (!/^[a-z0-9_-]+\/[a-z0-9_-]+\.[a-z0-9]+$/i.test(filename)) {
          respond({ success: false, error: 'Invalid inline media filename' });
          break;
        }
        const settings = await chrome.storage.local.get('autoDownloadEnabled');
        if (settings.autoDownloadEnabled === false) {
          respond({ success: true, skipped: true });
          break;
        }
        const blob = await (await fetchWithTimeout(url, { timeoutMs: FETCH_CHUNK_TIMEOUT_MS })).blob();
        const hash = await hashBlob(blob);
        const existing = await findContentHash(hash);
        if (existing || contentHashesInFlight.has(hash)) {
          respond({
            success: true,
            skipped: true,
            reason: 'duplicate-content',
            savedPath: existing ? existing.savedPath : null
          });
          break;
        }
        contentHashesInFlight.add(hash);
        try {
          let outputFilename = filename;
          const title = sanitizeFilename(mediaInfo.title || '').replace(/[. ]+$/, '');
          if (title && title !== 'downloaded_media' && !GENERIC_FILENAME_PATTERN.test(title)) {
            const folder = filename.split('/')[0];
            const extension = filename.split('.').pop();
            outputFilename = `${folder}/${title} [${shortUrlHash(url).slice(0, 8)}].${extension}`;
          }
          const headerPairs = await downloadHeaderPairs(url, mediaInfo.pageUrl);
          const headerRuleId = await applyDownloadHeaders(url, headerPairs);
          try {
            if (headerPairs.length > 0) {
              await chrome.downloads.download({
                url,
                filename: outputFilename,
                saveAs: false,
                headers: headerPairs
              });
            } else {
              await chrome.downloads.download({ url, filename: outputFilename, saveAs: false });
            }
          } catch (error) {
            // A runtime that rejects the headers member still gets them from the
            // session rule; losing the member must not lose the file.
            await chrome.downloads.download({ url, filename: outputFilename, saveAs: false });
          }
          // The rule must outlive the call rather than the request: download() returns
          // before Chrome has issued the request, so clearing here could strip the
          // headers before they are ever sent. Session rules expire with the session.
          setTimeout(() => clearDownloadHeaders(headerRuleId), 15000);
          await rememberContentHash(hash, outputFilename, outputFilename);
          respond({ success: true });
        } finally {
          contentHashesInFlight.delete(hash);
        }
        break;
      }

      case 'mediaDetected': {
        const settings = await chrome.storage.local.get('autoDownloadEnabled');
        const tabId = request.sender && request.sender.tab && request.sender.tab.id;
        const detectedTabUrl = request.sender && request.sender.tab && request.sender.tab.url;
        if (detectedTabUrl) {
          captureSiteAuth(detectedTabUrl);
        }

        if (settings.autoDownloadEnabled === false) {
          console.log('Auto-download disabled; not queuing download');
          respond({ success: true, downloadId: null });
          break;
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
        break;
      }

      case 'testNativeHost':
      case 'nativeStatus': {
        if (isTorBuild()) {
          respond({
            success: false,
            torBuild: true,
            error: 'native tools disabled in this build (yt-dlp and ffmpeg would leave the Tor circuit)'
          });
          break;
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
        break;
      }

      case 'probeWithYtDlp': {
        if (!request.url) {
          respond({ success: false, error: 'probeWithYtDlp requires url' });
          break;
        }
        try {
          const { ytDlpCookiesBrowser } = await chrome.storage.local.get('ytDlpCookiesBrowser');
          const response = await nativeRequest({
            action: 'probe',
            url: request.url,
            playlist: request.playlist !== false,
            cookiesBrowser: ytDlpCookiesBrowser || null
          }, 120000);
          respond(response);
        } catch (error) {
          respond({ success: false, error: error.message });
        }
        break;
      }

      case 'downloadWithYtDlp': {
        if (!request.url) {
          respond({ success: false, error: 'downloadWithYtDlp requires url' });
          break;
        }
        try {
          const result = await startYtDlpDownload(request.url, request.playlist === true, request.force === true);
          respond(result);
        } catch (error) {
          respond({ success: false, error: error.message });
        }
        break;
      }

      case 'downloadRelatedWithYtDlp': {
        // Related videos are pages, not files: the page is read, its video links
        // are collected, and the whole list goes to yt-dlp as one job. On sites
        // like ThisVid only yt-dlp can reach the video behind the player, so this
        // is the difference between "every related video" and "every preview".
        if (!request.url) {
          respond({ success: false, error: 'downloadRelatedWithYtDlp requires url' });
          break;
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
            break;
          }

          const pageResponse = await fetchWithTimeout(request.url, { credentials: 'include', timeoutMs: FETCH_PAGE_TIMEOUT_MS });
          if (!pageResponse.ok) {
            throw new Error(`Could not read the page (HTTP ${pageResponse.status})`);
          }
          const links = extractVideoPageLinks(await pageResponse.text(), request.url).slice(0, limit);
          if (links.length === 0) {
            respond({ success: false, error: 'No related video pages found on this page' });
            break;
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
        break;
      }

      case 'cancelYtDlp': {
        try {
          let host;
          try {
            host = await nativeRequest({ action: 'cancel', jobId: request.jobId }, 15000);
          } catch (killError) {
            host = { success: false, error: killError.message };
          }
          // The row must clear either way: the process may already have ended,
          // the host may not remember the job, or the worker died with the tab.
          // Cancel is the user's intent, so drop the record once the kill is
          // attempted (the process itself is stopped before that).
          if (request.downloadId) {
            // Forget the dedup hints before the record is deleted, otherwise a
            // cancelled job's pages are skipped forever on the next retry.
            const record = (await downloadEngine.storage.getAllDownloads())
              .find(entry => entry && entry.id === request.downloadId);
            await downloadEngine.cancelDownload(request.downloadId);
            if (record) {
              for (const pageUrl of (record.urls && record.urls.length ? record.urls : [record.url])) {
                const key = normalizeMediaUrl(pageUrl);
                if (key) {
                  await forgetDownloadKey(key);
                }
              }
            }
          }
          respond(host);
        } catch (error) {
          respond({ success: false, error: error.message });
        }
        break;
      }

      case 'getHlsVariants': {
        if (!request.url || !/\.m3u8([?#]|$)/i.test(request.url)) {
          respond({ success: false, error: 'Not an HLS playlist URL' });
          break;
        }
        const variants = await parseHlsVariants(request.url);
        respond({ success: true, variants });
        break;
      }

      case 'logDiagnostic': {
        // The page knows whether it actually clicked something; the worker only sees
        // a number. content.js reports its own click through this edge and the worker
        // forwards it to the host log unchanged.
        logNativeEvent(request.event || 'diagnostic', request.detail || null);
        respond({ success: true });
        break;
      }

      case 'crawlCardsInTabs': {
        if (!request.url || !/^https?:/i.test(request.url)) {
          respond({ success: false, error: 'crawlCardsInTabs requires an HTTP(S) url' });
          break;
        }
        const numericMax = Number(request.max === undefined ? 20 : request.max);
        const max = Number.isFinite(numericMax)
          ? Math.max(0, Math.min(20, Math.floor(numericMax)))
          : 20;
        const job = {
          id: request.jobId || `cards-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          cancelled: false,
          openTabs: new Map(),
          done: 0,
          total: 0,
          queued: 0,
          finished: null
        };
        job.cancellation = new Promise(resolve => { job.resolveCancellation = resolve; });
        activeCardCrawls.set(job.id, job);
        const operation = (async () => {
          const links = await collectCardCrawlLinks(request.url, max, Array.isArray(request.links) ? request.links : null);
          ensureCardCrawlActive(job);
          job.total = links.length;
          reportCardCrawlProgress(job);
          await runCardCrawl(job, links);
        })();
        job.finished = cardCrawlTimeout(Promise.race([operation, job.cancellation]), CARD_CRAWL_OVERALL_TIMEOUT_MS,
          'Card crawl overall timeout', () => stopCardCrawl(job))
          .then(() => ({
            success: true,
            jobId: job.id,
            cancelled: job.cancelled,
            done: job.done,
            total: job.total,
            queued: job.queued
          }))
          .finally(async () => {
            stopCardCrawl(job);
            await closeCardCrawlTabs(job);
            activeCardCrawls.delete(job.id);
          });
        try {
          respond(await job.finished);
        } catch (error) {
          logNativeEvent('card-failed', { pageUrl: request.url, stage: 'listing', jobId: job.id, error: error.message });
          respond({ success: false, jobId: job.id, error: error.message });
        }
        break;
      }

      case 'cancelCrawlCardsInTabs': {
        const cancelled = await cancelCardCrawls(request.jobId || null);
        respond({ success: true, cancelled });
        break;
      }

      case 'scanLinks': {
        // One-level crawl of the current page: every linked video/gallery/
        // pagination URL it lists, scraped for its media. "Page 1, get them all."
        if (!request.url) {
          respond({ success: false, error: 'scanLinks requires url' });
          break;
        }
        try {
          const listing = isListingPageUrl(request.url);
          const maxLinks = Math.min(request.maxLinks || (listing ? 20 : 25), listing ? 20 : 50);
          const kinds = Array.isArray(request.kinds) && request.kinds.length > 0
            ? request.kinds
            : ['video', 'shorts', 'gallery', 'page'];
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
                links = videoScraper.findListingLinks(doc, request.url, kinds);
              }
            }
          } catch (error) {
            console.warn('Link listing fetch failed:', error.message);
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
              images: []
            };
            try {
              const scraped = await videoScraper.scrapeVideoPage(url);
              for (const item of scraped) {
                if (item.kind === 'media' && item.url) {
                  pageMedia.video_sources.push(item.url);
                }
              }
            } catch (error) {
              console.warn('In-extension scrape failed for', url, error.message);
            }
            if (useNative) {
              try {
                const article = await nativeRequest({
                  action: 'fetchArticle',
                  url,
                  mode: 'media',
                  cookieHeader: ((await getSiteAuthMap())[new URL(url).origin] || {}).cookieHeader || null
                }, 45000);
                if (article && article.success) {
                  pageMedia.hls_streams.push(...(article.hls_streams || []));
                  pageMedia.video_sources.push(...(article.video_sources || []));
                  pageMedia.images.push(...(article.images || []));
                }
              } catch (error) {
                console.warn('Link scan failed for', url, error.message);
                if (/native host|connect/i.test(error.message)) {
                  useNative = false;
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
          respond({ success: true, pages: media, scanned: media.length, linksFound: pages.length });
        } catch (error) {
          respond({ success: false, error: error.message });
        }
        break;
      }

      case 'toggleAdBlocking':
      case 'toggleTrackers': {
        const key = request.action === 'toggleAdBlocking' ? 'adBlockingEnabled' : 'trackersEnabled';
        await chrome.storage.local.set({ [key]: request.enabled });
        await adFilterEngine.syncWithSettings();
        respond({ success: true });
        break;
      }

      case 'toggleAutoMerge': {
        await chrome.storage.local.set({ autoMergeChunks: request.enabled });
        respond({ success: true });
        break;
      }

      case 'toggleMemoryOptimization': {
        await chrome.storage.local.set({ memoryOptimization: request.enabled });
        await memoryManager.checkMemoryUsage();
        respond({ success: true });
        break;
      }

      case 'toggleAutoDownload': {
        await chrome.storage.local.set({ autoDownloadEnabled: request.enabled });
        respond({ success: true });
        break;
      }

      case 'toggleAutoScrollFeeds': {
        await chrome.storage.local.set({ autoScrollFeeds: request.enabled });
        respond({ success: true });
        break;
      }

      case 'pauseDownload':
        await downloadEngine.pauseDownload(request.downloadId);
        respond({ success: true });
        break;

      case 'resumeDownload':
        await downloadEngine.resumeDownload(request.downloadId);
        respond({ success: true });
        break;

      case 'cancelDownload':
        await downloadEngine.cancelDownload(request.downloadId);
        respond({ success: true });
        break;

      case 'getLibraryDownloads': {
        // The Library tab is the full history, not the popup's short list,
        // so it reads straight from storage: every record, newest first.
        const all = await downloadEngine.storage.getAllDownloads();
        all.sort((a, b) => (b.startTime || 0) - (a.startTime || 0));
        respond({ success: true, downloads: all });
        break;
      }

      case 'openDownload': {
        // Open the finished file in the OS player via the browser's download entry,
        // located by the saved path we recorded at completion.
        const all = await downloadEngine.storage.getAllDownloads();
        const download = all.find(entry => entry.id === request.downloadId);
        if (!download) {
          respond({ success: false, error: 'Unknown download' });
          break;
        }
        const filename = download.savedPath || download.filename;
        const results = await new Promise(resolve =>
          chrome.downloads.search({ filename, limit: 1 }, resolve));
        if (results && results.length > 0) {
          chrome.downloads.open(results[0].id);
          respond({ success: true });
        } else {
          respond({ success: false, error: 'File not found in browser downloads' });
        }
        break;
      }

      case 'retryDownload': {
        // Re-queue a failed row from its own record. The dedup index still holds
        // the URL (forgetDownloadKey is only called on cancel), so the retry has
        // to force past it or addToQueue answers "already downloaded" with the id
        // of the dead record.
        const all = await downloadEngine.storage.getAllDownloads();
        const record = all.find(entry => entry.id === request.downloadId);
        if (!record) {
          respond({ success: false, error: 'Unknown download' });
          break;
        }
        if (!record.url && !(record.urls && record.urls.length > 0)) {
          respond({ success: false, error: 'This record has no URL left to retry' });
          break;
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
          break;
        }
        // The failed row would otherwise sit beside its own retry.
        await downloadEngine.deleteDownload(record.id).catch(() => {});
        respond({ success: true, downloadId: retried });
        break;
      }

      case 'removeDownload': {
        // Remove from the list and forget the dedup entries so it can be
        // re-downloaded. A batch is remembered under canonicalKey or under each of
        // its urls, so forgetting only record.url left every other page of that
        // batch marked as already downloaded.
        const all = await downloadEngine.storage.getAllDownloads();
        const download = all.find(entry => entry.id === request.downloadId);
        await downloadEngine.deleteDownload(request.downloadId);
        if (download) {
          const keys = download.canonicalKey
            ? [download.canonicalKey]
            : (download.urls && download.urls.length ? download.urls : [download.url]);
          for (const raw of keys) {
            const key = normalizeMediaUrl(raw) || raw;
            if (key) {
              await forgetDownloadKey(key);
            }
          }
        }
        respond({ success: true });
        break;
      }

      case 'getQueueStatus': {
        const status = await downloadEngine.getQueueStatus();
        respond({ success: true, status });
        break;
      }

      case 'getActiveDownloads': {
        // Self-heal: re-enqueue anything stalled as pending/downloading.
        await downloadEngine.recoverPendingDownloads();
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
          ['complete', 'failed', 'cancelled', 'skipped'].includes(download.status)).length;
        // The popup's tiles were counted from the capped list above, so "finished" could
        // never pass 8 and `skipped` rows appeared in no tile at all - a session that
        // waved off 21 duplicates read as "3 finished, 0 failed". The true totals travel
        // with the response so the tiles can be honest about the whole store.
        const statusCounts = {};
        for (const download of all) {
          statusCounts[download.status] = (statusCounts[download.status] || 0) + 1;
        }
        respond({ success: true, downloads: active.concat(finished), finishedCount, statusCounts });
        break;
      }

      case 'getStats': {
        const stats = await downloadEngine.storage.getStats();
        respond({ success: true, stats });
        break;
      }

      case 'clearStatistics': {
        // Reset counters only: getStats drops records created before statsResetAt,
        // so the library survives with its dedup index intact (wiping recentDownloads
        // here would re-download media whose records still block nothing else).
        await chrome.storage.local.set({ statsResetAt: Date.now() });
        respond({ success: true });
        break;
      }

      case 'clearFailedDownloads': {
        // Whole-history clear: the popup only ever renders its short list, so
        // its Clear Failed button could previously sweep just those rows.
        // Forget the dedup hints along the way, otherwise the failed pages
        // stay marked as downloaded and can never be retried.
        const all = await downloadEngine.storage.getAllDownloads();
        const failed = all.filter(record =>
          record && (record.status === 'failed' || record.status === 'cancelled'));
        for (const record of failed) {
          const keys = record.canonicalKey
            ? [record.canonicalKey]
            : (record.urls && record.urls.length ? record.urls : [record.url]);
          for (const raw of keys) {
            const key = normalizeMediaUrl(raw) || raw;
            if (key) {
              await forgetDownloadKey(key);
            }
          }
          await downloadEngine.cancelDownload(record.id);
        }
        respond({ success: true, count: failed.length });
        break;
      }

      case 'clearFinishedDownloads': {
        // Clear extension records and this extension's Chrome history entries.
        // erase() removes history only; no local file is deleted or changed.
        const all = await downloadEngine.storage.getAllDownloads();
        const finished = all.filter(record => record && [
          'complete', 'failed', 'cancelled', 'skipped'
        ].includes(record.status));
        let cleared = 0;
        for (const record of finished) {
          // One unreadable record must not abort the sweep: deleteDownload throws
          // when the record is already gone, and that used to leave the rest behind.
          try {
            if (record.status === 'failed' || record.status === 'cancelled') {
              const keys = record.canonicalKey
                ? [record.canonicalKey]
                : (record.urls && record.urls.length ? record.urls : [record.url]);
              for (const raw of keys) {
                const key = normalizeMediaUrl(raw) || raw;
                if (key) {
                  await forgetDownloadKey(key);
                }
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
        break;
      }

      case 'updateSettings': {
        // Coerce before persisting: a bad value that survives here would be loaded
        // verbatim by loadSettings on the next worker start.
        const stored = {};
        for (const [key, value] of Object.entries(request.settings || {})) {
          stored[key] = NUMERIC_SETTING_RANGES[key] ? coerceNumericSetting(value, key) : value;
        }
        await chrome.storage.local.set(stored);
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
        respond({ success: true });
        break;
      }

      case 'storageLocation': {
        await chrome.storage.local.set({ storageLocation: request.location });
        respond({ success: true });
        break;
      }

      case 'checkStorageQuota': {
        const result = await downloadEngine.storage.checkStorageQuota();
        respond({ success: true, result });
        break;
      }

      case 'ensureContentScript': {
        // A tab that was open before the extension reloaded has no content
        // script, so every tabs.sendMessage to it fails and the DOM half of a
        // scrape silently disappears. Inject on demand; content.js is written to
        // tolerate a second injection.
        if (request.tabId == null) {
          respond({ success: false, error: 'ensureContentScript requires tabId' });
          break;
        }
        try {
          // The shipped declaration runs content.js in every frame, so the repair has
          // to cover frames too — a player parked in an iframe stayed dead. One
          // inaccessible frame rejects the whole call, so fall back to the top frame
          // rather than losing the repair altogether.
          await chrome.scripting.executeScript({
            target: { tabId: request.tabId, allFrames: true },
            files: ['content.js']
          });
          respond({ success: true });
        } catch (frameError) {
          try {
            await chrome.scripting.executeScript({
              target: { tabId: request.tabId, allFrames: false },
              files: ['content.js']
            });
            respond({ success: true });
          } catch (error) {
            respond({ success: false, error: error.message });
          }
        }
        break;
      }

      case 'scrapeAllVideos': {
        const { urls } = request;
        if (urls && Array.isArray(urls) && urls.length > 0) {
          const scrapedVideos = await videoScraper.scrapeMultiplePages(urls, request.maxPages || 3);
          respond({ success: true, videos: scrapedVideos, count: scrapedVideos.length });
        } else {
          respond({ success: false, error: 'No URLs provided' });
        }
        break;
      }

      case 'scrapeAllTabs': {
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
          for (const allFrames of [true, false]) {
            try {
              await chrome.scripting.executeScript({
                target: { tabId: tab.id, allFrames },
                files: ['content.js']
              });
              return true;
            } catch {
              // Unreadable tab (chrome://, restricted frame); the next attempt or the
              // pass itself continues regardless.
            }
          }
          return false;
        };

        const scrapeOneTab = async (tab) => {
          captureSiteAuth(tab.url);
          // A listing page that nobody scrolled has no items in the DOM yet, so its
          // scrape returns nothing. Drive the lazy loader first, on listing-ish pages
          // only, where scrolling is what reveals the items.
          if (isListingPageUrl(tab.url)) {
            await chrome.tabs.sendMessage(tab.id, { action: 'driveScroll' }).catch(() => null);
          }
          // Durable first: the page's own resource history covers the case the sniffer
          // structurally cannot — a tab opened before the extension was installed, or
          // before the worker restarted, has nothing recorded no matter how healthy it
          // is. Cheap (one injection, no settle wait), so it runs for every tab.
          const harvested = await harvestTabHistory(tab.id);
          if (harvested > 0) {
            harvestedTabs++;
            harvestedItems += harvested;
          }
          // Only revive tabs the sniffer knows nothing about: a tab with media already
          // captured has a live script, and re-injecting 16 healthy tabs is wasted
          // work inside a 25 s budget.
          let injected = false;
          if (getDetectedMediaForTab(tab.id).length === 0 &&
            Date.now() - startedAt < budgetMs) {
            injected = await reviveTab(tab);
          }
          const scraped = await videoScraper.scrapeVideoPage(tab.url).catch(() => []);
          if (injected) {
            await new Promise(resolve => setTimeout(resolve, SNIFF_SETTLE_MS));
          }
          const sniffed = getDetectedMediaForTab(tab.id).map(media => ({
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
            const outcome = await scrapeOneTab(tab).catch(() => ({ items: [], injected: false }));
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
        const videos = [];
        for (const entry of results) {
          if (!entry) {
            continue;
          }
          const tab = entry.tab;
          const tabItems = entry.items;
          const tabMediaCount = tabItems.filter(item => item.kind === 'media').length;
          for (const item of tabItems) {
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
          tabs: scanned,
          openTabs: tabs.length,
          partial,
          harvestedTabs,
          harvestedItems,
          injectedTabs,
          emptyTabs
        });
        break;
      }

      case 'fetchArticle': {
        if (!request.url) {
          respond({ success: false, error: 'fetchArticle requires url' });
          break;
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
              cookieHeader: (siteEntry && siteEntry.cookieHeader) || null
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
        break;
      }

      case 'saveToRemote': {
        const { url, filename, remoteService, downloadId } = request;
        if (isTorBuild()) {
          respond({ success: false, error: 'Cloud uploads are disabled in the Tor build' });
          break;
        }
        if (!url || !remoteService) {
          respond({ success: false, error: 'Missing url or remoteService' });
          break;
        }

        let result;
        if (remoteService === 'onedrive') {
          result = await videoScraper.saveToOneDrive(url, filename);
        } else if (remoteService === 'google-drive') {
          result = await videoScraper.saveToGoogleDrive(url, filename);
        } else {
          respond({ success: false, error: 'Unknown storage service' });
          break;
        }

        respond({ success: result.success, ...result, originalUrl: url, filename });

        if (result.success && downloadId) {
          await downloadEngine.storage.updateDownload(downloadId, {
            remoteUrl: result.url,
            remoteService
          });
        }
        break;
      }

      case 'saveToOneDriveToken': {
        await chrome.storage.local.set({
          onedriveAccessToken: request.accessToken,
          onedriveEmail: request.email
        });
        respond({ success: true });
        break;
      }

      case 'saveToGoogleDriveToken': {
        await chrome.storage.local.set({
          googleDriveAccessToken: request.accessToken,
          googleDriveEmail: request.email
        });
        respond({ success: true });
        break;
      }

      case 'getRemoteStorageCredentials': {
        const credentials = await videoScraper.getRemoteStorageSettings();
        respond({ success: true, credentials });
        break;
      }

      case 'redGifsResolve': {
        // The clip lives behind the id; the API answers with the file. One action
        // for both the page's own gif and a listing's ids, so the popup never
        // has to know the API shape.
        try {
          const slug = redGifsSlug(request.slug ? `https://www.redgifs.com/watch/${request.slug}` : request.url);
          if (!slug) {
            respond({ success: false, error: 'no redgifs id in that url' });
            break;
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
        break;
      }

      case 'resolveTitle': {
        try {
          const slug = redGifsSlug(request.url);
          respond({ success: true, slug, title: slug ? await resolveSiteTitle(request.url) : null });
        } catch (error) {
          respond({ success: false, error: error.message });
        }
        break;
      }

      case 'getDetectedMedia': {        const media = getDetectedMediaForTab(request.tabId);
        respond({ success: true, media });
        break;
      }

      case 'getAllDetectedMedia': {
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
        break;
      }

      case 'initiateGoogleAuth': {
        if (isTorBuild()) {
          respond({ success: false, error: 'Cloud uploads are disabled in the Tor build' });
          break;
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
        break;
      }

      default:
        respond({ success: false, error: `Unknown action: ${request.action}` });
    }
  })().catch(error => {
    respond({ success: false, error: error.message });
  });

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
    // enough that the layout is detected instead of assumed.
    const twoByteForm = body[cursor] === 0 && body[cursor + 1] === 0 &&
      (body[cursor + 2] === 0 || body[cursor + 2] === 1) &&
      [0, 8, 16].includes(body[cursor + 3]);
    cursor += twoByteForm ? 2 : 1;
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
  const out = new Uint8Array(clean.length / 2);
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
      if (protectedEnd >= 16) {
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

initialize();

// MV3 workers keep module scope private, so nothing here is reachable from the
// DevTools console or over CDP. Mirror the parts worth inspecting onto `self`.
if (typeof self !== 'undefined') {
  self.__abl = {
    detectedMediaByTab,
    downloadEngine,
    handleMessage,
    queueBestForTab,
    getDetectedMediaForTab,
    normalizeMediaUrl,
    authHeadersFor,
    mediaHeadersFor
  };
}

