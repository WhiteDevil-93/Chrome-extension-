'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');

function load({ tabs = [], posts = [], media = [] } = {}) {
  const sandbox = {
    URL,
    chrome: {
      tabs: { query: jest.fn(async () => tabs) },
      scripting: { executeScript: jest.fn(async () => [{ result: posts }]) }
    },
    harvestTabHistory: jest.fn(async () => 0),
    getDetectedMediaForTab: () => media,
    isSegmentMedia: item => /\.ts(?:\?|$)/i.test(item.url)
  };
  vm.createContext(sandbox);
  vm.runInContext([
    fs.readFileSync(path.join(__dirname, '../lib/host-normalizer.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '../lib/x-profile.js'), 'utf8')
  ].join('\n'), sandbox);
  return sandbox;
}

// X renders only the posts near the viewport: an article exists in the DOM only
// while it is near the scroll position. This fake reproduces that, so the test
// fails exactly the way the static collector failed — one visible video — unless
// the harvest scrolls.
function fakeTimeline({ articleCount, videoEvery = 2, outsiderEvery = 0 }) {
  const articles = [];
  for (let i = 0; i < articleCount; i++) {
    articles.push({
      top: i * 600,
      hasVideo: i % videoEvery === 0,
      author: outsiderEvery && i % outsiderEvery === outsiderEvery - 1 ? 'someoneelse' : 'user',
      id: 1000 + i
    });
  }
  const state = { scrollY: 0 };
  const toNode = (a) => ({
    querySelector: (sel) => (sel === 'video' && a.hasVideo ? {} : null),
    querySelectorAll: (sel) => (sel === 'a[href]'
      ? [{ href: `https://x.com/${a.author}/status/${a.id}` }]
      : [])
  });
  return {
    state,
    document: {
      querySelectorAll: (sel) => (sel === 'article'
        ? articles
            .filter(a => a.top >= state.scrollY - 600 && a.top <= state.scrollY + 2000)
            .map(toNode)
        : [])
    },
    window: {
      innerHeight: 800,
      get scrollY() { return state.scrollY; },
      scrollBy: (x, dy) => { state.scrollY += dy; },
      scrollTo: (x, y) => { state.scrollY = y; }
    },
    location: { href: 'https://x.com/user' },
    URL,
    setTimeout
  };
}

function loadScroller(dom) {
  const sandbox = Object.assign({}, dom);
  vm.createContext(sandbox);
  vm.runInContext([
    fs.readFileSync(path.join(__dirname, '../lib/host-normalizer.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '../lib/x-profile.js'), 'utf8')
  ].join('\n'), sandbox);
  return sandbox;
}

const FAST = { waitMs: 0, maxScrolls: 200, idleLimit: 3 };

test('profiles and media tabs are recognised, posts and reserved paths are not', () => {
  const bg = load();
  expect(bg.xProfileName('https://WWW.X.COM./mcdeksmoot20')).toBe('mcdeksmoot20');
  expect(bg.xProfileName('https://twitter.com/Someone/media')).toBe('someone');
  for (const url of ['https://x.com/home', 'https://x.com/a/status/123', 'https://x.com.evil/a']) {
    expect(bg.xProfileName(url)).toBeNull();
  }
});

test('profile expands loaded video posts and preserves the owning tab', async () => {
  const bg = load({ tabs: [{ id: 9, url: 'https://x.com/mcdeksmoot20/media' }], posts: ['https://x.com/mcdeksmoot20/status/123'] });
  const result = await bg.resolveXProfile('https://x.com/mcdeksmoot20');
  expect([...result.posts]).toEqual(['https://x.com/mcdeksmoot20/status/123']);
  expect(result.tabId).toBe(9);
  expect(bg.harvestTabHistory).toHaveBeenCalledWith(9);
});

test('an unrelated X tab is never harvested', async () => {
  const bg = load({ tabs: [{ id: 1, url: 'https://x.com/other/media' }] });
  await expect(bg.resolveXProfile('https://x.com/mcdeksmoot20')).rejects.toThrow('matching profile');
  expect(bg.harvestTabHistory).not.toHaveBeenCalled();
});

test('network fallback accepts full video URLs, not images or fragments', async () => {
  const bg = load({ tabs: [{ id: 1, url: 'https://x.com/a' }], media: [
    { url: 'https://video.twimg.com/a.mp4' },
    { url: 'https://video.twimg.com/a.ts' },
    { url: 'https://pbs.twimg.com/a.jpg' }
  ] });
  const result = await bg.resolveXProfile('https://x.com/a');
  expect(result.media.map(item => item.url)).toEqual(['https://video.twimg.com/a.mp4']);
});

test('empty profiles explain the requirement instead of calling yt-dlp', async () => {
  const bg = load({ tabs: [{ id: 1, url: 'https://x.com/a' }] });
  await expect(bg.resolveXProfile('https://x.com/a')).rejects.toThrow('Media tab');
});

describe('the harvest scrolls, because X only renders the visible slice', () => {
  test('a static read sees one video; the scroller finds the whole timeline', async () => {
    const dom = fakeTimeline({ articleCount: 40 });
    // What the old collector saw: the articles in the first viewport only.
    const visibleNow = dom.document.querySelectorAll('article')
      .filter(a => a.querySelector('video')).length;
    expect(visibleNow).toBeLessThan(4);

    const scroller = loadScroller(dom);
    const posts = await scroller.scrollXVideoPosts('user', FAST);
    // 40 articles, every second one a video, all authored by the profile owner.
    expect(posts).toHaveLength(20);
    expect(posts).toContain('https://x.com/user/status/1038');
  });

  test('other authors are excluded and the tab is left where it was found', async () => {
    const dom = fakeTimeline({ articleCount: 24, outsiderEvery: 3 });
    dom.state.scrollY = 0;
    const scroller = loadScroller(dom);
    const posts = await scroller.scrollXVideoPosts('user', FAST);

    expect(posts.length).toBeGreaterThan(0);
    expect(posts.every(p => p.startsWith('https://x.com/user/status/'))).toBe(true);
    expect(posts.some(p => p.includes('someoneelse'))).toBe(false);
    expect(dom.state.scrollY).toBe(0);
  });

  test('the post cap stops the scroll instead of truncating the list', async () => {
    const dom = fakeTimeline({ articleCount: 400 });
    const scroller = loadScroller(dom);
    const posts = await scroller.scrollXVideoPosts('user', { ...FAST, maxPosts: 5 });
    expect(posts.length).toBeLessThanOrEqual(5);
    expect(dom.state.scrollY).toBe(0);
  });

  test('an empty timeline yields nothing rather than scrolling forever', async () => {
    const dom = fakeTimeline({ articleCount: 0 });
    const scroller = loadScroller(dom);
    const posts = await scroller.scrollXVideoPosts('user', { ...FAST, idleLimit: 2 });
    expect(posts).toEqual([]);
    expect(dom.state.scrollY).toBe(0);
  });
});
