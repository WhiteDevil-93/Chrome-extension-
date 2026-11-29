'use strict';

// The bypasses ride the tab's session and cannot mint entitlement. What they can
// do is tell a page that is selling from a page that is showing, so the popup
// says "log in" instead of quietly saving a trailer.

const { paywallSignals, looksLikePreview } = require('../lib/paywall-detect.js');

test('schema-marked free access is not a paywall', () => {
  const html = '<script type="application/ld+json">{"isAccessibleForFree": true}</script>';
  expect(paywallSignals(html).paywalled).toBe(false);
});

test('schema-marked paid access is', () => {
  const html = '<script type="application/ld+json">{"isAccessibleForFree": false}</script>';
  const v = paywallSignals(html);
  expect(v.paywalled).toBe(true);
  expect(v.reasons).toContain('schema');
});

test('a paywall meta tag is a signal, with or without the og prefix', () => {
  expect(paywallSignals('<meta property="og:paywall" content="true">').paywalled).toBe(true);
  expect(paywallSignals('<meta property="article:isAccessibleForFree" content="false">').paywalled).toBe(true);
});

test('subscriber markup counts, and is the weakest class', () => {
  const v = paywallSignals('<div class="w-full subscriber-only">');
  expect(v.paywalled).toBe(true);
  expect(v.reasons).toContain('markup');
});

test('player config that says preview is flagged as preview', () => {
  expect(paywallSignals('{"isPreview": true}').preview).toBe(true);
  expect(paywallSignals('{"access": "trailer"}').preview).toBe(true);
});

test('absence proves nothing: a plain page is not marked', () => {
  const v = paywallSignals('<html><body><video src="/a.mp4"></video></body></html>');
  expect(v).toEqual({ paywalled: false, preview: false, reasons: [] });
});

test('an empty or stub document does not guess', () => {
  expect(paywallSignals('').paywalled).toBe(false);
  expect(paywallSignals('<html>').paywalled).toBe(false);
});

test('a short file from a paywalled page is suspect, a full one is not', () => {
  expect(looksLikePreview({ paywalled: true, bytes: 2e6, claimedBytes: 20e6 })).toBe(true);
  expect(looksLikePreview({ paywalled: true, bytes: 19e6, claimedBytes: 20e6 })).toBe(false);
  expect(looksLikePreview({ paywalled: false, bytes: 2e6, claimedBytes: 20e6 })).toBe(false);
});

test('a known short duration is suspect even when sizes agree', () => {
  expect(looksLikePreview({ paywalled: true, bytes: 5e6, claimedBytes: 5e6, seconds: 30 })).toBe(true);
  expect(looksLikePreview({ paywalled: true, bytes: 5e6, claimedBytes: 5e6, seconds: 600 })).toBe(false);
});
