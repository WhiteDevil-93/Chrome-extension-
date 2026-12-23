// lib/asset-identity.js -- Phase 1 of docs/VDH-PARITY-PLAN.md: capture-side
// consolidation and stable asset identity.
//
// Quality variants of one asset (the 360p/720p/1080p renditions of one
// manifest, a low-quality <video> fallback sitting beside the real stream)
// are the same asset arriving at different moments. Per-batch dedup let them
// fan out across events -- the 284x160 class. This module gives capture one
// answer per asset:
//
//   identity  the asset's own site plus its family: canonical path with the
//             rendition suffix and extension stripped -- token churn,
//             rendition churn and packaging churn (manifest vs progressive)
//             collapse to one key, siblings and chrome do not;
//   consolidate  per identity keep the best variant seen (resolution first,
//             size second, capture order last), losers folded and counted;
//   kindGate  site chrome (logos, banners, emoji, avatars, sprites, og-image,
//             placeholders) is refused at capture, not filtered later.
//
// Loaded three ways, same as the other lib modules: inlined into background.js
// by scripts/build-background.mjs, require()d by tests, and as a plain script
// by popup.html.
// The drop-classes vocabulary is the single source for why an asset stopped;
// reference it, never retype it. Node gets the require, the bundle gets the
// inlined const from lib/drop-classes.js (earlier in MODULES order).
const DROP_VOCAB = (typeof module !== 'undefined' && module.exports)
  ? require('./drop-classes.js').DROP_CLASSES
  : (typeof DROP_CLASSES !== 'undefined' ? DROP_CLASSES : null);

