'use strict';

// offscreen-merge.js is the blob-URL factory + download leg the service
// worker's merge lane runs through (a Chrome MV3 service worker has no
// URL.createObjectURL). It runs inside a chrome.offscreen document, so the
// tests load it into a vm context with the handful of globals that document
// has: chrome.downloads, chrome.offscreen.closeDocument, Blob, URL and a
// clock. The worker side of the protocol is pinned in
// tests/background-functions.test.js ("the offscreen lane saves the merge...").

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function loadDocument({ downloadImpl = null, BlobImpl = Blob } = {}) {
  const source = fs.readFileSync(path.join(ROOT, 'offscreen-merge.js'), 'utf8');
  const state = {
    downloads: [],
    changeListeners: [],
    removedListeners: [],
    closed: 0,
    revoked: [],
    blobs: [],
    blobPartTypes: [],
    connectHandler: null
  };
  const chrome = {
    runtime: {
      onConnect: {
        addListener: (fn) => { state.connectHandler = fn; }
      }
    },
    downloads: {
      download: downloadImpl || ((options) => {
        state.downloads.push(options);
        return Promise.resolve(state.downloads.length);
      }),
      onChanged: {
        addListener: (fn) => state.changeListeners.push(fn),
        removeListener: (fn) => state.removedListeners.push(fn)
      }
    },
    offscreen: {
      closeDocument: () => {
        state.closed++;
        return Promise.resolve();
      }
    }
  };
  const sandbox = {
    chrome,
    URL: {
      createObjectURL: (blob) => { state.blobs.push(blob); return URL.createObjectURL(blob); },
      revokeObjectURL: (url) => state.revoked.push(url)
    },
    Blob: class TrackedBlob extends BlobImpl {
      constructor(parts, options) {
        super(parts, options);
        state.blobPartTypes.push(parts.map(part => part instanceof BlobImpl ? 'blob' : 'raw'));
      }
    },
    atob,
    // The idle-close clock completes on the next tick: the guard checks
    // (ports, downloads) still run first, so an active merge never closes.
    setTimeout: (fn) => { Promise.resolve().then(fn); return 1; },
    clearTimeout: () => {},
    console: { log: () => {}, warn: () => {}, error: () => {} }
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'offscreen-merge.js' });
  return { state };
}

function fakePort(state) {
  const sent = [];
  const port = {
    sent,
    onMessage: {
      addListener: (fn) => { port.__message = fn; },
      removeListener: () => {}
    },
    onDisconnect: {
      addListener: (fn) => { port.__disconnect = fn; }
    },
    postMessage: (msg) => sent.push(msg)
  };
  state.connectHandler(port);
  return port;
}

const settle = () => new Promise(resolve => setImmediate(resolve));

describe('offscreen-merge document', () => {
  test('the chunks assemble into one download and the terminal state revokes the URL', async () => {
    const { state } = loadDocument();
    expect(typeof state.connectHandler).toBe('function');
    const port = fakePort(state);

    port.__message({ type: 'chunk-batch', parts: [new Uint8Array([1, 2, 3, 4])] });
    port.__message({ type: 'chunk-batch', parts: [new Uint8Array([5, 6])] });
    port.__message({ type: 'save', mime: 'video/mp4', filename: 'sub/merged.mp4' });
    await settle();

    expect(state.downloads).toHaveLength(1);
    expect(state.downloads[0].filename).toBe('sub/merged.mp4');
    expect(state.downloads[0].url).toMatch(/^blob:/);
    expect(state.downloads[0].conflictAction).toBe('uniquify');
    expect(state.downloads[0].saveAs).toBe(false);
    const saved = port.sent.find(message => message.type === 'saved');
    expect(saved).toBeTruthy();
    expect(saved.chromeDownloadId).toBe(1);

    // The download reaching a terminal state is what frees the blob.
    for (const fn of state.changeListeners) {
      fn({ id: 1, state: { current: 'complete' } });
    }
    expect(state.revoked).toEqual([state.downloads[0].url]);
    expect(state.removedListeners).toHaveLength(1);

    // Every port gone and no download in flight: the document closes.
    port.__disconnect();
    await settle();
    expect(state.closed).toBe(1);
  });

  test('the document stays open while a download it started is still running', async () => {
    const { state } = loadDocument();
    const port = fakePort(state);

    port.__message({ type: 'chunk-batch', parts: [new Uint8Array([9])] });
    port.__message({ type: 'save', mime: 'video/mp4', filename: 'merged.mp4' });
    await settle();
    expect(state.downloads).toHaveLength(1);

    // The worker disconnects as soon as it has the download id; the blob is
    // still being written, so closing now would pull the URL out mid-read.
    port.__disconnect();
    await settle();
    expect(state.closed).toBe(0);

    for (const fn of state.changeListeners) {
      fn({ id: 1, state: { current: 'interrupted' } });
    }
    await settle();
    expect(state.revoked).toEqual([state.downloads[0].url]);
    expect(state.closed).toBe(1);
  });

  test('base64 batches reassemble the exact bytes', async () => {
    const { state } = loadDocument();
    const port = fakePort(state);
    const expected = Uint8Array.from([0, 1, 2, 127, 128, 255, 42]);
    port.__message({ type: 'chunk-batch', parts: [Buffer.from(expected).toString('base64')] });
    port.__message({ type: 'save', mime: 'video/mp4', filename: 'merged.mp4' });
    await settle();

    expect(state.downloads).toHaveLength(1);
    expect(new Uint8Array(await state.blobs[0].arrayBuffer())).toEqual(expected);
  });

  test('multiple batches spill through Blobs and preserve exact bytes', async () => {
    const { state } = loadDocument();
    const port = fakePort(state);
    port.__message({ type: 'chunk-batch', parts: [new Uint8Array([1, 2])] });
    port.__message({ type: 'chunk-batch', parts: [new Uint8Array([3, 4])] });
    port.__message({ type: 'save', mime: 'video/mp4', filename: 'merged.mp4' });
    await settle();

    expect(state.blobPartTypes.at(-1)).toEqual(['blob', 'blob']);
    expect(new Uint8Array(await state.blobs[0].arrayBuffer())).toEqual(
      Uint8Array.from([1, 2, 3, 4]));
  });

  test('a refused download answers the worker with an error, not a hang', async () => {
    const { state } = loadDocument({
      downloadImpl: () => Promise.reject(new Error('filename rejected'))
    });
    const port = fakePort(state);

    port.__message({ type: 'chunk-batch', parts: [new Uint8Array([7])] });
    port.__message({ type: 'save', mime: 'video/mp4', filename: 'merged.mp4' });
    await settle();

    const error = port.sent.find(message => message.type === 'error');
    expect(error).toBeTruthy();
    expect(error.message).toContain('filename rejected');
    expect(port.sent.find(message => message.type === 'saved')).toBeUndefined();
  });
});