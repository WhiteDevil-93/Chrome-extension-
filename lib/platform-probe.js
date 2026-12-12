// lib/platform-probe.js -- Phase 7's capability matrix: probe the runtime's
// own API surface, never assume it from the manifest (GP Pillar 8; the parity
// plan's platform gate). A Gecko build that ships without a native host or an
// offscreen document degrades explicitly here, at boot, instead of discovering
// the gap mid-download. Every consumer reads this matrix; nothing else asks
// the runtime what it can do.
const PLATFORM_CAPABILITIES = Object.freeze([
  'webRequest',          // request observers: capture authority #1
  'scripting',           // in-page lane execution (onion-only truth)
  'downloads',           // writing finished files
  'cookies',             // session ride
  'offscreen',           // the offscreen merge lane's host document
  'nativeMessaging',     // native host (extractor lane; Gecko routes via SOCKS)
  'identity',            // chrome.identity / Drive OAuth
  'declarativeNetRequest',
  'sidePanel',
  'storage'
]);

// Probe a runtime's API surface. `api` is the chrome/browser namespace; a
// missing namespace or member reads as absent, which is the point: absence is
// information, not an error.
function probeCapabilities(api) {
  const has = (path) => path.split('.').reduce(
    (node, key) => (node && typeof node === 'object') ? node[key] : undefined,
    api) !== undefined;
  const caps = {};
  for (const name of PLATFORM_CAPABILITIES) {
    caps[name] = has(name);
  }
  caps.nativeMessaging = caps.nativeMessaging
    || has('runtime.connectNative') || has('runtime.sendNativeMessage');
  caps.webRequest = caps.webRequest || has('webRequest.onResponseStarted');
  caps.offscreen = caps.offscreen || has('offscreen.createDocument');
  caps.identity = caps.identity || has('identity.getLaunchDetails')
    || has('identity.getRedirect');
  return caps;
}

// Lane availability derived from the matrix, keyed by this repo's lanes. A
// Gecko build without offscreen still has a manifest route through the
// native host (muxNative), and the in-page lane never needs either.
function lanePlan(caps) {
  return {
    inPage: Boolean(caps.scripting),
    direct: Boolean(caps.webRequest),
    manifest: Boolean(caps.webRequest
      && (caps.offscreen || caps.nativeMessaging)),
    extractor: Boolean(caps.nativeMessaging),
    sessionRide: Boolean(caps.cookies),
    driveSink: Boolean(caps.identity),
  };
}

// The Chromium-vs-Gecko truth table, mirroring tor/build.mjs's deltas: Gecko
// keeps nativeMessaging (yt-dlp host over Tor SOCKS) and plain
// declarativeNetRequest, drops identity, offscreen and sidePanel. Tests and
// the service worker read it to pick a degradation path without probing twice.
const PLATFORM_PROFILES = Object.freeze({
  chrome: Object.freeze({
    webRequest: true, scripting: true, downloads: true, cookies: true,
    offscreen: true, nativeMessaging: true, identity: true,
    declarativeNetRequest: true, sidePanel: true, storage: true
  }),
  gecko: Object.freeze({
    webRequest: true, scripting: true, downloads: true, cookies: true,
    offscreen: false, nativeMessaging: true, identity: false,
    declarativeNetRequest: true, sidePanel: false, storage: true
  })
});

const PLATFORM_PROBE = Object.freeze({
  PLATFORM_CAPABILITIES,
  probeCapabilities,
  lanePlan,
  PLATFORM_PROFILES
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = PLATFORM_PROBE;
}