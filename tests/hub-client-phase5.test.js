'use strict';

const path = require('path');
const MODULE = path.resolve(__dirname, '../lib/hub-client.js');

function loadClient() {
  delete require.cache[MODULE];
  return require(MODULE);
}

afterEach(() => {
  delete require.cache[MODULE];
  delete global.chrome;
  delete global.fetch;
  delete global.EventSource;
});

test('SSE mints a ticket with the bearer in the header, not the stream URL', async () => {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url, init });
    return { status: 200, ok: true, json: async () => ({ ticket: 'short lived' }) };
  };
  const { hubEventTicket } = loadClient();
  await expect(hubEventTicket({ hubUrl: 'http://hub.test', token: 'long-lived' }))
    .resolves.toBe('short lived');
  expect(calls[0].url).toBe('http://hub.test/events-ticket');
  expect(calls[0].init.method).toBe('POST');
  expect(calls[0].init.headers.Authorization).toBe('Bearer long-lived');
});

test('SSE ticket fallback is limited to an old hub missing the route', async () => {
  global.fetch = async () => ({ status: 404, ok: false });
  const { hubEventTicket } = loadClient();
  await expect(hubEventTicket({ hubUrl: 'http://hub.test', token: 'legacy' })).resolves.toBe('');
  global.fetch = async () => ({ status: 403, ok: false });
  await expect(hubEventTicket({ hubUrl: 'http://hub.test', token: 'bad' }))
    .rejects.toThrow('403');
});

test('EventSource opens with the minted ticket instead of the bearer', async () => {
  const sources = [];
  global.chrome = {
    storage: {
      local: {
        get: async () => ({ useHub: true, hubUrl: 'http://hub.test', hubToken: 'long-lived' }),
        set: async () => {}
      }
    }
  };
  global.fetch = async (url) => {
    if (url.endsWith('/health')) {
      return {
        status: 200, ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ status: 'ok' })
      };
    }
    if (url.endsWith('/events-ticket')) {
      return { status: 200, ok: true, json: async () => ({ ticket: 'short lived' }) };
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  global.EventSource = class {
    constructor(url) { sources.push(url); this.close = () => {}; }
  };
  const { hubConnectEvents, hubCloseEvents } = loadClient();
  await hubConnectEvents({});
  expect(sources).toEqual(['http://hub.test/events?ticket=short%20lived']);
  expect(sources[0]).not.toContain('long-lived');
  hubCloseEvents();
  delete global.EventSource;
});

test('media and page cookie jars merge without losing scope or media precedence', async () => {
  const asked = [];
  global.chrome = {
    cookies: {
      getAll: async (query) => {
        asked.push(query.url);
        if (query.url.startsWith('https://media.test')) {
          return [
            { name: 'sid', value: 'media', domain: 'media.test', path: '/video', hostOnly: true },
            { name: 'shared', value: 'media-shared', domain: '.test', path: '/', hostOnly: false }
          ];
        }
        return [
          { name: 'sid', value: 'page', domain: 'page.test', path: '/', hostOnly: true },
          { name: 'shared', value: 'page-shared', domain: '.test', path: '/', hostOnly: false }
        ];
      }
    }
  };
  const { mediaCookieJarFor } = loadClient();
  const jar = await mediaCookieJarFor('https://media.test/video/movie.mp4', 'https://page.test/watch');
  expect(asked).toEqual(['https://media.test/video/movie.mp4', 'https://page.test/watch']);
  expect(jar.cookies).toEqual({ sid: 'media', shared: 'media-shared' });
  expect(jar.records).toHaveLength(3);
  expect(jar.records.find(record => record.name === 'sid' && record.value === 'media').path).toBe('/video');
  expect(jar.records.find(record => record.name === 'sid' && record.value === 'page').domain).toBe('page.test');
});

test('remint fallback prefers the source page over a stale media referer', async () => {
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200 };
  };
  const item = {
    itemId: 'item-mint',
    url: 'https://media.onion/movie.mp4?stale=1',
    referer: 'https://media.onion/movie.mp4?stale=1',
    pageUrl: 'https://site.onion/watch/1'
  };
  const client = loadClient();
  expect(client.mintFallbackUrl(item)).toBe(item.pageUrl);
  await expect(client.hubMintOne({ hubUrl: 'http://hub.test', token: 'token' }, item))
    .resolves.toBe(true);
  expect(calls).toHaveLength(1);
  expect(JSON.parse(calls[0].init.body).url).toBe(item.pageUrl);
});
