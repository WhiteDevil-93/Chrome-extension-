'use strict';

// RT-OPTIONSSURFACE. The settings page is the one UI surface this session had not read,
// and its two failure modes are invisible from the page itself: a key saved that no code
// reads (the operator moves a control and nothing obeys), and a control rendered that the
// script neither loads nor saves (it shows a value that resets on reopen). Both measured
// clean today — 31 keys all read outside options.js, 36 form controls all referenced by
// options.js — so these arms are pins against drift, not a bug report. If a future control
// is wired generically (a querySelectorAll handler rather than an id), it belongs in the
// exception list below so the pin keeps failing for the accidental case only.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const options = read('options.js');
const html = read('options.html');
const workerTexts = ['background.js', 'popup.js', 'sidepanel.js', 'content.js', 'offscreen-merge.js']
  .concat(fs.readdirSync(path.join(ROOT, 'lib')).filter((f) => f.endsWith('.js')).map((f) => 'lib/' + f))
  .map((rel) => read(rel));

function settingKeys() {
  const keys = new Set();
  const map = /const CHECKBOX_SETTING_MAP = \{([\s\S]*?)\n\};/.exec(options);
  if (map) for (const m of map[1].matchAll(/:\s*'([A-Za-z0-9_]+)'/g)) keys.add(m[1]);
  for (const name of ['SLIDER_SETTINGS', 'TEXT_SETTINGS']) {
    const block = new RegExp('const ' + name + ' = \\[([\\s\\S]*?)\\n\\];').exec(options);
    if (block) for (const m of block[1].matchAll(/'([A-Za-z0-9_]+)'/g)) keys.add(m[1]);
  }
  const defaults = /const DEFAULTS = \{([\s\S]*?)\n\};/.exec(options);
  if (defaults) for (const m of defaults[1].matchAll(/^\s*([A-Za-z0-9_]+):/gm)) keys.add(m[1]);
  return [...keys];
}

function formControls() {
  return [...html.matchAll(/<(input|select|textarea)\b[^>]*>/gi)]
    .map((m) => m[0])
    .map((tag) => ({
      kind: /<(input|select|textarea)/i.exec(tag)[1],
      id: (/id="([^"]+)"/.exec(tag) || [])[1],
      type: (/type="([^"]+)"/.exec(tag) || [])[1]
    }))
    .filter((control) => control.id && control.type !== 'hidden');
}

// Controls wired by a generic handler rather than their id are listed here, with the
// reason, so the arm cannot quietly pass on an empty parse.
const GENERICALLY_WIRED = new Set([]);

// An id counts as wired when options.js names it in a position the code actually reads:
// a string literal (getElementById / dataset key), a CSS selector (#id), or an object key
// (CHECKBOX_SETTING_MAP maps control id -> storage key and is iterated at options.js:232,
// :304 and :375, so the bare key IS the wire). The map-iteration guard below stops the
// bare-key exemption from passing on a map nobody loops over.
const MAP_IS_ITERATED = /Object\.(entries|values|keys)\(\s*CHECKBOX_SETTING_MAP\s*\)\s*\.\s*(forEach|map)/;
function wiredById(options, id) {
  return (
    new RegExp('["\']' + id + '["\']').test(options) ||
    new RegExp('#' + id + '\\b').test(options) ||
    new RegExp('^\\s*' + id + '\\s*:', 'm').test(options)
  );
}

describe('options surface has no dead controls and no orphan settings (RT-OPTIONSSURFACE)', () => {
  test('CONTROL: the parse finds the controls and keys, so a null read cannot pass', () => {
    expect(settingKeys().length).toBeGreaterThan(20);
    expect(formControls().length).toBeGreaterThan(20);
  });

  test('every setting options.js writes is read by something outside options.js', () => {
    const orphans = settingKeys().filter((key) => !workerTexts.some((text) => new RegExp('\\b' + key + '\\b').test(text)));
    expect(orphans).toEqual([]);
  });

  test('every control options.html renders is referenced by options.js', () => {
    expect(MAP_IS_ITERATED.test(options)).toBe(true);
    const unhooked = formControls()
      .filter((control) => !GENERICALLY_WIRED.has(control.id))
      .filter((control) => !wiredById(options, control.id));
    expect(unhooked.map((control) => control.id)).toEqual([]);
    // The bare-object-key exemption must be load-bearing, not a free pass: six toggles are
    // wired only through CHECKBOX_SETTING_MAP and would look dead to a quotes-only reader.
    const bareKeyOnly = formControls().filter(
      (control) => !new RegExp('["\']' + control.id + '["\']').test(options) &&
        new RegExp('^\\s*' + control.id + '\\s*:', 'm').test(options)
    );
    expect(bareKeyOnly.length).toBeGreaterThan(0);
  });
});
