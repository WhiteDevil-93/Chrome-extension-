'use strict';

// The hub port is shared ground: a stranger's server, an SPA, or a WSL relay can
// answer on it and return 200 text/html for every path. The client must not read
// that as a hub. These assertions pin the three things that were missing when a
// text/html EventSource was opened and every /enqueue came back 404:
//   1. only a responder that completes the nonce handshake and passes an
//      authenticated /health counts as a hub,
//   2. the real hub is found on another port and that port is remembered,
//   3. the token is actually sent (header for /enqueue, ?token= for the stream).

const TOKEN = 'hub-test-token';

function makeChrome(initial) {
  const store = { ...initial };
  return {
    store,
    storage: {
      local: {
        get: async (keys) => {
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const key of list) {
            if (key in store) out[key] = store[key];
          }
          return out;
        },
        set: async (values) => {
          Object.assign(store, values);
        },
        remove: async (key) => {
          delete store[key];
        }
      }
    }
  };
}

// A plain web app: HTML for everything, exactly what broke the stream.
function htmlResponder() {
  return {
    status: 200,
    ok: true,
    headers: { get: () => 'text/html; charset=utf-8' },
    json: async () => {
      throw new SyntaxError('Unexpected token <');
    }
  };
}

function jsonResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => 'application/json' },
    json: async () => body
  };
}

function hubHandler(calls) {
  return async (url, init = {}) => {
    const parsed = new URL(url);
    calls.push({ path: `${parsed.pathname}${parsed.search}`, init });
    const authorization = (init.headers && init.headers.Authorization)
      || new URLSearchParams(parsed.search).get('token');

    if (parsed.pathname === '/pair') {
      const nonce = parsed.searchParams.get('nonce');
      if (nonce !== 'good-nonce') {
        // M-09: a bad nonce is not an invitation; the hub no longer echoes the
        // current one back to the caller.
        return jsonResponse(403, { error: 'unauthorized', code: 'bad-nonce' });
      }
      return jsonResponse(200, { token: TOKEN, port: Number(parsed.port) });
    }
    if (parsed.pathname === '/health') {
      if (authorization !== `Bearer ${TOKEN}`) {
        return jsonResponse(403, { error: 'unauthorized', code: 'bad-token' });
      }
      return jsonResponse(200, { status: 'ok', version: '0.1.0' });
    }
    if (parsed.pathname === '/enqueue') {
      if (authorization !== `Bearer ${TOKEN}`) {
        return jsonResponse(403, { error: 'unauthorized', code: 'bad-token' });
      }
      const body = JSON.parse(init.body);
      return jsonResponse(200, { jobId: body.jobId, status: 'accepted', duplicate: false, items: body.items });
    }
    if (parsed.pathname === '/cancel') {
      if (authorization !== `Bearer ${TOKEN}`) {
        return jsonResponse(403, { error: 'unauthorized', code: 'bad-token' });
      }
      const body = JSON.parse(init.body);
      if (!body.itemId) {
        return jsonResponse(400, { error: 'bad-request', code: 'cancel-missing-item' });
      }
      return jsonResponse(200, { itemId: body.itemId, status: 'cancelled' });
    }
    return jsonResponse(404, { detail: 'Not Found' });
  };
}

function loadClient() {
  jest.resetModules();
  return require('../lib/hub-client.js');
}

