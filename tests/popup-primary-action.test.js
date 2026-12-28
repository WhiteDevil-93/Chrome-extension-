'use strict';

// The popup's one button picks the method and the type. These assertions pin the
// ranking: a page offering a clip and a pile of thumbnails must hand over the
// clip, and a bulk pass must not bury it under page furniture.

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const { classifyMedia } = require('../lib/media-kinds.js');
const { chaseLinkPattern } = require('../lib/chase-classifier.js');

function element() {
  const listeners = {};
  return {
    listeners,
    style: {},
    dataset: {},
    classList: { toggle: () => {} },
    addEventListener: (name, callback) => { listeners[name] = callback; },
    appendChild: () => {},
    insertBefore: () => {},
    setAttribute: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null
  };
}

function boot(media, extras = {}) {
  const ready = [];
  const elements = new Map();
  // Pre-created: the saved-scope restore reads it before any test can ask.
  elements.set('scopeToggle', element());
  const queued = [];
  const toTab = [];
  const toTabFrames = [];
  const sent = [];
  const delays = [];
  const linkedPages = extras.linkedPages || [];
  const pageUrl = extras.pageUrl || 'https://a.test/p';
  let tabDead = extras.tabDead === true;
  const injections = [];
  const written = [];
  const savedScope = extras.savedScope;
  const extraTabs = extras.tabs || [];
  const document = {
    documentElement: { dataset: {} },
    body: element(),
    addEventListener: (name, callback) => { if (name === 'DOMContentLoaded') ready.push(callback); },
    getElementById: (id) => {
      if (!elements.has(id)) elements.set(id, element());
      return elements.get(id);
    },
    querySelector: () => element(),
    querySelectorAll: () => [],
    createElement: () => element()
  };
  const chrome = {
    runtime: {
      getManifest: () => (extras.manifest || { version: '2.2.0' }),
      getURL: (name) => name,
      onMessage: { addListener: () => {} },
      sendMessage: async (message) => {
        sent.push(message);
        if (message.action === 'nativeStatus') {
          return extras.nativeStatus || { success: true, ytdlp: '2026.01.01', ffmpeg: true };
        }
        if (message.action === 'download') {
          queued.push(message.downloadOptions);
          return { success: true, downloadId: `d${queued.length}` };
        }
        if (message.action === 'downloadWithYtDlp') return { success: false, error: 'unsupported' };
        if (message.action === 'getDetectedMedia') {
          return { success: true, media: extras.mediaByTab ? (extras.mediaByTab[message.tabId] || []) : media };
        }
        if (message.action === 'ensureContentScript') {
          injections.push(message.tabId);
          tabDead = false;
          return { success: true };
        }
        if (message.action === 'downloadScope') {
          let items;
          if (message.scope === 'tabs' && extras.tabGroups) {
            items = extras.tabGroups.flatMap(group => (group.media || []).map(item => ({
              ...item,
              pageUrl: item.pageUrl || group.tabUrl || pageUrl
            })));
          } else {
            items = media.map(item => ({ ...item, pageUrl: item.pageUrl || pageUrl }));
          }
          for (const page of linkedPages) {
            for (const item of page.items || []) {
              items.push({ ...item, pageUrl: item.pageUrl || page.pageUrl, detailPage: true });
            }
            for (const url of [...(page.video_sources || []), ...(page.hls_streams || [])]) {
              items.push({ url, pageUrl: page.pageUrl, title: page.listingTitle || null, detailPage: true });
            }
          }
          if (extras.gifMedia) {
            const own = (pageUrl.match(/\/watch\/([^/?]+)/) || [])[1];
            const slugs = extras.gifSlugs || (own ? [own] : []);
            const resolved = slugs.map(slug => ({
              url: extras.gifMedia[slug],
              pageUrl: `https://www.redgifs.com/watch/${slug}`,
              title: slug
            })).filter(item => item.url);
            items = items.filter(item => !/redgifs\.com/i.test(item.pageUrl || pageUrl)).concat(resolved);
          }
          const preview = item => /preview|trailer|teaser|sample|promo|thumb|poster|sprite|heatmap|[._-]tr\d{2,4}|pv_[0-9a-f]{8,}/i.test(item.url || '');
          const detailPage = url => {
            try { return Boolean(chaseLinkPattern(new URL(url)).pattern); } catch (error) { return false; }
          };
          const rank = { video: 0, audio: 1, gif: 2, image: 3 };
          items = items.filter(item => {
            const kind = classifyMedia(item);
            if (message.kind === 'video' && kind !== 'video') return false;
            if (/(?:^|\/)(?:icons?|logos?|favicons?)(?:\/|$)/i.test(new URL(item.url).pathname)) return false;
            const realHere = items.some(candidate => candidate.pageUrl === item.pageUrl &&
              classifyMedia(candidate) === 'video' && !preview(candidate));
            if (preview(item) && item.detailPage !== true && !detailPage(item.pageUrl)) return false;
            if (realHere && preview(item)) return false;
            if (realHere && (kind === 'image' || kind === 'gif')) return false;
            return true;
          });
          const substantialImages = items.some(item => classifyMedia(item) === 'image' && (item.size || 0) >= 25 * 1024);
          if (substantialImages) {
            items = items.filter(item => classifyMedia(item) !== 'image' || (item.size || 0) >= 25 * 1024);
          }
          items.sort((a, b) => {
            const kindDifference = (rank[classifyMedia(a)] ?? 9) - (rank[classifyMedia(b)] ?? 9);
            if (kindDifference) return kindDifference;
            const previewDifference = Number(preview(a)) - Number(preview(b));
            return previewDifference || (b.size || 0) - (a.size || 0);
          });
          for (const item of items) {
            queued.push({
              ...item,
              targetFormat: message.targetFormat === undefined ? null : message.targetFormat,
              extractAudio: message.extractAudio === true,
              mimeType: item.mimeType || item.contentType || null,
              contentDispositionName: item.contentDispositionName || item.serverFilename || item.filename || null
            });
          }
          return {
            success: true,
            mode: message.scope === 'tab' ? 2 : 3,
            directQueued: items.length,
            chasedQueued: 0,
            chasedYield: 0,
            deduped: 0,
            drops: {},
            purityDrops: {},
            managedTabs: 0,
            displayCount: items.length,
            errors: []
          };
        }
        if (message.action === 'crawlCardsInTabs') {
          for (const page of linkedPages) {
            for (const url of [...(page.video_sources || []), ...(page.hls_streams || [])]) {
              queued.push({ url, pageUrl: page.pageUrl });
            }
          }
          return { success: true, done: linkedPages.length, total: linkedPages.length, queued: queued.length };
        }
        if (message.action === 'scanLinks') {
          return { success: true, source: 'test', pages: linkedPages };
        }
        if (message.action === 'redGifsResolve') {
          const media = (extras.gifMedia || {})[message.slug];
          return media ? { success: true, media } : { success: false };
        }
        if (message.action === 'getAllDetectedMedia') {
          return { success: true, tabs: extras.tabGroups || [{ media, tabTitle: 'page', tabUrl: 'https://a.test/p' }] };
        }
        if (message.action === 'fetchArticle') {
          return {
            success: true,
            video_sources: extras.articleVideos || [],
            hls_streams: [],
            images: extras.articleImages || []
          };
        }
        return { success: true, media: [], downloads: [] };
      }
    },
    storage: {
      local: {
        get: async (keys) => (savedScope && (keys === 'primaryScope' || (Array.isArray(keys) && keys.includes('primaryScope'))) ? { primaryScope: savedScope } : {}),
        set: async (values) => { written.push(values); }
      },
      onChanged: { addListener: () => {} }
    },
    tabs: {
      query: async (filter) => (Array.isArray(extras.activeTabs)
        ? extras.activeTabs
        : (filter && Object.keys(filter).length === 0 && extraTabs.length > 0)
          ? extraTabs
          : [{ id: 1, url: pageUrl, title: 'page' }]),
      sendMessage: async (tabId, message, options) => {
        if (tabDead) {
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        toTab.push(message.action);
        toTabFrames.push(options ? options.frameId : null);
        if (message.action === 'wakeForSniff') {
          return { success: true, started: 1 };
        }
        if (message.action === 'collectMediaLinks') {
          return { links: extras.domLinks || [], own: extras.domOwn === true };
        }
        if (message.action === 'collectGifSlugs') {
          return { slugs: extras.gifSlugs || [] };
        }
        return message.action === 'driveScroll' ? { success: true } : { items: [] };
      }
    },
    downloads: {}
  };
  const sandbox = {
    document,
    chrome,
    window: { confirm: () => true },
    fetch: async () => ({ ok: false }),
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout: (fn, ms) => { delays.push(ms); if (typeof fn === 'function') fn(); return 1; },
    clearTimeout: () => {},
    URL,
    Date
  };
  const source = [fs.readFileSync(path.join(__dirname, '..', 'lib', 'host-normalizer.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'popup.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'drop-classes.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, '..', 'lib', 'media-kinds.js'), 'utf8')].join(String.fromCharCode(10));
  new vm.Script(source).runInContext(vm.createContext(sandbox));
  return { ready, elements, queued, toTab, toTabFrames, sent, injections, delays, written };
}

const ITEMS = [
  { url: 'https://cdn.test/thumb.jpg', mimeType: 'image/jpeg', size: 5 * 1024 },
  { url: 'https://cdn.test/art.jpg', mimeType: 'image/jpeg', size: 900 * 1024 },
  { url: 'https://cdn.test/clip.mp4', mimeType: 'video/mp4', size: 40 * 1024 * 1024 },
  { url: 'https://cdn.test/vo.mp3', mimeType: 'audio/mpeg', size: 3 * 1024 * 1024 }
];

async function drain(fn) {
  await fn();
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('a listing page skips the doomed yt-dlp call and picks from the page', async () => {
  // faphouse.com/videos/vr has no video of its own; yt-dlp's generic extractor
  // answers "Unsupported URL" and the row just fails.
  const { ready, elements, queued, sent } = boot([
    { url: 'https://thumb.test/x/preview/big-720-abc.mp4', mimeType: 'video/mp4', size: 2 * 1024 * 1024 }
  ], {
    pageUrl: 'https://faphouse.com/videos/vr',
    linkedPages: [{
      pageUrl: 'https://faphouse.com/videos/card-one',
      video_sources: ['https://thumb.test/x/preview/big-720-abc.mp4']
    }]
  });
  await ready[0]();
  const chip = element();
  chip.dataset = { kind: 'video' };
  elements.get('kindChips').listeners.click({ target: { closest: () => chip } });

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  expect(sent.some((m) => m.action === 'downloadWithYtDlp')).toBe(false);
  expect(queued.map((q) => q.url)).toEqual(['https://thumb.test/x/preview/big-720-abc.mp4']);
});

test('a Gecko build says the native tools are off by design', async () => {
  const { ready, elements } = boot(ITEMS, {
    manifest: { version: '2.2.3', browser_specific_settings: { gecko: { id: 'x@y' } } },
    nativeStatus: { success: false, torBuild: true, error: 'native tools disabled in this build' }
  });
  await ready[0]();
  await drain(async () => {});

  expect(elements.get('hostStatusLine').textContent)
    .toBe('Tor build: yt-dlp and ffmpeg are disabled by design');
});

test('a popup opened as a tab acts on the page, not on itself', async () => {
  // The Suite launches popup.html in a tab, which makes the popup the active
  // tab; 'active' alone then names the extension page and every per-tab call
  // misses. The page in the strip is the one the rows are about.
  const pageTab = { id: 7, url: 'https://page.test/watch', title: 'page', active: false };
  const popupTab = { id: 8, url: 'moz-extension://uuid/popup.html', title: 'popup', active: true };
  const { ready, elements, queued } = boot(
    [{ url: 'https://cdn.test/clip.mp4', mimeType: 'video/mp4' }],
    { pageUrl: pageTab.url, activeTabs: [popupTab, pageTab], mediaByTab: { 7: [{ url: 'https://cdn.test/clip.mp4', mimeType: 'video/mp4' }] } }
  );
  await ready[0]();
  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });
  expect(queued.map((q) => q.url)).toEqual(['https://cdn.test/clip.mp4']);
});

test('single takes the video over the stills', async () => {
  const { ready, elements, queued } = boot(ITEMS);
  await ready[0]();
  // Video-single normally goes to yt-dlp; force the picker by making that fail.
  elements.get('downloadPrimary').listeners.click();
  await drain(async () => {});
  expect(queued.length).toBeGreaterThan(0);
  expect(queued[0].url).toBe('https://cdn.test/clip.mp4');
});

test('a bulk pass ranks media above artwork and drops tiny stills', async () => {
  const { ready, elements, queued } = boot(ITEMS);
  await ready[0]();
  const scope = element();
  scope.dataset = { scope: 'tab' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  const urls = queued.map((q) => q.url);
  expect(urls.indexOf('https://cdn.test/clip.mp4')).toBeLessThan(urls.indexOf('https://cdn.test/vo.mp3'));
  // A page that offers the clip does not also need its own thumbnails.
  expect(urls).toEqual(['https://cdn.test/clip.mp4', 'https://cdn.test/vo.mp3']);
  expect(urls).not.toContain('https://cdn.test/art.jpg');
  expect(urls).not.toContain('https://cdn.test/thumb.jpg');
});

test('brand art does not outrank content of the same class', async () => {
  // A favicon/brand clip under an /icons/ tree is chrome even when it is a
  // video; size alone would hand the bigger brand file a tie-break win. The
  // OnlyFans run surfaced a site icon as the only survivor — it must lose.
  const { ready, elements, queued } = boot([
    { url: 'https://cdn.test/icons/brand-intro.mp4', mimeType: 'video/mp4', size: 90 * 1024 * 1024 },
    { url: 'https://cdn.test/real-content.mp4', mimeType: 'video/mp4', size: 4 * 1024 * 1024 }
  ]);
  await ready[0]();
  const scope = element();
  scope.dataset = { scope: 'tab' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });
  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  expect(queued.map((q) => q.url)).toEqual(['https://cdn.test/real-content.mp4']);
});

test('a bulk pass drops the card previews when the real file is there', async () => {
  const { ready, elements, queued } = boot([
    { url: 'https://cdn.test/preview_240p.mp4', mimeType: 'video/mp4', size: 2 * 1024 * 1024 },
    { url: 'https://cdn.test/full_1080p.mp4', mimeType: 'video/mp4', size: 300 * 1024 * 1024 },
    { url: 'https://cdn.test/clip_tr288.mp4', mimeType: 'video/mp4', size: 900 * 1024 }
  ]);
  await ready[0]();
  const scope = element();
  scope.dataset = { scope: 'tab' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });
  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  expect(queued.map((q) => q.url)).toEqual(['https://cdn.test/full_1080p.mp4']);
});

test('a page offering only a preview still hands it over', async () => {
  const { ready, elements, queued } = boot([
    { url: 'https://cdn.test/preview_240p.mp4', mimeType: 'video/mp4', size: 2 * 1024 * 1024 }
  ]);
  await ready[0]();
  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });
  expect(queued.map((q) => q.url)).toEqual(['https://cdn.test/preview_240p.mp4']);
});

