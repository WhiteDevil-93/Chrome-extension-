'use strict';

// Content confusion: the classifier walks the container, so magic bytes alone
// are not the decision. The interesting case is a *valid prefix followed by
// something else* — a truncated download with an HTML error page stapled on.

const { sniffContainer, isInitOnlyMp4, remuxPlan } = require('../lib/media-naming.js');

function box(type, payload = Buffer.alloc(0)) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + payload.length, 0);
  head.write(type, 4, 'ascii');
  return Buffer.concat([head, payload]);
}

const HTML = Buffer.from('<!DOCTYPE html><html><body>520 origin error</body></html>');

describe('content classification', () => {
  test('an HTML body alone is not media', () => {
    expect(sniffContainer(HTML)).toBeNull();
  });

  test('a valid mp4 prefix followed by an HTML error page is still classified mp4', () => {
    const bytes = Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('moov'), HTML]);
    // the walk stops at the first unparseable box; the prefix has already decided
    expect(sniffContainer(bytes)).toBe('mp4');
  });

  test('fragments are distinguished from a finished file', () => {
    const fragmented = Buffer.concat([box('styp'), box('moof'), box('mdat', Buffer.alloc(16))]);
    expect(sniffContainer(fragmented)).toBe('mp4-fragment');
  });

  test('an init-only file has no media to play', () => {
    const init = Buffer.concat([box('ftyp'), box('moov')]);
    expect(isInitOnlyMp4(init)).toBe(true);
  });

  test('a suffix the walk cannot parse does not make the file unplayable', () => {
    const withTail = Buffer.concat([box('ftyp'), box('moov'), box('mdat', Buffer.alloc(32)), HTML]);
    expect(remuxPlan(sniffContainer(withTail), withTail.byteLength)).toBeTruthy();
  });

  test('random bytes with a plausible prefix but no box are refused', () => {
    const junk = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from('free'), Buffer.alloc(4), HTML]);
    expect(sniffContainer(junk)).toBeNull();
  });
});