describe('hub client refuses a stranger on the hub port', () => {
  afterEach(() => {
    delete global.fetch;
    delete global.chrome;
    delete global.EventSource;
  });

  test('a text/html responder is not a session and never reaches /enqueue', async () => {
    const calls = [];
    global.chrome = makeChrome({});
    global.fetch = async (url) => {
      calls.push({ url: String(url) });
      return htmlResponder();
    };

    const { hubSession, hubEnqueue } = loadClient();
    const settings = { useHub: true, hubUrl: 'http://127.0.0.1:18821' };

    await expect(hubSession(settings)).resolves.toBeNull();
    await expect(hubEnqueue({ id: '1', url: 'https://example.test/a.jpg' })).resolves.toBeNull();
    expect(calls.every((call) => !String(call.url).includes('/enqueue'))).toBe(true);
  });

  test('a remembered port belonging to a stranger is replaced by the real hub', async () => {
    const calls = [];
    const hub = hubHandler(calls);
    global.chrome = makeChrome({ hubNonce: 'good-nonce' });
    global.fetch = async (url, init) => {
      const parsed = new URL(url);
      // 18789 is a web app on this machine; the hub is on 18821.
      if (parsed.port === '18789') {
        calls.push({ path: `${parsed.pathname}${parsed.search}`, init });
        return htmlResponder();
      }
      if (parsed.port === '18821') {
        return hub(url, init);
      }
      throw new Error(`connect ECONNREFUSED ${parsed.port}`);
    };

    const { hubSession } = loadClient();
    const session = await hubSession({ useHub: true, hubUrl: 'http://127.0.0.1:18789' });

    expect(session).not.toBeNull();
    expect(session.hubUrl).toBe('http://127.0.0.1:18821');
    expect(session.token).toBe(TOKEN);
    // The move is recorded so the next worker lifetime does not probe again.
    expect(global.chrome.store.hubUrl).toBe('http://127.0.0.1:18821');
    expect(global.chrome.store.hubToken).toBe(TOKEN);
  });
});

describe('mint pass self-heals a moved or wiped hub', () => {
  afterEach(() => {
    delete global.fetch;
    delete global.chrome;
    delete global.EventSource;
  });

  // RT-MINTSELFHEAL: an extension reload wiped chrome.storage.local, so
  // useHub survived but hubUrl and hubToken did not. The mint pass used to
  // gate on a stored hubUrl and return silently — the candidate-port
  // discovery inside hubSession, the one path that re-finds a moved hub,
  // never ran. The falsifier: wiped storage, hub on a candidate port, and
  // the pass must reach /next and re-save the URL it answered on.
  test('wiped storage: the pass finds the hub on a candidate port and re-saves it', async () => {
    const calls = [];
    global.chrome = makeChrome({ useHub: true }); // hubUrl/hubToken wiped
    global.fetch = async (url) => {
      const parsed = new URL(url);
      calls.push({ url: String(url), path: parsed.pathname });
      if (parsed.port !== '18821') {
        throw new Error(`connect ECONNREFUSED ${parsed.port}`);
      }
      // A hub that has paired this origin before hands back a token with no
      // nonce — the wiped-storage case.
      if (parsed.pathname === '/pair') return jsonResponse(200, { token: TOKEN });
      if (parsed.pathname === '/health') return jsonResponse(200, { status: 'ok', version: '0.1.0' });
      if (parsed.pathname === '/next') return jsonResponse(200, { items: [] });
      return jsonResponse(404, { detail: 'Not Found' });
    };

    const { hubMintPass } = loadClient();
    await hubMintPass();

    const next = calls.find((call) => call.path === '/next');
    expect(next).toBeDefined();
    expect(next.url).toContain('18821');
    expect(global.chrome.store.hubUrl).toBe('http://127.0.0.1:18821');
    expect(global.chrome.store.hubToken).toBe(TOKEN);
  });

  test('a dead hub is named, not silent', async () => {
    global.chrome = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18789' });
    global.fetch = async () => {
      throw new Error('connect ECONNREFUSED');
    };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const { hubMintPass, hubFailureSummary } = loadClient();
    await hubMintPass();

    expect(warn).toHaveBeenCalled();
    expect(hubFailureSummary()).toContain('18789');
    warn.mockRestore();
  });
});

describe('mint pass includes the Tor route', () => {
  afterEach(() => {
    delete global.fetch;
    delete global.chrome;
    delete global.EventSource;
  });

  test('onion items are requested and reminted', async () => {
    const calls = [];
    global.chrome = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821', hubToken: TOKEN });
    global.chrome.tabs = {
      query: async () => [],
      create: async () => { throw new Error('onion must not open a tab'); },
      update: async (id, { url }) => {
        mintMatch(id, url);
        return { id, url };
      }
    };
    global.fetch = async (url, init = {}) => {
      const parsed = new URL(url);
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ path: parsed.pathname, body });
      if (parsed.pathname === '/health') return jsonResponse(200, { status: 'ok' });
      if (parsed.pathname === '/next') {
        if (body.browser === 'tor') {
          return jsonResponse(200, { items: [{
            itemId: 'item-onion',
            url: 'http://abc.onion/previews/x',
            referer: 'http://abc.onion/previews/x'
          }] });
        }
        return jsonResponse(200, { items: [] });
      }
      if (parsed.pathname === '/remint') return jsonResponse(200, { released: true });
      return jsonResponse(404, {});
    };

    const { hubMintPass, mintMatch } = loadClient();
    await hubMintPass();

    expect(calls.filter(call => call.path === '/next').map(call => call.body.browser))
      .toEqual(['chrome', 'tor']);
    const remint = calls.find(call => call.path === '/remint');
    expect(remint).toBeDefined();
    expect(remint.body.itemId).toBe('item-onion');
  });
});

