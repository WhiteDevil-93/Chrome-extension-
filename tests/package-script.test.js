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
  // popup.js fetches this marker on every open; a pack that omits it 404s in
  // the console of every popup.
  expect(source).toContain("'tor-build.json'");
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

test('a private pem derives the id from its public half, not the PKCS#8 bytes', () => {
  // The field failure: a pem that matches manifest.key perfectly was rejected
  // by the CRX gate because the gate hashed the private-key file bytes.
  // Same shell-out shape as the id test above: .mjs needs a real module run.
  const script = `
    import { generateKeyPairSync } from 'node:crypto';
    import { extensionIdFromKey, extensionIdFromPem } from ${JSON.stringify(`file:///${path.join(ROOT, 'scripts', 'package.mjs').replace(/\\/g, '/')}`)};
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
    const pubB64 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const want = extensionIdFromKey(pubB64);
    if (extensionIdFromPem(privPem) !== want) { console.error('private pem mismatch'); process.exit(1); }
    if (extensionIdFromPem(pubPem) !== want) { console.error('public pem mismatch'); process.exit(1); }
    console.log('ok');`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  expect(out.trim()).toBe('ok');
});

test('every manifest content-script path is in the runtime copy list', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const needed = new Set(
    (manifest.content_scripts ?? []).flatMap((c) => c.js ?? []).filter((f) => f.startsWith('lib/'))
  );
  for (const file of needed) {
    expect(source).toContain(`'${file}'`);
  }
});
