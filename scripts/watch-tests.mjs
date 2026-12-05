// Dependency-free polling test runner: reruns the Jest suite when watched
// files change. Unlike Jest's own --watch (and anything built on fs.watch),
// this needs no OS-level file-watching API, so it also works on SMB/UNC
// network mounts where the Windows watcher service errors out. Usage:
//   npm run watch          -> full suite on every change
//   npm run watch -- -b    -> pass extra Jest args (e.g. specific patterns)
//
// Runs on Node >= 16. Ctrl+C stops the loop.

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readdirSync, statSync } from 'node:fs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// What counts as "a change": the suite itself and every file it reads.
const WATCH_TARGETS = [
  'tests',
  'tor',
  'rules',
  'native-host',
  'background.js',
  'content.js',
  'popup.js',
  'options.js',
  'manifest.json',
  'package.json',
  'jest.config.js'
];
const IGNORED_DIRS = new Set(['node_modules', 'dist', 'media-out', '.git']);
const WATCHED_EXT = /\.(js|mjs|cjs|json|css|html|md)$/i;
const POLL_MS = 1000;

function statOf(full) {
  try {
    return statSync(full);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'EPERM' || error.code === 'EACCES') {
      return null;
    }
    throw error;
  }
}

function collect(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch (error) {
    return; // missing/unreadable directories simply contribute nothing
  }
  for (const entry of entries) {
    const full = path.join(dir, entry);
    if (entry.startsWith('.')) {
      continue;
    }
    const st = statOf(full);
    if (!st) {
      continue;
    }
    if (st.isDirectory()) {
      if (!IGNORED_DIRS.has(entry)) {
        collect(full, out);
      }
    } else if (WATCHED_EXT.test(entry)) {
      out[full] = `${st.mtimeMs}:${st.size}`;
    }
  }
}

function snapshot() {
  const out = {};
  for (const target of WATCH_TARGETS) {
    const full = path.join(root, target);
    const st = statOf(full);
    if (!st) {
      continue;
    }
    if (st.isDirectory()) {
      collect(full, out);
    } else {
      out[full] = `${st.mtimeMs}:${st.size}`;
    }
  }
  return out;
}

function runSuite(extraArgs) {
  // stdio "inherit" keeps Jest's live output and avoids pipe handles.
  const args = [path.join('node_modules', 'jest', 'bin', 'jest.js'), ...extraArgs];
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (result.error) {
    console.error('watch-tests: cannot launch Jest:', result.error.code);
    process.exit(1);
  }
  const code = result.exitCode !== undefined && result.exitCode !== null
    ? String(result.exitCode)
    : (result.signal ? `terminated by signal ${result.signal}` : 'no exit status');
  console.log(`watch-tests: last run status ${code}`);
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const extraJestArgs = process.argv.slice(2);
  console.log(`watch-tests: polling ${WATCH_TARGETS.length} targets every ${POLL_MS / 1000}s; Ctrl+C to stop.`);
  let previous = null;
  for (;;) {
    const current = snapshot();
    // M-79: a one-way diff never noticed a deleted file, so a suite whose test
    // disappeared never re-ran. The union is the whole truth: a key present on
    // only one side is a change.
    const changed = previous === null
      ? null
      : Array.from(new Set([...Object.keys(current), ...Object.keys(previous)]))
          .filter((key) => previous[key] !== current[key]);
    if (previous === null || changed.length > 0) {
      if (previous !== null) {
        console.log(`watch-tests: change detected (${changed.length} file${changed.length === 1 ? '' : 's'}): ${changed.slice(0, 6).join(', ')}`);
      }
      runSuite(extraJestArgs);
    }
    previous = current;
    await sleep(POLL_MS);
  }
}

main().catch((error) => {
  console.error('watch-tests failed:', error.message);
  process.exit(1);
});
