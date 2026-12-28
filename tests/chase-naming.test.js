'use strict';

const {
  chaseTitleCandidate,
  chaseCollisionSuffix,
  resolveItemTitle
} = require('../lib/media-naming.js');

const PAGE = 'https://tube.test/video/destination-title-12345';

test('destination metadata names better than the listing thumbnail', () => {
  const candidate = chaseTitleCandidate({
    itemTitle: 'Listing thumb',
    metadata: { figcaption: 'Destination figure title' }
  }, { title: 'Shared site title', ogTitle: 'Shared site title' }, PAGE);
  expect(candidate.title).toBe('Destination figure title');
  expect(candidate.specific).toBe(true);
});

test('cascade order is figure/alt/aria/JSON-LD/Next/Content-Disposition', () => {
  const alt = chaseTitleCandidate({
    contentDispositionName: 'server-name.mp4',
    metadata: { alt: 'Alt destination', ariaLabel: 'Aria destination', jsonLdName: 'JSON destination' }
  }, {}, PAGE);
  expect(alt.title).toBe('Alt destination');
  const json = chaseTitleCandidate({
    contentDispositionName: 'server-name.mp4',
    metadata: { jsonLdName: 'JSON destination', nextDataAlt: 'Next destination' }
  }, {}, PAGE);
  expect(json.title).toBe('JSON destination');
  const header = chaseTitleCandidate({ contentDispositionName: 'server-name.mp4' }, {}, PAGE);
  expect(header.title).toBe('server-name.mp4');
});

test('null, undefined, alt= and hash garbage never become filenames', () => {
  for (const junk of [null, undefined, 'alt=', 'deadbeef123456']) {
    const candidate = chaseTitleCandidate({
      itemTitle: junk,
      metadata: { alt: junk, ariaLabel: junk, jsonLdName: junk, nextDataAlt: junk }
    }, { title: junk, ogTitle: junk }, PAGE);
    expect(candidate.title).toBe('Destination Title');
    expect(candidate.title).not.toMatch(/null|undefined|alt=|deadbeef/i);
  }
  expect(resolveItemTitle({ alt: 'alt=', jsonLdName: 'deadbeef123456' }, 0)).toBe('item_1');
});

test('shared-title chases take identity suffixes instead of forming a bare-title mass', () => {
  const state = { titles: new Map() };
  const first = chaseTitleCandidate({ itemTitle: 'Shared site title' }, {}, 'https://tube.test/video/first-10001');
  const second = chaseTitleCandidate({ itemTitle: 'Shared site title' }, {}, 'https://tube.test/video/second-10002');
  expect(chaseCollisionSuffix(state, first, 'first')).toBe(false);
  expect(chaseCollisionSuffix(state, second, 'second')).toBe(true);
  expect(chaseCollisionSuffix(state, second, 'third')).toBe(true);
});

test('single-yield nicety keeps one specific destination title clean', () => {
  const state = { titles: new Map() };
  const candidate = chaseTitleCandidate({
    metadata: { figcaption: 'One destination title' }
  }, { title: 'Shared site title' }, PAGE);
  expect(chaseCollisionSuffix(state, candidate, 'only')).toBe(false);
  expect(candidate.title).toBe('One destination title');
  expect(candidate.title).not.toMatch(/_1|\[|Shared site title/);
});

test('shared-only page titles always take the indexed fallback', () => {
  const candidate = chaseTitleCandidate({}, { title: 'Shared site title', ogTitle: 'Shared site title' }, 'https://tube.test/watch');
  expect(candidate.specific).toBe(false);
  expect(chaseCollisionSuffix({ titles: new Map() }, candidate, 'only')).toBe(true);
});
