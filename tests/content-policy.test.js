'use strict';

const fs = require('fs');
const path = require('path');
const { MEDIA_EXTENSIONS, KNOWN_MEDIA_EXTENSIONS } = require('../lib/media-kinds.js');

function loadStaticAssetPredicate() {
  const source = fs.readFileSync(path.resolve(__dirname, '../popup.js'), 'utf8');
  const start = source.indexOf('function isStaticAssetUrl');
  const end = source.indexOf('function queueOutcomeLabel', start);
  if (start < 0 || end < 0) throw new Error('static asset predicate not found');
  return new Function('MEDIA_EXTENSIONS', 'KNOWN_MEDIA_EXTENSIONS',
    `${source.slice(start, end)}; return isStaticAssetUrl;`)(MEDIA_EXTENSIONS, KNOWN_MEDIA_EXTENSIONS);
}

const isStaticAssetUrl = loadStaticAssetPredicate();

test('SVG artwork is allowed while favicon/icon/logo brand files stay chrome', () => {
  expect(isStaticAssetUrl('https://cdn.test/art/drawing.svg')).toBe(false);
  expect(isStaticAssetUrl('https://cdn.test/favicon.svg')).toBe(true);
  expect(isStaticAssetUrl('https://cdn.test/icon-large.svg')).toBe(true);
  expect(isStaticAssetUrl('https://cdn.test/logo-dark.svg')).toBe(true);
  expect(isStaticAssetUrl('https://cdn.test/icons/drawing.svg')).toBe(true);
});

test('shared media vocabulary governs upload trees instead of an SVG-only veto', () => {
  expect(isStaticAssetUrl('https://cdn.test/assets/drawing.svg')).toBe(false);
  expect(isStaticAssetUrl('https://cdn.test/assets/photo.jpg')).toBe(false);
  expect(isStaticAssetUrl('https://cdn.test/assets/notes.txt')).toBe(true);
});
