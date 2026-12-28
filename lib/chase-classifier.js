// lib/chase-classifier.js -- one-hop video-detail link classification.
//
// The listing is the grammar teacher: pattern frequency and thumbnail context
// are measured from its own link population. Strong links need a pattern seen
// at least twice AND a thumbnail/poster in the same container. Every other
// grammatical link stays weak until a cheap page-lane peek confirms og:video.
// Navigation and assets never become chase work merely because they are numerous.

const CHASE_PATTERNS = Object.freeze({
  WATCH: 'watch-query',
  VIDEO: 'video',
  VIDEOS: 'videos-slug-id',
  VIEW: 'view',
  EMBED: 'embed',
  NUMERIC: 'numeric-terminal',
  SLUG_ID: 'slug-id'
});

const CHASE_DROP_PARAM = /^(?:utm_[a-z0-9_]+|sort|order|orderby|page|p|ref|referrer|source|campaign|fbclid|gclid)$/i;
const CHASE_ASSET_PATH = /\.(?:mp4|webm|m4v|mkv|mov|mp3|m4a|ogg|opus|m3u8|mpd|ts|m4s|jpe?g|png|webp|avif|gif|svg|css|js|json|xml|ico)(?:$|\/)/i;
const CHASE_NAV_PATH = /(?:^|\/)(?:login|signin|signout|signup|register|account|settings|profile|profiles|author|authors|model|models|performer|performers|pornstar|pornstars|channel|channels|tag|tags|category|categories|search|page|pages|playlists?|rewind|about|faq|contact|upload|uploads)(?:\/|$)/i;
const CHASE_AD_HOST = /(?:^|\.)(?:doubleclick\.net|googlesyndication\.com|adnxs\.com|googleadservices\.com|adservice\.google\.com|adserver\.com|tracking\.com|analytics\.com|exdynsrv\.com)$/i;
const CHASE_SIBLING_LABEL = /^(?:www|m|mobile|media|video|videos|view|watch)$/i;

function chaseHosts(url, pageUrl, knownHosts = []) {
  let link;
  let page;
  try {
    link = new URL(String(url || ''), pageUrl);
    page = new URL(String(pageUrl || ''));
  } catch (error) {
    return { ok: false, reason: 'bad-url' };
  }
  if (!/^https?:$/.test(link.protocol)) return { ok: false, reason: 'scheme' };
  const host = link.hostname.toLowerCase().replace(/^www\./, '');
  const source = page.hostname.toLowerCase().replace(/^www\./, '');
  const known = new Set((knownHosts || []).map(value => String(value).toLowerCase().replace(/^www\./, '')));
  if (host === source || known.has(host) || known.has(link.hostname.toLowerCase())) {
    return { ok: true, link, page };
  }
  const sourceParts = source.split('.');
  const hostParts = host.split('.');
  const sameRegistrable = sourceParts.length >= 2 && hostParts.length >= 2 &&
    sourceParts.slice(-2).join('.') === hostParts.slice(-2).join('.');
  const sibling = sameRegistrable && hostParts.length === sourceParts.length + 1 &&
    CHASE_SIBLING_LABEL.test(hostParts[0]);
  return sibling ? { ok: true, link, page } : { ok: false, reason: 'host' };
}

