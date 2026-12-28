'use strict';

// The hub console drives, not just watches: per-row cancel and one-URL
// enqueue. These tests load the extracted console.js in a vm with a recording
// fetch and pin both controls, the token header they carry, and the terminal-
// row rule that keeps a Cancel button off settled rows.

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

function makeElement(id) {
  const listeners = {};
  let text = '';
  let html = null;
  const element = {
    id,
    listeners,
    dataset: {},
    style: {},
    value: '',
    hidden: false,
    disabled: false,
    addEventListener: (name, callback) => { listeners[name] = callback; },
    appendChild: () => {},
    append: () => {},
    attributes: {},
    get textContent() { return text; },
    set textContent(value) { text = String(value); html = null; },
    // Two writers, one reader: escapeHtml writes textContent and reads the
    // escaped form; renderJobs assigns finished markup directly. Whichever
    // wrote last is what the reader answers.
    get innerHTML() {
      if (html !== null) {
        return html;
      }
      return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    },
    set innerHTML(value) { html = String(value); }
  };
  element.setAttribute = (name, value) => { element.attributes[name] = String(value); };
  return element;
}

function loadConsole(rows, fetchLog, fetchOverride, sandboxExtras) {
  const elements = new Map();
  const document = {
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, makeElement(id));
      return elements.get(id);
    },
    createElement: () => makeElement('div'),
    querySelectorAll: () => []
  };
  const fetchImpl = fetchOverride || (async (url, options) => {
    fetchLog.push({ url, options });
    if (String(url).endsWith('/api/jobs')) {
      return { ok: true, status: 200, json: async () => rows };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  });
  // RT-FILTERMEM: a real <select> answers `.options`; an auto-created element does not,
  // and the console only restores a remembered status the shell still offers. Seeded
  // with the shell's own option values (index.html:87-95), before the script runs.
  document.getElementById('statusFilter').options = ['all', 'live', 'toPresent',
    'atBrowser', 'downloading', 'complete', 'expired', 'failed', 'stopped'].map(value => ({ value }));
  // A real <select> defaults to its first <option>, and a real stat card carries its
  // data-filter; the auto-elements carried neither, which is why a pressed-card state
  // and a restored status both had nowhere to land (index.html:50-56, :86-96).
  document.getElementById('statusFilter').value = 'all';
  ['cardQueued:toPresent', 'cardAtBrowser:atBrowser', 'cardDownloading:downloading',
   'cardComplete:complete', 'cardExpired:expired', 'cardFailed:failed',
   'cardStopped:stopped'].forEach((pair) => {
    const split = pair.indexOf(':');
    document.getElementById(pair.slice(0, split)).dataset =
      { filter: pair.slice(split + 1) };
  });
  const eventSourceUrls = [];
  const sources = [];
  class EventSource {
    constructor(url) { this.url = url; eventSourceUrls.push(url); sources.push(this); }
    close() {}
  }
  // RT-FILTERMEM: the store is per-key. The old stub answered 'tok' for EVERY key,
  // which was true for hubToken and a lie for everything else - the console now keeps
  // three filter memories beside the token, and a stub returning 'tok' for
  // 'hubFilterJobSearch' would type an invisible search term into every test.
  const storage = { hubToken: 'tok' };
  const sandbox = {
    window: { location: { origin: 'http://127.0.0.1:18790', search: '' } },
    localStorage: {
      getItem: (key) => (Object.prototype.hasOwnProperty.call(storage, key) ? storage[key] : null),
      setItem: (key, value) => { storage[key] = String(value); },
      removeItem: (key) => { delete storage[key]; },
      _store: storage
    },
    document,
    console: { log: () => {}, error: () => {} },
    fetch: fetchImpl,
    EventSource,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: (fn) => { if (typeof fn === 'function') fn(); return 1; },
    clearTimeout: () => {},
    URLSearchParams,
    JSON,
    Date,
    URL,
    encodeURIComponent
  };
  if (sandboxExtras) {
    Object.assign(sandbox, sandboxExtras);
  }
  const context = vm.createContext(sandbox);
  const source = fs.readFileSync(path.join(__dirname, '..', 'hub', 'hub', 'ui', 'console.js'), 'utf8');
  new vm.Script(source).runInContext(context);
  return { context, elements, document, eventSourceUrls, sources, fetchLog };
}

const ROWS = [
  { itemId: 'item-1', jobId: 'job-1', url: 'https://cdn.test/a.mp4', status: 'queued', progress: 0 },
  { itemId: 'item-2', jobId: 'job-1', url: 'https://cdn.test/b.mp4', status: 'complete', progress: 100 },
  { itemId: 'item-3', jobId: 'job-2', url: 'https://cdn.test/c.mp4', status: 'downloading', progress: 42,
    finalName: 'clip-c.mp4', bytesDone: 512 * 1024, bytesTotal: 1024 * 1024,
    lane: 'Lane2Direct', engine: 'engine-test', output: 'D:/Library/clip-c.mp4' },
  { itemId: 'item-4', jobId: 'job-2', url: 'https://cdn.test/e.mp4', status: 'failed', progress: 0 },
  { itemId: 'item-5', jobId: 'job-2', url: 'https://cdn.test/f.mp4', status: 'paused', progress: 12 },
  { itemId: 'item-6', jobId: 'job-2', url: 'https://cdn.test/g.mp4', status: 'cancelled', progress: 0 },
  { itemId: 'item-7', jobId: 'job-2', url: 'https://cdn.test/h.mp4', status: 'skipped', progress: 0 }
];

test('a live row carries Cancel and a settled row carries nothing', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('data-item="item-1"');
  expect(html).toContain('data-item="item-3"');
  expect(html).not.toContain('data-item="item-2"');
  expect(html).toContain('https://cdn.test/a.mp4');
});

test('the row Cancel button posts /cancel with the token header', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log);
  await context.refreshJobs();
  const button = { disabled: false, dataset: { item: 'item-1' } };
  const listener = elements.get('jobList').listeners.click;
  await listener({ target: { closest: (selector) => (selector === '.cancel-btn' ? button : null) } });
  const cancel = log.find(entry => String(entry.url).endsWith('/cancel'));
  expect(cancel).toBeTruthy();
  expect(JSON.parse(cancel.options.body)).toEqual({ itemId: 'item-1' });
  expect(cancel.options.headers.authorization).toBe('Bearer tok');
});

test('the enqueue box posts one item and reports acceptance', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log);
  elements.get('enqueueUrl').value = 'https://cdn.test/d.mp4';
  await context.enqueueFromConsole();
  const enqueue = log.find(entry => String(entry.url).endsWith('/enqueue'));
  expect(enqueue).toBeTruthy();
  const body = JSON.parse(enqueue.options.body);
  expect(body.source).toBe('console');
  expect(body.items).toHaveLength(1);
  expect(body.items[0].url).toBe('https://cdn.test/d.mp4');
  expect(body.jobId).toMatch(/^console-/);
  expect(elements.get('enqueueState').textContent).toBe('accepted');
});

test('a running row carries Pause and a held one carries Resume', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('data-cmd="pause" data-item="item-1"');
  expect(html).toContain('data-cmd="pause" data-item="item-3"');
  expect(html).toContain('data-cmd="resume" data-item="item-5"');
  // settled rows breathe nothing
  expect(html).not.toContain('data-cmd="pause" data-item="item-2"');
  expect(html).not.toContain('data-cmd="resume" data-item="item-6"');
});

test('the Pause button posts /command with the item verb', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log);
  await context.refreshJobs();
  const listener = elements.get('jobList').listeners.click;
  const button = { disabled: false, dataset: { cmd: 'pause', item: 'item-3' } };
  await listener({ target: { closest: (selector) => (selector === '.ctrl-btn' ? button : null) } });
  const command = log.find(entry => String(entry.url).endsWith('/command'));
  expect(command).toBeTruthy();
  expect(JSON.parse(command.options.body)).toEqual({ type: 'pause', itemId: 'item-3' });
  expect(command.options.headers.authorization).toBe('Bearer tok');
});

test('the Stopped card sums cancelled, skipped and paused', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log);
  await context.refreshJobs();
  expect(elements.get('statStopped').textContent).toBe('3');
  expect(elements.get('statQueued').textContent).toBe('1');
  expect(elements.get('statFailed').textContent).toBe('1');
});

test('a failed row carries Retry and re-arms itself in place', async () => {
  // RT-RETRY: the hub has long had a retry verb that re-arms the terminal row
  // (same itemId, same filename on disk, retryAttempt+1). The console never
  // called it: it posted /enqueue with a cloned itemId, so the dead row stayed
  // in the table AND the clone wore its name. Live db 2026-12-14: 62 of 752
  // rows were `retry-*` clones and one file is named
  // retry-retry-retry-item-f8c3a694-…-1797269549942.mp4.
  const log = [];
  const { context, elements } = loadConsole(ROWS, log);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('data-retry="item-4"');
  expect(html).toContain('data-retry-url="https://cdn.test/e.mp4"');
  const live = elements.get('jobList').innerHTML;
  expect(live).toContain('data-item="item-1"');
  const listener = elements.get('jobList').listeners.click;
  const button = { disabled: false, dataset: { retry: 'item-4', retryUrl: 'https://cdn.test/e.mp4' } };
  await listener({ target: { closest: (selector) => (selector === '.retry-btn' ? button : null) } });
  const command = log.find(entry => String(entry.url).endsWith('/command'));
  expect(command).toBeTruthy();
  expect(JSON.parse(command.options.body)).toEqual({ type: 'retry', itemId: 'item-4' });
  expect(command.options.headers.authorization).toBe('Bearer tok');
  // The row stays one row: no clone was born.
  expect(log.find(entry => String(entry.url).endsWith('/enqueue'))).toBeUndefined();
});

test('a hub that refuses the re-arm falls back to a clone, not a lost click', async () => {
  // 409 not-retryable is `skipped` — a status the hub's ItemState cannot even
  // hold — and a hub older than the verb answers 400 command-invalid. Neither
  // may swallow the operator's click: the clone path is the old behaviour.
  const log = [];
  const fetcher = async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/command')) {
      return { ok: false, status: 409, json: async () => ({ error: 'not-retryable' }) };
    }
    if (String(url).endsWith('/api/jobs')) {
      return { ok: true, status: 200, json: async () => ROWS };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(ROWS, log, fetcher);
  await context.refreshJobs();
  const listener = elements.get('jobList').listeners.click;
  const button = { disabled: false, dataset: { retry: 'item-4', retryUrl: 'https://cdn.test/e.mp4', retryHint: 'clip-e' } };
  await listener({ target: { closest: (selector) => (selector === '.retry-btn' ? button : null) } });
  const enqueue = log.find(entry => String(entry.url).endsWith('/enqueue'));
  expect(enqueue).toBeTruthy();
  const body = JSON.parse(enqueue.options.body);
  expect(body.items[0].url).toBe('https://cdn.test/e.mp4');
  expect(body.items[0].namingHint).toBe('clip-e');
  expect(body.jobId).toMatch(/^console-retry-/);
  expect(body.source).toBe('console');
});

test('a hub that is not listening leaves the Retry button live', async () => {
  // hubPost returns null when fetch itself throws. That is not a refusal, so
  // posting a clone would only fail the same way — and the button must not sit
  // there disabled over a row that never moved.
  const log = [];
  const fetcher = async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/command')) throw new Error('connection refused');
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => ROWS };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(ROWS, log, fetcher);
  await context.refreshJobs();
  const listener = elements.get('jobList').listeners.click;
  const button = { disabled: false, dataset: { retry: 'item-4', retryUrl: 'https://cdn.test/e.mp4' } };
  await listener({ target: { closest: (selector) => (selector === '.retry-btn' ? button : null) } });
  expect(button.disabled).toBe(false);
  expect(log.find(entry => String(entry.url).endsWith('/enqueue'))).toBeUndefined();
});

test('the enqueue box refuses a non-http URL before touching the hub', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log);
  elements.get('enqueueUrl').value = 'ftp://cdn.test/d.mp4';
  await context.enqueueFromConsole();
  expect(log.find(entry => String(entry.url).endsWith('/enqueue'))).toBeUndefined();
  expect(elements.get('enqueueState').textContent).toBe('needs an http(s) URL');
});