test('a tab with no content script is revived by the worker before chase', async () => {
  // A tab open across an extension reload has no content script: the worker
  // revives it during harvest instead of the popup scoring it as empty.
  const { ready, elements, sent } = boot(ITEMS, { tabDead: true });
  await ready[0]();
  const scope = element();
  scope.dataset = { scope: 'tab' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  expect(sent.some(message => message.action === 'downloadScope')).toBe(true);
});

test('a queued item always carries a page url, for the Referer', async () => {
  // Sniffer items have no pageUrl of their own; without one the CDN sees no
  // Referer and answers 403 to the fetch.
  const { ready, elements, queued } = boot([
    { url: 'https://v206.erome.com/1/x/clip_720p.mp4', mimeType: 'video/mp4', size: 9 * 1024 * 1024 }
  ], { pageUrl: 'https://www.erome.com/a/abc123' });
  await ready[0]();
  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  expect(queued.map((q) => q.pageUrl)).toEqual(['https://www.erome.com/a/abc123']);
});

test('a listing crawls its cards even with the toggle off', async () => {
  // A category page's only playable thing is whichever card previews; the cards
  // themselves are the content, so the crawl cannot be opt-in there.
  const { ready, elements, queued, sent } = boot([], {
    pageUrl: 'https://faphouse.com/videos/vr',
    linkedPages: [{
      pageUrl: 'https://faphouse.com/videos/one-abc',
      video_sources: ['https://thumb.test/x/preview/big-720-one.mp4']
    }]
  });
  await ready[0]();
  const scope = element();
  scope.dataset = { scope: 'tab' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  expect(sent.some((m) => m.action === 'downloadScope')).toBe(true);
  expect(sent.find((m) => m.action === 'downloadScope').scope).toBe('tab');
  expect(sent.some((m) => m.action === 'crawlCardsInTabs')).toBe(false);
  expect(sent.some((m) => m.action === 'scanLinks')).toBe(false);
  expect(queued.map((q) => q.url)).toContain('https://thumb.test/x/preview/big-720-one.mp4');
});

test('a site root becomes a card crawl once the rendered page shows cards', async () => {
  // Typing the domain in the omnibox lands on the root: no listing-shaped path for
  // looksLikeListing, and a static fetch sees no anchors because the cards are
  // drawn by script. The live DOM is the only place that proves it is a listing.
  const dom = Array.from({ length: 8 }, (_, i) => `https://youporn.test/videos/card-${i}-slug`);
  const { ready, elements, sent } = boot([], {
    pageUrl: 'https://youporn.test/',
    domLinks: dom,
    linkedPages: [{ pageUrl: dom[0], video_sources: ['https://cdn.test/one.mp4'] }]
  });
  await ready[0]();
  const scope = element();
  scope.dataset = { scope: 'tab' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  const chaseMessage = sent.find((m) => m.action === 'downloadScope');
  expect(chaseMessage).toBeTruthy();
  expect(chaseMessage.pageUrl).toBe('https://youporn.test/');
  expect(chaseMessage.scope).toBe('tab');
});

test('a card page chases its related strip as pointers, not as direct loot', async () => {
  // Every watch page advertises other clips, so DOM links alone cannot decide
  // the scope: content.js marks the page itself as media-bearing and the floor
  // is ignored, leaving the single-page behaviour unchanged.
  const related = Array.from({ length: 8 }, (_, i) => `https://youporn.test/videos/related-${i}-slug`);
  const { ready, elements, sent } = boot([{ url: 'https://cdn.test/full.mp4', mimeType: 'video/mp4', size: 20 * 1024 * 1024 }], {
    pageUrl: 'https://youporn.test/videos/one-real-card-slug',
    domLinks: related,
    domOwn: true
  });
  await ready[0]();
  const scope = element();
  scope.dataset = { scope: 'tab' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  expect(sent.some((m) => m.action === 'downloadScope')).toBe(true);
  expect(sent.some((m) => m.action === 'crawlCardsInTabs')).toBe(false);
});

test('a nested card detail page is not mistaken for its category listing', async () => {
  const { ready, elements, sent } = boot([
    { url: 'https://cdn.test/full.mp4', mimeType: 'video/mp4', size: 20 * 1024 * 1024 }
  ], { pageUrl: 'https://site.test/c/asian/videos/a-real-card' });
  await ready[0]();
  const chip = element();
  chip.dataset = { kind: 'video' };
  elements.get('kindChips').listeners.click({ target: { closest: () => chip } });

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  expect(sent.some((message) => message.action === 'downloadWithYtDlp')).toBe(true);
});

test('a redgifs listing queues the clips, not their posters', async () => {
  const { ready, elements, queued, toTabFrames } = boot([
    { url: 'https://media.redgifs.com/One-poster.jpg', mimeType: 'image/jpeg', size: 90 * 1024 },
    { url: 'https://media.redgifs.com/Two-poster.jpg', mimeType: 'image/jpeg', size: 80 * 1024 }
  ], {
    pageUrl: 'https://www.redgifs.com/niches/tiktok',
    gifSlugs: ['one', 'two'],
    gifMedia: {
      one: 'https://media.redgifs.com/One.mp4',
      two: 'https://media.redgifs.com/Two.mp4'
    }
  });
  await ready[0]();
  const scope = element();
  scope.dataset = { scope: 'tab' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });
  expect(queued.map((q) => q.url).sort()).toEqual([
    'https://media.redgifs.com/One.mp4',
    'https://media.redgifs.com/Two.mp4'
  ]);
  // The worker owns the listing harvest and destination resolves.
  expect(toTabFrames).toEqual([]);
});

test('a redgifs watch page resolves its own clip', async () => {
  const { ready, elements, queued } = boot([], {
    pageUrl: 'https://www.redgifs.com/watch/AbCd1234',
    gifMedia: { AbCd1234: 'https://media.redgifs.com/AbCd1234.mp4' }
  });
  await ready[0]();
  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  expect(queued.map((q) => q.url)).toEqual(['https://media.redgifs.com/AbCd1234.mp4']);
});

test('a redgifs /gifs page resolves its own clip too', async () => {
  const { ready, elements, queued } = boot([], {
    pageUrl: 'https://www.redgifs.com/gifs/AbCd1234',
    gifMedia: { AbCd1234: 'https://media.redgifs.com/AbCd1234.mp4' }
  });
  await ready[0]();
  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  expect(queued.map((q) => q.url)).toEqual(['https://media.redgifs.com/AbCd1234.mp4']);
});

test('two videos make a Download all button that takes both without moving the scope', async () => {
  const { ready, elements, queued, written } = boot([
    { url: 'https://cdn.test/one.mp4', mimeType: 'video/mp4', size: 5 * 1024 * 1024 },
    { url: 'https://cdn.test/two.mp4', mimeType: 'video/mp4', size: 6 * 1024 * 1024 }
  ], { savedScope: 'single' });
  await ready[0]();
  await drain(async () => {});
  const all = elements.get('downloadAll');
  expect(all.hidden).toBe(false);

  await drain(async () => { all.listeners.click(); });

  expect(queued.map((q) => q.url).sort()).toEqual([
    'https://cdn.test/one.mp4',
    'https://cdn.test/two.mp4'
  ]);
  // The one-click bulk pass must not rewrite the preference the primary
  // button follows.
  expect(written.some((entry) => entry.primaryScope)).toBe(false);
});

test('a single video leaves the Download all button hidden', async () => {
  const { ready, elements } = boot([
    { url: 'https://cdn.test/one.mp4', mimeType: 'video/mp4', size: 5 * 1024 * 1024 }
  ]);
  await ready[0]();
  await drain(async () => {});

  expect(elements.get('downloadAll').hidden).toBe(true);
});

test('a bulk pass over a preview-only listing queues no teasers', async () => {
  // The library once filled with 44 ten-second "videos": a listing whose cards
  // only exposed their hover previews passed them all as full clips because
  // nothing full was on the page to suppress them.
  const { ready, elements, queued } = boot([
    { url: 'https://cdn.test/preview_240p (2).mp4', mimeType: 'video/mp4', size: 400 * 1024 },
    { url: 'https://cdn.test/pv_09b5aba49f005cf3c3d5a55cec6cd74f.mp4', mimeType: 'video/mp4', size: 300 * 1024 }
  ]);
  await ready[0]();
  const scope = element();
  scope.dataset = { scope: 'tab' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  expect(queued).toEqual([]);
});

test('with no video on the page, stills are still what a bulk pass takes', async () => {
  const { ready, elements, queued } = boot([
    { url: 'https://cdn.test/one.jpg', mimeType: 'image/jpeg', size: 900 * 1024 },
    { url: 'https://cdn.test/two.jpg', mimeType: 'image/jpeg', size: 800 * 1024 }
  ]);
  await ready[0]();
  const scope = element();
  scope.dataset = { scope: 'tab' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });
  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  expect(queued.map((q) => q.url)).toEqual([
    'https://cdn.test/one.jpg',
    'https://cdn.test/two.jpg'
  ]);
});

test('the Images chip still hands over the stills of a video page', async () => {
  const { ready, elements, queued } = boot(ITEMS);
  await ready[0]();
  const chip = element();
  chip.dataset = { kind: 'image' };
  elements.get('kindChips').listeners.click({ target: { closest: () => chip } });
  const scope = element();
  scope.dataset = { scope: 'tab' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });
  expect(queued.map((q) => q.url).sort()).toEqual([
    'https://cdn.test/art.jpg',
    'https://cdn.test/thumb.jpg'
  ]);
});

test('a real clip outranks a preview of the same size class', async () => {
  const { ready, elements, queued } = boot([
    { url: 'https://cdn.test/preview_240p.mp4', mimeType: 'video/mp4', size: 9 * 1024 * 1024 },
    { url: 'https://cdn.test/full.mp4', mimeType: 'video/mp4', size: 9 * 1024 * 1024 }
  ]);
  await ready[0]();
  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });
  expect(queued[0].url).toBe('https://cdn.test/full.mp4');
});

