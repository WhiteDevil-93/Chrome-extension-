'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

function loadPopup(pick, sendMessage) {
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
  const source = [fs.readFileSync(path.join(__dirname, '..', 'lib', 'host-normalizer.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'drop-classes.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'media-kinds.js'), 'utf8')].join(String.fromCharCode(10));
  return new vm.Script(`${source}\n;(${pick});`)
    .runInContext(vm.createContext(sandbox));
}

const loadStartVideo = (sendMessage) =>
  loadPopup('({ startVideoWithYtDlp })', sendMessage).startVideoWithYtDlp;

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
    { action: 'downloadWithYtDlp', url: tab.url, playlist: false, force: false },
    { action: 'downloadRelatedWithYtDlp', url: tab.url, limit: 1, force: false }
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


test('a forced single re-run reaches yt-dlp past the index that waved it off', async () => {
  const calls = [];
  const startVideo = loadStartVideo(async (message) => {
    calls.push(message);
    return { success: true, outputDir: 'D:/Downloads', count: 1 };
  });

  await startVideo({ url: 'https://site.test/videos/one-real-card' }, true);

  // Without the flag the recent index skips every later click, which is how a page
  // whose first try deduped became unreachable for the life of that entry.
  expect(calls).toEqual([
    { action: 'downloadWithYtDlp', url: 'https://site.test/videos/one-real-card', playlist: false, force: true }
  ]);
});

test('the row label names the outcome it actually got', async () => {
  const queueOutcomeLabel = loadPopup('({ queueOutcomeLabel })', async (message) => message).queueOutcomeLabel;

  expect(queueOutcomeLabel({ id: 'd1', deduped: null })).toBe('Queued');
  // A dedupe hit hands back the live record's id; counting that as new work is what
  // made an already-downloaded asset read as a download that had gone missing.
  expect(queueOutcomeLabel({ id: 'd9', deduped: 'index' })).toBe('Already in library');
  expect(queueOutcomeLabel({ id: 'd9', deduped: 'record' }, '720p')).toBe('Already in library: 720p');
  expect(queueOutcomeLabel(null)).toBe('Not queued');
  expect(queueOutcomeLabel({ id: null, deduped: null }, '1080p')).toBe('Not queued: 1080p');
});

test('a completed row renders and fingerprints its postprocess warning', () => {
  const { downloadStatusReason, rowSignature } = loadPopup(
    '({ downloadStatusReason, rowSignature })', async (message) => message);
  const row = {
    id: 'w1', status: 'complete', filename: 'clip.mp4',
    warning: 'postprocess failed (exit 1)'
  };
  expect(downloadStatusReason(row)).toBe(' — postprocess failed (exit 1)');
  expect(rowSignature(row)).not.toBe(rowSignature({ ...row, warning: null }));
});

test('an unverified duplicate is named and changes the row fingerprint', () => {
  const { downloadStatusReason, rowSignature } = loadPopup(
    '({ downloadStatusReason, rowSignature })', async (message) => message);
  const row = {
    id: 'u1', status: 'skipped', filename: 'clip.mp4', receiptUnverified: true
  };
  expect(downloadStatusReason(row)).toMatch(/unverified; Retry saves a fresh copy/);
  expect(rowSignature(row)).not.toBe(rowSignature({ ...row, receiptUnverified: false }));
});

test('the status lines name the folder the host reports', () => {
  const source = [fs.readFileSync(path.join(__dirname, '..', 'lib', 'host-normalizer.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'drop-classes.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'media-kinds.js'), 'utf8')].join(String.fromCharCode(10));
  // The toast answers "where did that go" right after a click, and the completed
  // header keeps the answer on screen after the toast fades; both read the same
  // field off the tools probe rather than asking the host twice.
  const suffix = 'libraryTarget ? ` -> ${libraryTarget}`';
  expect(source.split(suffix).length - 1).toBe(2);
  expect(source).toContain('library ${libraryTarget}');
});