describe('mint pass releases missed links and reuses its tab', () => {
  afterEach(() => {
    delete global.fetch;
    delete global.chrome;
    delete global.EventSource;
  });

  test('a missed mint falls back to the source page and closes the created tab', async () => {
    const calls = [];
    const updates = [];
    let created = 0;
    let removed = 0;
    global.chrome = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821', hubToken: TOKEN });
    global.chrome.tabs = {
      query: async () => [],
      create: async () => { created++; return { id: 42, url: 'about:blank' }; },
      update: async (id, { url }) => { updates.push({ id, url }); return { id, url }; },
      remove: async (id) => { removed++; return { id }; }
    };
    global.fetch = async (url, init = {}) => {
      const parsed = new URL(url);
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ path: parsed.pathname, body });
      if (parsed.pathname === '/health') return jsonResponse(200, { status: 'ok' });
      if (parsed.pathname === '/next') {
        if (body.browser === 'chrome') return jsonResponse(200, { items: [
          { itemId: 'item-a', url: 'https://cdn.test/a.mp4', referer: 'https://site.test/a' },
          { itemId: 'item-b', url: 'https://cdn.test/b.mp4', referer: 'https://site.test/b' }
        ] });
        return jsonResponse(200, { items: [] });
      }
      if (parsed.pathname === '/remint') return jsonResponse(200, { released: true });
      return jsonResponse(404, {});
    };
    const originalSetTimeout = global.setTimeout;
    global.setTimeout = (fn) => { if (typeof fn === 'function') fn(); return 1; };
    try {
      const { hubMintPass } = loadClient();
      await hubMintPass();
    } finally {
      global.setTimeout = originalSetTimeout;
    }

    expect(created).toBe(1);
    expect(removed).toBe(1);
    expect(updates.map(update => update.id)).toEqual([42, 42]);
    const remints = calls.filter(call => call.path === '/remint');
    expect(remints.map(call => call.body.url)).toEqual([
      'https://site.test/a', 'https://site.test/b'
    ]);
  });
});

