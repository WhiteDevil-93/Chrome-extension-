// lib/challenge-broker.js -- shared Cloudflare challenge detection and session broker.
//
// Transport impersonation is not clearance. The broker makes the normal request,
// detects `cf-mitigated: challenge` (HTML signatures only as fallback), solves once
// per origin in a real visible tab, and validates the destination payload before
// reuse. `cf_clearance` is recorded as a hint, never as proof. Per-origin queues
// prevent concurrent failures from opening duplicate windows; the acquire/release
// adapters can share the chase pool's global bound.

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

// Payload validation is deliberately independent of cookies. A clearance cookie
// can exist while the response is still a challenge, an error, or the wrong data.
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
    // Managed challenges can answer 200. Avoid reading large ordinary documents
    // when the response already declares itself too large to be a challenge page.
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
      // A clearance cookie may already exist. Challenge again through the same
      // browser instead of declaring success from the cookie's presence.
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