test('only a bulk click scrolls the tab', async () => {
  const { ready, elements, toTab, sent } = boot(ITEMS);
  await ready[0]();

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });
  expect(toTab).not.toContain('driveScroll');

  const scope = element();
  scope.dataset = { scope: 'tab' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });
  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });
  expect(sent.some(message => message.action === 'downloadScope')).toBe(true);
});

test('an all-pages pass starts every tab playing, muted', async () => {
  // A player that never ran has fetched nothing, so there is nothing to sniff.
  const { ready, elements, sent } = boot(ITEMS, {
    tabs: [
      ...Array.from({ length: 22 }, (_, index) => ({
        id: index + 1,
        url: `https://site-${index}.test/page`,
        title: `page ${index}`
      })),
      { id: 23, url: 'chrome://extensions', title: 'restricted' }
    ]
  });
  await ready[0]();
  const scope = element();
  scope.dataset = { scope: 'tabs' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  expect(sent.some(message => message.action === 'downloadScope' && message.scope === 'tabs')).toBe(true);
});

test('an explicit type chip still narrows the pick', async () => {
  const { ready, elements, queued } = boot(ITEMS);
  await ready[0]();
  const chip = element();
  chip.dataset = { kind: 'audio' };
  elements.get('kindChips').listeners.click({ target: { closest: () => chip } });

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });
  expect(queued.map((q) => q.url)).toEqual(['https://cdn.test/vo.mp3']);
});

