#!/usr/bin/env node
// Replay every numbered repro after a white-team fix (RT-026-014 rounds).
// A case is declarative: `control` must pass first, `probe` is the repro, and
// while the tree is unfixed `broken` must match the probe output. After a fix
// the same run must show `broken` gone and `fixed` present. Exit 1 on a failed
// control or an unmet expectation, so a CI step or a hook can gate on it.
//
// Usage: node scripts/replay_repros.mjs scripts/repros.json --phase broken|fixed

import { execSync } from 'node:child_process';
import fs from 'node:fs';

const [casesFile] = process.argv.slice(2);
const phaseIndex = process.argv.indexOf('--phase');
const phase = phaseIndex === -1 ? 'broken' : process.argv[phaseIndex + 1];

if (!casesFile) {
  console.error('usage: node scripts/replay_repros.mjs <cases.json> [--phase broken|fixed]');
  process.exit(2);
}

const parsed = JSON.parse(fs.readFileSync(casesFile, 'utf8'));
const cases = Array.isArray(parsed) ? parsed : parsed.cases;

const run = (cmd) => {
  try {
    return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
  } catch (error) {
    return (error.stdout || '') + (error.stderr || '');
  }
};
const matches = (text, pattern) => new RegExp(pattern, 'm').test(text);

let failures = 0;
const results = [];

for (const testCase of cases) {
  if (!matches(run(testCase.control.cmd), testCase.control.expect)) {
    results.push({ id: testCase.id, verdict: 'INCONCLUSIVE', why: 'control failed' });
    console.log(`INCONCLUSIVE ${testCase.id} - control did not match ${testCase.control.expect}`);
    failures += 1;
    continue;
  }

  const probeOut = run(testCase.probe.cmd);
  const broke = matches(probeOut, testCase.broken);
  const fixed = testCase.fixed ? matches(probeOut, testCase.fixed) : !broke;
  const ok = phase === 'broken' ? broke : !broke && fixed;

  results.push({ id: testCase.id, verdict: ok ? 'AS-EXPECTED' : 'UNEXPECTED' });
  console.log(`${ok ? 'OK  ' : 'BAD '} ${testCase.id} (phase ${phase})`);
  if (!ok) failures += 1;
}

fs.writeFileSync(`replay-${Date.now()}.json`, JSON.stringify({ phase, total: cases.length, failures, results }, null, 2));
console.log(`\n${cases.length - failures}/${cases.length} as expected`);
process.exit(failures === 0 ? 0 : 1);
