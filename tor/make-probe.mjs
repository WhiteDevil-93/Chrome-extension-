// Verification probe for the file-installed Gecko build.
//
// The temporary-add-on path never executed extension background code, so the earlier
// harness could not observe anything. A file install (XPI placed in a profile's
// extensions/ directory, which is what about:addons does) does execute it, so this probe
// reports from the real background context.
//
// Pack the result with tor/xpi.mjs and name the file after the add-on id.
//
// Usage: node tor/make-probe.mjs <srcExtDir> <destExtDir> <addonId> <resultFilename>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [src, dest, addonId, resultFile] = process.argv.slice(2);
if (!src || !dest || !addonId || !resultFile) {
  console.error('usage: node tor/make-probe.mjs <src> <dest> <addonId> <resultFilename>');
  process.exit(1);
}
// M-142: the result filename rides into the probe's download() call. JSON
// escaping covers the quotes; the shape is checked here so a separator or a
// traversal never reaches the downloads API.
if (!/^[A-Za-z0-9._-]{1,120}$/.test(String(resultFile || ''))) {
  console.error(`result file name must be bare [A-Za-z0-9._-]: ${resultFile}`);
  process.exit(1);
}

// M-61: the rmSync below removes whatever path it is handed, so the hand is
// checked first. A probe tree legitimately lives under the repo's dist/ or the
// system temp dir; anything else is refused before any deletion happens.
const destResolved = path.resolve(dest);
const allowedRoots = [path.resolve(__dirname, '..', 'dist'), os.tmpdir()].map((r) => path.resolve(r));
if (!allowedRoots.some((root) => destResolved === root || destResolved.startsWith(root + path.sep))) {
  console.error(`probe dest outside the allowed roots (${allowedRoots.join(', ')}): ${dest}`);
  process.exit(1);
}

const PROBE = `

// --- verification probe injected by tor/make-probe.mjs ---
(async () => {
  const out = { torBuild: isTorBuild(), started: new Date().toISOString(), egress: [], native: null };

  const report = async () => {
    out.finished = new Date().toISOString();
    try {
      const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
      await chrome.downloads.download({
        url: URL.createObjectURL(blob),
        filename: ${JSON.stringify(resultFile)},
        saveAs: false,
        conflictAction: 'overwrite'
      });
    } catch (e) {
      out.reportError = String(e);
    }
  };

  const timed = (p, ms) => Promise.race([
    p,
    new Promise((_, reject) => setTimeout(() => reject(new Error('TIMEOUT ' + ms + 'ms')), ms))
  ]);

  for (const url of ['https://api.ipify.org?format=json', 'https://check.torproject.org/api/ip']) {
    try {
      const r = await timed(fetch(url, { cache: 'no-store' }), 30000);
      out.egress.push({ url, status: r.status, body: (await r.text()).slice(0, 200) });
    } catch (e) {
      out.egress.push({ url, error: String(e) });
    }
  }

  try {
    await getNativePort();
    out.native = 'REACHED NATIVE HOST (leak)';
  } catch (e) {
    out.native = 'blocked: ' + e.message;
  }

  await report();
})();
`;

fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(dest, { recursive: true });
fs.cpSync(src, dest, { recursive: true });

const manifestPath = path.join(dest, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
manifest.browser_specific_settings = manifest.browser_specific_settings || { gecko: {} };
manifest.browser_specific_settings.gecko = manifest.browser_specific_settings.gecko || {};
manifest.browser_specific_settings.gecko.id = addonId;
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

const bgPath = path.join(dest, 'background.js');
fs.appendFileSync(bgPath, PROBE);

console.log(`probe build ready -> ${dest}`);
console.log(`  addon id:    ${addonId}`);
console.log(`  result file: ${resultFile}`);