test('connectEvents mints a ticket and opens EventSource with ?ticket= (RT-008)', async () => {
  const log = [];
  const { context, eventSourceUrls } = loadConsole(ROWS, log, async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/events-ticket')) {
      return { ok: true, status: 200, json: async () => ({ ticket: 'TICKET-abc', ttl: 15 }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  });
  await context.connectEvents();
  const ticketPost = log.find(e => String(e.url).endsWith('/events-ticket'));
  expect(ticketPost).toBeTruthy();
  expect(ticketPost.options.method).toBe('POST');
  expect(ticketPost.options.headers.authorization).toBe('Bearer tok');
  expect(eventSourceUrls.some(u => u.includes('/events?ticket=TICKET-abc'))).toBe(true);
});

test('connectEvents falls back to ?token= when the ticket mint fails (RT-008)', async () => {
  const log = [];
  const { context, eventSourceUrls } = loadConsole(ROWS, log, async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/events-ticket')) {
      return { ok: false, status: 500, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  });
  await context.connectEvents();
  // no ticket was minted, so the EventSource URL carries the deprecated ?token=
  expect(eventSourceUrls.some(u => u.includes('/events?token=tok'))).toBe(true);
  expect(eventSourceUrls.some(u => u.includes('ticket='))).toBe(false);
});
test('a stream error re-mints a fresh ticket instead of reusing the spent URL (RT-008)', async () => {
  const log = [];
  const { context, sources, eventSourceUrls } = loadConsole(ROWS, log, async (url) => {
    log.push({ url });
    if (String(url).endsWith('/events-ticket')) {
      return { ok: true, status: 200, json: async () => ({ ticket: `T${log.length}`, ttl: 15 }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  });
  await context.connectEvents();
  const first = log.filter(e => String(e.url).endsWith('/events-ticket')).length;

  sources[0].onerror();
  await new Promise((resolve) => setImmediate(resolve));

  expect(log.filter(e => String(e.url).endsWith('/events-ticket')).length).toBe(first + 1);
  expect(eventSourceUrls[eventSourceUrls.length - 1]).toContain('ticket=');
});

test('the queue exposes filename, bytes, lane, engine, output and received total', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('clip-c.mp4');
  expect(html).toContain('512.0 KB / 1.0 MB');
  expect(html).toContain('Lane Lane2Direct');
  expect(html).toContain('engine-test');
  expect(html).toContain('D:/Library/clip-c.mp4');
  expect(html).toContain('role="progressbar"');
  expect(elements.get('statBytes').textContent).toBe('512.0 KB');
});

test('queue search and status filtering rerender the stored rows', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log);
  await context.refreshJobs();
  elements.get('jobSearch').value = 'clip-c';
  elements.get('jobSearch').listeners.input({});
  let html = elements.get('jobList').innerHTML;
  expect(html).toContain('clip-c.mp4');
  expect(html).not.toContain('https://cdn.test/a.mp4');
  elements.get('jobSearch').value = '';
  elements.get('statusFilter').value = 'failed';
  elements.get('statusFilter').listeners.change({});
  html = elements.get('jobList').innerHTML;
  expect(html).toContain('https://cdn.test/e.mp4');
  expect(html).not.toContain('https://cdn.test/a.mp4');
});

test('lane learning and health expose authenticated operational details', async () => {
  const log = [];
  const fetcher = async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => ROWS };
    if (String(url).endsWith('/health')) {
      return { ok: true, status: 200, json: async () => ({
        version: '2.5.10', uptime: 3723, port: 18790, deprecatedEventTokenUses: 2
      }) };
    }
    if (String(url).includes('/lane-stats?host=')) {
      return { ok: true, status: 200, json: async () => ({
        host: 'cdn.test', lanes: { Lane2Direct: { ok: 3, fail: 1, status: 'blocked', ts: 1000 } }
      }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(ROWS, log, fetcher);
  await context.refreshJobs();
  expect(elements.get('healthVersion').textContent).toBe('2.5.10');
  expect(elements.get('healthUptime').textContent).toBe('1h 2m');
  expect(elements.get('healthLegacyTokens').textContent).toBe('2');
  expect(elements.get('laneList').innerHTML).toContain('Direct');
  expect(elements.get('laneList').innerHTML).toContain('3 ok / 1 failed');
  expect(elements.get('laneList').innerHTML).toContain('blocked');
  const lane = log.find(entry => String(entry.url).includes('/lane-stats?host=cdn.test'));
  expect(lane.options.headers.authorization).toBe('Bearer tok');
});

test('the health panel says what the hub will do with its IP', async () => {
  // RT-POSTURE: the operator's rule is that the hub stays hidden, and until now
  // the answer lived in config.json plus boot output nobody re-reads.
  const log = [];
  const fetcher = async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => ROWS };
    if (String(url).endsWith('/health')) {
      return { ok: true, status: 200, json: async () => ({
        version: '2.5.10', uptime: 10, port: 18790, deprecatedEventTokenUses: 0,
        egress: { socksProxy: '127.0.0.1:9055', socksUrl: 'socks5h://127.0.0.1:9055',
          hiddenPull: true, directFallback: false, clearnet: 'exit', onion: 'exit',
          ipExposed: false }
      }) };
    }
    if (String(url).includes('/lane-stats?host=')) {
      return { ok: true, status: 200, json: async () => ({
        host: 'cdn.test',
        lanes: { Lane2Direct: { ok: 37, fail: 153, status: 'internal', ts: 1000 } },
        states: { Lane2Direct: 'demoted' }, demotedOnly: true,
        rule: { demoteAfter: 3, ttlDays: 7 }
      }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(ROWS, log, fetcher);
  await context.refreshJobs();
  expect(elements.get('healthEgress').textContent)
    .toBe('clearnet exit · onion exit · 127.0.0.1:9055 · hidden');
  // RT-LANESTATE on the same fixture: the word comes from the hub, not a second
  // threshold in the page.
  expect(elements.get('laneList').innerHTML).toContain('153 failed · demoted');
});

test('a hub that does not report egress says so rather than guessing', async () => {
  // The migration window: the console is served from disk and is live on reload
  // while the running hub keeps its older build. "home line" here would be a
  // privacy claim the hub never made.
  const log = [];
  const { context, elements } = loadConsole(ROWS, log);
  await context.refreshJobs();
  expect(elements.get('healthEgress').textContent).toBe('Not reported (restart the hub)');
});

test('the health panel says how long finished rows survive', async () => {
  // RT-RETAIN: the prune runs at boot only, so a hub that stays up for a month
  // prunes nothing for that month and then prunes everything in one cut. The
  // number is worth showing next to the reason it moves only on restart.
  const log = [];
  const fetcher = async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => ROWS };
    if (String(url).endsWith('/health')) {
      return { ok: true, status: 200, json: async () => ({
        version: '2.5.10', uptime: 10, port: 18790, deprecatedEventTokenUses: 0,
        retention: { days: 7, prunedOnlyAtBoot: true, keepFailedParts: false }
      }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(ROWS, log, fetcher);
  await context.refreshJobs();
  expect(elements.get('healthRetention').textContent).toBe('7 days · pruned at boot');

  // days 0 is the operator's "keep my whole library" setting, and it has to read
  // as a decision, not as a missing value.
  const keepAll = async (url, _options) => {
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => ROWS };
    if (String(url).endsWith('/health')) {
      return { ok: true, status: 200, json: async () => ({
        version: '2.5.10', retention: { days: 0, keepFailedParts: true }
      }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const kept = loadConsole(ROWS, log, keepAll);
  await kept.context.refreshJobs();
  expect(kept.elements.get('healthRetention').textContent)
    .toBe('Kept (retention_days 0) · failed parts kept');

  // The migration window again: an older hub says nothing, so the panel must not
  // invent a number the hub never reported.
  const older = loadConsole(ROWS, log);
  await older.context.refreshJobs();
  expect(older.elements.get('healthRetention').textContent)
    .toBe('Not reported (restart the hub)');
});

test('the health panel says whether the boot log was captured', async () => {
  // RT-BOOTLOG: the desktop hub prints its policy block into a 0-byte redirect,
  // so the console is where the operator finds out the SOCKS exit was read and
  // the retention decision was made. The migration arms have to be distinguish-
  // able from the healthy one — each names a different operator action.
  const healthWith = (bootlog) => async (url, _options) => {
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => ROWS };
    if (String(url).endsWith('/health')) {
      return { ok: true, status: 200, json: async () => ({
        version: '2.5.10', uptime: 10, port: 18790, deprecatedEventTokenUses: 0, bootlog
      }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const armed = loadConsole(ROWS, [], healthWith(
    { captured: true, frozen: true, count: 9, limit: 240, dropped: 0 }));
  await armed.context.refreshJobs();
  expect(armed.elements.get('healthBootlog').textContent).toBe('9 line(s) · hub bootlog');

  // A noisy boot that overflowed the ring says so; an unfinished boot says so.
  const noisy = loadConsole(ROWS, [], healthWith(
    { captured: true, frozen: true, count: 240, limit: 240, dropped: 41 }));
  await noisy.context.refreshJobs();
  expect(noisy.elements.get('healthBootlog').textContent)
    .toBe('240 line(s) · hub bootlog · +41 dropped');

  const booting = loadConsole(ROWS, [], healthWith(
    { captured: true, frozen: false, count: 2, limit: 240, dropped: 0 }));
  await booting.context.refreshJobs();
  expect(booting.elements.get('healthBootlog').textContent)
    .toBe('2 line(s) · hub bootlog · boot running');

  // captured:false is the answer from today's live hub: the route exists, the
  // process predates the capture, and a restart is the only fix.
  const cold = loadConsole(ROWS, [], healthWith(
    { captured: false, frozen: false, count: 0, limit: 240, dropped: 0 }));
  await cold.context.refreshJobs();
  expect(cold.elements.get('healthBootlog').textContent).toBe('Not captured (restart the hub)');

  // An older hub sends no field at all — never invent a count it did not report.
  const older = loadConsole(ROWS, [], healthWith(undefined));
  await older.context.refreshJobs();
  expect(older.elements.get('healthBootlog').textContent).toBe('Not reported (restart the hub)');
});

// The text-size controls: the popup's mechanism (body zoom, clamped 0.8-1.5)
// with the console's persistence. The harness document has no body, so these
// pin the preference path and the clamp, not the zoom write itself.

test('the console shell exposes the new dashboard controls and stylesheet', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'hub', 'hub', 'ui', 'index.html'), 'utf8');
  expect(html).toContain('href="/console.css"');
  for (const id of ['jobSearch', 'statusFilter', 'laneList', 'healthVersion', 'statBytes', 'refreshNow', 'statExpired']) {
    expect(html).toContain(`id="${id}"`);
  }
});

function scaleStore(initial) {
  const store = { ...(initial || {}) };
  return {
    store,
    getItem: (key) => (key in store ? store[key] : null),
    setItem: (key, value) => { store[key] = String(value); }
  };
}

test('the text-size buttons resize the console and persist, clamped like the popup', () => {
  const log = [];
  const storage = scaleStore();
  const { elements } = loadConsole(ROWS, log, null, { localStorage: storage });
  const larger = elements.get('fontLarger');
  const smaller = elements.get('fontSmaller');
  larger.listeners.click({});
  larger.listeners.click({});
  expect(storage.store.consoleUiScale).toBe('1.2');
  smaller.listeners.click({});
  smaller.listeners.click({});
  smaller.listeners.click({});
  smaller.listeners.click({});
  smaller.listeners.click({});
  // 1.2 -> 1.1 -> 1.0 -> 0.9 -> 0.8 -> clamped at the floor
  expect(storage.store.consoleUiScale).toBe('0.8');
});

test('applyUiScale clamps to the popup range', () => {
  const log = [];
  const { context } = loadConsole(ROWS, log);
  expect(context.applyUiScale(99)).toBe(1.5);
  expect(context.applyUiScale(0.01)).toBe(0.8);
  expect(context.applyUiScale('nonsense')).toBe(1);
});

test('a dead signed link labels its Retry with the move that can actually work', async () => {
  // RT-0410-stop-loss: Retry re-presents the STORED url, so on an expired link it
  // can only 410 again. The button stays; the label stops lying about what to do.
  const log = [];
  const rows = [
    { itemId: 'item-410', jobId: 'job-x', url: 'https://cdn.gff.network/p/abc', status: 'failed',
      progress: 0, errorClass: 'hub-offline', errorCode: 'http-410' },
    { itemId: 'item-403', jobId: 'job-x', url: 'https://cdn.gff.network/p/def', status: 'failed',
      progress: 0, errorClass: 'hub-offline', errorCode: 'http-403' }
  ];
  const { context, elements } = loadConsole(rows, log);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  // RT-CARDS2: neither row carries a pageUrl, and without a page the click
  // re-presents the stored URL - so the label says that instead of promising a
  // page the row never had. The rows with a pageUrl keep "Re-open page" (the
  // RT-PAGE test pins those).
  expect(html).toContain('Retry dead link');
  expect(html).not.toContain('Re-open page');
  expect(html).toContain('retry-dead-link');
  expect((html.match(/>Retry</g) || [])).toHaveLength(1);
  // delegation is untouched: same class, same dataset. RT-RETRY moved the body
  // from /enqueue to /command — the verb now carries the itemId, and the dead
  // row is re-armed under its own name instead of cloned.
  const listener = elements.get('jobList').listeners.click;
  const button = { disabled: false, dataset: { retry: 'item-410', retryUrl: 'https://cdn.gff.network/p/abc' } };
  await listener({ target: { closest: (sel) => (sel === '.retry-btn' ? button : null) } });
  const command = log.find((entry) => String(entry.url).endsWith('/command'));
  expect(command).toBeTruthy();
  expect(JSON.parse(command.options.body)).toEqual({ type: 'retry', itemId: 'item-410' });
});

test('the queued tally counts URLs waiting to be presented, not downloads in flight', async () => {
  // RT-PRESENT: a queued row already handed to a browser (presentedAt) is
  // "at browser" — the number the operator plans against is the one still
  // unopened, because only a browser can mint the signed link.
  const log = [];
  const rows = [
    { itemId: 'p-1', jobId: 'job-p', url: 'https://justthegays.tv/p1', status: 'queued', progress: 0 },
    { itemId: 'p-2', jobId: 'job-p', url: 'https://justthegays.tv/p2', status: 'queued', progress: 0,
      presentedAt: '2026-12-14T18:00:00Z' },
    { itemId: 'p-3', jobId: 'job-p', url: 'https://cdn.test/d.mp4', status: 'downloading', progress: 30 }
  ];
  const { context, elements } = loadConsole(rows, log);
  await context.refreshJobs();
  expect(elements.get('statQueued').textContent).toBe('1');
  expect(elements.get('statAtBrowser').textContent).toBe('1');
  expect(elements.get('statDownloading').textContent).toBe('1');
});

test('a dead signed link gets its own card, its own filter, and no Cancel', async () => {
  // RT-EXPIRED: 158 http-410 rows were filed as failed/hub-offline, so the
  // Failed card mixed "retry it" with "go mint a new link" and the Expired
  // state in the protocol rendered nowhere at all.
  const log = [];
  const rows = [
    { itemId: 'x-1', jobId: 'job-x', url: 'https://cdn.gff.network/p/tok', status: 'expired', progress: 0,
      errorClass: 'expired-url', errorCode: 'http-410' },
    { itemId: 'x-2', jobId: 'job-x', url: 'https://cdn.test/e.mp4', status: 'failed', progress: 0,
      errorClass: 'hub-offline', errorCode: 'ConnectionError' },
    { itemId: 'x-3', jobId: 'job-x', url: 'https://cdn.test/f.mp4', status: 'cancelled', progress: 0 }
  ];
  const { context, elements } = loadConsole(rows, log);
  await context.refreshJobs();
  expect(elements.get('statExpired').textContent).toBe('1');
  expect(elements.get('statFailed').textContent).toBe('1');
  expect(elements.get('statStopped').textContent).toBe('1');
  let html = elements.get('jobList').innerHTML;
  // Terminal: nothing left to cancel, but the retry verb is offered and named
  // for the move that can actually work.
  expect(html).not.toContain('data-item="x-1"');
  expect(html).toContain('data-retry="x-1"');
  // RT-CARDS2: x-1 is an expired row with no pageUrl, so the honest label is
  // the re-present one. See the RT-PAGE test for the with-page case.
  expect(html).toContain('Retry dead link');
  expect(html).toContain('class="job expired"');
  // And the filter can isolate the wall on its own.
  elements.get('statusFilter').value = 'expired';
  await context.refreshJobs();
  html = elements.get('jobList').innerHTML;
  expect(html).toContain('x-1');
  expect(html).not.toContain('x-2');
  const shell = fs.readFileSync(path.join(__dirname, '..', 'hub', 'hub', 'ui', 'index.html'), 'utf8');
  expect(shell).toContain('id="statExpired"');
  expect(shell).toContain('value="expired"');
});

// A hub that refuses the in-place re-arm (409 not-retryable / 400 command-invalid).
// The clone is the only path left where the console still has to carry a name, so
// the two naming pins below drive that branch on purpose.
function refusingConsole(rows, log) {
  const fetcher = async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/command')) {
      return { ok: false, status: 409, json: async () => ({ error: 'not-retryable', code: 'item-state' }) };
    }
    if (String(url).endsWith('/api/jobs')) {
      return { ok: true, status: 200, json: async () => rows };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  return loadConsole(rows, log, fetcher);
}

test('a retry carries the name the row already earned as namingHint', async () => {
  // SMARTNAMING-2: with only {itemId,url} in the body the hub re-named the row
  // from its own itemId — "retry-item-<uuid>-<ts>.mp4", 27 such rows on disk.
  const log = [];
  const rows = [
    { itemId: 'item-n', jobId: 'job-n', url: 'https://cdn.test/n.mp4', status: 'failed', progress: 0,
      finalName: 'Zayn Dom Fucks Braden (3).mp4' }
  ];
  const { context, elements } = refusingConsole(rows, log);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('data-retry-hint="Zayn Dom Fucks Braden (3)"');
  const listener = elements.get('jobList').listeners.click;
  const button = {
    disabled: false,
    dataset: { retry: 'item-n', retryUrl: 'https://cdn.test/n.mp4', retryHint: 'Zayn Dom Fucks Braden (3)' }
  };
  await listener({ target: { closest: (sel) => (sel === '.retry-btn' ? button : null) } });
  const enqueue = log.find((entry) => String(entry.url).endsWith('/enqueue'));
  expect(enqueue).toBeTruthy();
  expect(JSON.parse(enqueue.options.body).items[0].namingHint).toBe('Zayn Dom Fucks Braden (3)');
});

test('an accepted re-arm sends no name at all, because the row keeps its own', async () => {
  // RT-RETRY: the namingHint existed to repair damage the clone itself caused.
  // Re-armed in place, the row keeps finalName, so there is nothing to restate —
  // the verb carries the id and nothing else.
  const log = [];
  const rows = [
    { itemId: 'item-n2', jobId: 'job-n', url: 'https://cdn.test/n.mp4', status: 'failed', progress: 0,
      finalName: 'Zayn Dom Fucks Braden (4).mp4' }
  ];
  const { context, elements } = loadConsole(rows, log);
  await context.refreshJobs();
  expect(elements.get('jobList').innerHTML).toContain('data-retry-hint="Zayn Dom Fucks Braden (4)"');
  const listener = elements.get('jobList').listeners.click;
  const button = {
    disabled: false,
    dataset: { retry: 'item-n2', retryUrl: 'https://cdn.test/n.mp4', retryHint: 'Zayn Dom Fucks Braden (4)' }
  };
  await listener({ target: { closest: (sel) => (sel === '.retry-btn' ? button : null) } });
  expect(JSON.parse(log.find((entry) => String(entry.url).endsWith('/command')).options.body))
    .toEqual({ type: 'retry', itemId: 'item-n2' });
});

test('a retry with no name to pass does not invent one', async () => {
  // No finalName yet (it failed before landing) — the attribute is empty, so the
  // hub falls through to its own naming chain instead of receiving "".
  const log = [];
  const rows = [
    { itemId: 'item-b', jobId: 'job-b', url: 'https://cdn.test/b.mp4', status: 'failed', progress: 0 }
  ];
  const { context, elements } = refusingConsole(rows, log);
  await context.refreshJobs();
  expect(elements.get('jobList').innerHTML).toContain('data-retry-hint=""');
  const listener = elements.get('jobList').listeners.click;
  const button = { disabled: false, dataset: { retry: 'item-b', retryUrl: 'https://cdn.test/b.mp4', retryHint: '' } };
  await listener({ target: { closest: (sel) => (sel === '.retry-btn' ? button : null) } });
  const enqueue = log.find((entry) => String(entry.url).endsWith('/enqueue'));
  expect(JSON.parse(enqueue.options.body).items[0].namingHint).toBeUndefined();
});

test('the bulk Retry button counts the filter, not the page', async () => {
  // RT-BULK: jobLimit draws twenty rows and offers "show more". A button that
  // said "Retry these 20" over 25 failed rows would be a lie of the same shape
  // as the cards RT-SUMMARY just fixed — a page-level claim in a table-level
  // slot — and clicking it would quietly re-arm five rows the operator never saw.
  const log = [];
  const rows = [];
  for (let n = 0; n < 25; n += 1) {
    rows.push({ itemId: `f-${n}`, jobId: 'job-b', url: `https://cdn.test/f${n}.mp4`,
      status: 'failed', progress: 0 });
  }
  rows.push({ itemId: 'c-1', jobId: 'job-b', url: 'https://cdn.test/c1.mp4', status: 'complete', progress: 100 });
  const { context, elements } = loadConsole(rows, log);
  await context.refreshJobs();
  const button = elements.get('retryVisible');
  expect(button.textContent).toBe('Retry these 25');
  expect(button.disabled).toBe(false);
  // Proof the two numbers are different things: twenty rows drawn, 25 re-armed.
  expect((elements.get('jobList').innerHTML.match(/data-retry="/g) || [])).toHaveLength(20);
});

test('the bulk Retry button goes idle when the filter has nothing to retry', async () => {
  const log = [];
  const rows = [
    { itemId: 'd-1', jobId: 'job-b', url: 'https://cdn.test/d1.mp4', status: 'complete', progress: 100 },
    { itemId: 'd-2', jobId: 'job-b', url: 'https://cdn.test/d2.mp4', status: 'downloading', progress: 30 }
  ];
  const { context, elements } = loadConsole(rows, log);
  await context.refreshJobs();
  const button = elements.get('retryVisible');
  expect(button.textContent).toBe('Retry these 0');
  // Disabled, not "re-armed 0": the operator should not have to probe the hub
  // to learn the filter holds nothing retryable.
  expect(button.disabled).toBe(true);
  const before = log.length;
  await button.listeners.click();
  expect(log.length).toBe(before);
});

test('the bulk Retry posts the filtered ids once and says what came back', async () => {
  const log = [];
  const rows = [
    { itemId: 'b-1', jobId: 'job-b', url: 'https://cdn.test/b1.mp4', status: 'failed', progress: 0 },
    { itemId: 'b-2', jobId: 'job-b', url: 'https://cdn.test/b2.mp4', status: 'expired', progress: 0 },
    { itemId: 'b-3', jobId: 'job-b', url: 'https://cdn.test/b3.mp4', status: 'failed', progress: 0 },
    { itemId: 'b-4', jobId: 'job-b', url: 'https://cdn.test/b4.mp4', status: 'complete', progress: 100 }
  ];
  const fetcher = async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/api/retry')) {
      return {
        ok: true, status: 200,
        json: async () => ({ retried: ['b-1', 'b-2'], refused: [{ itemId: 'b-3', reason: 'not-retryable: failed' }], missing: [], count: 2, requested: 3 })
      };
    }
    if (String(url).endsWith('/api/jobs')) {
      return { ok: true, status: 200, json: async () => rows };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(rows, log, fetcher);
  await context.refreshJobs();
  expect(elements.get('retryVisible').textContent).toBe('Retry these 3');
  await elements.get('retryVisible').listeners.click();
  const calls = log.filter(entry => String(entry.url).endsWith('/api/retry'));
  // One request for the whole scope, not one per row.
  expect(calls).toHaveLength(1);
  expect(JSON.parse(calls[0].options.body).itemIds).toEqual(['b-1', 'b-2', 'b-3']);
  expect(calls[0].options.headers.authorization).toBe('Bearer tok');
  expect(elements.get('retryState').textContent).toBe('re-armed 2, 1 refused');
  // The rows came back from the refresh, so the count re-labels from live data.
  expect(elements.get('retryVisible').textContent).toBe('Retry these 3');
});

test('a dead link shows on the bulk button but is not re-armed by it', async () => {
  // RT-BULK2: 712 of the 1243 live rows are expired. "Retry these N" over rows
  // like that used to earn N fresh 410s inside three seconds each, so the Failed
  // card grew while nothing downloaded and the operator read a rising failure
  // count as the hub breaking. The label now names the dead tail, and the click
  // only posts rows that can still answer.
  const log = [];
  const rows = [
    { itemId: 'x-1', jobId: 'job-x', url: 'https://cdn.test/x1.mp4', status: 'failed', progress: 0, errorClass: 'hub-offline' },
    { itemId: 'x-2', jobId: 'job-x', url: 'https://cdn.test/x2.mp4', status: 'expired', progress: 0, errorClass: 'expired-url' },
    { itemId: 'x-3', jobId: 'job-x', url: 'https://cdn.test/x3.mp4', status: 'failed', progress: 0, errorClass: 'not-found' }
  ];
  const fetcher = async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/api/retry')) {
      return { ok: true, status: 200, json: async () => ({ retried: ['x-1'], refused: [], missing: [], count: 1, requested: 1 }) };
    }
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => rows };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(rows, log, fetcher);
  await context.refreshJobs();
  const button = elements.get('retryVisible');
  expect(button.textContent).toBe('Retry these 1 \u00b7 2 dead left');
  // Not disabled: there is one row here that can still be saved.
  expect(button.disabled).toBe(false);
  await button.listeners.click();
  const calls = log.filter(entry => String(entry.url).endsWith('/api/retry'));
  expect(calls).toHaveLength(1);
  expect(JSON.parse(calls[0].options.body).itemIds).toEqual(['x-1']);
  expect(elements.get('retryState').textContent).toBe('re-armed 1, 2 dead left alone');
});

test('a filter of nothing but dead links offers no bulk retry', async () => {
  // Control for the test above, and the pre-vocabulary case: y-2 carries no
  // errorClass at all, only the http-410 code every live row still has, and is
  // still read as dead. With no live row in scope the button goes idle rather
  // than promising a sweep that can only fail again — and the dead count stays on
  // the label so the rows are not silently invisible.
  const log = [];
  const rows = [
    { itemId: 'y-1', jobId: 'job-y', url: 'https://cdn.test/y1.mp4', status: 'expired', progress: 0, errorClass: 'expired-url' },
    { itemId: 'y-2', jobId: 'job-y', url: 'https://cdn.test/y2.mp4', status: 'failed', progress: 0, errorCode: 'http-410' }
  ];
  const { context, elements } = loadConsole(rows, log);
  await context.refreshJobs();
  const button = elements.get('retryVisible');
  expect(button.textContent).toBe('Retry these 0 \u00b7 2 dead left');
  expect(button.disabled).toBe(true);
  const before = log.length;
  await button.listeners.click();
  expect(log.length).toBe(before);
});

for (const absentStatus of [404, 405]) {
test(`a hub without the bulk route (${absentStatus}) still retries, one call each`, async () => {
  // Migration window: the console is served from disk and goes live on refresh,
  // but the hub process only picks up /api/retry at its next restart. A 405 must
  // not read as "refused" — measured 2026-12-14, this hub answers 405 Method Not
  // Allowed for any path it does not route, so 404 is the textbook case and 405
  // is the one that actually happened. The operator's click is still honoured,
  // one row at a time, and the note says what it cost.
  const log = [];
  const rows = [
    { itemId: 'm-1', jobId: 'job-m', url: 'https://cdn.test/m1.mp4', status: 'failed', progress: 0 },
    { itemId: 'm-2', jobId: 'job-m', url: 'https://cdn.test/m2.mp4', status: 'failed', progress: 0 },
    { itemId: 'm-3', jobId: 'job-m', url: 'https://cdn.test/m3.mp4', status: 'failed', progress: 0 }
  ];
  const fetcher = async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/api/retry')) {
      return { ok: false, status: absentStatus, json: async () => ({ detail: 'Method Not Allowed' }) };
    }
    if (String(url).endsWith('/command')) {
      const body = JSON.parse(options.body);
      return body.itemId === 'm-3'
        ? { ok: false, status: 409, json: async () => ({ error: 'not-retryable' }) }
        : { ok: true, status: 200, json: async () => ({ state: 'queued' }) };
    }
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => rows };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(rows, log, fetcher);
  await context.refreshJobs();
  await elements.get('retryVisible').listeners.click();
  const commands = log.filter(entry => String(entry.url).endsWith('/command'));
  expect(commands).toHaveLength(3);
  expect(commands.map(entry => JSON.parse(entry.options.body).itemId)).toEqual(['m-1', 'm-2', 'm-3']);
  expect(commands.every(entry => JSON.parse(entry.options.body).type === 'retry')).toBe(true);
  expect(elements.get('retryState').textContent).toBe('re-armed 2, 1 refused — one call each');
});
}

test('a hub that is not listening is not reported as a refusal', async () => {
  const log = [];
  const rows = [{ itemId: 'n-1', jobId: 'job-n', url: 'https://cdn.test/n1.mp4', status: 'failed', progress: 0 }];
  const fetcher = async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/api/retry')) throw new Error('connection refused');
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => rows };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(rows, log, fetcher);
  await context.refreshJobs();
  await elements.get('retryVisible').listeners.click();
  expect(elements.get('retryState').textContent).toBe('hub not listening');
  // The click is still available: the rows never moved, so the operator's next
  // attempt must not need a page reload.
  expect(elements.get('retryVisible').disabled).toBe(false);
});

test('a download with no known total says unknown, not zero bytes', async () => {
  // RT-TOTAL: the server-safe lane recorded no bytesTotal, so a 691 MB pull
  // rendered "691.9 MB / 0 B" — a denominator that read as an empty file.
  const log = [];
  const rows = [
    { itemId: 't-1', jobId: 'job-t', url: 'https://cdn.test/known.mp4', status: 'downloading',
      progress: 40, bytesDone: 4 * 1024 * 1024, bytesTotal: 10 * 1024 * 1024 },
    { itemId: 't-2', jobId: 'job-t', url: 'https://cdn.test/unknown.mp4', status: 'downloading',
      progress: 0, bytesDone: 691 * 1024 * 1024, bytesTotal: null }
  ];
  const { context, elements } = loadConsole(rows, log);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('/ unknown');
  expect(html).not.toContain('/ 0 B');
  // the known row keeps its real denominator
  expect(/4\.0 MB \/ 10\.0 MB/.test(html.replace(/&nbsp;/g, ' '))).toBe(true);
});

// RT-CARDS: the stats row is the filter, not a readout next to a filter.
// These three pin the parts that only exist so the operator stops having to
// translate the dropdown: a card that filters, a reason under the number, and
// the age of the oldest URL waiting for a browser.
test('the Failed card names the reason that explains the most rows', async () => {
  const log = [];
  const rows = [
    { itemId: 'r-1', url: 'https://cdn.test/1.mp4', status: 'failed', errorClass: 'hub-offline', errorCode: 'connect-refused' },
    { itemId: 'r-2', url: 'https://cdn.test/2.mp4', status: 'failed', errorClass: 'hub-offline', errorCode: 'connect-refused' },
    { itemId: 'r-3', url: 'https://cdn.test/3.mp4', status: 'failed', errorClass: 'engine-failed' },
    { itemId: 'r-4', url: 'https://cdn.test/4.mp4', status: 'expired', errorClass: 'signing-expired', errorCode: 'manifest http-410' }
  ];
  const { context, elements } = loadConsole(rows, log);
  await context.refreshJobs();
  expect(elements.get('statFailed').textContent).toBe('3');
  expect(elements.get('noteFailed').textContent).toBe('hub-offline: connect-refused ×2');
  expect(elements.get('noteExpired').textContent).toBe('signing-expired: manifest http-410 ×1');
});

test('pressing the Expired card filters the list, marks itself, and un-presses', async () => {
  const log = [];
  const rows = [
    { itemId: 'c-1', url: 'https://cdn.test/1.mp4', status: 'expired', errorClass: 'signing-expired' },
    { itemId: 'c-2', url: 'https://cdn.test/2.mp4', status: 'queued' }
  ];
  const { context, elements, document } = loadConsole(rows, log);
  const card = document.getElementById('cardExpired');
  card.dataset.filter = 'expired';
  await context.refreshJobs();
  const listener = elements.get('statCards').listeners.click;
  expect(listener).toBeTruthy();
  const press = () => listener({ target: { closest: (sel) => (sel === '.stat-card' ? card : null) } });
  press();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('https://cdn.test/1.mp4');
  expect(html).not.toContain('https://cdn.test/2.mp4');
  // one source of truth: the card wrote the select, the select owns the list
  expect(elements.get('statusFilter').value).toBe('expired');
  expect(card.attributes['aria-pressed']).toBe('true');
  press();
  expect(elements.get('statusFilter').value).toBe('all');
  expect(card.attributes['aria-pressed']).toBe('false');
  expect(elements.get('jobList').innerHTML).toContain('https://cdn.test/2.mp4');
});

test('the To present card says how long the oldest waiting URL has been waiting', async () => {
  const log = [];
  const threeHoursAgo = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  const rows = [
    { itemId: 'w-1', url: 'https://cdn.test/1.mp4', status: 'queued', createdAt: threeHoursAgo },
    { itemId: 'w-2', url: 'https://cdn.test/2.mp4', status: 'queued', createdAt: new Date().toISOString() },
    // presented, so it waits on the mint and must not age the browser queue
    { itemId: 'w-3', url: 'https://cdn.test/3.mp4', status: 'queued', presentedAt: threeHoursAgo, createdAt: threeHoursAgo }
  ];
  const { context, elements } = loadConsole(rows, log);
  await context.refreshJobs();
  expect(elements.get('statQueued').textContent).toBe('2');
  expect(elements.get('statAtBrowser').textContent).toBe('1');
  expect(elements.get('noteToPresent').textContent).toBe('oldest 3h 0m');
});

// RT-SUMMARY: the cards are table-wide. /api/jobs can be seconds and a page;
// /api/summary is milliseconds and the table. These pin which one wins, and
// the note rule that keeps a per-file errorCode from reading as a statistic.
test('the cards take the table-wide summary over the loaded rows', async () => {
  const log = [];
  const rows = [
    { itemId: 'p-1', url: 'https://cdn.test/1.mp4', status: 'failed', errorClass: 'hub-offline', errorCode: 'http-410' },
    { itemId: 'p-2', url: 'https://cdn.test/2.mp4', status: 'expired', errorClass: 'missing-file', errorCode: 'library cleanup: a.mp4 absent' },
    { itemId: 'p-3', url: 'https://cdn.test/3.mp4', status: 'expired', errorClass: 'missing-file', errorCode: 'library cleanup: b.mp4 absent' }
  ];
  const summary = {
    total: 742,
    statusCounts: { queued: 15, downloading: 4, complete: 401, failed: 188, expired: 67, cancelled: 67 },
    toPresent: 15, atBrowser: 0, oldestUnpresentedAgeSec: 3723, bytesDone: 22182157045,
    reasons: [
      { status: 'failed', errorClass: 'hub-offline', errorCode: 'http-410', count: 155 },
      { status: 'expired', errorClass: 'missing-file', errorCode: 'library cleanup: a.mp4 absent', count: 1 }
    ],
    classCounts: { failed: [{ errorClass: 'hub-offline', count: 168 }], expired: [{ errorClass: 'missing-file', count: 67 }] }
  };
  const fetcher = async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => rows };
    if (String(url).endsWith('/api/summary')) return { ok: true, status: 200, json: async () => summary };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(rows, log, fetcher);
  expect(await context.refreshSummary()).toBe(true);
  await context.refreshJobs();
  // The row poll runs every 5 s; it must not overwrite the table numbers.
  expect(elements.get('statFailed').textContent).toBe('188');
  expect(elements.get('statExpired').textContent).toBe('67');
  expect(elements.get('statQueued').textContent).toBe('15');
  expect(elements.get('statStopped').textContent).toBe('67');
  expect(elements.get('statBytes').textContent).toBe('20.7 GB');
  // a repeating code wins...
  expect(elements.get('noteFailed').textContent).toBe('hub-offline: http-410 ×155');
  // ...and when none repeats, the class carries the note
  expect(elements.get('noteExpired').textContent).toBe('missing-file ×67');
  expect(elements.get('noteToPresent').textContent).toBe('oldest 1h 2m');
  const summaryCall = log.find(entry => String(entry.url).endsWith('/api/summary'));
  expect(summaryCall.options.headers.authorization).toBe('Bearer tok');
  // Honest about the window: three rows are loaded, the table holds 742.
  expect(elements.get('queueCount').textContent).toBe('3 of 3 loaded, 742 in the table');
});

test('a hub without /api/summary keeps honest row numbers', async () => {
  const log = [];
  const rows = [
    { itemId: 'q-1', url: 'https://cdn.test/1.mp4', status: 'failed', errorClass: 'engine-failed' }
  ];
  const fetcher = async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => rows };
    // an older hub: 404 on a route it has never heard of
    if (String(url).endsWith('/api/summary')) return { ok: false, status: 404, json: async () => ({ error: 'not-found' }) };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(rows, log, fetcher);
  await context.refreshJobs();
  expect(await context.refreshSummary()).toBe(false);
  expect(elements.get('statFailed').textContent).toBe('1');
  expect(elements.get('noteFailed').textContent).toBe('engine-failed ×1');
  // no summary, no window claim: the plain sentence stays
  expect(elements.get('queueCount').textContent).toBe('1 of 1 item');
});

// RT-TRIES: the row's "Retry 3" counter is a number, not a story. The trail is a
// read (GET /attempts?itemId=), so it must not disable anything, must survive the
// 5 s repaint without re-fetching, must say so on a hub that has no such route,
// and must close on a second click.

const ATTEMPTS = {
  itemId: 'item-3',
  attempts: [
    { attempt: 0, lane: 'Lane2Direct', outcome: 'failed', ms: 812, errorClass: 'hub-offline',
      errorCode: 'no-route', proxy: 'socks5h://127.0.0.1:9150', finishedAt: 1 },
    { attempt: 1, lane: 'Lane3Widepipe', outcome: 'complete', ms: 9400, bytesDone: 224,
      finishedAt: 2 }
  ]
};

function attemptFetcher(log, rows, status) {
  return async (url, options) => {
    log.push({ url, options });
    const path = String(url);
    if (path.endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => rows };
    if (path.includes('/attempts?itemId=')) {
      if (status) return { ok: false, status, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ATTEMPTS };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
}

const triesButton = (itemId) => ({ dataset: { history: itemId } });

test('every row with an id offers the trail, closed by default', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('data-history="item-1"');
  expect(html).toContain('aria-expanded="false"');
  expect(html).not.toContain('job-history');
});

test('clicking tries reads /attempts once with the token and renders the trail', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, attemptFetcher(log, ROWS));
  await context.refreshJobs();
  const listener = elements.get('jobList').listeners.click;
  await listener({ target: { closest: (sel) => (sel === '.history-btn' ? triesButton('item-3') : null) } });
  const read = log.filter(entry => String(entry.url).includes('/attempts?itemId='));
  expect(read.length).toBe(1);
  expect(read[0].url).toContain('itemId=item-3');
  expect(read[0].options.headers.authorization).toBe('Bearer tok');
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('aria-expanded="true"');
  expect(html).toContain('try 1');
  expect(html).toContain('Lane2Direct');
  expect(html).toContain('812 ms');
  expect(html).toContain('hub-offline: no-route');
  expect(html).toContain('via socks5h://127.0.0.1:9150');
  expect(html).toContain('00:00:01');
  expect(html).toContain('try 2');
  expect(html).toContain('Lane3Widepipe');
  expect(html).toContain('00:00:02');
  expect(html).toContain('9.4 s');
  expect(html).toContain('224 B');
});

test('the open trail survives the repaint and is not asked for twice', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, attemptFetcher(log, ROWS));
  await context.refreshJobs();
  const listener = elements.get('jobList').listeners.click;
  await listener({ target: { closest: (sel) => (sel === '.history-btn' ? triesButton('item-3') : null) } });
  await context.refreshJobs();                     // the 5 s poll repaints the list
  expect(elements.get('jobList').innerHTML).toContain('try 1');
  const read = log.filter(entry => String(entry.url).includes('/attempts?itemId='));
  expect(read.length).toBe(1);
});

test('a second click closes it without another read', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, attemptFetcher(log, ROWS));
  await context.refreshJobs();
  const listener = elements.get('jobList').listeners.click;
  const event = { target: { closest: (sel) => (sel === '.history-btn' ? triesButton('item-3') : null) } };
  await listener(event);
  await listener(event);
  expect(elements.get('jobList').innerHTML).not.toContain('job-history');
  expect(log.filter(entry => String(entry.url).includes('/attempts?itemId=')).length).toBe(1);
});

test('a hub without the route says so instead of printing an empty panel', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, attemptFetcher(log, ROWS, 405));
  await context.refreshJobs();
  const listener = elements.get('jobList').listeners.click;
  await listener({ target: { closest: (sel) => (sel === '.history-btn' ? triesButton('item-1') : null) } });
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('predates /attempts');
  // The trail's own content, not a word the row itself may carry: the ROWS
  // fixture has a Lane2Direct row, so only no-route (which lives in the
  // attempts fixture) proves the panel showed the refusal and not a trail.
  expect(html).not.toContain('no-route');
});

