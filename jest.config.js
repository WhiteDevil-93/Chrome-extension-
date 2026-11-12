'use strict';

module.exports = {
  // Tests live only under tests/: keep Jest from globbing the rest of the tree
  // (this checkout sits on a slow network share).
  testMatch: ['**/tests/**/*.test.js'],
  testPathIgnorePatterns: ['/node_modules/']
};
