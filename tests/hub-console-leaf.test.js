'use strict';

// RT-LEAFMARK — the console says which leaf a finished file landed in.
//
// hub/hub/ui/console.js is a browser script with no harness of its own (the hub
// suite only reads it as text: tests/test_api_jobs_fields.py), so the one piece
// of this slice with logic in it — the leaf test on the landed path — is lifted
// out and EXECUTED here against paths quoted from the live table. The rest is
// pinned by source shape, the same way RT-GENMARK holds the shortener.
//
// Why it matters as measured (2026-12-16, hub.db opened mode=ro): 473 rows carry
// an `output` path and exactly ONE of them sits under a `Tor` leaf —
// `A:\Downloads\Ablierated\Tor\HERETIC2 h2 via tor.mp4`. The rest landed in the
// library root while `hub status` answered `(hidden)`, because the leaf used to
// depend on the CLIENT naming a proxy (jobs.py `_subdir_for`, changed at
// enqueue by RT-PROXYCOL). Per row, nothing in the UI said which happened.

const fs = require('fs');
const path = require('path');

const CONSOLE = path.resolve(__dirname, '..', 'hub', 'hub', 'ui', 'console.js');
const source = fs.readFileSync(CONSOLE, 'utf8');

function extractFn(name) {
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found in console.js`);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`${name} has no closing brace`);
}

const torLanded = new Function(`${extractFn('torLanded')}; return torLanded;`)();

describe('RT-LEAFMARK control: the leaf test lifts and runs', () => {
  test('torLanded is the function from console.js, not a stub', () => {
    expect(typeof torLanded).toBe('function');
    // The one live row that proves the leaf rule ran.
    expect(torLanded('A:\\Downloads\\Ablierated\\Tor\\HERETIC2 h2 via tor.mp4')).toBe(true);
  });
});

describe('RT-LEAFMARK: the leaf is a whole path segment, not a substring', () => {
  // Paths quoted from the live items.output column unless marked otherwise.
  test.each([
    // the four newest landed rows, all in the root: no leaf, no marker
    ['A:\\Downloads\\Ablierated\\HERETIC2 h5 pair 2.mp4', false],
    ['A:\\Downloads\\Ablierated\\HERETIC2 h4 sweep b.mp4', false],
    ['A:\\Downloads\\Ablierated\\Zayn Dom Fucks Braden Sherota Before Cumming On His Ass 291b5532.mp4', false],
    // and the one that rode the exit
    ['A:\\Downloads\\Ablierated\\Tor\\HERETIC2 h2 via tor.mp4', true],
    // the trap this rule exists to avoid: a FILE called Tor.mp4 in the root is
    // not a leaf, because the filename is not a directory
    ['A:\\Downloads\\Ablierated\\Tor.mp4', false],
    // a host or folder that merely starts with the word
    ['A:\\Downloads\\Ablierated\\Tornado\\x.mp4', false],
    // case is not evidence: Windows answers both shapes
    ['A:\\Downloads\\Ablierated\\tor\\x.mp4', true],
    // POSIX and file:// shapes the same row can take through a different build
    ['/data/ablierated/tor/x.mp4', true],
    ['file:///A:/Downloads/Ablierated/Tor/x.mp4', true],
    // a bare filename has no directory at all
    ['x.mp4', false],
    // a path that ends ON the leaf still landed there
    ['A:\\Downloads\\Ablierated\\Tor\\', true]
  ])('%s -> %s', (value, expected) => {
    expect(torLanded(value)).toBe(expected);
  });

  test.each([[null], [undefined], [''], [0], [{}]])('%v is an honest silence', (value) => {
    // No landed path is not "landed in the root": a queued, failed or pre-column
    // row answers false and the console renders nothing rather than a claim.
    expect(torLanded(value)).toBe(false);
  });
});

describe('RT-LEAFMARK: the marker is wired to the field the hub actually sends', () => {
  test('the row renderer asks about the landed path, not the routing config', () => {
    // job.output is the fact. job.proxy would restate the config and would have
    // been true for all 473 root-landed rows, which is the exact lie this row
    // exists to avoid.
    expect(source).toMatch(/if \(torLanded\(job\.output\)\) details\.push\('Tor leaf'\);/);
  });

  test('the function is declared once, beside the other hop vocabulary', () => {
    expect(source.match(/function torLanded\(/g) || []).toHaveLength(1);
    expect(source.indexOf('function torLanded(')).toBeLessThan(source.indexOf('function hopPairs('));
  });

  test('/api/jobs sends output, so the marker has a source in the whitelist', () => {
    // hub/hub/app.py builds the row dict by hand; a field that stops being sent
    // would silence the marker with no test to say why.
    const app = fs.readFileSync(
      path.resolve(__dirname, '..', 'hub', 'hub', 'app.py'), 'utf8');
    expect(app).toMatch(/"output": item\.get\("output"\)/);
  });
});