describe('hub client authenticates both lanes', () => {
  afterEach(() => {
    delete global.fetch;
    delete global.chrome;
    delete global.EventSource;
    delete globalThis.isOnionUrl;
    delete globalThis.currentTorSocks;
    delete globalThis.mediaHeadersFor;
  });

  test('/enqueue carries the bearer token and returns the accepted job', async () => {
    const calls = [];
    const hub = hubHandler(calls);
    global.chrome = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821', hubNonce: 'good-nonce' });
    global.fetch = hub;

    const { hubEnqueue } = loadClient();
    const result = await hubEnqueue({
      id: 'abc',
      url: 'https://cdn.example.test/clip.mp4',
      urls: ['https://cdn.example.test/clip.mp4'],
      filename: 'clip.mp4',
      pageUrl: 'https://example.test/page'
    });

    expect(result).not.toBeNull();
    expect(result.status).toBe('accepted');
    expect(result.items[0].itemId).toBe('item-abc');

    const enqueue = calls.find((call) => call.path.startsWith('/enqueue'));
    expect(enqueue).toBeDefined();
    expect(enqueue.init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(enqueue.init.body).items[0].laneTag).toBe('server-safe');
  });

  test('smart directory is sent as the hub downloadRoot', async () => {
    const calls = [];
    global.chrome = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821', hubToken: TOKEN });
    global.fetch = hubHandler(calls);
    const { hubEnqueue } = loadClient();
    await hubEnqueue({
      id: 'smart', url: 'https://cdn.test/v.mp4', filename: 'gays/clip.mp4',
      title: 'My Clip', smartDirectory: 'gays'
    });
    const enqueue = calls.find(call => call.path.startsWith('/enqueue'));
    expect(JSON.parse(enqueue.init.body).downloadRoot).toBe('gays');
  });

  test('the media host\'s cookies ride along, so a signed CDN can answer', async () => {
    const calls = [];
    const hub = hubHandler(calls);
    const chromeStub = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821', hubNonce: 'good-nonce' });
    const asked = [];
    chromeStub.cookies = {
      getAll: async (query) => {
        asked.push(query.url);
        return [
          { name: 'CloudFront-Key-Pair-Id', value: 'K2' },
          { name: 'CloudFront-Signature', value: 'sig' }
        ];
      }
    };
    global.chrome = chromeStub;
    global.fetch = hub;

    const { hubEnqueue } = loadClient();
    await hubEnqueue({
      id: 'c1',
      url: 'https://videos2.sex.com/1045825/video.m3u8',
      filename: 'video.m3u8',
      pageUrl: 'https://www.sex.com/en/videos/1045825'
    });

    expect(asked).toEqual([
      'https://videos2.sex.com/1045825/video.m3u8',
      'https://www.sex.com/en/videos/1045825'
    ]);
    const enqueue = calls.find((call) => call.path.startsWith('/enqueue'));
    expect(JSON.parse(enqueue.init.body).items[0].cookies).toEqual({
      'CloudFront-Key-Pair-Id': 'K2',
      'CloudFront-Signature': 'sig'
    });
  });

  test('a page-only browser session rides along when the media URL has no cookies', async () => {
    const calls = [];
    const hub = hubHandler(calls);
    const chromeStub = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821', hubNonce: 'good-nonce' });
    chromeStub.cookies = {
      getAll: async (query) => {
        if (query.url === 'https://justthegays.tv/video/example') {
          return [{ name: 'cf_clearance', value: 'browser-session' }];
        }
        return [];
      },
      getAllCookieStores: async () => [{ id: 'default' }]
    };
    global.chrome = chromeStub;
    global.fetch = hub;

    const { hubEnqueue } = loadClient();
    await hubEnqueue({
      id: 'page-cookies',
      url: 'https://justthegays.tv/video/example',
      pageUrl: 'https://justthegays.tv/video/example'
    });

    const enqueue = calls.find((call) => call.path.startsWith('/enqueue'));
    expect(JSON.parse(enqueue.init.body).items[0].cookies).toEqual({
      cf_clearance: 'browser-session'
    });
  });

  test('a host with no cookies sends none rather than an empty jar', async () => {
    const calls = [];
    const hub = hubHandler(calls);
    const chromeStub = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821', hubNonce: 'good-nonce' });
    chromeStub.cookies = { getAll: async () => [] };
    global.chrome = chromeStub;
    global.fetch = hub;

    const { hubEnqueue } = loadClient();
    await hubEnqueue({ id: 'c2', url: 'https://cdn.example.test/clip.mp4', filename: 'clip.mp4' });

    const enqueue = calls.find((call) => call.path.startsWith('/enqueue'));
    expect(JSON.parse(enqueue.init.body).items[0].cookies).toBeUndefined();
  });

  test('the composed title names the file, not the URL leaf', async () => {
    const calls = [];
    const hub = hubHandler(calls);
    global.chrome = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821', hubNonce: 'good-nonce' });
    global.fetch = hub;

    const { hubEnqueue } = loadClient();
    await hubEnqueue({
      id: 'n1',
      url: 'https://videos2.sex.com/1045825/video.m3u8',
      filename: 'video.m3u8',
      title: 'Presley elise - scene [1045825].mp4',
      pageUrl: 'https://www.sex.com/en/videos/1045825',
      site: 'sex.com',
      metadata: { figcaption: 'Presley elise' }
    });

    const enqueue = calls.find((call) => call.path.startsWith('/enqueue'));
    const item = JSON.parse(enqueue.init.body).items[0];
    expect(item.namingHint).toBe('Presley elise - scene [1045825].mp4');
    expect(item.laneTag).toBe('widepipe');
    expect(item.metadata).toEqual({
      figcaption: 'Presley elise',
      title: 'Presley elise - scene [1045825].mp4',
      pageUrl: 'https://www.sex.com/en/videos/1045825',
      site: 'sex.com',
      drmCandidate: true
    });
  });

  test('the headers the browser would have sent ride the wire (RT-HUBHEADERS)', async () => {
    const calls = [];
    global.chrome = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821', hubNonce: 'good-nonce' });
    global.fetch = hubHandler(calls);
    // header-engine.js shares the worker's inlined scope, so hubEnqueue reaches it
    // as a bare identifier; this suite loads hub-client.js alone and stubs it the
    // way hotlinkHeadersFor builds it — origin+pathname Referer (no fragment),
    // plus Origin because the asset host differs from the page host.
    const seen = [];
    globalThis.mediaHeadersFor = async (url, pageUrl) => {
      seen.push([url, pageUrl]);
      return {
        Referer: 'https://www.sex.com/en/videos/1045825',
        Origin: 'https://www.sex.com'
      };
    };

    const { hubEnqueue } = loadClient();
    await hubEnqueue({
      id: 'h1',
      url: 'https://videos2.sex.com/1045825/video.m3u8',
      filename: 'video.m3u8',
      pageUrl: 'https://www.sex.com/en/videos/1045825#t=10'
    });

    const item = JSON.parse(calls.find((call) => call.path.startsWith('/enqueue')).init.body).items[0];
    expect(item.headers).toEqual({
      Referer: 'https://www.sex.com/en/videos/1045825',
      Origin: 'https://www.sex.com'
    });
    // Asked with the media URL and the page URL, in that order — same call
    // session-capture.js:192 makes for the browser lane.
    expect(seen).toEqual([[
      'https://videos2.sex.com/1045825/video.m3u8',
      'https://www.sex.com/en/videos/1045825#t=10'
    ]]);
  });

  test('a header engine that throws costs the download nothing', async () => {
    const calls = [];
    global.chrome = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821', hubNonce: 'good-nonce' });
    global.fetch = hubHandler(calls);
    globalThis.mediaHeadersFor = async () => {
      throw new Error('session capture is not ready');
    };

    const { hubEnqueue } = loadClient();
    const result = await hubEnqueue({
      id: 'h2',
      url: 'https://cdn.example.test/clip.mp4',
      filename: 'clip.mp4',
      pageUrl: 'https://example.test/watch/1'
    });

    expect(result).not.toBeNull();
    const item = JSON.parse(calls.find((call) => call.path.startsWith('/enqueue')).init.body).items[0];
    expect(item.headers).toBeUndefined();
    // And an empty header set is absent, not `{}`: the hub seals the column, and a
    // row that sealed an empty object would read as "the sender chose nothing"
    // rather than "the sender said nothing".
    expect(Object.keys(item)).not.toContain('headers');
  });

  test('an item with neither metadata nor title still sends a bare naming hint', async () => {
    const calls = [];
    const hub = hubHandler(calls);
    global.chrome = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821', hubNonce: 'good-nonce' });
    global.fetch = hub;

    const { hubEnqueue } = loadClient();
    await hubEnqueue({ id: 'n2', url: 'https://cdn.example.test/clip.mp4', filename: 'clip.mp4' });

    const enqueue = calls.find((call) => call.path.startsWith('/enqueue'));
    const item = JSON.parse(enqueue.init.body).items[0];
    expect(item.namingHint).toBe('clip.mp4');
    expect(item.metadata).toBeUndefined();
  });

  // The field failure: an onion video enqueued with no proxy tag, and the hub's
  // worker died resolving the .onion name — .onion has no clearnet route at all.
  // The item must carry the worker's resolved Tor SOCKS route unless the
  // operator pinned one.
  test('an .onion item is tagged with the resolved Tor SOCKS route', async () => {
    const calls = [];
    const hub = hubHandler(calls);
    global.chrome = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821', hubNonce: 'good-nonce' });
    global.fetch = hub;
    globalThis.isOnionUrl = (url) => {
      try { return new URL(url).hostname.endsWith('.onion'); } catch (e) { return false; }
    };
    globalThis.currentTorSocks = async () => 'socks5h://127.0.0.1:9050';

    const { hubEnqueue } = loadClient();
    await hubEnqueue({
      id: 'o1',
      url: 'http://lgmtjgfpqk6hpik7yygkhavqivn6wsmfa7s7vszmcxwqkpwodinbhnad.onion/clip.webm',
      filename: 'clip.webm',
      pageUrl: 'http://lgmtjgfpqk6hpik7yygkhavqivn6wsmfa7s7vszmcxwqkpwodinbhnad.onion/'
    });

    const enqueue = calls.find((call) => call.path.startsWith('/enqueue'));
    const item = JSON.parse(enqueue.init.body).items[0];
    expect(item.proxy).toBe('socks5h://127.0.0.1:9050');
  });

  test('a pinned torProxy wins over the resolved route', async () => {
    const calls = [];
    const hub = hubHandler(calls);
    global.chrome = makeChrome({
      useHub: true,
      hubUrl: 'http://127.0.0.1:18821',
      hubNonce: 'good-nonce',
      torProxy: 'socks5h://127.0.0.1:9150'
    });
    global.fetch = hub;
    globalThis.isOnionUrl = (url) => {
      try { return new URL(url).hostname.endsWith('.onion'); } catch (e) { return false; }
    };
    globalThis.currentTorSocks = async () => 'socks5h://127.0.0.1:9050';

    const { hubEnqueue } = loadClient();
    await hubEnqueue({
      id: 'o2',
      url: 'http://source.onion/video.mp4',
      filename: 'video.mp4'
    });
    await hubEnqueue({ id: 'o3', url: 'https://cdn.example.test/clip.mp4', filename: 'clip.mp4' });

    const enqueues = calls.filter((call) => call.path.startsWith('/enqueue'));
    // The pinned route is hub-wide: it rides every item, onion or not.
    expect(JSON.parse(enqueues[0].init.body).items[0].proxy).toBe('socks5h://127.0.0.1:9150');
    expect(JSON.parse(enqueues[1].init.body).items[0].proxy).toBe('socks5h://127.0.0.1:9150');
  });

  test('with no pinned proxy, clearnet items stay untagged', async () => {
    const calls = [];
    const hub = hubHandler(calls);
    global.chrome = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821', hubNonce: 'good-nonce' });
    global.fetch = hub;
    globalThis.isOnionUrl = (url) => {
      try { return new URL(url).hostname.endsWith('.onion'); } catch (e) { return false; }
    };
    globalThis.currentTorSocks = async () => 'socks5h://127.0.0.1:9050';

    const { hubEnqueue } = loadClient();
    await hubEnqueue({ id: 'o4', url: 'https://cdn.example.test/clip.mp4', filename: 'clip.mp4' });

    const enqueue = calls.find((call) => call.path.startsWith('/enqueue'));
    expect(JSON.parse(enqueue.init.body).items[0].proxy).toBeUndefined();
  });

  test('the event stream is opened with ?token= because EventSource cannot send headers', async () => {
    const calls = [];
    const hub = hubHandler(calls);
    const opened = [];
    global.chrome = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821', hubNonce: 'good-nonce' });
    global.fetch = hub;
    global.EventSource = class FakeEventSource {
      constructor(url) {
        opened.push(url);
      }
      close() {}
    };

    const received = [];
    const { hubConnectEvents, hubCloseEvents } = loadClient();
    const session = await hubConnectEvents({ onStatus: (data) => received.push(data) });

    expect(session).not.toBeNull();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toBe(`http://127.0.0.1:18821/events?token=${encodeURIComponent(TOKEN)}`);
    hubCloseEvents();
  });

  test('pairing without a stored nonce still asks, and names the tray on refusal', async () => {
    const calls = [];
    global.chrome = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821' });
    global.fetch = hubHandler(calls);

    const { hubTokenFromPair } = loadClient();
    await expect(hubTokenFromPair('http://127.0.0.1:18821'))
      .rejects.toThrow(/tray tooltip/);
    // The hub may already know this origin (it re-pairs without a nonce), so
    // the client asks; the 403 is the hub saying this origin is new.
    const pairs = calls.filter((call) => call.path.startsWith('/pair'));
    expect(pairs).toHaveLength(1);
    expect(pairs[0].path).toBe('/pair');
  });

  test('a hub that already paired this origin hands back a token with no nonce', async () => {
    const calls = [];
    global.chrome = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821' });
    global.fetch = async (url) => {
      const parsed = new URL(url);
      calls.push({ path: parsed.pathname });
      if (parsed.pathname === '/pair') {
        return jsonResponse(200, { token: TOKEN, port: Number(parsed.port) });
      }
      return jsonResponse(404, {});
    };

    const { hubTokenFromPair } = loadClient();
    await expect(hubTokenFromPair('http://127.0.0.1:18821')).resolves.toBe(TOKEN);
    expect(calls).toEqual([{ path: '/pair' }]);
  });

  test('a rejected nonce tells the operator to re-enter it, and spends no echo', async () => {
    const calls = [];
    global.chrome = makeChrome({
      useHub: true,
      hubUrl: 'http://127.0.0.1:18821',
      hubNonce: 'wrong-nonce'
    });
    global.fetch = hubHandler(calls);

    const { hubTokenFromPair } = loadClient();
    await expect(hubTokenFromPair('http://127.0.0.1:18821'))
      .rejects.toThrow(/re-enter it in options/);
    const pairs = calls.filter((call) => call.path.startsWith('/pair'));
    expect(pairs).toHaveLength(1);
  });

  test('a 403 on /enqueue drops the stale token and re-pairs once', async () => {
    const calls = [];
    const hub = hubHandler(calls);
    global.chrome = makeChrome({
      useHub: true,
      hubUrl: 'http://127.0.0.1:18821',
      hubToken: 'stale-token',
      hubNonce: 'good-nonce'
    });
    global.fetch = hub;

    const { hubEnqueue } = loadClient();
    const result = await hubEnqueue({
      id: 'xyz',
      url: 'https://cdn.example.test/clip.mp4',
      pageUrl: 'https://example.test/page'
    });

    expect(result).not.toBeNull();
    expect(global.chrome.store.hubToken).toBe(TOKEN);
    const pairs = calls.filter((call) => call.path.startsWith('/pair'));
    expect(pairs.length).toBeGreaterThan(0);
  });
});