const ASSET_IDENTITY = Object.freeze({
  // Query names that change per request without changing the asset. Mirrors
  // the volatile-param list the download engine strips before naming.
  VOLATILE_QUERY: Object.freeze([
    'rnd', 'rand', 'random', 'token', 'ts', 'time', 'timestamp', '_',
    'license_code', 'expire', 'expires', 'expiry', 'signature', 'sig',
    'auth', 'nonce', 'sign', 'exp', 'acl', 'auth_key', 'authmod', 'ipoverride',
    'hmac', 'md5', 'policy', 'hdnts', 'keypairid', 'key_pair_id',
    'x-amz-credential', 'x-amz-date', 'x-amz-security-token', 'x-goog-credential',
    'x-goog-date', 'x-goog-signature', 'x-goog-expires',
  ]),

  // Site chrome, not content: the "not logos, banners, emoji" gate at capture.
  CHROME_RE: /(?:^|[/._-])(?:logo|banners?|covers?|emoji|avatars?|sprites?|favicon|og-image|placeholder|spinner|loading|badge|icons?)(?:[/._-]|$)/i,

  // Same-origin ad slots and the usual third-party ad hosts. Keep this as a
  // path-segment check, not a substring check: real videos often contain "ad"
  // inside a slug, while /ads/ and /ad/ are explicit ad containers.
  AD_PATH_RE: /(?:^|\/)(?:ads?|advert(?:ising)?|sponsor(?:ed)?|promoted)(?:[/._-]|$)/i,
  AD_HOST_RE: /(?:^|\.)(?:doubleclick\.net|googlesyndication\.com|adnxs\.com|googleadservices\.com|adservice\.google\.com|creative\.sexchatters\.com|exdynsrv\.com)$/i,

  // Ad landing pages carry their own context even when the CDN URL is clean.
  AD_PAGE_RE: /(?:^|[?&])(?:trafficType=interstitial|usePreroll=1|campaignType=easylink|creativeId=|smartpopId=|masterSmartpopId=|idzone=)/i,

  // Rendition height in a url: 1080p, 1920x1080, _720. Null when absent.
  resolutionOf(url) {
    const text = String(url || '');
    const match = text.match(/(\d{3,4})p(?=[._/?#]|$)/i)
      || text.match(/x(\d{3,4})(?=[._/?#]|$)/)
      || text.match(/[._-](\d{3,4})(?=[._/?#]|$)/);
    if (!match) return null;
    const value = Number(match[1]);
    return value >= 144 && value <= 4320 ? value : null;
  },

  // The url with volatile query params removed and the rest sorted, so two
  // fetches of one asset canonicalize identically.
  canonicalUrl(url) {
    let parsed;
    try {
      parsed = new URL(String(url || ''), 'https://relative.invalid/');
    } catch {
      return String(url || '');
    }
    const volatile = new Set(ASSET_IDENTITY.VOLATILE_QUERY);
    const kept = [];
    for (const [name, value] of parsed.searchParams.entries()) {
      if (!volatile.has(name.toLowerCase())) kept.push(`${name}=${value}`);
    }
    kept.sort();
    const query = kept.length ? `?${kept.join('&')}` : '';
    return `${parsed.pathname}${query}`;
  },

  // djb2-xor, 32-bit hex: deterministic, dependency-free, good enough to key
  // a canonical url that never becomes a filename.
  hash64(text) {
    let hash = 5381;
    const str = String(text || '');
    for (let i = 0; i < str.length; i += 1) {
      hash = ((hash * 33) ^ str.charCodeAt(i)) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
  },

  // The video id a page URL names, or null: /video/<slug>, /watch/<id>,
  // /gifs/<slug>, /videos/<id>, /v/<id>.
  videoIdFor(pageUrl) {
    const match = String(pageUrl || '').match(
      /\/(?:video|videos|watch|gifs|v)\/([A-Za-z0-9_-]{4,64})(?:[/?#]|$)/);
    return match ? match[1] : null;
  },

  siteFor(url) {
    try {
      return new URL(String(url || '')).hostname.toLowerCase();
    } catch {
      return '';
    }
  },

  // The asset's family: directory plus the basename stripped of its rendition
  // suffix (_1080p, .720p, _720x404, .1080) and of its extension, so the
  // manifest, its renditions and the progressive file of one asset are one
  // family while a sibling asset or a logo is another.
  familyOf(url) {
    const canonical = ASSET_IDENTITY.canonicalUrl(url);
    const slash = canonical.lastIndexOf('/');
    const dir = canonical.slice(0, slash + 1);
    const base = canonical.slice(slash + 1);
    const stem = base
      .replace(/\.[A-Za-z0-9]{2,5}$/, '')
      .replace(/(?:[._-]|\b)?\d{3,4}(?:p|x\d{3,4})?(?:\.\d+)?$/i, '');
    return { dir, stem: stem || base };
  },

  // One entry per asset: the asset's own site plus its family. Token churn,
  // rendition churn and packaging churn (manifest vs progressive) collapse to
  // one key; siblings and chrome do not. The page's video id is reporting
  // context, not part of the key: a listing page names many assets and must
  // not fold them into one.
  identityFor(url, pageUrl) {
    const site = ASSET_IDENTITY.siteFor(url);
    const family = ASSET_IDENTITY.familyOf(url);
    const canonical = ASSET_IDENTITY.canonicalUrl(url);
    return {
      site,
      videoId: ASSET_IDENTITY.videoIdFor(pageUrl),
      canonical,
      key: `${site}|${family.dir}${family.stem}`,
    };
  },

  // The page's own asset out of a batch: best variant per identity, first
  // appearance order, variant count attached. Input order is capture order.
  consolidate(assets, pageUrl) {
    const order = [];
    const byKey = new Map();
    for (const asset of assets || []) {
      if (!asset || !asset.url) continue;
      const identity = ASSET_IDENTITY.identityFor(asset.url, pageUrl);
      const existing = byKey.get(identity.key);
      if (!existing) {
        byKey.set(identity.key, { asset, identity, variants: 1 });
        order.push(identity.key);
        continue;
      }
      existing.variants += 1;
      if (ASSET_IDENTITY.better(asset, existing.asset)) existing.asset = asset;
    }
    return order.map((key) => {
      const entry = byKey.get(key);
      return { ...entry.asset, variants: entry.variants, identity: entry.identity };
    });
  },

  // Resolution first, size second, capture order last.
  better(candidate, current) {
    const rank = (asset) => {
      const resolution = ASSET_IDENTITY.resolutionOf(asset && asset.url);
      const size = Number(asset && asset.size) || 0;
      return [(resolution || 0), size];
    };
    const [candidateRank, candidateSize] = rank(candidate);
    const [currentRank, currentSize] = rank(current);
    if (candidateRank !== currentRank) return candidateRank > currentRank;
    return candidateSize > currentSize;
  },

  // Capture-time kind gate: site chrome is refused here, named, and never
  // reaches the queue. Returns {keep, drop} with the drop-classes vocabulary.
  isAdAsset(asset, pageUrl) {
    const url = String((asset && asset.url) || '');
    const metadata = asset && asset.metadata;
    const contextUrl = String(pageUrl || (asset && (
      asset.pageUrl || asset.referer ||
      (metadata && typeof metadata === 'object' && (metadata.pageUrl || metadata.referer)) ||
      ''
    )) || '');
    for (const candidate of [url, contextUrl].filter(Boolean)) {
      try {
        const parsed = new URL(candidate);
        if (ASSET_IDENTITY.AD_PATH_RE.test(parsed.pathname) ||
            ASSET_IDENTITY.AD_HOST_RE.test(parsed.hostname) ||
            ASSET_IDENTITY.AD_PAGE_RE.test(parsed.search)) return true;
      } catch {
        if (ASSET_IDENTITY.AD_PATH_RE.test(candidate) ||
            ASSET_IDENTITY.AD_PAGE_RE.test(candidate)) return true;
      }
    }
    return false;
  },

  kindGate(asset, pageUrl) {
    const url = String((asset && asset.url) || '');
    if (ASSET_IDENTITY.CHROME_RE.test(url) || ASSET_IDENTITY.isAdAsset(asset, pageUrl)) {
      return { keep: false, drop: DROP_VOCAB ? DROP_VOCAB.SITE_ART : null };
    }
    return { keep: true, drop: null };
  },
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = ASSET_IDENTITY;
}