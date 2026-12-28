// Generates dist/firefox/ - a Gecko (Firefox / Tor Browser) build of the extension.
//
// The root manifest.json stays the Chrome source of truth. This script only applies the
// Gecko deltas, so the two targets cannot drift apart. Run: node tor/build.mjs

import { readFile, writeFile, mkdir, cp, rm, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packXpi } from './xpi.mjs';
import { MODULES } from '../scripts/build-background.mjs';
import { stripJsComments, astEquivalent } from '../scripts/strip-comments.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'dist', 'firefox');

// Files the extension needs at runtime. Kept explicit so the build cannot
// accidentally ship node_modules or the existing status/notes markdown.
const COPY = [
  'background.js',
  'content.js',
  'dialog-stub.js',
  'popup.html',
  'popup.js',
  'popup.css',
  'options.html',
  'options.js',
  'options.css',
  // popup.html loads these as plain scripts; the rest are inlined into
  // background.js and have no runtime file of their own.
  'lib/drop-classes.js',
  'lib/browser-shim.js',
  'lib/host-normalizer.js',
  'lib/media-kinds.js',
  'hub/hub/media-kinds.json',
  // The offscreen-document merge lane. Gecko builds ship no chrome.offscreen
  // and never open it; the files ride along so the two targets stay identical.
  'offscreen-merge.html',
  'offscreen-merge.js'
];
const COPY_DIRS = ['icons'];
const KNOWN_RULESETS = [
  { file: 'ads.json', enabled: false },
  { file: 'tracking.json', enabled: false },
  { file: 'pmvhaven.json', enabled: true }
];

// One discovery feeds the manifest, copied files and digest. Known rules keep
// their historical order/state; a new ruleset is present but disabled by default.
export async function rulesetFiles(rootDir = root) {
  const files = (await readdir(path.join(rootDir, 'rules')))
    .filter((name) => name.endsWith('.json'))
    .sort();
  for (const known of KNOWN_RULESETS) {
    if (!files.includes(known.file)) throw new Error(`missing source file: rules/${known.file}`);
  }
  const known = KNOWN_RULESETS.map((entry) => ({ ...entry }));
  const extra = files
    .filter((file) => !KNOWN_RULESETS.some((entry) => entry.file === file))
    .map((file) => ({ file, enabled: false }));
  return [...known, ...extra];
}

// Notes for anyone who opens the generated manifest.
const GECKO_DELTAS = [
  'background.service_worker -> background.scripts (Gecko uses an event page)',
  'kept permission: nativeMessaging (yt-dlp host, routed through Tor SOCKS)',
  'dropped permission: identity (cloud uploads are refused in this build)',
  'dropped permission: downloads.ui (Chrome-only; Gecko answers absolutePath without it)',
  'dropped permissions: offscreen and sidePanel (Chrome-only; Gecko warns and drops)',
  'dropped fields: key, oauth2 and side_panel (Chrome Web Store identity, OAuth, Chrome UI)',
  'added declarative_net_request rulesets (Gecko has no dynamic DNR rules)'
];



function toFirefoxManifest(chromeManifest, addonVersion, rulesets) {
  const m = JSON.parse(JSON.stringify(chromeManifest));

  if (m.background && m.background.service_worker) {
    m.background = { scripts: [m.background.service_worker] };
  }

  m.permissions = (m.permissions || []).filter((p) =>
    !['identity', 'declarativeNetRequestWithHostAccess', 'downloads.ui', 'offscreen', 'sidePanel'].includes(p)
  );

  delete m.key;
  delete m.oauth2;
  // The side panel is Chrome-only UI; Gecko ignores the key and warns about it.
  delete m.side_panel;

  m.browser_specific_settings = {
    gecko: {
      id: 'ablierated-media-downloader@ablierated',
      strict_min_version: '140.0'
      // M-60: the attestation used to pre-answer ["none"] while the build holds
      // cookies, webRequest, nativeMessaging and <all_urls> — a false claim on
      // the face of the manifest. The attestation is a listing-time decision
      // about what the add-on author collects; a self-hosted build states
      // nothing here and lets the listing prompt answer truthfully.
    }
  };

  m.declarative_net_request = {
    rule_resources: rulesets.map(({ file, enabled }) => ({
      id: path.basename(file, '.json'),
      enabled,
      path: `rules/${file}`
    }))
  };

  m.version = addonVersion;
  return m;
}

// Digest of every source file the build consumes. Written into the build so a
// dist that no longer matches the tree is detectable instead of silent. The
// module files come from the build script's own MODULES list, so the digest
// cannot drift away from what the build actually inlines.
async function moduleFiles() {
  // M-144: imported from the build script, not regex-scraped from its source:
  // a syntax change in the list used to return an empty array and narrow the
  // digest silently.
  return MODULES.map((m) => m.file);
}
const DIGEST_INPUTS_STATIC = [
  'manifest.json',
  'package.json',
  'adapters.json',
  ...COPY,
  ...COPY_DIRS.flatMap((dir) => ['icon16.png', 'icon48.png', 'icon128.png'].map((name) => `${dir}/${name}`))
];

