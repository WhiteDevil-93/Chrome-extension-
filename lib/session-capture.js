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

function sessionCookieRecord(cookie, targetUrl) {
  if (typeof scopedCookieRecord === 'function') {
    return scopedCookieRecord(cookie, '', targetUrl);
  }
  let domain = String(cookie.domain || '');
  if (!domain) {
    try { domain = new URL(targetUrl).hostname; } catch (error) { /* keep empty */ }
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
    const map = await getSiteAuthMap();
    const origin = new URL(url).origin;
    const exact = map[origin];
    let cookieEntry = exact;
    // Domain cookies are stored under the capture origin, not every subdomain.
    // Search scoped records when the exact origin has no matching cookie;
    // legacy headers and Authorization remain exact-origin only.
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
      // M-03: a colon-less value once produced a header whose name was the
      // whole string and an empty value. No colon, no header.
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
