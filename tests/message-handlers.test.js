'use strict';

// MESSAGE_HANDLERS replaced the onMessage switch as the worker's action
// router. The switch's contract was enforced by tests reading `case '...'`
// labels off background.js; the table keeps the same contract in a new shape,
// and two edges no literal scan sees: the sidepanel forwards actions through
// a `send(action, payload)` helper, and a table typo (duplicate key, handler
// name that no module defines) fails silently at runtime — the action either
// never dispatches or throws inside the listener. This test parses the table
// and pins both the table's integrity and the sidepanel edge.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');

const bgSource = read('background.js');
const sidepanelSource = read('sidepanel.js');

const tableMatch = bgSource.match(/const MESSAGE_HANDLERS = \{([\s\S]*?)\n\};/);
const tableBody = tableMatch ? tableMatch[1] : '';

// Every `'action': handleName,` row of the table.
const rows = [...tableBody.matchAll(/'([a-zA-Z][a-zA-Z0-9-]*)':\s*(handleMsg[A-Za-z0-9_]+),/g)]
  .map((m) => ({ action: m[1], handler: m[2] }));

const handlerFiles = fs.readdirSync(path.join(ROOT, 'lib'))
  .filter((name) => /^msg-.*\.js$/.test(name))
  .map((name) => read(path.join('lib', name)));

const definesHandler = (name) =>
  handlerFiles.some((source) => new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).test(source));

describe('the dispatch table is intact', () => {
  test('the table exists and is large enough to be the real router', () => {
    expect(rows.length).toBeGreaterThan(60);
  });

  test('no action key appears twice — a duplicate silently shadows its twin', () => {
    const seen = new Set();
    const dupes = rows.map((r) => r.action).filter((action) => seen.has(action) || !seen.add(action));
    expect(dupes).toEqual([]);
  });

  test('every handler name is defined by a lib/msg-*.js module', () => {
    const missing = rows.filter((r) => !definesHandler(r.handler)).map((r) => `${r.action} -> ${r.handler}`);
    expect(missing).toEqual([]);
  });

  test('the listener looks actions up in the table and answers the unknown by name', () => {
    expect(bgSource).toContain('MESSAGE_HANDLERS[request.action]');
    expect(bgSource).toContain('Unknown action: ${request.action}');
  });
});

describe('the sidepanel edge', () => {
  // sidepanel.js sends through `send(action, payload)` and `add(label, action)`,
  // so its actions are literals one level up from the call — spelled out here
  // because the variable forwarder hides them from every other scan.
  const sidepanelSent = new Set([
    ...[...sidepanelSource.matchAll(/\bsend\('([a-zA-Z][a-zA-Z0-9-]*)'/g)].map((m) => m[1]),
    ...[...sidepanelSource.matchAll(/\badd\('[^']*',\s*'([a-zA-Z][a-zA-Z0-9-]*)'\)/g)].map((m) => m[1])
  ]);

  test('the sidepanel sends a meaningful set of actions', () => {
    expect(sidepanelSent.size).toBeGreaterThanOrEqual(8);
  });

  test('every sidepanel action is a table key', () => {
    const keys = new Set(rows.map((r) => r.action));
    const orphan = [...sidepanelSent].filter((action) => !keys.has(action));
    expect(orphan).toEqual([]);
  });
});