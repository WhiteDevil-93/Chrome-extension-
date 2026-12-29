'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

function loadContent({ autoScrollFeeds = true, primaryScope } = {}) {
  const messages = [];
  const document = {
    readyState: 'loading',
    title: 'Continuous feed',
    body: { scrollHeight: 1200 },
    addEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: (selector) => selector === 'video, audio' ? [] : []
  };
  const location = {
    href: 'https://perchance.org/evolens',
    hostname: 'perchance.org',
    pathname: '/evolens'
  };
  const sandbox = {
    MutationObserver: function () { this.observe = () => {}; this.disconnect = () => {}; },
    Node: { ELEMENT_NODE: 1 },
    document,
    location,
    localStorage: {},
    window: { location, innerHeight: 800, scrollTo: () => {} },
    chrome: {
      runtime: {
        id: 'test-extension',
        sendMessage: (message) => {
          messages.push(message);
          return Promise.resolve({ success: true });
        },
        onMessage: { addListener: () => {} }
      },
      storage: {
        local: { get: async () => ({ autoScrollFeeds, primaryScope }) }
      }
    },
    console: { log: () => {} },
    setTimeout: (fn) => { if (typeof fn === 'function') fn(); return 1; },
    URL,
    Date
  };
  const source = [
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'drop-classes.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'host-normalizer.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8')
  ].join('\n');
  const script = new vm.Script(`${source}\n;({ MediaDetector, isMediaForPath });`);
  return { ...script.runInContext(vm.createContext(sandbox)), messages };
}

function mediaNode(url) {
  const attributes = { src: url };
  return {
    nodeType: 1,
    tagName: 'VIDEO',
    hasAttribute: (name) => Object.prototype.hasOwnProperty.call(attributes, name),
    getAttribute: (name) => attributes[name] || null,
    querySelectorAll: () => [],
    closest: () => null
  };
}

test('nested media and later src changes are both reported', () => {
  const { MediaDetector, messages } = loadContent();
  const detector = new MediaDetector();
  const video = mediaNode('https://media.test/first.mp4');
  const container = {
    nodeType: 1,
    tagName: 'DIV',
    querySelectorAll: (selector) => selector === 'video, audio, source' ? [video] : []
  };

  detector.processNodeTree(container);
  video.getAttribute = (name) => name === 'src' ? 'https://media.test/second.mp4' : null;
  detector.processNode(video);

  const detected = messages.filter(message => message.action === 'mediaDetected');
  expect(detected.map(message => message.mediaInfo.detectedUrl)).toEqual([
    'https://media.test/first.mp4',
    'https://media.test/second.mp4'
  ]);
});

test('promoted post players are not reported for download', () => {
  const { MediaDetector, messages } = loadContent();
  const detector = new MediaDetector();
  const article = {
    querySelector: () => null,
    querySelectorAll: (selector) => selector === 'span' ? [{ textContent: 'Ad' }] : []
  };
  const video = mediaNode('https://video.twimg.com/amplify_video/1/pl/ad.m3u8');
  video.closest = (selector) => selector === 'article' ? article : null;

  detector.processNode(video);

  expect(messages.filter(message => message.action === 'mediaDetected')).toHaveLength(0);
});

test('an X video uses the post text as its title', () => {
  const { MediaDetector, messages } = loadContent();
  const detector = new MediaDetector();
  const article = {
    querySelector: (selector) => selector === '[data-testid="tweetText"]'
      ? { textContent: 'A real post title, not item_1' } : null,
    querySelectorAll: () => []
  };
  const video = mediaNode('https://video.twimg.com/amplify_video/1/pl/main.m3u8');
  video.closest = (selector) => selector.includes('article') ? article : null;

  detector.processNode(video);

  expect(messages[0].mediaInfo.itemTitle).toBe('A real post title, not item_1');
});