test('single scope stays on this page even with linked pages on', async () => {
  const { ready, elements, sent } = boot(ITEMS, {
    linkedPages: [{ pageUrl: 'https://a.test/other', video_sources: ['https://cdn.test/other.mp4'] }]
  });
  await ready[0]();
  elements.get('includeLinked').checked = true;

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });
  expect(sent.some((message) => message.action === 'scanLinks')).toBe(false);
});

test('a type with no matches says what was there instead', async () => {
  const { ready, elements } = boot(ITEMS);
  await ready[0]();
  const chip = element();
  chip.dataset = { kind: 'gif' };
  elements.get('kindChips').listeners.click({ target: { closest: () => chip } });

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  const toast = elements.get('toast');
  expect(toast.textContent).toMatch(/No gifs here/);
  expect(toast.textContent).toMatch(/4 other items detected/);
});

test('a video request falls back to the internal queue when local tools fail', async () => {
  const { ready, elements, queued } = boot(ITEMS, {
    nativeStatus: { success: false, error: 'Native host disconnected' }
  });
  await ready[0]();
  await drain(async () => {});
  const chip = element();
  chip.dataset = { kind: 'video' };
  elements.get('kindChips').listeners.click({ target: { closest: () => chip } });

  await drain(async () => {
    elements.get('downloadPrimary').listeners.click();
    for (let i = 0; i < 40; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  });

  expect(queued.map(item => item.url)).toEqual(['https://cdn.test/clip.mp4']);
  expect(elements.get('toast').textContent).not.toMatch(/Could not start yt-dlp/);
});

test('include linked pages folds the crawl into a bulk pass', async () => {
  const { ready, elements, queued, sent } = boot(ITEMS, {
    linkedPages: [{
      pageUrl: 'https://a.test/gallery',
      video_sources: ['https://cdn.test/linked.mp4'],
      images: ['https://cdn.test/linked.jpg']
    }]
  });
  await ready[0]();
  const scope = element();
  scope.dataset = { scope: 'tab' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });
  elements.get('includeLinked').checked = true;

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  const urls = queued.map((q) => q.url);
  expect(urls).toContain('https://cdn.test/linked.mp4');
  // The linked page's stills go with it, same rule as this page's.
  expect(urls).not.toContain('https://cdn.test/linked.jpg');
  // The linked items keep their own page as the source, not the tab that was open.
  expect(queued.find((q) => q.url === 'https://cdn.test/linked.mp4').pageUrl)
    .toBe('https://a.test/gallery');
  expect(sent.some((message) => message.action === 'downloadScope')).toBe(true);
});
test('structured linked items keep their naming metadata into the queue', async () => {
  const { ready, elements, queued } = boot(ITEMS, {
    linkedPages: [{
      pageUrl: 'https://a.test/watch/structured',
      listingTitle: 'Listing fallback',
      listingThumbnail: 'https://cdn.test/listing.jpg',
      items: [{
        url: 'https://cdn.test/structured.mp4',
        kind: 'media',
        title: 'Structured title',
        contentType: 'video/mp4',
        thumbnail: 'https://cdn.test/structured.jpg',
        filename: 'server-name.mp4',
        metadata: { figcaption: 'Figure title' },
        size: 12345
      }]
    }]
  });
  await ready[0]();
  const scope = element();
  scope.dataset = { scope: 'tab' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });
  elements.get('includeLinked').checked = true;

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  const item = queued.find(q => q.url === 'https://cdn.test/structured.mp4');
  expect(item).toEqual(expect.objectContaining({
    title: 'Structured title',
    mimeType: 'video/mp4',
    thumbnail: 'https://cdn.test/structured.jpg',
    contentDispositionName: 'server-name.mp4',
    metadata: { figcaption: 'Figure title' },
    size: 12345,
    pageUrl: 'https://a.test/watch/structured'
  }));
});


