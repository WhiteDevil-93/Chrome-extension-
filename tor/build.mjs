// Generates dist/firefox/ - a Gecko (Firefox / Tor Browser) build of the extension.
//
// The root manifest.json stays the Chrome source of truth. This script only applies the
// Gecko deltas, so the two targets cannot drift apart. Run: node tor/build.mjs

import { readFile, writeFile, mkdir, cp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packXpi } from './xpi.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'dist', 'firefox');

// Files the extension needs at runtime. Kept explicit so the build cannot
// accidentally ship node_modules or the existing status/notes markdown.
const COPY = [
  'background.js',
  'content.js',
  'popup.html',
  'popup.js',
  'popup.css',
  'options.html',
  'options.js',
  'options.css'
];
const COPY_DIRS = ['icons'];

// Notes for anyone who opens the generated manifest.
const GECKO_DELTAS = [
  'background.service_worker -> background.scripts (Gecko uses an event page)',
  'kept permission: nativeMessaging (yt-dlp host, routed through Tor SOCKS)',
  'dropped permission: identity (cloud uploads are refused in this build)',
  'dropped permission: declarativeNetRequestWithHostAccess (Chrome-only)',
  'dropped fields: key and oauth2 (Chrome Web Store identity and OAuth)',
  'added declarative_net_request rulesets (Gecko has no dynamic DNR rules)'
];



function toFirefoxManifest(chromeManifest, addonVersion) {
  const m = JSON.parse(JSON.stringify(chromeManifest));

  if (m.background && m.background.service_worker) {
    m.background = { scripts: [m.background.service_worker] };
  }

  m.permissions = (m.permissions || []).filter((p) =>
    !['identity', 'declarativeNetRequestWithHostAccess'].includes(p)
  );

  delete m.key;
  delete m.oauth2;

  m.browser_specific_settings = {
    gecko: {
      id: 'ablierated-media-downloader@ablierated',
      strict_min_version: '140.0',
      data_collection_permissions: {
        required: ['none']
      }
    }
  };

  m.declarative_net_request = {
    rule_resources: [
      { id: 'ads', enabled: false, path: 'rules/ads.json' },
      { id: 'tracking', enabled: false, path: 'rules/tracking.json' }
    ]
  };

  m.version = addonVersion;
  return m;
}

async function main() {
  const chromeManifest = JSON.parse(await readFile(path.join(root, 'manifest.json'), 'utf8'));
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

  // Gecko temporary installs ignore signatures, but the version still has to be
  // a plain dotted quad - keep package.json in step with manifest.json.
  const addonVersion = chromeManifest.version || pkg.version;

  await rm(outDir, { recursive: true, force: true });
  await mkdir(path.join(outDir, 'rules'), { recursive: true });

  for (const file of COPY) {
    const src = path.join(root, file);
    if (!existsSync(src)) {
      throw new Error(`missing source file: ${file}`);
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

  for (const ruleset of ['ads.json', 'tracking.json']) {
    await cp(
      path.join(root, 'rules', ruleset),
      path.join(outDir, 'rules', ruleset)
    );
  }

  await writeFile(
    path.join(outDir, 'manifest.json'),
    JSON.stringify(toFirefoxManifest(chromeManifest, addonVersion), null, 2) + '\n'
  );

  // Runtime marker: background.js/popup.js only look for the presence of this file.
  await writeFile(
    path.join(outDir, 'tor-build.json'),
    JSON.stringify({ torBuild: true, version: addonVersion, deltas: GECKO_DELTAS }, null, 2) + '\n'
  );

  // about:addons accepts either extension; the .zip matches the packaging form already
  // used for this project's other Tor add-ons. Remove first: overwriting a file that a
  // browser or scanner still holds open fails on Windows.
  const xpiPath = path.join(root, 'dist', 'ablierated-media-downloader-tor.xpi');
  const zipPath = path.join(root, 'dist', 'ablierated-media-downloader-tor.zip');
  for (const p of [xpiPath, zipPath]) {
    await rm(p, { force: true });
  }

  const { entryCount } = packXpi(outDir, xpiPath);
  packXpi(outDir, zipPath);

  console.log(`Built Gecko/Tor target -> ${path.relative(root, outDir)}`);
  console.log(`Packaged installable XPI -> ${path.relative(root, xpiPath)} (${entryCount} entries)`);
  console.log(`Packaged installable ZIP -> ${path.relative(root, zipPath)}`);
  console.log(`  version: ${addonVersion}`);
  for (const d of GECKO_DELTAS) {
    console.log(`  - ${d}`);
  }
}

main().catch((error) => {
  console.error('build failed:', error.message);
  process.exit(1);
});