test('an item with no recorded try says that, which is not an error', async () => {
  const log = [];
  const fetcher = async (url, options) => {
    log.push({ url, options });
    const path = String(url);
    if (path.endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => ROWS };
    if (path.includes('/attempts?itemId=')) {
      return { ok: true, status: 200, json: async () => ({ itemId: 'item-1', attempts: [] }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(ROWS, log, fetcher);
  await context.refreshJobs();
  const listener = elements.get('jobList').listeners.click;
  await listener({ target: { closest: (sel) => (sel === '.history-btn' ? triesButton('item-1') : null) } });
  expect(elements.get('jobList').innerHTML).toContain('no try recorded yet');
});

// --- RT-ROUTE: the route pill -------------------------------------------------
// The question the row has to answer under hidden pull is "did this file leave
// the house?" — the residential line the site sees. Measured on the live hub
// 2026-12-14: 4 rows in 1035 carried a proxy, so the answer was unreadable for
// 939 of the server-safe pulls.

test('a tor route names the exit by port instead of shipping the URL', async () => {
  const rows = [{ itemId: 'rt-1', jobId: 'j', url: 'https://cdn.test/r1.mp4',
    status: 'complete', progress: 100, route: 'socks5h://127.0.0.1:9150' }];
  const { context, elements } = loadConsole(rows, []);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('rt-tor');
  expect(html).toContain('tor :9150');
  // The full hop is not lost, it is demoted to the hover text.
  expect(html).toContain('Routed through socks5h://127.0.0.1:9150');
});

test('the home line and a bypassed exit read as two different facts', async () => {
  const rows = [
    { itemId: 'rt-2', jobId: 'j', url: 'https://cdn.test/r2.mp4', status: 'complete', progress: 100, route: 'home' },
    { itemId: 'rt-3', jobId: 'j', url: 'https://cdn.test/r3.mp4', status: 'complete', progress: 100, route: 'direct' },
    { itemId: 'rt-4', jobId: 'j', url: 'https://cdn.test/r4.mp4', status: 'complete', progress: 100, route: 'engine' }
  ];
  const { context, elements } = loadConsole(rows, []);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('rt-home');
  expect(html).toContain('rt-direct');
  expect(html).toContain('bypassed');
  expect(html).toContain('rt-engine');
});

test('a row with no route carries no pill: absence is not a claim of home line', async () => {
  const rows = [{ itemId: 'rt-5', jobId: 'j', url: 'https://cdn.test/r5.mp4',
    status: 'complete', progress: 100 }];
  const { context, elements } = loadConsole(rows, []);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).not.toContain('class="rt ');
  expect(html).not.toContain('home line');
});

// --- RT-STAMP: the hover text carries the request that made the bytes --------
// A stored URL whose User-Agent and Referer are unknown cannot be replayed, and
// items.headers (v10) is NULL in every live row, so today none of them can.

test('the route pill hover names the agent and the referer host', async () => {
  const rows = [{ itemId: 'st-1', jobId: 'j', url: 'https://cdn.test/s1.mp4',
    status: 'complete', progress: 100, route: 'home',
    request: JSON.stringify({ 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0',
                              Referer: 'https://page.test/watch/7' }) }];
  const { context, elements } = loadConsole(rows, []);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('Chrome/131.0');
  expect(html).toContain('page.test');
});

test('an unparsable stamp costs a tooltip, not the row', async () => {
  const rows = [{ itemId: 'st-2', jobId: 'j', url: 'https://cdn.test/s2.mp4',
    status: 'complete', progress: 100, route: 'home', request: '{not json' }];
  const { context, elements } = loadConsole(rows, []);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('rt-home');
  expect(html).toContain('Home line');
});

// --- RT-PAGE: the row can name the page a dead link came from ----------------
// "Re-open page" is the label on an expired row. Until V18 the hub had no
// pageUrl column, so the button promised a page the row could not name.

test('an expired row names the page it came from', async () => {
  const rows = [{ itemId: 'pg-1', jobId: 'j', url: 'https://cdn.gff.network/dead.mp4?k=x',
    status: 'expired', progress: 0, errorClass: 'expired-url', errorCode: 'http-410',
    pageUrl: 'https://justthegays.tv/p6921/trending-recent' }];
  const { context, elements } = loadConsole(rows, []);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('page justthegays.tv');
  expect(html).toContain('Re-open page');
});

test('a row with no recorded page says nothing about a page', async () => {
  const rows = [{ itemId: 'pg-2', jobId: 'j', url: 'https://cdn.test/p2.mp4',
    status: 'expired', progress: 0, errorClass: 'expired-url', errorCode: 'http-410' }];
  const { context, elements } = loadConsole(rows, []);
  await context.refreshJobs();
  // The token must not borrow the media URL's host: "page cdn.test" would read
  // as if the file came from a page on the CDN, which is the wrong direction.
  // ("Re-open page" in the button's title is why a bare 'page ' is not a
  // discriminating assertion.)
  expect(elements.get('jobList').innerHTML).not.toContain('page cdn.test');
});

// RT-REOPEN / RT-CLONE: the row's button is a control. A button that says
// "Re-open page" and then re-presents the dead URL performs the very move the
// label says cannot work, so the label was the bug. The clone fallback is the
// other half: it used to carry url + namingHint only, so a re-arm that had to
// fall back dropped the hop (a Tor-minted link fetched from the home line) and
// the page identity a second time.

const DEAD_PAGE_ROW = [{
  itemId: 'ro-1', jobId: 'j', url: 'https://cdn.gff.network/dead.mp4?k=x',
  status: 'expired', progress: 0, errorClass: 'expired-url', errorCode: 'http-410',
  pageUrl: 'https://justthegays.tv/p6921/trending-recent', proxy: '127.0.0.1:9055'
}];

function windowWithOpen(opens, returnValue) {
  return {
    window: {
      location: { origin: 'http://127.0.0.1:18790', search: '' },
      open: (url, target, features) => { opens.push({ url, target, features }); return returnValue; }
    }
  };
}

test('a dead link with a recorded page carries the page as the click target', async () => {
  const log = [];
  const opens = [];
  const { context, elements } = loadConsole(DEAD_PAGE_ROW, log, null, windowWithOpen(opens, {}));
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('data-reopen="https://justthegays.tv/p6921/trending-recent"');
  // RT-CLONE: the row also carries what the clone would need.
  expect(html).toContain('data-retry-page="https://justthegays.tv/p6921/trending-recent"');
  expect(html).toContain('data-retry-proxy="127.0.0.1:9055"');
});

test('clicking Re-open page opens the page and spends no hub call', async () => {
  const log = [];
  const opens = [];
  const { context, elements } = loadConsole(DEAD_PAGE_ROW, log, null, windowWithOpen(opens, {}));
  await context.refreshJobs();
  const listener = elements.get('jobList').listeners.click;
  const button = {
    disabled: false,
    dataset: { retry: 'ro-1', retryUrl: 'https://cdn.gff.network/dead.mp4?k=x',
      reopen: 'https://justthegays.tv/p6921/trending-recent' },
    textContent: '', title: ''
  };
  await listener({ target: { closest: (sel) => (sel === '.retry-btn' ? button : null) } });
  expect(opens).toHaveLength(1);
  expect(opens[0].url).toBe('https://justthegays.tv/p6921/trending-recent');
  // No 'noopener' feature: it makes window.open return null even when the tab
  // opened, and this row reads that return value to say "opened" vs "blocked".
  expect(String(opens[0].features)).not.toContain('noopener');
  // The falsifier for the old behaviour: no re-arm, so no guaranteed 410.
  expect(log.filter((entry) => String(entry.url).endsWith('/command'))).toHaveLength(0);
  expect(button.textContent).toBe('opened');
  expect(button.disabled).toBe(false);
});

test('a blocked popup says so instead of pretending the page opened', async () => {
  const log = [];
  const opens = [];
  const { context, elements } = loadConsole(DEAD_PAGE_ROW, log, null, windowWithOpen(opens, null));
  await context.refreshJobs();
  const listener = elements.get('jobList').listeners.click;
  const button = {
    disabled: false,
    dataset: { retry: 'ro-1', retryUrl: 'https://cdn.gff.network/dead.mp4?k=x',
      reopen: 'https://justthegays.tv/p6921/trending-recent' },
    textContent: '', title: ''
  };
  await listener({ target: { closest: (sel) => (sel === '.retry-btn' ? button : null) } });
  expect(opens).toHaveLength(1);
  expect(button.textContent).toBe('popup blocked');
  expect(button.disabled).toBe(false);
});

test('a dead link with no page recorded re-arms instead of opening nothing', async () => {
  const rows = [{ itemId: 'ro-2', jobId: 'j', url: 'https://cdn.test/p2.mp4', status: 'expired',
    progress: 0, errorClass: 'expired-url', errorCode: 'http-410' }];
  const log = [];
  const opens = [];
  const { context, elements } = loadConsole(rows, log, null, windowWithOpen(opens, {}));
  await context.refreshJobs();
  expect(elements.get('jobList').innerHTML).not.toContain('data-reopen');
  const listener = elements.get('jobList').listeners.click;
  const button = { disabled: false, dataset: { retry: 'ro-2', retryUrl: 'https://cdn.test/p2.mp4' } };
  await listener({ target: { closest: (sel) => (sel === '.retry-btn' ? button : null) } });
  const command = log.find((entry) => String(entry.url).endsWith('/command'));
  expect(command).toBeTruthy();
  expect(JSON.parse(command.options.body)).toEqual({ type: 'retry', itemId: 'ro-2' });
  expect(opens).toHaveLength(0);
});

test('the retry fallback clone carries the page and the hop, not just the name', async () => {
  const log = [];
  const fetcher = async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/command')) {
      return { ok: false, status: 400, json: async () => ({ error: 'command-invalid' }) };
    }
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => DEAD_PAGE_ROW };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const opens = [];
  const { context, elements } = loadConsole(DEAD_PAGE_ROW, log, fetcher, windowWithOpen(opens, {}));
  await context.refreshJobs();
  const listener = elements.get('jobList').listeners.click;
  const button = {
    disabled: false,
    dataset: { retry: 'ro-1', retryUrl: 'https://cdn.gff.network/dead.mp4?k=x',
      retryPage: 'https://justthegays.tv/p6921/trending-recent', retryProxy: '127.0.0.1:9055' }
  };
  await listener({ target: { closest: (sel) => (sel === '.retry-btn' ? button : null) } });
  const enqueue = log.find((entry) => String(entry.url).endsWith('/enqueue'));
  expect(enqueue).toBeTruthy();
  const item = JSON.parse(enqueue.options.body).items[0];
  expect(item.referer).toBe('https://justthegays.tv/p6921/trending-recent');
  expect(item.pageUrl).toBe('https://justthegays.tv/p6921/trending-recent');
  // The claim that matters: a Tor-minted link is not fetched from the home line.
  expect(item.proxy).toBe('127.0.0.1:9055');
});

test('a clone with no page and no hop sends nothing rather than an empty string', async () => {
  const log = [];
  const fetcher = async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/command')) {
      return { ok: false, status: 400, json: async () => ({ error: 'command-invalid' }) };
    }
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => DEAD_PAGE_ROW };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(DEAD_PAGE_ROW, log, fetcher, windowWithOpen([], {}));
  await context.refreshJobs();
  const listener = elements.get('jobList').listeners.click;
  const button = { disabled: false, dataset: { retry: 'ro-1', retryUrl: 'https://x.test/a.mp4',
    retryPage: '', retryProxy: '' } };
  await listener({ target: { closest: (sel) => (sel === '.retry-btn' ? button : null) } });
  const item = JSON.parse(log.find((e) => String(e.url).endsWith('/enqueue')).options.body).items[0];
  expect('pageUrl' in item).toBe(false);
  expect('proxy' in item).toBe(false);
});
// RT-HOSTS: the reason says what happened, the host says where. The card note
// carries both when the hub answers `hosts`, and stays the bare reason when an
// older hub does not -- losing a word, not the card.

