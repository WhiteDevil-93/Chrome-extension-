'use strict';

const fs = require('fs');
const path = require('path');

function loadLibraryFilters() {
  const source = fs.readFileSync(path.resolve(__dirname, '../options.js'), 'utf8');
  const start = source.indexOf('const LIBRARY_ACTIVE_STATUSES');
  const end = source.indexOf('function renderLibrary', start);
  if (start < 0 || end < 0) throw new Error('library filter block not found');
  return new Function(`${source.slice(start, end)}; return { libraryMatchesFilters, LIBRARY_RETRYABLE_STATUSES };`)();
}

test('library active, failed, and retry capabilities include their real states', () => {
  const { libraryMatchesFilters, LIBRARY_RETRYABLE_STATUSES } = loadLibraryFilters();
  expect(libraryMatchesFilters({ status: 'queued' }, '', 'active')).toBe(true);
  expect(libraryMatchesFilters({ status: 'awaiting-session' }, '', 'active')).toBe(true);
  expect(libraryMatchesFilters({ status: 'paused' }, '', 'active')).toBe(false);
  expect(libraryMatchesFilters({ status: 'expired' }, '', 'failed')).toBe(true);
  expect(LIBRARY_RETRYABLE_STATUSES.has('skipped')).toBe(true);
  expect(LIBRARY_RETRYABLE_STATUSES.has('expired')).toBe(true);
});
