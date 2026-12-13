'use strict';

module.exports = {
  // Tests live only under tests/: keep Jest from globbing the rest of the tree
  // (this checkout sits on a slow network share).
  testMatch: ['**/tests/**/*.test.js'],
  // .tmp-verify is the verify scratch a parallel session copies the repo
  // into; a run there must not leak into this suite's testMatch (and a
  // mid-lifecycle copy races the freshness test).
  testPathIgnorePatterns: ['/node_modules/', '\\.tmp-verify'],
  // Frames are spawned in dozens of tests; the tool probes are turned off here
  // and on in the one test that owns them.
  setupFiles: ['<rootDir>/tests/setup-env.js']
};
