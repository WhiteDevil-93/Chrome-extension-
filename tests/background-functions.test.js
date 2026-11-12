'use strict';

// background.js is the extension's service-worker script: it reaches the browser
// through globals (chrome.*, indexedDB, fetch) that only exist inside Chrome.
// Load it once into a Node sandbox with those globals stubbed, then unit-test
// the pure helpers inside it: naming, the media-detection gates, the HLS
// segment parsers and the numeric-settings coercion. The behaviours asserted
// here mirror the changelog v2.1.0-2.1.7 in README.md — if any of these
// regress, the shipped extension changes behaviour without anyone loading it.
// Note: `npm run watch` re-runs these assertions on any source edit through
// scripts/watch-tests.mjs, a polling runner that works on SMB network mounts
// where OS-level file watchers fail.

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');

const EXPORT_NAMES = [
  'DEFAULT_SETTINGS',
  'coerceNumericSetting',
  'sanitizeFilename',
  'deriveVideoId',
  'composeTitleWithId',
  'stripSiteSuffix',
  'buildDownloadFilename',
  'expandFilenameTemplate',
  'expandSegmentTemplate',
  'parseIsoDuration',
  'deriveSiteName',
  'deriveExtension',
  'filenameFromUrl',
  'assetRegistryKey',
  'isMediaContentType',
  'looksLikeMediaPayload',
  'normalizeMediaUrl',
  'ensureMediaExtension',
  'parseByteRange',
  'parseHlsKey',
  'sequenceIvU8',
  'toSubdirectory',
  'queueBestForTab',
  'getDetectedMediaForTab',
  'seenAutoDownloadUrls',
  'detectedMediaByTab',
  'geckoEngine',
  'handleMessage',
  'downloadEngine',
  'AdFilterEngine',
  'PriorityQueue',
  'DownloadStorage',
  'galleryAssetNeedsSuffix',
  'shortUrlHash',
  'isImageMedia',
  'EXTENSION_BY_CONTENT_TYPE',
  'rememberContentHash',
  'findContentHash'
];

function deepStub(name) {
  const cached = stubCache.get(name);
  if (cached) {
    return cached;
  }
  const stub = new Proxy(function () {}, {
    get(target, key) {
      if (key === 'then') {
        // Await sees a non-callable object and resolves on the next microtask.
        return undefined;
      }
      if (Object.prototype.hasOwnProperty.call(target, key)) {
        return target[key];
      }
      if (typeof key === 'string') {
        return deepStub(`${name}.${key}`);
      }
      return undefined;
    },
    set(target, key, value) {
      target[key] = value;
      return true;
    },
    apply() {
      return [];
    },
    construct() {
      return {};
    },
    ownKeys() {
      return [];
    }
  });
  stubCache.set(name, stub);
  return stub;
}

const stubCache = new Map();
let backgroundLoadCount = 0;

function loadBackground({ browserNamespace = false, manifest = {} } = {}) {
  const source = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
  const chrome = deepStub(`chrome-${++backgroundLoadCount}`);
  chrome.runtime.getManifest = () => manifest;
  const sandbox = {
    console: {
      log: () => {},
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {}
    },
    // Timer handles must not keep the jest process alive.
    setTimeout: () => 1,
    setInterval: () => 1,
    clearTimeout: () => {},
    clearInterval: () => {},
    crypto: webcrypto, // randomUUID, SHA-256 content dedup and the AES-CBC path
    URL,
    Blob,
    TextDecoder,
    // Data-URL decoding is local; all other fetches answer "not there" for the tor probe.
    fetch: (url) => {
      if (typeof url === 'string' && url.startsWith('data:')) {
        const data = url.slice(url.indexOf(',') + 1);
        return Promise.resolve({
          blob: () => Promise.resolve(new Blob([Buffer.from(data, 'base64')]))
        });
      }
      return Promise.resolve({ ok: false, text: () => '', json: () => ({}) });
    },
    chrome,
    indexedDB: deepStub('indexedDB')
  };
  if (browserNamespace) {
    sandbox.browser = deepStub('browser');
  }
  const context = vm.createContext(sandbox);
  const script = new vm.Script(`${source}\n;({ ${EXPORT_NAMES.join(', ')} });`);
  return { ...script.runInContext(context), chrome };
}

const bg = loadBackground();

describe('Gecko/Tor detection', () => {
  test('Chrome is not misclassified when it exposes a browser namespace', () => {
    const chromeBg = loadBackground({ browserNamespace: true, manifest: { name: 'Chrome build' } });
    expect(chromeBg.geckoEngine()).toBe(false);
  });

  test('the Gecko manifest entry identifies Firefox/Tor builds', () => {
    const geckoBg = loadBackground({
      manifest: { browser_specific_settings: { gecko: { id: 'ablierated@example.test' } } }
    });
    expect(geckoBg.geckoEngine()).toBe(true);
  });
});

