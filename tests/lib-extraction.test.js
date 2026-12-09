'use strict';

// Phase B moved two subsystems out of background.js into lib/ modules: the
// offscreen merge lane (lib/offscreen-merge-lane.js) and the magic-byte
// classifiers (lib/content-signatures.js). The bundle still carries both
// (scripts/build-background.mjs inlines them), so the pins are: the modules
// work when required directly, the engine's delegate methods forward to the
// module functions, and the worker still calls the lane by name.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');

const signatures = require('../lib/content-signatures.js');
const lane = require('../lib/offscreen-merge-lane.js');

const enc = (s) => new TextEncoder().encode(s);
const bytes = (...xs) => new Uint8Array(xs);

describe('lib/content-signatures.js classifies payload heads directly', () => {
  test('image signatures: JPEG, PNG, GIF and RIFF/WEBP', () => {
    expect(signatures.looksLikeImageHead(bytes(0xff, 0xd8, 0xff))).toBe(true);
    expect(signatures.looksLikeImageHead(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe(true);
    expect(signatures.looksLikeImageHead(bytes(0x47, 0x49, 0x46, 0x38, 0x39, 0x61))).toBe(true);
    expect(signatures.looksLikeImageHead(bytes(
      0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50))).toBe(true);
    expect(signatures.looksLikeImageHead(enc('<html><body>x</body></html>'))).toBe(false);
  });

  test('SVG is a leading <svg tag; markup is a leading < after any whitespace', () => {
    expect(signatures.looksLikeSvgHead(enc('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBe(true);
    expect(signatures.looksLikeSvgHead(enc('<html><body>x</body></html>'))).toBe(false);
    expect(signatures.looksLikeMarkupHead(enc('<html><body>sign in</body></html>'))).toBe(true);
    expect(signatures.looksLikeMarkupHead(enc('   \n<svg></svg>'))).toBe(true);
    expect(signatures.looksLikeMarkupHead(enc('{"error":"denied"}'))).toBe(false);
  });

  test('JSON is a leading { or [ after any whitespace', () => {
    expect(signatures.looksLikeJsonHead(enc('{"error":"denied"}'))).toBe(true);
    expect(signatures.looksLikeJsonHead(enc('\n  [1,2,3]'))).toBe(true);
    expect(signatures.looksLikeJsonHead(enc('<html><body>x</body></html>'))).toBe(false);
  });

  test('empty and short heads answer false, never throw', () => {
    const empty = new Uint8Array(0);
    expect(signatures.looksLikeImageHead(empty)).toBe(false);
    expect(signatures.looksLikeSvgHead(empty)).toBe(false);
    expect(signatures.looksLikeJsonHead(empty)).toBe(false);
    expect(signatures.looksLikeMarkupHead(empty)).toBe(false);
    expect(signatures.looksLikeJsonHead(bytes(0x20))).toBe(false);
  });
});

describe('the engine delegates to the extracted classifiers', () => {
  test('the four delegate methods forward to the module functions', () => {
    const bg = read('background.js');
    for (const [method, fn] of [
      ['isRealImageHead', 'looksLikeImageHead'],
      ['isSvgHead', 'looksLikeSvgHead'],
      ['isJsonHead', 'looksLikeJsonHead'],
      ['isMarkupHead', 'looksLikeMarkupHead']
    ]) {
      expect(bg).toContain(`${method}(b) { return ${fn}(b); }`);
    }
  });
});

describe('lib/offscreen-merge-lane.js is the lane the worker calls', () => {
  test('the lane gate answers on a runtime with and without chrome.offscreen', () => {
    const saved = global.chrome;
    try {
      global.chrome = {
        offscreen: { createDocument: () => {} },
        runtime: { connect: () => {} }
      };
      expect(lane.offscreenMergeLaneAvailable()).toBe(true);
      delete global.chrome.offscreen;
      expect(lane.offscreenMergeLaneAvailable()).toBe(false);
    } finally {
      if (saved === undefined) { delete global.chrome; } else { global.chrome = saved; }
    }
  });

  test('a revocation with no object URL is a no-op', () => {
    expect(lane.scheduleObjectUrlRevocation(1, '')).toBeUndefined();
    expect(lane.scheduleObjectUrlRevocation(null, undefined)).toBeUndefined();
  });

  test('the worker still calls the lane by name', () => {
    const bg = read('background.js');
    expect(bg).toContain('offscreenMergeLaneAvailable()');
    expect(bg).toContain('downloadViaOffscreenDocument(chunks');
    expect(bg).toContain('scheduleObjectUrlRevocation(');
  });
});