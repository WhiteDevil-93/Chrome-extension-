#!/usr/bin/env node
// Deterministic seed fuzzing for the pure parsing arms. Fixed corpus, fixed
// order, digest of every result: a change in behaviour shows up as a digest
// change, and a crash is shrunk to the smallest failing prefix and archived.
//
// Seeds live in fixtures/fuzz/seed.json (committed). A failure writes
// fixtures/fuzz/failures/<utc>/ with the minimised input, so a red build hands
// the next person the case instead of the corpus.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const seeds = JSON.parse(readFileSync(path.join(root, 'fixtures', 'fuzz', 'seed.json'), 'utf8'));

// require, not await import: the dynamic import of these CJS modules took ~20 s
// each on Windows and read as a hang.
const { normalizeHost, hostFromUrl } = require(path.join(root, 'lib', 'host-normalizer.js'));
const naming = require(path.join(root, 'lib', 'media-naming.js'));

const arms = {
  hosts: (s) => `${normalizeHost(s)}|${hostFromUrl(s)}`,
  names: (s) => naming.sanitizeFilename(s),
  base64: (s) => Buffer.from(s, 'base64').length
};

function digest(values) {
  const h = createHash('sha256');
  for (const v of values) h.update(String(v)).update('\u0000');
  return h.digest('hex');
}

function shrink(list, run) {
  let best = null;
  for (const item of list) {
    try {
      run(item);
    } catch (error) {
      best = item;
      break;
    }
  }
  if (best === null) return null;
  // prefix bisection: keep halving while the failure survives
  let candidate = best;
  let cut = Math.ceil(candidate.length / 2);
  while (cut >= 1) {
    const smaller = candidate.slice(0, Math.max(1, candidate.length - cut));
    try {
      run(smaller);
      cut = Math.floor(cut / 2);
    } catch (error) {
      candidate = smaller;
    }
  }
  return candidate;
}

let failed = false;
const results = [];

for (const [arm, run] of Object.entries(arms)) {
  const values = [];
  for (const [index, seed] of (seeds[arm] ?? []).entries()) {
    if (process.env.FUZZ_VERBOSE) console.error(`${arm}[${index}] ${JSON.stringify(seed).slice(0, 40)}`);
    try {
      values.push(run(seed));
    } catch (error) {
      failed = true;
      const small = shrink(seeds[arm], run);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const dir = path.join(root, 'fixtures', 'fuzz', 'failures', stamp);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, `${arm}.json`), JSON.stringify({ arm, seed, minimised: small, error: String(error) }, null, 1));
      console.error(`FAIL ${arm} seed=${JSON.stringify(seed)} minimised=${JSON.stringify(small)}: ${error}`);
      values.push('CRASH');
    }
  }
  results.push(`${arm} ${digest(values)}`);
}

console.log(results.join('\n'));
process.exit(failed ? 1 : 0);
