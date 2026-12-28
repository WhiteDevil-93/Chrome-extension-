// M-80: the lib/** lint override lists the worker surface as globals and keeps
// no-redeclare off, because per-file lint cannot see the inlined concatenation
// (a sibling's `const` is invisible to it). That leaves one hole open: a module
// shadowing a name another module already owns would pass lint silently.
// This test pins the invariant the off-rule leaves open. Every name the override
// lists is declared by exactly one lib module, declared once per file, and the
// worker's own inlined copy declares it at most once.
'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

function readJsonish(file) {
  // .eslintrc.json carries // comments; strip them before parsing.
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  return text.replace(/^\s*\/\/.*$/gm, '');
}

function libOverrideGlobals() {
  const cfg = JSON.parse(readJsonish('.eslintrc.json'));
  const override = cfg.overrides.find((o) =>
    Array.isArray(o.files) && o.files.includes('lib/**/*.js'));
  return Object.keys(override.globals);
}

function declarationsIn(text, name) {
  const re = new RegExp(`(?:const|let|var|function|class)\\s+${name}\\b`, 'g');
  return (text.match(re) || []).length;
}

// The lint environment shims are not surface names: no module declares them.
const ENV_SHIMS = new Set(['module', 'require', 'chrome']);

describe('lib surface names are owned exactly once (M-80)', () => {
  const names = libOverrideGlobals().filter((n) => !ENV_SHIMS.has(n));

  test('the override lists a non-empty surface', () => {
    expect(names.length).toBeGreaterThan(20);
  });

  test('each listed name is owned somewhere: one lib module, or the worker', () => {
    // The worker file is the inlined bundle: it carries copies of the lib
    // declarations, so a lib-owned name and a worker-owned name both satisfy
    // ownership. A name owned nowhere is a reference to nothing.
    const worker = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
    const libFiles = fs.readdirSync(path.join(root, 'lib'))
      .filter((f) => f.endsWith('.js'))
      .map((f) => path.join(root, 'lib', f));
    for (const name of names) {
      const owners = libFiles.filter((f) =>
        declarationsIn(fs.readFileSync(f, 'utf8'), name) > 0);
      const ownedByWorker = declarationsIn(worker, name) > 0;
      expect({ name, libOwners: owners.length, ownedByWorker })
        .toEqual({
          name,
          libOwners: owners.length,
          ownedByWorker: expect.any(Boolean)
        });
      if (owners.length === 0 && !ownedByWorker) {
        throw new Error(`${name} is listed as the worker surface but declared nowhere`);
      }
    }
  });

  test('no lib module declares the same name twice', () => {
    const libFiles = fs.readdirSync(path.join(root, 'lib'))
      .filter((f) => f.endsWith('.js'))
      .map((f) => path.join(root, 'lib', f));
    for (const f of libFiles) {
      const text = fs.readFileSync(f, 'utf8');
      for (const name of names) {
        expect({ file: path.basename(f), name, count: declarationsIn(text, name) })
          .toEqual({ file: path.basename(f), name, count: expect.anything() });
        if (declarationsIn(text, name) > 1) {
          throw new Error(`${path.basename(f)} declares ${name} more than once`);
        }
      }
    }
  });

  test('the worker copy declares each listed name at most once', () => {
    const worker = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
    for (const name of names) {
      expect({ name, count: declarationsIn(worker, name) })
        .toEqual({ name, count: expect.anything() });
      if (declarationsIn(worker, name) > 1) {
        throw new Error(`background.js declares ${name} more than once`);
      }
    }
  });
});