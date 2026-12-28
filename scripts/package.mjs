#!/usr/bin/env node
// One-command packed build: refuses a dirty tree, stages only runtime files,
// signs a CRX with a persistent key, and emits the native-host registration
// script for the resulting extension id.
//
// Load order is fixed: register the host FIRST, then load/install the packed
// extension. The host manifest names the extension id, and Chrome only spawns
// the host for an id that matches.
//
// Usage:
//   node scripts/package.mjs [--key <pem path>] [--allow-dirty] [--stage-only]
//
// --stage-only writes dist/pack/extension and stops: the dev browsers load
// that folder (never the repo root), so the keys/ pems and tool dumps beside
// the source cannot ride into an unpacked extension.
//
// The key defaults to keys/extension-key.pem and is created on first run.
// keys/extension-key.pem is gitignored; keep the key to keep one stable id.
// The key never lives inside the staged folder, so a CRX cannot carry it.

import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripJsComments, astEquivalent } from './strip-comments.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STAGE = path.join(ROOT, 'dist', 'pack', 'extension');
const PEM = path.join(ROOT, 'keys', 'extension-key.pem');
const CRX = path.join(ROOT, 'dist', 'ablierated-media-downloader.crx');

// Runtime files only — same list the Firefox build stages, plus the Chrome-only
// surfaces. Explicit so node_modules and notes can never ride along.
const COPY = [
  'manifest.json',
  'background.js',
  'content.js',
  'dialog-stub.js',
  'popup.html',
  'popup.js',
  'popup.css',
  'options.html',
  'options.js',
  'options.css',
  'sidepanel.html',
  'sidepanel.js',
  'sidepanel.css',
  // popup.js probes for this marker to detect a Tor build; without it the
  // Chromium pack logs a console 404 on every popup open.
  'tor-build.json',
  'lib/drop-classes.js',
  'lib/browser-shim.js',
  'lib/host-normalizer.js',
  'lib/media-kinds.js',
  'hub/hub/media-kinds.json',
  // The blob-URL factory the service worker's merge downloads run through
  // (a Chrome MV3 service worker has no URL.createObjectURL).
  'offscreen-merge.html',
  'offscreen-merge.js'
];
const COPY_DIRS = ['icons'];

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
].filter(Boolean);

function fail(message) {
  console.error(message);
  process.exit(1);
}

function git(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
}

