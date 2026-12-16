'use strict';

// RT-GROUPTALLY. The popup's default ("all") view has two groups, and one denominator
// was shared between them: the group title was built from `finished.length` for BOTH, so
// the In progress group compared its own row count to the FINISHED total. Measured over
// the live shape (hub on, 149 hub-queued rows, 6 finished, nothing downloading),
// the header of that list read `In progress (149 of 6)` over 149 rendered rows — the
// branch capped only the finished group, so a hub queue also turned the popup into a
// 149-row scroll with one Show more that did not apply to it.
//
// These arms are source-shape pins in the house style (tests/ux-surface-rules.test.js),
// because popup.js is a browser script with no module boundary and jest here runs the
// node environment (no jsdom in node_modules). The behaviour itself was measured by
// running the old and new expressions over that shape, quoted in the commit message:
// `In progress (149 of 6)` -> `In progress (8 of 149)` plus
// `Show 8 more in progress (141 remaining)`.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const popup = fs.readFileSync(path.join(ROOT, 'popup.js'), 'utf8');

// The function under test, isolated so a match cannot come from a comment or another
// function that happens to use the same identifiers.
function renderDownloadsBody(source) {
  const start = source.indexOf('function renderDownloads(');
  if (start < 0) return '';
  // Stop at the next top-level function declaration after the start.
  const rest = source.slice(start + 1);
  const next = rest.search(/\n(?:async )?function [A-Za-z_$]/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

const body = renderDownloadsBody(popup);
const titleLine = (body.match(/`\$\{group\.title\}[^\n]*`/) || [''])[0];

describe('popup group headings carry their own denominator (RT-GROUPTALLY)', () => {
  test('CONTROL: the view under test exists and is not an empty parse', () => {
    expect(body.length).toBeGreaterThan(500);
    expect(body).toContain("'In progress'");
    expect(body).toContain("'Recently finished'");
    expect(titleLine).not.toBe('');
  });

  test('each group carries its own total instead of borrowing the finished count', () => {
    expect(body).toMatch(/title:\s*'In progress',\s*all:\s*inProgress/);
    expect(body).toMatch(/title:\s*'Recently finished',\s*all:\s*finished/);
    // The old shape supplied a pre-sliced `rows:` array and no total at all.
    expect(body).not.toMatch(/title:\s*'[^']+',\s*\n?\s*rows:/);
    expect(titleLine).toContain('group.all.length');
    expect(titleLine).not.toContain('finished.length');
  });

  test('both groups are capped by the same limit, so a hub queue cannot fill the popup', () => {
    const capped = body.match(/group\.all\.slice\(0, downloadListLimit\)/g) || [];
    expect(capped).toHaveLength(1);                 // the loop covers both groups
    expect(body).toMatch(/const shown = group\.all\.slice\(0, downloadListLimit\);/);
    expect(body).toContain("d.status === 'hub-queued'");
    // The two groups share one counter and one click handler, so widening is a single
    // gesture: exactly two `+= 8` sites remain in this function (filtered view + loop).
    expect((body.match(/downloadListLimit \+= 8/g) || [])).toHaveLength(2);
    expect((body.match(/renderDownloads\(lastDownloads\)/g) || [])).toHaveLength(2);
  });

  test('a group with rows behind the limit offers a button that names its own group', () => {
    expect(body).toMatch(/const remaining = group\.all\.length - shown\.length;/);
    expect(body).toMatch(/Show \$\{Math\.min\(8, remaining\)\} more \$\{group\.title\.toLowerCase\(\)\} \(\$\{remaining\} remaining\)/);
    // No button when nothing is hidden: the condition is per group, not per finished list.
    expect(body).toMatch(/if \(group\.all\.length > shown\.length\) \{/);
  });

  test('the capped rows are the rows that render, not only the rows the title counts', () => {
    // A group could slice for its heading and still append the whole array; that would
    // put the 149 rows back on screen with an honest "(8 of 149)" above them.
    expect(body).toMatch(/for \(const download of shown\) \{/);
    expect(body).not.toMatch(/for \(const download of group\.all\) \{/);
    // Two call sites remain in this function by design: the filtered view's loop and the
    // grouped loop. Neither may iterate the uncapped array.
    expect((body.match(/appendRow\(download\)/g) || [])).toHaveLength(2);
  });
});
