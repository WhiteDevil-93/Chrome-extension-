'use strict';

const {
  ChallengeBroker,
  challengeHeader,
  challengeHtml,
  validateChallengePayload
} = require('../lib/challenge-broker.js');

function response({ status = 200, headers = {}, text = '' } = {}) {
  const make = () => ({
    status,
    headers: new Headers(headers),
    body: { cancel: async () => {} },
    clone: () => make(),
    text: async () => text
  });
  return make();
}

const hls = '#EXTM3U\n#EXT-X-VERSION:6\n#EXTINF:6.0,\nhttps://cdn.test/segment.ts\n';
const page = `<html><head><title>Destination</title></head><body>${'real destination content '.repeat(100)}<video src="https://cdn.test/full.m3u8"></video></body></html>`;

function adapters(overrides = {}) {
  const sessions = new Map();
  return {
    sessions,
    normalFetch: overrides.normalFetch || (async () => response({ headers: { 'cf-mitigated': 'challenge', 'content-type': 'text/html' }, text: 'Just a moment...' })),
    sessionFetch: overrides.sessionFetch || (async () => response({ headers: { 'content-type': 'application/vnd.apple.mpegurl' }, text: hls })),
    openVisibleTab: overrides.openVisibleTab || (async (url, origin, tabId) => ({ tabId: tabId || 7, url, origin })),
    waitForDestination: overrides.waitForDestination || (async () => ({ ok: true })),
    getSession: overrides.getSession || (async origin => sessions.get(origin) || null),
    saveSession: overrides.saveSession || (async session => sessions.set(session.origin, session)),
    getCookies: overrides.getCookies || (async () => []),
    getUserAgent: overrides.getUserAgent || (() => 'Complete Browser UA/159.0'),
    getProxy: overrides.getProxy || (async () => 'socks5h://127.0.0.1:9055'),
    acquire: overrides.acquire || (async () => {}),
    release: overrides.release || (() => {}),
    now: overrides.now || (() => 1798500000000),
    timeoutMs: 1000
  };
}

test('cf-mitigated starts a visible-tab solve and validates the HLS retry', async () => {
  const fx = adapters();
  let opened = 0;
  let sessionReads = 0;
  fx.openVisibleTab = async (url, origin) => { opened += 1; return { tabId: 7, url, origin }; };
  fx.sessionFetch = async () => { sessionReads += 1; return response({ headers: { 'content-type': 'application/vnd.apple.mpegurl' }, text: hls }); };
  const broker = new ChallengeBroker(fx);
  const result = await broker.fetch('https://site.test/video/index.m3u8', {});
  expect(await result.text()).toBe(hls);
  expect(opened).toBe(1);
  expect(sessionReads).toBe(1);
  expect(fx.sessions.get('https://site.test').lastVerifiedAt).toBe(1798500000000);
  expect(fx.sessions.get('https://site.test').detection).toBe('cf-mitigated');
});

test('concurrent failures share one origin queue and one visible window', async () => {
  const fx = adapters();
  let created = 0;
  let updated = 0;
  fx.openVisibleTab = async (url, origin, tabId) => {
    if (tabId) { updated += 1; return { tabId, url, origin }; }
    created += 1;
    await new Promise(resolve => setTimeout(resolve, 20));
    return { tabId: 9, url, origin };
  };
  fx.waitForDestination = async () => {
    await new Promise(resolve => setTimeout(resolve, 20));
    return { ok: true };
  };
  fx.sessionFetch = async () => response({ headers: { 'content-type': 'text/html' }, text: page });
  const broker = new ChallengeBroker(fx);
  await Promise.all([
    broker.fetch('https://site.test/video/one', {}),
    broker.fetch('https://site.test/video/two', {})
  ]);
  expect(created).toBe(1);
  expect(updated).toBe(1);
});

test('HTML signature is a fallback and cf_clearance is not proof', async () => {
  const fx = adapters({
    normalFetch: async () => response({ status: 403, headers: { 'content-type': 'text/html' }, text: 'Just a moment... enable JavaScript and cookies' }),
    getSession: async () => ({ tabId: 5, url: 'https://site.test/video/index.m3u8', clearancePresent: true })
  });
  let waits = 0;
  let reads = 0;
  let opened = 0;
  fx.waitForDestination = async () => { waits += 1; return { ok: true }; };
  fx.openVisibleTab = async () => { opened += 1; return { tabId: 5, url: 'https://site.test/video/index.m3u8' }; };
  fx.sessionFetch = async () => {
    reads += 1;
    return reads === 1
      ? response({ headers: { 'content-type': 'text/html' }, text: 'Just a moment...' })
      : response({ headers: { 'content-type': 'application/vnd.apple.mpegurl' }, text: hls });
  };
  const broker = new ChallengeBroker(fx);
  const detection = await broker.detect('https://site.test/video/index.m3u8', await fx.normalFetch());
  expect(detection.reason).toBe('html-signature');
  expect(detection.challenge).toBe(true);
  const result = await broker.fetch('https://site.test/video/index.m3u8', {});
  expect(await result.text()).toBe(hls);
  expect(opened).toBe(0);
  expect(waits).toBe(2);
  expect(reads).toBe(2);
});

