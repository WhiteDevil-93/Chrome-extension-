'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

function loadContent(autoScrollFeeds = true) {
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
        local: { get: async () => ({ autoScrollFeeds }) }
      }
    },
    console: { log: () => {} },
    setTimeout: () => 1,
    URL,
    Date
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
  const script = new vm.Script(`${source}\n;({ MediaDetector });`);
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

test('new mutation batches resume lazy loading and scroll driving', async () => {
  const { MediaDetector } = loadContent(true);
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

  expect(drives).toBe(2);
});

test('ordinary pages without media never invoke scroll driving', async () => {
  const { MediaDetector } = loadContent(true);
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
  const { MediaDetector } = loadContent(false);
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