test('a tick paints where the bytes are, not just a rounded percentage', () => {
  const { formatTick } = loadPopup('({ formatTick })', async (message) => message);

  expect(formatTick({ progress: 12.5 })).toBe('downloading · 12.5%');
  // The byte pair is the point of the whole change: a 22 MB file that has 512 KB
  // in hand reads as work in progress instead of a bar stuck at zero.
  expect(formatTick({ progress: 12.5, bytesDone: 512 * 1024, totalBytes: 23228578 }))
    .toBe('downloading · 12.5% · 512 KB / 22.2 MB');
  // Bytes without a declared total still say something useful.
  expect(formatTick({ progress: 0, bytesDone: 4096 })).toBe('downloading · 0.0% · 4 KB');
  // Once the body is in hand the worker sends the save phase, and the wording
  // changes so a 100% bar is not mistaken for a still-running transfer.
  expect(formatTick({ progress: 100, speed: 2202009 })).toBe('saving · 100.0% · 2.1 MB/s');
  // yt-dlp hands over its own speed and ETA strings; reformatting them would
  // contradict the tool's own numbers, so they ride through untouched.
  expect(formatTick({ progress: 40, speed: '2.10MiB/s', eta: '00:31' }))
    .toBe('downloading · 40.0% · 2.10MiB/s · 00:31 left');
  // A missing total is not a zero total: no `/ 0 B` on the row.
  expect(formatTick({ progress: 7, bytesDone: 7168, totalBytes: 0 })).toBe('downloading · 7.0% · 7 KB');
});

test('a tick carries forward what the last tick knew', () => {
  const { mergeTick } = loadPopup('({ mergeTick })', async (message) => message);

  // The built-in engine posts bytes; a worker label arrives as its own message.
  // Whichever lands last must not blank the other out.
  const bytes = mergeTick({ progress: 0, bytesDone: 4096, totalBytes: 32768 }, { progress: 12.5 });
  expect(bytes).toEqual({ progress: 12.5, bytesDone: 4096, totalBytes: 32768 });
  const labelled = mergeTick(bytes, { label: 'Amateur Babe - Clip.mp4' });
  expect(labelled.bytesDone).toBe(4096);
  expect(labelled.label).toBe('Amateur Babe - Clip.mp4');
  // A queued batch re-announces its rows at 0%. The previous video's byte counts
  // would otherwise sit on the fresh row and read as already-half-downloaded.
  expect(mergeTick({ progress: 80, bytesDone: 20480, totalBytes: 32768, speed: 1024 }, { progress: 0 }))
    .toEqual({ progress: 0, label: undefined });
  // A tick that carries nothing new keeps the row as it was.
  expect(mergeTick({ progress: 50, bytesDone: 100 }, {})).toEqual({ progress: 50, bytesDone: 100 });
});

test('the rate comes from two samples and a stalled stream reads as stalled', () => {
  const { ratePerSecond } = loadPopup('({ ratePerSecond })', async (message) => message);

  // Two megabytes over two seconds is a megabyte per second.
  expect(ratePerSecond(1048576, 1000, 3145728, 3000)).toBeCloseTo(1048576, 6);
  // Samples closer together than the tick window cannot support a rate yet, and
  // an early guess would jump around on noise.
  expect(ratePerSecond(1048576, 1000, 1048832, 1200)).toBe(0);
  // Bytes going backwards (a resumed chunk) must not show negative speed.
  expect(ratePerSecond(4096, 1000, 512, 4000)).toBe(0);
});

test('the bar is driven by ticks, not by a re-render on a timer', () => {
  const source = [fs.readFileSync(path.join(__dirname, '..', 'lib', 'host-normalizer.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'drop-classes.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'media-kinds.js'), 'utf8')].join(String.fromCharCode(10));
  // The old wording is what made the bar useless: it printed a whole-number
  // percentage that only moved when a chunk finished.
  expect(source).not.toContain('downloading - ${request.progress');
  // Repaint is coalesced through one scheduled frame, so thousands of ticks per
  // body cannot each touch the DOM.
  expect(source).toContain('setTimeout(flushTicks, 100)');
  expect(source).toContain('dirtyTicks.add(request.downloadId)');
  // A finished row must not keep a stale "downloading" label: every terminal
  // message drops the id from the tick bookkeeping.
  const cleanup = "byteSamples.delete(request.downloadId)";
  expect(source.split(cleanup).length - 1).toBe(4);
});
