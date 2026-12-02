'use strict';

// The browser surfaces (context menus, side panel, omnibox, shortcuts,
// notifications) are thin: each turns a browser event into one handleMessage
// action. These tests drive the listeners through fakes and assert the exact
// (action, payload) pair, plus the gates that make an affordance exist at all.

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

const EXPORT_NAMES = [
  'setSurfaceDispatch',
  'installContextMenus',
  'CONTEXT_MENUS',
  'onContextMenuClicked',
  'handleCommand',
  'handleOmniboxInput',
  'handleOmniboxEnter',
  'notifyOutcome',
  'markPopupVisible',
  'POPUP_VISIBLE_GRACE_MS',
  'downloadEngine',
  'detectedMediaByTab',
  'DEFAULT_SETTINGS'
];

function deepStub() {
  const stub = new Proxy(function () {}, {
    get(target, key) {
      if (key === 'then') return undefined;
      if (Object.prototype.hasOwnProperty.call(target, key)) return target[key];
      if (typeof key === 'string') return deepStub();
      return undefined;
    },
    set(target, key, value) { target[key] = value; return true; },
    apply() { return Promise.resolve([]); }
  });
  return stub;
}

function loadBackground(chromeOverrides = {}) {
  const source = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
  const chrome = deepStub();
  chrome.runtime.getManifest = () => ({ version: 'test' });
  Object.assign(chrome, chromeOverrides);
  const sandbox = {
    console: { log() {}, debug() {}, info() {}, warn() {}, error() {} },
    setTimeout: (fn) => { if (typeof fn === 'function') Promise.resolve().then(fn); return 1; },
    setInterval: () => 1,
    clearTimeout() {},
    clearInterval() {},
    crypto: require('node:crypto').webcrypto,
    atob,
    btoa,
    URL,
    Blob,
    TextDecoder,
    AbortController,
    fetch: () => Promise.resolve({ ok: false, text: () => '', json: () => ({}) }),
    chrome,
    indexedDB: deepStub()
  };
  const context = vm.createContext(sandbox);
  const script = new vm.Script(`${source}\n;({ ${EXPORT_NAMES.join(', ')} });`);
  const exports = script.runInContext(context);
  return { ...exports, chrome };
}

function storageStub(initial) {
  const state = { ...initial };
  const writes = [];
  return {
    state,
    writes,
    api: {
      local: {
        get(keys) {
          const wanted = typeof keys === 'string' ? [keys]
            : (Array.isArray(keys) ? keys : Object.keys(keys || {}));
          const out = {};
          for (const key of wanted) if (key in state) out[key] = state[key];
          return Promise.resolve(out);
        },
        set(patch) {
          writes.push(patch);
          Object.assign(state, patch);
          return Promise.resolve();
        }
      }
    }
  };
}

describe('context menus', () => {
  function install() {
    const recorded = [];
    let onClicked = null;
    const bg = loadBackground({
      contextMenus: {
        removeAll(callback) { recorded.push(['removeAll']); callback(); },
        create(item) { recorded.push(['create', item]); },
        onClicked: { addListener(fn) { onClicked = fn; } }
      }
    });
    const dispatched = [];
    bg.setSurfaceDispatch(async (action, payload) => { dispatched.push([action, payload]); return {}; });
    return { bg, recorded, dispatched, click: (info, tab) => onClicked(info, tab) };
  }

  test('three items are removed-first then created with their contexts', () => {
    const { recorded } = install();
    expect(recorded[0]).toEqual(['removeAll']);
    const created = recorded.slice(1).map(([, item]) => item);
    expect(created.map(item => item.id)).toEqual(['amd-download', 'amd-related', 'amd-widepipe']);
    expect(created[0].contexts).toEqual(['video', 'link', 'selection']);
    for (const item of created) expect(item.title).toMatch(/Ablierated|related|widepipe/);
  });

  test('video click dispatches contextDownload with srcUrl, pageUrl and tab id', async () => {
    const { click, dispatched } = install();
    await click({ menuItemId: 'amd-download', srcUrl: 'https://x.test/v.mp4', pageUrl: 'https://x.test/p' }, { id: 7 });
    expect(dispatched).toEqual([['contextDownload', {
      url: 'https://x.test/v.mp4', pageUrl: 'https://x.test/p', tabId: 7
    }]]);
  });

  test('a selected URL wins over the element under the cursor', async () => {
    const { click, dispatched } = install();
    await click({
      menuItemId: 'amd-download', srcUrl: 'https://x.test/thumb.jpg',
      selectionText: '  https://x.test/real.mp4  ', pageUrl: 'https://x.test/p'
    }, { id: 3 });
    expect(dispatched[0][1].url).toBe('https://x.test/real.mp4');
  });

  test('related and widepipe route to their own actions', async () => {
    const { click, dispatched } = install();
    await click({ menuItemId: 'amd-related', linkUrl: 'https://x.test/list', pageUrl: 'https://x.test' }, { id: 1 });
    await click({ menuItemId: 'amd-widepipe', linkUrl: 'https://x.test/manifest.mpd', pageUrl: 'https://x.test' }, { id: 1 });
    expect(dispatched.map(pair => pair[0])).toEqual(['contextRelated', 'contextWidepipe']);
  });

  test('a click with no target URL dispatches nothing', async () => {
    const { click, dispatched } = install();
    await click({ menuItemId: 'amd-download' }, null);
    expect(dispatched).toEqual([]);
  });
});

