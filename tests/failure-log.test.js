'use strict';

// The failure log is the record that survives the service worker: console.error
// dies with the worker, and the host log only carries what a code path thinks to
// report. These assertions pin the contract - a wired failure lands in
// storage.local with the code path that threw, the log is capped so one bad
// session cannot eat the quota, and the popup's two actions round-trip through
// the dispatcher. The host is kept out (connectNative throws) on purpose: the
// log must not depend on the native host being registered.

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');

const EXPORT_NAMES = [
  'logFailure',
  'getFailureLog',
  'clearFailureLog',
  'FAILURE_LOG_LIMIT',
  'handleMessage'
];

function makeStorage() {
  const store = {};
  return {
    store,
    get: async (keys) => {
      if (keys === undefined || keys === null) {
        return { ...store };
      }
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const key of list) {
        if (key in store) {
          out[key] = store[key];
        }
      }
      return out;
    },
    set: async (values) => { Object.assign(store, values); },
    remove: async (keys) => {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const key of list) {
        delete store[key];
      }
    }
  };
}

function loadBackground() {
  const source = read('background.js');
  const storage = makeStorage();
  const chrome = {
    runtime: {
      getManifest: () => ({}),
      getURL: (name) => name,
      connectNative: () => { throw new Error('host not registered in this test'); },
      onInstalled: { addListener: () => {} },
      onMessage: { addListener: () => {} }
    },
    storage: { local: storage, onChanged: { addListener: () => {} } },
    webRequest: {
      onBeforeRequest: { addListener: () => {} },
      onBeforeSendHeaders: { addListener: () => {} },
      onResponseStarted: { addListener: () => {} }
    },
    alarms: { create: () => {}, onAlarm: { addListener: () => {} } },
    tabs: { onRemoved: { addListener: () => {} } },
    declarativeNetRequest: { getDynamicRules: async () => [], updateDynamicRules: async () => {} }
  };
  chrome.runtime.reload = () => {};
  const sandbox = {
    console: { log: () => {}, warn: () => {}, error: () => {}, info: () => {}, debug: () => {} },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    crypto: webcrypto,
    atob,
    btoa,
    URL,
    Blob,
    TextDecoder,
    AbortController,
    // The tor-build marker fetch answers "not there"; every other fetch fails soft.
    fetch: () => Promise.resolve({ ok: false, text: () => '', json: () => ({}) }),
    chrome,
    indexedDB: new Proxy(function () {}, { get: () => () => {}, apply: () => ({}) })
  };
  const context = vm.createContext(sandbox);
  const script = new vm.Script(`${source}\n;({ ${EXPORT_NAMES.join(', ')} });`);
  return { ...script.runInContext(context), chrome, storage };
}

describe('failure log', () => {
  test('logFailure persists the code path, message and stack', async () => {
    const bg = loadBackground();
    const error = new Error('chunk 3 timed out');
    const entry = await bg.logFailure('startDownload', error, { downloadId: 'd1', url: 'https://x.test/a.mp4' });

    expect(entry.where).toBe('startDownload');
    expect(entry.message).toBe('chunk 3 timed out');
    expect(entry.stack).toMatch(/chunk 3 timed out/);
    expect(entry.extra).toEqual({ downloadId: 'd1', url: 'https://x.test/a.mp4' });
    expect(entry.at).toBeTruthy();

    const stored = bg.storage.store.failureLog;
    expect(Array.isArray(stored)).toBe(true);
    expect(stored).toHaveLength(1);
    expect(stored[0].where).toBe('startDownload');
  });

  test('the log is capped at FAILURE_LOG_LIMIT and keeps the newest entries', async () => {
    const bg = loadBackground();
    const count = bg.FAILURE_LOG_LIMIT + 5;
    for (let i = 0; i < count; i += 1) {
      await bg.logFailure(`site-${i}`, new Error(`failure ${i}`));
    }
    const log = bg.storage.store.failureLog;
    expect(log).toHaveLength(bg.FAILURE_LOG_LIMIT);
    // The first five fell off the front, the last one is at the back.
    expect(log[0].where).toBe(`site-${5}`);
    expect(log[log.length - 1].where).toBe(`site-${count - 1}`);
  });

  test('getFailureLog and clearFailureLog round-trip through storage', async () => {
    const bg = loadBackground();
    expect(await bg.getFailureLog()).toEqual([]);
    await bg.logFailure('initialize', new Error('bad settings'));
    expect((await bg.getFailureLog()).map((entry) => entry.where)).toEqual(['initialize']);
    await bg.clearFailureLog();
    expect(await bg.getFailureLog()).toEqual([]);
  });

  test('the dispatcher answers getFailureLog with the entries and clearFailureLog with success', async () => {
    const bg = loadBackground();
    await bg.logFailure('processQueue', new Error('queue broke'), { downloadId: 'd9' });

    const getResponse = await new Promise((resolve) => {
      bg.handleMessage({ action: 'getFailureLog' }, {}, resolve);
    });
    expect(getResponse.success).toBe(true);
    expect(getResponse.entries).toHaveLength(1);
    expect(getResponse.entries[0].where).toBe('processQueue');
    expect(getResponse.entries[0].extra).toEqual({ downloadId: 'd9' });

    const clearResponse = await new Promise((resolve) => {
      bg.handleMessage({ action: 'clearFailureLog' }, {}, resolve);
    });
    expect(clearResponse.success).toBe(true);

    const emptyResponse = await new Promise((resolve) => {
      bg.handleMessage({ action: 'getFailureLog' }, {}, resolve);
    });
    expect(emptyResponse.entries).toEqual([]);
  });

  test('a failure still lands in the log when storage itself is broken', async () => {
    // The console and host lines are the fallback; logFailure must not throw.
    const bg = loadBackground();
    bg.chrome.storage.local.get = async () => { throw new Error('context invalidated'); };
    const entry = await bg.logFailure('startDownload', new Error('still logged'));
    expect(entry.where).toBe('startDownload');
  });

  test('every high-value failure site is wired to logFailure', () => {
    const src = read('background.js');
    expect(src).toMatch(/logFailure\('initialize'/);
    expect(src).toMatch(/logFailure\('processQueue'/);
    expect(src).toMatch(/logFailure\('startDownload'/);
    expect(src).toMatch(/logFailure\('downloadWithYtDlp'/);
    // The dispatcher's last-line catch names the action that threw.
    expect(src).toMatch(/logFailure\(`message:/);
  });

  test('the popup asks the worker for the log and offers to clear it', () => {
    const popup = read('popup.js');
    expect(popup).toMatch(/action: 'getFailureLog'/);
    expect(popup).toMatch(/action: 'clearFailureLog'/);
    const html = read('popup.html');
    for (const id of ['failureToggle', 'failureLogBody', 'failureList', 'failureCopyButton', 'failureClearButton', 'failureCount']) {
      expect(html).toMatch(new RegExp(`id="${id}"`));
    }
  });
});