// Returns the detail grammar and the id it carries. Exclusions are deliberately
// decided before the numeric/slug fallback so /account/12345 is not a video.
function chaseLinkPattern(candidate) {
  let url;
  try {
    url = candidate instanceof URL ? candidate : new URL(String(candidate || ''));
  } catch (error) {
    return { pattern: null, id: null, reason: 'bad-url' };
  }
  const path = url.pathname;
  const lower = path.toLowerCase();
  if (CHASE_AD_HOST.test(url.hostname)) return { pattern: null, id: null, reason: 'ad-host' };
  if (CHASE_ASSET_PATH.test(lower)) return { pattern: null, id: null, reason: 'asset' };
  if (CHASE_NAV_PATH.test(lower)) return { pattern: null, id: null, reason: 'navigation' };

  let match = lower.match(/^\/watch\/?$/);
  if (match && (url.searchParams.get('v') || url.searchParams.get('viewkey'))) {
    return { pattern: CHASE_PATTERNS.WATCH, id: url.searchParams.get('v') || url.searchParams.get('viewkey') };
  }
  match = path.match(/\/video\/([^/]+)\/?$/i);
  if (match) return { pattern: CHASE_PATTERNS.VIDEO, id: decodeURIComponent(match[1]) };
  match = path.match(/\/videos\/([a-z0-9][a-z0-9-]*-(?:\d{3,}|[0-9a-f]{6,}))\/?$/i);
  if (match) return { pattern: CHASE_PATTERNS.VIDEOS, id: decodeURIComponent(match[1]) };
  match = path.match(/\/view\/([^/]+)\/?$/i);
  if (match) return { pattern: CHASE_PATTERNS.VIEW, id: decodeURIComponent(match[1]) };
  match = path.match(/\/embed\/([^/]+)\/?$/i);
  if (match) return { pattern: CHASE_PATTERNS.EMBED, id: decodeURIComponent(match[1]) };
  match = path.match(/\/(\d{3,})\/?$/);
  if (match) return { pattern: CHASE_PATTERNS.NUMERIC, id: match[1] };
  match = path.match(/\/([a-z0-9]+(?:-[a-z0-9]+)*-(?:\d{3,}|[0-9a-f]{6,}))\/?$/i);
  if (match) return { pattern: CHASE_PATTERNS.SLUG_ID, id: decodeURIComponent(match[1]) };

  const queryOnly = ['page', 'p', 'sort', 'order', 'orderby', 'search', 'q', 'tag', 'category']
    .some(key => url.searchParams.has(key));
  return { pattern: null, id: null, reason: queryOnly ? 'navigation-query' : 'grammar' };
}

function chaseDetailUrl(url, found, counts) {
  const cleaned = new URL(url.href);
  cleaned.hash = '';
  for (const key of [...cleaned.searchParams.keys()]) {
    if (CHASE_DROP_PARAM.test(key)) cleaned.searchParams.delete(key);
  }
  if (found.pattern !== CHASE_PATTERNS.EMBED) return cleaned.href;

  // An embed is a player, not the canonical detail page. Unwrap it into the
  // detail grammar the listing itself uses; preserve the embed only when the
  // tab offered no alternative grammar to infer.
  const id = encodeURIComponent(found.id || '');
  const priority = [CHASE_PATTERNS.WATCH, CHASE_PATTERNS.VIDEO, CHASE_PATTERNS.VIEW,
    CHASE_PATTERNS.VIDEOS, CHASE_PATTERNS.NUMERIC, CHASE_PATTERNS.SLUG_ID];
  const target = priority.find(pattern => (counts[pattern] || 0) > 0);
  if (!target) return cleaned.href;
  if (target === CHASE_PATTERNS.WATCH) {
    cleaned.pathname = '/watch';
    cleaned.search = `?v=${id}`;
  } else {
    const directory = target === CHASE_PATTERNS.VIDEO ? 'video'
      : target === CHASE_PATTERNS.VIEW ? 'view'
        : target === CHASE_PATTERNS.VIDEOS ? 'videos' : 'video';
    cleaned.pathname = `/${directory}/${id}`;
    cleaned.search = '';
  }
  return cleaned.href;
}

function chaseLinkInput(entry, pageUrl) {
  const value = typeof entry === 'string' ? { url: entry } : (entry || {});
  const raw = String(value.url || value.href || '');
  let url;
  try {
    url = new URL(raw, pageUrl);
  } catch (error) {
    return { ...value, url: raw, valid: false };
  }
  const container = value.container || {};
  const metadata = value.metadata || {};
  const thumbnail = value.thumbnail || value.poster || container.thumbnail || container.poster || null;
  return {
    ...value,
    url: url.href,
    title: value.title || metadata.title || metadata.alt || null,
    thumbnail,
    hasMediaThumb: value.hasMediaThumb === true || value.containerMedia === true ||
      Boolean(thumbnail || container.hasMediaThumb || container.mediaThumb),
    metadata
  };
}

