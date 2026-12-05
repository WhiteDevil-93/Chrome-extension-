// lib/paywall-detect.js -- does this page sell access to what it is showing?
//
// The bypasses beat transport defences (referer, CORS, header gates, expiring
// signatures, cookie checks) because they ride the tab's own session. None of
// them can mint entitlement. What they *can* do is tell the difference between
// "the page is showing me the file" and "the page is showing me a trailer and
// wants money", so the popup can say which, and the ledger can record it when
// a short file lands from a page that was flagged.
//
// Signal classes, strongest first:
//   schema  -- JSON-LD or microdata that states the access model outright
//   meta    -- og/paywall meta tags
//   class   -- paywall / subscriber / member-marked containers
// No signal means "not paywalled", never "free": absence proves nothing.
const PAYWALL_SCHEMA_PATTERNS = [
  /"isAccessibleForFree"\s*:\s*(?:false|"False")/i,
  /"type"\s*:\s*"Paywall"/i,
  /"hasPart"\s*:\s*\{[^}]*"isAccessibleForFree"\s*:\s*false/i
];

const PAYWALL_META_PATTERNS = [
  /<meta[^>]+(?:property|name)=["'](?:article:)?isAccessibleForFree["'][^>]+content=["']\s*false/i,
  /<meta[^>]+(?:property|name)=["'](?:og:)?paywall["'][^>]+content=["']\s*(?:true|1)["']/i,
  /<meta[^>]+name=["'](?:subscriber|premium|paid)["']/i
];

const PAYWALL_CLASS_PATTERNS = [
  /class=["'][^"']*\b(?:paywall|paywall-content|subscriber-only|premium-content|members-only)\b/i
];

// Player config that carries an explicit preview/teaser marker next to the source.
const PREVIEW_CONFIG_PATTERNS = [
  /"isPreview"\s*:\s*true/i,
  /"preview"\s*:\s*true/i,
  /"access"\s*:\s*"(?:preview|teaser|trailer)"/i
];

function paywallSignals(html) {
  const raw = String(html || '');
  // M-73: the patterns scanned every byte, script and style included: a page
  // whose JS merely mentioned the word paywall tripped the detector. Markup is
  // kept — the meta tags and the JSON-LD block are signals — but ordinary
  // script and style bodies are not copy, so they leave the scan.
  const text = raw
    .replace(/<script(?![^>]*ld\+json)[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ');
  if (text.length < 10) {
    return { paywalled: false, preview: false, reasons: [] };
  }
  const reasons = [];
  if (PAYWALL_SCHEMA_PATTERNS.some((re) => re.test(text))) reasons.push('schema');
  if (PAYWALL_META_PATTERNS.some((re) => re.test(text))) reasons.push('meta');
  if (PAYWALL_CLASS_PATTERNS.some((re) => re.test(text))) reasons.push('markup');
  const preview = PREVIEW_CONFIG_PATTERNS.some((re) => re.test(text));
  if (preview) reasons.push('preview-config');
  return { paywalled: reasons.length > 0, preview, reasons };
}

// A file that arrives from a paywalled page and is this much smaller than the
// player claimed is a trailer, not the scene.
const PREVIEW_SIZE_RATIO = 0.5;
const PREVIEW_MIN_SECONDS = 90;

function looksLikePreview({ paywalled, bytes, claimedBytes, seconds }) {
  if (!paywalled) return false;
  if (Number.isFinite(seconds) && seconds > 0 && seconds < PREVIEW_MIN_SECONDS) return true;
  if (Number.isFinite(claimedBytes) && claimedBytes > 0 && Number.isFinite(bytes) &&
      bytes < claimedBytes * PREVIEW_SIZE_RATIO) {
    return true;
  }
  return false;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { paywallSignals, looksLikePreview, PREVIEW_SIZE_RATIO, PREVIEW_MIN_SECONDS };
}
