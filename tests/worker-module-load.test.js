'use strict';

// background.js is registered as `"type": "module"` in the manifest, so Chrome
// parses and evaluates it as an ES module: strict mode, no sloppy this, TDZ on
// every top-level binding. The VM sandbox elsewhere runs it as a classic script,
// which cannot see those faults. This spawns a real Node module import of the
// built worker with the browser globals stubbed, so a parse or top-level
// evaluation fault fails the suite instead of the extension.

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

test('the built worker evaluates as an ES module', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-load-'));
  const worker = path.join(dir, 'worker.mjs');
  fs.copyFileSync(path.join(ROOT, 'background.js'), worker);

  const runner = path.join(dir, 'run.cjs');
  fs.writeFileSync(runner, `
    const { webcrypto } = require('node:crypto');
    const stub = new Proxy(function () {}, {
      get: (t, k) => (k in t ? t[k] : stub),
      set: (t, k, v) => { t[k] = v; return true; },
      apply: () => [],
      construct: () => ({})
    });
    globalThis.chrome = stub;
    globalThis.crypto = webcrypto;
    globalThis.fetch = async () => ({ ok: false, text: () => '', json: () => ({}) });
    globalThis.indexedDB = stub;
    process.on('unhandledRejection', () => {});
    import(${JSON.stringify('file://' + worker.replace(/\\/g, '/'))})
      .then(() => setTimeout(() => process.exit(0), 300))
      .catch((error) => { console.error(error && error.message); process.exit(1); });
  `);

  try {
    // A throw in the import is a non-zero exit and lands in the catch below.
    execFileSync(process.execPath, [runner], { stdio: 'pipe', timeout: 60000 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