describe('Google Drive authentication', () => {
  test('Connect gets a Drive token through Chrome identity', async () => {
    const authBg = loadBackground({ browserNamespace: true });
    let tokenRequest = null;
    authBg.chrome.identity.getAuthToken = async (details) => {
      tokenRequest = details;
      return { token: 'drive-token' };
    };

    const response = await new Promise((resolve) => {
      authBg.handleMessage({ action: 'initiateGoogleAuth' }, null, resolve);
    });

    expect(tokenRequest).toEqual({
      interactive: true,
      scopes: ['https://www.googleapis.com/auth/drive.file']
    });
    expect(response).toEqual({ success: true, email: null });
  });
});

describe('download record and inline-media actions', () => {
  test('clear finished sweeps more than eight records without deleting files', async () => {
    const clearBg = loadBackground();
    const records = Array.from({ length: 12 }, (_, index) => ({
      id: `done-${index}`,
      status: 'complete'
    }));
    records.push({ id: 'active', status: 'downloading' });
    const deleted = [];
    const erased = [];
    let fileDeletes = 0;
    clearBg.downloadEngine.storage.getAllDownloads = async () => records;
    clearBg.downloadEngine.deleteDownload = async (id) => { deleted.push(id); };
    clearBg.chrome.runtime.id = 'extension-id';
    clearBg.chrome.downloads.removeFile = async () => { fileDeletes++; };
    clearBg.chrome.downloads.search = async () => [
      ...Array.from({ length: 12 }, (_, index) => ({
        id: index,
        byExtensionId: 'extension-id',
        state: 'complete'
      })),
      { id: 99, byExtensionId: 'someone-else', state: 'complete' },
      { id: 100, byExtensionId: 'extension-id', state: 'in_progress' }
    ];
    clearBg.chrome.downloads.erase = async ({ id }) => { erased.push(id); };

    const response = await new Promise((resolve) => {
      clearBg.handleMessage({ action: 'clearFinishedDownloads' }, null, resolve);
    });

    expect(response).toEqual({ success: true, count: 12, browserCount: 12 });
    expect(deleted).toHaveLength(12);
    expect(deleted).not.toContain('active');
    expect(erased).toHaveLength(12);
    expect(erased).not.toContain(99);
    expect(erased).not.toContain(100);
    expect(fileDeletes).toBe(0);
  });

  test('inline data downloads obey the auto-download setting', async () => {
    const inlineBg = loadBackground();
    let enabled = false;
    const downloads = [];
    inlineBg.chrome.storage.local.get = async () => ({ autoDownloadEnabled: enabled });
    inlineBg.chrome.downloads.download = async (options) => {
      downloads.push(options);
      return 1;
    };
    const request = {
      action: 'downloadInlineData',
      mediaInfo: {
        url: `data:image/png;base64,${'x'.repeat(15000)}`,
        filename: 'perchance-org_evolens/perchance-org_evolens_001.png'
      }
    };

    const skipped = await new Promise((resolve) => {
      inlineBg.handleMessage(request, null, resolve);
    });
    expect(skipped).toEqual({ success: true, skipped: true });
    expect(downloads).toHaveLength(0);

    enabled = true;
    const saved = await new Promise((resolve) => {
      inlineBg.handleMessage(request, null, resolve);
    });
    expect(saved).toEqual({ success: true });
    expect(downloads).toHaveLength(1);
    expect(downloads[0].filename).toBe(request.mediaInfo.filename);
  });

  test('an inline item label replaces the generic numbered filename', async () => {
    const inlineBg = loadBackground();
    const downloads = [];
    inlineBg.chrome.storage.local.get = async () => ({ autoDownloadEnabled: true });
    inlineBg.chrome.downloads.download = async (options) => { downloads.push(options); };

    const response = await new Promise((resolve) => {
      inlineBg.handleMessage({
        action: 'downloadInlineData',
        mediaInfo: {
          url: `data:image/png;base64,${'x'.repeat(15000)}`,
          filename: 'feed/feed_001.png',
          title: 'A named inline item'
        }
      }, null, resolve);
    });

    expect(response).toEqual({ success: true });
    expect(downloads[0].filename).toMatch(
      /^feed\/A named inline item \[[a-f0-9]{8}\]\.png$/
    );
  });
});