test('a feed item uses its nearest card label instead of the page title', () => {
  const { MediaDetector, messages } = loadContent();
  const detector = new MediaDetector();
  const card = {
    textContent: 'A distinct card title',
    querySelectorAll: () => []
  };
  const video = mediaNode('https://media.test/card.mp4');
  video.closest = () => card;

  detector.processNode(video);

  expect(messages[0].mediaInfo.itemTitle).toBe('A distinct card title');
});

test('Evolens inline images use the generic background download action once', () => {
  const { MediaDetector, messages } = loadContent();
  const detector = new MediaDetector();
  const image = {
    getAttribute: (name) => name === 'src'
      ? `data:image/png;base64,${'x'.repeat(15000)}`
      : null,
    querySelectorAll: () => [],
    closest: () => null,
    parentElement: null
  };

  detector.inlineDataDownload(image);
  detector.inlineDataDownload(image);

  const inline = messages.filter(message => message.action === 'downloadInlineData');
  expect(inline).toHaveLength(1);
  expect(inline[0].mediaInfo.filename).toBe(
    'perchance_org-evolens/perchance_org-evolens_001.png'
  );
});

test('new mutation batches resume lazy loading but not scroll driving', async () => {
  // Autoscroll only activates from a download click, never on passive media
  // detection — the scope matrix below pins the click gate.
  const { MediaDetector } = loadContent({ primaryScope: 'tab' });
  const detector = new MediaDetector();
  let drives = 0;
  detector.driveScrollLazy = () => { drives++; };
  const added = {
    nodeType: 1,
    tagName: 'DIV',
    getAttribute: (name) => name === 'src' ? 'https://media.test/feed.mp4' : null,
    querySelectorAll: () => []
  };

  detector.handleMutations([{ type: 'childList', addedNodes: [added] }]);
  await new Promise(resolve => setImmediate(resolve));
  detector.handleMutations([{ type: 'childList', addedNodes: [added] }]);
  await new Promise(resolve => setImmediate(resolve));

  expect(drives).toBe(0);
});

test('ordinary pages without media never invoke scroll driving', async () => {
  const { MediaDetector } = loadContent({ primaryScope: 'tabs' });
  const detector = new MediaDetector();
  let drives = 0;
  detector.driveScrollLazy = () => { drives++; };
  const ordinary = {
    getAttribute: () => null,
    querySelectorAll: () => []
  };

  detector.autoRevealLazy(ordinary);
  await Promise.resolve();

  expect(drives).toBe(0);
});

test('media pages do not auto-scroll while the option is off', async () => {
  const { MediaDetector } = loadContent({ autoScrollFeeds: false, primaryScope: 'tabs' });
  const detector = new MediaDetector();
  let drives = 0;
  detector.driveScrollLazy = () => { drives++; };
  const media = {
    getAttribute: (name) => name === 'src' ? 'https://media.test/feed.mp4' : null,
    querySelectorAll: () => []
  };

  detector.autoRevealLazy(media);
  await Promise.resolve();

  expect(drives).toBe(0);
});

test('auto-scroll does not activate on passive media detection', async () => {
  // Nothing scrolls until a bulk button is pressed, whatever the scope says.
  const media = {
    getAttribute: (name) => name === 'src' ? 'https://media.test/feed.mp4' : null,
    querySelectorAll: () => []
  };

  for (const scope of ['tab', 'tabs', 'single', undefined]) {
    const { MediaDetector } = loadContent({ primaryScope: scope });
    const detector = new MediaDetector();
    let drives = 0;
    detector.driveScrollLazy = () => { drives++; };
    detector.autoRevealLazy(media);
    // The gate is two awaits deep (storage, then the drive); let the macrotask
    // queue drain rather than counting microtasks.
    await new Promise((resolve) => setImmediate(resolve));
    expect({ scope, drives }).toEqual({ scope, drives: 0 });
  }
});

