const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const html = read('sidepanel.html');
const css = read('sidepanel.css');
const js = read('sidepanel.js');

// RT-SIDEPANELTALLY: read the tiles out of renderSummary the way the panel builds them,
// so an arm can compare the tiles against the row router instead of restating a string.
const SUMMARY = js.slice(js.indexOf('function renderSummary'), js.indexOf('function renderHub'));
const tileKeys = (id) => {
  const block = new RegExp(`getElementById\\('${id}'\\)[\\s\\S]{0,140}?sum\\(([^)]*)\\)`).exec(SUMMARY);
  if (!block) throw new Error(`renderSummary does not write #${id}`);
  return block[1].split(',').map((name) => name.trim().replace(/'/g, '')).filter(Boolean);
};

describe('side panel design build', () => {
  test('every class in the markup has a compiled rule', () => {
    const rules = css.replace(/\\/g, '');
    const used = new Set([...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => m[1].split(/\s+/)).filter(Boolean));
    expect(used.size).toBeGreaterThan(50);
    expect([...used].filter((name) => !rules.includes(`.${name}`))).toEqual([]);
    for (const tone of ['bg-ac', 'bg-mu', 'bg-er']) expect(rules).toContain(`.${tone}{`);
  });

  test('every icon the markup or script names is in the sprite', () => {
    const sprite = new Set([...html.matchAll(/<symbol id="i-([^"]+)"/g)].map((m) => m[1]));
    const used = [
      ...[...html.matchAll(/href="#i-([^"]+)"/g)].map((m) => m[1]),
      ...[...js.matchAll(/icon: '([^']+)'/g)].map((m) => m[1]),
      'film', 'music', 'image', 'play', 'triangle-exclamation'
    ];
    expect(used.filter((name) => !sprite.has(name))).toEqual([]);
  });

  test('nothing is loaded from the network and no script is inline', () => {
    expect(html).not.toMatch(/(?:src|href)="(?:https?:)?\/\//);
    expect(css).not.toMatch(/@import|url\(/);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
  });

  test('every element the script looks up exists', () => {
    const ids = [...js.matchAll(/(?:getElementById|fromTemplate)\('([^']+)'\)/g)].map((m) => m[1]);
    expect(ids.length).toBeGreaterThan(15);
    expect(ids.filter((id) => !html.includes(`id="${id}"`))).toEqual([]);
  });

  test('every action the panel sends has a worker handler', () => {
    const worker = read('background.js');
    const actions = new Set([
      ...[...js.matchAll(/send\('([A-Za-z]+)'/g)].map((m) => m[1]),
      ...[...js.matchAll(/act\([a-z.]+, '([A-Za-z]+)'/g)].map((m) => m[1]),
      'pauseDownload', 'resumeDownload'
    ]);
    expect(actions.size).toBeGreaterThan(10);
    expect([...actions].filter((name) => !worker.includes(`'${name}': handleMsg`))).toEqual([]);
  });

  test('failure classes are ones the hub can send', () => {
    const block = js.slice(js.indexOf('const FAILURE_CLASSES'), js.indexOf('const ticks'));
    const names = [...block.matchAll(/^ {2}'([a-z-]+)':/gm)].map((m) => m[1]);
    const protocol = read(path.join('hub', 'hub', 'protocol.py'));
    // RT-NOTAFILE took this 8 -> 11: the hub sends not-a-file, proxy-down and
    // engine-missing (64 engine-missing rows in the live table), and an unnamed
    // class is the panel's worst case — it prints prose and offers Bypass, which is
    // the opposite of what a dead circuit or a page URL needs.
    expect(names).toHaveLength(11);
    expect(names.filter((name) => !protocol.includes(`"${name}"`))).toEqual([]);
  });

  test('the stylesheet ships with the packed extension', () => {
    expect(read(path.join('scripts', 'package.mjs'))).toContain("'sidepanel.css'");
  });

  // RT-SIDEPANELTALLY. The four tiles used to count a subset of the statuses the row
  // router draws, so a cancelled row appeared under Failed with Failed reading 0, and a
  // duplicate-content wave appeared under Done with Done short by the wave.
  test('the tiles count the statuses the row router actually renders', () => {
    const failedRowStatuses = /const FAILED = \[([^\]]*)\]/.exec(js)[1]
      .split(',').map((name) => name.trim().replace(/'/g, '')).filter(Boolean);
    for (const status of failedRowStatuses) expect(tileKeys('countFailed')).toContain(status);
    // rowFor sends everything else to doneRow, which is where `skipped` lands with its
    // "already in library" note — the tile has to agree with the row.
    expect(tileKeys('countDone')).toEqual(expect.arrayContaining(['complete', 'complete-no-path', 'skipped']));
  });

  test('no status is counted by two tiles', () => {
    const ids = ['countActive', 'countQueued', 'countDone', 'countFailed'];
    const seen = new Map();
    for (const id of ids) {
      for (const status of tileKeys(id)) {
        expect(seen.has(status)).toBe(false);
        seen.set(status, id);
      }
    }
    expect([...seen.keys()].sort()).toEqual(
      ['awaiting-browser', 'awaiting-session', 'cancelled', 'complete', 'complete-no-path', 'downloading',
        // RT-HANDOFFROW: `queued` is the hub-handoff re-queue (background.js:6858). Added
        // here the day the panel started routing it; tests/sidepanel-status-coverage.test.js
        // now derives this vocabulary from the worker so the list cannot fall behind again.
        'failed', 'hub-queued', 'paused', 'pending', 'queued', 'skipped'].sort());
  });
});
