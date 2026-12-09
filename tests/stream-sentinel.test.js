'use strict';

// The passive front door: lib/stream-sentinel.js records video-shaped URLs
// per tab, deduplicated and capped, wiped on navigation. The classification
// half must agree with the DRM classifier (lib/drm-candidates.js) on exactly
// the cases that classifier's own suite pins, or the popup would mark a
// stream DRM that the hub's lane picker refuses to treat that way.

const { isDrmCandidate } = require('../lib/drm-candidates.js');
const {
  SENTINEL_MAX_PER_TAB,
  SENTINEL_URL_FILTERS,
  sentinelClassify,
  sentinelMatchUrl,
  sentinelRecord,
  sentinelList,
  sentinelWipe,
  sentinelClearAll,
  sentinelTabCount,
  sentinelOnBeforeRequest,
  sentinelSetChangeListener,
  attachStreamSentinel
} = require('../lib/stream-sentinel.js');

beforeEach(() => {
  sentinelClearAll();
  sentinelSetChangeListener(null);
  delete global.chrome;
});

describe('sentinelClassify — agrees with the DRM classifier', () => {
  test.each([
    'https://cdn.example/master.mpd',
    'https://cdn.example/master.m3u8?token=abc',
    'https://cdn.example/video.mp4?encryption=true',
    'https://justfor.fans/ajax/video-key.php?f=DASH',
    'https://cdn.example/widevine/licence'
  ])('DRM-shaped, exactly as the classifier says: %s', (url) => {
    expect(isDrmCandidate(url)).toBe(true);
    expect(sentinelClassify(url).drm).toBe(true);
  });

  test.each([
    'https://cdn.example/video.mp4',
    'https://cdn.example/clip.webm?x=1',
    'https://cdn.example/image.jpg',
    ''
  ])('plain media is not a candidate: %s', (url) => {
    expect(isDrmCandidate(url)).toBe(false);
    expect(sentinelClassify(url).drm).toBe(false);
  });

  test('page context can promote a URL — the sentinel passes no context, so it stays false', () => {
    // The classifier promotes on ctx.drm/pageText; the sentinel classifies a
    // bare URL, so the promotion cases must NOT leak in here.
    expect(sentinelClassify('https://cdn.example/video.mp4').drm).toBe(false);
  });

  test.each([
    ['https://cdn.example/master.mpd', 'mpd'],
    ['https://cdn.example/master.m3u8', 'm3u8'],
    ['https://cdn.example/master.m3u8?token=abc#t=1', 'm3u8'],
    ['https://cdn.example/video.mp4', 'mp4'],
    ['https://cdn.example/video.mp4?encryption=true', 'mp4'],
    ['https://cdn.example/clip.webm', 'webm'],
    ['https://cdn.example/clip.webm#t=9', 'webm']
  ])('container type of %s is %s', (url, type) => {
    expect(sentinelClassify(url).type).toBe(type);
  });

  test('non-video URLs classify with no type', () => {
    expect(sentinelClassify('https://cdn.example/image.jpg').type).toBeNull();
    expect(sentinelClassify('https://cdn.example/index.html').type).toBeNull();
    expect(sentinelClassify('').type).toBeNull();
    // A key endpoint is DRM-shaped but not a stream: no type to record.
    expect(sentinelClassify('https://justfor.fans/ajax/video-key.php?f=DASH').type).toBeNull();
  });
});

describe('sentinelMatchUrl — the recording gate', () => {
  test.each([
    'http://127.0.0.1:18821/events/video.mp4',
    'http://localhost/clip.webm',
    'http://[::1]/clip.mp4'
  ])('loopback plumbing is never recorded: %s', (url) => {
    expect(sentinelMatchUrl(url)).toBeNull();
  });

  test('unparseable and empty URLs are null', () => {
    expect(sentinelMatchUrl('')).toBeNull();
    expect(sentinelMatchUrl(null)).toBeNull();
    expect(sentinelMatchUrl('not a url.mp4')).toBeNull();
  });

  test('a video URL on a real host passes the gate with its classification', () => {
    expect(sentinelMatchUrl('https://cdn.example/master.mpd'))
      .toEqual({ type: 'mpd', drm: true });
    expect(sentinelMatchUrl('https://cdn.example/video.mp4'))
      .toEqual({ type: 'mp4', drm: false });
  });

  test('the webRequest filter table covers every recorded container', () => {
    // The filters are what keep non-video pages free: each recorded type must
    // have a pattern, or the listener would never see it.
    const joined = SENTINEL_URL_FILTERS.join(' ');
    for (const needle of ['.mpd', '.m3u8', '.mp4', '.webm']) {
      expect(joined).toContain(needle);
    }
  });
});

