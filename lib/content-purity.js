// lib/content-purity.js -- content admission and quality, shared by every lane.
//
// Preview is an identity relation, never a duration. Token/tree evidence marks
// a possible preview; it becomes 'preview-superseded' only when a full sibling
// with the same canonical identity is reachable. A lone short clip remains
// content. Storyboards, ad hosts/slots and site chrome are excluded before any
// size-floor or kind rule can readmit them.
//
// Quality comparison is ordinal: original/source/raw, resolution, srcset
// density, bandwidth, then claimed size. Dedupe uses the same comparator, so a
// low first claim cannot block a materially better representation.

const CONTENT_AD_HOSTS = Object.freeze([
  'doubleclick.net', 'googlesyndication.com', 'exoclick.com', 'exdynsrv.com',
  'juicyads.com', 'trafficjunky.com', 'trafficjunky.net', 'plugrush.com',
  'adnium.com', 'popads.net', 'popcash.net', 'revcontent.com', 'outbrain.com',
  'taboola.com', 'adnxs.com', 'googleadservices.com', 'adservice.google.com'
]);

const CONTENT_PREVIEW_RE = /(?:^|[/._-])(?:preview|previews|trailer|teaser|short|thumbs?|thumbnails?|sprite|sprites|heatmap|tr\d{2,4}|pv_[0-9a-f]{8,})(?:[/._-]|$)/i;
const CONTENT_STORYBOARD_RE = /(?:^|\/)(?:storyboards?|sprites?|vtt|scrub|scrubbers)(?:\/|$)/i;
const CONTENT_CHROME_RE = /(?:^|[/._-])(?:logos?|favicons?|icons?|svg|header|footer|avatars?|performers?|android-chrome|apple-touch-icon|lqip|placeholders?|spinners?|ratings?|stars?|payment|app-?store|badges?)(?:[/._-]|$)/i;
const CONTENT_AD_TREE_RE = /(?:^|\/)(?:ads?|banners?|promo|promos|sponsored)(?:\/|$)/i;
const CONTENT_ROTATING_BANNER_RE = /(?:^|[/._-])(?:rotating|banner)[-_.]?\d+(?:[/._-]|$)/i;
const CONTENT_ORIGINAL_RE = /(?:^|[/._-])(?:original|source|raw)(?:[/._-]|$)/i;
const learnedContentAdHosts = new Set();
const contentAdEvidence = new Map();
const contentMainPosters = new Map();

function contentTools() {
  if (typeof module !== 'undefined' && module.exports) {
    const identity = require('./asset-identity.js');
    const naming = require('./media-naming.js');
    const classifier = require('./chase-classifier.js');
    return {
      identity,
      deriveVideoId: naming.deriveVideoId,
      deriveSiteName: naming.deriveSiteName,
      normalizeMediaUrl: naming.normalizeMediaUrl,
      isImageMedia: naming.isImageMedia,
      classifier,
      drops: require('./drop-classes.js').DROP_CLASSES
    };
  }
  return {
    identity: ASSET_IDENTITY,
    deriveVideoId,
    deriveSiteName,
    normalizeMediaUrl,
    isImageMedia,
    classifier: { chaseLinkPattern },
    drops: DROP_CLASSES
  };
}

function contentHostname(url) {
  try {
    return new URL(String(url || '')).hostname.toLowerCase().replace(/^www\./, '');
  } catch (error) {
    return '';
  }
}

function contentHostMatches(host, domain) {
  return Boolean(host && domain && (host === domain || host.endsWith(`.${domain}`)));
}

function learnContentAdHost(urlOrHost) {
  const host = String(urlOrHost || '').toLowerCase().replace(/^www\./, '').split('/')[0];
  if (host) learnedContentAdHosts.add(host);
  return host;
}

function clearLearnedContentAdHosts() {
  learnedContentAdHosts.clear();
  contentAdEvidence.clear();
  contentMainPosters.clear();
}

function learnContentMainPoster(posterUrl, pageUrl) {
  const poster = String(posterUrl || '');
  const page = String(pageUrl || '');
  if (poster && page) contentMainPosters.set(poster, page);
  return page || null;
}

function contentMainMediaFor(url) {
  return contentMainPosters.get(String(url || '')) || null;
}