test('a second injection does not stack a second listener', () => {
  let listeners = 0;
  const source = [
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'drop-classes.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'host-normalizer.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8')
  ].join('\n');
  const sandbox = {
    MutationObserver: function () { this.observe = () => {}; this.disconnect = () => {}; },
    Node: { ELEMENT_NODE: 1 },
    document: {
      readyState: 'complete',
      title: 'page',
      body: { scrollHeight: 800 },
      addEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => []
    },
    location: { href: 'https://a.test/', hostname: 'a.test', pathname: '/' },
    localStorage: {},
    window: { location: { href: 'https://a.test/' }, innerHeight: 800, scrollTo: () => {} },
    chrome: {
      runtime: {
        id: 'test',
        sendMessage: () => Promise.resolve({ success: true }),
        onMessage: { addListener: () => { listeners += 1; } }
      },
      storage: { local: { get: async () => ({ autoScrollFeeds: false }) } }
    },
    console: { log: () => {} },
    setTimeout: () => 1,
    URL,
    Date
  };
  const context = vm.createContext(sandbox);
  new vm.Script(source).runInContext(context);
  new vm.Script(source).runInContext(context);
  expect(listeners).toBe(1);
  expect(sandbox.window.__ablieratedContentLoaded).toBe(true);
});

test('init settles quietly and re-runs the tap instead of ticking on a fixed ladder', () => {
  const { MediaDetector } = loadContent();
  const detector = new MediaDetector();
  const processed = [];
  detector.processExistingMedia = () => processed.push(1);
  detector.autoRevealLazy = () => {};
  detector.inlineDataDownload = () => {};
  detector.init();
  // The sandbox setTimeout is synchronous, so the settle tick ran to completion
  // before the assertion: the detector settled and re-ran the tap.
  expect(detector.settled).toBe(true);
  expect(processed.length).toBeGreaterThanOrEqual(2); // initial pass + post-settle pass
});