describe('sentinelRecord — dedup, cap, recency', () => {
  test('the same URL is counted once', () => {
    sentinelRecord(1, 'https://cdn.example/video.mp4', 'https://site.test/p');
    sentinelRecord(1, 'https://cdn.example/video.mp4', 'https://site.test/p');
    sentinelRecord(1, 'https://cdn.example/video.mp4', 'https://site.test/p');
    expect(sentinelList(1)).toHaveLength(1);
  });

  test('a re-recorded URL moves to the back, never doubles', () => {
    sentinelRecord(1, 'https://cdn.example/a.mp4');
    sentinelRecord(1, 'https://cdn.example/b.mp4');
    sentinelRecord(1, 'https://cdn.example/a.mp4');
    const list = sentinelList(1);
    expect(list).toHaveLength(2);
    expect(list[0].url).toBe('https://cdn.example/a.mp4'); // newest first
    expect(list[1].url).toBe('https://cdn.example/b.mp4');
  });

  test('the list keeps the 20 most recent per tab', () => {
    for (let i = 0; i < SENTINEL_MAX_PER_TAB + 5; i += 1) {
      sentinelRecord(1, `https://cdn.example/v${i}.mp4`);
    }
    const list = sentinelList(1);
    expect(list).toHaveLength(SENTINEL_MAX_PER_TAB);
    // The five oldest are gone; the newest five survive, newest first.
    expect(list[0].url).toBe(`https://cdn.example/v${SENTINEL_MAX_PER_TAB + 4}.mp4`);
    for (const entry of list) {
      const index = Number(entry.url.match(/v(\d+)\.mp4$/)[1]);
      expect(index).toBeGreaterThanOrEqual(5);
    }
  });

  test('tabs do not share a list', () => {
    sentinelRecord(1, 'https://cdn.example/a.mp4');
    sentinelRecord(2, 'https://cdn.example/b.mp4');
    expect(sentinelList(1)).toHaveLength(1);
    expect(sentinelList(2)).toHaveLength(1);
    expect(sentinelList(3)).toHaveLength(0);
  });

  test('the entry carries type, DRM verdict and page URL', () => {
    const entry = sentinelRecord(1, 'https://cdn.example/master.mpd', 'https://site.test/watch');
    expect(entry).toMatchObject({
      url: 'https://cdn.example/master.mpd',
      type: 'mpd',
      drm: true,
      pageUrl: 'https://site.test/watch'
    });
  });

  test('non-video URLs and bogus tab ids record nothing', () => {
    expect(sentinelRecord(1, 'https://cdn.example/image.jpg')).toBeNull();
    expect(sentinelRecord(-1, 'https://cdn.example/video.mp4')).toBeNull();
    expect(sentinelRecord(null, 'https://cdn.example/video.mp4')).toBeNull();
    expect(sentinelTabCount()).toBe(0);
  });

  test('sentinelTabCount counts tabs holding at least one stream', () => {
    sentinelRecord(1, 'https://cdn.example/a.mp4');
    sentinelRecord(2, 'https://cdn.example/b.mp4');
    sentinelRecord(3, 'https://cdn.example/image.jpg'); // records nothing
    expect(sentinelTabCount()).toBe(2);
  });
});