function learnContentAdEvidence(url, dropClass) {
  const value = String(url || '');
  if (value && dropClass) contentAdEvidence.set(value, dropClass);
  return dropClass || null;
}

function contentAdDropFor(url) {
  return contentAdEvidence.get(String(url || '')) || null;
}

function contentNumber(...values) {
  for (const value of values) {
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return number;
  }
  return 0;
}

function contentQuality(item) {
  const value = item || {};
  const metadata = value.metadata && typeof value.metadata === 'object' ? value.metadata : {};
  const explicit = value.quality && typeof value.quality === 'object'
    ? value.quality
    : (value.qualityMetadata && typeof value.qualityMetadata === 'object' ? value.qualityMetadata : {});
  const url = String(value.url || '');
  let pathname = url;
  let query = '';
  try {
    const parsed = new URL(url);
    pathname = parsed.pathname;
    query = parsed.search;
  } catch (error) { /* retain the raw URL for token evidence */ }
  const qualityText = typeof value.quality === 'string' ? value.quality : '';
  const resolution = contentTools().identity.resolutionOf(url);
  const heightMatch = `${qualityText} ${pathname}`.match(/(?:^|[^0-9])(\d{3,4})p(?:[^0-9]|$)/i);
  const widthMatch = pathname.match(/(\d{3,4})x(\d{3,4})(?:[/._-]|$)/i);
  const height = contentNumber(explicit.height, value.height, metadata.height,
    resolution, heightMatch && heightMatch[1], widthMatch && widthMatch[2]);
  const width = contentNumber(explicit.width, value.width, metadata.width,
    widthMatch && widthMatch[1]);
  const bandwidth = contentNumber(explicit.bandwidth, value.bandwidth, metadata.bandwidth,
    explicit.bitrate, value.bitrate, metadata.bitrate,
    (query.match(/[?&](?:bandwidth|bitrate|br)=(\d+)/i) || [])[1]);
  const density = contentNumber(explicit.density, value.density, metadata.density);
  const codec = String(explicit.codec || value.codec || value.videoCodec || metadata.codec ||
    (query.match(/[?&](?:codec|codecs)=([^&]+)/i) || [])[1] || '').trim() || null;
  const original = explicit.original === true || value.original === true ||
    CONTENT_ORIGINAL_RE.test(pathname) || /[?&](?:quality|rendition|download|format)=(?:original|source|raw)(?:&|$)/i.test(query);
  const manifest = /\.(?:m3u8|mpd)(?:[?#]|$)/i.test(url) ||
    /mpegurl|dash\+xml/i.test(String(value.mimeType || value.contentType || ''));
  return {
    original,
    width,
    height,
    resolution: height,
    density,
    bandwidth,
    bitrate: bandwidth,
    codec,
    manifest,
    size: contentNumber(value.size, value.claimedBytes)
  };
}

// Positive means a is better. Unknown metadata never beats a known value; size
// is only the final tiebreak, never proof of resolution or identity.
function compareContentQuality(a, b) {
  const left = contentQuality(a);
  const right = contentQuality(b);
  for (const key of ['original', 'height', 'density', 'bandwidth']) {
    const av = key === 'original' ? Number(left[key]) : left[key];
    const bv = key === 'original' ? Number(right[key]) : right[key];
    if (av !== bv) return av > bv ? 1 : -1;
  }
  if (left.manifest !== right.manifest) return left.manifest ? 1 : -1;
  if (left.size !== right.size) return left.size > right.size ? 1 : -1;
  return 0;
}

function qualityMarker(item) {
  const quality = contentQuality(item);
  const bits = [];
  if (quality.original) bits.push('original');
  if (quality.height) bits.push(`${quality.height}p`);
  if (quality.density) bits.push(`${quality.density}x`);
  if (quality.bandwidth) bits.push(`${Math.round(quality.bandwidth / 1000)}kbps`);
  if (quality.codec) bits.push(quality.codec);
  return bits.length > 0 ? bits.join(' · ') : 'unknown';
}

function materialQualityUpgrade(candidate, current) {
  const next = contentQuality(candidate);
  const prior = contentQuality(current);
  if (next.original !== prior.original) return next.original;
  if (next.height !== prior.height) {
    return prior.height === 0 ? next.height > 0 : next.height - prior.height >= 120;
  }
  if (next.density !== prior.density) return next.density > prior.density;
  if (next.bandwidth !== prior.bandwidth) {
    return prior.bandwidth === 0 ? next.bandwidth > 0 : next.bandwidth >= prior.bandwidth * 1.25;
  }
  return false;
}

function selectBestVariant(items) {
  let best = null;
  for (const item of items || []) {
    if (!item || !item.url) continue;
    if (!best || compareContentQuality(item, best) > 0) best = item;
  }
  return best;
}

function parseSrcset(value, baseUrl) {
  const out = [];
  for (const part of String(value || '').split(',')) {
    const match = part.trim().match(/^(\S+)(?:\s+(\d+(?:\.\d+)?)(w|x))?$/i);
    if (!match) continue;
    try {
      const url = new URL(match[1], baseUrl).href;
      const amount = match[2] ? Number(match[2]) : 1;
      out.push({
        url,
        width: match[3] && match[3].toLowerCase() === 'w' ? amount : 0,
        height: match[3] && match[3].toLowerCase() === 'w' ? amount : 0,
        density: match[3] && match[3].toLowerCase() === 'x' ? amount : 0
      });
    } catch (error) { /* malformed candidate */ }
  }
  return out;
}

function contentIdentityKeys(item, pageUrl) {
  if (!item || !item.url) return [];
  const tools = contentTools();
  const keys = new Set();
  const imageItem = tools.isImageMedia(item);
  const preview = previewEvidence(item);
  const explicitRendition = Boolean(item.qualityMetadata || item.height || item.width ||
    item.density || item.bandwidth || item.bitrate || item.original);
  // A still URL is not a rendition merely because its leaf is numeric or its
  // container differs. Without preview/rendition evidence, each image URL is a
  // distinct asset; this preserves albums and format-specific image files.
  const metadata = item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
  const mainMedia = item.mainMedia === true || metadata.mainMedia === true || Boolean(contentMainMediaFor(item.url));
  const linkedDetail = item.chaseUrl || metadata.detailUrl || (mainMedia ? (contentMainMediaFor(item.url) || pageUrl || item.pageUrl) : null);
  if (imageItem && !preview && !explicitRendition && !linkedDetail) {
    return [`url:${tools.normalizeMediaUrl(item.url) || item.url}`];
  }
  const site = tools.deriveSiteName(pageUrl || item.pageUrl || item.url) || '';
  const derived = tools.deriveVideoId(item.url, pageUrl || item.pageUrl);
  if (derived && derived.id && (derived.fromLeaf !== false || preview)) {
    keys.add(`video:${site}:${derived.id}`);
  }
  for (const candidate of [pageUrl, item.pageUrl, metadata.detailUrl, item.chaseUrl]) {
    if (!candidate) continue;
    const ownDetail = candidate === metadata.detailUrl || candidate === item.chaseUrl || mainMedia;
    if (imageItem && !ownDetail) continue;
    try {
      const parsed = new URL(candidate);
      const found = tools.classifier.chaseLinkPattern(parsed);
      if (found.pattern) keys.add(`detail:${tools.normalizeMediaUrl(parsed.href) || parsed.href}`);
    } catch (error) { /* not a detail URL */ }
  }
  const family = tools.identity.identityFor(item.url, pageUrl || item.pageUrl || item.url);
  if (family.key) keys.add(`asset:${family.key}`);
  return [...keys];
}

function previewEvidence(item) {
  const value = item || {};
  const metadata = value.metadata && typeof value.metadata === 'object' ? value.metadata : {};
  if (metadata.detailUrl && (metadata.mainMedia !== true || contentTools().isImageMedia(value))) return true;
  const url = String(value.url || '');
  if (value.preview === true || value.isPreview === true) return true;
  if (value.segmentedLoop === true || value.mutedLowBitrate === true) return true;
  return CONTENT_PREVIEW_RE.test(url) || /[?&](?:preview|trailer|teaser)=1(?:&|$)/i.test(url);
}

function classifyContentItem(item, context = {}) {
  const value = item || {};
  const tools = contentTools();
  const url = String(value.url || '');
  const host = contentHostname(url);
  const learned = context.learnedAdHosts || learnedContentAdHosts;
  const learnedList = typeof learned.has === 'function' ? [...learned] : (Array.isArray(learned) ? learned : []);
  const adHost = CONTENT_AD_HOSTS.some(domain => contentHostMatches(host, domain)) ||
    learnedList.some(domain => contentHostMatches(host, domain));
  if (adHost) {
    learnContentAdHost(host);
    return tools.drops.AD_NETWORK;
  }
  const evidence = contentAdDropFor(url);
  if (evidence) return evidence;

  let pathname = url;
  try { pathname = new URL(url).pathname; } catch (error) { /* raw path */ }
  const animatedWebp = /\.webp(?:$|\?)/i.test(pathname) &&
    /(?:animated|preview|sprite|storyboard|thumb)/i.test(pathname);
  if (/\.vtt(?:$|\?)/i.test(pathname) || CONTENT_STORYBOARD_RE.test(pathname) || animatedWebp) {
    return tools.drops.STORYBOARD_ARTIFACT;
  }

  const metadata = value.metadata && typeof value.metadata === 'object' ? value.metadata : {};
  const container = value.container && typeof value.container === 'object' ? value.container : {};
  const inlineAd = value.adContainer === true || value.dataAd === true || value.sponsored === true ||
    metadata.adContainer === true || metadata.sponsored === true || container.ad === true ||
    container.sponsored === true || /\bdata-ad\b/i.test(String(container.id || value.containerId || ''));
  if (inlineAd) return tools.drops.AD_CREATIVE;
  if (CONTENT_ROTATING_BANNER_RE.test(pathname)) return tools.drops.AD_CREATIVE;
  if (CONTENT_AD_TREE_RE.test(pathname)) {
    return /\/(?:promo|promos|sponsored)(?:\/|$)/i.test(pathname) ? tools.drops.AD_CREATIVE : tools.drops.AD_SLOT;
  }

  // Fold the existing site-art decision into the new public class. Burned-in
  // watermarks are pixels inside content and never match this file-level gate.
  const gate = tools.identity.kindGate(value, context.pageUrl || value.pageUrl);
  if (!gate.keep || CONTENT_CHROME_RE.test(pathname)) return tools.drops.SITE_CHROME;
  return null;
}

function chasePointsElsewhere(item, context) {
  const metadata = item && item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
  const owner = item && item.chaseUrl || metadata.detailUrl;
  const current = context.pageUrl || item && item.pageUrl;
  if (!owner || !current) return false;
  try {
    return new URL(owner).href !== new URL(current).href;
  } catch (error) {
    return String(owner) !== String(current);
  }
}

// Partition a harvested batch before queueing. The best representation of each
// identity survives; preview evidence drops only when a non-preview sibling is
// present. needsDetail tells the chase scheduler to open the owner before a
// listing's lone teaser can be accepted. A preview pointing at a different
// detail URL needs that destination even when the current page is itself a detail.
function partitionContentItems(items, context = {}) {
  const keep = [];
  const drops = [];
  const groups = [];
  for (const item of items || []) {
    if (!item || !item.url) continue;
    const dropClass = classifyContentItem(item, context);
    if (dropClass) {
      drops.push({ item, dropClass });
      continue;
    }
    const keys = new Set(contentIdentityKeys(item, context.pageUrl || item.pageUrl));
    if (keys.size === 0) keys.add(`url:${item.url}`);
    const group = groups.find(candidate => contentIdentityMatch(item, candidate.items[0], keys, candidate.keys));
    if (group) {
      group.items.push(item);
      for (const key of keys) group.keys.add(key);
    } else {
      groups.push({ keys, items: [item] });
    }
  }
  const needsDetail = [];
  for (const { items: group } of groups) {
    const full = group.filter(item => !previewEvidence(item));
    if (full.length > 0) {
      for (const item of group) {
        if (previewEvidence(item)) drops.push({ item, dropClass: contentTools().drops.PREVIEW_SUPERSEDED });
      }
      const best = selectBestVariant(full);
      if (best) keep.push(best);
      for (const item of full) {
        if (item !== best) drops.push({ item, dropClass: contentTools().drops.DUPLICATE });
      }
      continue;
    }
    const best = selectBestVariant(group);
    if (!best) continue;
    if (previewEvidence(best) && (context.detailPage !== true || chasePointsElsewhere(best, context))) {
      needsDetail.push(best);
    } else {
      keep.push(best);
    }
    for (const item of group) {
      if (item !== best) drops.push({ item, dropClass: contentTools().drops.DUPLICATE });
    }
  }
  return { keep, drops, needsDetail };
}

function contentQualityEvent(dropClass, from, to, reason = null) {
  return {
    dropClass,
    from: qualityMarker(from),
    to: qualityMarker(to),
    fromQuality: contentQuality(from),
    toQuality: contentQuality(to),
    reason,
    at: Date.now()
  };
}

function contentIdentityMatch(candidate, record, candidateKeys, recordKeys) {
  const shared = [...candidateKeys].filter(key => recordKeys.has(key));
  if (shared.some(key => !key.startsWith('detail:'))) return true;
  const candidateVideo = [...candidateKeys].filter(key => key.startsWith('video:'));
  const recordVideo = [...recordKeys].filter(key => key.startsWith('video:'));
  // Different explicit video IDs outrank a broad shared detail page. Detail is
  // a fallback for preview/full pairs and otherwise unidentified assets, not a
  // reason to collapse every video on one page into one job.
  if (candidateVideo.length > 0 && recordVideo.length > 0) return false;
  if (!shared.some(key => key.startsWith('detail:'))) return false;
  if (previewEvidence(candidate) !== previewEvidence(record)) return true;
  const candidateSpecific = [...candidateKeys].some(key => !key.startsWith('detail:'));
  const recordSpecific = [...recordKeys].some(key => !key.startsWith('detail:'));
  return !candidateSpecific && !recordSpecific;
}

function contentQualityContest(candidate, records) {
  const keys = new Set(contentIdentityKeys(candidate, candidate && candidate.pageUrl));
  if (candidate && candidate.canonicalKey) keys.add(candidate.canonicalKey);
  if (candidate && candidate.assetKey) keys.add(candidate.assetKey);
  let existing = null;
  for (const record of records || []) {
    if (!record || !['pending', 'downloading', 'complete', 'hub-queued', 'queued'].includes(record.status)) continue;
    const recordKeys = new Set(contentIdentityKeys(record, record.pageUrl));
    if (record.canonicalKey) recordKeys.add(record.canonicalKey);
    if (record.assetKey) recordKeys.add(record.assetKey);
    if (!contentIdentityMatch(candidate, record, keys, recordKeys)) continue;
    if (!existing || compareContentQuality(record, existing) > 0) existing = record;
  }
  if (!existing) return { verdict: 'admit', identityKeys: [...keys], quality: contentQuality(candidate) };
  const candidatePreview = previewEvidence(candidate);
  const existingPreview = previewEvidence(existing);
  const base = {
    existing,
    identityKeys: [...keys],
    quality: contentQuality(candidate),
    existingQuality: contentQuality(existing),
    from: qualityMarker(existing),
    to: qualityMarker(candidate)
  };
  if (candidatePreview && !existingPreview) {
    return { ...base, verdict: 'drop', dropClass: contentTools().drops.PREVIEW_SUPERSEDED };
  }
  if (existingPreview && !candidatePreview) {
    return { ...base, verdict: 'upgrade', material: true };
  }
  const comparison = compareContentQuality(candidate, existing);
  const material = comparison > 0 && (existing.status !== 'complete' || materialQualityUpgrade(candidate, existing));
  return comparison > 0 && material
    ? { ...base, verdict: 'upgrade', material: true }
    : { ...base, verdict: 'duplicate', material: false };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    CONTENT_AD_HOSTS,
    learnContentAdHost,
    clearLearnedContentAdHosts,
    learnContentAdEvidence,
    contentAdDropFor,
    learnContentMainPoster,
    contentMainMediaFor,
    contentQuality,
    compareContentQuality,
    qualityMarker,
    materialQualityUpgrade,
    selectBestVariant,
    parseSrcset,
    contentIdentityKeys,
    previewEvidence,
    classifyContentItem,
    partitionContentItems,
    contentQualityContest,
    contentQualityEvent
  };
}
