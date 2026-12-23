'use strict';

// The five JS entry points of this extension talk to each other over string
// `action` protocols (chrome.runtime.sendMessage, tabs.sendMessage and the
// native host's JSON messages). Nothing in the browser checks that both sides
// of one of those edges spelled the action the same way — a renamed action
// silently becomes a dead edge that only shows up when a user clicks the
// matching button. This test cross-checks the protocol tables at repo-test
// time, which is the one place all five sources are visible at once.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');

const bgSource = read('background.js');
const popupSource = read('popup.js');
const optionsSource = read('options.js');
const contentSource = read('content.js');
const hostSource = read(path.join('native-host', 'host.js'));

// The service worker's dispatch table: every action it can handle. The switch
// became MESSAGE_HANDLERS (a literal-keyed map), so both shapes are read here.
const bgActions = new Set([
  ...[...bgSource.matchAll(/\bcase\s+'([a-zA-Z][a-zA-Z0-9-]*)'\s*:/g)].map((m) => m[1]),
  ...[...bgSource.matchAll(/^\s*'([a-zA-Z][a-zA-Z0-9-]*)':\s*handleMsg[A-Za-z0-9_]+,/gm)].map((m) => m[1])
]);

// Actions literal-sent by each sender.
const sent = (source) =>
  new Set([...source.matchAll(/\baction:\s*'([a-zA-Z][a-zA-Z0-9-]*)'/g)].map((m) => m[1]));

const popupSent = sent(popupSource);
const optionsSent = sent(optionsSource);
const contentSent = sent(contentSource);

// content.js additionally receives actions dispatched from popup.js via tabs.sendMessage.
const contentReceived = new Set(
  [...contentSource.matchAll(/request\.action\s*===\s*'([a-zA-Z][a-zA-Z0-9]*)'/g)].map((m) => m[1])
);

// popup.js dispatches three toggles through a helper that forwards a variable
// `action`, invisible to the literal scan above; spell out its call sites.
const popupToggles = ['toggleAdBlocking', 'toggleTrackers', 'toggleAutoDownload'];

const allSent = new Set([...popupSent, ...optionsSent, ...contentSent, ...popupToggles]);

describe('service worker handles every action a page can send', () => {
  for (const action of [...popupSent, ...optionsSent, ...popupToggles]) {
    if (action === 'collectImages' || action === 'collectGifSlugs' || action === 'wakeForSniff' || action === 'collectMediaLinks') {
      continue; // popup -> content.js tab edge, handled by the content script
    }
    test(`background onMessage switch covers ${action}`, () => {
      expect(bgActions.has(action)).toBe(true);
    });
  }
});

describe('content-script detections reach the service worker', () => {
  for (const action of contentSent) {
    test(`background handles content-sent ${action}`, () => {
      expect(bgActions.has(action)).toBe(true);
    });
  }
});

describe('no action is sent that neither handler knows', () => {
  test('every sender action is defined in background or content switches', () => {
    const handled = new Set([...bgActions, ...contentReceived, 'collectImages', 'collectGifSlugs']);
    const orphan = [...allSent].filter((action) => !handled.has(action));
    expect(orphan).toEqual([]);
  });

  test('content receives only actions someone dispatches', () => {
    const dispatchedByOthers = new Set([...popupSent, ...contentSent, ...sent(bgSource)]);
    // Documented in README.md as background -> content edges whose dispatch
    // sites build the payload dynamically, invisible to literal scans.
    // collectSiteMedia: the VDH-shape site extractor's content half. Its
    // dispatcher names the action from a site table, so the literal scan below
    // cannot see it; the branch answers from the page's own player state.
    const documentedWorkerEdges = new Set([
      'startDetection', 'stopDetection', 'downloadMedia', 'collectSiteMedia'
    ]);
    for (const action of contentReceived) {
      expect(bgActions.has(action) || dispatchedByOthers.has(action) || documentedWorkerEdges.has(action)).toBe(true);
    }
  });
});