describe('shortcuts', () => {
  test('toggle-sniffer flips autoDownloadEnabled and records the write', async () => {
    const storage = storageStub({ autoDownloadEnabled: true });
    const bg = loadBackground({ storage: storage.api });
    await bg.handleCommand('toggle-sniffer');
    expect(storage.state.autoDownloadEnabled).toBe(false);
    expect(storage.writes).toContainEqual({ autoDownloadEnabled: false });
  });

  test('download-best dispatches the freshest detected media for the active tab', async () => {
    const bg = loadBackground({
      tabs: { query: () => Promise.resolve([{ id: 9, url: 'https://x.test/p', windowId: 1 }]),
        onRemoved: { addListener() {} } }
    });
    bg.detectedMediaByTab.set(9, new Map([
      ['https://x.test/a.mp4', { url: 'https://x.test/a.mp4', pageUrl: 'https://x.test/p', mimeType: 'video/mp4', size: 200000, timestamp: 1 }]
    ]));
    const dispatched = [];
    bg.setSurfaceDispatch(async (action, payload) => { dispatched.push([action, payload]); });
    await bg.handleCommand('download-best');
    expect(dispatched).toEqual([['download', {
      downloadOptions: { url: 'https://x.test/a.mp4', pageUrl: 'https://x.test/p' },
      tabId: 9
    }]]);
  });

  test('download-best is a no-op with nothing detected', async () => {
    const bg = loadBackground({
      tabs: { query: () => Promise.resolve([{ id: 9, url: 'https://x.test/p', windowId: 1 }]),
        onRemoved: { addListener() {} } }
    });
    const dispatched = [];
    bg.setSurfaceDispatch(async (action, payload) => { dispatched.push([action, payload]); });
    await bg.handleCommand('download-best');
    expect(dispatched).toEqual([]);
  });

  test('pause-resume-all pauses while work runs', async () => {
    const bg = loadBackground();
    const calls = [];
    bg.downloadEngine.getActiveDownloads = async () => [
      { id: 'a', status: 'downloading' }, { id: 'b', status: 'paused' }
    ];
    bg.downloadEngine.pauseDownload = async (id) => calls.push(['pause', id]);
    bg.downloadEngine.resumeDownload = async (id) => calls.push(['resume', id]);
    await bg.handleCommand('pause-resume-all');
    expect(calls).toEqual([['pause', 'a']]);
  });

  test('pause-resume-all resumes when only paused work remains', async () => {
    const bg = loadBackground();
    const calls = [];
    bg.downloadEngine.getActiveDownloads = async () => [{ id: 'b', status: 'paused' }];
    bg.downloadEngine.pauseDownload = async (id) => calls.push(['pause', id]);
    bg.downloadEngine.resumeDownload = async (id) => calls.push(['resume', id]);
    await bg.handleCommand('pause-resume-all');
    expect(calls).toEqual([['resume', 'b']]);
  });
});