function summaryWithHosts() {
  return {
    total: 742,
    statusCounts: { queued: 15, downloading: 4, complete: 401, failed: 188, expired: 67 },
    toPresent: 15, atBrowser: 0, oldestUnpresentedAgeSec: 3723, bytesDone: 22182157045,
    reasons: [{ status: 'failed', errorClass: 'hub-offline', errorCode: 'http-410', count: 155 },
      { status: 'expired', errorClass: 'expired-url', errorCode: 'http-410', count: 67 }],
    classCounts: { failed: [{ errorClass: 'hub-offline', count: 168 }], expired: [{ errorClass: 'expired-url', count: 67 }] },
    hosts: { failed: [{ host: 'publisher-media.gff.media', count: 121 }, { host: 'cdn.gff.network', count: 40 }],
      expired: [{ host: 'cdn.gff.network', count: 61 }] },
    hostWindow: 1500
  };
}

test('the Failed card names the host behind the reason', async () => {
  const log = [];
  const rows = [{ itemId: 'h-1', url: 'https://publisher-media.gff.media/a.mp4', status: 'failed',
    errorClass: 'hub-offline', errorCode: 'http-410' }];
  const summary = summaryWithHosts();
  const fetcher = async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => rows };
    if (String(url).endsWith('/api/summary')) return { ok: true, status: 200, json: async () => summary };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(rows, log, fetcher);
  expect(await context.refreshSummary()).toBe(true);
  await context.refreshJobs();
  expect(elements.get('noteFailed').textContent)
    .toBe('hub-offline: http-410 ×155 · publisher-media.gff.media');
  expect(elements.get('noteExpired').textContent)
    .toBe('expired-url: http-410 ×67 · cdn.gff.network');
});

test('a hub that answers no hosts keeps the reason-only note', async () => {
  const log = [];
  const rows = [{ itemId: 'h-2', url: 'https://cdn.test/b.mp4', status: 'failed',
    errorClass: 'hub-offline', errorCode: 'http-410' }];
  const summary = summaryWithHosts();
  delete summary.hosts;
  delete summary.hostWindow;
  const fetcher = async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => rows };
    if (String(url).endsWith('/api/summary')) return { ok: true, status: 200, json: async () => summary };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(rows, log, fetcher);
  expect(await context.refreshSummary()).toBe(true);
  await context.refreshJobs();
  // The control for the test above: no trailing separator, no invented host.
  expect(elements.get('noteFailed').textContent).toBe('hub-offline: http-410 ×155');
});

// RT-MIX: one reason on the card was not the truth when the failures were several
// different faults. Measured 2026-12-15 on the live hub: 47 failed rows spread
// over six classes (hub-offline 17, auth-wall 12, expired-url 4, bad-request 3,
// engine-failed 2, not-found 2) — the card said "hub-offline" and the operator
// reasonably read that as one fault.

function summaryWithManyClasses() {
  return {
    total: 1252,
    statusCounts: { queued: 0, downloading: 1, complete: 425, failed: 47,
      expired: 712, cancelled: 67 },
    toPresent: 0, atBrowser: 0, oldestUnpresentedAgeSec: null, bytesDone: 90000000000,
    reasons: [{ status: 'failed', errorClass: 'hub-offline',
      errorCode: 'interrupted: hub stopped', count: 17 }],
    classCounts: {
      // The hub's roll-up is capped at three; this fixture sends five to prove the
      // card counts the leftovers as classes and the residue as rows.
      failed: [{ errorClass: 'hub-offline', count: 17 }, { errorClass: 'auth-wall', count: 12 },
        { errorClass: 'expired-url', count: 4 }, { errorClass: 'bad-request', count: 3 },
        { errorClass: 'engine-failed', count: 2 }],
      expired: [{ errorClass: 'expired-url', count: 712 }]
    }
  };
}

function summaryFetcher(summary, rows, log) {
  return async (url, options) => {
    log.push({ url, options });
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => rows };
    if (String(url).endsWith('/api/summary')) return { ok: true, status: 200, json: async () => summary };
    return { ok: true, status: 200, json: async () => ({}) };
  };
}

test('the Failed card shows the split when the failures are several faults', async () => {
  const log = [];
  const rows = [{ itemId: 'm-1', url: 'https://cdn.test/a.mp4', status: 'failed',
    errorClass: 'hub-offline', errorCode: 'interrupted: hub stopped' }];
  const { context, elements } = loadConsole(rows, log,
    summaryFetcher(summaryWithManyClasses(), rows, log));
  expect(await context.refreshSummary()).toBe(true);
  await context.refreshJobs();
  expect(elements.get('mixFailed').textContent)
    .toBe('hub-offline ×17 · auth-wall ×12 · expired-url ×4 +2');
  // Percentages are the answer to "skyrocketing": 36% is not 90%, and the tooltip
  // is where the classes that did not fit can still be read.
  expect(elements.get('mixFailed').attributes.title).toBe(
    'hub-offline 17 (36%) · auth-wall 12 (26%) · expired-url 4 (9%)'
    + ' · bad-request 3 (6%) · engine-failed 2 (4%)'
    + ' · 9 further row(s) with no class named');
});

test('one class is not a split, so the card does not repeat its own number', async () => {
  const log = [];
  const rows = [{ itemId: 'm-2', url: 'https://cdn.test/b.mp4', status: 'expired',
    errorClass: 'expired-url', errorCode: 'http-410' }];
  const { context, elements } = loadConsole(rows, log,
    summaryFetcher(summaryWithManyClasses(), rows, log));
  expect(await context.refreshSummary()).toBe(true);
  await context.refreshJobs();
  expect(elements.get('mixExpired').textContent).toBe('');
  expect(elements.get('mixExpired').attributes.title).toBe('');
});

test('an older hub with no class roll-up loses the line, not the card', async () => {
  const log = [];
  const rows = [{ itemId: 'm-3', url: 'https://cdn.test/c.mp4', status: 'failed',
    errorClass: 'hub-offline', errorCode: 'http-410' }];
  const summary = summaryWithManyClasses();
  delete summary.classCounts;
  const { context, elements } = loadConsole(rows, log, summaryFetcher(summary, rows, log));
  expect(await context.refreshSummary()).toBe(true);
  await context.refreshJobs();
  expect(elements.get('mixFailed').textContent).toBe('');
  expect(elements.get('noteFailed').textContent)
    .toBe('hub-offline: interrupted: hub stopped ×17');
});

// RT-CURL: the console's whole job is handing URLs to a browser, and until now
// the answer to "so what do I actually run?" was a truncated URL plus a hover
// tooltip. The row now carries the command the hub really sent (RT-STAMP) or,
// when the hub never stamped the row, the URL — and says which of the two it is
// before the click, because 1035 of 1037 rows were unstamped when RT-STAMP
// landed and an affordance that cannot be honoured is worse than none.

const STAMPED_ROWS = [
  {
    itemId: 'st-1', jobId: 'job-s', url: 'https://cdn.gff.network/p/x.mp4?t=2&sig=abc',
    status: 'failed', progress: 0, finalName: 'clip x.mp4', lane: 'Lane2Direct',
    route: 'socks5h://127.0.0.1:9150',
    // /api/jobs answers lean, so the stamp arrives as the stored JSON string.
    request: '{"User-Agent":"Mozilla/5.0 (Windows NT 10.0) Chrome/131","Referer":"https://justthegays.tv/p1","Range":"bytes=0-","Cookie":"sid=s-3cret"}'
  },
  { itemId: 'st-2', jobId: 'job-s', url: 'https://cdn.test/naked.mp4', status: 'queued', progress: 0 }
];

test('a stamped row offers the command, not just the URL', async () => {
  const log = [];
  const { context, elements } = loadConsole(STAMPED_ROWS, log);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('>copy cmd<');
  expect(html).toContain('data-copy="curl -L -H ');
  expect(html).toContain('https://cdn.test/naked.mp4"');
  expect(html).toContain('>copy url<');
});

test('curlLine carries the recorded headers, the URL and the earned name', async () => {
  const log = [];
  const { context } = loadConsole(STAMPED_ROWS, log);
  const line = context.curlLine(STAMPED_ROWS[0]);
  expect(line.startsWith('curl -L ')).toBe(true);
  expect(line).toContain(`-H 'User-Agent: Mozilla/5.0 (Windows NT 10.0) Chrome/131'`);
  expect(line).toContain(`-H 'Referer: https://justthegays.tv/p1'`);
  expect(line).toContain(`-H 'Range: bytes=0-'`);
  expect(line).toContain(`'https://cdn.gff.network/p/x.mp4?t=2&sig=abc'`);
  expect(line.endsWith(`-o 'clip x.mp4'`)).toBe(true);
  // The jar is sealed for a reason and expires before the paste lands.
  expect(line).not.toContain('s-3cret');
  // And no User-Agent is invented for a row the hub never stamped.
  expect(context.curlLine(STAMPED_ROWS[1])).toBe(`curl -L 'https://cdn.test/naked.mp4' -o 'out.bin'`);
});

test('an unparsable stamp still earns a curl, minus the headers', async () => {
  const log = [];
  const { context } = loadConsole(STAMPED_ROWS, log);
  const line = context.curlLine({ itemId: 'x', url: 'https://cdn.test/u.mp4', request: '{not json' });
  expect(line).toBe(`curl -L 'https://cdn.test/u.mp4' -o 'out.bin'`);
});

test('clicking copy writes the row command to the clipboard and says so', async () => {
  const written = [];
  const log = [];
  const { context, elements } = loadConsole(STAMPED_ROWS, log, undefined, {
    navigator: { clipboard: { writeText: async (text) => { written.push(text); } } }
  });
  await context.refreshJobs();
  const command = context.curlLine(STAMPED_ROWS[0]);
  const button = { dataset: { copy: command }, textContent: 'copy cmd', title: '' };
  const before = log.length;
  await elements.get('jobList').listeners.click({
    target: { closest: (selector) => (selector === '.copy-btn' ? button : null) }
  });
  expect(written).toEqual([command]);
  expect(button.textContent).toBe('copied');
  // A copy is a read of the row: the click itself spends no hub call at all.
  expect(log.length).toBe(before);
});

test('a refused clipboard says copy failed instead of lying', async () => {
  const log = [];
  const { context, elements } = loadConsole(STAMPED_ROWS, log, undefined, {
    navigator: { clipboard: { writeText: async () => { throw new Error('not focused'); } } }
  });
  await context.refreshJobs();
  const button = { dataset: { copy: 'curl -L' }, textContent: 'copy cmd', title: '' };
  await elements.get('jobList').listeners.click({
    target: { closest: (selector) => (selector === '.copy-btn' ? button : null) }
  });
  expect(button.textContent).toBe('copy failed');
  expect(button.title).toContain('clipboard');
});