describe('content-hash deduplication', () => {
  function setupDedup() {
    const dedupBg = loadBackground();
    const state = {};
    const downloads = [];
    dedupBg.chrome.storage.local.get = async (keys) => {
      if (typeof keys === 'string') {
        return { [keys]: state[keys] };
      }
      return Object.fromEntries(keys.filter(key => key in state).map(key => [key, state[key]]));
    };
    dedupBg.chrome.storage.local.set = async (values) => { Object.assign(state, values); };
    dedupBg.chrome.downloads.download = async (options) => {
      downloads.push(options);
      return downloads.length;
    };
    dedupBg.chrome.downloads.search = async ({ id }) => [{
      id,
      state: 'complete',
      absolutePath: `D:\\DWhelper\\${downloads[id - 1].filename}`
    }];
    const storage = new dedupBg.DownloadStorage();
    storage.useMemoryStorage('test');
    return { dedupBg, storage, state, downloads };
  }

  async function stage(storage, id, content) {
    await storage.saveChunk(id, 0, Uint8Array.from(content).buffer);
  }

  test('the same bytes saved twice produce one browser download', async () => {
    const { storage, state, downloads } = setupDedup();
    await stage(storage, 'first', [1, 2, 3, 4]);
    await stage(storage, 'second', [1, 2, 3, 4]);

    const first = await storage.mergeChunks('first', 'same.webp');
    const second = await storage.mergeChunks('second', 'same.webp');

    expect(first.duplicate).toBeUndefined();
    expect(second).toEqual({
      duplicate: true,
      savedPath: 'D:\\DWhelper\\same.webp',
      filename: 'same.webp'
    });
    expect(downloads).toHaveLength(1);
    expect(Object.keys(state.contentHashIndex)).toHaveLength(1);
  });

  test('different bytes still download normally', async () => {
    const { storage, state, downloads } = setupDedup();
    await stage(storage, 'first', [1, 2, 3, 4]);
    await stage(storage, 'different', [1, 2, 3, 5]);

    await storage.mergeChunks('first', 'first.webp');
    const different = await storage.mergeChunks('different', 'different.webp');

    expect(different.duplicate).toBeUndefined();
    expect(downloads).toHaveLength(2);
    expect(Object.keys(state.contentHashIndex)).toHaveLength(2);
  });

  test('simultaneous identical saves are stopped by the in-flight guard', async () => {
    const { storage, downloads } = setupDedup();
    await stage(storage, 'first', [9, 8, 7, 6]);
    await stage(storage, 'parallel', [9, 8, 7, 6]);

    const results = await Promise.all([
      storage.mergeChunks('first', 'first.webp'),
      storage.mergeChunks('parallel', 'parallel.webp')
    ]);

    expect(results.filter(result => result.duplicate)).toHaveLength(1);
    expect(downloads).toHaveLength(1);
  });

  // The index is one storage key holding one object, so a concurrent
  // read-modify-write drops entries. With three downloads in flight (the default
  // concurrentDownloads) two of three hashes could vanish, and an unrecorded
  // hash is exactly what lets the same bytes land again as "(1)".."(N)".
  test('concurrent writes to the hash index keep every entry', async () => {
    const { dedupBg, state } = setupDedup();
    // Real latency between get and set, which is what opens the window.
    const tick = () => new Promise(resolve => setTimeout(resolve, 1));
    dedupBg.chrome.storage.local.get = async (keys) => {
      const snapshot = JSON.parse(JSON.stringify(state));
      await tick();
      return typeof keys === 'string' ? { [keys]: snapshot[keys] } : {};
    };
    dedupBg.chrome.storage.local.set = async (values) => {
      await tick();
      Object.assign(state, JSON.parse(JSON.stringify(values)));
    };

    await Promise.all(['aa', 'bb', 'cc', 'dd', 'ee'].map((seed, index) =>
      dedupBg.rememberContentHash(seed.repeat(32), `f${index}.webp`, `D:/DWhelper/f${index}.webp`)
    ));

    expect(Object.keys(state.contentHashIndex)).toHaveLength(5);
  });

  test('inline data with identical bytes is skipped too', async () => {
    const { dedupBg, downloads } = setupDedup();
    const request = {
      action: 'downloadInlineData',
      mediaInfo: {
        url: `data:image/png;base64,${Buffer.from('same-inline-content'.repeat(1000)).toString('base64')}`,
        filename: 'feed/repeated.png'
      }
    };
    const send = () => new Promise(resolve => {
      dedupBg.handleMessage(request, null, resolve);
    });

    expect(await send()).toEqual({ success: true });
    expect(await send()).toEqual({
      success: true,
      skipped: true,
      reason: 'duplicate-content',
      savedPath: 'feed/repeated.png'
    });
    expect(downloads).toHaveLength(1);
  });
});

