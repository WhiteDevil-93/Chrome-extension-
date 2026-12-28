'use strict';

// The site-specific extractors added to content.js (stolen from Video DownloadHelper's
// shape): each reads the page's OWN player state — YouTube's ytInitialPlayerResponse,
// the Vimeo player config, or the <video> element's source — instead of guessing from
// the network. These assertions pin that a known player global yields the canonical
// media URL, and that a page with no player state yields nothing (so the generic
// sniffer + HTML sweep stand in). The extractors are pure functions of window +
// location, so the harness loads the real content.js in a VM against a stubbed
// window/document/location and drives the message listener's collectSiteMedia action.

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

function makeWindow({ host = 'example.com', title = 'a page', videoSrcs = [], playerResponse = null, vimeoUrl = null } = {}) {
  // A stub DOM: querySelectorAll returns the configured <video> elements; the rest
  // of content.js' boot path touches document.readyState and addEventListener, which
  // are no-ops here.
  const videos = videoSrcs.map((src) => ({
    currentSrc: src, src,
    querySelector: () => null
  }));
  const document = {
    readyState: 'complete',
    title,
    addEventListener: () => {},
    querySelectorAll: (sel) => (sel === 'video' ? videos : []),
    querySelector: () => null,
    getElementById: () => null,
    createElement: () => ({ setAttribute: () => {}, appendChild: () => {}, style: {} }),
    body: { appendChild: () => {} }
  };
  const window = {
    location: { href: `https://${host}/watch?v=x`, hostname: host, protocol: 'https:' },
    document,
    addEventListener: () => {},
    removeEventListener: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    MutationObserver: class { observe() {} disconnect() {} },
    IntersectionObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    navigator: { userAgent: 'test' },
    performance: { now: () => 0 }
  };
  // The player globals the extractors read.
  if (playerResponse) window.ytInitialPlayerResponse = playerResponse;
  if (vimeoUrl) window.vimeoPlayerConfig = { url: vimeoUrl };
  window.window = window;
  return window;
}

// Load content.js with the sandbox wired so the extractors (top-level functions)
// are reachable, and capture the message listener the bootstrap installs.
function loadContent(window) {
  const sandbox = {
    window,
    document: window.document,
    location: window.location,
    navigator: window.navigator,
    performance: window.performance,
    console: { log: () => {}, warn: () => {}, error: () => {}, info: () => {}, debug: () => {} },
    setTimeout: window.setTimeout, clearTimeout: window.clearTimeout,
    setInterval: window.setInterval, clearInterval: window.clearInterval,
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame,
    MutationObserver: window.MutationObserver,
    IntersectionObserver: window.IntersectionObserver,
    URL,
    Date,
    Set, Map, JSON, Math, RegExp, Promise,
    chrome: {
      runtime: {
        onMessage: { addListener: (fn) => { sandbox.__listener = fn; } },
        sendMessage: async () => ({ success: true }),
        getURL: (n) => n
      },
      tabs: { sendMessage: async () => ({}) },
      storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } }
    }
  };
  const source = [
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'drop-classes.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'host-normalizer.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8')
  ].join('\n');
  const context = vm.createContext(sandbox);
  new vm.Script(source, { filename: 'content.js' }).runInContext(context);
  return sandbox;
}

function collectSiteMedia(sandbox) {
  // Drive the real listener's collectSiteMedia branch and capture its response.
  let response;
  sandbox.__listener({ action: 'collectSiteMedia' }, {}, (resp) => { response = resp; });
  return response;
}

test('a YouTube page with ytInitialPlayerResponse yields the canonical formats', () => {
  const playerResponse = {
    videoDetails: { title: 'A YouTube Video', shortDescription: 'desc' },
    streamingData: {
      formats: [
        { url: 'https://rr3---.googlevideo.com/progressive/360.mp4', mimeType: 'video/mp4; codecs="avc1.4d401e, mp4a.40.2"', bitrate: '500000' }
      ],
      adaptiveFormats: [
        { url: 'https://rr3---.googlevideo.com/adaptive/1080.mp4', mimeType: 'video/mp4; codecs="avc1.640028"', bitrate: '5000000' },
        { url: 'https://rr3---.googlevideo.com/adaptive/audio.m4a', mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: '128000' }
      ]
    }
  };
  const sandbox = loadContent(makeWindow({ host: 'WWW.YouTube.COM.', title: 'A YouTube Video', playerResponse }));
  const response = collectSiteMedia(sandbox);
  expect(response).toBeDefined();
  const urls = response.items.map((i) => i.url);
  expect(urls).toContain('https://rr3---.googlevideo.com/progressive/360.mp4');
  expect(urls).toContain('https://rr3---.googlevideo.com/adaptive/1080.mp4');
  expect(urls).toContain('https://rr3---.googlevideo.com/adaptive/audio.m4a');
  // The page's own title rides with the item.
  expect(response.items.every((i) => i.title === 'A YouTube Video')).toBe(true);
  // Site-specific items are tagged so the merge outranks the sniffer.
  expect(response.items.every((i) => i.siteSpecific === true)).toBe(true);
});

test('a YouTube page with no player state yields nothing', () => {
  const sandbox = loadContent(makeWindow({ host: 'www.youtube.com', title: 'empty' }));
  const response = collectSiteMedia(sandbox);
  expect(response.items).toEqual([]);
});

test('a Vimeo page with a player config URL yields the stream', () => {
  const sandbox = loadContent(makeWindow({ host: 'vimeo.com', title: 'a vimeo', vimeoUrl: 'https://player.vimeo.com/external/123.m3u8' }));
  const response = collectSiteMedia(sandbox);
  expect(response.items).toHaveLength(1);
  expect(response.items[0].url).toBe('https://player.vimeo.com/external/123.m3u8');
  expect(response.items[0].kind).toBe('video');
});

test('a Meta/Instagram-style page yields the video element source', () => {
  const sandbox = loadContent(makeWindow({
    host: 'www.instagram.com',
    title: 'a reel',
    videoSrcs: ['https://cdninstagram.com/v/clip.mp4']
  }));
  const response = collectSiteMedia(sandbox);
  expect(response.items).toHaveLength(1);
  expect(response.items[0].url).toBe('https://cdninstagram.com/v/clip.mp4');
});

test('an unmatched site yields nothing (the generic detector stands in)', () => {
  const sandbox = loadContent(makeWindow({ host: 'ordinary-site.com', title: 'plain' }));
  const response = collectSiteMedia(sandbox);
  expect(response.items).toEqual([]);
});