test('a clipboard that does not exist falls through without claiming success', async () => {
  const log = [];
  const { context, elements } = loadConsole(STAMPED_ROWS, log, undefined, { navigator: {} });
  await context.refreshJobs();
  const button = { dataset: { copy: 'curl -L' }, textContent: 'copy url', title: '' };
  await elements.get('jobList').listeners.click({
    target: { closest: (selector) => (selector === '.copy-btn' ? button : null) }
  });
  // No navigator.clipboard and no document.execCommand in this vm: the honest
  // answer is a refusal, not a silent success.
  expect(button.textContent).toBe('copy failed');
});

// --- RT-DISPENSE -----------------------------------------------------------
// The console is /next's only client: three queued URLs per click, opened as
// blank tabs BEFORE the request (Chrome spends its one-shot user activation on
// the await), then filled from the hub's answer.

function dispenseFetch(log, reply, status) {
  return async (url, options) => {
    log.push({ url, options });
    if (String(url).includes('/api/jobs')) {
      return { ok: true, status: 200, json: async () => ROWS };
    }
    if (String(url).includes('/next')) {
      if (status && status !== 200) {
        return { ok: false, status, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => reply };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
}

function newTab() {
  const tab = { location: { href: '' }, closed: false };
  tab.close = () => { tab.closed = true; };
  return tab;
}

// Returns the fake window plus `opened`, the window.open results in order, so a
// test can still see the third popup after all three have been handed out.
function dispenseWindow(openResults) {
  const opened = [];
  const queue = openResults.slice();
  return {
    opened,
    window: {
      location: { origin: 'http://127.0.0.1:18790', search: '' },
      open: () => {
        const tab = queue.length ? queue.shift() : null;
        opened.push(tab);
        return tab;
      }
    }
  };
}

test('the dispense click posts /next and fills the tabs it opened first', async () => {
  const log = [];
  const disp = dispenseWindow([newTab(), newTab(), newTab()]);
  const { elements } = loadConsole(ROWS, log,
    dispenseFetch(log, { items: [{ url: 'https://cdn.test/1.mp4' }, { url: 'https://cdn.test/2.mp4' }], waiting: 1 }),
    { window: disp.window });
  await elements.get('presentNext').listeners.click({});
  const tabs = disp.opened;
  expect(tabs.length).toBe(3);
  const next = log.find((entry) => String(entry.url).includes('/next'));
  expect(next).toBeTruthy();
  expect(next.options.method).toBe('POST');
  expect(JSON.parse(next.options.body)).toEqual({ limit: 3, browser: 'chrome' });
  expect(next.options.headers.authorization).toBe('Bearer tok');
  expect(tabs[0].location.href).toBe('https://cdn.test/1.mp4');
  expect(tabs[1].location.href).toBe('https://cdn.test/2.mp4');
  // The third blank tab was never needed: closed again.
  expect(tabs[2].closed).toBe(true);
  expect(elements.get('presentState').textContent).toBe('opened 2 · 1 still waiting');
});

test('nothing waiting closes every tab and says the hub is idle, not dead', async () => {
  const log = [];
  const disp = dispenseWindow([newTab(), newTab(), newTab()]);
  const { elements } = loadConsole(ROWS, log,
    dispenseFetch(log, { items: [], waiting: 0, reclaimed: 2 }),
    { window: disp.window });
  await elements.get('presentNext').listeners.click({});
  const tabs = disp.opened;
  expect(tabs.every((tab) => tab.closed)).toBe(true);
  expect(tabs.every((tab) => tab.location.href === '')).toBe(true);
  // The lease count belongs in this sentence: the browser took them and never opened them.
  expect(elements.get('presentState').textContent).toBe('nothing waiting · 2 lease expired');
});

test('a popup blocked by the browser counts as blocked, never as opened', async () => {
  const log = [];
  // Third window.open returns null: popup blocking, not an error.
  const disp = dispenseWindow([newTab(), newTab(), null]);
  const { elements } = loadConsole(ROWS, log,
    dispenseFetch(log, {
      items: [{ url: 'https://cdn.test/1.mp4' }, { url: 'https://cdn.test/2.mp4' }, { url: 'https://cdn.test/3.mp4' }],
      waiting: 5
    }),
    { window: disp.window });
  await elements.get('presentNext').listeners.click({});
  expect(disp.opened[2]).toBeNull();
  expect(elements.get('presentState').textContent).toBe('opened 2 · 1 blocked · 5 still waiting');
});

test('a hub with no /next says restart it instead of claiming an empty queue', async () => {
  const log = [];
  const disp = dispenseWindow([newTab(), newTab(), newTab()]);
  const { elements } = loadConsole(ROWS, log,
    dispenseFetch(log, {}, 404),
    { window: disp.window });
  await elements.get('presentNext').listeners.click({});
  expect(disp.opened.every((tab) => tab.closed)).toBe(true);
  expect(elements.get('presentState').textContent).toBe('this hub has no /next - restart it');
});

test('a browser with no window.open refuses without spending a request', async () => {
  const log = [];
  const { elements } = loadConsole(ROWS, log, dispenseFetch(log, { items: [] }), {
    window: { location: { origin: 'http://127.0.0.1:18790', search: '' } }
  });
  await elements.get('presentNext').listeners.click({});
  expect(elements.get('presentState').textContent).toBe('this browser cannot open tabs');
  expect(log.filter((entry) => String(entry.url).includes('/next')).length).toBe(0);
});

// --- RT-DURATION -----------------------------------------------------------
// `took 4.2 s` on a finished row. attempts.ms has held per-try durations since
// RT-ATTEMPT and the row itself never had a run clock.

test('formatDuration says nothing for nothing, and the right thing for the rest', async () => {
  const { context } = loadConsole(ROWS, []);
  expect(context.formatDuration(null)).toBe('');
  expect(context.formatDuration(undefined)).toBe('');
  expect(context.formatDuration(0)).toBe('');
  expect(context.formatDuration('abc')).toBe('');
  expect(context.formatDuration(350)).toBe('350 ms');
  expect(context.formatDuration(4200)).toBe('4.2 s');
  expect(context.formatDuration(125000)).toBe('2m 5s');
});

test('a finished row says how long the run took', async () => {
  const rows = [{ itemId: 'item-d1', url: 'https://cdn.test/d1.mp4', status: 'complete',
                  bytesDone: 1024, durationMs: 4200 }];
  const { context, elements } = loadConsole(rows, []);
  await context.refreshJobs();
  expect(elements.get('jobList').innerHTML).toContain('took 4.2 s');
});

test('a row still running does not claim a duration it has not earned', async () => {
  // durationMs on a downloading row is the PREVIOUS try's number; printing it
  // would say the current run had already finished.
  const rows = [{ itemId: 'item-d2', url: 'https://cdn.test/d2.mp4', status: 'downloading',
                  bytesDone: 1024, bytesTotal: 4096, durationMs: 90000 }];
  const { context, elements } = loadConsole(rows, []);
  await context.refreshJobs();
  expect(elements.get('jobList').innerHTML).not.toContain('took 1m 30s');
});

test('an untimed row prints no duration rather than a false zero', async () => {
  const rows = [{ itemId: 'item-d3', url: 'https://cdn.test/d3.mp4', status: 'failed',
                  errorClass: 'not-found', errorCode: 'http-404', durationMs: null }];
  const { context, elements } = loadConsole(rows, []);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('not-found');
  expect(html).not.toContain('took ');
});

// --- RT-CARDS2 -------------------------------------------------------------
// RT-4XX gave the row an honest errorClass; the button had to stop offering a
// verb that cannot work for the classes where the URL, not the network, is dead.

test('a 404 or a refused request shape is treated as a dead link, not a hub fault', async () => {
  const log = [];
  const rows = [
    { itemId: 'x-404', jobId: 'job-x', url: 'https://cdn.test/a.mp4', status: 'failed',
      errorClass: 'not-found', errorCode: 'http-404' },
    { itemId: 'x-416', jobId: 'job-x', url: 'https://cdn.test/b.mp4', status: 'failed',
      errorClass: 'bad-request', errorCode: 'http-416' },
    // The transient shapes keep the plain verb: pressing Retry can actually help.
    { itemId: 'x-net', jobId: 'job-x', url: 'https://cdn.test/c.mp4', status: 'failed',
      errorClass: 'hub-offline', errorCode: 'ProxyError' }
  ];
  const { context, elements } = loadConsole(rows, log);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  // Two dead rows share the label; the ProxyError row is the only plain Retry.
  expect((html.match(/Retry dead link/g) || [])).toHaveLength(2);
  expect((html.match(/>Retry</g) || [])).toHaveLength(1);
  expect((html.match(/retry-dead-link/g) || [])).toHaveLength(2);
});

test('a dead link that does know its page still offers to open the page', async () => {
  const log = [];
  const rows = [{ itemId: 'x-page', jobId: 'job-x', url: 'https://cdn.test/d.mp4',
                  status: 'expired', errorClass: 'expired-url', errorCode: 'http-410',
                  pageUrl: 'https://justthegays.tv/p6921/trending-recent' }];
  const { context, elements } = loadConsole(rows, log);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('Re-open page');
  expect(html).not.toContain('Retry dead link');
  expect(html).toContain('data-reopen="https://justthegays.tv/p6921/trending-recent"');
});

// RT-SCAR: a complete row's error pair is a scar from an earlier try, not a verdict.
// Measured 2026-12-16: 35 of 430 live `complete` rows still carry an errorClass
// (31 bad-request/http-416, 3 engine-missing, 1 hub-offline/'interrupted: hub
// stopped'), every one last written on 2026-12-14 — the day jobs.complete_item
// started clearing both fields. Nothing rewrites a finished row, so the residue is
// permanent and a green row rendered "no widepipe engine configured for video/*".
// The fields stay in the database (most of those rows predate the attempts trail, so
// the scar is their only history); the row chip stops quoting them as a verdict.
const SCAR_ROWS = [
  { itemId: 'scar-1', jobId: 'job-s', url: 'https://cdn.test/s1.mp4', status: 'complete',
    progress: 100, errorClass: 'scar-class', errorCode: 'scar-code' },
  { itemId: 'scar-2', jobId: 'job-s', url: 'https://cdn.test/s2.mp4', status: 'failed',
    progress: 0, errorClass: 'live-class', errorCode: 'live-code' }
];

test('a complete row does not wear the scar of an earlier try', async () => {
  const log = [];
  const { context, elements } = loadConsole(SCAR_ROWS, log);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  // Both rows are on screen — the assertion below is about the error, not the row.
  expect(html).toContain('data-history="scar-1"');
  expect(html).toContain('data-history="scar-2"');
  // The failed row still says why it failed.
  expect(html).toContain('live-class: live-code');
  // The complete row does not quote its old failure at all.
  expect(html).not.toContain('scar-class');
  expect(html).not.toContain('scar-code');
});

// RT-DEADCARD: the Expired card's number has to stay the number its own filter
// returns, so it cannot quietly become the wider dead-link toll the hub
// measures. Measured 2026-12-16 on the live table: 56 rows had a link the origin
// answered Gone, 45 of them filed `expired` and 11 filed under Failed — so the
// card read 45 and a click on it could never show the other 11. The toll belongs
// in the note, and these pin the four arms of that decision: the gap disclosed,
// a gap that does not exist staying silent, an older hub with no `expiry`
// keeping the reason note untouched, and a note with no reason behind it not
// rendering "undefined".
function deadTollSummary(overrides) {
  const expired = overrides.expired === undefined ? 45 : overrides.expired;
  const summary = {
    total: 742,
    statusCounts: { queued: 15, downloading: 4, complete: 401, failed: 188, expired },
    toPresent: 15, atBrowser: 0, oldestUnpresentedAgeSec: 3723, bytesDone: 22182157045,
    reasons: [{ status: 'failed', errorClass: 'hub-offline', errorCode: 'http-410', count: 155 },
      { status: 'expired', errorClass: 'expired-url', errorCode: 'http-410', count: expired }],
    classCounts: { failed: [{ errorClass: 'hub-offline', count: 168 }],
      expired: [{ errorClass: 'expired-url', count: expired }] }
  };
  if (!overrides.noExpiry) {
    summary.expiry = { expired, afterStart: expired, whileQueued: 0,
      dead: overrides.dead === undefined ? 56 : overrides.dead,
      filedElsewhere: overrides.filedElsewhere === undefined ? 11 : overrides.filedElsewhere,
      unwitnessed: overrides.filedElsewhere === undefined ? 11 : overrides.filedElsewhere };
  }
  return summary;
}

async function loadWithSummary(summary) {
  const log = [];
  const rows = [{ itemId: 'd-1', url: 'https://cdn.test/1.mp4', status: 'expired',
    errorClass: 'expired-url', errorCode: 'http-410' }];
  const fetcher = async (url) => {
    log.push({ url });
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => rows };
    if (String(url).endsWith('/api/summary')) return { ok: true, status: 200, json: async () => summary };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const loaded = loadConsole(rows, log, fetcher);
  expect(await loaded.context.refreshSummary()).toBe(true);
  await loaded.context.refreshJobs();
  return loaded;
}

test('the Expired card keeps its filter count while the note carries the toll', async () => {
  const { elements } = await loadWithSummary(deadTollSummary({}));
  // Control: the number is still the status count, so the card's own filter
  // still matches what it prints.
  expect(elements.get('statExpired').textContent).toBe('45');
  // The gap and the hidden population, in one clause, ahead of the reason.
  expect(elements.get('noteExpired').textContent)
    .toBe('56 dead in all (11 filed elsewhere) · expired-url: http-410 ×45');
});

test('a toll equal to the card number adds nothing to read', async () => {
  const { elements } = await loadWithSummary(deadTollSummary({ dead: 45, filedElsewhere: 0 }));
  expect(elements.get('statExpired').textContent).toBe('45');
  expect(elements.get('noteExpired').textContent).toBe('expired-url: http-410 ×45');
});

test('a hub that sends no expiry keeps the reason-only note', async () => {
  const { elements } = await loadWithSummary(deadTollSummary({ noExpiry: true }));
  expect(elements.get('statExpired').textContent).toBe('45');
  expect(elements.get('noteExpired').textContent).toBe('expired-url: http-410 ×45');
});

test('a dead-link toll with no reason behind it renders alone, not undefined', async () => {
  const summary = deadTollSummary({ expired: 0 });
  summary.reasons = [];
  summary.classCounts = {};
  const { elements } = await loadWithSummary(summary);
  expect(elements.get('statExpired').textContent).toBe('0');
  expect(elements.get('noteExpired').textContent).toBe('56 dead in all (11 filed elsewhere)');
});
// RT-LANEPANEL: the lane panel now leads with the whole ledger in one request
// instead of rebuilding itself from whatever hosts happen to be queued. These
// arms pin the census path, the hub that predates /api/lanes, the empty ledger,
// and the overlapping-refresh race that used to blank the panel for a whole
// cache window.

function censusBody(over) {
  const body = {
    hosts: 2,
    allHosts: 2,
    records: 2,
    census: { demoted: 1, seen: 1 },
    truncated: false,
    entries: [
      { host: 'quiet.test',
        lanes: { Lane2Direct: { ok: 1, fail: 0, status: null, ts: 2000 } },
        states: { Lane2Direct: 'seen' },
        demotedOnly: false },
      { host: 'bad.test',
        lanes: { Lane3Widepipe: { ok: 4, fail: 61, status: 'engine-missing', ts: 3000 } },
        states: { Lane3Widepipe: 'demoted' },
        demotedOnly: true }
    ],
    rule: { demoteAfter: 3, ttlDays: 7 },
    generatedAt: '2026-12-16T00:00:00Z'
  };
  Object.assign(body, over || {});
  return body;
}

function laneFetcher(over) {
  const cfg = over || {};
  return async (url, options) => {
    cfg.log.push({ url, options });
    const u = String(url);
    if (u.endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => ROWS };
    if (u.endsWith('/api/lanes')) {
      if (cfg.noLanesRoute) return { ok: false, status: 405, json: async () => ({ error: 'unknown' }) };
      return { ok: true, status: 200, json: async () => cfg.lanes };
    }
    if (u.includes('/lane-stats?host=')) {
      return { ok: true, status: 200, json: async () => ({
        host: 'cdn.test',
        lanes: { Lane2Direct: { ok: 3, fail: 1, status: 'blocked', ts: 1000 } }
      }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
}

test('the lane panel leads with the whole ledger, in one authenticated request', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, laneFetcher({ log, lanes: censusBody() }));
  await context.refreshJobs();
  const html = elements.get('laneList').innerHTML;
  expect(html).toContain('bad.test');
  expect(html).toContain('61 failed');
  expect(html).toContain('demoted');
  // Demoted first, because that is the host the hub is working around right now.
  expect(html.indexOf('bad.test')).toBeLessThan(html.indexOf('quiet.test'));
  // demotedOnly earns its note here, so a one-lane host does not look fine.
  expect(html).toContain('nowhere to move the item');
  const updated = elements.get('laneUpdated').textContent;
  expect(updated).toContain('2 outcome(s)');
  expect(updated).toContain('2 host(s)');
  expect(updated).toContain('1 demoted');
  expect(log.filter(e => String(e.url).includes('/lane-stats?host=')).length).toBe(0);
  const census = log.filter(e => String(e.url).endsWith('/api/lanes'));
  expect(census.length).toBe(1);
  expect(census[0].options.headers.authorization).toBe('Bearer tok');
});

test('a hub that predates /api/lanes still gets its per-host lane panel', async () => {
  // The migration window again: the console is on disk, the hub is a process.
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, laneFetcher({ log, noLanesRoute: true }));
  await context.refreshJobs();
  const html = elements.get('laneList').innerHTML;
  expect(html).toContain('cdn.test');
  expect(html).toContain('3 ok / 1 failed');
  expect(html).toContain('blocked');
  // RT-LANEREGIME moved this copy: the count is of QUEUED hosts and the panel now
  // says so, because the heading above it promises the whole ledger.
  expect(elements.get('laneUpdated').textContent).toBe('1 queued host (no /api/lanes)');
});

test('an empty ledger says nothing is learned yet instead of going blank', async () => {
  const log = [];
  const empty = censusBody({ entries: [], hosts: 0, records: 0, census: {} });
  const { context, elements } = loadConsole(ROWS, log, laneFetcher({ log, lanes: empty }));
  await context.refreshJobs();
  expect(elements.get('laneList').innerHTML).toContain('Nothing learned yet');
  expect(elements.get('laneUpdated').textContent).toBe('Empty ledger');
});

test('the boot refresh and a second one cannot leave the lane panel blank', async () => {
  // RT-LANEPANEL falsifier: loading the console fires an un-awaited refreshJobs
  // (console.js:1814). Until the draw was single-flight, the second caller saw
  // the cache key the first had set and returned early while the first was
  // still awaiting, so an awaited refresh could report a panel nobody had drawn
  // yet - the panel blanked for a whole 30 s cache window.
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, laneFetcher({ log, noLanesRoute: true }));
  await context.refreshJobs();
  expect(elements.get('laneList').innerHTML).toContain('3 ok / 1 failed');
  expect(log.filter(e => String(e.url).includes('/lane-stats?host=')).length).toBe(1);
});
test('the lane panel says it is the ledger, not the current queue', () => {
  // RT-LANEPANEL: the panel changed scope, so the sentence beside its title had
  // to change with it. "Observed outcomes by host" alone reads like whatever is
  // queued now, which is exactly the claim the panel no longer makes.
  const shell = fs.readFileSync(
    path.join(__dirname, '..', 'hub', 'hub', 'ui', 'index.html'), 'utf8');
  const help = shell.match(/<p class="help">([^<]*ledger[^<]*)<\/p>/);
  expect(help).not.toBeNull();
  expect(help[0]).toContain('not only the current queue');
  expect(shell).toContain('id="laneUpdated"');
});
// RT-THRUCONSOLE: the console gained a Host rates panel fed by /api/throughput.
// These arms pin the hub's ranking (the page must not re-rank), the denominator
// beside the median, the two honest empties, and the single spend per page.

function throughputBody(over) {
  const body = {
    hosts: [
      { host: 'slow.test', pulls: 246, timed: 39, bytes: 21808516130,
        mbps: 1.59, mbpsLow: 0.598, mbpsHigh: 2.484 },
      { host: 'quiet.test', pulls: 5, timed: 5, bytes: 1000000,
        mbps: 12.0, mbpsLow: 8.0, mbpsHigh: 20.0 }
    ],
    window: 1500,
    windowRows: 650,
    timedRows: 114,
    rowsPerHost: 20,
    filtered: false,
    generatedAt: '2026-12-16T00:00:00Z'
  };
  Object.assign(body, over || {});
  return body;
}

function rateFetcher(over) {
  const cfg = over || {};
  return async (url, options) => {
    cfg.log.push({ url, options });
    const u = String(url);
    if (u.endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => ROWS };
    if (u.includes('/api/throughput')) {
      if (cfg.status) return { ok: cfg.status === 200, status: cfg.status, json: async () => ({ error: 'unknown' }) };
      return { ok: true, status: 200, json: async () => cfg.body };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
}

test('the host-rate panel keeps the hub ranking and names its denominator', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, rateFetcher({ log, body: throughputBody() }));
  await context.refreshJobs();
  const html = elements.get('rateList').innerHTML;
  expect(html).toContain('slow.test');
  expect(html).toContain('quiet.test');
  // Bytes first, because the hub ranked them and the page has no second opinion.
  expect(html.indexOf('slow.test')).toBeLessThan(html.indexOf('quiet.test'));
  expect(html).toContain('1.6 Mbps median');
  expect(html).toContain('39 of 246 pull(s) timed');
  expect(html).toContain('0.6 \u2013 2.5 Mbps');
  // The tally beside the title is the coverage line, not a host count.
  expect(elements.get('ratesUpdated').textContent).toBe('114 of 650 row(s) timed');
  const asked = log.filter(e => String(e.url).includes('/api/throughput'));
  expect(asked.length).toBe(1);
  expect(asked[0].options.headers.authorization).toBe('Bearer tok');
});

test('a hub with no /api/throughput says so instead of showing an empty list', async () => {
  // The migration window: an older hub answers 405 for the route, and an empty
  // panel would read as "this hub is idle" - a different, less actionable claim.
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, rateFetcher({ log, status: 405 }));
  await context.refreshJobs();
  expect(elements.get('ratesUpdated').textContent).toBe('Not reported (restart the hub)');
  expect(elements.get('rateList').innerHTML).toContain('no /api/throughput');
});

test('nothing timed yet names the run clock instead of showing zeros', async () => {
  const log = [];
  const empty = throughputBody({ hosts: [], timedRows: 0 });
  const { context, elements } = loadConsole(ROWS, log, rateFetcher({ log, body: empty }));
  await context.refreshJobs();
  expect(elements.get('rateList').innerHTML).toContain('Nothing timed yet');
  expect(elements.get('rateList').innerHTML).toContain('V19');
  expect(elements.get('ratesUpdated').textContent).toBe('0 of 650 row(s) timed');
});

test('the rate request is spent once per page, not once per refresh', async () => {
  const log = [];
  const { context } = loadConsole(ROWS, log, rateFetcher({ log, body: throughputBody() }));
  await context.refreshJobs();
  await context.refreshJobs();
  await context.refreshHostRates();
  expect(log.filter(e => String(e.url).includes('/api/throughput')).length).toBe(1);
});
test('the host-rate panel exists in the shell with its tally and its help line', () => {
  // The panel is the point of the route; a console.js that renders into an id
  // nobody shipped would pass every arm above and still show nothing.
  const shell = fs.readFileSync(
    path.join(__dirname, '..', 'hub', 'hub', 'ui', 'index.html'), 'utf8');
  expect(shell).toContain('id="rateList"');
  expect(shell).toContain('id="ratesUpdated"');
  expect(shell).toContain('Host rates');
  const help = shell.match(/<p class="help">([^<]*timed[^<]*)<\/p>/);
  expect(help).not.toBeNull();
});


// RT-WIREPANEL: the sidebar had the hub's Egress POSTURE (what it means to do
// with its IP) and no OUTCOME line (where its bytes actually went), so
// "hidden" could read green while the table said the bytes never rode an exit.
// The panel is drawn from the /api/summary the page already polls, so it must
// not spend a request. These arms pin the shared hop vocabulary, the silence
// buckets that are not hops, the coverage denominator, the exit-proof tail, the
// two honest empties, and the shell that makes the render visible.

function wireSummary(over) {
  const body = {
    total: 650,
    statusCounts: { complete: 467, failed: 71 },
    routes: {
      engine: 64, 'socks5h://127.0.0.1:9055': 50, weird: 3, '(unstamped)': 536
    },
    offered: {
      'socks5h://127.0.0.1:9055': 40, home: 10, '(unoffered)': 600
    },
    routeAudit: {
      stamped: 114, unstamped: 536, movedStamped: 42, movedUnstamped: 425,
      bytesStamped: 6332052889, bytesUnstamped: 19327352832,
      rowsUnproxied: 56, bytesUnproxied: 3543348224,
      recentMoved: 50, recentStamped: 42, recentUnproxied: 8
    }
  };
  Object.assign(body, over || {});
  return body;
}

function wireFetcher(log, body) {
  return async (url, options) => {
    log.push({ url, options });
    const u = String(url);
    if (u.endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => ROWS };
    if (u.endsWith('/api/summary')) return { ok: true, status: 200, json: async () => body };
    return { ok: true, status: 200, json: async () => ({}) };
  };
}

test('the wire panel says which hop served, in the CLI vocabulary, with the stored value behind it', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, wireFetcher(log, wireSummary()));
  await context.refreshSummary();
  const hops = elements.get('wireHops');
  // Ranked by count, silence separated, and - since RT-HOPWORD - a route the
  // hub cannot name is printed as stored instead of being called tor. An
  // honest update of my own RT-WIREPANEL pin, which locked in the fallback:
  // the word and the stored value are now the same string for `weird`, and
  // that is the point - shorthand must not invent a hop.
  expect(hops.textContent).toBe('engine 64, tor:9055 50, weird 3  |  536 unstamped');
  // The word is shorthand; the title is what the hub actually stored.
  expect(hops.title).toBe('engine 64, socks5h://127.0.0.1:9055 50, weird 3');
});