describe('native host protocol', () => {
  const hostActions = new Set(
    [...hostSource.matchAll(/\bcase\s+'([a-zA-Z][a-zA-Z0-9-]*)'\s*:/g)].map((m) => m[1])
  );

  // Seventeen became fifteen: `probe` and `decrypt` were host-side actions no
  // sender in the tree ever reached — the extension probes in-page and decrypts
  // CENC with WebCrypto — so they came out with their handlers, same verdict as
  // the nine dispatcher handlers the README calls dead weight. A confined
  // handler with no owner is exposure, not feature. Twenty-six became twenty-
  // seven with `sicryLinks`, which the listing crawl uses as its second link
  // source (a Tor fetch that answers when Cloudflare refuses the worker), and
  // twenty-eight with the BLACK ARSENAL bridge's `arsenalRequest` action.
  test('host switch implements exactly the documented twenty-eight actions', () => {
    expect(hostActions).toEqual(
      new Set(['ping', 'download', 'remux', 'convertGif', 'convert', 'extractAudio',
        'mux', 'cancel', 'fetchArticle', 'sicryLinks', 'widevine', 'widepipe-acquire',
        'widepipe-targets', 'moveFile', 'libraryTarget', 'laneStats', 'logEvent',
        'statFile', 'verifyFile', 'mergeStart', 'mergeAppend', 'mergeFinish',
        'mergeCommit', 'mergeAbort', 'openFolder', 'writeMetadata', 'rootsInfo',
        'arsenalRequest'])
    );
  });

  test('native-side action literals in background.js are all host-implemented', () => {
    // Anything the worker forwards with `action: '<literal>'` that is not part
    // of its own switch must be a native-host message or a fire-and-forget
    // notification echoed to a page (e.g. downloadSkipped, background.js:2165).
    // sentinelUpdated: the worker's fire-and-forget push to an open popup
    // (the sentinel's "Videos on this page" repaint), echoed to a page like
    // the download* notifications above.
    const responseEvents = new Set(['downloadSkipped', 'downloadHubQueued', 'widepipeProgress', 'sentinelUpdated']);
    const nativeEdge = [...sent(bgSource)].filter((a) =>
      !bgActions.has(a) && !responseEvents.has(a) && !contentReceived.has(a));
    for (const action of nativeEdge) {
      expect(hostActions.has(action)).toBe(true);
    }
  });
});

describe('toggle actions are defined on both sides', () => {
  test('popup toggles have worker cases', () => {
    for (const toggle of popupToggles) {
      expect(bgActions.has(toggle)).toBe(true);
    }
  });
});

// The SICRY lane crosses three ceilings in a row — sicry.fetch's own link cap, the
// host snippet's slice, and the worker's SICRY_LINK_LIMIT — and the smallest one wins.
// Upstream sicry capped at 80 anchors in document order, which on a card listing is the
// navigation: measured 2026-12-14 on justthegays.tv/p6921/trending-recent, 178 /video/
// links in the server HTML and 7 inside the first 80 anchors. A lane that answers 7 for
// a 178-card page is a sample wearing a rescue's name, so the sizing is asserted here
// rather than discovered by a user counting downloads again.
describe('the SICRY link lane is sized for a whole listing', () => {
  const hostSource = read('native-host/host.js');

  test('the host lifts sicry own link cap and says so on the wire', () => {
    expect(hostSource).toMatch(/ABLIERATED_SICRY_LINK_CAP/);
    expect(hostSource).toMatch(/SICRY_LINK_CAP:\s*SICRY_LINK_CAP/);
    expect(hostSource).toMatch(/int\(os\.environ\.get\("SICRY_LINK_CAP","80"\)\)/);
    expect(hostSource).toMatch(/ABL_SICRY_MAX_LINKS/);
  });

  test('the worker ceiling is not below what the host is allowed to send', () => {
    const hostMax = Number((/ABLIERATED_SICRY_MAX_LINKS \|\| '(\d+)'/.exec(hostSource) || [])[1]);
    const workerLimit = Number((/const SICRY_LINK_LIMIT = (\d+);/.exec(bgSource) || [])[1]);
    expect(Number.isFinite(hostMax)).toBe(true);
    expect(Number.isFinite(workerLimit)).toBe(true);
    // 178 is the measured page; 1000 leaves room for a bigger listing without
    // letting the lane become unbounded.
    expect(workerLimit).toBeGreaterThanOrEqual(1000);
    expect(workerLimit).toBeGreaterThanOrEqual(hostMax);
  });
});
