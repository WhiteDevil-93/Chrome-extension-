'use strict';

// RT-HUBTICKROW. RT-HUBMERGEID (36ee744) made a hub-handoff row resolve its ticks, which
// exposed two render bugs in popup.js that only bite once a parked row actually receives a tick:
//
// (1) The handoff row renders through updateDownloadRow's TERMINAL branch (its status is `queued`,
//     not in the active list), and that branch built no .download-progress-bar. applyTick paints
//     that bar on every tick, so with no bar node the row updated its words and never its bar —
//     "Queued on the hub" sat at 0% and jumped straight to complete.
// (2) formatTick led every tick with the word "downloading", wherever it landed. On a parked
//     hub row that named the wrong lane: the hub is pulling those bytes, not the worker, and the
//     two lanes fail differently (a hub row dies on a signed URL or a closed hub; a worker row
//     dies on the page's session). applyTick also has only the element to ask, not the record.
//
// The row now stamps data-lane (hub|worker) where it knows the record, and formatTick reads the
// lane word from it; a hub tick reads "hub · 50.0%" instead of "downloading · 50.0%".
//
// House style: no jsdom, so these are source-shape pins plus one executed formatTick (built with
// new Function over the extracted function text) so the lane wording is actually run, not matched.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const popup = fs.readFileSync(path.join(ROOT, 'popup.js'), 'utf8');

function body(source, name) {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) return '';
  const rest = source.slice(start + 1);
  const next = rest.search(/\n(?:async )?function [A-Za-z_$]/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

function extract(source, name) {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) return '';
  let depth = 0;
  let i = source.indexOf('{', start);
  const from = i;
  for (; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  return source.slice(start, from + (i - from) + 1);
}

// Run the real formatTick over a few states, in both lanes.
function runFormatTick() {
  const src = `${extract(popup, 'formatBytes')}\n${extract(popup, 'formatTick')}\nreturn formatTick;`;
  // eslint-disable-next-line no-new-func
  return new Function(src)();
}

describe('a parked hub row renders its ticks honestly (RT-HUBTICKROW)', () => {
  test('CONTROL: the tick painter and the row builder are the shapes the fix assumes', () => {
    const tick = body(popup, 'applyTickRow');
    expect(tick).toMatch(/item\.querySelector\('\.download-progress-bar'\)/);
    expect(tick).toMatch(/bar\.style\.width = `\$\{pct\.toFixed\(1\)\}%`;/);
    // The terminal branch is reached by a `queued` row: queued is not in the active list.
    const row = body(popup, 'updateDownloadRow');
    expect(row).toMatch(/if \(download\.status === 'downloading' \|\| download\.status === 'pending' \|\| download\.status === 'hub-queued'\) \{/);
    expect(row).not.toMatch(/'downloading' \|\| download\.status === 'pending' \|\| download\.status === 'hub-queued' \|\| download\.status === 'queued'/);
  });

  test('a parked row builds a bar so the tick has something to paint', () => {
    const row = body(popup, 'updateDownloadRow');
    expect(row).toMatch(/if \(download\.status === 'queued' \|\| download\.status === 'awaiting-session'\) \{/);
    expect(row).toMatch(/const progressWrap = el\('div', 'download-progress'\);/);
    expect(row).toMatch(/const bar = el\('div', 'download-progress-bar'\);/);
    // Seeded from the record so a re-render mid-tick does not flash the bar back to zero.
    expect(row).toMatch(/const barPct = Math\.max\(0, Math\.min\(100, Number\(download\.progress\) \|\| 0\)\);/);
    expect((row.match(/'download-progress-bar'/g) || [])).toHaveLength(2); // active branch + parked branch
  });

  test('the row stamps its lane, and the tick painter reads it back', () => {
    const row = body(popup, 'updateDownloadRow');
    expect(row).toMatch(/item\.dataset\.lane = hubServed \? 'hub' : 'worker';/);
    expect(row).toMatch(/const hubServed = download\.status === 'hub-queued' \|\| download\.status === 'queued'/);
    // hubJobId / hubHandoffItem also mark the hub lane so a resumed hub row is not mislabelled.
    expect(row).toMatch(/Boolean\(download\.hubJobId\) \|\| Boolean\(download\.hubHandoffItem\)/);
    const tick = body(popup, 'applyTickRow');
    expect(tick).toMatch(/formatTick\(state, item\.dataset\.lane\)/);
  });

  test('formatTick names the lane from the row, and only "saving" beats it', () => {
    const tick = body(popup, 'formatTick');
    expect(popup).toMatch(/function formatTick\(state, lane\) \{/);
    expect(tick).toMatch(/const verb = pct >= 100 \? 'saving' : \(lane === 'hub' \? 'hub' : 'downloading'\);/);
    // executed, not matched
    const formatTick = runFormatTick();
    expect(formatTick({ progress: 50, bytesDone: 500, totalBytes: 1000 }, 'hub')).toContain('hub · 50.0%');
    expect(formatTick({ progress: 50, bytesDone: 500, totalBytes: 1000 }, 'worker')).toContain('downloading · 50.0%');
    // A worker tick must not suddenly read "hub"; a full row must read "saving" in either lane.
    expect(formatTick({ progress: 50 }, undefined)).toContain('downloading');
    expect(formatTick({ progress: 100 }, 'hub')).toContain('saving');
    expect(formatTick({ progress: 100 }, 'worker')).toContain('saving');
  });
});