describe('image and GIF batch queueing', () => {
  test('a video manifest does not remove 100 distinct images from detection', () => {
    const imageBg = loadBackground();
    const media = new Map();
    media.set('https://cdn.test/stream/master.m3u8', {
      url: 'https://cdn.test/stream/master.m3u8',
      mimeType: 'application/vnd.apple.mpegurl',
      size: null,
      timestamp: 1
    });
    const extensions = ['gif', 'webp', 'png', 'jpg'];
    for (let i = 0; i < 100; i++) {
      const url = `https://cdn.test/media/${1000 + Math.floor(i / 4)}.${extensions[i % 4]}`;
      media.set(url, { url, mimeType: `image/${extensions[i % 4]}`, size: 5000, timestamp: i + 2 });
    }
    imageBg.detectedMediaByTab.set(1, media);

    const detected = imageBg.getDetectedMediaForTab(1);

    expect(detected).toHaveLength(101);
    expect(detected.filter(item => /^image\//.test(item.mimeType))).toHaveLength(100);
    expect(new Set(detected.map(item => item.url)).size).toBe(101);
  });

  test('100 distinct image URLs queue once each regardless of format or numeric id', async () => {
    const queueBg = loadBackground();
    const state = {};
    queueBg.chrome.storage.local.get = async (keys) => {
      if (typeof keys === 'string') {
        return { [keys]: state[keys] };
      }
      return Object.fromEntries(keys.filter(key => key in state).map(key => [key, state[key]]));
    };
    queueBg.chrome.storage.local.set = async (values) => { Object.assign(state, values); };
    queueBg.downloadEngine.storage.useMemoryStorage('test');
    queueBg.downloadEngine.processQueue = () => {};
    const extensions = ['gif', 'webp', 'png', 'jpg'];
    const urls = Array.from({ length: 100 }, (_, i) =>
      `https://cdn.test/media/${1000 + Math.floor(i / 4)}.${extensions[i % 4]}`
    );
    const add = () => urls.map(url => queueBg.downloadEngine.addToQueue({
      url,
      pageUrl: 'https://feed.test/gallery',
      title: 'Gallery item'
    }));

    const firstIds = await Promise.all(add());
    const secondIds = await Promise.all(add());

    expect(firstIds.every(Boolean)).toBe(true);
    expect(new Set(firstIds).size).toBe(100);
    expect(queueBg.downloadEngine.downloadQueue.items).toHaveLength(100);
    expect(secondIds.every(id => id === null)).toBe(true);
    expect(queueBg.downloadEngine.downloadQueue.items).toHaveLength(100);
  });
});

function bytes(...rest) {
  return Uint8Array.from(rest);
}

describe('numeric settings coercion (v2.1.1 slider safety)', () => {
  test('non-numeric values fall back to the default', () => {
    expect(bg.coerceNumericSetting('abc', 'concurrentDownloads')).toBe(3);
  });

  test('values below the minimum fall back to the default', () => {
    // chunkSize 0 used to slip through the `|| DEFAULT` zero-trap.
    expect(bg.coerceNumericSetting(0, 'chunkSize')).toBe(1);
    expect(bg.coerceNumericSetting(0.01, 'chunkSize')).toBe(1);
  });

  test('values above the maximum clamp instead of rejecting', () => {
    expect(bg.coerceNumericSetting(99, 'retryAttempts')).toBe(10);
    expect(bg.coerceNumericSetting(20, 'concurrentDownloads')).toBe(8);
  });

  test('numeric strings are accepted', () => {
    expect(bg.coerceNumericSetting('2', 'concurrentDownloads')).toBe(2);
  });

  test('unbounded ranges keep high values', () => {
    expect(bg.coerceNumericSetting(50, 'chunkSize')).toBe(50);
  });
});

describe('filename sanitising (v2.0 path-escape guard)', () => {
  test('path and shell metacharacters are stripped, not replaced', () => {
    expect(bg.sanitizeFilename('a/b:c*?<>|"\\d')).toBe('abcd');
  });

  test('whitespace collapses and empty input falls back', () => {
    expect(bg.sanitizeFilename('  two   spaces  ')).toBe('two spaces');
    expect(bg.sanitizeFilename('')).toBe('downloaded_media');
    expect(bg.sanitizeFilename(null)).toBe('downloaded_media');
  });

  test('names are capped at 100 characters', () => {
    const long = 'x'.repeat(200);
    expect(bg.sanitizeFilename(long)).toBe('x'.repeat(100));
  });
});

describe('video-id derivation (v2.1.3 dedup identity)', () => {
  test('tokenised media URLs yield the trailing numeric id', () => {
    const result = bg.deriveVideoId('https://members.site/get_file/5/14843703.mp4');
    expect(result.id).toBe('14843703');
    expect(result.fromPage).toBe(false);
  });

  test('query-parameter ids win over the path scan', () => {
    const url = 'https://g.test/watch?viewkey=fnord12345';
    const result = bg.deriveVideoId(url, url);
    expect(result.id).toBe('fnord12345');
    expect(result.fromPage).toBe(true);
  });

  test('short opaque path segments are not treated as ids', () => {
    expect(bg.deriveVideoId('https://site.test/a/b/c.mp4')).toBe(null);
  });
});

describe('title-based naming (v2.1.4)', () => {
  test('a real title names the file; the id is no longer appended', () => {
    expect(bg.composeTitleWithId('My Movie', 'abc123')).toBe('My Movie');
  });

  test('generic titles fall back to the id', () => {
    expect(bg.composeTitleWithId('video', 'xyz789')).toBe('xyz789');
    expect(bg.composeTitleWithId('deadbeef12', 'xyz789')).toBe('xyz789');
  });

  test('nothing usable yields null', () => {
    expect(bg.composeTitleWithId(null, null)).toBe(null);
  });

  test('the build falls back through the template, then the title, then default', () => {
    expect(
      bg.buildDownloadFilename({ title: 'T t', id: 'i1', ext: '.mp4', template: '{title} [{id}].{ext}' })
    ).toBe('T t [i1].mp4');
    expect(bg.buildDownloadFilename({ title: 'video', id: 'abc123' })).toBe('abc123');
    expect(bg.buildDownloadFilename({ title: null, id: null })).toBe('downloaded_media');
  });

  test('only a later distinct same-title feed item gets an asset suffix', () => {
    expect(bg.buildDownloadFilename({
      title: 'Same title', id: 'asset-1', uniqueSuffix: false
    })).toBe('Same title');
    expect(bg.buildDownloadFilename({
      title: 'Same title', id: 'asset-2', uniqueSuffix: true
    })).toBe('Same title [asset-2]');
  });
});

describe('gallery assets get distinct names (the (1)..(100) pile)', () => {
  const key = bg.assetRegistryKey('sex', bg.shortUrlHash('https://sex.com/gifs/a.webp'));

  test('a gallery image is suffixed so 100 items cannot collapse onto one name', () => {
    expect(bg.galleryAssetNeedsSuffix(
      { url: 'https://sex.com/gifs/a.webp', title: 'kenzie reeves Gifs Sex.com', kind: 'gif' },
      'https://sex.com/gifs/a.webp', key
    )).toBe(true);
  });

  test('a titled video keeps its clean name', () => {
    expect(bg.galleryAssetNeedsSuffix(
      { url: 'https://x.test/a.mp4', title: 'My Clip' }, 'https://x.test/a.mp4', 'v2:x:1'
    )).toBe(false);
  });

  test('an untitled queue entry is suffixed rather than named generically', () => {
    expect(bg.galleryAssetNeedsSuffix(
      { url: 'https://x.test/a.mp4' }, 'https://x.test/a.mp4', 'v2:x:1'
    )).toBe(true);
  });

  test('no registry key means no suffix to spend', () => {
    expect(bg.galleryAssetNeedsSuffix({ url: 'https://x.test/a.mp4' }, 'https://x.test/a.mp4', null))
      .toBe(false);
  });

  test('two gallery assets with the same title end up with different filenames', () => {
    const one = bg.buildDownloadFilename({ title: 'Gallery', id: 'aaaa1111', uniqueSuffix: true });
    const two = bg.buildDownloadFilename({ title: 'Gallery', id: 'bbbb2222', uniqueSuffix: true });
    expect(one).not.toBe(two);
  });
});

describe('extension follows the container, not the URL name', () => {
  test('WebP bytes named .mp4 are relabelled from the content type', () => {
    expect(bg.ensureMediaExtension('downloaded_media.mp4', 'image/webp')).toBe('downloaded_media.webp');
    expect(bg.ensureMediaExtension('clip (2).mp4', 'image/webp')).toBe('clip (2).webp');
  });

  test('a generic name with no extension gains one from the content type', () => {
    expect(bg.ensureMediaExtension('downloaded_media', 'image/webp')).toBe('downloaded_media.webp');
    expect(bg.ensureMediaExtension('downloaded_media', 'video/mp4')).toBe('downloaded_media.mp4');
  });

  test('a name that already agrees with the content type is untouched', () => {
    expect(bg.ensureMediaExtension('clip.mp4', 'video/mp4')).toBe('clip.mp4');
    expect(bg.ensureMediaExtension('still.webp', 'image/webp')).toBe('still.webp');
  });

  test('an image extension over video bytes is corrected (the .jpg.mp4 disease)', () => {
    expect(bg.ensureMediaExtension('thumb.jpg', 'video/mp4')).toBe('thumb.mp4');
  });

  test('image content types map to real extensions', () => {
    expect(bg.EXTENSION_BY_CONTENT_TYPE['image/webp']).toBe('.webp');
    expect(bg.EXTENSION_BY_CONTENT_TYPE['image/png']).toBe('.png');
    expect(bg.EXTENSION_BY_CONTENT_TYPE['image/jpeg']).toBe('.jpg');
  });
});

describe('brand-suffix stripping (v2.1.5, separators | — · -)', () => {
  test('trailing site name after a bar is stripped when it matches the host', () => {
    expect(bg.stripSiteSuffix('Girl in Rain | RedGIFs', 'https://www.redgifs.com/watch/x')).toBe('Girl in Rain');
  });

  test('em-dash brand tails are stripped too', () => {
    expect(bg.stripSiteSuffix('Sunset 4K \u2014 pvvstream', 'https://pvvstream.pro/watch/1')).toBe('Sunset 4K');
  });

  test('a genuine "Artist - Track" title keeps its second half', () => {
    expect(bg.stripSiteSuffix('Artist - Track Name', 'https://bandcamp.com/track/x')).toBe('Artist - Track Name');
  });
});

describe('media content-type gate (v2.1.2)', () => {
  test('page and script payloads are rejected', () => {
    expect(bg.isMediaContentType('application/json; charset=utf-8')).toBe(false);
    expect(bg.isMediaContentType('text/html')).toBe(false);
  });

  test('media types and unknown types pass', () => {
    expect(bg.isMediaContentType('video/mp4;chunk=1')).toBe(true);
    expect(bg.isMediaContentType('')).toBe(true);
  });
});

describe('magic-byte payload gate (v2.1.6/2.1.7)', () => {
  test('HLS playlists are media by design', () => {
    expect(bg.looksLikeMediaPayload(bytes(...[...Buffer.from('#EXTM3U\n#EXT')]))).toBe(true);
  });

  test('JSON and HTML bodies are junk named like a video', () => {
    expect(bg.looksLikeMediaPayload(bytes(...[...Buffer.from(' {"a":1}')]))).toBe(false);
    expect(bg.looksLikeMediaPayload(bytes(...[...Buffer.from(' <html>')]))).toBe(false);
  });

  test('GIF needs an explicit opt-in (tracking pixels are GIFs)', () => {
    const gif = bytes(0x47, 0x49, 0x46, 0x38, 0x39, 0x61);
    expect(bg.looksLikeMediaPayload(gif)).toBe(false);
    expect(bg.looksLikeMediaPayload(gif, { allowGif: true })).toBe(true);
  });

  test('a lone 0x47 must show the next TS packet header', () => {
    const short = new Uint8Array(188);
    short[0] = 0x47;
    short[187] = 0x00;
    expect(bg.looksLikeMediaPayload(short)).toBe(false);

    const long = new Uint8Array(189);
    long[0] = 0x47;
    long[188] = 0x47;
    expect(bg.looksLikeMediaPayload(long)).toBe(true);
  });

  test('container signatures pass: ftyp, ID3, FLAC', () => {
    const mp4 = new Uint8Array(12);
    mp4[4] = 0x66;
    mp4[5] = 0x74;
    mp4[6] = 0x79;
    mp4[7] = 0x70;
    expect(bg.looksLikeMediaPayload(mp4)).toBe(true);
    expect(bg.looksLikeMediaPayload(bytes(0x49, 0x44, 0x33, 0x04))).toBe(true);
    expect(bg.looksLikeMediaPayload(bytes(0x66, 0x4c, 0x61, 0x43))).toBe(true);
  });

  test('empty payloads are never media', () => {
    expect(bg.looksLikeMediaPayload(new Uint8Array(0))).toBe(false);
  });
});

describe('volatile-token URL dedup', () => {
  test('regenerated query tokens and fragments are stripped', () => {
    expect(bg.normalizeMediaUrl('https://a.test/v.mp4?ts=123&token=abc&quality=high#frag')).toBe('https://a.test/v.mp4?quality=high');
  });

  test('non-volatile parameters survive', () => {
    expect(bg.normalizeMediaUrl('https://a.test/v.mp4?quality=high&sig=x')).toBe('https://a.test/v.mp4?quality=high');
  });

  test('unparseable URLs are returned untouched', () => {
    expect(bg.normalizeMediaUrl('not a url')).toBe('not a url');
  });
});

describe('extension stacking guard (v2.1.4 .jpg.mp4 fix)', () => {
  test('stale image extension is swapped for the arriving container', () => {
    expect(bg.ensureMediaExtension('thumb.jpg', 'video/mp4')).toBe('thumb.mp4');
  });

  test('honest media extensions stay put', () => {
    expect(bg.ensureMediaExtension('clip.mp3', 'audio/mpeg')).toBe('clip.mp3');
  });

  test('thumbnail name dropped when the type is unmappable', () => {
    expect(bg.ensureMediaExtension('clip.jpg', 'application/octet-stream')).toBe('clip');
  });

  test('image payloads under an image type keep their name', () => {
    expect(bg.ensureMediaExtension('photo.jpg', 'image/jpeg')).toBe('photo.jpg');
  });
});

describe('HLS byte-range and encryption parsing', () => {
  test('length@offset ranges map to inclusive [start,end] spans', () => {
    expect(bg.parseByteRange('100@200')).toEqual({ start: 200, end: 299, next: 300 });
  });

  test('bare lengths continue from the previous end', () => {
    expect(bg.parseByteRange('50', 300)).toEqual({ start: 300, end: 349, next: 350 });
  });

  test('junk ranges yield null', () => {
    expect(bg.parseByteRange('abc')).toBe(null);
    expect(bg.parseByteRange('0')).toBe(null);
  });

  test('AES-128 keys parse; other methods throw a yt-dlp pointer', () => {
    const key = bg.parseHlsKey(
      '#EXT-X-KEY:METHOD=AES-128,URI="https://keys.site/k.bin?kid=1",IV=0x00000000000000000000000000000002',
      'https://stream.site/a/index.m3u8'
    );
    expect(key.method).toBe('AES-128');
    expect(key.keyUrl).toBe('https://keys.site/k.bin?kid=1');
    expect(key.iv.length).toBe(16);
    expect(key.iv[15]).toBe(2);

    expect(bg.parseHlsKey('#EXT-X-KEY:METHOD=NONE')).toBe(null);
    expect(() => bg.parseHlsKey('#EXT-X-KEY:METHOD=AES-256,URI="/k.bin"')).toThrow('use Download with yt-dlp');
  });

  test('missing-IV sequences become big-endian 128-bit counters', () => {
    const iv = bg.sequenceIvU8(300);
    expect(iv.length).toBe(16);
    expect(iv[15]).toBe(44);
    expect(iv[14]).toBe(1);
  });

  test('segment templates expand RepresentationID and padded Number', () => {
    expect(bg.expandSegmentTemplate('seg-$RepresentationID$-$Number%05d$.m4s', '1', 7)).toBe('seg-1-00007.m4s');
  });

  test('ISO durations parse to seconds', () => {
    expect(bg.parseIsoDuration('PT1H2M3.5S')).toBeCloseTo(3723.5, 5);
    expect(bg.parseIsoDuration('')).toBe(0);
  });
});

describe('storage subdirectory guard', () => {
  test('drive paths become clean subdirectories', () => {
    expect(bg.toSubdirectory('C:\\Media\\Video')).toBe('Media/Video');
  });

  test('illegal filename characters reject the whole value', () => {
    expect(bg.toSubdirectory('bad*name')).toBe(null);
    expect(bg.toSubdirectory('')).toBe(null);
  });
});

describe('asset registry identity', () => {
  test('v2-namespaced key requires both site and id', () => {
    expect(bg.assetRegistryKey('vreddit', '14843703')).toBe('v2:vreddit:14843703');
    expect(bg.assetRegistryKey('site', null)).toBe(null);
  });
});

describe('ad-filter rule catalogue', () => {
  const engine = new bg.AdFilterEngine();

  test('ad and tracker domain lists are exposed', () => {
    expect(engine.categoryRules.ads).toEqual(['googlesyndication.com', 'doubleclick.net', 'adnxs.com', 'googleadservices.com']);
    expect(engine.categoryRules.tracking).toEqual(['google-analytics.com', 'googletagmanager.com', 'connect.facebook.net', 'scorecardresearch.com']);
  });

  test('static Gecko rulesets carry the same domains as the engine', () => {
    const expectedIds = {
      'ads.json': [1001, 1002, 1003, 1004],
      'tracking.json': [2001, 2002, 2003, 2004]
    };
    for (const [name, category] of [['ads.json', 'ads'], ['tracking.json', 'tracking']]) {
      const rules = JSON.parse(fs.readFileSync(path.join(ROOT, 'rules', name), 'utf8'));
      const domains = [...engine.categoryRules[category]]; // host-realm copy for toEqual
      expect(rules.map((rule) => rule.id)).toEqual(expectedIds[name]);
      expect(rules.map((rule) => rule.condition.urlFilter)).toEqual(domains.map((domain) => `||${domain}`));
    }
  });
});

describe('download queue ordering', () => {
  const queue = new bg.PriorityQueue();

  test('highest priority dequeues first; removals target ids', () => {
    queue.enqueue({ id: 'a', priority: 1 });
    queue.enqueue({ id: 'b', priority: 5 });
    queue.enqueue({ id: 'c', priority: 3 });
    expect(queue.dequeue().id).toBe('b');
    queue.remove('c');
    expect(queue.size()).toBe(1);
    expect(queue.dequeue().id).toBe('a');
  });
});

describe('storage-failure shape (read-only IndexedDB detection)', () => {
  test('memory store shape and read-only matcher', () => {
    const store = bg.DownloadStorage.createMemoryStore();
    // Maps built in the sandbox realm: assert behaviour, not host instanceof.
    expect(store.downloads.size).toBe(0);
    expect(store.downloads.has('anything')).toBe(false);
    expect(store.chunks.size).toBe(0);
    store.chunks.set('k1', 1);
    expect(store.chunks.has('k1')).toBe(true);
    const readOnly = new Error('IndexedDB refused the write');
    readOnly.name = 'InvalidStateError';
    expect(bg.DownloadStorage.isReadOnlyError(readOnly)).toBe(true);
    expect(bg.DownloadStorage.isReadOnlyError(new Error('this IndexedDB is read-only'))).toBe(true);
    expect(bg.DownloadStorage.isReadOnlyError(new Error('nothing wrong'))).toBe(false);
  });
});

describe('auto-download while an infinite-scrolling page keeps loading clips', () => {
  // RedGIFs' home feed (and any virtualized listing) keeps appending media:
  // each detection burst re-runs queueBestForTab on the accumulating per-tab
  // candidate pool. The pick must advance to the next unseen clip, not stall
  // on the overall best until the 25-per-tab cap silences it.
  const feedTab = 424242;
  const clipA = 'https://feed.test/vid/alpha.mp4';
  const clipB = 'https://feed.test/vid/beta.mp4';
  const seenKeys = () => bg.seenAutoDownloadUrls.get(feedTab);

  bg.detectedMediaByTab.set(feedTab, new Map([
    [clipA, { url: clipA, size: 50 * 1024 * 1024, mimeType: 'video/mp4', timestamp: 1 }],
    [clipB, { url: clipB, size: 10 * 1024 * 1024, mimeType: 'video/mp4', timestamp: 2 }]
  ]));

  test('first burst queues the largest candidate', async () => {
    // The stubbed storage layer cannot finish the real IndexedDB write past the
    // pick, so the queue hand-off is what we assert through the seen-set: the
    // candidate is claimed before addToQueue ever runs.
    let threw = null;
    try {
      await bg.queueBestForTab(feedTab, { detectedUrl: clipA, mediaCount: 2 });
    } catch (error) {
      threw = error;
    }
    expect(seenKeys().has(bg.normalizeMediaUrl(clipA))).toBe(true);
    expect(seenKeys().size).toBe(1);
    if (threw) {
      expect(threw.message).toContain('transaction'); // storage stub boundary, not the pick
    }
  });

  test('later bursts claim the next unseen clip instead of stalling', async () => {
    let threw = null;
    try {
      await bg.queueBestForTab(feedTab, { detectedUrl: clipB, mediaCount: 2 });
    } catch (error) {
      threw = error;
    }
    expect(seenKeys().has(bg.normalizeMediaUrl(clipB))).toBe(true);
    expect(seenKeys().size).toBe(2);
    if (threw) {
      expect(threw.message).toContain('transaction');
    }
  });

  test('a burst with nothing new returns null without touching the seen set', async () => {
    const third = await bg.queueBestForTab(feedTab, { detectedUrl: clipB, mediaCount: 2 });
    expect(third).toBeNull();
    expect(seenKeys().size).toBe(2);
  });

  test('same-title feed items request a suffix only for the later asset', async () => {
    const queueBg = loadBackground();
    const queued = [];
    const tabId = 991199;
    const first = 'https://feed.test/first.mp4';
    const second = 'https://feed.test/second.mp4';
    queueBg.downloadEngine.addToQueue = async (options) => {
      queued.push(options);
      return options.url;
    };
    queueBg.detectedMediaByTab.set(tabId, new Map([
      [first, { url: first, size: 20, mimeType: 'video/mp4' }],
      [second, { url: second, size: 10, mimeType: 'video/mp4' }]
    ]));

    await queueBg.queueBestForTab(tabId, {
      detectedUrl: first, itemTitle: 'Repeated title', mediaCount: 2
    });
    await queueBg.queueBestForTab(tabId, {
      detectedUrl: second, itemTitle: 'Repeated title', mediaCount: 2
    });

    expect(queued.map(item => item.uniqueSuffix)).toEqual([false, true]);
  });
});