test('a known origin reuses its browser session before the worker fetch', async () => {
  const fx = adapters({
    getSession: async () => ({ tabId: 5, origin: 'https://site.test', url: 'https://site.test/video/index.m3u8' })
  });
  let normalReads = 0;
  let sessionReads = 0;
  fx.normalFetch = async () => { normalReads += 1; return response({ headers: { 'content-type': 'text/html' }, text: page }); };
  fx.sessionFetch = async () => { sessionReads += 1; return response({ headers: { 'content-type': 'application/vnd.apple.mpegurl' }, text: hls }); };
  const broker = new ChallengeBroker(fx);
  broker.rememberSession({ tabId: 5, origin: 'https://site.test', url: 'https://site.test/video/index.m3u8' });
  const result = await broker.fetch('https://site.test/video/index.m3u8', {});
  expect(await result.text()).toBe(hls);
  expect(normalReads).toBe(0);
  expect(sessionReads).toBe(1);
});

test('handoff exports fresh cookies, complete UA and identical proxy after validation', async () => {
  const fx = adapters({
    getSession: async () => ({ tabId: 5, url: 'https://site.test/video/index.m3u8' }),
    getCookies: async () => [
      { name: 'cf_clearance', value: 'fresh-clearance' },
      { name: 'session', value: 'fresh-session' }
    ]
  });
  const broker = new ChallengeBroker(fx);
  const handoff = await broker.exportSession('https://site.test', 'https://site.test/video/index.m3u8');
  expect(handoff.ok).toBe(true);
  expect(handoff.required).toBe(true);
  expect(handoff.userAgent).toBe('Complete Browser UA/159.0');
  expect(handoff.proxy).toBe('socks5h://127.0.0.1:9055');
  expect(handoff.cookieHeader).toBe('cf_clearance=fresh-clearance; session=fresh-session');
  expect(handoff.validatedAt).toBe(1798500000000);
});

test('failed handoff validation stays inside the browser lane', async () => {
  const fx = adapters({
    getSession: async () => ({ tabId: 5, url: 'https://site.test/video/index.m3u8' }),
    sessionFetch: async () => response({ headers: { 'content-type': 'text/html' }, text: 'Just a moment...' })
  });
  const broker = new ChallengeBroker(fx);
  const handoff = await broker.exportSession('https://site.test', 'https://site.test/video/index.m3u8');
  expect(handoff.ok).toBe(false);
  expect(handoff.required).toBe(true);
  expect(handoff.reason).toBe('challenge');
});

test('destination timeout is an external blocker, not a retry loop', async () => {
  const fx = adapters({ waitForDestination: async () => ({ ok: false, reason: 'timeout' }) });
  const broker = new ChallengeBroker(fx);
  await expect(broker.fetch('https://site.test/video/index.m3u8', {})).rejects.toThrow('destination was not validated');
});

test('payload validation rejects challenges, wrong manifests and thin HTML', () => {
  expect(challengeHeader(response({ headers: { 'cf-mitigated': 'challenge' } }))).toBe('challenge');
  expect(challengeHtml('Just a moment...')).toBe(true);
  expect(validateChallengePayload('https://cdn.test/index.m3u8', { text: hls, status: 200 }).ok).toBe(true);
  expect(validateChallengePayload('https://cdn.test/index.m3u8', { text: 'Just a moment...', status: 200 }).reason).toBe('challenge');
  expect(validateChallengePayload('https://cdn.test/index.mpd', { text: '<MPD></MPD>', status: 200 }).ok).toBe(true);
  expect(validateChallengePayload('https://cdn.test/index.mpd', { text: 'not dash', status: 200 }).reason).toBe('not-dash');
  expect(validateChallengePayload('https://site.test/page', { text: 'tiny', contentType: 'text/html', status: 200, hasVideo: false }).reason).toBe('thin-html');
});
