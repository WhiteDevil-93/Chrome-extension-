'use strict';

// Packaging contract tests: the Chrome manifest is the single source of truth
// and tor/build.mjs derives the Gecko (Firefox/Tor) manifest + XPI from it.
// These assertions re-derive what the build should have produced and check it
// against dist/firefox, so a stale dist, a version skew or a drifted ruleset
// fails here instead of surprising a user opening about:addons.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(ROOT, ...parts), 'utf8'));

const pkg = readJson('package.json');
const chromeManifest = readJson('manifest.json');
const firefoxDir = path.join(ROOT, 'dist', 'firefox');
const firefoxManifestPath = path.join(firefoxDir, 'manifest.json');

function expectedRulesets() {
  const known = [
    { file: 'ads.json', enabled: false },
    { file: 'tracking.json', enabled: false },
    { file: 'pmvhaven.json', enabled: true }
  ];
  const files = fs.readdirSync(path.join(ROOT, 'rules')).filter((name) => name.endsWith('.json')).sort();
  return [
    ...known,
    ...files.filter((file) => !known.some((entry) => entry.file === file))
      .map((file) => ({ file, enabled: false }))
  ];
}

// Keep in step with tor/build.mjs:toFirefoxManifest — if either side changes
// without the other, these tests are the first to notice.
function toFirefoxManifest(chromeManifest, addonVersion) {
  const m = JSON.parse(JSON.stringify(chromeManifest));

  if (m.background && m.background.service_worker) {
    m.background = { scripts: [m.background.service_worker] };
  }

  m.permissions = (m.permissions || []).filter(
    (p) => !['identity', 'declarativeNetRequestWithHostAccess', 'downloads.ui', 'offscreen', 'sidePanel'].includes(p)
  );

  delete m.key;
  delete m.oauth2;
  delete m.side_panel;

  m.browser_specific_settings = {
    gecko: {
      id: 'ablierated-media-downloader@ablierated',
      // M-60: the attestation is a listing-time decision; a self-hosted build
      // states nothing here. Keep in step with tor/build.mjs.
      strict_min_version: '140.0'
    }
  };

  m.declarative_net_request = {
    rule_resources: expectedRulesets().map(({ file, enabled }) => ({
      id: path.basename(file, '.json'), enabled, path: `rules/${file}`
    }))
  };

  m.version = addonVersion;
  return m;
}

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
  'offscreen-merge.html',
  'offscreen-merge.js',
  'lib/drop-classes.js',
  'lib/browser-shim.js',
  'lib/host-normalizer.js',
  'lib/media-kinds.js',
  'hub/hub/media-kinds.json'
];

describe('version lockstep', () => {
  test('package.json and Chrome manifest carry the same version', () => {
    expect(pkg.version).toBe(chromeManifest.version);
  });

  test('the Gecko build carries that version too', () => {
    expect(fs.existsSync(firefoxManifestPath)).toBe(true);
    const ff = JSON.parse(fs.readFileSync(firefoxManifestPath, 'utf8'));
    expect(ff.version).toBe(pkg.version);
  });
});

