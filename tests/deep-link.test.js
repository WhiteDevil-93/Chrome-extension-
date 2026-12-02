'use strict';

// amd:// deep links and the hub preview are source-level contracts here; the
// behavioural half lives in hub/tests/test_link_peek.py. The panel has no DOM
// harness, so these pin the wiring names the panel must keep.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');

describe('protocol handler', () => {
  const manifest = JSON.parse(read('manifest.json'));

  test('web+amd:// is registered and lands on the panel with the link', () => {
    const handler = (manifest.protocol_handlers || [])[0];
    expect(handler).toBeTruthy();
    expect(handler.protocol).toBe('web+amd');
    expect(handler.uriTemplate).toBe('/sidepanel.html?link=%s');
  });
});

describe('panel link consumption', () => {
  const source = read('sidepanel.js');

  test('the link parameter is parsed for an acquire URL', () => {
    expect(source).toContain("get('link')");
    expect(source).toContain("startsWith('acquire?')");
    expect(source).toContain("get('url')");
  });

  test('the preview asks the hub read-only endpoint before committing', () => {
    expect(source).toContain("send('hubLinkPeek'");
    expect(source).toContain('Hub targets:');
  });

  test('commit goes through the ordinary queue', () => {
    expect(source).toContain("send('download'");
  });
});

describe('worker and hub wiring', () => {
  test('the worker answers hubLinkPeek', () => {
    expect(read('background.js')).toMatch(/case 'hubLinkPeek':/);
  });

  test('the hub client exposes the peek call', () => {
    expect(read('lib/hub-client.js')).toContain('async function hubLinkPeek');
  });

  test('the hub app routes /link-peek', () => {
    expect(read(path.join('hub', 'hub', 'app.py'))).toContain('@app.get("/link-peek")');
  });
});