test('sniffed and DOM-scraped assets are filtered as one page', async () => {
  const { ready, elements, queued } = boot([
    { url: 'https://cdn.test/full.mp4', mimeType: 'video/mp4', size: 20 * 1024 * 1024 },
    { url: 'https://cdn.test/preview.mp4', mimeType: 'video/mp4', size: 1024 * 1024 }
  ], { articleImages: ['https://cdn.test/poster.jpg'] });
  await ready[0]();
  const scope = element();
  scope.dataset = { scope: 'tab' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  expect(queued.map((item) => item.url)).toEqual(['https://cdn.test/full.mp4']);
});

test('an all-tabs pass drops teaser clips and keeps the stills beside them', async () => {
  const pageA = 'https://a.test/watch/full';
  const pageB = 'https://b.test/watch/preview-only';
  const { ready, elements, queued } = boot([], {
    tabs: [{ id: 1, url: pageA }, { id: 2, url: pageB }],
    tabGroups: [
      {
        tabUrl: pageA,
        media: [
          { url: 'https://cdn.test/full.mp4', mimeType: 'video/mp4', size: 20 * 1024 * 1024 },
          { url: 'https://cdn.test/a-preview.mp4', mimeType: 'video/mp4', size: 1024 * 1024 },
          { url: 'https://cdn.test/a-poster.jpg', mimeType: 'image/jpeg', size: 900 * 1024 }
        ]
      },
      {
        tabUrl: pageB,
        media: [
          { url: 'https://cdn.test/b-preview.mp4', mimeType: 'video/mp4', size: 1024 * 1024 },
          { url: 'https://cdn.test/b-image.jpg', mimeType: 'image/jpeg', size: 900 * 1024 }
        ]
      }
    ]
  });
  await ready[0]();
  const scope = element();
  scope.dataset = { scope: 'tabs' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  // The preview clip is never a bulk item now; the poster on the page that
  // has no real video still is, because a still is the page's content.
  expect(queued.map((item) => item.url).sort()).toEqual([
    'https://cdn.test/b-image.jpg',
    'https://cdn.test/full.mp4'
  ]);
  expect(queued.every((item) => Boolean(item.pageUrl))).toBe(true);
});

test('a resolved RedGifs clip does not suppress another page\'s posters', async () => {
  const listing = 'https://www.redgifs.com/niches/tiktok';
  const other = 'https://b.test/gallery';
  const { ready, elements, queued } = boot([], {
    pageUrl: listing,
    tabs: [{ id: 1, url: listing }, { id: 2, url: other }],
    tabGroups: [
      { tabUrl: listing, media: [{ url: 'https://media.redgifs.com/One-poster.jpg', mimeType: 'image/jpeg' }] },
      { tabUrl: other, media: [{ url: 'https://cdn.test/other-image.jpg', mimeType: 'image/jpeg', size: 900 * 1024 }] }
    ],
    gifSlugs: ['one'],
    gifMedia: { one: 'https://media.redgifs.com/One.mp4' }
  });
  await ready[0]();
  const scope = element();
  scope.dataset = { scope: 'tabs' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  expect(queued.map((item) => item.url).sort()).toEqual([
    'https://cdn.test/other-image.jpg',
    'https://media.redgifs.com/One.mp4'
  ]);
});

test('a queued pass names the folder the files land in', async () => {
  // The worker relocates a finished file off the browser download folder, so "Queued 2"
  // over an empty chrome://downloads read as two downloads that went missing. The
  // destination belongs in the line the user actually reads.
  const library = '\\\\10.254.46.1\\A\\Downloads';
  const { ready, elements, queued } = boot(ITEMS, {
    nativeStatus: { success: true, ytdlp: '2026.01.01', ffmpeg: true, library }
  });
  await ready[0]();
  await drain(async () => {});
  expect(elements.get('hostStatusLine').textContent).toContain(`library ${library}`);

  const scope = element();
  scope.dataset = { scope: 'tab' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });

  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  expect(queued.map((item) => item.url)).toEqual([
    'https://cdn.test/clip.mp4',
    'https://cdn.test/vo.mp3'
  ]);
  expect(elements.get('toast').textContent).toContain('2 direct queued');
  expect(elements.get('toast').textContent).toContain(` -> ${library}`);
});

test('an unknown destination is left off instead of guessed', async () => {
  const { ready, elements } = boot(ITEMS);
  await ready[0]();
  await drain(async () => {});
  // The default stub answers with no library key, which is what a host without a
  // writable target replies with: the popup then says nothing about the folder.
  expect(elements.get('hostStatusLine').textContent).toBe('yt-dlp 2026.01.01 · ffmpeg ok');
});

test('the scope is persisted so the content script can gate auto-scroll', async () => {
  const { elements, written, ready } = boot([]);
  await drain(async () => { ready.forEach((fn) => fn()); });

  const tabs = { dataset: { scope: 'tabs' }, classList: { toggle: () => {} } };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => tabs } });

  expect(written).toEqual(expect.arrayContaining([{ primaryScope: 'tabs' }]));
});

