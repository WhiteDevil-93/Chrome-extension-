'use strict';

/**
 * Surface-rule pins for the UX assessment patch (docs: the 15 recommendations).
 *
 * These are static assertions against the shipped surface files: each
 * recommendation that was patched must stay patched. If a future refactor
 * drops one of these rules, this suite goes red instead of the popup silently
 * regressing.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

describe('ux surface rules — popup.html', () => {
  const html = read('popup.html');

  test('every scope-toggle button carries aria-pressed', () => {
    const buttons = html.match(/<button[^>]*data-scope="[^"]*"[^>]*>/g) || [];
    expect(buttons).toHaveLength(3);
    for (const b of buttons) {
      expect(b).toMatch(/aria-pressed="(true|false)"/);
    }
  });

  test('every kind-chip button carries aria-pressed', () => {
    const buttons = html.match(/<button[^>]*data-kind="[^"]*"[^>]*>/g) || [];
    expect(buttons.length).toBeGreaterThanOrEqual(5);
    for (const b of buttons) {
      expect(b).toMatch(/aria-pressed="(true|false)"/);
    }
  });
});

describe('ux surface rules — popup.css', () => {
  const css = read('popup.css');

  test('the .bulk primary state is styled, not dead CSS', () => {
    expect(css).toMatch(/\.primary-btn\.bulk\s*\{/);
  });

  test('the finished summary chip is styled', () => {
    expect(css).toMatch(/\.summary-chip\.ok\s*\{/);
  });

  test('kind chips wrap instead of overflowing at zoom', () => {
    const block = css.match(/\.kind-chips\s*\{[^}]*\}/);
    expect(block).not.toBeNull();
    expect(block[0]).toMatch(/flex-wrap:\s*wrap/);
    expect(block[0]).not.toMatch(/flex-wrap:\s*nowrap/);
  });

  test('popup body is height-capped and scrollable', () => {
    expect(css).toMatch(/body:not\(\.sidepanel-body\)\s*\{[^}]*max-height:\s*600px/);
    expect(css).toMatch(/body:not\(\.sidepanel-body\)\s*\{[^}]*overflow-y:\s*auto/);
  });

  test('header is sticky at the top', () => {
    expect(css).toMatch(/body:not\(\.sidepanel-body\)\s+header\s*\{[^}]*position:\s*sticky/);
  });

  test('primary action bar is sticky under the header', () => {
    expect(css).toMatch(/\.primary-action\s*\{[^}]*position:\s*sticky/);
  });

  test('detected and download lists scroll independently', () => {
    expect(css).toMatch(/#detectedMediaList,[\s\S]{0,40}?#downloadList\s*\{[^}]*max-height:\s*300px[^}]*overflow-y:\s*auto/);
  });

  test('the sidepanel secondary button class is defined', () => {
    expect(css).toMatch(/\.secondary-btn\s*\{/);
  });

  test('widepipe target truncates long URLs', () => {
    expect(css).toMatch(/\.widepipe-card \.widepipe-target\s*\{[^}]*text-overflow:\s*ellipsis/);
  });
});

describe('ux surface rules — popup.js', () => {
  const js = read('popup.js');

  test('scope/kind toggles keep aria-pressed in sync with .active', () => {
    expect(js).toMatch(/classList\.toggle\('active'[\s\S]{0,200}?setAttribute\('aria-pressed'/);
  });

  test('detected-row select buttons name their item', () => {
    expect(js).toMatch(/tick\.setAttribute\('aria-label', `Select /);
  });

  test('download list is capped with a show-more affordance', () => {
    expect(js).toMatch(/let downloadListLimit = \d+/);
    expect(js).toMatch(/\.slice\(0, downloadListLimit\)/);
    expect(js).toMatch(/show-more/);
  });
});

describe('ux surface rules — options page', () => {
  const css = read('options.css');
  const html = read('options.html');

  test('save feedback is styled (notification + error variant)', () => {
    expect(css).toMatch(/\.notification\s*\{/);
    expect(css).toMatch(/\.notification\.error\s*\{/);
  });

  test('save/reset footer is sticky', () => {
    expect(css).toMatch(/footer\s*\{[^}]*position:\s*sticky[^}]*bottom:\s*0/);
  });

  test('toolbar count is a counter, not a giant stat number', () => {
    expect(css).toMatch(/\.library-toolbar \.library-count\s*\{/);
    expect(html).toMatch(/class="[^"]*stat-value library-count/);
  });

  test('theme picker sits in its own labelled wrapper', () => {
    expect(css).toMatch(/\.theme-picker\s*\{/);
    expect(html).toMatch(/<label class="theme-picker"[^>]*>[\s\S]{0,300}?id="themeSelect"/);
  });
});

describe('ux surface rules — sidepanel.html', () => {
  const html = read('sidepanel.html');

  test('hub enqueue button is labelled for screen readers', () => {
    expect(html).toMatch(/id="widepipeHub"[\s\S]{0,200}?aria-label/);
  });
});

describe('ux surface rules — hub console', () => {
  // The console's rules moved to console.css when the markup was split; read
  // both so an assertion about a rule follows the rule, not the tag.
  const html = read(path.join('hub', 'hub', 'ui', 'index.html')) +
    read(path.join('hub', 'hub', 'ui', 'console.css'));
  const js = read(path.join('hub', 'hub', 'ui', 'console.js'));

  test('enqueue input is labelled', () => {
    expect(html).toMatch(/id="enqueueUrl"[^>]*aria-label/);
  });

  test('job rows carry status accents', () => {
    expect(html).toMatch(/\.job\s*\{[^}]*border-left:\s*3px solid transparent/);
    expect(html).toMatch(/\.job\.complete\s*\{[^}]*border-left-color/);
    expect(html).toMatch(/\.job\.failed[^{]*\{[^}]*border-left-color/);
  });

  test('console header is sticky', () => {
    expect(html).toMatch(/\.header\s*\{[^}]*position:\s*sticky/);
  });

  test('job url truncates instead of wrapping', () => {
    expect(html).toMatch(/\.job-url\s*\{[^}]*text-overflow:\s*ellipsis/);
  });

  test('jobs list is capped with a show-more affordance', () => {
    expect(html).toMatch(/\.show-more\s*\{/);
    expect(js).toMatch(/jobLimit/);
    expect(js).toMatch(/\.slice\(0, jobLimit\)/);
  });

  test('retry is visually distinct from the routine controls', () => {
    // Deceptive rows make Retry look like the safe default; it is the one that
    // spends bandwidth again, so its class and label must not collide with
    // pause/resume/cancel.
    // RT-0410-stop-loss added a second label for a row whose signed link is
    // already dead ('Re-open page'): Retry re-presents the STORED url, so on a
    // 410 it can only expire again. Both labels stay pinned here so neither can
    // be silently folded back into one.
    expect(js).toMatch(/class="retry-btn/);
    expect(js).toContain('retry-dead-link');
    for (const other of ['cancel-btn', 'ctrl-btn']) {
      expect(js).not.toMatch(new RegExp(`class="${other}[^"]*retry`));
    }
    expect(js).toMatch(/'Re-open page' : \(linkDead \?/);
    expect(js).toMatch(/'Retry dead link' : 'Retry'/);
    expect(read(path.join('hub', 'hub', 'ui', 'console.css')))
      .toMatch(/\.retry-btn\.retry-dead-link\s*\{[^}]*border-style:\s*dashed/);
  });

  test('keyboard focus stays visible while rows update', () => {
    expect(read(path.join('hub', 'hub', 'ui', 'console.css'))).toMatch(/:focus-visible/);
  });

  test('a live pull with no declared size still shows motion', () => {
    // RT-UNKNOWNBAR: a chunked origin declares no Content-Length, so progress is
    // 0 and the finite bar's own condition (0 < progress < 100) hid the bar
    // entirely. Measured on the live hub: four rows downloading with bytesTotal
    // NULL and bytesDone up to 142,762,124 B, drawn as a bar-less row.
    const css = read(path.join('hub', 'hub', 'ui', 'console.css'));
    expect(css).toMatch(/@keyframes hub-unknown-sweep/);
    expect(css).toMatch(
      /\.progress-track\.indeterminate \.progress-fill\s*\{[^}]*animation:\s*hub-unknown-sweep/,
    );
    // The sweep must actually travel, not just pulse in place.
    expect(css).toMatch(/@keyframes hub-unknown-sweep\s*\{[^]*?translateX\(-\d+%\)[^]*?translateX\(\d+%\)/);
    // And respect reduced motion, or it is a permanent animation on a polled page.
    expect(css).toMatch(
      /prefers-reduced-motion:\s*reduce[^]*?\.progress-track\.indeterminate \.progress-fill\s*\{[^}]*animation:\s*none/,
    );

    // The JS side has to earn the class: unknown denominator and a nonterminal
    // row. Zero bytes so far is still unknown, not a fabricated 0%.
    expect(js).toMatch(/const unknownTotal = !Number\(job\.bytesTotal\)/);
    expect(js).toMatch(/const progress = job\.progress === null/);
    expect(js).toMatch(/!TERMINAL_STATUSES\.includes\(job\.status\)/);
    expect(js).toMatch(/progress-track indeterminate/);
    // role=progressbar with no aria-valuenow needs a text alternative, or the
    // row announces a progress bar with no value and no name.
    expect(js).toMatch(/progress-track indeterminate" role="progressbar" aria-label="[^"]+"/);
    // The finite track is unchanged — no fabricated percentage.
    expect(js).toMatch(/aria-valuenow="\$\{progress\}"/);
  });
});
