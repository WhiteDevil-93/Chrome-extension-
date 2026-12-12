'use strict';

// Phase 7: the capability matrix is probed, never assumed. These pins hold the
// truth table and the derived lane plan; the worker's offscreen merge lane
// reads the same matrix through lib/platform-probe.js instead of re-checking
// the surface by hand.

const probe = require('../lib/platform-probe.js');

const FULL_CHROME = {
  webRequest: { onResponseStarted() {} },
  scripting: {},
  downloads: { merge() {} },
  cookies: {},
  offscreen: { createDocument() {} },
  runtime: { connectNative() {}, connect() {} },
  identity: { getRedirect() {} },
  declarativeNetRequest: { updateSessionRules() {} },
  sidePanel: {},
  storage: { local: {} },
};

describe('platform probe', () => {
  test('a full runtime reads every capability present', () => {
    const caps = probe.probeCapabilities(FULL_CHROME);
    for (const name of probe.PLATFORM_CAPABILITIES) {
      expect(caps[name]).toBe(true);
    }
  });

  test('absence is information, not an error', () => {
    const caps = probe.probeCapabilities({});
    for (const name of probe.PLATFORM_CAPABILITIES) {
      expect(caps[name]).toBe(false);
    }
  });

  test('connectNative and createDocument imply the capabilities they carry', () => {
    const caps = probe.probeCapabilities({
      runtime: { connectNative() {} },
      offscreen: { createDocument() {} },
    });
    expect(caps.nativeMessaging).toBe(true);
    expect(caps.offscreen).toBe(true);
  });

  test('the gecko profile degrades without offscreen, sidePanel and identity', () => {
    const plan = probe.lanePlan(probe.PLATFORM_PROFILES.gecko);
    expect(plan.inPage).toBe(true);
    // nativeMessaging is kept in the Gecko build (yt-dlp over Tor SOCKS), so
    // the manifest route survives through the host, not through offscreen.
    expect(plan.extractor).toBe(true);
    expect(plan.manifest).toBe(true);
    expect(plan.driveSink).toBe(false);
    expect(probe.PLATFORM_PROFILES.gecko.offscreen).toBe(false);
    expect(probe.PLATFORM_PROFILES.gecko.sidePanel).toBe(false);
    expect(probe.PLATFORM_PROFILES.gecko.identity).toBe(false);
  });

  test('the chrome profile matches a full runtime probe', () => {
    const caps = probe.probeCapabilities(FULL_CHROME);
    for (const name of probe.PLATFORM_CAPABILITIES) {
      expect(caps[name]).toBe(probe.PLATFORM_PROFILES.chrome[name]);
    }
  });
});