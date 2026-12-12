'use strict';

const { spawnSync } = require('child_process');

test('maintained HTML documents match their Markdown sources', () => {
  const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const result = spawnSync(python, ['scripts/render_docs.py', '--check'], {
    cwd: require('path').resolve(__dirname, '..'),
    encoding: 'utf8'
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('PASS docs/architecture.html');
  expect(result.stdout).toContain('PASS docs/operator-workflow.html');
});
