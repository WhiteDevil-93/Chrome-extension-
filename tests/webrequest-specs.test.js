'use strict';

// webRequest rejects an extraInfoSpec value the event does not take, and it does
// it at registration time — inside the service worker module, so the whole
// worker fails to start (status 15) rather than one feature going quiet.
// `requestBody` on onBeforeSendHeaders was exactly that. Pin the values per
// event so a future edit cannot reintroduce it.

const fs = require('fs');
const path = require('path');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');

// Chrome's allowed values per event (MV3: no `blocking`).
const ALLOWED = {
  onBeforeRequest: new Set(['requestBody', 'extraHeaders']),
  onBeforeSendHeaders: new Set(['requestHeaders', 'extraHeaders']),
  onSendHeaders: new Set(['requestHeaders', 'extraHeaders']),
  onHeadersReceived: new Set(['responseHeaders', 'extraHeaders']),
  onResponseStarted: new Set(['responseHeaders', 'extraHeaders']),
  onCompleted: new Set(['responseHeaders', 'extraHeaders'])
};

function registrations() {
  const out = [];
  const pattern = /chrome\.webRequest\.(on\w+)\.addListener\(\s*[\s\S]*?,\s*(\[[^\]]*\])\s*\);/g;
  let match;
  while ((match = pattern.exec(SOURCE)) !== null) {
    out.push({ event: match[1], spec: match[2] });
  }
  return out;
}

test('every webRequest registration uses a spec its event accepts', () => {
  const found = registrations();
  expect(found.length).toBeGreaterThanOrEqual(3);
  for (const { event, spec } of found) {
    expect(ALLOWED[event]).toBeDefined();
    const values = spec.replace(/[[\]'\s]/g, '').split(',').filter(Boolean);
    for (const value of values) {
      expect(`${event}:${value}`).toBe(
        ALLOWED[event].has(value) ? `${event}:${value}` : `${event}:?`
      );
    }
  }
});

test('requestBody is only ever asked for on onBeforeRequest', () => {
  for (const { event, spec } of registrations()) {
    if (spec.includes('requestBody')) {
      expect(event).toBe('onBeforeRequest');
    }
  }
});