test('the offered line separates what was on the table from what served', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, wireFetcher(log, wireSummary()));
  await context.refreshSummary();
  const offers = elements.get('wireOffers');
  expect(offers.textContent).toBe('tor:9055 40, home 10  |  600 unoffered');
  expect(offers.title).toBe('socks5h://127.0.0.1:9055 40, home 10');
});

test('coverage carries its denominator and the recent window carries the verdict', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, wireFetcher(log, wireSummary()));
  await context.refreshSummary();
  expect(elements.get('wireAudit').textContent).toBe(
    '114 stamped / 536 unstamped, of which 425 pulled bytes (18.0 GB)'
    + '  |  last 50 moving rows: 8 unstamped');
  // RT-EGRESS-TRUTH wording: no exit proof, not "never touched the exit", and
  // the live window - not the mechanism - decides the tail.
  expect(elements.get('wireProof').textContent).toBe(
    '3.3 GB on 56 row(s) rides a hop with no exit proof (engine/home/bypassed)'
    + ' - 8 of the last 50 moving rows still do');
});

test('a clean recent window says so instead of naming a fixed mechanism', async () => {
  const log = [];
  const audit = Object.assign({}, wireSummary().routeAudit,
                              { recentUnproxied: 0, rowsUnproxied: 4, bytesUnproxied: 1024 });
  const { context, elements } = loadConsole(ROWS, log, wireFetcher(log, wireSummary({ routeAudit: audit })));
  await context.refreshSummary();
  expect(elements.get('wireProof').textContent).toContain('none of the last 50 moving rows');
  expect(elements.get('wireProof').textContent).not.toContain('WIDEPIPE_SOCKS_PROXY');
});

test('an attributed corpus with no unattributed bytes says so rather than going blank', async () => {
  const log = [];
  const audit = Object.assign({}, wireSummary().routeAudit, { rowsUnproxied: 0 });
  const { context, elements } = loadConsole(ROWS, log, wireFetcher(log, wireSummary({ routeAudit: audit })));
  await context.refreshSummary();
  expect(elements.get('wireProof').textContent)
    .toBe('Every attributed byte rode a hop that can prove an exit');
});

test('an older hub that never heard of routes or offers says so, twice', async () => {
  // The migration window again: a blank panel would read as "this hub moved no
  // bytes", which is a different and much calmer claim than "this build cannot
  // tell you where they went".
  const log = [];
  const body = wireSummary();
  delete body.routes;
  delete body.offered;
  delete body.routeAudit;
  const { context, elements } = loadConsole(ROWS, log, wireFetcher(log, body));
  await context.refreshSummary();
  expect(elements.get('wireHops').textContent).toBe('Not reported (restart the hub)');
  expect(elements.get('wireOffers').textContent).toBe('Not reported (restart the hub)');
  expect(elements.get('wireAudit').textContent).toBe('No coverage reported (restart the hub)');
  expect(elements.get('wireProof').textContent).toBe('Nothing attributed yet - no hop to prove');
});

test('the wire panel spends no request - it rides the summary the page already polls', async () => {
  // The guard half alone would pass with no panel at all, so the render is
  // asserted in the same arm: the lines must be filled AND nothing new was asked.
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, wireFetcher(log, wireSummary()));
  await context.refreshSummary();
  expect(elements.get('wireHops').textContent).toContain('tor:9055 50');
  const urls = log.map(entry => String(entry.url));
  expect(urls.some(u => /\/api\/(routes|offers|wire|hop)$/.test(u))).toBe(false);
  expect(urls.filter(u => u.endsWith('/api/summary')).length).toBeGreaterThan(0);
});

test('the wire panel exists in the shell with all four lines and its heading', () => {
  // A renderer that writes into ids nobody shipped passes every arm above and
  // still shows an operator nothing.
  const shell = fs.readFileSync(
    path.join(__dirname, '..', 'hub', 'hub', 'ui', 'index.html'), 'utf8');
  ['wireHops', 'wireOffers', 'wireAudit', 'wireProof'].forEach((id) => {
    expect(shell).toContain(`id="${id}"`);
  });
  expect(shell).toContain('id="wireTitle"');
  expect(shell).toContain('>Wire</h2>');
});



// RT-PROBE (page half): the console can now ask "is it still dead?" without a
// shell. The hub does the fetching, so the reading is the hub's exit and not the
// browser's. These arms pin the cohort that gets the button, the one request per
// click, the hub's words used wherever the hub has them, and the empty that
// names a stale hub instead of looking like a dead URL.

function probeFetcher(log, spec) {
  const cfg = spec || {};
  return async (url, options) => {
    log.push({ url, options });
    const u = String(url);
    if (u.endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => ROWS };
    if (u.includes('/api/probe')) {
      if (cfg.status) return { ok: cfg.status === 200, status: cfg.status, json: async () => ({ error: 'bad-request' }) };
      return { ok: true, status: 200, json: async () => cfg.body };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
}

function probeButton(url, itemId) {
  return { disabled: false, dataset: { probe: url, probeItem: itemId } };
}

function clickProbe(context, button) {
  const listener = context.elements.get('jobList').listeners.click;
  return listener({
    target: { closest: (selector) => (selector === '.probe-btn' ? button : null) }
  });
}

test('a dead-link row carries the question and a place for the answer', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, probeFetcher(log, { body: {} }));
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  // item-4 is the fixture's `failed` row - the cohort where the question lives.
  expect(html).toContain('class="probe-btn"');
  expect(html).toContain('data-probe="https://cdn.test/e.mp4"');
  expect(html).toContain('data-probe-item="item-4"');
  expect(html).toContain('Is it dead?');
  expect(html).toContain('id="probe-item-4"');
  // item-2 is complete: nothing about its URL is waiting on a link.
  expect(html).not.toContain('data-probe="https://cdn.test/b.mp4"');
  // The third file this route touches: an unstyled answer would sit in the row
  // like a status change, and a probe is a question, not one.
  const css = fs.readFileSync(
    path.join(__dirname, '..', 'hub', 'hub', 'ui', 'console.css'), 'utf8');
  expect(css).toContain('.probe-out');
});

test('one click spends one ask and writes the hub answer into its own row', async () => {
  const log = [];
  const body = { status: 404, contentType: 'text/html', bytesTotal: null,
                 hop: 'socks5h://127.0.0.1:9055', ms: 842,
                 url: 'https://cdn.test/e.mp4', finalUrl: 'https://cdn.test/e.mp4' };
  const { context, elements } = loadConsole(ROWS, log, probeFetcher(log, { body }));
  await context.refreshJobs();
  const button = probeButton('https://cdn.test/e.mp4', 'item-4');
  await clickProbe({ elements }, button);
  const asked = log.filter(entry => String(entry.url).includes('/api/probe'));
  expect(asked.length).toBe(1);
  expect(asked[0].url).toContain('url=https%3A%2F%2Fcdn.test%2Fe.mp4');
  expect(asked[0].options.headers.authorization).toBe('Bearer tok');
  expect(elements.get('probe-item-4').textContent)
    .toBe('404 · size not declared · via tor:9055 · 842 ms');
  expect(button.disabled).toBe(false);
});

test('a declared size is rendered by the page formatter, not a raw byte count', async () => {
  const log = [];
  const body = { status: 200, contentType: 'video/mp4', bytesTotal: 103518,
                 hop: 'home', ms: 61 };
  const { context, elements } = loadConsole(ROWS, log, probeFetcher(log, { body }));
  await context.refreshJobs();
  await clickProbe({ elements }, probeButton('https://cdn.test/e.mp4', 'item-4'));
  expect(elements.get('probe-item-4').textContent)
    .toBe('200 · 101.1 KB declared · via home · 61 ms');
});

test('a wire that answered nothing is reported as an answer of its own', async () => {
  const log = [];
  const body = { error: 'probe-failed', code: 'ConnectionError', hop: 'home', ms: 12 };
  const { context, elements } = loadConsole(ROWS, log, probeFetcher(log, { body }));
  await context.refreshJobs();
  await clickProbe({ elements }, probeButton('https://cdn.test/e.mp4', 'item-4'));
  expect(elements.get('probe-item-4').textContent)
    .toBe('no answer (ConnectionError) · via home · 12 ms');
});

test('a hub older than the route says so rather than reading as a dead URL', async () => {
  // The migration window, third time: blank text here would tell the operator
  // the link is gone when what is missing is the hub's ability to check.
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, probeFetcher(log, { status: 405 }));
  await context.refreshJobs();
  await clickProbe({ elements }, probeButton('https://cdn.test/e.mp4', 'item-4'));
  expect(elements.get('probe-item-4').textContent).toBe('hub cannot probe (restart it)');
});

test('a double click on a slow exit does not queue a second probe', async () => {
  const log = [];
  const body = { status: 200, bytesTotal: 1024, hop: 'home', ms: 5 };
  const { context, elements } = loadConsole(ROWS, log, probeFetcher(log, { body }));
  await context.refreshJobs();
  const button = probeButton('https://cdn.test/e.mp4', 'item-4');
  await Promise.all([
    clickProbe({ elements }, button),
    clickProbe({ elements }, button)
  ]);
  expect(log.filter(entry => String(entry.url).includes('/api/probe')).length).toBe(1);
});

// RT-PROBEKEEP: the answer used to live in the <span>, and the <span> lived inside
// jobList, which the five-second poll rebuilds wholesale. On a Tor exit where a
// probe takes longer than the poll, that meant the answer was painted and then
// erased without the operator seeing it, and the double-click guard went with it
// because it sat on a button element the page had already thrown away. These arms
// pin the map instead: the repaint re-seeds the span from the page's memory, a row
// nobody probed stays blank, one row's answer never lands in another row's span,
// and a note that is still true when the paint lands keeps both its text and its
// guard.


function probeBody(over) {
  return Object.assign({ contentType: 'text/html', bytesTotal: null,
                         hop: 'socks5h://127.0.0.1:9055',
                         url: 'https://cdn.test/e.mp4',
                         finalUrl: 'https://cdn.test/e.mp4' }, over || {});
}

const DOT = ' \u00b7 ';

test('a probe answer survives the repaint that replaces its row', async () => {
  // The falsifier for this arm is the whole defect: at HEAD the span is rendered
  // empty every time, so the second refreshJobs() erases the answer.
  const log = [];
  const body = probeBody({ status: 404, ms: 842 });
  const { context, elements } = loadConsole(ROWS, log, probeFetcher(log, { body }));
  await context.refreshJobs();
  await clickProbe({ elements }, probeButton('https://cdn.test/e.mp4', 'item-4'));
  const answer = elements.get('probe-item-4').textContent;
  expect(answer).toBe(['404', 'size not declared', 'via tor:9055', '842 ms'].join(DOT));
  await context.refreshJobs();
  expect(elements.get('jobList').innerHTML)
    .toContain('<span class="probe-out" id="probe-item-4">' + answer + '</span>');
  expect(elements.get('probe-item-4').textContent).toBe(answer);
});

test('a row nobody probed renders an empty answer', async () => {
  // Control: the map must not leak a default, or every row reads as probed.
  const log = [];
  const body = probeBody({ status: 404, ms: 842 });
  const { context, elements } = loadConsole(ROWS, log, probeFetcher(log, { body }));
  await context.refreshJobs();
  await clickProbe({ elements }, probeButton('https://cdn.test/e.mp4', 'item-4'));
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('<span class="probe-out" id="probe-item-7"></span>');
  expect(html).not.toContain('undefined');
});

