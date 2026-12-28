// lib/msg-challenge.js -- browser adapters for the shared challenge broker.
//
// The extension's real tab is the first solver. A visible tab is opened once per
// origin and reused; polling never reloads or clicks randomly. Subsequent page,
// API and HLS requests use that tab's page lane when available, preserving its
// cookies, complete User-Agent and proxy/IP route. External handoff is exported
// only after the same session validates a real response.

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
        // A challenge is expected while Cloudflare's JavaScript works. Keep
        // polling the same document; never reload or click at random.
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
  // The tab closed or its page lane was rejected. The worker fetch shares the
  // same profile cookies and IP route; payload validation still decides success.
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
    // Storage can be unavailable during worker teardown; an empty hint set is
    // safe because exportSession still reads the store when explicitly asked.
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