test('a driveScroll message initialises a detector it has to create', async () => {
  let listener = null;
  let observed = 0;
  const source = [
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'drop-classes.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'host-normalizer.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8')
  ].join('\n');
  const sandbox = {
    // Counts construction AND observation: a detector made for a scroll must be
    // wired up, not just returned.
    MutationObserver: function () {
      observed += 1;
      this.observe = () => { observed += 1; };
      this.disconnect = () => {};
    },
    Node: { ELEMENT_NODE: 1 },
    document: {
      readyState: 'complete',
      title: 'page',
      body: { scrollHeight: 800 },
      addEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => []
    },
    location: { href: 'https://a.test/', hostname: 'a.test', pathname: '/' },
    localStorage: {},
    window: { location: { href: 'https://a.test/' }, innerHeight: 800, scrollTo: () => {} },
    chrome: {
      runtime: {
        id: 'test',
        sendMessage: () => Promise.resolve({ success: true }),
        onMessage: { addListener: (fn) => { listener = fn; } }
      },
      storage: { local: { get: async () => ({ autoScrollFeeds: false }) } }
    },
    console: { log: () => {} },
    setTimeout: (fn) => { fn(); return 1; },
    URL,
    Date
  };
  new vm.Script(source).runInContext(vm.createContext(sandbox));

  listener({ action: 'stopDetection' }, null, () => {});
  const before = observed;

  let responded = false;
  listener({ action: 'driveScroll' }, null, () => { responded = true; });

  // Constructor ran again and the observer was attached.
  expect(observed).toBeGreaterThan(before + 1);
  for (let i = 0; i < 20 && !responded; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(responded).toBe(true);
});

test('driveScroll actually scrolls only while the setting is on', async () => {
  // Two gates, one action: the click must be a bulk one (only the popup sends
  // this) and the reader must not have turned scrolling off. A declined scroll
  // still answers, so the caller never waits on one that will not run.
  async function scrollOnce(autoScrollFeeds) {
    let listener = null;
    let scrolls = 0;
    const source = [
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'drop-classes.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'host-normalizer.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8')
  ].join('\n');
    const sandbox = {
      MutationObserver: function () { this.observe = () => {}; this.disconnect = () => {}; },
      Node: { ELEMENT_NODE: 1 },
      document: {
        readyState: 'complete', title: 'page', body: { scrollHeight: 800 },
        addEventListener: () => {}, querySelector: () => null, querySelectorAll: () => []
      },
      location: { href: 'https://a.test/', hostname: 'a.test', pathname: '/' },
      localStorage: {},
      window: { location: { href: 'https://a.test/' }, innerHeight: 800, scrollTo: () => { scrolls += 1; } },
      chrome: {
        runtime: {
          id: 'test',
          sendMessage: () => Promise.resolve({ success: true }),
          onMessage: { addListener: (fn) => { listener = fn; } }
        },
        storage: { local: { get: async () => ({ autoScrollFeeds, primaryScope: 'tabs' }) } }
      },
      console: { log: () => {} },
      setTimeout: (fn) => { fn(); return 1; },
      URL,
      Date
    };
    new vm.Script(source).runInContext(vm.createContext(sandbox));
    let responded = false;
    listener({ action: 'driveScroll' }, null, () => { responded = true; });
    for (let i = 0; i < 20 && !responded; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(responded).toBe(true);
    return scrolls;
  }

  expect(await scrollOnce(true)).toBeGreaterThan(0);
  expect(await scrollOnce(false)).toBe(0);
});

test('wakeForSniff starts a player muted and reports it', async () => {
  let listener = null;
  const played = [];
  const video = {
    muted: false,
    autoplay: false,
    play() { played.push(this.muted); return Promise.resolve(); }
  };
  const source = [
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'drop-classes.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'host-normalizer.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8')
  ].join('\n');
  const sandbox = {
    MutationObserver: function () { this.observe = () => {}; this.disconnect = () => {}; },
    Node: { ELEMENT_NODE: 1 },
    document: {
      readyState: 'complete',
      title: 'page',
      body: { scrollHeight: 800 },
      addEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: (selector) => (selector.includes('video') ? [video] : [])
    },
    location: { href: 'https://a.test/', hostname: 'a.test', pathname: '/' },
    localStorage: {},
    window: { location: { href: 'https://a.test/' }, innerHeight: 800, scrollTo: () => {} },
    chrome: {
      runtime: {
        id: 'test',
        sendMessage: () => Promise.resolve({ success: true }),
        onMessage: { addListener: (fn) => { listener = fn; } }
      },
      storage: { local: { get: async () => ({ autoScrollFeeds: false }) } }
    },
    console: { log: () => {} },
    setTimeout: (fn) => { fn(); return 1; },
    URL,
    Date
  };
  new vm.Script(source).runInContext(vm.createContext(sandbox));

  let answer = null;
  listener({ action: 'wakeForSniff' }, null, (value) => { answer = value; });
  for (let i = 0; i < 20 && !answer; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }

  // Muted, because unmuted playback needs a gesture that a worker start is not.
  expect(video.muted).toBe(true);
  expect(played).toEqual([true]);
  expect(answer).toEqual({ success: true, started: 1 });
});


function runWakeMessage(media, control = null, docOverrides = null) {
  let listener = null;
  const source = [
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'drop-classes.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'host-normalizer.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8')
  ].join('\n');
  const sandbox = {
    MutationObserver: function () { this.observe = () => {}; this.disconnect = () => {}; },
    Node: { ELEMENT_NODE: 1 },
    document: {
      readyState: 'complete',
      title: 'page',
      body: { scrollHeight: 800 },
      addEventListener: () => {},
      // M-75: the fake document answers the play-control selector with the
      // control and nothing else — an answer-everything querySelector would
      // also answer the commerce gate, and the gate would decline every wake.
      querySelector: (selector) => {
        if (docOverrides) {
          const overridden = docOverrides(selector);
          if (overridden !== undefined) return overridden;
        }
        return /play|poster/i.test(String(selector)) ? control : null;
      },
      querySelectorAll: (selector) => selector === 'video, audio' ? media : []
    },
    location: { href: 'https://a.test/', hostname: 'a.test', pathname: '/' },
    localStorage: {},
    window: { location: { href: 'https://a.test/' }, innerHeight: 800, scrollTo: () => {} },
    chrome: {
      runtime: {
        id: 'test',
        sendMessage: () => Promise.resolve({ success: true }),
        onMessage: { addListener: (fn) => { listener = fn; } }
      },
      storage: { local: { get: async () => ({ autoScrollFeeds: false }) } }
    },
    console: { log: () => {} },
    setTimeout: (fn) => { if (typeof fn === 'function') fn(); return 1; },
    URL,
    Date
  };
  new vm.Script(source).runInContext(vm.createContext(sandbox));
  let answer = null;
  listener({ action: 'wakeForSniff' }, null, (value) => { answer = value; });
  // The branch answers asynchronously now (it waits for a late-mounting player).
  const settle = async () => {
    for (let i = 0; i < 20 && !answer; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    return answer;
  };
  return settle();
}

test('wakeForSniff touches only three elements and catches play rejections', async () => {
  const calls = [];
  const media = [
    { muted: false, play() { calls.push(0); return Promise.reject(new Error('blocked')); } },
    { muted: false, play() { calls.push(1); throw new Error('not playable'); } },
    { muted: false, play() { calls.push(2); return Promise.resolve(); } },
    { muted: false, play() { calls.push(3); return Promise.resolve(); } }
  ];

  const answer = await runWakeMessage(media);

  expect(calls).toEqual([0, 1, 2]);
  expect(media.map((element) => element.muted)).toEqual([true, true, true, false]);
  expect(answer).toEqual({ success: true, started: 2 });
});

test('wakeForSniff clicks a known play control when no media element exists', async () => {
  let clicks = 0;
  const control = { click: () => { clicks += 1; } };

  const answer = await runWakeMessage([], control);

  expect(clicks).toBe(1);
  expect(answer).toEqual({ success: true, started: 1 });
});

test('wakeForSniff does not click the Playlists navigation link', async () => {
  let clicks = 0;
  const control = {
    tagName: 'A',
    className: '',
    getAttribute: name => name === 'aria-label' ? 'Playlists' : name === 'href' ? '/playlists' : '',
    click: () => { clicks += 1; }
  };
  const answer = await runWakeMessage([], control);
  expect(clicks).toBe(0);
  expect(answer).toEqual({ success: true, started: 0 });
});

test('wakeForSniff declines a page that is selling something (M-75)', async () => {
  let clicks = 0;
  const control = { click: () => { clicks += 1; } };
  const dialog = { open: true };

  const answer = await runWakeMessage([], control, (selector) => {
    if (/dialog\[open\]/i.test(String(selector))) return dialog;
    return undefined;
  });

  expect(clicks).toBe(0);
  expect(answer).toEqual({
    success: true, started: 0, skipped: 'commerce-or-dialog'
  });
});

test('isMediaForPath accepts the RedGIFs /gifs/<slug> card shape', () => {
  const { isMediaForPath } = loadContent();
  expect(isMediaForPath('/gifs/animation')).toBe(true);
  expect(isMediaForPath('/gifs/animation/')).toBe(true);
  expect(isMediaForPath('/niches/huge-facials')).toBe(false);
  expect(isMediaForPath('/tag/loop')).toBe(false);
});

test('a card whose text is a UI word is not titled by that word (M-139)', () => {
  const { MediaDetector, messages } = loadContent();
  const detector = new MediaDetector();
  // The old pattern carried two raw backspace bytes where word boundaries
  // belonged, so "Download" sailed through the UI-word filter and became the
  // item's title. With \b restored the filter bites again.
  const card = {
    textContent: 'Download',
    querySelectorAll: () => [],
    getAttribute: () => null
  };
  const video = mediaNode('https://media.test/uicard.mp4');
  video.closest = () => card;

  detector.processNode(video);

  expect(messages[0].mediaInfo.itemTitle).not.toBe('Download');
});


test('a blob placeholder falls through to a valid lazy data-src', () => {
  const { MediaDetector } = loadContent();
  const detector = new MediaDetector();
  const attributes = {
    src: 'blob:https://perchance.org/placeholder',
    'data-src': 'https://media.test/real.mp4'
  };
  const element = {
    hasAttribute: (name) => Object.prototype.hasOwnProperty.call(attributes, name),
    getAttribute: (name) => attributes[name] || null
  };
  expect(detector.getMediaUrl(element)).toBe('https://media.test/real.mp4');
});

test('only media-bearing mutations restart the settle clock', () => {
  const { MediaDetector } = loadContent();
  const detector = new MediaDetector();
  detector.processNodeTree = () => {};
  detector.autoRevealLazy = () => {};
  detector.inlineDataDownload = () => {};
  detector.lastMediaBearingMutationAt = 0;
  const plain = {
    nodeType: 1, tagName: 'DIV', hasAttribute: () => false,
    getAttribute: () => null, querySelector: () => null
  };
  detector.handleMutations([{ type: 'childList', addedNodes: [plain] }]);
  expect(detector.lastMediaBearingMutationAt).toBe(0);
  detector.handleMutations([{ type: 'childList', addedNodes: [mediaNode('https://media.test/new.mp4')] }]);
  expect(detector.lastMediaBearingMutationAt).toBeGreaterThan(0);
});

test('ad-slot containers report the exact creative URL and class', () => {
  const { MediaDetector, messages } = loadContent();
  const detector = new MediaDetector();
  const container = {
    className: 'ad-slot',
    getAttribute: () => null,
    querySelector: () => null,
    querySelectorAll: () => []
  };
  const creative = mediaNode('https://publisher-media.gff.media/01a1581a/media/ad-creative.mp4');
  creative.closest = () => container;
  detector.processNode(creative);
  detector.processNode(creative); // a second mutation must not duplicate the report

  const reports = messages.filter(message => message.action === 'adDetected');
  expect(reports).toHaveLength(1);
  expect(reports[0].mediaInfo).toEqual({
    detectedUrl: 'https://publisher-media.gff.media/01a1581a/media/ad-creative.mp4',
    dropClass: 'ad-slot'
  });
});

test('slot-frame and slot-place containers carry the same ad evidence', () => {
  const { MediaDetector, messages } = loadContent();
  const detector = new MediaDetector();
  const container = {
    className: 'slot-frame slot-place isolate slot-band',
    getAttribute: () => null,
    querySelector: () => null,
    querySelectorAll: () => []
  };
  const creative = mediaNode('https://publisher-media.gff.media/01a1581a/media/slot-creative.mp4');
  creative.tagName = 'IMG';
  creative.closest = () => container;
  detector.processNode(creative);

  const reports = messages.filter(message => message.action === 'adDetected');
  expect(reports).toHaveLength(1);
  expect(reports[0].mediaInfo.dropClass).toBe('ad-slot');
  expect(reports[0].mediaInfo.detectedUrl).toBe('https://publisher-media.gff.media/01a1581a/media/slot-creative.mp4');
});

test('main-player posters carry mainMedia identity for preview suppression', () => {
  const { MediaDetector, messages } = loadContent();
  const detector = new MediaDetector();
  const player = {
    className: 'gff-player',
    getAttribute: () => null,
    querySelector: () => null,
    querySelectorAll: () => []
  };
  const poster = mediaNode('https://cdn.gff.network/019e2547/videos/axel/thumb-card.jpg');
  poster.tagName = 'IMG';
  poster.closest = () => player;
  detector.processNode(poster);

  const detected = messages.find(message => message.action === 'mediaDetected');
  expect(detected.mediaInfo.streamType).toBe('image');
  expect(detected.mediaInfo.metadata.mainMedia).toBe(true);
  expect(detected.mediaInfo.detectedUrl).toBe('https://cdn.gff.network/019e2547/videos/axel/thumb-card.jpg');
});
