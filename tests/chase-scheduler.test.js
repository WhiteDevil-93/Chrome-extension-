'use strict';

const {
  CHASE_DEFAULTS,
  CHASE_FUNNEL_STAGES,
  ChaseScheduler,
  chaseMediaIdentities,
  suppressChasePreview
} = require('../lib/chase-scheduler.js');
const { DROP_CLASSES } = require('../lib/drop-classes.js');

const entry = (id, url = `https://example.test/video/${id}`) => ({
  url,
  canonicalKey: url,
  title: `Video ${id}`,
  confidence: 'strong'
});
const tab = (tabId, links, extra = {}) => ({
  tabId,
  pageUrl: `https://example.test/list/${tabId}`,
  links,
  chaseDepth: 0,
  ...extra
});
const mediaFor = id => ({
  url: `https://cdn.test/${id}/full.m3u8`,
  mimeType: 'application/vnd.apple.mpegurl',
  pageUrl: `https://example.test/video/${id}`
});
const classified = entries => ({ qualified: entries, weak: [], excluded: [] });

test('depth one suppresses the classifier entirely; depth zero is the only hop', async () => {
  const classify = jest.fn(() => classified([]));
  const load = jest.fn();
  const scheduler = new ChaseScheduler({ hooks: { classify, load } });
  const deep = await scheduler.runTab(tab(1, [entry(1000)], { chaseDepth: 1 }));
  expect(deep.suppressed).toBe(true);
  expect(classify).not.toHaveBeenCalled();
  expect(load).not.toHaveBeenCalled();

  await scheduler.runTab(tab(2, [entry(1001)], { chaseDepth: 0 }));
  expect(classify).toHaveBeenCalledTimes(1);
});

test('default budget is 50, excess is counted, and budget is per-run', async () => {
  const entries = Array.from({ length: 55 }, (_, index) => entry(1000 + index));
  const load = jest.fn(async item => ({ media: mediaFor(item.patternId || item.url.split('/').pop()) }));
  const drop = jest.fn();
  const hooks = { classify: () => classified(entries), load, drop };
  const first = new ChaseScheduler({ hooks });
  const summary = await first.runTab(tab(1, entries));
  expect(CHASE_DEFAULTS.capPerTab).toBe(50);
  expect(load).toHaveBeenCalledTimes(50);
  expect(summary.drops[DROP_CLASSES.CHASE_BUDGET_EXCEEDED]).toBe(5);
  expect(drop).toHaveBeenCalledWith(expect.objectContaining({
    dropClass: DROP_CLASSES.CHASE_BUDGET_EXCEEDED,
    count: 5
  }));

  const second = new ChaseScheduler({ hooks });
  const rerun = await second.runTab(tab(1, entries));
  expect(rerun.selected).toBe(50);
  expect(rerun.drops[DROP_CLASSES.CHASE_BUDGET_EXCEEDED]).toBe(5);
  expect(load).toHaveBeenCalledTimes(100);
});

test('user cap is honoured and visible', async () => {
  const entries = [entry(1000), entry(1001), entry(1002)];
  const drop = jest.fn();
  const scheduler = new ChaseScheduler({
    capPerTab: 2,
    hooks: { classify: () => classified(entries), load: async item => ({ media: mediaFor(item.url.split('/').pop()) }), drop }
  });
  const summary = await scheduler.runTab(tab(1, entries));
  expect(summary.selected).toBe(2);
  expect(summary.qualified).toBe(3);
  expect(summary.drops[DROP_CLASSES.CHASE_BUDGET_EXCEEDED]).toBe(1);
});

test('pool defaults to two, recycles slots, and closes immediately after yield', async () => {
  const entries = Array.from({ length: 7 }, (_, index) => entry(1000 + index));
  let active = 0;
  let maximum = 0;
  const events = [];
  const closed = [];
  const scheduler = new ChaseScheduler({
    hooks: {
      classify: () => classified(entries),
      load: async item => {
        active += 1;
        maximum = Math.max(maximum, active);
        await new Promise(resolve => setImmediate(resolve));
        active -= 1;
        return { media: mediaFor(item.url.split('/').pop()), managedTabId: Number(item.url.split('/').pop()) };
      },
      yield: async ({ claim, result }) => {
        events.push(`yield:${result.managedTabId}`);
        claim.managedTabId = result.managedTabId;
      },
      close: async ({ claim }) => {
        closed.push(claim.managedTabId);
        events.push(`close:${claim.managedTabId}`);
      }
    }
  });
  const summary = await scheduler.runTab(tab(99, entries));
  expect(CHASE_DEFAULTS.poolSize).toBe(2);
  expect(maximum).toBe(2);
  expect(summary.yield).toBe(7);
  expect(closed).toHaveLength(7);
  expect(closed).not.toContain(99);
  for (const id of closed) {
    expect(events.indexOf(`yield:${id}`)).toBeLessThan(events.indexOf(`close:${id}`));
  }
});