export async function sourceDigest(rootDir) {
  const rulesets = await rulesetFiles(rootDir);
  const DIGEST_INPUTS = [
    ...DIGEST_INPUTS_STATIC,
    ...(await moduleFiles()),
    ...rulesets.map(({ file }) => `rules/${file}`)
  ];
  const hash = createHash('sha256');
  for (const rel of [...new Set(DIGEST_INPUTS)].sort()) {
    hash.update(rel);
    hash.update('\0');
    // Normalize CRLF to LF in text files so a Windows checkout and a Linux
    // checkout of the same commit digest identically (autocrlf differs).
    const bytes = await readFile(path.join(rootDir, rel));
    if (/\.(?:js|json|html|css|mjs)$/.test(rel)) {
      hash.update(bytes.toString('utf8').replace(/\r\n/g, '\n'));
    } else {
      hash.update(bytes);
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}

// Windows makes a file that another process still holds (an antivirus scan, an
// Explorer preview, a browser installing it) *delete-pending*: it cannot be
// unlinked, opened or overwritten until that handle closes, so the failure is
// EPERM rather than a busy retry. Give the holder a moment, then report what is
// actually blocking the build instead of a bare EPERM.
async function removeIfLocked(target, attempts = 6) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await rm(target, { force: true });
      return;
    } catch (error) {
      const locked = ['EPERM', 'EBUSY', 'EACCES'].includes(error.code);
      if (!locked || attempt === attempts) {
        throw new Error(locked
          ? `${error.code}: ${path.relative(root, target)} is held open by another process - close whatever has dist/ open and rebuild`
          : error.message);
      }
      await new Promise(resolve => setTimeout(resolve, 250 * attempt));
    }
  }
}

async function main() {
  const chromeManifest = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'));
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

  // Gecko temporary installs ignore signatures, but the version still has to be
  // a plain dotted quad - keep package.json in step with manifest.json.
  const addonVersion = chromeManifest.version || pkg.version;
  const rulesets = await rulesetFiles();

  await rm(outDir, { recursive: true, force: true });
  await mkdir(path.join(outDir, 'rules'), { recursive: true });

  for (const file of COPY) {
    const src = path.join(root, file);
    if (!existsSync(src)) {
      throw new Error(`missing source file: ${file}`);
    }
    if (file === 'background.js') {
      // The shipped bundle loses its comment bytes (the source keeps them);
      // the AST equivalence gate below fails the build rather than ship a
      // strip that changed anything but comments.
      const text = await readFile(src, 'utf8');
      const stripped = stripJsComments(text);
      const eq = await astEquivalent(text, stripped);
      if (!eq.ok) {
        throw new Error(`background.js comment strip rejected: ${eq.reason}`);
      }
      await writeFile(path.join(outDir, file), stripped);
      continue;
    }
    await cp(src, path.join(outDir, file));
  }

  for (const dir of COPY_DIRS) {
    const src = path.join(root, dir);
    if (!existsSync(src)) {
      throw new Error(`missing source directory: ${dir}`);
    }
    await cp(src, path.join(outDir, dir), { recursive: true });
  }

  for (const { file: ruleset } of rulesets) {
    await cp(
      path.join(root, 'rules', ruleset),
      path.join(outDir, 'rules', ruleset)
    );
  }

  // Phase 2 of docs/VDH-PARITY-PLAN.md: the adapter knowledge base ships
  // with the extension; the chrome build reads it from the repo root (the
  // unpacked extension directory), so only the firefox outDir needs a copy.
  await cp(path.join(root, 'adapters.json'), path.join(outDir, 'adapters.json'));

  await writeFile(
    path.join(outDir, 'manifest.json'),
    JSON.stringify(toFirefoxManifest(chromeManifest, addonVersion, rulesets), null, 2) + '\n'
  );

  // Runtime marker: background.js/popup.js only look for the presence of this file.
  await writeFile(
    path.join(outDir, 'tor-build.json'),
    JSON.stringify({ torBuild: true, version: addonVersion, deltas: GECKO_DELTAS }, null, 2) + '\n'
  );

  // One installable, a .zip: about:addons installs it directly, and the extension is
  // never signed, so a second .xpi copy of identical bytes was only ever redundancy.
  // Remove first: overwriting a file a browser or scanner still holds open fails on Windows.
  // A .xpi left over from the pre-rename build breaks the consistency contract too, so
  // drop it here rather than trusting every checkout to have cleaned it up by hand.
  const zipPath = path.join(root, 'dist', 'ablierated-media-downloader-tor.zip');
  const xpiPath = path.join(root, 'dist', 'ablierated-media-downloader-tor.xpi');
  await removeIfLocked(xpiPath);
  await removeIfLocked(zipPath);

  const { entryCount } = packXpi(outDir, zipPath);

  // Recorded after packing so the stamp cannot describe a tree that was never
  // written. dist/ carries this file; tests/build-consistency.test.js re-derives
  // the digest from source and fails when they disagree.
  await writeFile(
    path.join(root, 'dist', 'BUILD_INFO.json'),
    JSON.stringify({
      version: addonVersion,
      builtAt: new Date().toISOString(),
      sourceDigest: await sourceDigest(root)
    }, null, 2) + '\n'
  );

  console.log(`Built Gecko/Tor target -> ${path.relative(root, outDir)}`);
  console.log(`Packaged installable ZIP -> ${path.relative(root, zipPath)} (${entryCount} entries)`);
  console.log(`  version: ${addonVersion}`);
  for (const d of GECKO_DELTAS) {
    console.log(`  - ${d}`);
  }
}

// Run only as a script: the consistency test imports sourceDigest() and must not
// trigger a rebuild on import.
const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  main().catch((error) => {
    console.error('build failed:', error.message);
    process.exit(1);
  });
}