test('each row keeps its own answer', async () => {
  // Keyed per itemId, not a single global note: two dead links on one page get two
  // readings, and the second probe must not overwrite the first.
  const log = [];
  let next = null;
  const fetcher = async (url, options) => {
    log.push({ url, options });
    const u = String(url);
    if (u.endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => ROWS };
    if (u.includes('/api/probe')) return { ok: true, status: 200, json: async () => next };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(ROWS, log, fetcher);
  await context.refreshJobs();
  next = probeBody({ status: 404, ms: 842 });
  await clickProbe({ elements }, probeButton('https://cdn.test/e.mp4', 'item-4'));
  next = probeBody({ status: 403, ms: 33, url: 'https://cdn.test/h.mp4',
                     finalUrl: 'https://cdn.test/h.mp4' });
  await clickProbe({ elements }, probeButton('https://cdn.test/h.mp4', 'item-7'));
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('<span class="probe-out" id="probe-item-4">'
    + ['404', 'size not declared', 'via tor:9055', '842 ms'].join(DOT) + '</span>');
  expect(html).toContain('<span class="probe-out" id="probe-item-7">'
    + ['403', 'size not declared', 'via tor:9055', '33 ms'].join(DOT) + '</span>');
});

test('a probe still in flight keeps its note through the paint and spends no second ask', async () => {
  // The in-flight note is a value in the same map, so the paint re-seeds it AND the
  // guard survives: this replaces RT-PROBEUI's dataset.busy double-click proof,
  // which could not survive a button the poll had already replaced.
  const log = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const fetcher = async (url, options) => {
    log.push({ url, options });
    const u = String(url);
    if (u.endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => ROWS };
    if (u.includes('/api/probe')) {
      await gate;
      return { ok: true, status: 200,
               json: async () => probeBody({ status: 403, ms: 33 }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(ROWS, log, fetcher);
  await context.refreshJobs();
  const button = probeButton('https://cdn.test/e.mp4', 'item-4');
  const first = clickProbe({ elements }, button);
  await context.refreshJobs();
  expect(elements.get('jobList').innerHTML)
    .toContain('<span class="probe-out" id="probe-item-4">probing...</span>');
  await clickProbe({ elements }, button);
  const asked = log.filter((entry) => String(entry.url).includes('/api/probe'));
  expect(asked.length).toBe(1);
  release();
  await first;
  expect(elements.get('probe-item-4').textContent)
    .toBe(['403', 'size not declared', 'via tor:9055', '33 ms'].join(DOT));
  expect(elements.get('jobList').innerHTML)
    .toContain('<span class="probe-out" id="probe-item-4">probing...</span>');
});

// RT-IDLEPAINT: the poll rebuilt jobList every five seconds whether the hub
// answered with anything new or not. At idle - the state a human actually reads
// the list in - the markup was byte-identical, so each paint threw away the
// operator's text selection, the hover, the in-list scroll, and restarted the
// 1.6 s indeterminate sweep on rows that were merely waiting. The mechanism is
// one assignment, so these arms count assignments rather than trust the claim.


function watchPaints(list) {
  let writes = 0;
  let value = list.innerHTML;
  Object.defineProperty(list, 'innerHTML', {
    configurable: true,
    get: () => value,
    set: (next) => { writes += 1; value = String(next); }
  });
  return {
    reset() { writes = 0; },
    get writes() { return writes; },
    get html() { return value; }
  };
}

test('an unchanged list is not repainted, so the poll stops eating the page', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log);
  await context.refreshJobs();
  const paint = watchPaints(elements.get('jobList'));
  await context.refreshJobs();
  await context.refreshJobs();
  expect(paint.writes).toBe(0);
  // The skip must not be a clear: the rows are still the rows.
  expect(paint.html).toContain('data-item="item-1"');
});

test('a list that did change repaints exactly once', async () => {
  // Control for the arm above: a guard that never paints would pass it too.
  const log = [];
  let rows = ROWS.map((row) => Object.assign({}, row));
  const fetcher = async (url) => {
    const u = String(url);
    if (u.endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => rows };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(rows, log, fetcher);
  await context.refreshJobs();
  const paint = watchPaints(elements.get('jobList'));
  rows = rows.map((row) => (row.itemId === 'item-3'
    ? Object.assign({}, row, { progress: 43 }) : row));
  await context.refreshJobs();
  expect(paint.writes).toBe(1);
  await context.refreshJobs();
  expect(paint.writes).toBe(1);
});

test('the guard does not swallow a filter change or the empty answer', async () => {
  // Both jobList writers are guarded, including the one on the early return.
  const log = [];
  const { context, elements } = loadConsole(ROWS, log);
  await context.refreshJobs();
  const paint = watchPaints(elements.get('jobList'));
  elements.get('statusFilter').value = 'failed';
  await context.refreshJobs();
  expect(paint.writes).toBe(1);
  // data-item only rides a row that carries Cancel, so the settled failed row
  // is pinned by its probe button and the live row by its Cancel attribute.
  expect(paint.html).toContain('data-probe-item="item-4"');
  expect(paint.html).not.toContain('data-item="item-1"');
  elements.get('statusFilter').value = 'not-a-status';
  await context.refreshJobs();
  expect(paint.writes).toBe(2);
  expect(paint.html).toContain('No downloads match these filters');
  elements.get('statusFilter').value = 'all';
  await context.refreshJobs();
  expect(paint.writes).toBe(3);
  expect(paint.html).toContain('data-item="item-1"');
});

// RT-HOPWORD: the console and the CLI share one hop vocabulary, and both used to
// answer any route they did not recognise with 'tor' - the single word an
// operator reads as "the hub was hidden". These arms pin the shared rule through
// the probe line, which is the shortest path from a stored route value to text.

test('a hop the hub cannot name is printed as stored, not called tor', async () => {
  const cases = [
    ['socks5h://127.0.0.1:9055', 'via tor:9055'],
    ['http://privoxy.test:8118', 'via http:8118'],
    ['127.0.0.1:9055', 'via proxy:9055'],
    ['weird', 'via weird']
  ];
  // Awaited in a loop, not forEach: a forEach body is never awaited, so the
  // assertions would report green whatever the page rendered.
  for (const [stored, claimed] of cases) {
    const log = [];
    const body = { status: 404, contentType: 'text/html', bytesTotal: null,
                   hop: stored, ms: 5,
                   url: 'https://cdn.test/e.mp4', finalUrl: 'https://cdn.test/e.mp4' };
    const { context, elements } = loadConsole(ROWS, log, probeFetcher(log, { body }));
    await context.refreshJobs();
    await clickProbe({ elements }, probeButton('https://cdn.test/e.mp4', 'item-4'));
    expect(elements.get('probe-item-4').textContent).toContain(claimed);
  }
});

// RT-PANELORDER: the console grew one panel at a time (queue, cards, lanes,
// host rates, wire, plans, throughput, probe) and nobody ever asked what one
// honest screen looks like. These arms pin the decision, not the decoration:
// the page must read counters -> the reason -> the queue -> the staging tool,
// the sidebar must answer "where did my bytes go" before it answers "what did
// we learn about this host", the card and the select must use ONE word for the
// same state, and the reason line must be derived from numbers the page already
// has — never from a value this test invents.

const SHELL = fs.readFileSync(
  path.join(__dirname, '..', 'hub', 'hub', 'ui', 'index.html'), 'utf8');

function inOrder(needles) {
  const at = needles.map((needle) => SHELL.indexOf(needle));
  at.forEach((value, i) => {
    if (value < 0) throw new Error(`index.html has no ${needles[i]}`);
  });
  return at;
}

test('the console reads counters, then the reason, then the queue, then the staging tool', () => {
  const at = inOrder(['id="statCards"', 'id="queueWhy"', 'id="jobList"', 'class="plans-box"']);
  expect(at[0]).toBeLessThan(at[1]);
  expect(at[1]).toBeLessThan(at[2]);
  expect(at[2]).toBeLessThan(at[3]);
});

test('Crawl plans no longer sits between the counters and the queue it stages into', () => {
  // The failure this pins: a name field, a three-row textarea, a chip tray and
  // a details block pushed the answer to "what is happening" off the fold. The
  // claim is the whole dashboard first, so an arm that only checks "after the
  // cards" is not enough — the old layout already satisfied that.
  const at = inOrder(['class="dashboard-grid"', 'id="jobList"', 'class="plans-box"']);
  expect(at[0]).toBeLessThan(at[2]);
  expect(at[1]).toBeLessThan(at[2]);
});

test('the sidebar answers where the bytes went before what was learned about them', () => {
  const at = inOrder(['id="wireTitle"', 'id="laneTitle"', 'id="ratesTitle"', 'id="healthTitle"']);
  expect(at[0]).toBeLessThan(at[1]);
  expect(at[1]).toBeLessThan(at[2]);
  expect(at[2]).toBeLessThan(at[3]);
});

test('the To present state uses one word in the card and in the filter', () => {
  // RT-CARDS made the card the primary filter and #statusFilter the single
  // source of truth; a card labelled "To present" that opened a select reading
  // "Waiting for a browser" was the same state under two names.
  expect(SHELL).toContain('<div class="label">To present</div>');
  expect(SHELL).toMatch(/<option value="toPresent">To present/);
  expect(SHELL).not.toContain('Waiting for a browser</option>');
});

test('the reason line names the browser pass when nothing is pulling', async () => {
  const log = [];
  const summary = {
    total: 214,
    statusCounts: { downloading: 0, complete: 180, failed: 12, expired: 4 },
    toPresent: 18, atBrowser: 0, oldestUnpresentedAgeSec: 600, bytesDone: 4000000000
  };
  const fetcher = async (url) => {
    log.push({ url });
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => [] };
    if (String(url).endsWith('/api/summary')) return { ok: true, status: 200, json: async () => summary };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole([], log, fetcher);
  expect(await context.refreshSummary()).toBe(true);
  expect(elements.get('queueWhy').textContent)
    .toBe('Nothing pulling — 18 stored URL(s) are waiting for a browser pass; '
      + 'only a browser can mint the signed link');
});

test('the reason line counts what is moving and never states a zero', async () => {
  const log = [];
  const summary = {
    total: 200,
    statusCounts: { downloading: 4, complete: 180 },
    toPresent: 0, atBrowser: 0, bytesDone: 4000000000
  };
  const fetcher = async (url) => {
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => [] };
    if (String(url).endsWith('/api/summary')) return { ok: true, status: 200, json: async () => summary };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole([], log, fetcher);
  await context.refreshSummary();
  expect(elements.get('queueWhy').textContent).toBe('4 pulling now');
  expect(elements.get('queueWhy').textContent).not.toContain(' 0');
});

test('the reason line keeps the backlog in sight while bytes are moving', async () => {
  const log = [];
  const summary = {
    total: 200,
    statusCounts: { downloading: 3, complete: 180 },
    toPresent: 61, atBrowser: 2, bytesDone: 4000000000
  };
  const fetcher = async (url) => {
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => [] };
    if (String(url).endsWith('/api/summary')) return { ok: true, status: 200, json: async () => summary };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole([], log, fetcher);
  await context.refreshSummary();
  expect(elements.get('queueWhy').textContent)
    .toBe('3 pulling now · 61 stored URL(s) still waiting for a browser pass');
});

test('an idle library reads as idle, not as a fault', async () => {
  const log = [];
  const summary = {
    total: 196,
    statusCounts: { complete: 190, failed: 6 },
    toPresent: 0, atBrowser: 0, bytesDone: 4000000000
  };
  const fetcher = async (url) => {
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => [] };
    if (String(url).endsWith('/api/summary')) return { ok: true, status: 200, json: async () => summary };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole([], log, fetcher);
  await context.refreshSummary();
  expect(elements.get('queueWhy').textContent).toBe('Nothing in flight');
});

test('a hub with no /api/summary still gets a reason line, built from the rows', async () => {
  // The old live hub answers 404 on /api/summary, and the row path is what it
  // gets. The reason is not a summary-only luxury: the three counts it needs
  // are already in the row tally.
  const log = [];
  const rows = [
    { itemId: 'r-1', url: 'https://cdn.test/1.mp4', status: 'queued' },
    { itemId: 'r-2', url: 'https://cdn.test/2.mp4', status: 'queued' },
    { itemId: 'r-3', url: 'https://cdn.test/3.mp4', status: 'complete' }
  ];
  const fetcher = async (url) => {
    log.push({ url });
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => rows };
    if (String(url).endsWith('/api/summary')) return { ok: false, status: 404, json: async () => ({ error: 'not-found' }) };
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(rows, log, fetcher);
  await context.refreshJobs();
  expect(await context.refreshSummary()).toBe(false);
  expect(elements.get('queueWhy').textContent)
    .toContain('2 stored URL(s) are waiting for a browser pass');
});

// RT-INSTANCE: `version` has read v0.1.0 for every build this session, so it
// cannot tell a running hub from a stale one. That single ambiguity is what made
// five shipped surfaces look broken: the console was talking to a process older
// than the code, and nothing on the screen said which hub was answering. The id
// is minted at boot, so it also proves a restart happened.

test('the health panel names the hub that answered, because version cannot', async () => {
  const log = [];
  const fetcher = async (url) => {
    log.push({ url });
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => ROWS };
    if (String(url).endsWith('/health')) {
      return { ok: true, status: 200, json: async () => ({
        version: '0.1.0', uptime: 14981, port: 18790, instance: 'c90c36647563'
      }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(ROWS, log, fetcher);
  await context.refreshJobs();
  // The trap stated as an assertion: two builds of this hub share a version, so
  // matching versions are not evidence of a current build.
  expect(elements.get('healthVersion').textContent).toBe('0.1.0');
  expect(elements.get('healthInstance').textContent).toBe('c90c36647563');
});

test('a hub older than the instance field says so instead of drawing a blank', async () => {
  const log = [];
  const fetcher = async (url) => {
    log.push({ url });
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => ROWS };
    if (String(url).endsWith('/health')) {
      return { ok: true, status: 200, json: async () => ({
        version: '0.1.0', uptime: 100, port: 18790
      }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(ROWS, log, fetcher);
  await context.refreshJobs();
  // The house fallback phrase, shared with retention, boot log and the Wire panel.
  expect(elements.get('healthInstance').textContent).toBe('Not reported (restart the hub)');
});

test('This hub is listed under Version, where an operator looks for identity', () => {
  const at = [SHELL.indexOf('id="healthVersion"'), SHELL.indexOf('id="healthInstance"'),
    SHELL.indexOf('id="healthUptime"')];
  at.forEach((value) => expect(value).toBeGreaterThan(-1));
  expect(at[0]).toBeLessThan(at[1]);
  expect(at[1]).toBeLessThan(at[2]);
});

// RT-LANEREGIME: the panel's help text promises "Observed outcomes by host, from
// the whole ledger — not only the current queue". It only keeps that promise when
// /api/lanes answers. The running hub answers 405 for it (the OPTIONS catch-all),
// so the panel silently falls back to one /lane-stats request per QUEUED host —
// and with an empty queue it drew "No hosts in the current queue" and
// "No host history", which reads as "nothing has been learned" while the ledger
// holds 31 host/lane records. The heading stayed identical across both regimes,
// so the operator had no way to know which claim they were being given.

function laneRegimeFetcher(routes, log) {
  return async (url) => {
    if (log) log.push({ url });
    if (String(url).endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => ROWS };
    if (String(url).endsWith('/api/lanes')) {
      return routes
        ? { ok: true, status: 200, json: async () => ({
            entries: [{ host: 'cdn.gff.network', lanes: { Lane2Direct: { ok: 37, fail: 160, status: 'unavailable', ts: 2 } },
                        states: { Lane2Direct: 'demoted' }, demotedOnly: false }],
            census: { demoted: 1 }, records: 31, hosts: 23, allHosts: 23, truncated: false
          }) }
        : { ok: false, status: 405, json: async () => ({ detail: 'Method Not Allowed' }) };
    }
    if (String(url).includes('/lane-stats?host=')) {
      return { ok: true, status: 200, json: async () => ({
        host: 'cdn.test', lanes: { Lane2Direct: { ok: 3, fail: 1, status: 'ok', ts: 1000 } }
      }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
}

test('a hub with no /api/lanes labels the lane panel by what it actually read', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, laneRegimeFetcher(false, log));
  await context.refreshJobs();
  expect(elements.get('laneUpdated').textContent).toMatch(/queued host/i);
  expect(elements.get('laneUpdated').textContent).toContain('/api/lanes');
  // the fallback really is per-host fan-out, which is what makes the label matter
  expect(log.some(entry => String(entry.url).includes('/lane-stats?host='))).toBe(true);
});

test('an empty queue on an old hub does not read as nothing learned', async () => {
  const log = [];
  const fetcher = laneRegimeFetcher(false, log);
  const noRows = async (url) => (String(url).endsWith('/api/jobs')
    ? { ok: true, status: 200, json: async () => [] }
    : fetcher(url));
  const { context, elements } = loadConsole([], log, noRows);
  await context.refreshJobs();
  expect(elements.get('laneUpdated').textContent).toBe('Queue hosts only (restart the hub)');
  expect(elements.get('laneList').innerHTML).toContain('/api/lanes');
  // and the old wording, which claimed an empty ledger, is gone
  expect(elements.get('laneList').innerHTML).not.toMatch(/No hosts in the current queue/);
});

test('a hub that answers /api/lanes is not labelled queue-scoped', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, laneRegimeFetcher(true, log));
  await context.refreshJobs();
  expect(elements.get('laneUpdated').textContent).toContain('31 outcome(s)');
  expect(elements.get('laneUpdated').textContent).toContain('1 demoted');
  expect(elements.get('laneUpdated').textContent).not.toMatch(/no \/api\/lanes/);
  // one ledger request, not a per-host fan-out
  expect(log.some(entry => String(entry.url).includes('/lane-stats?host='))).toBe(false);
});

// ---------------------------------------------------------------------------
// RT-LANERELEASE: the console's release button is the only surface that can
// reach db.reset_lane_fail (the hub shipped the exit in RT-PROBE and nothing
// could walk through it until RT-LANERESET). Four things are worth pinning:
// the offer appears only where it means something, the click reaches the right
// route with the token, the operator's confirmation survives the redraw that
// shares #laneUpdated, and a hub older than the route says so in words.
// ---------------------------------------------------------------------------

function releaseFetcher(log, answer) {
  const ledger = {
    entries: [{
      host: 'cdn.gff.network',
      lanes: {
        Lane2Direct: { ok: 37, fail: 160, status: 'unavailable', ts: 2 },
        Lane3Advanced: { ok: 4, fail: 0, status: 'ok', ts: 3 }
      },
      states: { Lane2Direct: 'demoted', Lane3Advanced: 'proven' },
      demotedOnly: false
    }],
    census: { demoted: 1 }, records: 39, hosts: 23, allHosts: 23, truncated: false
  };
  const fetcher = async (url, options) => {
    log.push({ url, options });
    const path = String(url);
    if (path.endsWith('/api/jobs')) {
      return { ok: true, status: 200, json: async () => ROWS };
    }
    if (path.endsWith('/api/lanes')) {
      return { ok: true, status: 200, json: async () => ledger };
    }
    if (path.endsWith('/lane-reset')) {
      const body = answer && answer.body;
      if (body && body.cleared) {
        // the hub-side effect, so the redraw after the click can be checked
        ledger.entries[0].lanes.Lane2Direct = { ok: 37, fail: 0, status: 'ok', ts: 4 };
        ledger.entries[0].states.Lane2Direct = 'proven';
        ledger.census.demoted = 0;
      }
      return {
        ok: !(answer && answer.ok === false),
        status: (answer && answer.status) || 200,
        json: async () => body
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  fetcher.ledger = ledger;
  return fetcher;
}

const RELEASED_ANSWER = {
  ok: true,
  status: 200,
  body: {
    host: 'cdn.gff.network', lane: 'Lane2Direct', cleared: true, defaulted: false,
    before: { ok: 37, fail: 160, status: 'unavailable', ts: 2 },
    after: { ok: 37, fail: 0, status: 'unavailable', ts: 2 },
    rule: { demoteAfter: 3, ttlDays: 7 }
  }
};

function releaseButton() {
  return { disabled: false, dataset: { host: 'cdn.gff.network', lane: 'Lane2Direct' } };
}

test('only the demoted lane offers release', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, releaseFetcher(log, RELEASED_ANSWER));
  await context.refreshJobs();
  const html = elements.get('laneList').innerHTML;
  const offers = html.match(/class="lane-release"/g) || [];
  expect(offers).toHaveLength(1);
  expect(html).toContain('data-host="cdn.gff.network"');
  expect(html).toContain('data-lane="Lane2Direct"');
  // and the word the button is answering is the hub's own state word
  expect(html).toContain('demoted');
});

test('release posts /lane-reset with the token and reports the streak it cleared', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, releaseFetcher(log, RELEASED_ANSWER));
  await context.refreshJobs();
  const button = releaseButton();
  await elements.get('laneList').listeners.click({
    target: { closest: (selector) => (selector === '.lane-release' ? button : null) }
  });
  const post = log.find(entry => String(entry.url).endsWith('/lane-reset'));
  expect(post).toBeTruthy();
  expect(post.options.method).toBe('POST');
  expect(JSON.parse(post.options.body)).toEqual({ host: 'cdn.gff.network', lane: 'Lane2Direct' });
  expect(post.options.headers.authorization).toBe('Bearer tok');
  // the confirmation wins the shared #laneUpdated line over the census redraw
  expect(elements.get('laneUpdated').textContent).toMatch(/^released Direct on cdn\.gff\.network/);
  expect(elements.get('laneUpdated').textContent).toContain('fail 160 -> 0');
  expect(elements.get('laneUpdated').textContent).toContain('ok=37');
  expect(button.disabled).toBe(false);
});

test('releasing redraws the ledger so the demotion does not linger for 30 s', async () => {
  const log = [];
  const fetcher = releaseFetcher(log, RELEASED_ANSWER);
  const { context, elements } = loadConsole(ROWS, log, fetcher);
  await context.refreshJobs();
  expect(log.filter(e => String(e.url).endsWith('/api/lanes'))).toHaveLength(1);
  await elements.get('laneList').listeners.click({
    target: { closest: (selector) => (selector === '.lane-release' ? releaseButton() : null) }
  });
  expect(log.filter(e => String(e.url).endsWith('/api/lanes'))).toHaveLength(2);
  expect(elements.get('laneList').innerHTML).not.toContain('class="lane-release"');
  expect(fetcher.ledger.census.demoted).toBe(0);
});

test('a hub with no /lane-reset is told as a restart, not as a failure', async () => {
  const log = [];
  const answer = { ok: false, status: 405, body: { detail: 'Method Not Allowed' } };
  const { context, elements } = loadConsole(ROWS, log, releaseFetcher(log, answer));
  await context.refreshJobs();
  await elements.get('laneList').listeners.click({
    target: { closest: (selector) => (selector === '.lane-release' ? releaseButton() : null) }
  });
  expect(elements.get('laneUpdated').textContent).toContain('/lane-reset');
  expect(elements.get('laneUpdated').textContent).toMatch(/restart/i);
  // an old hub is not redrawn, because nothing changed
  expect(log.filter(e => String(e.url).endsWith('/api/lanes'))).toHaveLength(1);
});

test('a second click while the first is in flight does not spend a second request', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, releaseFetcher(log, RELEASED_ANSWER));
  await context.refreshJobs();
  const button = releaseButton();
  button.disabled = true;
  await elements.get('laneList').listeners.click({
    target: { closest: (selector) => (selector === '.lane-release' ? button : null) }
  });
  expect(log.some(e => String(e.url).endsWith('/lane-reset'))).toBe(false);
  expect(elements.get('laneUpdated').textContent).toContain('39 outcome(s)');
});

test('a lane with no streak says so instead of claiming a release', async () => {
  const log = [];
  const answer = {
    ok: true, status: 200,
    body: { host: 'cdn.gff.network', lane: 'Lane2Direct', cleared: false, defaulted: false,
            before: { ok: 37, fail: 0, status: 'ok', ts: 2 },
            after: { ok: 37, fail: 0, status: 'ok', ts: 2 } }
  };
  const { context, elements } = loadConsole(ROWS, log, releaseFetcher(log, answer));
  await context.refreshJobs();
  await elements.get('laneList').listeners.click({
    target: { closest: (selector) => (selector === '.lane-release' ? releaseButton() : null) }
  });
  expect(elements.get('laneUpdated').textContent).toMatch(/nothing to clear on cdn\.gff\.network/);
  expect(elements.get('laneUpdated').textContent).toContain('fail 0');
});

// ---------------------------------------------------------------------------
// RT-LANELOOK: the panel ranked hosts and painted eight of them, which answers
// "what is the hub working around?" and not "where is my host?" — and since
// RT-LANERELEASE the thing the operator is looking for (a demoted lane, and its
// release button) can be anywhere in that list. The box repaints from blocks the
// page already has, so the arms below care as much about the requests that do NOT
// happen as about the ones that do.
// ---------------------------------------------------------------------------

function lookFetcher(log) {
  const entries = [];
  for (let i = 1; i <= 10; i++) {
    const host = `cdn${String(i).padStart(2, '0')}.test`;
    const demoted = host === 'cdn07.test';
    entries.push({
      host,
      lanes: { Lane2Direct: { ok: demoted ? 37 : 2, fail: demoted ? 160 : 0,
                              status: demoted ? 'unavailable' : 'ok', ts: 2 } },
      states: { Lane2Direct: demoted ? 'demoted' : 'proven' },
      demotedOnly: false
    });
  }
  const ledger = { entries, census: { proven: 9, demoted: 1 }, records: 14,
                   hosts: 10, allHosts: 10, truncated: false };
  return async (url, options) => {
    log.push({ url, options });
    const path = String(url);
    if (path.endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => ROWS };
    if (path.endsWith('/api/lanes')) return { ok: true, status: 200, json: async () => ledger };
    return { ok: true, status: 200, json: async () => ({}) };
  };
}

function typeLaneFilter(elements, value) {
  const box = elements.get('laneFilter');
  box.value = value;
  const listener = elements.get('laneFilter').listeners.input;
  expect(typeof listener).toBe('function');
  return listener({});
}

const laneHostCount = (html) => (String(html).match(/class="lane-host"/g) || []).length;

test('the lane panel paints eight hosts and says it stopped', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, lookFetcher(log));
  await context.refreshJobs();
  expect(laneHostCount(elements.get('laneList').innerHTML)).toBe(8);
  expect(elements.get('laneList').innerHTML).toContain('+2 more host(s) in the ledger');
  // the demoted host ranks first, which is the whole point of ranking
  expect(elements.get('laneList').innerHTML).toContain('cdn07.test');
  expect(elements.get('laneUpdated').textContent).toContain('10 host(s)');
  expect(elements.get('laneUpdated').textContent).toContain('1 demoted');
});

test('filtering the lane list narrows it without asking the hub again', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, lookFetcher(log));
  await context.refreshJobs();
  const before = log.filter(e => String(e.url).endsWith('/api/lanes')).length;
  await typeLaneFilter(elements, 'cdn09');
  const html = elements.get('laneList').innerHTML;
  expect(laneHostCount(html)).toBe(1);
  expect(html).toContain('cdn09.test');
  expect(html).not.toContain('cdn01.test');
  expect(elements.get('laneUpdated').textContent).toBe('1 of 10 host(s) match "cdn09"');
  expect(log.filter(e => String(e.url).endsWith('/api/lanes'))).toHaveLength(before);
});

test('the lane filter is case-insensitive and reveals a host below the fold', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, lookFetcher(log));
  await context.refreshJobs();
  // cdn10 is the tenth host: demotion first, so it is one of the two unlisted
  expect(elements.get('laneList').innerHTML).not.toContain('cdn10.test');
  await typeLaneFilter(elements, 'CDN10');
  expect(laneHostCount(elements.get('laneList').innerHTML)).toBe(1);
  expect(elements.get('laneList').innerHTML).toContain('cdn10.test');
});

test('a filter that matches nothing says so instead of claiming nothing was learned', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, lookFetcher(log));
  await context.refreshJobs();
  await typeLaneFilter(elements, 'nowhere');
  expect(elements.get('laneList').innerHTML).toContain('No host matches "nowhere"');
  expect(elements.get('laneList').innerHTML).not.toMatch(/Nothing learned yet/);
  expect(elements.get('laneUpdated').textContent).toBe('0 of 10 host(s) match the filter');
});