function classifyChaseLinks(entries, pageUrl, options = {}) {
  const inputs = (entries || []).map(entry => chaseLinkInput(entry, pageUrl));
  const counts = {};
  const parsed = inputs.map(entry => {
    const hosts = chaseHosts(entry.url, pageUrl, options.knownHosts || []);
    const found = hosts.ok ? chaseLinkPattern(hosts.link) : { pattern: null, id: null, reason: hosts.reason };
    if (found.pattern) counts[found.pattern] = (counts[found.pattern] || 0) + 1;
    return { entry, hosts, found };
  });
  const byKey = new Map();
  const excluded = [];
  for (const item of parsed) {
    const { entry, hosts, found } = item;
    if (!entry.valid && entry.valid !== undefined) {
      excluded.push({ ...entry, reason: 'bad-url' });
      continue;
    }
    if (!hosts.ok || !found.pattern) {
      excluded.push({ ...entry, reason: found.reason || hosts.reason || 'grammar' });
      continue;
    }
    const url = chaseDetailUrl(hosts.link, found, counts);
    let self = false;
    try {
      self = url === new URL(pageUrl).href;
    } catch (error) { /* an invalid page URL cannot be a self-link */ }
    if (self) {
      excluded.push({ ...entry, url, reason: 'self' });
      continue;
    }
    const prior = byKey.get(url);
    if (prior) {
      prior.hasMediaThumb = prior.hasMediaThumb || entry.hasMediaThumb;
      prior.thumbnail = prior.thumbnail || entry.thumbnail;
      prior.title = prior.title || entry.title;
      prior.metadata = { ...entry.metadata, ...prior.metadata };
      prior.sources.push(entry.url);
      continue;
    }
    byKey.set(url, {
      ...entry,
      url,
      canonicalKey: url,
      pattern: found.pattern,
      patternId: found.id,
      sources: [entry.url]
    });
  }

  // Frequency is distinct canonical links, not repeated sightings of one URL.
  // Two copies of a singleton must not manufacture the "seen >=2x" confidence.
  const uniqueCounts = {};
  for (const entry of byKey.values()) {
    uniqueCounts[entry.pattern] = (uniqueCounts[entry.pattern] || 0) + 1;
  }
  const qualified = [];
  const weak = [];
  for (const entry of byKey.values()) {
    const repeated = (uniqueCounts[entry.pattern] || 0) >= 2;
    const strong = repeated && entry.hasMediaThumb;
    const classified = {
      ...entry,
      confidence: strong ? 'strong' : 'weak',
      repeated,
      needsProbe: !strong
    };
    if (strong) qualified.push(classified);
    else weak.push(classified);
  }
  return { qualified, weak, excluded, patterns: uniqueCounts, total: inputs.length };
}

function scoreChaseClassification(classified, annotations) {
  const expected = new Map((annotations || []).map(entry => [
    String(entry.url || entry), entry.chaseable !== false
  ]));
  const actual = new Set((classified.qualified || []).map(entry => entry.url));
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (const [url, chaseable] of expected) {
    if (chaseable && actual.has(url)) tp += 1;
    else if (chaseable) fn += 1;
    else if (actual.has(url)) fp += 1;
  }
  const precision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 1 : tp / (tp + fn);
  return { tp, fp, fn, precision, recall };
}

