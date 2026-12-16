'use strict';

// RT-PARKEDNOTE. The popup's "Hub unreachable — N row(s) still parked" line was the only
// place the panel explained a parked row, and it went silent on precisely the rows that
// needed it, for two independent reasons measured over the live shape:
//
// (1) A hub-handoff row parks as status `queued` with `hubHandoffItem` (background.js:6858
//     stamps it when the hub takes the stream units disk-direct), NOT as `hub-queued`. The
//     note's filter named only `hub-queued`, so a store of nothing but handoff rows matched
//     zero parked rows and the note never rendered at all — while reconcileHubRows had just
//     returned {checked: 149, settled: 0, reason: 'hub-unreachable'} for those exact rows
//     (it was widened to see them in RT-HANDOFFCANCEL, 57e1bd8). Worker knows, panel says
//     nothing.
// (2) The number came from lastDownloads, which handleMsgGetActiveDownloads caps at 8
//     finished rows (lib/msg-downloads.js:455), so the line could never claim more than
//     "8 row(s) still parked" over a 149-row hub queue.
//
// Measured over that shape (node, the two expressions run side by side):
//   old: parked.length = 0            -> note suppressed, count would have been 8 at most
//   new: parkedCount  = 149           -> "Hub unreachable — 149 row(s) still parked. ..."
//
// House style: popup.js is a browser script with no module boundary and jest here runs the
// node environment (no jsdom), so these are source-shape pins in the shape of
// tests/popup-group-tally.test.js.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const popup = fs.readFileSync(path.join(ROOT, 'popup.js'), 'utf8');

// The function under test, isolated so a match cannot come from a comment or a
// neighbouring function that happens to use the same identifiers.
function functionBody(source, name) {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) return '';
  const rest = source.slice(start + 1);
  const next = rest.search(/\n(?:async )?function [A-Za-z_$]/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

const renderBody = functionBody(popup, 'renderDownloads');
// The terminal-row branch of the row builder lives in updateDownloadRow.
const rowBody = functionBody(popup, 'updateDownloadRow');

describe('popup parked-on-hub note counts the rows the worker actually parked (RT-PARKEDNOTE)', () => {
  test('CONTROL: both functions exist and parse to a body, not an empty slice', () => {
    expect(renderBody.length).toBeGreaterThan(500);
    expect(rowBody.length).toBeGreaterThan(500);
    expect(renderBody).toContain('hub-reconcile-note');
  });

  test('the parked filter recognises a hub-handoff row, not only hub-queued', () => {
    expect(renderBody).toMatch(
      /const parked = lastDownloads\.filter\(d =>\s*\n?\s*d\.status === 'hub-queued' \|\| \(d\.status === 'queued' && d\.hubHandoffItem\)\);/
    );
    // Falsifier: the single-status filter that suppressed the note outright.
    expect(renderBody).not.toMatch(/const parked = lastDownloads\.filter\(d => d\.status === 'hub-queued'\);/);
  });

  test('the tally is the worker\'s whole-store count, with the capped list as fallback', () => {
    expect(renderBody).toMatch(/const parkedCount = \(lastHubReconcile && typeof lastHubReconcile\.checked === 'number'/);
    expect(renderBody).toMatch(/lastHubReconcile\.checked > 0\) \? lastHubReconcile\.checked : parked\.length;/);
    // The note gate tests the count that is displayed, so a handoff-only store is not
    // gated out by a visible-list count of zero.
    expect(renderBody).toMatch(/if \(parkedCount > 0 && lastHubReconcile && lastHubReconcile\.reason\) \{/);
  });

  test('all three reason strings interpolate the whole-store count', () => {
    // Three templates, and each one must read parkedCount. Anything left reading
    // parked.length would print the capped 8 beside a 149-row queue.
    const templates = renderBody.match(/`(?:Hub unreachable|Hub is off|Hub could not settle)[^\n]*`/g) || [];
    expect(templates).toHaveLength(3);
    for (const template of templates) {
      expect(template).toContain('${parkedCount}');
      expect(template).not.toContain('${parked.length}');
    }
    expect(renderBody).not.toMatch(/\$\{parked\.length\} row/);
  });

  test('a live parked row is cancelled, not deleted, in the row actions', () => {
    // Same 'cancel' action for every terminal row, so the verb is the only signal that a
    // hub-handoff row is still live work rather than a finished record.
    expect(rowBody).toMatch(/const stillLive = download\.status === 'queued' \|\| download\.status === 'awaiting-session';/);
    expect(rowBody).toMatch(/const del = el\('button', 'action-btn clear-btn', stillLive \? 'Cancel' : 'Delete'\);/);
    expect(rowBody).toMatch(/del\.dataset\.action = 'cancel';/);
    expect(rowBody).toMatch(/del\.title = stillLive \? 'Cancel this download on the hub' : 'Remove this row';/);
    // Exactly one such button: the rename must not have duplicated the action block.
    expect((rowBody.match(/del\.dataset\.action = 'cancel';/g) || [])).toHaveLength(1);
  });
});