test('clearing the filter restores the census line and the eight-host view', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, lookFetcher(log));
  await context.refreshJobs();
  const census = elements.get('laneUpdated').textContent;
  await typeLaneFilter(elements, 'cdn03');
  expect(elements.get('laneUpdated').textContent).not.toBe(census);
  await typeLaneFilter(elements, '   ');
  expect(elements.get('laneUpdated').textContent).toBe(census);
  expect(laneHostCount(elements.get('laneList').innerHTML)).toBe(8);
});

test('the release button survives the filter, because the filter only chooses rows', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log, lookFetcher(log));
  await context.refreshJobs();
  await typeLaneFilter(elements, 'cdn07');
  const html = elements.get('laneList').innerHTML;
  expect(html).toContain('class="lane-release"');
  expect(html).toContain('data-host="cdn07.test"');
});

test('the lane filter also narrows the per-host fallback on an old hub', async () => {
  const log = [];
  const rows = [
    { itemId: 'a', jobId: 'j', url: 'https://alpha.test/a.mp4', status: 'queued', progress: 0 },
    { itemId: 'b', jobId: 'j', url: 'https://beta.test/b.mp4', status: 'queued', progress: 0 }
  ];
  const fetcher = async (url) => {
    log.push({ url });
    const path = String(url);
    if (path.endsWith('/api/jobs')) return { ok: true, status: 200, json: async () => rows };
    if (path.endsWith('/api/lanes')) return { ok: false, status: 405, json: async () => ({}) };
    if (path.includes('/lane-stats?host=')) {
      return { ok: true, status: 200, json: async () => ({
        host: 'ignored', lanes: { Lane2Direct: { ok: 1, fail: 1, status: 'ok', ts: 5 } },
        states: { Lane2Direct: 'proven' }
      }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context, elements } = loadConsole(rows, log, fetcher);
  await context.refreshJobs();
  expect(elements.get('laneUpdated').textContent).toBe('2 queued hosts (no /api/lanes)');
  expect(laneHostCount(elements.get('laneList').innerHTML)).toBe(2);
  const spent = log.length;
  await typeLaneFilter(elements, 'beta');
  expect(laneHostCount(elements.get('laneList').innerHTML)).toBe(1);
  expect(elements.get('laneList').innerHTML).toContain('beta.test');
  expect(log).toHaveLength(spent);
});

test('the lane filter is in the shell with a label that names the box', () => {
  const shell = fs.readFileSync(path.join(__dirname, '..', 'hub', 'hub', 'ui', 'index.html'), 'utf8');
  expect(shell).toContain('id="laneFilter"');
  expect(shell).toContain('for="laneFilter"');
  // and it sits where it can be read as belonging to the list, not to the queue
  expect(shell.indexOf('id="laneFilter"')).toBeLessThan(shell.indexOf('id="laneList"'));
});

// ---------------------------------------------------------------------------
// RT-FILTERMEM: the console is a 650-row page whose default view is "everything,
// newest 20", and until now an F5 threw away all three narrowing controls at once.
// These arms care about WHEN the memory is applied — before the first paint — not
// only that it survives, because a remembered filter that arrives after the render
// is a filter the operator has to cause again.
// ---------------------------------------------------------------------------

function memoryStore(seed) {
  const store = Object.assign({ hubToken: 'tok' }, seed || {});
  return {
    _store: store,
    getItem: (key) => (Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null),
    setItem: (key, value) => { store[key] = String(value); },
    removeItem: (key) => { delete store[key]; }
  };
}

test('typing a search remembers it, and clearing forgets it', async () => {
  const log = [];
  const storage = memoryStore();
  const { context, elements } = loadConsole(ROWS, log, null, { localStorage: storage });
  await context.refreshJobs();
  const box = elements.get('jobSearch');
  box.value = 'beta';
  await box.listeners.input({});
  expect(storage._store.hubFilterJobSearch).toBe('beta');
  // and the forgetful case is a removal, not a stored empty string
  box.value = '   ';
  await box.listeners.input({});
  expect('hubFilterJobSearch' in storage._store).toBe(false);
});

test('a remembered search is in the box before the first paint', async () => {
  const log = [];
  const storage = memoryStore({ hubFilterJobSearch: 'beta' });
  const { context, elements } = loadConsole(ROWS, log, null, { localStorage: storage });
  await context.refreshJobs();
  expect(elements.get('jobSearch').value).toBe('beta');
  // every row in ROWS is on cdn.test, so a remembered 'beta' must already have hidden them
  const html = elements.get('jobList').innerHTML;
  expect(html).not.toContain('https://cdn.test/a.mp4');
});

test('a remembered status selects the row and presses its card', async () => {
  const log = [];
  const storage = memoryStore({ hubFilterStatus: 'failed' });
  const { context, elements } = loadConsole(ROWS, log, null, { localStorage: storage });
  await context.refreshJobs();
  expect(elements.get('statusFilter').value).toBe('failed');
  expect(elements.get('cardFailed').attributes['aria-pressed']).toBe('true');
  expect(elements.get('cardDownloading').attributes['aria-pressed']).toBe('false');
  expect(elements.get('jobList').innerHTML).toContain('https://cdn.test/e.mp4');
  expect(elements.get('jobList').innerHTML).not.toContain('https://cdn.test/a.mp4');
});

test('a remembered status the shell no longer offers is dropped, not obeyed', async () => {
  const log = [];
  // A <select> handed a value it has no <option> for keeps value === '', which would
  // render an empty list and read as an empty hub. The restore checks the shell first.
  const storage = memoryStore({ hubFilterStatus: 'garbage' });
  const { context, elements } = loadConsole(ROWS, log, null, { localStorage: storage });
  await context.refreshJobs();
  expect(elements.get('statusFilter').value).toBe('all');
  expect(elements.get('jobList').innerHTML).toContain('https://cdn.test/a.mp4');
});

test('pressing a stat card is remembered as the filter it set', async () => {
  const log = [];
  const storage = memoryStore();
  const { context, elements } = loadConsole(ROWS, log, null, { localStorage: storage });
  await context.refreshJobs();
  await elements.get('statCards').listeners.click({
    target: { closest: () => ({ dataset: { filter: 'failed' } }) }
  });
  expect(storage._store.hubFilterStatus).toBe('failed');
  // pressing it again is the documented undo, and the memory follows it
  await elements.get('statCards').listeners.click({
    target: { closest: () => ({ dataset: { filter: 'failed' } }) }
  });
  expect(storage._store.hubFilterStatus).toBe('all');
});

test('a remembered lane filter narrows the ledger on the first draw', async () => {
  const log = [];
  const storage = memoryStore({ hubFilterLane: 'cdn09' });
  const { context, elements } = loadConsole(ROWS, log, lookFetcher(log), { localStorage: storage });
  await context.refreshJobs();
  const html = elements.get('laneList').innerHTML;
  expect((String(html).match(/class="lane-host"/g) || [])).toHaveLength(1);
  expect(html).toContain('cdn09.test');
  expect(elements.get('laneUpdated').textContent).toContain('match "cdn09"');
  expect(storage.getItem('hubFilterLane')).toBe('cdn09');
});

// ---------------------------------------------------------------------------
// RT-CARDPRESS: the cards became the filter control in RT-CARDS, but one of them
// still shipped a hard-coded "selected" numeral (`class="value active"` on
// Downloading). Two selection signals disagreed: the ring followed aria-pressed and
// the blue numeral never moved. The state colours (.complete/.expired/.failed) are a
// different kind of information and were never meant to read as selection.
// ---------------------------------------------------------------------------

const uiShell = () => fs.readFileSync(
  path.join(__dirname, '..', 'hub', 'hub', 'ui', 'index.html'), 'utf8');
const uiCss = () => fs.readFileSync(
  path.join(__dirname, '..', 'hub', 'hub', 'ui', 'console.css'), 'utf8');

test('the shell ships no card as pre-pressed', () => {
  const shell = uiShell();
  expect(shell).not.toContain('class="value active"');
  expect(shell).toContain('<div id="statDownloading" class="value">0</div>');
  // the classes that stay are state, not selection
  expect(shell).toContain('<div id="statFailed" class="value failed">0</div>');
  expect(shell).toContain('<div id="statComplete" class="value complete">0</div>');
  expect(shell).toContain('<div id="statExpired" class="value expired">0</div>');
});

test('the stylesheet keeps one selection signal and it is aria-pressed', () => {
  // Rules only: the RT-CARDPRESS comment names the dead selector on purpose, and an
  // assertion that trips on prose would be testing my punctuation instead of the CSS.
  const rules = uiCss().replace(/\/\*[\s\S]*?\*\//g, '');
  expect(rules).not.toMatch(/\.value\.active/);
  expect(rules).toMatch(/button\.stat-card\[aria-pressed="true"\]/);
});

test('pressing a card presses that card alone, in the DOM the shell describes', async () => {
  const log = [];
  const { context, elements } = loadConsole(ROWS, log);
  await context.refreshJobs();
  await elements.get('statCards').listeners.click({
    target: { closest: () => ({ dataset: { filter: 'downloading' } }) }
  });
  expect(elements.get('cardDownloading').attributes['aria-pressed']).toBe('true');
  expect(elements.get('cardFailed').attributes['aria-pressed']).toBe('false');
  expect(elements.get('cardQueued').attributes['aria-pressed']).toBe('false');
});


test('an active row with no denominator is indeterminate rather than 0%', async () => {
  const rows = [{
    itemId: 'unknown-total', jobId: 'job-unknown', url: 'https://cdn.test/unknown.mp4',
    status: 'downloading', progress: null, bytesDone: 0, bytesTotal: null
  }];
  const { context, elements } = loadConsole(rows, []);
  await context.refreshJobs();
  const html = elements.get('jobList').innerHTML;
  expect(html).toContain('aria-label="size unknown"');
  expect(html).not.toContain('(0%)');
});


test('summary-backed refresh shares in-flight work and uses the row limit', async () => {
  const log = [];
  const rows = [{ itemId: 'limited', url: 'https://cdn.test/limited.mp4', status: 'queued' }];
  const summary = { total: 50, statusCounts: { queued: 50 }, reasons: [], classCounts: {} };
  let release;
  let hold = false;
  const gate = new Promise((resolve) => { release = resolve; });
  const fetcher = async (url, options) => {
    log.push({ url, options });
    if (String(url).includes('/api/summary')) {
      return { ok: true, status: 200, json: async () => summary };
    }
    if (String(url).includes('/api/jobs')) {
      if (hold) await gate;
      return { ok: true, status: 200, json: async () => rows };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const { context } = loadConsole(rows, log, fetcher);
  await context.refreshJobs(); // drain the boot fetch before summary is live
  expect(await context.refreshSummary()).toBe(true);
  hold = true;
  const before = log.length;
  const first = context.refreshJobs();
  const second = context.refreshJobs();
  expect(second).toBe(first);
  release();
  await Promise.all([first, second]);
  const jobCalls = log.slice(before).filter((entry) => String(entry.url).includes('/api/jobs'));
  expect(jobCalls).toHaveLength(1);
  expect(String(jobCalls[0].url)).toContain('/api/jobs?limit=20');
});
