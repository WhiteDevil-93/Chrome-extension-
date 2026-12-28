'use strict';

// The RedGIFs listing no longer renders a /watch/ anchor per card: the feed
// item carries the id on data-feed-item-id. collectGifSlugs is what the popup
// asks for before resolving clips, so a shape it misses is a listing that
// queues posters (or nothing) instead of films.

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

function loadContent({ anchors = [], cards = [] } = {}) {
  let listener = null;
  const document = {
    readyState: 'complete',
    title: 'RedGIFs',
    body: { scrollHeight: 1200 },
    addEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: (selector) => {
      if (selector === 'video, audio') {
        return [];
      }
      if (selector.includes('/watch/')) {
        return anchors.map((href) => ({ getAttribute: (name) => (name === 'href' ? href : null) }));
      }
      if (selector.includes('data-gif-id')) {
        return cards.map((attrs) => ({ getAttribute: (name) => (attrs[name] == null ? null : attrs[name]) }));
      }
      return [];
    }
  };
  const location = {
    href: 'https://www.redgifs.com/niches/cucked',
    hostname: 'www.redgifs.com',
    pathname: '/niches/cucked'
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
        sendMessage: async () => ({ success: true }),
        onMessage: { addListener: (fn) => { listener = fn; } }
      },
      storage: { local: { get: async () => ({}) } }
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
  new vm.Script(source).runInContext(vm.createContext(sandbox));
  return {
    ask: (request) => new Promise((resolve) => listener(request, {}, resolve))
  };
}

test('a listing card carries its slug on data-feed-item-id', async () => {
  const { ask } = loadContent({
    cards: [
      { 'data-feed-item-id': 'privatemellowowlbutterfly' },
      { 'data-feed-item-id': 'windyextrasmallcattle' }
    ]
  });

  const answer = await ask({ action: 'collectGifSlugs' });
  expect(answer.slugs).toEqual(['privatemellowowlbutterfly', 'windyextrasmallcattle']);
});

test('older card and anchor shapes are still read, deduplicated', async () => {
  const { ask } = loadContent({
    anchors: ['/watch/Alpha1', '/watch/Alpha1', '/gifs/Beta2'],
    cards: [
      { 'data-gif-id': 'Alpha1' },
      { 'data-gif': 'Gamma3' },
      { 'data-feed-item-id': 'Beta2' }
    ]
  });

  const answer = await ask({ action: 'collectGifSlugs' });
  expect(answer.slugs.sort()).toEqual(['Alpha1', 'Beta2', 'Gamma3']);
});

test('ids that are not slug-shaped are refused', async () => {
  const { ask } = loadContent({
    cards: [
      { 'data-feed-item-id': 'has-a-dash' },
      { 'data-feed-item-id': 'GoodSlug9' }
    ]
  });

  const answer = await ask({ action: 'collectGifSlugs' });
  expect(answer.slugs).toEqual(['GoodSlug9']);
});
