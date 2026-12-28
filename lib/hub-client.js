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

async function hubEventTicket(session) {
  const send = typeof fetchWithTimeout === 'function' ? fetchWithTimeout : fetch;
  const response = await send(`${session.hubUrl}/events-ticket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${session.token}` }
  });
  // Older hubs have no ticket endpoint. Only their explicit missing-route
  // answer falls back to the legacy URL; auth and transport failures retry.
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
    // RT-MINT-AT-TURN: stage the row `paused` and mint it at hand-out, not at
    // click. A signed link that waits in the queue dies in the queue
    // (measured: median 11.3 min of wait, 485 dead rows over 5 min).
    body: JSON.stringify({ ...(downloadRoot ? { downloadRoot } : {}), jobId, items: [item], deferred: true })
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
function scopedCookieRecord(cookie, storeId, targetUrl) {
  let rawDomain = String(cookie.domain || '');
  if (!rawDomain && targetUrl) {
    try { rawDomain = new URL(targetUrl).hostname; } catch (error) { /* keep empty */ }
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
    // Media records are inserted first. A page cookie with the same name must
    // not overwrite the media credential in the legacy representation.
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
    // Keep the media host when no valid page URL is available.
  }

  // Merge both origins before answering. The old early return made the page
  // jar invisible whenever the media host had even one cookie.
  for (const target of targets) {
    try {
      addCookies(await getAll({ url: target }, firstPartyDomain), '', target);
    } catch (error) {
      // A missing partition must not hide cookies from another target/store.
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
            // Older Chrome and test sandboxes may not expose every store.
          }
        }
      }
    } catch (error) {
      // The flat cookie query above is the fallback when stores are unavailable.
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
  const cookieJar = await mediaCookieJarFor(downloadTask.url, downloadTask.pageUrl);
  if (cookieJar) {
    item.cookies = cookieJar.cookies;
    item.cookieRecords = cookieJar.records;
  }
  // RT-HUBHEADERS: the hub does its fetch OUTSIDE the browser, so every header the
  // browser would have attached is a header the hub must be told. The browser lane
  // already sends this exact set — session-capture.js:192 hands the download
  // `mediaHeadersFor(downloadTask.url, downloadTask.pageUrl)` — and the hub lane
  // sent none of it: items.headers is NULL in 656 of 656 live rows (measured
  // 2026-12-16), so the hub's own M-116 override (_browser_headers,
  // lane2_direct.py:951, and lane3_widepipe.py:200) has never had a sender.
  // Two concrete differences this closes: item.referer carries the raw page URL
  // with its query and fragment, while hotlinkHeadersFor sends `origin + pathname`
  // the way a browser sends a Referer (fragment stripped); and the browser adds
  // Origin for cross-origin media while the hub sent none. Plus whatever
  // session-capture auth the host needs. Guarded like currentTorSocks above: the
  // function lives in header-engine.js, which the jest harness does not load, and
  // a missing header set must never cost a download.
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
  const downloadRoot = downloadTask.smartDirectory || (folder && folder.mode === 'subdir'
    ? folder.sub
    : await hubDownloadRoot(downloadTask.absoluteTarget || (folder && folder.absolute) || null));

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

// --- crawl-ahead: how much work is already waiting -------------------------
// The media URLs this site hands out are good for about six minutes: 36 hub rows
// died as http-410 with bytesDone 0 and an item lifetime of min 5.2 / median 6.3
// / p90 6.8 / max 7.1 min (measured 2026-12-14). A crawl-ahead pass handed the
// hub a whole listing at once — 61 rows sat `queued` while four workers drained —
// so the crawler manufactured the expiry it then blamed the hub for. "Is there
// room?" can only be answered from the hub's own rows, and it must count the rows
// that are not finished, not merely the rows downloading this second.
const HUB_ACTIVE_STATUSES = new Set(['queued', 'connecting', 'downloading', 'resuming']);
const HUB_BACKLOG_FETCH_TIMEOUT_MS = 8000;

// Pure so the counting rule is testable without a hub: a body that is not a list
// is a stranger answering on the port, which is the failure this file already
// refuses to swallow.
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

// Number of unfinished hub rows, or null when the hub is not paired (no
// session). Throws when paired but wrong, so the caller can count real failures
// instead of reading an outage as "empty queue" and queueing open-loop.
async function hubQueueBacklog(settings) {
  const cfg = settings || {};
  // An unpaired extension has nothing to ask, and asking would start a pairing
  // round trip on a cold path. Null means "do not gate", never "the queue is
  // empty" — reading an outage as an empty queue is how a throttle turns into a
  // flood.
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
  // RT-SUMMARY: the gate needs ONE number and it was buying it with the whole
  // table. Measured on the live hub at 742 rows, /api/jobs cost 1.5-2.1 s and
  // 546 KB per read inside an 8 s budget; /api/summary answers the same count
  // with a SQL COUNT in ~9 ms and a few hundred bytes. One signal covers both
  // reads, so a slow hub cannot double the gate's budget.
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
      // A 200 that does not carry the number is a stranger on the port, and a
      // stranger must never read as "the queue is empty".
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
  // A hub older than /api/summary: count the rows the way this gate always did.
  const response = await fetch(`${session.hubUrl}/api/jobs`, {
    headers, cache: 'no-store', signal
  });
  if (!response.ok) {
    // A 401 means the hub rotated its secret under us: the cached session is the
    // stale thing, so drop it and let the next call re-pair.
    if (response.status === 401) {
      forgetHubSession();
    }
    throw new Error(`hub backlog: HTTP ${response.status}`);
  }
  return hubActiveBacklog(await response.json());
}

// The gate's two decisions, cut out of the service worker so they are testable
// and so the numbers the operator reads mean what the labels say.
//
// One read of the books answers exactly one question for the card waiting on it:
// is there a slot, must it hold, or has holding stopped being cheaper than
// letting the hub 410 the row.
function hubGateDecision(depth, maxDepth, waitedMs, maxWaitMs) {
  if (!(depth >= maxDepth)) {
    return 'go';
  }
  if (waitedMs >= maxWaitMs) {
    return 'gave-up';
  }
  return 'wait';
}

// The gate record. One shape, built here, read by the popup and the JSONL row.
function hubGateRecord() {
  return { checks: 0, polls: 0, waits: 0, ms: 0, peak: 0, gaveUp: 0, lastDepth: null, cap: null };
}

// Fold one completed gate check into the record. `waits` counts CHECKS THAT
// DEFERRED, not checks that asked: every check costs at least one HTTP read, so
// any accounting driven by elapsed time reports a wait for every card and the
// operator reads throttling where there was only a round trip. Live proof
// descend-2 (2026-12-14) showed gateWaits 12 of 12 checks against gatePeak 0 —
// an empty queue that held nothing.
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


// RT-MINT-AT-TURN — the mint half of the deferred enqueue.
//
// A row enqueued `deferred` is staged `paused`: a URL-shaped hole the pool must
// not touch until a working link exists. The page mints (its player re-signs the
// media), so minting is: ask the hub for work (`/next`), make sure a tab is on
// that media path, watch the wire for the URL to come back, hand it to `/remint`.
// Matching is host+path because the signature lives in the query and always
// differs. A missed mint releases the original URL instead of leaving the row
// paused forever; the hub can download it or expire it and request a fresh mint.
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
  // The source page can mint a fresh media URL; a media referer usually just
  // points back at the stale signed URL. Keep this precedence in one place.
  return item.pageUrl || item.referer || item.url;
}

