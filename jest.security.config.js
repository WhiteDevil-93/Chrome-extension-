'use strict';

// Narrow coverage run over the modules that decide whether a write lands where
// it was told. A repository-wide percentage rewards the wrong files; these are
// the ones whose failure is a security failure.
const base = require('./jest.config.js');

module.exports = {
  ...base,
  collectCoverage: true,
  collectCoverageFrom: ['native-host/host.js', 'lib/host-normalizer.js', 'lib/media-naming.js'],
  coverageThreshold: {
    'native-host/host.js': { statements: 45, branches: 35, functions: 50, lines: 47 },
    'lib/host-normalizer.js': { statements: 75 },
    'lib/media-naming.js': { statements: 55 }
  },
  testMatch: [
    '**/tests/native-host-*.test.js',
    '**/tests/media-naming.test.js'
  ],
  // host.js is spawned by several suites; release the handles between files.
  forceExit: true
};
