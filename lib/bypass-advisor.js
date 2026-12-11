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

// Mirrors bypass.py's normalize_host: lowercase, no path/query/fragment, no
// userinfo, no port, no trailing dot, no leading www., IDN to punycode. One
// normalizer so a trailing dot cannot match in one lane and miss in another.
function normalizeBypassHost(raw) {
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
  // JS has no idna codec; the URL parser punycodes IDN hostnames for us, which
  // is the same encoding bypass.py's host.encode("idna") produces.
  try {
    const parsed = new URL('http://' + host);
    if (parsed.hostname) {
      host = parsed.hostname;
    }
  } catch (error) {
    // Unparseable: keep the literal, same as python's except-pass.
  }
  return host;
}

function hostFromBypassUrl(url) {
  try {
    return normalizeBypassHost(new URL(url).host);
  } catch (error) {
    return '';
  }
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