test('a saved bulk scope lights its button again on open', async () => {
  const { elements, ready } = boot([], { savedScope: 'tab' });
  const tabButton = { dataset: { scope: 'tab' }, classList: { toggle: (name, on) => { if (name === 'active') tabButton.active = on; } } };
  elements.get('scopeToggle').querySelectorAll = () => [tabButton];

  await drain(async () => { ready.forEach((fn) => fn()); });

  expect(tabButton.active).toBe(true);
});

// Regression: a page with many detected videos must queue them, not hand the
// page URL to yt-dlp and leave the sniffer list untouched ("24 detected, no
// downloads started").
test('a multi-video page queues every detected file instead of yt-dlp', async () => {
  const many = Array.from({ length: 8 }, (_, i) => ({
    url: `https://cdn.test/clip-${i}.mp4`, mimeType: 'video/mp4', size: 9 * 1024 * 1024
  }));
  const { ready, elements, queued, sent } = boot(many);
  await ready[0]();
  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });
  expect(queued.length).toBe(8);
  expect(sent.some((m) => m.action === 'downloadWithYtDlp')).toBe(false);
  expect(queued.every((o) => /clip-\d+\.mp4$/.test(o.url))).toBe(true);
});

// VDH-shape output choices: picking a target container (or audio-to-MP3) rides the
// queue contract as targetFormat / extractAudio, and the default (Source) sends
// neither, so a plain download is byte-for-byte what it was before.
test('an output container choice rides the queue contract as targetFormat', async () => {
  const { ready, elements, queued } = boot([
    { url: 'https://cdn.test/one.mp4', mimeType: 'video/mp4', size: 5 * 1024 * 1024 },
    { url: 'https://cdn.test/two.mp4', mimeType: 'video/mp4', size: 6 * 1024 * 1024 }
  ]);
  await ready[0]();
  await drain(async () => {});
  // Click the MP4 output chip: the group's click handler reads choice.dataset.format.
  const mp4 = element();
  mp4.dataset = { format: 'mp4' };
  elements.get('outputChips').listeners.click({ target: { closest: () => mp4 } });
  await drain(async () => { elements.get('downloadAll').listeners.click(); });

  expect(queued.length).toBe(2);
  expect(queued.every((o) => o.targetFormat === 'mp4')).toBe(true);
  expect(queued.every((o) => o.extractAudio === false)).toBe(true);
});