// Serialized into every frame by chrome.scripting. It cannot close over the
// module: DOM, shadow roots and framework stores are walked inside the page.
// iframes are covered by the caller's allFrames injection; shadow roots recurse
// here. The same read supplies destination naming metadata.
function collectChasePageData() {
  const links = [];
  const media = [];
  const clean = value => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  const attr = (node, name) => {
    try { return clean(node && node.getAttribute && node.getAttribute(name)); } catch (error) { return ''; }
  };
  const pageMetadata = {
    title: clean(document.title) || null,
    ogTitle: null,
    ogType: null,
    jsonLdName: null,
    nextDataAlt: null
  };
  const ogTitle = document.querySelector('meta[property="og:title"],meta[name="twitter:title"]');
  const ogType = document.querySelector('meta[property="og:type"]');
  pageMetadata.ogTitle = attr(ogTitle, 'content') || null;
  pageMetadata.ogType = attr(ogType, 'content') || null;

  const walkObject = (value, visit, depth = 0, seen = new Set()) => {
    if (!value || typeof value !== 'object' || depth > 7 || seen.has(value)) return;
    seen.add(value);
    visit(value);
    for (const child of Object.values(value)) {
      if (child && typeof child === 'object') walkObject(child, visit, depth + 1, seen);
    }
  };
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const data = JSON.parse(script.textContent || 'null');
      walkObject(data, entry => {
        const type = String(entry['@type'] || entry.type || '');
        if (!pageMetadata.jsonLdName && /video/i.test(type)) {
          pageMetadata.jsonLdName = clean(entry.name || entry.headline || entry.title) || null;
        }
      });
    } catch (error) { /* malformed structured data is common */ }
  }
  const frameworkRoots = [];
  const next = document.querySelector('script#__NEXT_DATA__');
  if (next) {
    try { frameworkRoots.push(JSON.parse(next.textContent || 'null')); } catch (error) { /* fall through */ }
  }
  frameworkRoots.push(window.__NUXT__, window.INITIAL_STATE);
  for (const root of frameworkRoots) {
    if (!root) continue;
    walkObject(root, entry => {
      if (!pageMetadata.nextDataAlt) {
        pageMetadata.nextDataAlt = clean(entry.alt || entry.altText || entry.alt_description || entry.title || entry.name) || null;
      }
      for (const value of Object.values(entry)) {
        if (typeof value !== 'string' || value.length > 2048) continue;
        if (!/^(?:https?:\/\/|\/)/i.test(value)) continue;
        try {
          const url = new URL(value, location.href);
          if (!/^https?:$/.test(url.protocol)) continue;
          links.push({ url: url.href, title: pageMetadata.nextDataAlt, hasMediaThumb: false, metadata: { nextDataAlt: pageMetadata.nextDataAlt } });
        } catch (error) { /* not a URL */ }
      }
    });
  }

  const metadataFor = (node, container) => {
    const scope = container || node;
    const figcaption = scope && scope.querySelector && scope.querySelector('figcaption');
    const figure = scope && scope.closest && scope.closest('figure');
    const figureCaption = figure && figure.querySelector && figure.querySelector('figcaption');
    const detailAnchor = scope && scope.closest && scope.closest('a[href]') ||
      scope && scope.querySelector && scope.querySelector('a[href]');
    let detailUrl = null;
    try {
      const href = attr(detailAnchor, 'href');
      if (href) detailUrl = new URL(href, location.href).href;
    } catch (error) { /* no usable detail link */ }
    const metadata = {
      detailUrl,
      figcaption: clean(figcaption && figcaption.textContent) || null,
      figure: clean(figureCaption && figureCaption.textContent) || null,
      alt: attr(node, 'alt') || attr(scope, 'alt') || attr(scope, 'title') || null,
      ariaLabel: attr(node, 'aria-label') || attr(scope, 'aria-label') || null,
      datasetName: attr(node, 'data-name') || attr(node, 'data-title') || attr(scope, 'data-title') || null,
      jsonLdName: pageMetadata.jsonLdName,
      nextDataAlt: pageMetadata.nextDataAlt,
      title: attr(node, 'title') || clean(node && node.textContent).slice(0, 180) || null
    };
    if (node.closest && node.closest('.gff-player, .jtg-watch, .watch-main, .video-container')) {
      metadata.mainMedia = true;
    }
    return metadata;
  };
  const walkDom = root => {
    if (!root || !root.querySelectorAll) return;
    for (const anchor of root.querySelectorAll('a[href]')) {
      const raw = attr(anchor, 'href');
      if (!raw || /^(?:javascript|mailto|data):|^#/i.test(raw)) continue;
      try {
        const url = new URL(raw, location.href);
        if (!/^https?:$/.test(url.protocol)) continue;
        const container = anchor.closest && anchor.closest('article,figure,li,[data-title],[data-video-id],[data-id]');
        const thumb = container && container.querySelector && container.querySelector('img[src],video[poster],[poster]');
        const thumbnail = thumb ? (thumb.currentSrc || thumb.src || attr(thumb, 'poster') || attr(thumb, 'src')) : null;
        links.push({
          url: url.href,
          title: attr(anchor, 'title') || attr(anchor, 'aria-label') || clean(anchor.textContent).slice(0, 180) || null,
          thumbnail: thumbnail ? new URL(thumbnail, location.href).href : null,
          hasMediaThumb: Boolean(thumb),
          metadata: metadataFor(anchor, container)
        });
      } catch (error) { /* bad href */ }
    }
    for (const node of root.querySelectorAll('video,audio,source,img,meta[property="og:video"],meta[property="og:video:url"]')) {
      const container = node.closest && node.closest('article,figure,li,[data-title],[data-video-id],[data-id]');
      const metadata = metadataFor(node, container);
      const srcset = attr(node, 'srcset') || String(node.srcset || '');
      for (const part of srcset.split(',')) {
        const match = part.trim().match(/^(\S+)(?:\s+(\d+(?:\.\d+)?)(w|x))?$/i);
        if (!match) continue;
        try {
          const url = new URL(match[1], location.href);
          const amount = match[2] ? Number(match[2]) : 1;
          const widthDescriptor = match[3] && match[3].toLowerCase() === 'w';
          media.push({
            url: url.href,
            metadata,
            width: widthDescriptor ? amount : 0,
            height: widthDescriptor ? amount : 0,
            density: !widthDescriptor && match[3] ? amount : 0
          });
        } catch (error) { /* malformed srcset candidate */ }
      }
      const raw = node.currentSrc || node.src || attr(node, 'src') || attr(node, 'content');
      if (!raw) continue;
      try {
        const url = new URL(raw, location.href);
        const poster = attr(node, 'poster');
        media.push({
          url: url.href,
          metadata,
          thumbnail: poster ? new URL(poster, location.href).href : null
        });
      } catch (error) { /* bad media URL */ }
    }
    for (const node of root.querySelectorAll('*')) {
      if (node.shadowRoot) walkDom(node.shadowRoot);
    }
  };
  walkDom(document);
  return {
    links: links.slice(0, 2000),
    media: media.slice(0, 500),
    pageMetadata,
    href: location.href
  };
}