async function hubMintOne(session, item, state = {}) {
  const key = mintPathKey(item.url);
  if (!key) return false;
  let hostname = '';
  try { hostname = new URL(item.url).hostname; } catch { /* keep the key fallback */ }
  if (hostname.endsWith('.onion')) {
    // The hub already has a Tor route. Do not make a browser resolve .onion:
    // regular Chrome has no proxy and the mint tab would fail with DNS errors.
    // A missed mint must not release the old signed URL; use the source page.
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
  // Reuse the pass's mint tab instead of creating one tab per item. The tab is
  // closed by hubMintPass when this pass created it.
  if (!tab && state.tab) tab = state.tab;
  if (!tab && chrome.tabs && typeof chrome.tabs.create === 'function') {
    // Start blank: the response can arrive before mintWait is registered if
    // we navigate directly to the media URL. Register first, then navigate.
    tab = await chrome.tabs.create({ url: 'about:blank', active: false })
      .catch(() => null);
    if (tab && tab.id != null) {
      state.tab = tab;
      state.created = true;
    }
  }
  // No browser tab is available: fall back to the source page, not the old
  // signed media URL. The hub will scrape that page at download start.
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
  // A missed mint must not release the old signed URL. Fall back to the source
  // page; the hub mints the media URL immediately before fetching.
  const fallback = mintFallbackUrl(item);
  const response = await hubRemint(session, item.itemId, fresh || fallback);
  return Boolean(response && response.ok);
}

let hubMintBusy = false;

async function hubMintPass() {
  if (hubMintBusy) return;
  const settings = await chrome.storage.local.get(['useHub', 'hubUrl', 'hubToken']);
  // RT-MINTSELFHEAL: the gate used to require a stored hubUrl, so wiped
  // storage (an extension reload) ended every mint pass silently before
  // hubSession's candidate-port discovery could run — the one path that
  // re-finds a moved hub and re-saves its URL. hubSession falls back to
  // HUB_DEFAULT_URL and probes the candidate ports on its own; the gate only
  // ever blocked the heal.
  if (!settings.useHub) return;
  const session = await hubSession(settings);
  if (!session) {
    // A dead hub is a fact the operator should see, not silence: the pass
    // runs every 30 s, so one warn per pass is the whole cost.
    const why = hubFailureSummary();
    if (why) console.warn('Hub mint pass: no hub answered —', why);
    return;
  }
  const send = typeof fetchWithTimeout === 'function' ? fetchWithTimeout : fetch;
  hubMintBusy = true;
  const mintState = { tab: null, created: false };
  try {
    // /next filters by route: `chrome` excludes .onion URLs, while `tor`
    // selects them. Ask both or onion jobs remain paused forever.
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
      try { await chrome.tabs.remove(mintState.tab.id); } catch (error) { /* already closed */ }
    }
    hubMintBusy = false;
  }
}

/* exported hubSession, hubTokenFromPair, forgetHubSession, hubConnectEvents, hubMintPass, mintMatch,
   hubCloseEvents, hubEnqueue, hubQueueBacklog, hubActiveBacklog,
   hubGateDecision, hubGateRecord, hubGateAccount,
   HUB_ACTIVE_STATUSES, hubLinkPeek, hubFailureSummary, HUB_DEFAULT_URL */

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
