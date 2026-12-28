'use strict';

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MODULE = path.join(ROOT, 'lib', 'offscreen-merge-lane.js');

function loadLane(state) {
  const listeners = [];
  global.chrome = {
    offscreen: {
      hasDocument: async () => {
        state.hasCalls += 1;
        return state.open;
      },
      createDocument: async () => {
        state.created += 1;
        state.open = true;
      }
    },
    runtime: {
      getURL: (name) => `chrome-extension://test/${name}`,
      connect: () => {
        const port = {
          onMessage: { addListener: (fn) => listeners.push(fn) },
          onDisconnect: { addListener: (fn) => { port.__disconnect = fn; } },
          postMessage: (message) => {
            if (message.type === 'save') {
              for (const fn of listeners.slice()) fn({ type: 'saved', chromeDownloadId: state.created });
            }
          },
          disconnect: () => { if (port.__disconnect) port.__disconnect(); }
        };
        state.ports.push(port);
        return port;
      }
    }
  };
  delete require.cache[MODULE];
  return require(MODULE);
}

afterEach(() => {
  delete global.chrome;
  delete require.cache[MODULE];
});

test('a second merge recreates a document after the first document closes', async () => {
  const state = { open: false, hasCalls: 0, created: 0, ports: [] };
  const lane = loadLane(state);
  const options = { filename: 'merged.mp4' };
  await lane.downloadViaOffscreenDocument([new Uint8Array([1])], 'video/mp4', options);
  expect(state.created).toBe(1);

  // The document's idle close happens after the port disconnects. The next
  // merge must ask hasDocument again instead of reusing the resolved promise.
  state.open = false;
  await lane.downloadViaOffscreenDocument([new Uint8Array([2])], 'video/mp4', options);
  expect(state.hasCalls).toBe(2);
  expect(state.created).toBe(2);
});