// Serialized quiet-period barrier for source and destination contexts. Media
// or link mutations restart the quiet window; the caller re-runs both the
// resource-timeline tap and collectChasePageData after every frame answers.
function settleChasePageInPage(budgetMs = 12000, quietMs = 900) {
  return new Promise(resolve => {
    const startedAt = Date.now();
    let lastMutationAt = startedAt;
    let observer = null;
    let timer = null;
    const finish = () => {
      if (observer) observer.disconnect();
      if (timer !== null) clearInterval(timer);
      const elapsedMs = Date.now() - startedAt;
      const quiet = Date.now() - lastMutationAt >= quietMs;
      resolve({ settled: quiet, quietMs, elapsedMs, capped: elapsedMs >= budgetMs && !quiet });
    };
    const noteMutations = mutations => {
      for (const mutation of mutations) {
        if (mutation.type === 'attributes') {
          lastMutationAt = Date.now();
          continue;
        }
        for (const node of mutation.addedNodes || []) {
          if (!node || node.nodeType !== 1) continue;
          const element = node;
          if (element.matches && element.matches('a,video,audio,source,img,article,figure,li')) {
            lastMutationAt = Date.now();
            break;
          }
          if (element.querySelector && element.querySelector('a,video,audio,source,img,article,figure,li')) {
            lastMutationAt = Date.now();
            break;
          }
        }
      }
    };
    try {
      if (typeof MutationObserver === 'function' && document.documentElement) {
        observer = new MutationObserver(noteMutations);
        observer.observe(document.documentElement, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['src', 'poster', 'href', 'data-src']
        });
      }
    } catch (error) { /* the time-bounded poll still answers */ }
    timer = setInterval(() => {
      if (Date.now() - lastMutationAt >= quietMs || Date.now() - startedAt >= budgetMs) finish();
    }, 250);
  });
}

// Weak singleton proof: a bounded, ranged page-lane peek, not a second download
// pipeline. The response's og:type is the only positive proof accepted here.
function peekChasePageInPage(url, budgetMs = 5000) {
  return (async () => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), budgetMs) : null;
    try {
      const response = await fetch(url, {
        credentials: 'include',
        headers: { Range: 'bytes=0-131071' },
        ...(controller ? { signal: controller.signal } : {})
      });
      if (!response.ok) return { ok: false, status: response.status, ogType: null };
      let text = '';
      if (response.body && response.body.getReader && typeof TextDecoder === 'function') {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let size = 0;
        while (size < 131072) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          text += decoder.decode(part.value, { stream: true });
        }
        try { await reader.cancel(); } catch (error) { /* best effort */ }
      } else {
        text = (await response.text()).slice(0, 131072);
      }
      const doc = new DOMParser().parseFromString(text, 'text/html');
      const meta = name => {
        const node = doc.querySelector(`meta[property="${name}"],meta[name="${name}"]`);
        return node ? String(node.getAttribute('content') || '').trim() : null;
      };
      return {
        ok: true,
        status: response.status,
        ogType: meta('og:type'),
        title: meta('og:title') || (doc.title || null),
        text: text.slice(0, 4096)
      };
    } catch (error) {
      return { ok: false, status: 0, ogType: null, error: String((error && error.message) || error) };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  })();
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    CHASE_PATTERNS,
    chaseLinkPattern,
    classifyChaseLinks,
    scoreChaseClassification,
    collectChasePageData,
    settleChasePageInPage,
    peekChasePageInPage
  };
}