test('claim exists before destination load and two tabs share one job with all sources', async () => {
  const shared = entry(1000, 'https://example.test/watch?v=1000');
  let loadCalls = 0;
  let scheduler;
  const duplicate = jest.fn();
  scheduler = new ChaseScheduler({
    hooks: {
      classify: () => classified([shared]),
      load: async () => {
        loadCalls += 1;
        expect(scheduler.claims.has(shared.canonicalKey)).toBe(true);
        return { media: { ...mediaFor(1000), pageUrl: shared.url } };
      },
      duplicate
    }
  });
  const summaries = await scheduler.run([tab(1, [shared]), tab(2, [shared])]);
  expect(loadCalls).toBe(1);
  expect(summaries[0].yield).toBe(1);
  expect(summaries[1].deduped).toBe(1);
  expect(duplicate).toHaveBeenCalledTimes(1);
  expect(scheduler.sourcesFor(shared.canonicalKey).map(source => source.tabId).sort()).toEqual([1, 2]);
});

test('load failure, no-video and timeout are named; siblings continue and contexts close', async () => {
  const entries = [entry(1000), entry(1001), entry(1002), entry(1003)];
  const closed = [];
  const scheduler = new ChaseScheduler({
    loadTimeoutMs: 15,
    hooks: {
      classify: () => classified(entries),
      load: item => {
        const id = item.url.split('/').pop();
        if (id === '1000') throw new Error('load refused');
        if (id === '1001') return { media: null, managedTabId: 1001 };
        if (id === '1002') return new Promise(() => {});
        return { media: mediaFor(id), managedTabId: 1003 };
      },
      close: ({ claim, result }) => {
        closed.push((result && result.managedTabId) || claim.managedTabId || null);
      }
    }
  });
  const summary = await scheduler.runTab(tab(1, entries));
  expect(summary.drops[DROP_CLASSES.CHASE_LOAD_FAILED]).toBe(2); // refusal + timeout
  expect(summary.drops[DROP_CLASSES.CHASE_NO_VIDEO_FOUND]).toBe(1);
  expect(summary.yield).toBe(1);
  expect(summary.done).toBe(4);
  expect(closed).toHaveLength(4);
});

test('weak singletons chase only after og:type video proof', async () => {
  const weak = [entry(1000), entry(1001)];
  weak[0].confidence = 'weak';
  weak[1].confidence = 'weak';
  const load = jest.fn(async item => ({ media: mediaFor(item.url.split('/').pop()) }));
  const scheduler = new ChaseScheduler({
    hooks: {
      classify: () => ({ qualified: [], weak, excluded: [] }),
      probe: async item => ({ ogType: item.url.endsWith('1000') ? 'video.other' : 'article' }),
      load
    }
  });
  const summary = await scheduler.runTab(tab(1, weak));
  expect(load).toHaveBeenCalledTimes(1);
  expect(summary.qualified).toBe(1);
  expect(summary.probeRejected).toBe(1);
  expect(summary.yield).toBe(1);
});

test('weak probes share the bounded pool and preserve candidate order', async () => {
  const weak = [1000, 1001, 1002, 1003].map(entry);
  let active = 0;
  let maximum = 0;
  const scheduler = new ChaseScheduler({
    poolSize: 2,
    hooks: {
      probe: async () => {
        active += 1;
        maximum = Math.max(maximum, active);
        await new Promise(resolve => setTimeout(resolve, 10));
        active -= 1;
        return { ogType: 'video.other' };
      }
    }
  });
  const summary = { probeRejected: 0 };
  const confirmed = await scheduler.probeWeak(weak, tab(1, weak), summary);
  expect(maximum).toBe(2);
  expect(confirmed.map(item => item.url)).toEqual(weak.map(item => item.url));
  expect(summary.probeRejected).toBe(0);
});

test('preview identity yields to the chased full stream, not a second download', () => {
  const pageUrl = 'https://example.test/video/shared-123456';
  const full = { url: 'https://cdn.test/123456/full.m3u8', pageUrl };
  const preview = { url: 'https://cdn.test/123456/preview.mp4', pageUrl };
  const identities = chaseMediaIdentities(full, pageUrl);
  expect(identities.length).toBeGreaterThan(0);
  expect(suppressChasePreview(preview, identities)).toBe(true);
  expect(suppressChasePreview({ ...preview, url: 'https://cdn.test/123456/full.mp4' }, identities)).toBe(false);
  expect(suppressChasePreview({
    ...preview,
    url: 'https://cdn.test/999999/preview.mp4',
    pageUrl: 'https://example.test/video/other-999999'
  }, identities)).toBe(false);
});

test('starvation signature points at the classifier, not the download pipeline', async () => {
  const entries = Array.from({ length: 10 }, (_, index) => entry(1000 + index));
  const starvation = jest.fn();
  const scheduler = new ChaseScheduler({
    hooks: {
      classify: () => classified(entries),
      load: async () => ({ media: null }),
      starvation
    }
  });
  await scheduler.runTab(tab(1, entries));
  expect(starvation).toHaveBeenCalledWith(expect.objectContaining({
    scanned: 10,
    qualified: 10,
    chasedYield: 0,
    signature: 'classifier-under-selecting'
  }));
  expect(CHASE_FUNNEL_STAGES).toEqual({ CHASED: 'chased', CHASED_YIELD: 'chasedYield' });
  expect(Object.isFrozen(CHASE_FUNNEL_STAGES)).toBe(true);
});
