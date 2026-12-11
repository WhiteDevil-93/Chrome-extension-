'use strict';

// The extension-side bypass intelligence must not drift from the host's:
// bypass.py lowercases and strips www. and trailing dots in normalize_host and
// classifies misses from the same marker lists, while the advisor here orders
// lanes on chrome.storage memory with the same TTL and demotion rule. These
// tests pin the mirror — the parity corpus is shared with
// native-host/test_bypass.py so a change on one side fails the other.

const {
  normalizeBypassHost,
  hostFromBypassUrl,
  classifyArticleMiss,
  LaneAdvisor,
  BYPASS_STATUS,
  BYPASS_LANE_ORDER,
  BYPASS_MEMORY_KEY,
  BYPASS_MEMORY_TTL_MS,
  BYPASS_DEMOTE_AFTER
} = require('../lib/bypass-advisor.js');

// Shared with native-host/test_bypass.py — keep the two lists identical.
// normalize_host takes a netloc/host string, not a full URL: bypass.py's
// host_of() splits the URL before calling it, so the corpus mirrors that.
const NORMALIZE_CORPUS = [
  ['WWW.Example.COM/path?x=1#frag', 'example.com'],
  ['Example.COM.', 'example.com'],
  ['user:pass@Example.com:8080', 'example.com'],
  ['[::1]:8080', '::1'],
  ['  Host.COM  ', 'host.com'],
  ['no-scheme.example.com/path', 'no-scheme.example.com'],
  ['www.www.example.com', 'www.example.com'],
  ['xn--caf-dma.com', 'xn--caf-dma.com'],
  ['', ''],
  [null, '']
];

function mockStore(initial) {
  const state = { data: { ...(initial || {}) } };
  return {
    state,
    async get(key) {
      return key in state.data ? { [key]: state.data[key] } : {};
    },
    async set(obj) {
      Object.assign(state.data, obj);
    }
  };
}

describe('normalizeBypassHost — parity with bypass.py normalize_host', () => {
  test.each(NORMALIZE_CORPUS)('%j normalises to %j', (input, expected) => {
    expect(normalizeBypassHost(input)).toBe(expected);
  });

  test('an IDN host punycodes like python idna', () => {
    expect(normalizeBypassHost('café.example/x')).toBe('xn--caf-dma.example');
    expect(hostFromBypassUrl('https://café.example/x')).toBe('xn--caf-dma.example');
  });

  test('hostFromBypassUrl reads the host of a full url', () => {
    expect(hostFromBypassUrl('https://Sub.Example.com.:443/a/b?c=1')).toBe('sub.example.com');
    expect(hostFromBypassUrl('https://www.Example.com./x')).toBe('example.com');
    expect(hostFromBypassUrl('not a url')).toBe('');
  });
});

describe('classifyArticleMiss — parity with bypass.py classify', () => {
  test('entitlement beats blocked and shell', () => {
    expect(classifyArticleMiss({
      status: 403,
      text: 'captcha check — hit subscribe to unlock this video'
    })).toBe(BYPASS_STATUS.entitlement);
  });

  test('blocked markers and status codes', () => {
    expect(classifyArticleMiss({ status: 403, text: '' })).toBe(BYPASS_STATUS.blocked);
    expect(classifyArticleMiss({ status: 429, text: '' })).toBe(BYPASS_STATUS.blocked);
    expect(classifyArticleMiss({ status: 200, text: 'Just a moment...' })).toBe(BYPASS_STATUS.blocked);
    expect(classifyArticleMiss({ status: 200, text: 'unusual traffic from your IP' })).toBe(BYPASS_STATUS.blocked);
  });

  test('a 200 shell with no player shape is no-extractor, not no-media', () => {
    expect(classifyArticleMiss({ status: 200, text: '<html><body>app</body></html>' }))
      .toBe(BYPASS_STATUS.noExtractor);
  });

  test('a shell that mentions a player shape is not the shell case', () => {
    expect(classifyArticleMiss({
      status: 200,
      text: '<html><body><video src="x"></video>' + 'x'.repeat(100) + '</body></html>'
    })).toBe('no-media');
  });

  test('a plain miss is no-media', () => {
    // A short 200 with no player shape IS the shell case by definition; no-media
    // needs a body long enough not to be an unrendered shell.
    expect(classifyArticleMiss({
      status: 200,
      text: 'x'.repeat(20001)
    })).toBe(BYPASS_STATUS.noMedia);
    expect(classifyArticleMiss({})).toBe(BYPASS_STATUS.noMedia);
  });
});

describe('LaneAdvisor — the host lane-memory semantics on chrome.storage', () => {
  const lanes = BYPASS_LANE_ORDER;

  test('empty memory keeps the historical order', async () => {
    const advisor = new LaneAdvisor(mockStore());
    expect(await advisor.order('example.com', lanes)).toEqual(lanes);
  });

  test('a proven lane rotates to the front', async () => {
    const store = mockStore();
    const advisor = new LaneAdvisor(store);
    await advisor.note('example.com', 'wayback', true);
    const order = await advisor.order('example.com', lanes);
    expect(order[0]).toBe('wayback');
    expect(order.slice(1)).toEqual(lanes.filter(l => l !== 'wayback'));
  });

  test('success resets the fail count', async () => {
    const store = mockStore();
    const advisor = new LaneAdvisor(store);
    for (let i = 0; i < BYPASS_DEMOTE_AFTER; i++) {
      await advisor.note('example.com', 'rss', false);
    }
    await advisor.note('example.com', 'rss', true);
    const order = await advisor.order('example.com', lanes);
    expect(order[0]).toBe('rss');
  });

  test(`a lane failing three times goes to the back`, async () => {
    const store = mockStore();
    const advisor = new LaneAdvisor(store);
    for (let i = 0; i < BYPASS_DEMOTE_AFTER; i++) {
      await advisor.note('example.com', 'archive-ph', false);
    }
    const order = await advisor.order('example.com', lanes);
    expect(order[order.length - 1]).toBe('archive-ph');
    expect(order.slice(0, -1)).toEqual(lanes.filter(l => l !== 'archive-ph'));
  });

  test('expired memory does not reorder', async () => {
    const stale = Date.now() - BYPASS_MEMORY_TTL_MS - 1000;
    const store = mockStore({
      [BYPASS_MEMORY_KEY]: {
        'example.com': { amp: { ok: 5, fail: 0, ts: stale } }
      }
    });
    const advisor = new LaneAdvisor(store);
    expect(await advisor.order('example.com', lanes)).toEqual(lanes);
  });

  test('lanes the caller does not run are ignored', async () => {
    const store = mockStore({
      [BYPASS_MEMORY_KEY]: {
        'example.com': { ghost: { ok: 9, fail: 0, ts: Date.now() } }
      }
    });
    const advisor = new LaneAdvisor(store);
    expect(await advisor.order('example.com', lanes)).toEqual(lanes);
  });

  test('a broken store degrades to the default order, never throws', async () => {
    const broken = {
      async get() { throw new Error('quota'); },
      async set() { throw new Error('quota'); }
    };
    const advisor = new LaneAdvisor(broken);
    await advisor.note('example.com', 'amp', true);
    expect(await advisor.order('example.com', lanes)).toEqual(lanes);
  });

  test('memory is namespaced per host', async () => {
    const store = mockStore();
    const advisor = new LaneAdvisor(store);
    await advisor.note('a.test', 'rss', true);
    expect((await advisor.order('a.test', lanes))[0]).toBe('rss');
    expect((await advisor.order('b.test', lanes))[0]).toBe('amp');
  });
});