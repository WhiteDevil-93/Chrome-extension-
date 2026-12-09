// lib/drm-candidates.js -- DRM-shaped URLs, classified once.
//
// A manifest or a key endpoint is not a file: lane 2's plain HTTP fetch cannot
// turn it into playable media. The extension tags these at enqueue time so the
// hub routes them to the widepipe lane instead of the normal download lane.
// Detection only; nothing here fetches or decrypts.
//
// Loaded three ways: inlined into background.js by scripts/build-background.mjs,
// require()d by tests, and available as a global in a plain-script page.
const DRM_MANIFEST = /\.(?:mpd|m3u8)(?:[?#]|$)/i;
const DRM_ENCRYPTION_PARAM = /[?&]encryption(?:=|&|$)/i;
const DRM_KEY_ENDPOINT = /(?:video-key\.php|\/(?:licen[cs]e|widevine|clearkey)(?:[/?#.]|$))/i;
const DRM_PAGE_HINT = /contentprotection|widevine|encrypted[-_ ]?media/i;

function isDrmCandidate(url, context) {
  const value = String(url || '');
  if (!value) return false;
  if (DRM_MANIFEST.test(value)) return true;
  if (DRM_ENCRYPTION_PARAM.test(value)) return true;
  if (DRM_KEY_ENDPOINT.test(value)) return true;

  const ctx = context || {};
  if (ctx.drm === true || ctx.contentProtection === true) return true;
  if (typeof ctx.pageText === 'string' && DRM_PAGE_HINT.test(ctx.pageText.slice(0, 20000))) {
    return true;
  }
  return false;
}

/* exported isDrmCandidate */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { isDrmCandidate };
}