// Chrome derives an extension id from the manifest public key: SHA-256 of the
// DER SPKI, first 16 bytes, hex nibbles mapped 0-f -> a-p.
export function extensionIdFromKey(base64Key) {
  const der = Buffer.from(base64Key, 'base64');
  const digest = createHash('sha256').update(der).digest().subarray(0, 16);
  let id = '';
  for (const byte of digest) {
    id += String.fromCharCode(97 + (byte >> 4));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

// The id lives in the PUBLIC half of the key. A pem on disk is the private key
// (--pack-extension-key's input); feeding its PKCS#8 bytes to
// extensionIdFromKey hashes the wrong DER and derives a phantom id, so the
// CRX gate then rejects a pem that matches manifest.key perfectly. Export the
// SPKI first and derive from that.
export function extensionIdFromPem(pemText) {
  const text = String(pemText || '');
  if (/BEGIN PUBLIC KEY/.test(text)) {
    // Strip the armor: the header's letters are valid base64 alphabet and
    // would otherwise ride into the hash as data.
    const body = text.split(/\n/).filter((l) => !l.startsWith('-')).join('');
    return extensionIdFromKey(body);
  }
  if (/BEGIN (RSA )?PRIVATE KEY/.test(text)) {
    const spki = createPublicKey(createPrivateKey(text))
      .export({ type: 'spki', format: 'der' })
      .toString('base64');
    return extensionIdFromKey(spki);
  }
  // Not a pem shape at all: treat it as manifest-style base64, as before.
  return extensionIdFromKey(text);
}

// Stages one runtime file. background.js is comment-stripped for shipping
// (the source keeps every M-### receipt), behind the same AST equivalence
// gate tor/build.mjs uses — a strip that changed anything but comments fails
// the pack instead of shipping.
async function stageFile(rel) {
  fs.mkdirSync(path.dirname(path.join(STAGE, rel)), { recursive: true });
  if (rel === 'background.js') {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const stripped = stripJsComments(text);
    const eq = await astEquivalent(text, stripped);
    if (!eq.ok) {
      fail(`background.js comment strip rejected: ${eq.reason}`);
    }
    fs.writeFileSync(path.join(STAGE, rel), stripped);
    return;
  }
  fs.copyFileSync(path.join(ROOT, rel), path.join(STAGE, rel));
}

// The unpacked artifact: the staged folder, zipped for distribution and loaded
// with chrome://extensions → Load unpacked. The id is manifest.key's either
// way, so the registrar script is the same one the CRX path writes.
async function stageAndZip(extensionId) {
  fs.rmSync(STAGE, { recursive: true, force: true });
  fs.mkdirSync(STAGE, { recursive: true });
  for (const rel of COPY) {
    await stageFile(rel);
  }
  for (const dir of COPY_DIRS) {
    fs.cpSync(path.join(ROOT, dir), path.join(STAGE, dir), { recursive: true });
  }
  for (const entry of fs.readdirSync(STAGE)) {
    if (entry.endsWith('.pem')) {
      fail(`staged key material would ride in the zip: ${entry}`);
    }
  }
  const zip = path.join(ROOT, 'dist', 'ablierated-media-downloader-unpacked.zip');
  fs.mkdirSync(path.dirname(zip), { recursive: true });
  fs.rmSync(zip, { force: true });
  execFileSync('powershell', ['-NoProfile', '-Command',
    `Compress-Archive -Path '${STAGE.replace(/'/g, "''")}\\*' -DestinationPath '${zip}' -Force`],
  { stdio: 'inherit' });
  writeRegisterScript(extensionId);
  console.log('');
  console.log('Packed (unpacked zip; no private half of manifest.key on disk).');
  console.log(`  zip:   ${zip}`);
  console.log(`  id:    ${extensionId}`);
  console.log(`  register: ${path.join(ROOT, 'dist', 'register-host.cmd')}`);
  console.log('');
  console.log('Load order: run register-host.cmd FIRST, then unpack the zip and');
  console.log('Load unpacked from chrome://extensions. Supply the private half of');
  console.log('manifest.key beside it and the CRX path revives on the next pack.');
  console.log('');
}

function writeRegisterScript(extensionId) {
  const registerScript = path.join(ROOT, 'dist', 'register-host.cmd');
  fs.writeFileSync(registerScript,
    '@echo off\r\n' +
    'rem Registers the Ablierated native host for this extension id, then load the build.\r\n' +
    'rem\r\n' +
    'rem Host confinement grants (operator-side, read once at host start):\r\n' +
    'rem   ABLIERATED_HOST_EXTRA_ROOTS    additional roots, same delimiter as ABLIERATED_HOST_ROOTS\r\n' +
    'rem   ABLIERATED_HOST_ALLOW_OUTSIDE=1   blunt grant: any absolute path is accepted\r\n' +
    'rem Set them as user environment variables before the host starts (the desktop\r\n' +
    'rem app\'s tray has a Host grants... action). The sender\'s allowOutside message\r\n' +
    'rem flag is inert; confinePath ignores it.\r\n' +
    `powershell -ExecutionPolicy Bypass -File "${path.join(ROOT, 'scripts', 'register-native-host.ps1')}" -ExtensionId ${extensionId}\r\n`);
  return registerScript;
}

async function main() {
  const keyArg = process.argv.indexOf('--key');
  const keyPath = keyArg >= 0 && process.argv[keyArg + 1] ? path.resolve(process.argv[keyArg + 1]) : PEM;

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  const extensionId = extensionIdFromKey(manifest.key);

  if (process.argv.includes('--stage-only')) {
    fs.rmSync(STAGE, { recursive: true, force: true });
    fs.mkdirSync(STAGE, { recursive: true });
    for (const rel of COPY) {
      await stageFile(rel);
    }
    for (const dir of COPY_DIRS) {
      fs.cpSync(path.join(ROOT, dir), path.join(STAGE, dir), { recursive: true });
    }
    for (const entry of fs.readdirSync(STAGE)) {
      if (entry.endsWith('.pem')) {
        fail(`staged key material would ride in the unpacked extension: ${entry}`);
      }
    }
    console.log(`staged ${STAGE} (id ${extensionId})`);
    return;
  }

  // Packing a dirty tree refuses by default: the artifact must name a commit.
  // --allow-dirty is the local-development opt-out. Staging above is exempt:
  // it is the dev loop's own copy, not a distributable.
  const allowDirty = process.argv.includes('--allow-dirty');
  const dirty = git(['status', '--porcelain']);
  if (dirty && !allowDirty) {
    console.error('dirty=yes — refusing to pack. Uncommitted paths:');
    console.error(dirty);
    console.error('Commit or stash first, or pass --allow-dirty for a local build.');
    process.exit(1);
  }
  console.log(`world=${git(['rev-parse', '--short', 'HEAD'])} dirty=${dirty ? 'yes (--allow-dirty)' : 'no'}`);

  // §9 gate 1, resolved by retirement: the id source is manifest.json's key and
  // nothing else. A CRX can only be signed with the private half of that key;
  // when no such half exists on disk, the consistently-signed CRX is not
  // producible and packing one with a generated key recreates the very fork
  // this gate found. So: no pem (or a matching pem) → stage and zip for
  // Load-unpacked; a pem whose public half matches → the CRX path below.
  const signingId = fs.existsSync(keyPath)
    ? extensionIdFromPem(fs.readFileSync(keyPath, 'utf8'))
    : null;
  if (signingId && signingId !== extensionId) {
    fail(`manifest.key derives ${extensionId} but ${keyPath} derives ${signingId}; ` +
      'the CRX id and the registrar would disagree. Supply the private half of '
      + 'manifest.key, or delete the pem and pack the unpacked zip.');
  }
  if (!signingId) {
    await stageAndZip(extensionId);
    return;
  }

  const chrome = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));
  if (!chrome) {
    fail('Chrome not found. Set CHROME_PATH or install Chrome for --pack-extension.');
  }

  fs.rmSync(STAGE, { recursive: true, force: true });
  fs.mkdirSync(STAGE, { recursive: true });
  for (const rel of COPY) {
    await stageFile(rel);
  }
  for (const dir of COPY_DIRS) {
    fs.cpSync(path.join(ROOT, dir), path.join(STAGE, dir), { recursive: true });
  }
  // M-57: a live assertion in place of the dead sweep (rmSync made the old
  // existsSync guard always false): nothing key-shaped rides in the CRX.
  for (const entry of fs.readdirSync(STAGE)) {
    if (entry.endsWith('.pem')) {
      fail(`staged key material would ride in the CRX: ${entry}`);
    }
  }

  // A throwaway profile keeps a running Chrome from absorbing the pack flags
  // (a live default instance answers and never writes the CRX).
  const args = [`--pack-extension=${STAGE}`, '--no-message-box',
    `--user-data-dir=${path.join(ROOT, 'dist', 'pack', 'profile')}`];
  if (fs.existsSync(keyPath)) {
    args.push(`--pack-extension-key=${keyPath}`);
  }
  const producedCrx = `${STAGE}.crx`;
  const producedPem = `${STAGE}.pem`;
  fs.rmSync(producedCrx, { force: true });
  execFileSync(chrome, args, { stdio: 'inherit' });

  // Chrome's launcher can return before the writer finishes on Windows; wait
  // for the artifact instead of checking once.
  const deadline = Date.now() + 20000;
  while (!fs.existsSync(producedCrx) && Date.now() < deadline) {
    execFileSync(process.execPath, ['-e', 'setTimeout(() => {}, 200)']);
  }
  if (!fs.existsSync(producedCrx)) {
    fail(`packing produced no CRX at ${producedCrx}`);
  }
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  if (fs.existsSync(producedPem)) {
    // First run: Chrome generated the key beside the stage dir; keep it.
    fs.renameSync(producedPem, keyPath);
  }

  // M-57: the registrar writes register-host.cmd from this id, so the signing
  // key and manifest.key must agree or the CRX id never matches the host. The
  // agreement is asserted above, before Chrome runs; by here it holds.
  fs.copyFileSync(producedCrx, CRX);

  const registerScript = writeRegisterScript(extensionId);

  console.log('');
  console.log('Packed.');
  console.log(`  crx:      ${CRX}`);
  console.log(`  key:      ${keyPath}`);
  console.log(`  id:       ${extensionId}`);
  console.log(`  register: ${registerScript}`);
  console.log('');
  console.log('Load order: run register-host.cmd FIRST, then drag the CRX onto chrome://extensions.');
  console.log('The key is the id: keep it, or every rebuild registers as a different extension.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