describe('Chrome manifest stays the superset', () => {
  test('MV3 service worker with a web-store key', () => {
    expect(chromeManifest.manifest_version).toBe(3);
    expect(typeof chromeManifest.background.service_worker).toBe('string');
    expect(typeof chromeManifest.key).toBe('string');
  });

  test('Chrome-only capabilities are present', () => {
    expect(chromeManifest.permissions).toEqual(expect.arrayContaining(
      ['identity']
    ));
  });

  // absolutePath is only filled in when downloads.ui is granted, and the native
  // host needs that absolute path for remux, mux and GIF conversion: with just
  // "downloads" the host is handed a name relative to the Downloads folder and
  // ffmpeg cannot find its input.
  test('the finished download path is readable by the native host', () => {
    expect(chromeManifest.permissions).toEqual(expect.arrayContaining(
      ['downloads', 'downloads.ui']
    ));
  });

  // Chrome 157's own embedded downloads schema lists download, search, pause, resume,
  // cancel, getFileIcon, open, show, showDefaultFolder, erase, removeFile, acceptDanger and
  // setUiOptions. There is no moveDownload, and "downloads.moveDownload" does not occur
  // anywhere in chrome.dll, so declaring it only earns an "unrecognised permission" error
  // in chrome://extensions. This test stops the move being re-implemented against an API
  // that does not exist: relocating a finished file belongs to native-host/host.js, which
  // is why the host needs the absolute path granted above.
  test('the manifest does not claim a downloads.moveDownload permission', () => {
    expect(chromeManifest.permissions).not.toContain('downloads.moveDownload');
    expect(chromeManifest.permissions).toContain('downloads');
  });

  test('the Gecko build drops the Chrome-only ui permission', () => {
    const ff = JSON.parse(fs.readFileSync(firefoxManifestPath, 'utf8'));
    expect(ff.permissions).not.toContain('downloads.ui');
    expect(ff.permissions).toContain('downloads');
  });

  // The all-tabs scope used to read only the sniffer map, so tabs whose player never
  // started contributed nothing. scrapeAllTabs is the handler that also reads each
  // tab's HTML; if the popup stops calling it, "download all tabs" silently degrades
  // back to "whatever the sniffer happened to catch".
  test('the all-tabs scope calls the scraper, not just the sniffer', () => {
    const popup = fs.readFileSync(path.join(ROOT, 'popup.js'), 'utf8');
    expect(popup).toContain("'scrapeAllTabs'");
    expect(popup).toContain('getAllDetectedMedia');
    const background = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
    expect(background).toMatch(/(case 'scrapeAllTabs':|'scrapeAllTabs':\s*handleMsg[A-Za-z0-9_]+,)/);
  });

  // The popup can be reloaded on its own while an unpacked MV3 service worker keeps
  // running old bytes, so the popup can ask for an action the live router has never
  // seen and the user reads "Unknown action: crawlCardsAcrossTabs". Guard both ends:
  // the router must still register the action, and the popup must still translate the
  // stale-worker error into a reload instruction instead of dumping the raw string.
  test('the scrape button and the router agree on crawlCardsAcrossTabs', () => {
    const popup = fs.readFileSync(path.join(ROOT, 'popup.js'), 'utf8');
    expect(popup).toContain("'crawlCardsAcrossTabs'");
    expect(popup).toMatch(/Unknown action:\\s\*crawlCards/i);
    expect(popup).toMatch(/chrome:\/\/extensions/);
    const background = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
    expect(background).toMatch(/'crawlCardsAcrossTabs':\s*handleMsg[A-Za-z0-9_]+,/);
    expect(background).toMatch(/'crawlCardsLedger':\s*handleMsg[A-Za-z0-9_]+,/);
  });

  test('feed detection runs inside cross-origin frames', () => {
    expect(chromeManifest.content_scripts[0].all_frames).toBe(true);
  });

  // The page-world alert stub is the only thing that keeps the pmvhaven cast
  // dialog from parking the page; an isolated-world stub cannot shadow the
  // page's own alert, and document_end is too late for a player that inits on
  // load.
  test('the cast-dialog stub runs in the page world before the page does', () => {
    const stub = chromeManifest.content_scripts.find((entry) =>
      Array.isArray(entry.js) && entry.js.includes('dialog-stub.js'));
    expect(stub).toBeDefined();
    expect(stub.world).toBe('MAIN');
    expect(stub.run_at).toBe('document_start');
    expect(stub.all_frames).toBe(true);
    // Apex-only would miss www, which is where the site actually serves.
    expect(stub.matches).toEqual(expect.arrayContaining(['*://pmvhaven.com/*', '*://*.pmvhaven.com/*']));
  });

  test('the root tor-build marker reports the Chrome context', () => {
    const marker = readJson('tor-build.json');
    expect(marker.torBuild).toBe(false);
  });
});

