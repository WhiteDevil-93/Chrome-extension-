'use strict';

// RT-GENMARK — the console now says which row a retry row came from.
//
// /api/jobs is a whitelist and hub/ui/console.js is a browser script with no
// harness of its own (tests/test_api_jobs_fields.py only reads it as text), so the
// one piece of this slice with real logic in it — the id shortener — is lifted out
// and EXECUTED here against ids copied from the live table. Everything else is
// pinned by source shape, which is how the other view files are held.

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

const shortId = new Function(`${extractFn('shortId')}; return shortId;`)();

describe('RT-GENMARK control: the shortener lifts and runs', () => {
  test('shortId is the function from console.js, not a stub', () => {
    expect(typeof shortId).toBe('function');
    expect(shortId('item-01234567-89ab-cdef-0123-456789abcdef')).toBe('01234567');
  });
});

describe('RT-GENMARK: live ids shorten to the part that identifies the row', () => {
  // Every input below is quoted from the live hub's items.itemId column.
  test.each([
    ['item-cf8ecb6c-9146-4887-9e0a-af6a7b24458a', 'cf8ecb6c'],
    ['retry-item-cf8ecb6c-9146-4887-9e0a-af6a7b24458a-1797069574945', 'cf8ecb6c'],
    ['retry-retry-retry-e1f0ae92cd425956a912b6d46e24d95d-1797227612-24-1797231910898-1797236663114', 'e1f0ae92'],
    ['retry-09ab542d1a205097-1797227612-7', '09ab542d'],
    ['retry-b5eb3e7e13ba5bc490dc7683f43b9514-1797227612-22', 'b5eb3e7e']
  ])('%s -> %s', (value, expected) => {
    expect(shortId(value)).toBe(expected);
  });

  test('a clone of a row shortens to the same word as that row', () => {
    // The point of the prefix strip: `retry-item-cf8ecb6c…` and its parent
    // `item-cf8ecb6c…` must not read as two unrelated files in the list.
    expect(shortId('retry-item-cf8ecb6c-9146-4887-9e0a-af6a7b24458a-1797069568480'))
      .toBe(shortId('item-cf8ecb6c-9146-4887-9e0a-af6a7b24458a'));
  });

  test.each([[null], [undefined], [''], [0]])('%v answers the empty string', (value) => {
    expect(shortId(value)).toBe('');
  });
});

describe('RT-GENMARK: the row line is pinned by shape', () => {
  test('the detail is gated on parentItem and never built from a missing id', () => {
    expect(source).toMatch(
      /if \(job\.parentItem\) details\.push\(`retry of \$\{shortId\(job\.parentItem\)\}`\);/);
  });

  test('the lineage line comes before the hub\'s own re-arm counter', () => {
    // `retry of …` answers "which row", `Retry 2` answers "how many runs"; a
    // reader who sees only one of them must not be able to read it as the other.
    expect(source.indexOf('retry of ${shortId(job.parentItem)}'))
      .toBeLessThan(source.indexOf('`Retry ${job.retryAttempt}`'));
  });
});
