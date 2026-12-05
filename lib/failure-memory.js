// lib/failure-memory.js -- the R1 failure ledger: a canonical URL that 403'd/410'd
// this session is remembered with its reason, so a re-select of the same dead link
// can be waved off instead of re-requested — that is what generated the 4x pinwheel
// in the live run.
//
// Extracted from background.js so this can be require()d directly instead of
// reached through a whole-sandbox VM load. Both browser targets still get one
// copy: scripts/build-background.mjs inlines this file into background.js
// between its sentinels, exactly as it does for lib/adaptive-throttle.js and
// lib/media-naming.js. Edit here, then run `node scripts/build-background.mjs`
// (npm run build does it for you).
//
// The ledger is keyed by canonical URL (normalizeMediaUrl strips the signed
// token), so a signed URL that rotates its token collapses onto one entry and
// the fresh URL from a re-harvest passes through the same key. The entry clears
// when the asset completes: the marker is about the bytes, not about the string.
//
// The per-page re-scrape counter lives here too: one full re-scrape cycle per
// page per session is enough, and a second 403 on the re-resolved item means
// the page is not handing out a live link either.
const failureMemory = new Map();
const reScrapeCycles = new Map();

// Parses the status out of an error and returns the reason code for the ledger.
// The roster's vocabulary is the status, not a bare 'blocked': a 410 and a 429
// are different answers to "what happened", and the next run's funnel should be
// able to tell them apart.
function blockedReasonFor(error) {
  // A throw site that already classified the failure wins over message archaeology.
  if (error && error.dropClass) {
    return error.dropClass;
  }
  const message = String((error && error.message) || error || '');
  const match = message.match(/\b(401|403|404|410|429)\b/);
  return match ? `blocked-${match[1]}` : 'blocked-403';
}

function noteFailureMemory(canonicalKey, reason, pageUrl) {
  if (!canonicalKey) return;
  const existing = failureMemory.get(canonicalKey);
  failureMemory.set(canonicalKey, {
    reason: reason || blockedReasonFor(null),
    at: Date.now(),
    pageUrl: pageUrl || null,
    attempts: (existing ? existing.attempts : 0) + 1
  });
}

function clearFailureMemory(canonicalKey) {
  if (canonicalKey) failureMemory.delete(canonicalKey);
}

function failureMemoryEntry(canonicalKey) {
  return failureMemory.get(canonicalKey) || null;
}

// One full re-scrape cycle per page per session: after that the item is
// terminal-failed with 'unrecoverable-403'. A re-scrape is a re-harvest through
// the owning tab, not a re-request of the same string. runPageKey is funnel
// glue and stays in background.js: inside the inlined bundle scope the bare
// identifier resolves there; outside the bundle (a Node require) it does not
// exist, so derive the same key locally instead of raising a ReferenceError.
function reScrapePageKey(pageUrl) {
  if (typeof runPageKey === 'function') return runPageKey(pageUrl);
  return String(pageUrl || '').trim() || '(no page)';
}

function notePageReScrape(pageUrl) {
  const key = reScrapePageKey(pageUrl);
  reScrapeCycles.set(key, (reScrapeCycles.get(key) || 0) + 1);
}

function pageReScrapeExhausted(pageUrl) {
  const key = reScrapePageKey(pageUrl);
  return (reScrapeCycles.get(key) || 0) >= 1;
}

// Only defined in Node. In the service worker this whole file is inlined and
// `module` does not exist, so the block is skipped there.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    failureMemory,
    reScrapeCycles,
    blockedReasonFor,
    noteFailureMemory,
    clearFailureMemory,
    failureMemoryEntry,
    notePageReScrape,
    pageReScrapeExhausted
  };
}
