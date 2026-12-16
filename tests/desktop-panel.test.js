'use strict';

const fs = require('fs');
const vm = require('vm');

const source = fs.readFileSync('hub/hub/ui/desktop.js', 'utf8');

function boot(body) {
  const nodes = {};
  for (const id of ['desktopSummary', 'desktopJobs', 'desktopUpdated']) {
    nodes[id] = {
      textContent: '',
      children: [],
      replaceChildren(...children) { this.children = children; },
    };
  }
  const context = {
    document: {
      getElementById: (id) => nodes[id],
      createElement: () => ({ className: '', textContent: '' }),
    },
    window: { location: { origin: 'http://127.0.0.1:18790', search: '?token=laptop-only' } },
    localStorage: { getItem: () => 'laptop-only' },
    fetch: async () => ({ ok: true, status: 200, json: async () => body }),
    URL,
    URLSearchParams,
    Date,
    setInterval: () => {},
  };
  vm.runInNewContext(source, context);
  return nodes;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('the panel renders desktop capacity, reserve state, and recent jobs', async () => {
  const nodes = boot({
    enabled: true,
    online: true,
    summary: {
      maxWorkers: 1,
      activeBacklog: 0,
      statusCounts: { complete: 4, failed: 2 },
      resourceReserve: { enabled: true, allowed: false, ramFreeGB: 7.2,
        ramRequiredGB: 25, vramFreeGB: 0.8, vramRequiredGB: 15 },
    },
    jobs: [{ itemId: 'item-1', finalName: 'desktop-file.mp4', status: 'complete' }],
  });
  await tick();
  expect(nodes.desktopSummary.textContent).toContain('1 worker(s)');
  expect(nodes.desktopSummary.textContent).toContain('reserve holding');
  expect(nodes.desktopJobs.children).toHaveLength(1);
  expect(nodes.desktopJobs.children[0].textContent).toBe('complete · desktop-file.mp4');
});

test('an offline desktop is named without inventing queue data', async () => {
  const nodes = boot({ enabled: true, online: false, error: 'desktop-unreachable', jobs: [] });
  await tick();
  expect(nodes.desktopSummary.textContent).toBe('Desktop offline — desktop-unreachable');
  expect(nodes.desktopJobs.children).toHaveLength(0);
});
