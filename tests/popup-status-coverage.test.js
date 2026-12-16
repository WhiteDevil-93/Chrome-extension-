'use strict';

// RT-HANDOFFROW. The popup buckets rows three times - the tiles/header, the two groups
// of the default view, and the row's own status label - and the three lists were written
// independently, so a status could exist and be invisible. Measured by set arithmetic over
// the sources (no rendering needed): the worker stamps ten statuses
// (background.js / lib/msg-downloads.js) and `queued` - the hub-handoff re-queue at
// background.js:6858, where the worker's staged chunks are deleted and the hub serves the
// units disk-direct - belonged to NEITHER group, NO tile, and had no label. In the default
// view the row vanished; in a filtered view it printed the internal string. `skipped` was
// grouped and tiled but still printed `skipped`.
//
// These arms read the three lists out of popup.js and cross-check them against the
// producer, which is the house style for popup surfaces here (no jsdom: jest runs the node
// environment). The fix is in popup.js; the producer list is deliberately read from
// background.js so a new status fails this suite rather than disappearing quietly.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const popup = read('popup.js');
const producers = [read('background.js'), read('lib/msg-downloads.js')];

const PRODUCER_STATUSES = [...new Set(producers
  .flatMap((text) => [...text.matchAll(/status: '([a-z-]+)'/g)].map((m) => m[1])))].sort();

// The active branch of updateDownloadRow: three statuses never reach the label map
// because they render live progress text instead.
const ACTIVE_STATUSES = ['downloading', 'pending', 'hub-queued'];
const activeBranch = /if \(download\.status === 'downloading' \|\| download\.status === 'pending' \|\| download\.status === 'hub-queued'\)/;

function grouped(statusName) {
  const inProgress = /const inProgress = list\.filter\(([\s\S]*?)\);/.exec(popup);
  const finished = /const finished = list\.filter\(d => \[([^\]]*)\]/.exec(popup);
  const inGroup = new Set([...((inProgress || ['', ''])[1].matchAll(/d\.status === '([a-z-]+)'/g))].map((m) => m[1]));
  const inFinished = new Set([...((finished || ['', ''])[1].matchAll(/'([a-z-]+)'/g))].map((m) => m[1]));
  return { inGroup: inGroup.has(statusName), inFinished: inFinished.has(statusName) };
}

const bucketBlock = /const counts = lastStatusCounts[\s\S]*?const paused = [^\n]*\n/;

function bucketed(statusName) {
  const block = (bucketBlock.exec(popup) || ['', ''])[0];
  return block.includes(`counts['${statusName}']`) || block.includes(`counts.${statusName}`);
}

function labelMapKeys() {
  const block = /const statusLabel = \{([\s\S]*?)\}\[download\.status\]/.exec(popup);
  if (!block) return [];
  return [...block[1].matchAll(/^\s{8}'?([a-z-]+)'?:/gm)].map((m) => m[1]);
}

describe('every status the worker can stamp is visible in the popup (RT-HANDOFFROW)', () => {
  test('CONTROL: the producers and the popup lists both parse to real vocabularies', () => {
    expect(PRODUCER_STATUSES.length).toBeGreaterThan(6);
    expect(PRODUCER_STATUSES).toContain('queued');
    expect(labelMapKeys().length).toBeGreaterThan(5);
    expect(activeBranch.test(popup)).toBe(true);
    expect(bucketBlock.test(popup)).toBe(true);
  });

  test.each(PRODUCER_STATUSES)('"%s" is in exactly one group of the default view', (statusName) => {
    const { inGroup, inFinished } = grouped(statusName);
    expect(inGroup || inFinished).toBe(true);
    expect(inGroup && inFinished).toBe(false);
  });

  test('the hub-handoff re-queue is the row that used to belong to no group', () => {
    const { inGroup } = grouped('queued');
    expect(inGroup).toBe(true);
  });

  test('no status is left out of the tiles and the header branch', () => {
    const uncounted = PRODUCER_STATUSES.filter((statusName) => !bucketed(statusName));
    // `complete-no-path` and `awaiting-browser` are stamped through variables rather than
    // a literal, so they are absent from PRODUCER_STATUSES; both ARE bucketed, and pinning
    // them here keeps the guard honest about what the scan can and cannot see.
    expect(uncounted).toEqual([]);
    expect(bucketed('complete-no-path')).toBe(true);
    expect(bucketed('awaiting-browser')).toBe(true);
  });

  test.each(PRODUCER_STATUSES)('"%s" renders as words, never as its internal string', (statusName) => {
    const covered = ACTIVE_STATUSES.includes(statusName) || labelMapKeys().includes(statusName);
    expect(covered).toBe(true);
  });

  test('the two statuses this slice fixed have human labels, not kebab-case', () => {
    const block = /const statusLabel = \{([\s\S]*?)\}\[download\.status\]/.exec(popup)[1];
    expect(block).toMatch(/queued:\s*'Queued on the hub'/);
    expect(block).toMatch(/skipped:\s*'Already in library'/);
  });
});