describe('a hub that cannot be reached says why, and stops hammering', () => {
  afterEach(() => {
    delete global.fetch;
    delete global.chrome;
    delete global.EventSource;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  // The storm in the field: eight candidate ports probed per attempt, the hub's
  // own /pair guard is ten a minute, and every candidate's error was discarded.
  // The result was a page of identical "no authenticated hub" traces with the
  // actual cause (429 rate-limited / bad-origin) nowhere in it.
  function rateLimitedHub(calls) {
    return async (url) => {
      const parsed = new URL(url);
      calls.push(parsed.pathname);
      if (parsed.pathname === '/pair') {
        return {
          status: 429,
          ok: false,
          headers: { get: () => 'application/json' },
          json: async () => ({ error: 'rate-limited', code: 'pair-rate-limited' })
        };
      }
      return {
        status: 403,
        ok: false,
        headers: { get: () => 'application/json' },
        json: async () => ({ error: 'unauthorized', code: 'bad-token' })
      };
    };
  }

  test('the pairing rejection is surfaced instead of a generic message', async () => {
    const calls = [];
    global.chrome = makeChrome({ hubNonce: 'good-nonce' });
    global.fetch = rateLimitedHub(calls);
    const { hubSession, hubFailureSummary } = loadClient();

    await expect(hubSession({ useHub: true, hubUrl: 'http://127.0.0.1:18821' })).resolves.toBeNull();
    const summary = hubFailureSummary();
    expect(summary).toContain('rate-limited');
    expect(summary).toContain('18821');
  });

  test('a rate-limited handshake parks the loop instead of repeating it', async () => {
    const calls = [];
    global.chrome = makeChrome({ hubNonce: 'good-nonce' });
    global.fetch = rateLimitedHub(calls);
    const { hubSession } = loadClient();

    // One sweep may probe every candidate, but the 429 it hits must be latched on
    // the way through, not learned after the sweep has already spent the budget.
    await hubSession({ useHub: true, hubUrl: 'http://127.0.0.1:18821' });
    const attemptsAfterFirst = calls.filter((path) => path === '/pair').length;
    expect(attemptsAfterFirst).toBeGreaterThan(0);

    // Immediately afterwards the cooldown must stop a second sweep entirely.
    await hubSession({ useHub: true, hubUrl: 'http://127.0.0.1:18821' });
    expect(calls.filter((path) => path === '/pair').length).toBe(attemptsAfterFirst);
  });

  test('the cooldown expires and pairing is attempted again', async () => {
    const calls = [];
    global.chrome = makeChrome({ hubNonce: 'good-nonce' });
    global.fetch = rateLimitedHub(calls);
    const { hubSession } = loadClient();

    // A fresh module per test: the cooldown is module state on purpose, so the
    // clock has to be moved before the latch is set.
    jest.useFakeTimers();
    jest.setSystemTime(new Date());
    await hubSession({ useHub: true, hubUrl: 'http://127.0.0.1:18821' });
    const first = calls.filter((path) => path === '/pair').length;

    jest.setSystemTime(Date.now() + 70000);
    await hubSession({ useHub: true, hubUrl: 'http://127.0.0.1:18821' });
    expect(calls.filter((path) => path === '/pair').length).toBeGreaterThan(first);
  });

  test('hubCancelItem posts /cancel with the session token', async () => {
    const calls = [];
    global.chrome = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821', hubNonce: 'good-nonce' });
    global.fetch = hubHandler(calls);

    const { hubCancelItem } = loadClient();
    const response = await hubCancelItem('item-42');
    expect(response.status).toBe(200);
    const cancel = calls.find(entry => entry.path === '/cancel');
    expect(cancel).toBeTruthy();
    expect(JSON.parse(cancel.init.body)).toEqual({ itemId: 'item-42' });
  });

  test('hubItemStates posts the parked ids and returns the events', async () => {
    const calls = [];
    global.chrome = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821', hubNonce: 'good-nonce' });
    const handler = hubHandler(calls);
    global.fetch = async (url, init) => {
      if (String(url).endsWith('/items/state')) {
        calls.push({ url: String(url), init });
        const body = JSON.parse(init.body);
        return jsonResponse(200, { events: body.itemIds.map(id => ({ itemId: id, state: 'complete' })) });
      }
      return handler(url, init);
    };

    const { hubItemStates } = loadClient();
    const events = await hubItemStates(['item-a', 'item-b']);
    expect(events).toEqual([
      { itemId: 'item-a', state: 'complete' },
      { itemId: 'item-b', state: 'complete' }
    ]);
    const posted = calls.find(entry => String(entry.url).endsWith('/items/state'));
    expect(JSON.parse(posted.init.body)).toEqual({ itemIds: ['item-a', 'item-b'] });
    expect(posted.init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  test('hubItemStates answers null without a hub and [] without ids', async () => {
    const calls = [];
    global.chrome = makeChrome({});
    global.fetch = hubHandler(calls);

    const { hubItemStates } = loadClient();
    await expect(hubItemStates(['item-a'])).resolves.toBeNull();
    await expect(hubItemStates([])).resolves.toEqual([]);
    expect(calls).toHaveLength(0);
  });

  test('hubCancelItem is a no-op without a hub and without an item id', async () => {
    const calls = [];
    global.chrome = makeChrome({});
    global.fetch = hubHandler(calls);

    const { hubCancelItem } = loadClient();
    await expect(hubCancelItem('item-42')).resolves.toBeNull();
    await expect(hubCancelItem(null)).resolves.toBeNull();
    expect(calls).toHaveLength(0);
  });

  test('the stream warns once a minute, not once a retry', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    global.chrome = makeChrome({ useHub: true, hubUrl: 'http://127.0.0.1:18821', hubNonce: 'good-nonce' });
    global.fetch = rateLimitedHub([]);
    global.EventSource = class { close() {} };

    const { hubConnectEvents, hubCloseEvents } = loadClient();
    await hubConnectEvents();
    await hubConnectEvents();
    await hubConnectEvents();

    const hubWarnings = warn.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes('Hub event stream not opened'));
    expect(hubWarnings).toHaveLength(1);
    expect(hubWarnings[0]).toContain('rate-limited');
    hubCloseEvents();
  });
});
