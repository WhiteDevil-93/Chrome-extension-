'use strict';

// The hash index lives in IndexedDB, but the rest of the suite runs it against
// the in-memory fallback — the branch that only Tor's read-only-IDB mode uses.
// These tests hand the sandbox a real implementation so the store creation, the
// eviction order and the legacy import are exercised as Chrome runs them.

require('fake-indexeddb/auto');

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

// Each test needs a private database, and IndexedDB names are global, so load a
// fresh copy per test under a unique dbName.
function loadEngine(dbName) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
  const chrome = new Proxy(function () {}, {
    get: (target, key) => (key in target ? target[key] : chrome),
    set: (target, key, value) => { target[key] = value; return true; },
    apply: () => [],
    construct: () => ({})
  });
  const sandbox = {
    console: { log() {}, debug() {}, info() {}, warn() {}, error() {} },
    setTimeout: () => 1,
    setInterval: () => 1,
    clearTimeout: () => {},
    clearInterval: () => {},
    crypto: webcrypto,
    URL,
    Blob,
    TextDecoder,
    // Chrome exposes AbortController to service workers from Chrome 15; a bare
    // vm context does not, so the sandbox has to hand Node's copy in.
    AbortController,
    fetch: async () => ({ ok: false, text: () => '', json: () => ({}) }),
    chrome,
    indexedDB
  };
  const context = vm.createContext(sandbox);
  const script = new vm.Script(`${source}\n;({ DownloadStorage, DownloadEngine, CONTENT_HASH_LIMIT })`);
  const api = script.runInContext(context);
  const storage = new api.DownloadStorage();
  storage.dbName = dbName;
  return { storage, limit: api.CONTENT_HASH_LIMIT, chrome, api };
}

describe('hash index on real IndexedDB', () => {
  test('initialize upgrades an existing v2 database with the hashes store', async () => {
    const dbName = `upgrade-${Date.now()}`;
    // A pre-existing v2 database: the version this release shipped before.
    await new Promise((resolve, reject) => {
      const request = indexedDB.open(dbName, 2);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore('downloads', { keyPath: 'id' });
        const chunks = db.createObjectStore('chunks', { keyPath: ['downloadId', 'chunkIndex'] });
        chunks.createIndex('byDownloadId', 'downloadId', { unique: false });
      };
      request.onsuccess = () => { request.result.close(); resolve(); };
      request.onerror = () => reject(request.error);
    });

    const { storage } = loadEngine(dbName);
    await storage.initialize();
    expect(storage.usingMemory).toBe(false);
    storage.db.close();

    const reopened = await new Promise((resolve, reject) => {
      const request = indexedDB.open(dbName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    expect([...reopened.objectStoreNames]).toEqual(
      expect.arrayContaining(['downloads', 'chunks', 'hashes'])
    );
    reopened.close();
  });

  test('a hash survives a write and is found again, off-disk', async () => {
    const { storage } = loadEngine(`roundtrip-${Date.now()}`);
    await storage.initialize();
    const hash = 'cd'.repeat(32);

    await storage.rememberHash(hash, 'clip.mp4', 'D:/DWhelper/clip.mp4');
    expect(await storage.findHash(hash)).toEqual(
      expect.objectContaining({ filename: 'clip.mp4', savedPath: 'D:/DWhelper/clip.mp4' })
    );
    expect(storage.usingMemory).toBe(false);
    expect(await storage.hashCount()).toBe(1);
    storage.db.close();
  });

  test('a memory-mode instance is not used while the database answers', async () => {
    const { storage } = loadEngine(`mode-${Date.now()}`);
    await storage.initialize();
    await storage.rememberHash('ef'.repeat(32), 'a.mp4', 'D:/x/a.mp4');
    // memory store is never created while the database answers
    expect(storage.memory).toBe(null);
    expect(await storage.findHash('ef'.repeat(32))).not.toBe(null);
    storage.db.close();
  });

  test('trimHashes evicts the oldest rows first and stops at the cap', async () => {
    const { storage, limit } = loadEngine(`trim-${Date.now()}`);
    await storage.initialize();

    const total = limit + 5;
    await new Promise((resolve, reject) => {
      const tx = storage.db.transaction(['hashes'], 'readwrite');
      const store = tx.objectStore('hashes');
      for (let index = 0; index < total; index++) {
        store.put({ hash: `h${String(index).padStart(6, '0')}`, filename: 'f', savedPath: 'p', at: index });
      }
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });

    await storage.trimHashes();

    expect(await storage.hashCount()).toBe(limit);
    // `at` 0..4 are the oldest five of the overflow and must be gone.
    for (const index of [0, 1, 2, 3, 4]) {
      expect(await storage.findHash(`h${String(index).padStart(6, '0')}`)).toBe(null);
    }
    expect(await storage.findHash('h000005')).not.toBe(null);
    storage.db.close();
  });

  test('rememberHash trims by itself once the cap is passed', async () => {
    const { storage, limit } = loadEngine(`auto-trim-${Date.now()}`);
    await storage.initialize();
    await new Promise((resolve, reject) => {
      const tx = storage.db.transaction(['hashes'], 'readwrite');
      const store = tx.objectStore('hashes');
      for (let index = 0; index < limit; index++) {
        store.put({ hash: `s${String(index).padStart(6, '0')}`, filename: 'f', savedPath: 'p', at: index });
      }
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });

    await storage.rememberHash('ffff', 'new.mp4', 'D:/new.mp4');

    expect(await storage.hashCount()).toBe(limit);
    expect(await storage.findHash('ffff')).not.toBe(null);
    expect(await storage.findHash('s000000')).toBe(null);
    storage.db.close();
  });

  test('mergeChunks skips a second identical file through the database', async () => {
    const { storage, chrome } = loadEngine(`merge-${Date.now()}`);
    await storage.initialize();
    const downloads = [];
    chrome.downloads.download = async (options) => {
      downloads.push(options.filename);
      return downloads.length;
    };
    chrome.downloads.search = async ({ id }) => [{ id, state: 'complete', absolutePath: `D:/DWhelper/${downloads[id - 1]}` }];

    await storage.saveChunk('one', 0, Uint8Array.from([4, 5, 6]).buffer);
    await storage.saveChunk('two', 0, Uint8Array.from([4, 5, 6]).buffer);

    const first = await storage.mergeChunks('one', 'dup.mp4');
    const second = await storage.mergeChunks('two', 'dup.mp4');

    expect(first.duplicate).toBeUndefined();
    expect(second.duplicate).toBe(true);
    expect(downloads).toHaveLength(1);
    expect(await storage.hashCount()).toBe(1);
    storage.db.close();
  });

  test('migrateContentHashIndex imports the legacy key and removes it', async () => {
    const { storage, chrome, api } = loadEngine(`migrate-${Date.now()}`);
    await storage.initialize();

    const engine = new api.DownloadEngine();
    engine.storage = storage;
    const hash = 'ab'.repeat(32);
    chrome.storage.local.get = async () => ({
      contentHashIndex: {
        [hash]: { filename: 'old.webp', savedPath: 'D:/DWhelper/old.webp' },
        'not-a-hash': { filename: 'skipped.webp' }
      }
    });
    let removed = null;
    chrome.storage.local.remove = async (key) => { removed = key; };

    await engine.migrateContentHashIndex();

    expect(await storage.findHash(hash)).toEqual(
      expect.objectContaining({ filename: 'old.webp', savedPath: 'D:/DWhelper/old.webp' })
    );
    expect(removed).toBe('contentHashIndex');
    // the malformed key is not imported
    expect(await storage.hashCount()).toBe(1);
    storage.db.close();
  });
});
