// lib/adaptive-throttle.js -- per-host pacing: a token bucket plus the retry
// backoff with jitter.
//
// Extracted from background.js so this can be require()d directly instead of
// reached through a whole-sandbox VM load. Both browser targets still get one
// copy: scripts/build-background.mjs inlines this file into background.js
// between its sentinels, exactly as it does for lib/media-naming.js and cenc.js.
// Edit here, then run `node scripts/build-background.mjs` (npm run build does it).
//
// A burst of parallel chunks against one CDN is the cheapest way to earn a 429,
// and a 429 is the polite answer — the bucket exists so the polite answer is
// never needed. Non-http(s) URLs (blob:, data:, extension-internal) are
// extension-internal and are left unpaced.
const MAX_REQUESTS_PER_SECOND_PER_HOST = 10;
const TOKEN_BUCKET_REFILL_MS = 1000 / MAX_REQUESTS_PER_SECOND_PER_HOST;
const hostBuckets = new Map();
// M-118: one entry per hostname, never evicted: a long worker life against a
// long tail of one-hit hosts grows the map without bound. Idle hosts leave
// after ten minutes; the sweep runs at most once a minute because it is a
// loop over the whole map and the map is the thing being bounded.
const HOST_BUCKET_IDLE_MS = 10 * 60 * 1000;
const HOST_BUCKET_SWEEP_MS = 60 * 1000;
let lastBucketSweep = 0;

const throttleHosts = (typeof module !== 'undefined' && module.exports)
  ? require('./host-normalizer.js')
  : { normalizeHost };

async function paceForHost(url) {
  let host;
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return;
    }
    host = throttleHosts.normalizeHost(parsed.host);
  } catch (error) {
    return;
  }

  const now = Date.now();
  let bucket = hostBuckets.get(host);
  if (!bucket) {
    bucket = { tokens: MAX_REQUESTS_PER_SECOND_PER_HOST, lastRefill: now };
    hostBuckets.set(host, bucket);
  }
  bucket.lastSeen = now;
  if (now - lastBucketSweep > HOST_BUCKET_SWEEP_MS) {
    lastBucketSweep = now;
    for (const [seenHost, seenBucket] of hostBuckets) {
      if (now - (seenBucket.lastSeen || seenBucket.lastRefill) > HOST_BUCKET_IDLE_MS) {
        hostBuckets.delete(seenHost);
      }
    }
  }
  const elapsed = now - bucket.lastRefill;
  bucket.tokens = Math.min(
    MAX_REQUESTS_PER_SECOND_PER_HOST,
    bucket.tokens + elapsed / TOKEN_BUCKET_REFILL_MS);
  bucket.lastRefill = now;

  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    return;
  }
  // Not enough budget: wait for the next token, then consume it.
  const waitMs = Math.ceil((1 - bucket.tokens) * TOKEN_BUCKET_REFILL_MS);
  await new Promise(resolve => setTimeout(resolve, waitMs));
  bucket.tokens = 0;
}

// Exponential with jitter (non-zero variance: a fixed cadence is itself a bot
// signal), and a server-stated Retry-After always wins.
function retryBackoffMs(attempt, retryAfterMs) {
  const base = Math.min(30000, 1000 * Math.pow(2, attempt));
  const jitter = Math.floor(Math.random() * (base / 2 + 250));
  const retryAfter = Number(retryAfterMs) || 0;
  return Math.max(retryAfter, base + jitter);
}

// Only defined in Node. In the service worker this whole file is inlined and
// `module` does not exist, so the block is skipped there.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    MAX_REQUESTS_PER_SECOND_PER_HOST,
    TOKEN_BUCKET_REFILL_MS,
    hostBuckets,
    paceForHost,
    retryBackoffMs
  };
}
