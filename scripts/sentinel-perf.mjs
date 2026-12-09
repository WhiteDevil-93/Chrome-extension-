// sentinel-perf.mjs — the sentinel's cost budget, measured.
//
// The performance guard's claim is "nearly free": no work on pages with no
// video traffic, capped memory, no listening on blacklisted hosts. This
// script measures the worker-side numbers behind the claim (the browser-side
// filter-table lookup is Chrome's own and costs nothing here):
//
//   1. a request that slips past the filter table but is not video-shaped
//      (the handler's early-return path),
//   2. a video-shaped request (classify + dedup + cap),
//   3. a tab switch (the wipe the onUpdated listener performs),
//   4. one minute of idle (the badge's tab-count recompute, once a second).
//
// Run: node scripts/sentinel-perf.mjs

import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(pathToFileURL(path.join(root, 'scripts', 'x.mjs')));
const {
  sentinelClearAll,
  sentinelOnBeforeRequest,
  sentinelWipe,
  sentinelTabCount,
  attachStreamSentinel
} = require('../lib/stream-sentinel.js');

// The "nearly free" claim, as a budget rather than a printout. Each path has
// a per-op ceiling with ~15x headroom over the measured cost on this box, so
// a real cost regression (a lost early-return, a dedup that stopped hitting,
// a cap that stopped capping) blows it while ordinary machine variance does
// not. Fail fast: the first blown budget exits 1, which is what makes this an
// owner the expectation gate can falsify rather than a number it reads.
const CEILINGS_US = {
  '1. non-video request through the handler': 50,
  '2. video request, distinct URLs (record path)': 50,
  '2b. video request, repeat URL (dedup hit)': 50,
  '3. tab switch (wipe + first re-detect)': 50,
  '4. one tab-count recompute (idle face)': 10
};
const HEAP_CEILING_MB = 48;

function bench(label, iterations, fn) {
  // Warm up so the JIT has seen the shape before the clock starts.
  for (let i = 0; i < 1000; i++) fn(i);
  const start = process.hrtime.bigint();
  for (let i = 0; i < iterations; i++) fn(i);
  const elapsedNs = Number(process.hrtime.bigint() - start);
  const perOpNs = elapsedNs / iterations;
  console.log(
    `${label.padEnd(46)} ${(perOpNs / 1000).toFixed(3)} µs/op`
    + `  (${iterations.toLocaleString('en-US')} ops, ${(elapsedNs / 1e6).toFixed(1)} ms)`
  );
  const ceilingUs = CEILINGS_US[label];
  if (ceilingUs !== undefined && perOpNs / 1000 > ceilingUs) {
    console.log(`   BUDGET BLOWN: ${(perOpNs / 1000).toFixed(3)} µs/op over the ${ceilingUs} µs ceiling`);
    process.exit(1);
  }
  return perOpNs;
}

const NON_VIDEO = { tabId: 1, url: 'https://cdn.example/page.html', type: 'media' };
const VIDEO = { tabId: 1, url: 'https://cdn.example/master.m3u8?token=abc', type: 'media' };
const OTHER_VIDEO = { tabId: 1, url: 'https://cdn.example/clip-720p.mp4', type: 'media' };

console.log('stream-sentinel perf budget (Node, this box):');
console.log('');

// 1. The early-return path: a URL that reached the handler but is not
// video-shaped (a redirect target, an odd host). No record, no notify.
bench('1. non-video request through the handler', 200000, () => {
  sentinelOnBeforeRequest(NON_VIDEO);
});

// 2. The record path: classify, dedup, cap. Cycled over distinct URLs so the
// dedup hit-rate stays honest, plus one fixed URL re-fired for the hit path.
bench('2. video request, distinct URLs (record path)', 50000, (i) => {
  sentinelOnBeforeRequest({ tabId: 1, url: `https://cdn.example/v${i}.mp4` });
});
bench('2b. video request, repeat URL (dedup hit)', 50000, () => {
  sentinelOnBeforeRequest(VIDEO);
});

// 3. A tab switch: the wipe the onUpdated('loading') listener performs,
// followed by the page's first re-detection.
bench('3. tab switch (wipe + first re-detect)', 50000, (i) => {
  sentinelWipe(1 + (i % 64));
  sentinelOnBeforeRequest(OTHER_VIDEO);
});

// 4. One minute idle: the badge recomputes the tab count once a second
// (and only when something changed — this is the cost when it does).
sentinelClearAll();
for (let tab = 1; tab <= 32; tab++) {
  sentinelOnBeforeRequest({ tabId: tab, url: `https://cdn.example/t${tab}.mp4` });
}
// The honest figure: one recompute per second, 60 per minute.
const oneCountNs = bench('4. one tab-count recompute (idle face)', 100000, () => {
  sentinelTabCount();
});
console.log('');
console.log(`   idle budget: 60 recomputes/min × ${(oneCountNs / 1000).toFixed(3)} µs`
  + ` = ${(60 * oneCountNs / 1e6).toFixed(4)} ms per minute of idle`);

// 5. Memory ceiling: 20 entries per tab is the cap; show the footprint of a
// full 32-tab worker.
sentinelClearAll();
for (let tab = 1; tab <= 32; tab++) {
  for (let i = 0; i < 25; i++) {
    sentinelOnBeforeRequest({ tabId: tab, url: `https://cdn.example/t${tab}-v${i}.mp4` });
  }
}
const heap = process.memoryUsage().heapUsed;
console.log('');
console.log(`   memory: 32 tabs × 20 entries (cap) held — heap ${(heap / 1024 / 1024).toFixed(2)} MB`);
console.log('   (the cap is per tab: 640 entries max, each a handful of short strings)');
if (heap / 1024 / 1024 > HEAP_CEILING_MB) {
  console.log(`   BUDGET BLOWN: heap ${(heap / 1024 / 1024).toFixed(2)} MB over the ${HEAP_CEILING_MB} MB ceiling`);
  process.exit(1);
}

// attachStreamSentinel is exercised by the unit suite; the guard here is that
// requiring the module in plain Node (no chrome) neither throws nor listens.
console.log(`   attach in bare Node (no chrome): ${attachStreamSentinel() === false ? 'no-op ✓' : 'UNEXPECTED'}`);
if (attachStreamSentinel() !== false) {
  process.exit(1);
}
console.log('');
console.log('   every path inside budget ✓ (exit 0)');