describe('omnibox', () => {
  test('bare "amd" asks for a URL', async () => {
    const bg = loadBackground();
    const suggestions = await bg.handleOmniboxInput('');
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].content).toBe('amd <url>');
  });

  test('scan results become one suggestion per media URL, manifest first', async () => {
    const bg = loadBackground();
    const scanned = [];
    bg.setSurfaceDispatch(async (action, payload) => {
      scanned.push([action, payload]);
      return { success: true, pages: [{
        site: 'x.test', hls_streams: ['https://x.test/stream.m3u8'],
        video_sources: ['https://x.test/a.mp4']
      }] };
    });
    const suggestions = await bg.handleOmniboxInput('https://x.test/p');
    expect(scanned).toEqual([['scanLinks', { url: 'https://x.test/p', maxLinks: 8 }]]);
    expect(suggestions.map(item => item.content)).toEqual([
      'https://x.test/stream.m3u8', 'https://x.test/a.mp4'
    ]);
  });

  test('an empty scan falls back to the page itself', async () => {
    const bg = loadBackground();
    bg.setSurfaceDispatch(async () => ({ success: true, pages: [] }));
    const suggestions = await bg.handleOmniboxInput('https://x.test/p');
    expect(suggestions[0].content).toBe('https://x.test/p');
  });

  test('Enter queues the top suggestion', async () => {
    const bg = loadBackground();
    const dispatched = [];
    bg.setSurfaceDispatch(async (action, payload) => {
      if (action === 'scanLinks') {
        return { success: true, pages: [{ site: 'x', video_sources: ['https://x.test/best.mp4'] }] };
      }
      dispatched.push([action, payload]);
    });
    await bg.handleOmniboxEnter('https://x.test/p');
    expect(dispatched).toEqual([['download', {
      downloadOptions: { url: 'https://x.test/best.mp4', pageUrl: 'https://x.test/p' },
      tabId: null
    }]]);
  });
});

describe('notifications', () => {
  function install(initial) {
    const storage = storageStub(initial);
    const created = [];
    const bg = loadBackground({
      storage: storage.api,
      notifications: { create(id, options, callback) { created.push([id, options]); callback && callback(id); } }
    });
    return { bg, created, storage };
  }

  test('a background completion notifies with a basic notification naming the file', async () => {
    const { bg, created } = install({});
    await bg.notifyOutcome({ action: 'downloadComplete', downloadId: 'd1', savedPath: 'C:\\dl\\clip.mp4' });
    expect(created).toHaveLength(1);
    expect(created[0][1].title).toBe('Download finished');
    expect(created[0][1].message).toBe('clip.mp4');
    expect(created[0][1].iconUrl).toBe('icons/icon128.png');
  });

  test('a failure notifies with the (truncated) error', async () => {
    const { bg, created } = install({});
    await bg.notifyOutcome({ action: 'downloadFailed', downloadId: 'd2', error: 'HTTP 403' });
    expect(created[0][1].title).toBe('Download failed');
    expect(created[0][1].message).toBe('HTTP 403');
  });

  test('a completion inside the popup grace window stays quiet', async () => {
    const { bg, created } = install({});
    bg.markPopupVisible();
    await bg.notifyOutcome({ action: 'downloadComplete', downloadId: 'd3', savedPath: 'x.mp4' });
    expect(created).toEqual([]);
  });

  test('the setting off silences notifications even without a popup', async () => {
    const { bg, created } = install({ notificationsEnabled: false });
    await bg.notifyOutcome({ action: 'downloadComplete', downloadId: 'd4', savedPath: 'x.mp4' });
    expect(created).toEqual([]);
  });
});

describe('manifest surfaces', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));

  test('permissions carry the surface APIs', () => {
    for (const permission of ['contextMenus', 'notifications', 'sidePanel']) {
      expect(manifest.permissions).toContain(permission);
    }
  });

  test('omnibox keyword, side panel path and shortcut commands are declared', () => {
    expect(manifest.omnibox.keyword).toBe('amd');
    expect(manifest.side_panel.default_path).toBe('sidepanel.html');
    expect(Object.keys(manifest.commands).sort()).toEqual(
      ['download-best', 'pause-resume-all', 'toggle-sniffer']);
  });

  test('the side panel page loads the queue view and the shim', () => {
    const html = fs.readFileSync(path.join(ROOT, 'sidepanel.html'), 'utf8');
    expect(html).toContain('sidepanel.js');
    expect(html).toContain('downloadList');
    expect(fs.readFileSync(path.join(ROOT, 'sidepanel.js'), 'utf8'))
      .toContain("send('getActiveDownloads')");
  });
});