describe('sentinelWipe — navigation and tab close', () => {
  test('wiping one tab leaves the others alone', () => {
    sentinelRecord(1, 'https://cdn.example/a.mp4');
    sentinelRecord(2, 'https://cdn.example/b.mp4');
    sentinelWipe(1);
    expect(sentinelList(1)).toHaveLength(0);
    expect(sentinelList(2)).toHaveLength(1);
    expect(sentinelTabCount()).toBe(1);
  });

  test('the wired listener wipes the tab on a main-frame load', () => {
    // attachStreamSentinel with a recording fake chrome: fire the onUpdated
    // listener the way Chrome does on a navigation, and the tab's list dies.
    const listeners = { updated: [], removed: [], before: [] };
    global.chrome = {
      webRequest: { onBeforeRequest: { addListener: (fn) => listeners.before.push(fn) } },
      tabs: {
        onUpdated: { addListener: (fn) => listeners.updated.push(fn) },
        onRemoved: { addListener: (fn) => listeners.removed.push(fn) }
      }
    };
    expect(attachStreamSentinel()).toBe(true);
    expect(listeners.before).toHaveLength(1);
    expect(listeners.updated).toHaveLength(1);
    expect(listeners.removed).toHaveLength(1);

    sentinelRecord(1, 'https://cdn.example/a.mp4');
    sentinelRecord(2, 'https://cdn.example/b.mp4');

    // A navigation: status 'loading' with no URL (the permission-free signal).
    listeners.updated[0](1, { status: 'loading' });
    expect(sentinelList(1)).toHaveLength(0);
    expect(sentinelList(2)).toHaveLength(1);

    // A tab close wipes too.
    listeners.removed[0](2);
    expect(sentinelList(2)).toHaveLength(0);
    expect(sentinelTabCount()).toBe(0);
  });

  test('a same-document hash change (no status) does NOT wipe', () => {
    const listeners = { updated: [] };
    global.chrome = {
      webRequest: { onBeforeRequest: { addListener: () => {} } },
      tabs: {
        onUpdated: { addListener: (fn) => listeners.updated.push(fn) },
        onRemoved: { addListener: () => {} }
      }
    };
    attachStreamSentinel();
    sentinelRecord(1, 'https://cdn.example/a.mp4');
    listeners.updated[0](1, {}); // url changed, status untouched
    expect(sentinelList(1)).toHaveLength(1);
  });
});

describe('sentinelOnBeforeRequest — the listener body', () => {
  test('records a video URL and notifies the change listener with (tabId, entry)', () => {
    const seen = [];
    sentinelSetChangeListener((tabId, entry) => seen.push([tabId, entry && entry.url]));
    const entry = sentinelOnBeforeRequest({
      tabId: 4,
      url: 'https://cdn.example/master.m3u8?token=x',
      initiator: 'https://site.test/'
    });
    expect(entry).toMatchObject({ type: 'm3u8', drm: true });
    expect(seen).toEqual([[4, 'https://cdn.example/master.m3u8?token=x']]);
    expect(sentinelList(4)).toHaveLength(1);
  });

  test('a non-video request inside the filter table is dropped silently', () => {
    const seen = [];
    sentinelSetChangeListener((tabId, entry) => seen.push([tabId, entry]));
    // The filters are URL patterns; a request that slips through with a
    // non-video path (e.g. a redirect target) must not record or notify.
    expect(sentinelOnBeforeRequest({ tabId: 4, url: 'https://cdn.example/page.html' })).toBeNull();
    expect(seen).toHaveLength(0);
  });

  test('loopback video traffic is dropped', () => {
    const seen = [];
    sentinelSetChangeListener(() => seen.push(true));
    expect(sentinelOnBeforeRequest({ tabId: 4, url: 'http://127.0.0.1:18821/x.mp4' })).toBeNull();
    expect(seen).toHaveLength(0);
  });

  test('a change listener that throws does not break webRequest', () => {
    sentinelSetChangeListener(() => { throw new Error('bad listener'); });
    // webRequest listeners must not propagate; the record survives, the
    // notification is swallowed.
    expect(() => sentinelOnBeforeRequest({ tabId: 1, url: 'https://cdn.example/a.mp4' })).not.toThrow();
    expect(sentinelList(1)).toHaveLength(1);
  });
});

describe('attachStreamSentinel — environment guards', () => {
  test('no chrome at all is a no-op, not a crash', () => {
    expect(attachStreamSentinel()).toBe(false);
  });

  test('chrome without webRequest is a no-op', () => {
    global.chrome = { tabs: {} };
    expect(attachStreamSentinel()).toBe(false);
  });
});