describe('dist/firefox reproduces toFirefoxManifest(manifest.json)', () => {
  test('manifest delta applied exactly', () => {
    const ff = JSON.parse(fs.readFileSync(firefoxManifestPath, 'utf8'));
    const addonVersion = chromeManifest.version || pkg.version;
    expect(ff).toEqual(toFirefoxManifest(chromeManifest, addonVersion));
  });

  test('background.scripts replaced service_worker', () => {
    const ff = JSON.parse(fs.readFileSync(firefoxManifestPath, 'utf8'));
    expect(ff.background.service_worker).toBeUndefined();
    expect(ff.background.scripts).toEqual([chromeManifest.background.service_worker]);
  });

  test('runtime payload files all made it into the build', () => {
    for (const file of COPY) {
      expect(fs.existsSync(path.join(firefoxDir, file))).toBe(true);
    }
  });

  test('the tor-build runtime marker ships with torBuild: true', () => {
    const marker = JSON.parse(
      fs.readFileSync(path.join(firefoxDir, 'tor-build.json'), 'utf8')
    );
    expect(marker.torBuild).toBe(true);
    expect(marker.version).toBe(chromeManifest.version);
  });
});

describe('Gecko DNR rulesets', () => {
  test('all rule resources resolve inside the build', () => {
    for (const rel of ['rules/ads.json', 'rules/tracking.json', 'rules/pmvhaven.json']) {
      const file = path.join(firefoxDir, ...rel.split('/'));
      expect(fs.existsSync(file)).toBe(true);
      const rules = JSON.parse(fs.readFileSync(file, 'utf8'));
      const ids = rules.map((rule) => rule.id);
      expect(new Set(ids).size).toBe(rules.length);
      for (const rule of rules) {
        expect(rule.condition.urlFilter).toMatch(/^||[a-z.]+/);
      }
    }
    // ads and tracking are block rulesets
    for (const rel of ['rules/ads.json', 'rules/tracking.json']) {
      const file = path.join(firefoxDir, ...rel.split('/'));
      const rules = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(rules.length).toBe(rel === 'rules/ads.json' ? 16 : 4);
      for (const rule of rules) {
        expect(rule.action.type).toBe('block');
      }
    }
    // pmvhaven is an allow ruleset
    const pmvFile = path.join(firefoxDir, 'rules', 'pmvhaven.json');
    const pmvRules = JSON.parse(fs.readFileSync(pmvFile, 'utf8'));
    expect(pmvRules.length).toBe(3);
    for (const rule of pmvRules) {
      expect(rule.action.type).toBe('allowAllRequests');
      // allowAllRequests is a per-document grant: Firefox drops the whole ruleset
      // (with a console warning) if any other type is listed.
      expect(rule.condition.resourceTypes.slice().sort()).toEqual(['main_frame', 'sub_frame']);
    }
  });

  test('dist rules match the source rules byte-for-byte', () => {
    for (const rel of ['rules/ads.json', 'rules/tracking.json', 'rules/pmvhaven.json']) {
      const src = fs.readFileSync(path.join(ROOT, ...rel.split('/')), 'utf8');
      const built = fs.readFileSync(path.join(firefoxDir, ...rel.split('/')), 'utf8');
      expect(built).toBe(src);
    }
  });
});

describe('icons travel with both trees', () => {
  test('every manifest icon exists at the source and in the build', () => {
    for (const [size, rel] of Object.entries(chromeManifest.icons)) {
      expect(fs.existsSync(path.join(ROOT, rel))).toBe(true);
      expect(fs.existsSync(path.join(firefoxDir, rel))).toBe(true);
      expect(Number(size)).toBeGreaterThan(0);
    }
  });
});

