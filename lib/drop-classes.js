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
const DROP_CLASSES = Object.freeze({
  // popup-side filters, applied before an item reaches the worker
  BELOW_FLOOR: 'below-size-floor',
  DUPLICATE: 'dup',
  VISIBILITY: 'visibility',
  // worker-side queue entry
  SITE_ART: 'decor/siteArt',
  SIGNATURE_EXPIRED: 'signature-expired-on-select',
  // dispatch-path
  AWAITING_SESSION: 'awaiting-session',
  REFERER_DEFEATED: 'referer-defeated',
  // The server answered the download with something that is not the file (HTML,
  // JSON, an empty body) under a media content-type. Different instrument from a
  // bare 403: the link worked, the site chose not to serve it to this request.
  PAYLOAD_NOT_MEDIA: 'payload-not-media',
  UNRECOVERABLE_403: 'unrecoverable-403'
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { DROP_CLASSES };
}
