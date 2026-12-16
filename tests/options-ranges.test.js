'use strict';

// RT-SLIDERANGE. The engine clamps numeric settings on both load and save
// (coerceNumericSetting, background.js), but the sliders were authored
// independently of that table. Before this slice the concurrency slider offered
// min="1" max="10" while NUMERIC_SETTING_RANGES.concurrentDownloads is
// { min: 1, max: 8 }: dragging to 9 or 10 stored 9/10, the engine ran 8, the
// value was re-clamped on the next load, and the number in the box moved under
// the operator with no message. That is a silent wrong result, not a cosmetic
// one — the control promised a width the queue never runs at.
//
// This is a cross-file invariant: every slider whose key the engine ENFORCES
// must sit inside the enforced range. Keys the engine does not clamp
// (maxRelatedPages, maxStorageQuota) are deliberately not asserted — a range
// the code does not implement cannot be violated. CONTROL asserts both parses
// found something, so an empty parse can never read as "passing".

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

function enforcedRanges() {
  const bg = read('background.js');
  const block = /const NUMERIC_SETTING_RANGES = \{([\s\S]*?)\n\};/.exec(bg);
  if (!block) throw new Error('NUMERIC_SETTING_RANGES not found in background.js');
  const ranges = {};
  for (const m of block[1].matchAll(/([A-Za-z0-9_]+):\s*\{([^}]*)\}/g)) {
    const range = {};
    const min = /min:\s*([0-9.]+)/.exec(m[2]);
    const max = /max:\s*([0-9.]+)/.exec(m[2]);
    if (min) range.min = Number(min[1]);
    if (max) range.max = Number(max[1]);
    ranges[m[1]] = range;
  }
  return ranges;
}

function rangeInputs() {
  const html = read('options.html');
  const inputs = {};
  for (const m of html.matchAll(/<input[^>]*type="range"[^>]*>/g)) {
    const tag = m[0];
    const id = /id="([^"]+)"/.exec(tag);
    const min = /min="([^"]+)"/.exec(tag);
    const max = /max="([^"]+)"/.exec(tag);
    if (!id) continue;
    inputs[id[1]] = {
      min: min === null ? null : Number(min[1]),
      max: max === null ? null : Number(max[1])
    };
  }
  return inputs;
}

const RANGES = enforcedRanges();
const INPUTS = rangeInputs();
const ENFORCED = Object.keys(RANGES).filter((k) => Object.prototype.hasOwnProperty.call(INPUTS, k));

describe('RT-SLIDERANGE control: both parses are real', () => {
  test('the enforced table parses non-empty', () => {
    expect(Object.keys(RANGES).length).toBeGreaterThanOrEqual(3);
    expect(RANGES.concurrentDownloads).toEqual({ min: 1, max: 8 });
  });

  test('the slider parse finds every range input in options.html', () => {
    const declared = (read('options.html').match(/type="range"/g) || []).length;
    expect(declared).toBeGreaterThanOrEqual(5);
    expect(Object.keys(INPUTS).length).toBe(declared);
  });

  test('every enforced key is actually rendered as a slider', () => {
    // If this fails, a key was added to NUMERIC_SETTING_RANGES with no control,
    // or a control was renamed — either way the invariant below stops covering it.
    expect(ENFORCED.length).toBe(Object.keys(RANGES).length);
  });
});

describe('RT-SLIDERANGE invariant: sliders sit inside the enforced range', () => {
  test.each(ENFORCED)('%s stays within the engine clamp', (key) => {
    const range = RANGES[key];
    const input = INPUTS[key];
    if (range.min !== undefined) {
      expect(input.min).not.toBeNull();
      expect(input.min).toBeGreaterThanOrEqual(range.min);
    }
    if (range.max !== undefined) {
      expect(input.max).not.toBeNull();
      expect(input.max).toBeLessThanOrEqual(
        range.max,
        `${key}: slider offers ${input.max} but the engine clamps at ${range.max} (coerceNumericSetting)`
      );
    }
  });
});
