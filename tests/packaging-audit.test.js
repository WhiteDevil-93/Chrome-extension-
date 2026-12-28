'use strict';

// The zip is the thing users install. Ambiguous entries install differently
// depending on the tool, so the audit is a test in its own right: the real
// artifact must be clean, and a planted archive must be caught.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PY = process.platform === 'win32' ? 'C:/Python314/python.exe' : 'python3';
const SCRIPT = path.join(__dirname, '..', 'scripts', 'zip_audit.py');
const REAL = path.join(__dirname, '..', 'dist', 'ablierated-media-downloader-tor.zip');

function audit(zip) {
  return spawnSync(PY, [SCRIPT, zip], { encoding: 'utf8' });
}

describe('packaging audit', () => {
  test('the shipped archive has no ambiguous entries', () => {
    expect(fs.existsSync(REAL)).toBe(true);
    const run = audit(REAL);
    expect(run.stdout).toContain('0 problem(s)');
    expect(run.status).toBe(0);
  });

  test('a duplicate and a traversal entry are both caught', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-zip-'));
    const zip = path.join(dir, 'bad.zip');
    const build = spawnSync(PY, ['-c', `
import zipfile
with zipfile.ZipFile(${JSON.stringify(zip)}, 'w') as z:
    z.writestr('a.txt', '1')
    z.writestr('a.txt', '2')
    z.writestr('../evil.txt', '3')
    z.writestr('b.txt', '4')
`], { encoding: 'utf8' });
    expect(build.status).toBe(0);

    const run = audit(zip);
    expect(run.status).toBe(1);
    expect(run.stdout).toContain('DUPLICATE a.txt');
    expect(run.stdout).toContain('TRAVERSAL ../evil.txt');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
