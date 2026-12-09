'use strict';

// Chrome offscreen documents do not expose chrome.downloads. The document
// must hand the blob URL to the service worker, keep the URL alive, and revoke
// it when the worker says the download is terminal.

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function load() {
  const source = fs.readFileSync(path.join(ROOT, 'offscreen-merge.js'), 'utf8');
  const state = { sent: [], revoked: [], closed: 0, connect: null };
  const chrome = {
    runtime: { onConnect: { addListener: (fn) => { state.connect = fn; } } },
    offscreen: { closeDocument: () => { state.closed++; return Promise.resolve(); } }
    // chrome.downloads is deliberately absent, as in a real offscreen document.
  };
  const sandbox = {
    chrome,
    URL: {
      createObjectURL: () => 'blob:offscreen-test',
      revokeObjectURL: (url) => state.revoked.push(url)
    },
    Blob,
    setTimeout: () => 1,
    clearTimeout: () => {},
    console: { log: () => {}, warn: () => {}, error: () => {} }
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'offscreen-merge.js' });
  return state;
}

test('without chrome.downloads the document posts the blob URL and revokes on request', () => {
  const state = load();
  const port = {
    sent: [],
    onMessage: { addListener: (fn) => { port.__message = fn; } },
    onDisconnect: { addListener: (fn) => { port.__disconnect = fn; } },
    postMessage: (message) => port.sent.push(message),
    disconnect: () => {}
  };
  state.connect(port);

  port.__message({ type: 'chunk-batch', parts: [new Uint8Array([1, 2, 3])] });
  port.__message({ type: 'save', mime: 'video/mp4', filename: 'merged.mp4' });

  const blob = port.sent.find((message) => message.type === 'blob-url');
  expect(blob).toBeTruthy();
  expect(blob.url).toBe('blob:offscreen-test');
  expect(blob.filename).toBe('merged.mp4');
  expect(port.sent.find((message) => message.type === 'saved')).toBeUndefined();
  expect(state.revoked).toEqual([]);

  port.__message({ type: 'revoke', url: 'blob:offscreen-test' });
  expect(state.revoked).toEqual(['blob:offscreen-test']);
});
