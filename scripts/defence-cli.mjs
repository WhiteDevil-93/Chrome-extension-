#!/usr/bin/env node
// CLI for the scraper's fetch fallback. Prints one JSON line.
import { verified, identityPort } from '../lib/defence.js';

const args = process.argv.slice(2);
const target = args[0];
const opts = {};
for (let i = 1; i < args.length; i++) {
  if (args[i] === '--proxy') opts.proxy = args[++i];
  if (args[i] === '--identity') opts.identity = args[++i];
  if (args[i] === '--sha256') opts.sha256 = args[++i];
}
if (!target) { console.error('target required'); process.exit(2); }
const r = await verified(target, opts);
console.log(JSON.stringify(r));
process.exitCode = r.status === 'VERIFIED' ? 0 : 1;
