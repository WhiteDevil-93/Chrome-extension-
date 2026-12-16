'use strict';

// RT-CONCURRENCYTRUTH. The panel footer was the only place the product stated its width, and it
// printed `Concurrency ${settings.concurrentDownloads || 3}` — the stored setting, which is what
// the operator typed. The engine does not necessarily obey that: loadSettings halves
// concurrentDownloads in place when the Tor proxy is set (torAwareConcurrency, background.js:1329,
// applied at :6220) and kept no copy of the configured number, so nothing downstream could tell
// "3" from "3 asked, 1 running". Measured through the real settings path in
// tests/background-functions.test.js: concurrentDownloads 3 + torProxy -> the engine runs 1 while
// the footer read "Concurrency 3". The worker now reports live width, the base, and the fact of
// the halving, and the footer says `Concurrency 1 of 3`.
//
// House style: no jsdom here, so the panel is source-pinned; the worker side is behaviour-tested.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const js = read('sidepanel.js');
const html = read('sidepanel.html');
const msg = read('lib/msg-downloads.js');

const body = (source, name) => {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) return '';
  const rest = source.slice(start + 1);
  const next = rest.search(/\n(?:async )?function [A-Za-z_$]/);
  return next < 0 ? rest : rest.slice(0, next + 1);
};

const helper = body(js, 'concurrencyText');
const render = body(js, 'render');

describe('the panel states the width the engine actually runs at (RT-CONCURRENCYTRUTH)', () => {
  test('CONTROL: the footer element, the helper and the responder all exist', () => {
    expect(html).toMatch(/id="concurrency"/);
    expect(helper.length).toBeGreaterThan(300);
    expect(render.length).toBeGreaterThan(500);
    // The keys sit under a comment block, so the window is generous on purpose: this arm only
    // proves the responder is the one carrying them, not their position.
    expect(msg).toMatch(/respond\(\{[\s\S]{0,900}engineConcurrency: downloadEngine\.concurrentDownloads,/);
  });

  test('the worker reports live width, the base it was asked for, and the halving', () => {
    expect(msg).toMatch(/engineConcurrency: downloadEngine\.concurrentDownloads,/);
    expect(msg).toMatch(/engineConcurrencyBase: downloadEngine\.configuredConcurrency,/);
    expect(msg).toMatch(/engineConcurrencyHalved: downloadEngine\.torHalvedConcurrency === true/);
  });

  test('the footer prefers the worker and keeps the stored setting only as a fallback', () => {
    expect(helper).toMatch(/const shown = live !== null \? live : stored;/);
    // The hard-coded default is gone from the primary path: an unreadable width says so rather
    // than silently claiming the factory number.
    expect(helper).not.toMatch(/\|\| 3/);
    expect(helper).toMatch(/text: 'Concurrency unknown'/);
  });

  test('a halving is shown as a pair, and only when the worker says it happened', () => {
    expect(helper).toMatch(/if \(response\.engineConcurrencyHalved && base !== null && base !== shown\) \{/);
    expect(helper).toMatch(/text: `Concurrency \$\{shown\} of \$\{base\}`/);
    // The un-halved path must stay a bare number: no "3 of 3" noise for most sessions.
    expect(helper).toMatch(/text: `Concurrency \$\{shown\}`/);
    expect(helper).toMatch(/title: 'The Tor proxy halves concurrency; this is the width the engine actually runs at\.'/);
  });

  test('render wires the helper and no longer prints the stored setting', () => {
    expect(render).toMatch(/const width = concurrencyText\(response, settings\);/);
    expect(render).toMatch(/widthLine\.textContent = width\.text;/);
    expect(render).toMatch(/widthLine\.title = width\.title;/);
    expect(js).not.toMatch(/`Concurrency \$\{settings\.concurrentDownloads \|\| 3\}`/);
  });
});