describe('build freshness', () => {
  const infoPath = path.join(ROOT, 'dist', 'BUILD_INFO.json');

  test('the build carries a source digest and a timestamp', () => {
    expect(fs.existsSync(infoPath)).toBe(true);
    const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
    expect(info.sourceDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(Number.isNaN(Date.parse(info.builtAt))).toBe(false);
  });

  test('dist still matches the sources it claims to be built from', () => {
    const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
    // Re-derived here rather than imported inline: jest's CJS runner cannot
    // import the ESM build script without --experimental-vm-modules. The
    // spawned import reads the same MODULES list tor/build.mjs digests — M-144
    // killed the regex scrape on both sides.
    const buildScriptPath = path.join(ROOT, 'scripts', 'build-background.mjs');
    const listed = spawnSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import { MODULES } from ${JSON.stringify(pathToFileURL(buildScriptPath).href)};`
      + ' process.stdout.write(JSON.stringify(MODULES.map((m) => m.file)));'
    ], { encoding: 'utf8' });
    if (listed.status !== 0) {
      throw new Error(`MODULES import failed: ${listed.stderr}`);
    }
    const moduleFiles = JSON.parse(listed.stdout);
    const inputs = [
      'manifest.json',
      'package.json',
      'adapters.json',
      ...COPY,
      ...moduleFiles,
      // Every ruleset on disk, not a hand-list: a new file is covered the day
      // it lands instead of silently expanding the build's inputs only.
      ...fs.readdirSync(path.join(ROOT, 'rules'))
        .filter((name) => name.endsWith('.json'))
        .sort()
        .map((name) => `rules/${name}`),
      'rules/pmvhaven.json',
      'icons/icon16.png',
      'icons/icon48.png',
      'icons/icon128.png'
    ];
    const hash = createHash('sha256');
    for (const rel of [...new Set(inputs)].sort()) {
      hash.update(Buffer.concat([Buffer.from(rel), Buffer.from('\0')]));
      const bytes = fs.readFileSync(path.join(ROOT, rel));
      // Mirror tor/build.mjs: normalize CRLF in text files so Windows and
      // Linux checkouts of the same commit digest identically.
      const data = /\.(?:js|json|html|css|mjs)$/.test(rel)
        ? Buffer.from(bytes.toString('utf8').replace(/\r\n/g, '\n'))
        : bytes;
      hash.update(Buffer.concat([data, Buffer.from('\0')]));
    }
    // A mismatch means someone edited a source and did not rebuild.
    expect(hash.digest('hex')).toBe(info.sourceDigest);
    expect(info.version).toBe(pkg.version);
  });

  test('a fourth ruleset joins discovery and the digest, disabled by default', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-rules-'));
    try {
      const buildScriptPath = path.join(ROOT, 'scripts', 'build-background.mjs');
      const listed = spawnSync(process.execPath, [
        '--input-type=module', '-e',
        `import { MODULES } from ${JSON.stringify(pathToFileURL(buildScriptPath).href)};`
        + ' process.stdout.write(JSON.stringify(MODULES.map((m) => m.file)));'
      ], { encoding: 'utf8' });
      expect(listed.status).toBe(0);
      const moduleFiles = JSON.parse(listed.stdout);
      const inputs = [
        'manifest.json', 'package.json', 'adapters.json', ...COPY, ...moduleFiles,
        ...fs.readdirSync(path.join(ROOT, 'rules')).filter((name) => name.endsWith('.json'))
          .map((name) => `rules/${name}`),
        'icons/icon16.png', 'icons/icon48.png', 'icons/icon128.png'
      ];
      for (const rel of new Set(inputs)) {
        const destination = path.join(temp, rel);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(path.join(ROOT, rel), destination);
      }
      const torBuildPath = path.join(ROOT, 'tor', 'build.mjs');
      const program = `
        import { rulesetFiles, sourceDigest } from ${JSON.stringify(pathToFileURL(torBuildPath).href)};
        import fs from 'node:fs';
        import path from 'node:path';
        const root = process.argv[1];
        const beforeRules = await rulesetFiles(root);
        const before = await sourceDigest(root);
        fs.writeFileSync(path.join(root, 'rules', 'zz-extra.json'), '{}');
        const afterRules = await rulesetFiles(root);
        const after = await sourceDigest(root);
        process.stdout.write(JSON.stringify({ beforeRules, afterRules, before, after }));
      `;
      const result = spawnSync(process.execPath, [
        '--input-type=module', '-e', program, temp
      ], { encoding: 'utf8' });
      expect(result.status).toBe(0);
      const observed = JSON.parse(result.stdout);
      expect(observed.beforeRules).toEqual(expectedRulesets());
      expect(observed.afterRules.at(-1)).toEqual({ file: 'zz-extra.json', enabled: false });
      expect(observed.after).not.toBe(observed.before);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  test('background.js actually carries the lib/ sources it was built from', () => {
    // The digest above proves dist was STAMPED from the current inputs, not that
    // background.js CARRIES them: tor/build.mjs records the digest whether or not
    // the inline step ran, so editing lib/ + background.js by hand and rebuilding
    // only the dist left a worker without that day's lib work and a green suite.
    // Observed 2026-12-14: the live worker queued 0 films on a 178-link listing;
    // the rebuilt worker queued them.
    const checked = spawnSync(process.execPath,
      [path.join(ROOT, 'scripts', 'build-background.mjs'), '--check'],
      { cwd: ROOT, encoding: 'utf8' });
    // Jest ignores a second expect() argument, so the build's own wording goes in
    // via the assertion value: a failure prints "STALE: <modules>" rather than 1.
    expect(`${checked.stdout}${checked.stderr}`.trim()).toEqual(
      expect.stringMatching(/carries all \d+ lib\/ module file/));
    expect(checked.status).toBe(0);
  });

  test('background.js is stamped with the digest of its own bytes', () => {
    // Which build is the live worker running? Nothing in this repo could answer
    // that until the stamp existed: no runtime constant carried a build identity,
    // so a rebuilt background.js could sit behind an un-reloaded worker and every
    // "live" measurement described the old code (measured 2026-12-14).
    // This test is the cheap half: the file on disk must be stamped AT ITS OWN
    // CONTENT. The live half is globalThis.ABLIERATED_BUILD.digest, read over CDP.
    const text = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
    const embedded = (/ABLIERATED_BUILD = \{ digest: '([0-9a-f]{16})'/.exec(text) || [])[1];
    expect(embedded).toBeTruthy(); // no BUILD STAMP: run node scripts/build-background.mjs

    const buildScriptPath = path.join(ROOT, 'scripts', 'build-background.mjs');
    const probe = spawnSync(process.execPath, ['-e',
      `const fs = require('fs');
       (async () => {
         const { sourceDigest, applyStamp } = await import(${JSON.stringify(pathToFileURL(buildScriptPath).href)});
         const text = fs.readFileSync(${JSON.stringify(path.join(ROOT, 'background.js'))}, 'utf8');
         process.stdout.write(JSON.stringify({
           recomputed: sourceDigest(text),
           idempotent: applyStamp(text) === text,
           // Stamping a file that has never been stamped must not change its digest,
           // or the stamp would move on every rebuild and --check could never settle.
           roundTrip: sourceDigest(applyStamp('const a = 1;\\n')) === sourceDigest('const a = 1;\\n'),
           belowUseStrict: applyStamp("'use strict';\\nconst a = 1;\\n")
             .startsWith("'use strict';\\n// >>> BUILD STAMP")
         }));
       })();`
    ], { cwd: ROOT, encoding: 'utf8' });
    expect(probe.stderr).toBe('');
    expect(probe.status).toBe(0);
    const out = JSON.parse(probe.stdout);

    expect(out.recomputed).toBe(embedded);
    expect(out.idempotent).toBe(true); // applyStamp must be idempotent on the tree
    expect(out.roundTrip).toBe(true);
    // 'use strict' must stay the first statement: the Gecko target loads this file
    // as a classic script, and a declaration above the directive drops the whole
    // file back to sloppy mode.
    expect(out.belowUseStrict).toBe(true);
  });
});

describe('installable packages', () => {
  const zipPath = path.join(ROOT, 'dist', 'ablierated-media-downloader-tor.zip');

  test('the package exists and starts with the ZIP magic', () => {
    expect(fs.existsSync(zipPath)).toBe(true);
    expect(fs.readFileSync(zipPath).subarray(0, 2).toString('latin1')).toBe('PK');
  });

  test('no .xpi is shipped alongside it', () => {
    expect(fs.existsSync(path.join(ROOT, 'dist', 'ablierated-media-downloader-tor.xpi'))).toBe(false);
  });

  test('manifest.json sits at the package root', () => {
    // Sanity on the packer's layout: entries are stored with flat paths.
    const entries = fs.readFileSync(zipPath, 'latin1');
    expect(entries).toContain('manifest.json');
    expect(entries).toContain('background.js');
  });

  // CI compares a freshly built archive against the committed one byte for byte, on
  // a different operating system, so the entry order has to come from the tree
  // rather than from whatever order the filesystem returned. A packed list that
  // follows readdirSync is the same package with different bytes.
  test('its entries are listed in an order the tree decides', () => {
    const zip = fs.readFileSync(zipPath);
    const marker = Buffer.from([0x50, 0x4b, 0x01, 0x02]); // central directory header
    const names = [];
    for (let at = zip.indexOf(marker); at !== -1; at = zip.indexOf(marker, at + 1)) {
      const nameLength = zip.readUInt16LE(at + 28);
      names.push(zip.subarray(at + 46, at + 46 + nameLength).toString('utf8'));
    }
    expect(names.length).toBeGreaterThan(10);
    expect(names).toContain('manifest.json');
    expect(names).toEqual([...names].sort());
  });

  test('the staged unpacked extension is the current bytes, not a snapshot of Dec 14', () => {
    // RT-PACKSTAGE. tor/build.mjs refreshes dist/firefox and BUILD_INFO, and package.mjs
    // is what writes dist/pack/extension — the folder the dev browsers actually load. When
    // only background.js went through it, nine staged scripts silently kept their old
    // bytes (measured: content.js, dialog-stub.js, popup.js, options.js, sidepanel.js and
    // all four lib/ files), so a reload re-loaded the extension that was already there.
    const pkg = fs.readFileSync(path.join(ROOT, 'scripts', 'package.mjs'), 'utf8');
    const block = /const COPY = \[([\s\S]*?)\n\];/.exec(pkg)[1];
    const copy = [...block.matchAll(/^\s+'([^']+)',?$/gm)].map((m) => m[1]);
    expect(copy.length).toBeGreaterThan(15);
    const stage = path.join(ROOT, 'dist', 'pack', 'extension');
    // dist/pack is generated and gitignored, so a tree that never ran package.mjs has no
    // folder to be stale. Any folder that DOES exist is held to the current bytes.
    if (!fs.existsSync(stage)) return;
    const missing = [];
    const stale = [];
    for (const rel of copy) {
      if (rel === 'background.js') continue; // stageFile comment-strips that one only
      const src = path.join(ROOT, rel);
      const staged = path.join(stage, rel);
      if (!fs.existsSync(staged)) {
        missing.push(rel);
        continue;
      }
      if (!fs.readFileSync(src).equals(fs.readFileSync(staged))) stale.push(rel);
    }
    expect(missing).toEqual([]);
    expect(stale).toEqual([]);
    // The stripped half of the pack is checked by the stamp it carries instead of bytes.
    const stamp = (file) => (/ABLIERATED_BUILD = \{ digest: '([0-9a-f]{16})'/.exec(fs.readFileSync(file, 'utf8')) || [])[1];
    expect(stamp(path.join(stage, 'background.js'))).toBe(stamp(path.join(ROOT, 'background.js')));
  });
});
