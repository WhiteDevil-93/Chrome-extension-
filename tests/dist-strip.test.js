'use strict';

// The shipped background.js is comment-stripped at build time (the source
// keeps every M-### receipt). These pins hold the strip's contract against the
// committed dist: it must be meaningfully smaller, it must compile, and its
// AST must be identical to the source's modulo comments and positions — the
// same equivalence gate the packers run, re-checked here so a hand-edited or
// stale dist cannot sneak past.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

describe('dist background.js comment strip', () => {
  const sourcePath = path.join(ROOT, 'background.js');
  const distPath = path.join(ROOT, 'dist', 'firefox', 'background.js');

  test('the shipped bundle exists and is meaningfully smaller than the source', () => {
    expect(fs.existsSync(distPath)).toBe(true);
    const source = fs.readFileSync(sourcePath, 'utf8');
    const dist = fs.readFileSync(distPath, 'utf8');
    expect(dist.length).toBeLessThan(source.length * 0.85);
  });

  test('comment bytes are gone but the runtime gate survives', () => {
    const dist = fs.readFileSync(distPath, 'utf8');
    expect(dist).not.toContain('// >>>'); // sentinel comments stripped
    expect(dist).toContain('initialize()'); // the self-gate is code, not comment
    expect(dist).toContain('com.ablierated.media_downloader');
  });

  test('the stripped bundle compiles', () => {
    const dist = fs.readFileSync(distPath, 'utf8');
    expect(() => new vm.Script(dist, { filename: 'dist-background.js' })).not.toThrow();
  });

  test('the stripped bundle has no trailing horizontal whitespace', () => {
    const dist = fs.readFileSync(distPath, 'utf8');
    expect(dist).not.toMatch(/[ \t]+$/gm);
  });

  test('its AST matches the source AST modulo comments and positions', async () => {
    // @babel/parser is jest's own dependency; if this ever fails to resolve,
    // the strip gate in the packers is unverified too — fail loudly.
    const parser = require('@babel/parser');
    const source = fs.readFileSync(sourcePath, 'utf8');
    const dist = fs.readFileSync(distPath, 'utf8');

    const DROP = new Set(['start', 'end', 'loc', 'range', 'comments',
      'leadingComments', 'trailingComments', 'innerComments', 'extra', 'tokens']);
    const stringify = (ast) => JSON.stringify(ast, (key, value) => (
      DROP.has(key) ? undefined : value
    ));

    const options = { sourceType: 'unambiguous', errorRecovery: false };
    const sa = stringify(parser.parse(source, options));
    const sb = stringify(parser.parse(dist, options));
    expect(sb).toBe(sa);
  });
});