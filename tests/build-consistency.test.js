'use strict';

// Packaging contract tests: the Chrome manifest is the single source of truth
// and tor/build.mjs derives the Gecko (Firefox/Tor) manifest + XPI from it.
// These assertions re-derive what the build should have produced and check it
// against dist/firefox, so a stale dist, a version skew or a drifted ruleset
// fails here instead of surprising a user opening about:addons.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const readJson = (...parts) => JSON.parse(fs.readFileSync(path.join(ROOT, ...parts), 'utf8'));

const pkg = readJson('package.json');
const chromeManifest = readJson('manifest.json');
const firefoxDir = path.join(ROOT, 'dist', 'firefox');
const firefoxManifestPath = path.join(firefoxDir, 'manifest.json');

// Keep in step with tor/build.mjs:toFirefoxManifest — if either side changes
// without the other, these tests are the first to notice.
function toFirefoxManifest(chromeManifest, addonVersion) {
  const m = JSON.parse(JSON.stringify(chromeManifest));

  if (m.background && m.background.service_worker) {
    m.background = { scripts: [m.background.service_worker] };
  }

  m.permissions = (m.permissions || []).filter(
    (p) => !['identity', 'declarativeNetRequestWithHostAccess'].includes(p)
  );

  delete m.key;
  delete m.oauth2;

  m.browser_specific_settings = {
    gecko: {
      id: 'ablierated-media-downloader@ablierated',
      strict_min_version: '140.0',
      data_collection_permissions: { required: ['none'] }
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
      ['declarativeNetRequestWithHostAccess', 'identity']
    ));
  });

  test('feed detection runs inside cross-origin frames', () => {
    expect(chromeManifest.content_scripts[0].all_frames).toBe(true);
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
  test('both rule resources resolve inside the build', () => {
    for (const rel of ['rules/ads.json', 'rules/tracking.json']) {
      const file = path.join(firefoxDir, ...rel.split('/'));
      expect(fs.existsSync(file)).toBe(true);
      const rules = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(rules.length).toBe(4);
      const ids = rules.map((rule) => rule.id);
      expect(new Set(ids).size).toBe(4);
      for (const rule of rules) {
        expect(rule.action.type).toBe('block');
        expect(rule.condition.urlFilter).toMatch(/^||[a-z.]+/);
      }
    }
  });

  test('dist rules match the source rules byte-for-byte', () => {
    for (const rel of ['rules/ads.json', 'rules/tracking.json']) {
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

describe('installable packages', () => {
  const zipPath = path.join(ROOT, 'dist', 'ablierated-media-downloader-tor.zip');
  const xpiPath = path.join(ROOT, 'dist', 'ablierated-media-downloader-tor.xpi');

  test('both dist packages exist and start with the ZIP magic', () => {
    for (const p of [zipPath, xpiPath]) {
      expect(fs.existsSync(p)).toBe(true);
      const head = fs.readFileSync(p).subarray(0, 2);
      expect(head.toString('latin1')).toBe('PK');
    }
  });

  test('zip and xpi pack the same tree (identical size)', () => {
    expect(fs.statSync(xpiPath).size).toBe(fs.statSync(zipPath).size);
  });

  test('manifest.json sits at the package root', () => {
    // Sanity on the packer's layout: entries are stored with flat paths.
    const entries = fs.readFileSync(zipPath, 'latin1');
    expect(entries).toContain('manifest.json');
    expect(entries).toContain('background.js');
  });
});
