'use strict';

// RT-HANDOFFROW (side panel half). The panel routes rows with two sets and a default -
// IN_PROGRESS -> activeRow, FAILED -> failedRow, everything else -> doneRow - and counts
// them with four sum() calls that name statuses again. Two vocabularies, one file, and
// `queued` (background.js:6858: the hub takes the stream units disk-direct and the worker's
// staged chunks are deleted) was in neither, so a row the hub had just taken over fell to
// the default: a DONE-looking row, a byte note built from a size that is null, a folder
// button hidden by a savedPath that is also null, and no tile counting it. The popup had
// the same status fall out of every bucket; the popup got the row back, this is the panel
// half of the same fix.
//
// Same house style as tests/popup-status-coverage.test.js: read the producer vocabulary out
// of the worker and cross-check the panel's two lists, so a status added at the producer
// cannot be invisible here by default.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const panel = read('sidepanel.js');

const PRODUCER_STATUSES = [...new Set([read('background.js'), read('lib/msg-downloads.js')]
  .flatMap((text) => [...text.matchAll(/status: '([a-z-]+)'/g)].map((m) => m[1])))].sort();

function setNamed(name) {
  const block = new RegExp(`const ${name} = \\[([^\\]]*)\\];`).exec(panel);
  return new Set([...((block || ['', ''])[1].matchAll(/'([a-z-]+)'/g))].map((m) => m[1]));
}

const IN_PROGRESS = setNamed('IN_PROGRESS');
const FAILED = setNamed('FAILED');

// The four tiles, parsed off their sum() calls so the guard reads what renders.
function tileKeys(id) {
  const block = new RegExp(`getElementById\\('${id}'\\)\\.textContent =\\s*\\n?\\s*sum\\(([^)]*)\\)`).exec(panel);
  return new Set([...((block || ['', ''])[1].matchAll(/'([a-z-]+)'/g))].map((m) => m[1]));
}

const TILES = ['countActive', 'countQueued', 'countDone', 'countFailed'];
const tiles = new Map(TILES.map((id) => [id, tileKeys(id)]));

describe('every status the worker can stamp is routed and counted in the side panel (RT-HANDOFFROW)', () => {
  test('CONTROL: both lists and all four tiles parse against a real vocabulary', () => {
    expect(PRODUCER_STATUSES.length).toBeGreaterThan(6);
    expect(PRODUCER_STATUSES).toContain('queued');
    expect(IN_PROGRESS.size).toBeGreaterThan(4);
    expect(FAILED.size).toBe(2);
    for (const id of TILES) {
      expect(tiles.get(id).size).toBeGreaterThan(0);
    }
  });

  test('the row router cannot route a status two ways', () => {
    const overlap = [...IN_PROGRESS].filter((status) => FAILED.has(status));
    expect(overlap).toEqual([]);
    // The tiles are mutually exclusive too: a status in two tiles double-counts the header.
    const seen = new Map();
    const doubles = [];
    for (const [id, keys] of tiles) {
      for (const key of keys) {
        if (seen.has(key)) doubles.push(`${key} in ${seen.get(key)} and ${id}`);
        seen.set(key, id);
      }
    }
    expect(doubles).toEqual([]);
  });

  test.each(PRODUCER_STATUSES)('"%s" lands in exactly one tile', (status) => {
    const owners = TILES.filter((id) => tiles.get(id).has(status));
    expect(owners).toHaveLength(1);
  });

  test('the hub-handoff row is an in-progress row, not a done-looking default', () => {
    expect(IN_PROGRESS.has('queued')).toBe(true);
    expect(tiles.get('countQueued').has('queued')).toBe(true);
    expect(tiles.get('countDone').has('queued')).toBe(false);
  });

  test('the statuses the default route still owns are the finished ones by name', () => {
    // doneRow is the default, so it must not be reachable by a live status: whatever
    // reaches it has to be named by countDone, or the tile contradicts the list.
    const defaults = PRODUCER_STATUSES
      .filter((status) => !IN_PROGRESS.has(status) && !FAILED.has(status))
      .sort();
    expect(defaults).toEqual(['complete', 'skipped']);
    for (const status of defaults) {
      expect(tiles.get('countDone').has(status)).toBe(true);
    }
    // complete-no-path is stamped through a variable, so the producer scan cannot see it;
    // pinned here so the default route cannot acquire it silently.
    expect(tiles.get('countDone').has('complete-no-path')).toBe(true);
  });
});