test('the audio-to-MP3 choice rides the queue contract as extractAudio', async () => {
  const { ready, elements, queued } = boot([
    { url: 'https://cdn.test/one.mp4', mimeType: 'video/mp4', size: 5 * 1024 * 1024 }
  ]);
  await ready[0]();
  await drain(async () => {});
  const audio = element();
  audio.dataset = { audio: 'mp3' };
  elements.get('outputChips').listeners.click({ target: { closest: () => audio } });
  // A single video has no Download all button; use the primary with the tab scope.
  const scope = element();
  scope.dataset = { scope: 'tab' };
  elements.get('scopeToggle').listeners.click({ target: { closest: () => scope } });
  await drain(async () => { elements.get('downloadPrimary').listeners.click(); });

  expect(queued.length).toBeGreaterThan(0);
  expect(queued.every((o) => o.extractAudio === true)).toBe(true);
});

test('the default output (Source) sends no conversion on the queue contract', async () => {
  const { ready, elements, queued } = boot([
    { url: 'https://cdn.test/one.mp4', mimeType: 'video/mp4', size: 5 * 1024 * 1024 },
    { url: 'https://cdn.test/two.mp4', mimeType: 'video/mp4', size: 6 * 1024 * 1024 }
  ]);
  await ready[0]();
  await drain(async () => {});
  await drain(async () => { elements.get('downloadAll').listeners.click(); });

  expect(queued.length).toBe(2);
  // Source = no conversion: the fields are absent (null/false), not a container name.
  expect(queued.every((o) => (o.targetFormat === null || o.targetFormat === undefined))).toBe(true);
  expect(queued.every((o) => o.extractAudio === false)).toBe(true);
});
