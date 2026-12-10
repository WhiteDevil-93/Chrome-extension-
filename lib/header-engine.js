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

function hostFor(url) {
  try {
    return new URL(String(url || '')).hostname.toLowerCase() || null;
  } catch (error) {
    return null;
  }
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
  const key = String(host || '').trim().toLowerCase();
  if (!key || !refererPageUrl) {
    return null;
  }
  let pageHost = null;
  try {
    pageHost = new URL(refererPageUrl).hostname.toLowerCase();
  } catch (error) {
    return null;
  }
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
