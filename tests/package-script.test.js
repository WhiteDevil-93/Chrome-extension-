'use strict';

// The pack script refuses dirty trees and signs with a persistent key. Its
// extension-id derivation must match Chrome's (SHA-256 of the manifest key,
// first 16 bytes, nibbles mapped 0-f -> a-p) or the registration script would
// name an id Chrome never assigns.

const { execFileSync } = require('node:child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(ROOT, 'scripts', 'package.mjs'), 'utf8');

test('a dirty tree is reported and refused', () => {
  expect(source).toContain("git(['status', '--porcelain'])");
  expect(source).toContain('dirty=yes');
  expect(source).toContain('process.exit(1)');
});

test('--allow-dirty is the local-development opt-out', () => {
  expect(source).toContain("process.argv.includes('--allow-dirty')");
  expect(source).toContain('dirty && !allowDirty');
});

test('the pack uses Chrome and stages only the runtime list', () => {
  expect(source).toContain('--pack-extension=');
  expect(source).toContain("'sidepanel.html'");
  expect(source).toContain("COPY_DIRS = ['icons']");
  expect(source).toContain('register-host.cmd');
});

test('the extension id matches the manifest key (known id from the live profile)', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const out = execFileSync(process.execPath, ['--input-type=module', '-e',
    `import {extensionIdFromKey} from ${JSON.stringify(`file:///${path.join(ROOT, 'scripts', 'package.mjs').replace(/\\/g, '/')}`)};\n` +
    `console.log(extensionIdFromKey(${JSON.stringify(manifest.key)}));`
  ], { encoding: 'utf8' }).trim();
  // The id the hub config already pairs with.
  expect(out).toBe('gofecpmebnbiioellhdpnfggeedmobgg');
});
