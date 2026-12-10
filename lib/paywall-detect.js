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

// The strongest signals (JSON-LD access model, player preview flags) live *inside*
// script bodies, which the markup scan strips so that ordinary JS mentioning the
// word "paywall" cannot trip the detector. Harvest the script text first:
// application/ld+json blocks and inline player-config assignments are the two
// shapes that carry a paywall signal, so they are scanned before they leave.
const LD_JSON_BLOCKS = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
// A global assignment whose right-hand side is a JSON-shaped object: the
// framework's player config (window.playerConfig = {...}, __PRELOADED_STATE__ = ...).
const PLAYER_CONFIG_GLOBALS =
  /\b(?:window\.)?(?:[A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)?\s*=\s*(\{[\s\S]*?\})\s*;?\s*(?:<\/script>|$)/g;

function scriptSignalText(raw) {
  const parts = [];
  let match;
  LD_JSON_BLOCKS.lastIndex = 0;
  while ((match = LD_JSON_BLOCKS.exec(raw)) !== null) {
    parts.push(match[1]);
  }
  PLAYER_CONFIG_GLOBALS.lastIndex = 0;
  // Bound the pass: a pathological page can nest huge objects; the signal, if
  // present, is near the top of the config.
  while ((match = PLAYER_CONFIG_GLOBALS.exec(raw)) !== null && parts.join('').length < 200000) {
    parts.push(match[1].slice(0, 20000));
  }
  return parts.join('\n');
}

function paywallSignals(html) {
  const raw = String(html || '');
  // M-73: the patterns scanned every byte, script and style included: a page
  // whose JS merely mentioned the word paywall tripped the detector. Markup is
  // kept — the meta tags are signals — but ordinary script and style bodies are
  // not copy, so they leave the scan. The JSON-LD and player-config bodies are
  // the exception: they are scanned separately, where the real signals live.
  const markup = raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ');
  // A whole input that is itself a JSON config blob (the documented unit case)
  // carries no <script> wrapper, so the script harvest is empty; scan the raw
  // text too so a bare config still reports. A full page's markup never matches
  // these JSON-shaped patterns, so the extra pass is inert there.
  const scriptText = scriptSignalText(raw) + '\n' + raw;
  // The schema and preview-config patterns are JSON-shaped; they can only match
  // inside config/script bodies, so run them over the harvested text, not the
  // markup alone.
  const reasons = [];
  if (PAYWALL_SCHEMA_PATTERNS.some((re) => re.test(scriptText))) reasons.push('schema');
  if (markup.length >= 10) {
    if (PAYWALL_META_PATTERNS.some((re) => re.test(markup))) reasons.push('meta');
    if (PAYWALL_CLASS_PATTERNS.some((re) => re.test(markup))) reasons.push('markup');
  }
  const preview = PREVIEW_CONFIG_PATTERNS.some((re) => re.test(scriptText));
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
