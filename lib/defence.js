'use strict';
// Bridge: the downloader's hard paths into the Defence Transition Engine.
// One import point; callers never touch engine internals.
// CJS like every other lib/ module: jest's VM has no dynamic-import callback
// and no babel config transforms ESM here, so an ESM-shaped lib/ file crashes
// any suite that requires host.js through a hard-failure branch. The engine
// itself is still loaded by dynamic import at call time (verified below).
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const ENGINE = 'file:///E:/heretic-hub/projects/dte/engine.mjs';
const OUT = path.join(process.cwd(), 'var', 'dte');

function identityPort(identity) {
  if (!identity) return null;
  return 9070 + ([...String(identity)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 4, 7));
}

async function verified(target, opts = {}) {
  const { runJob } = await import(ENGINE);
  fs.mkdirSync(OUT, { recursive: true });
  const job = await runJob(target, {
    outDir: OUT,
    proxies: opts.proxy ? [opts.proxy] : (opts.identity ? [`socks5h://127.0.0.1:${identityPort(opts.identity)}`] : []),
    headers: opts.headers || {},
    expectSha256: opts.sha256 || null,
    profile: opts.profile || path.join(OUT, 'profile-' + crypto.randomBytes(4).toString('hex')),
  });
  if (process.env.DTE_DEBUG) for (const l of job.log) console.error(l.event, l.detail);
  return {
    status: job.status,
    decisive: job.decisive,
    blocked: job.blockReason,
    file: job.status === 'VERIFIED' ? job.partPath : null,
    sha256: job.sha256,
    bytes: job.meta.offset,
  };
}

module.exports = { verified, identityPort };