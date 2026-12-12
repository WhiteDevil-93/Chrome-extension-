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