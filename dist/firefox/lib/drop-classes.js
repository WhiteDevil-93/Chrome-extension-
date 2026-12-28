// lib/drop-classes.js -- the canonical vocabulary for why an asset stopped.
//
// These strings are a wire contract twice over: they are written into the host
// log and the funnel ledger, and the popup renders them back as row labels. A
// rename here is a rename in every log line already on disk, so the strings are
// frozen. Add a new class by adding a key; never by editing a value.
//
// Loaded three ways, same as the other lib modules: inlined into background.js
// by scripts/build-background.mjs, require()d by tests, and loaded as a plain
// script by popup.html (popup.js runs as a classic script and reads the global).
// var + globalThis makes a second content-script injection idempotent: const
// redeclaration used to kill the entire reinjected script before its guard ran.
var DROP_CLASSES = globalThis.DROP_CLASSES || Object.freeze({
  // popup-side filters, applied before an item reaches the worker
  BELOW_FLOOR: 'below-size-floor',
  DUPLICATE: 'dup',
  VISIBILITY: 'visibility',
  // worker-side queue entry
  SITE_ART: 'decor/siteArt',
  SIGNATURE_EXPIRED: 'signature-expired-on-select',
  // A task that claims video but whose URL is a bare still — a poster, avatar
  // or thumbnail that leaked past a producer's kind filter. Refused at the
  // worker's single funnel, named, so no producer can make the library save a
  // still as a clip. A wire type claim (video/*, audio/*) outranks the URL.
  STILL_IMAGE: 'still-image',
  // dispatch-path
  AWAITING_SESSION: 'awaiting-session',
  REFERER_DEFEATED: 'referer-defeated',
  // The probe's 403 is the link's own death certificate, not the session's: the
  // signed URL is past its `end=`/`validto=` instant, so every request answers
  // 403 whatever the session. The row parks named, once, instead of
  // re-probing the dead string every drain pass.
  LINK_EXPIRED: 'link-expired',
  // The server answered the download with something that is not the file (HTML,
  // JSON, an empty body) under a media content-type. Different instrument from a
  // bare 403: the link worked, the site chose not to serve it to this request.
  PAYLOAD_NOT_MEDIA: 'payload-not-media',
  UNRECOVERABLE_403: 'unrecoverable-403',
  // A CENC/Widevine stream detected with no device blob and no licence URL
  // configured: the keys cannot be obtained, so the row stops named instead
  // of saving a junk file or reading as "no media". The remedy lives in the
  // humanized message; this word is the ledger and console contract.
  DRM_UNARMED: 'drm-unarmed',
  // One-hop link chase: visible budget truncation, destination load failure,
  // and a successfully loaded detail page that yielded no full video.
  CHASE_BUDGET_EXCEEDED: 'chase-budget-exceeded',
  CHASE_LOAD_FAILED: 'chase-load-failed',
  CHASE_NO_VIDEO_FOUND: 'chase-no-video-found',
  // Content purity and quality are admission/ledger contracts in every mode.
  PREVIEW_SUPERSEDED: 'preview-superseded',
  STORYBOARD_ARTIFACT: 'storyboard-artifact',
  AD_NETWORK: 'ad-network',
  AD_SLOT: 'ad-slot',
  AD_CREATIVE: 'ad-creative',
  SITE_CHROME: 'site-chrome',
  QUALITY_DOWNGRADE: 'quality-downgrade',
  QUALITY_UPGRADE: 'quality-upgrade'
});

var CHASE_FUNNEL_STAGES = globalThis.CHASE_FUNNEL_STAGES || Object.freeze({
  CHASED: 'chased',
  CHASED_YIELD: 'chasedYield'
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { DROP_CLASSES, CHASE_FUNNEL_STAGES };
}
