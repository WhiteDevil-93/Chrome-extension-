'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

function loadStartVideo(sendMessage) {
  const sandbox = {
    chrome: {
      runtime: {
        getURL: (name) => name,
        sendMessage,
        onMessage: { addListener: () => {} }
      }
    },
    document: { addEventListener: () => {} },
    fetch: async () => ({ ok: false }),
    console: { error: () => {} },
    URL
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8');
  return new vm.Script(`${source}\n;({ startVideoWithYtDlp });`)
    .runInContext(vm.createContext(sandbox)).startVideoWithYtDlp;
}

test('an unsupported listing retries only its first linked video page', async () => {
  const calls = [];
  const startVideo = loadStartVideo(async (message) => {
    calls.push(message);
    if (message.action === 'downloadWithYtDlp') {
      return {
        success: false,
        error: 'yt-dlp exited with code 1: ERROR: Unsupported URL: https://thisvid.com/categories/male-verbal/most-popular/2/'
      };
    }
    return { success: true, outputDir: 'D:/Downloads', count: 1 };
  });
  const tab = { url: 'https://thisvid.com/categories/male-verbal/most-popular/2/' };

  const result = await startVideo(tab);

  expect(result.success).toBe(true);
  expect(calls).toEqual([
    { action: 'downloadWithYtDlp', url: tab.url, playlist: false },
    { action: 'downloadRelatedWithYtDlp', url: tab.url, limit: 1 }
  ]);
});

test('other yt-dlp errors do not trigger the listing fallback', async () => {
  const calls = [];
  const startVideo = loadStartVideo(async (message) => {
    calls.push(message);
    return { success: false, error: 'HTTP 403 Forbidden' };
  });

  await expect(startVideo({ url: 'https://media.test/private' })).rejects.toThrow('HTTP 403');
  expect(calls).toHaveLength(1);
});
