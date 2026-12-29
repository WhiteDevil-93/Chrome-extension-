// lib/media-naming.js -- what a URL, a filename and a container *are*.
//
// Extracted from background.js so this can be require()d directly instead of
// reached through a whole-sandbox VM load. Both browser targets still get one
// copy: scripts/build-background.mjs inlines this file into background.js
// between its sentinels, exactly as it does for cenc.js. Edit here, then run
// `node scripts/build-background.mjs` (npm run build does it for you).
const GENERIC_FILENAME_PATTERN = /^(downloaded_media|playlist|manifest|master|index|video|stream|media|output|out|file|track|hls|dash|chunk|seg|segment|frag|fragment|preview|trailer|sample|heatmap|thumb|thumbnail|poster|sprite|\d+|[0-9a-f]{8,}|\d{3,4}p|\d{3,4}x\d{3,4})$/i;
// Windows refuses a file whose final component ends in a dot or a space, and one
// that is exactly a device name ("CON.mp4" is fine, "CON" written as "CON" plus an
// extension the caller appends later is not). Both came from ordinary titles.
const WINDOWS_ILLEGAL_FINAL_CHARS = /[. ]+$/;
const WINDOWS_RESERVED_NAME = /^(CON|PRN|AUX|CLOCK\$|NUL|COM[0-9]|LPT[0-9])$/i;
// A literal "null"/"undefined"/"NaN"/"alt=" is not a name: it is the absence of
// one. The sanitizer rejects these so the cascade falls through to the next tier
// instead of naming a file "null.mp4".
const JUNK_LITERALS = /^(null|undefined|nan|empty\s*string|alt\s*=|n\/a|none|nil|void|nothing|no\s*title|missing|_tpl_)$/i;
// SMARTNAMING-1: the most common impostor title on a card page is the <video>
// element's OWN fallback text, because it sits inside the element the scraper
// reads for a title. Measured 2026-12-14 in the operator's own library: 67 of
// 710 named files (9.4%) are "Your browser does not support the video tag.mp4"
// with (2)...(67) suffixes — real 2.7-9.5 MB clips off imagecdn.clips4sale.com
// that no listing could tell apart afterwards. Phrases, not literals: the
// sentence varies per page ("...the above error...", "...HTML5 video...").
// SMARTNAMING-2: a re-enqueue that carried no title lands on its own itemId, so
// "retry-item-<uuid>-<ts>" reaches disk as a filename (27 rows measured).
const JUNK_PHRASES = /(your browser (does not|doesn'?t) support|does not support the video|cannot play (this|the) video|this browser does not support|html5? video is not supported|the video tag)|^(?:retry-)+item-[0-9a-f-]{16,}/i;
// slice() counts UTF-16 code units, so a title with an emoji could be cut in half
// a pair and hand the downloads API a lone surrogate.
function isJunkName(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return true;
  return JUNK_LITERALS.test(raw) || JUNK_PHRASES.test(raw);
}
// Site titles carry furniture: the series parenthetical belongs to the video,
// the id paren ("( 6c204ccd)") does not — the asset registry and the URL
// already keep two same-titled videos apart on disk and in the library.
function tidyTitle(raw) {
  let t = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  t = t.replace(/\s*\(\s*[0-9a-f]{6,16}\s*\)\s*$/i, '');
  t = t.replace(/\s*\(\s*[0-9a-f]{6,16}\s*$/i, '');
  return t.trim();
}

// A character-exact cut mid-token leaves a fragment that reads as corruption
// ("... Credits ( 6c204ccd"). Cut at the last space when one is near enough,
// so a truncated title ends on a word, not a stub.
function truncateTitle(cleaned, limit) {
  // Codepoints, not UTF-16 units: a slice in the middle of an emoji pair
  // leaves a lone surrogate on disk.
  const chars = Array.from(cleaned);
  if (chars.length <= limit) {
    return cleaned;
  }
  const cut = chars.slice(0, limit).join('');
  const space = cut.lastIndexOf(' ');
  return (space > limit * 0.6 ? cut.slice(0, space) : cut).trim();
}

function sanitizeFilename(name) {
  if (isJunkName(name)) {
    return '';
  }
  let cleaned = String(name)
    // M-139: the control-character class is the point of the strip — pinned
    // inline so the global no-control-regex rule can stay on.
    // eslint-disable-next-line no-control-regex
    // M-139: control-character class is the point of the sanitizer; pinned
    // inline so the global rule can stay on.
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  cleaned = truncateTitle(cleaned, 100);
  // A truncation (or a site title) can end on an unclosed paren with a partial
  // id inside; nothing legitimate ends a file name that way.
  cleaned = cleaned.replace(/\s*\([^()]*$/, '');
  cleaned = cleaned.replace(WINDOWS_ILLEGAL_FINAL_CHARS, '');
  if (WINDOWS_RESERVED_NAME.test(cleaned)) {
    cleaned += '_';
  }
  return cleaned || '';
}
// Tokenised media URLs hide the real id at the end of the path
// (/get_file/5/<hash>/14843703.mp4) or in a query parameter. That id is what
// keeps two different videos sharing a page title apart on disk.
// Returns { id, fromPage }. `fromPage` matters: an id carried by the page URL is the
// same string for every asset on that page, so the caller has to mix in the asset's own
// hash or five images become one name and one dedup identity.
// Faphouse and its CDN put the film id in the path, while the leaf is often
// just a rendition (`1080.mp4`, `720.mp4`, `1080.mp4.m3u8`). Treating that leaf
// as the video id makes two different tabs' trailers collide in the dedup
// registry. These path forms identify the film instead; the id is leaf-grade
// for this single-video asset, not a parent album directory.
function cdnVideoId(url) {
  let pathname = '';
  try { pathname = new URL(String(url || '')).pathname; } catch (error) { return null; }
  const patterns = [
    /\/xc\/[A-Za-z0-9]{2}\/([A-Za-z0-9_-]{4,64})(?:\/|$)/i,
    /\/media=hls4\/[A-Za-z0-9]{2}\/([A-Za-z0-9_-]{4,64})(?:\/|$)/i,
    /\/([A-Za-z0-9_-]{4,64})\/(?:heat-)?preview\//i,
    /\/([A-Za-z0-9_-]{4,64})\/trailer\//i
  ];
  for (const pattern of patterns) {
    const match = pathname.match(pattern);
    if (match) return match[1];
  }
  return null;
}

function deriveVideoId(url, pageUrl) {
  const candidates = [url, pageUrl].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const params = new URL(candidate).searchParams;
      for (const key of ['viewkey', 'videoid', 'video_id', 'gif', 'id']) {
        const found = params.get(key);
        if (found && /^[A-Za-z0-9_-]{3,}$/.test(found)) {
          // A query id names this exact resource, so it is always leaf-grade.
          return { id: found, fromPage: candidate === pageUrl, fromLeaf: true };
        }
      }
    } catch (error) {
      // Not a parseable URL; fall through to the path scan.
    }
  }
  const cdnId = cdnVideoId(url);
  if (cdnId) return { id: cdnId, fromPage: false, fromLeaf: true };
  for (const candidate of candidates) {
    try {
      const segments = new URL(candidate).pathname.split('/').filter(Boolean);
      for (let i = segments.length - 1; i >= 0; i--) {
        const segment = segments[i].replace(/\.[a-z0-9]{1,5}$/i, '');
        // Long lowercase slugs (/v2/gifs/celebratedpotablelizard/hd.m3u8) identify one
        // asset just as well as a numeric id does.
        if (/^\d{3,}$/.test(segment) || /^[0-9a-f]{8,}$/i.test(segment) || /^[a-z]{8,}$/.test(segment)) {
          // fromLeaf says whether the id names THIS file or a directory above it.
          // /album/9f8e7d6c/1.mp4 and /album/9f8e7d6c/2.mp4 both yield the post id,
          // which is the right name for a post's assets but the wrong identity: as a
          // dedupe key it makes every file in the directory the same asset, so the
          // second one onward is waved off as already downloaded. Callers that build a
          // claim key must add their own discriminator when fromLeaf is false.
          return { id: segment, fromPage: candidate === pageUrl, fromLeaf: i === segments.length - 1 };
        }
      }
    } catch (error) {
      // Not a parseable URL.
    }
  }
  return null;
}
// The file is named its item title. The asset id stays available through the {id}
// template token, and buildDownloadFilename adds it to later same-title feed items.
// A generic title ("video", "download") alone falls back to the id.
function composeTitleWithId(title, videoId) {
  const base = sanitizeFilename(title || '').slice(0, 90);
  const cleanId = videoId ? sanitizeFilename(String(videoId)).slice(0, 40) : '';
  if (!base || base === 'downloaded_media' || GENERIC_FILENAME_PATTERN.test(base)) {
    return cleanId || null;
  }
  return base.replace(/[. ]+$/, '');
}
// Derives a short site label for template use: "www.pvvstream.pro" -> "pvvstream".
// Returns '' when there is nothing usable, so an empty token stays empty rather than
// inheriting sanitizeFilename's "downloaded_media" fallback.
function deriveSiteName(url) {
  try {
    const host = mediaHosts().hostFromUrl(url);
    // An IP literal has no registrable label, so splitting it on dots leaves "0" for
    // 127.0.0.1. Keep the whole address instead.
    if (/^[\d.]+$/.test(host) || host.startsWith('[')) {
      return host;
    }
    const parts = host.split('.').filter(Boolean);
    if (parts.length === 0) {
      return '';
    }
    let label = parts[0];
    if (parts.length >= 2) {
      // Two-part public suffixes ("co.uk", "com.au") would otherwise yield "co".
      const twoPart = /^(co|com|org|net|gov|ac|edu)\.[a-z]{2}$/i.test(parts.slice(-2).join('.'));
      const index = twoPart && parts.length >= 3 ? parts.length - 3 : parts.length - 2;
      label = parts[index] || parts[0];
    }
    // M-139: control-char strip — the point of the replace; pinned inline.
    // eslint-disable-next-line no-control-regex
    // M-139: control-character class is the point of the sanitizer; pinned
    // inline so the global rule can stay on.
    // eslint-disable-next-line no-control-regex
    return String(label).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').trim().slice(0, 40);
  } catch (error) {
    return '';
  }
}
// Bridge to lib/media-kinds.js: Node require()s the sibling file; the bundles
// (background.js and popup.html) read the inlined module's globals instead.
// Read lazily so a regenerated block can never land before its declarations.
function mediaKinds() {
  if (typeof module !== 'undefined' && module.exports) {
    const kinds = require('./media-kinds.js');
    return {
      knownMediaExtensions: kinds.KNOWN_MEDIA_EXTENSIONS,
      imageMediaExtensions: kinds.IMAGE_MEDIA_EXTENSIONS,
      mediaNameExtensions: kinds.MEDIA_NAME_EXTENSIONS
    };
  }
  return {
    knownMediaExtensions: KNOWN_MEDIA_EXTENSIONS,
    imageMediaExtensions: IMAGE_MEDIA_EXTENSIONS,
    mediaNameExtensions: MEDIA_NAME_EXTENSIONS
  };
}
function mediaHosts() {
  return (typeof module !== 'undefined' && module.exports)
    ? require('./host-normalizer.js')
    : { normalizeHost, hostFromUrl };
}
function deriveExtension(urlOrName) {
  const text = String(urlOrName || '').trim();
  if (!text) {
    return '';
  }
  // The path is the one place the extension lives: a query parameter value like
  // "q=.jpg" is a parameter, not a container. A non-URL text is treated as a path.
  let path = text;
  try {
    path = new URL(text).pathname;
  } catch (error) {
    // Not a URL: strip the query/fragment by hand and treat the rest as a path.
    path = text.split('#')[0].split('?')[0];
  }
  const match = path.match(/\.([a-z0-9]{2,5})$/i);
  const ext = match ? match[1].toLowerCase() : '';
  // Photo containers and manifests count too: the URL guess is the pre-download
  // placeholder, and a webp photo must not fall back to the mp4 default.
  return mediaKinds().mediaNameExtensions.test(ext) ? ext : '';
}
// The observed content-type is the one authority the naming layer cannot trust
// before the bytes land. Mapped through EXTENSION_BY_CONTENT_TYPE, which covers
// photo containers and manifests too, so a webp photo named .mp4 by the URL
// guess re-labels honestly at confirm stage.
function extensionFromContentType(contentType) {
  const ext = EXTENSION_BY_CONTENT_TYPE[String(contentType || '').split(';')[0].trim().toLowerCase()];
  return ext ? ext.replace(/^\./, '') : '';
}
// The content-type noun: the fallback name tier when no real metadata survives.
function contentTypeNoun(contentType) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (/^video\//.test(type)) return 'video';
  if (/^audio\//.test(type)) return 'audio';
  if (/^image\//.test(type)) return 'photo';
  if (/mpegurl|dash\+xml/i.test(type)) return 'stream';
  return 'media';
}
// One enriched entry, read by the naming pipeline. The cascade is the only place
// a name is decided: figcaption/figure context, then alt, aria-label, dataset.name,
// JSON-LD name, the plain item title, page-title-with-index, content-type-derived
// fallback, and a sequential counter as the always-legal final tier. Every branch
// returns a non-empty sanitised name — never '', undefined, NaN or an unsortable string.
function resolveItemTitle(sources, index) {
  const i = Number.isFinite(index) ? Math.max(0, Math.floor(index)) : 0;
  const s = sources || {};
  const pageTitle = String(s.pageTitle || '').trim();
  const contentType = String(s.contentType || '').trim();
  const candidates = [s.figcaption, s.figure, s.alt, s.ariaLabel, s.datasetName, s.jsonLdName, s.nextDataAlt, s.contentDispositionName, s.title, pageTitle ? `${pageTitle}_${i + 1}` : null, contentType ? contentTypeNoun(contentType) : null, `item_${i + 1}`];
  for (const candidate of candidates) {
    const cleaned = sanitizeFilename(tidyTitle(candidate));
    if (cleaned && !GENERIC_FILENAME_PATTERN.test(cleaned)) return cleaned;
  }
  return `item_${i + 1}`;
}

function cleanChaseTitle(value) {
  const cleaned = sanitizeFilename(tidyTitle(value));
  return cleaned && !GENERIC_FILENAME_PATTERN.test(cleaned) ? cleaned : '';
}

// Destination-page naming is an explicit chase contract, not an accidental
// inheritance from a listing thumbnail. Specific destination metadata outranks
// the shared document/site title; a detail slug is the next specific source.
function chaseTitleCandidate(media, pageMetadata, pageUrl) {
  const item = media || {};
  const page = pageMetadata || {};
  const metadata = { ...page, ...(item.metadata || {}) };
  const shared = new Set([page.title, page.ogTitle]
    .map(value => cleanChaseTitle(value).toLowerCase()).filter(Boolean));
  const sources = [
    metadata.figcaption, metadata.figure, metadata.alt, metadata.ariaLabel,
    metadata.datasetName, metadata.jsonLdName, metadata.nextDataAlt,
    item.contentDispositionName || metadata.contentDispositionName,
    item.itemTitle, item.title
  ];
  let specific = '';
  for (const source of sources) {
    const cleaned = cleanChaseTitle(source);
    if (!cleaned || shared.has(cleaned.toLowerCase())) continue;
    specific = cleaned;
    break;
  }
  const slug = cleanChaseTitle(slugTitleFromUrl(pageUrl));
  const title = specific || slug || cleanChaseTitle(page.ogTitle) || cleanChaseTitle(page.title) || null;
  return {
    title,
    specific: Boolean(specific || slug),
    sharedFallbackTitle: page.title || page.ogTitle || null,
    metadata
  };
}

// First use of a specific title stays clean (the single-yield nicety). A later
// different asset with the same title takes the identity suffix; missing or
// shared-only titles always take it, so a site-name mass never forms.
function chaseCollisionSuffix(state, candidate, key) {
  const titles = state && state.titles instanceof Map ? state.titles : new Map();
  if (state && !(state.titles instanceof Map)) state.titles = titles;
  const base = cleanChaseTitle(candidate && candidate.title) || 'item';
  const prior = titles.get(base);
  const suffix = !candidate || !candidate.specific || Boolean(prior && prior !== key);
  if (!prior) titles.set(base, key);
  return suffix;
}

// Expands a user template into a filename. Unknown tokens are left visible rather than
// silently removed, so a typo in the template is obvious instead of quietly producing a
// blank name. Every substituted value is sanitised, so a title containing ".." or a slash
// cannot escape the download folder.
// ---------------------------------------------------------------------------
// Smart naming rules — stolen from Video DownloadHelper's smartnaming.toml.
// VDH lets the operator declare, per host, a template, a length cap and an
// output directory, with an optional CSS selector pulled out of the page:
//   [[rule]] url='foo.com' template='foobar-{title}' directory='foo/bar'
//            selector='h2.title' max_length=99
// We had the template engine (expandFilenameTemplate) but only ever one global
// template, no per-host table, no length cap and no per-rule directory. This is
// the table; the engine stays where it is so nothing that names files today
// changes name unless a rule actually matches.
const SMART_NAMING_DEFAULT_RULE = Object.freeze({ id: 'default', template: null, max_length: 0, directory: null, selector: null, force_doc_title: false, replace: [] });

// VDH's options page emits TOML, while its persisted state is JSON. These
// small parsers cover that emitted subset: quoted strings, booleans, numbers,
// inline arrays/objects, comments, and multiline replace arrays. They are
// deliberately tolerant of unquoted values so a hand-edited rule is not lost.
function smartTomlStripComment(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && c === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === '#') return line.slice(0, i);
  }
  return line;
}

function smartTomlState(text) {
  let quote = null;
  let escaped = false;
  let square = 0;
  let curly = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && c === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === '[') square++;
    else if (c === ']') square--;
    else if (c === '{') curly++;
    else if (c === '}') curly--;
  }
  return { quote, square, curly };
}

function smartTomlLogicalLines(text) {
  const lines = [];
  let buffer = '';
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = smartTomlStripComment(raw).trim();
    if (!line && !buffer) continue;
    buffer += `${buffer ? ' ' : ''}${line}`;
    const state = smartTomlState(buffer);
    if (!state.quote && state.square === 0 && state.curly === 0) {
      lines.push(buffer);
      buffer = '';
    }
  }
  if (buffer) lines.push(buffer);
  return lines;
}

function smartTomlSplitOutside(text) {
  const parts = [];
  let start = 0;
  let quote = null;
  let escaped = false;
  let square = 0;
  let curly = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && c === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === '[') square++;
    else if (c === ']') square--;
    else if (c === '{') curly++;
    else if (c === '}') curly--;
    else if (c === ',' && square === 0 && curly === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map(part => part.trim()).filter(Boolean);
}

function smartTomlValue(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const first = text[0];
  const last = text[text.length - 1];
  if (first === "'" && last === "'") return text.slice(1, -1);
  if (first === '"' && last === '"') {
    try { return JSON.parse(text); } catch (error) { return text.slice(1, -1); }
  }
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return Number(text);
  if (first === '[' && last === ']') {
    return smartTomlSplitOutside(text.slice(1, -1)).map(part => smartTomlValue(part));
  }
  if (first === '{' && last === '}') {
    const object = {};
    for (const part of smartTomlSplitOutside(text.slice(1, -1))) {
      const match = part.match(/^([A-Za-z0-9_-]+)\s*=\s*([\s\S]+)$/);
      if (match) object[match[1]] = smartTomlValue(match[2]);
    }
    return object;
  }
  return text;
}

function parseSmartNamingToml(text) {
  const defaults = {};
  const rules = [];
  let current = null;
  for (const line of smartTomlLogicalLines(text)) {
    const trimmed = line.trim();
    if (trimmed === '[[rule]]') {
      current = {};
      rules.push(current);
      continue;
    }
    const match = trimmed.match(/^([A-Za-z0-9_-]+)\s*=\s*([\s\S]+)$/);
    if (!match) continue;
    const key = match[1];
    const value = smartTomlValue(match[2]);
    if (key === 'rule' && Array.isArray(value)) {
      rules.push(...value);
      current = null;
      continue;
    }
    const target = current || defaults;
    target[key] = value;
  }
  return { default_: defaults, rules };
}

function smartRulesFromConfig(raw) {
  // Accept a JSON array, VDH's compiled {default_, rules} object, or its TOML
  // source. A rule with no `url` is the default rule and matches anything.
  let value = raw;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return [];
    try {
      value = JSON.parse(text);
    } catch (error) {
      value = parseSmartNamingToml(text);
    }
  }
  // Specific rules inherit VDH's default template and length. They must come
  // before the default because the first matching rule wins.
  if (value && !Array.isArray(value) && Array.isArray(value.rules)) {
    const defaults = value.default_ && typeof value.default_ === 'object' ? value.default_ : {};
    const specific = value.rules.filter(rule => rule && typeof rule === 'object');
    value = specific.map(rule => ({
      ...defaults,
      ...rule,
      max_length: rule.max_length || defaults.max_length || 0,
      template: rule.template || defaults.template || null
    }));
    if (defaults.template || defaults.max_length) value.push({ ...defaults, url: null });
  }
  if (!Array.isArray(value)) return [];
  return value
    .filter(rule => rule && typeof rule === 'object')
    .map((rule, index) => ({
      id: String(rule.id || `rule-${index}`),
      url: rule.url ? String(rule.url) : null,
      template: rule.template ? String(rule.template) : null,
      // VDH writes max_length; tolerate camelCase so the two spellings cannot
      // silently disable each other.
      max_length: Number(rule.max_length || rule.maxLength || 0) || 0,
      // VDH's TOML calls this directory; its compiled state calls it subdir.
      directory: rule.directory || rule.subdir ? String(rule.directory || rule.subdir) : null,
      selector: rule.selector ? String(rule.selector) : null,
      force_doc_title: rule.force_doc_title === true,
      replace: Array.isArray(rule.replace)
        ? rule.replace
          .filter(item => item && (typeof item.from === 'string' || item.from instanceof RegExp))
          .map(item => ({ from: item.from, to: String(item.to ?? '') }))
        : []
    }));
}

function smartRuleMatchesUrl(rule, url) {
  if (!rule || !rule.url) {
    return true;
  }
  const needle = String(rule.url).toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!needle) {
    return true;
  }
  const slash = needle.indexOf('/');
  const hostNeedle = (slash >= 0 ? needle.slice(0, slash) : needle).replace(/^\./, '');
  const pathNeedle = slash >= 0 ? needle.slice(slash) : '';
  if (!hostNeedle) return false;
  let parsed;
  try {
    parsed = new URL(String(url || '').toLowerCase());
  } catch (error) {
    return false;
  }
  const host = parsed.host;
  // A rule host covers itself and dot-boundary subdomains, never a lookalike
  // such as notpornhub.com. A rule path is a path-segment prefix, not a
  // substring of the whole URL.
  if (host !== hostNeedle && !host.endsWith(`.${hostNeedle}`)) return false;
  if (!pathNeedle) return true;
  const path = parsed.pathname;
  return path === pathNeedle || path.startsWith(
    pathNeedle.endsWith('/') ? pathNeedle : `${pathNeedle}/`);
}

function matchSmartRule(rules, url) {
  const list = Array.isArray(rules) ? rules : [];
  for (const rule of list) {
    if (smartRuleMatchesUrl(rule, url)) {
      return rule;
    }
  }
  return null;
}

function applySmartMaxLength(name, maxLength) {
  // 0/absent means "no opinion": every name that is legal today stays legal.
  const cap = Number(maxLength) || 0;
  const raw = String(name || '');
  if (!cap || raw.length <= cap) {
    return raw;
  }
  const match = /^(.*?)(\.[A-Za-z0-9]{1,5})$/.exec(raw);
  if (!match) {
    return raw.slice(0, cap).replace(/[ .]+$/, '');
  }
  const ext = match[2];
  const keep = Math.max(1, cap - ext.length);
  return `${match[1].slice(0, keep).replace(/[ .]+$/, '')}${ext}`;
}

// VDH sanitizes the basename again after applying replace rules. Keep its
// Unicode-aware character set and 190-character safety ceiling, while leaving
// Ablierated's non-smart naming path untouched.
function sanitizeSmartName(name) {
  let value = String(name || '').trim().normalize('NFC');
  value = value
    .replace(/^\.+/gu, '')
    .replace(/[^\p{L}\p{N}\p{M}\-\s_.]/gu, '')
    .replace(/-+/gu, '-')
    .replace(/\s+/gu, ' ')
    .replace(/^(\s|-)+/gu, '')
    .substring(0, 190)
    .replace(/(\s|-)+$/gu, '');
  return value || 'no-name';
}

function applySmartReplacements(name, replacements) {
  let result = String(name || '');
  for (const replacement of Array.isArray(replacements) ? replacements : []) {
    if (!replacement || typeof replacement.from === 'undefined') continue;
    const to = String(replacement.to ?? '');
    let from = replacement.from;
    if (from instanceof RegExp) {
      if (!from.global) from = new RegExp(from.source, `${from.flags}g`);
    } else {
      try {
        // VDH treats valid from values as case-insensitive global regexes;
        // invalid regex source is a literal string instead.
        from = new RegExp(String(from), 'gi');
      } catch (error) {
        from = String(from);
      }
    }
    result = result.replaceAll(from, to);
  }
  return result;
}

function smartDirectoryFor(rules, fields) {
  // Directory expansion is deliberately coarse: {site}, {date} and {title} are
  // the only tokens a directory can be trusted with, and separators are
  // normalised so a title cannot escape the download root.
  const rule = matchSmartRule(rules, (fields && (fields.pageUrl || fields.url)) || '');
  if (!rule || !rule.directory) {
    return null;
  }
  const values = {
    site: (fields && fields.site) || deriveSiteName((fields && (fields.pageUrl || fields.url)) || ''),
    date: new Date().toISOString().slice(0, 7),
    title: (fields && fields.title) || ''
  };
  const expanded = String(rule.directory)
    .replace(/\{([a-z]+)\}/gi, (whole, key) => {
      const value = values[String(key).toLowerCase()];
      return value ? sanitizeFilename(String(value)) : '';
    })
    // Split-and-refilter, not just a leading trim: '../../../etc' is a rule
    // that would walk out of the download root, and '..' is the only form of
    // traversal a relative path can take.
    .split(/[\\/]+/)
    .map(segment => segment.trim())
    .filter(segment => segment && segment !== '.' && segment !== '..')
    .join('/')
    .trim();
  return expanded || null;
}

// A smart-rule directory is a relative browser-download path, not an absolute
// host path. Keep an existing relative prefix when a caller already supplied
// one, and never let a rule introduce traversal or a drive-rooted filename.
function withSmartDirectory(filename, directory) {
  const raw = String(filename || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const dir = String(directory || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!dir) return raw;
  if (!raw || raw === dir || raw.startsWith(`${dir}/`)) return raw || dir;
  return `${dir}/${raw}`;
}

function expandFilenameTemplate(template, fields) {
  const raw = String(template || '').trim();
  if (!raw) {
    return null;
  }
  const today = new Date().toISOString().slice(0, 10);
  const derivedSite = fields.site || deriveSiteName(fields.pageUrl || fields.url || '');
  const values = {
    title: fields.title || '',
    id: fields.id || '',
    site: derivedSite,
    // VDH's smartnaming.toml spells the hostname %hostname; our field is `site`.
    hostname: derivedSite,
    // VDH's %selector: the content script hands back the text of the rule's
    // CSS selector and the name can use it (eporner-style "h2.title").
    selector: fields.selector || '',
    ext: fields.ext || 'mp4',
    date: today,
    quality: fields.quality || '',
    page: fields.page || ''
  };
  // VDH writes %title / %hostname / %selector; our engine reads {title}. Normalise
  // the leading-% form so a smartnaming.toml template drops in unchanged.
  const normalized = raw.replace(/%([A-Za-z_]+)(?![A-Za-z0-9_])/g, '{$1}');
  let expanded = normalized.replace(/\{([a-z]+)\}/gi, (whole, name) => {
    const key = String(name).toLowerCase();
    if (!(key in values)) {
      return whole;
    }
    // A field with no value must expand to nothing. sanitizeFilename maps empty input to
    // "downloaded_media", which would otherwise be pasted into the middle of the name.
    const value = String(values[key]).trim();
    return value ? sanitizeFilename(value) : '';
  })
    // Tokens that resolved to nothing leave separator noise like "Title []" or " - ".
    .replace(/\[\s*\]|\(\s*\)/g, '')
    .replace(/\s*-\s*(?=-|$)/g, '')
    .replace(/[\\/]+/g, '-')
    .replace(/\s+([.])/g, '$1')
    .replace(/\.{2,}/g, '.')
    .replace(/[\s.]+$/, '')
    .trim();
  return expanded || null;
}
// The last two parts of a URL path, decoded. Naming needs both: a shared
// directory is not an asset identity, and the file's own stem is.
function pathParts(url) {
  try {
    // Relative paths occur (a URL stub from a card); parse against a base.
    const segments = new URL(String(url || ''), 'https://local.invalid').pathname.split('/').filter(Boolean);
    return {
      file: segments.length > 0 ? decodeURIComponent(segments[segments.length - 1]) : '',
      parent: segments.length > 1 ? decodeURIComponent(segments[segments.length - 2]) : ''
    };
  } catch (error) {
    return { file: '', parent: '' };
  }
}
// Builds the name to save under, honouring the user's template when one is set.
function buildDownloadFilename(fields) {
  // Smart naming (VDH's model): one rule per host may supply a template, a
  // length cap and a directory. With no matching rule, the name is byte-for-byte
  // what it was before this existed — the cap defaults to 0 = no opinion.
  const rules = Array.isArray(fields.smartRules) ? fields.smartRules : null;
  const rule = rules ? matchSmartRule(rules, fields.pageUrl || fields.url) : null;
  const base = buildDownloadFilenameBase(
    rule ? { ...fields, template: rule.template || fields.template } : fields
  );
  const cap = (rule && rule.max_length) || fields.maxLength;
  const prepared = rule ? sanitizeSmartName(base) : base;
  const capped = applySmartMaxLength(prepared, cap);
  const replaced = rule ? applySmartReplacements(capped, rule.replace) : capped;
  const cleaned = rule ? sanitizeSmartName(replaced) : replaced;
  return applySmartMaxLength(cleaned, cap);
}

function buildDownloadFilenameBase(fields) {
  // The enriched entry feeds one name: when sources are present, the cascade
  // decides the base title before anything else reads it — the active tab title
  // survives only as the indexed shared fallback, and the sequential counter
  // is the always-legal final tier.
  const resolvedTitle = fields.sources
    ? resolveItemTitle(fields.sources, fields.index)
    : fields.title;
  const template = fields.template;
  if (template) {
    const expanded = expandFilenameTemplate(template, { ...fields, title: resolvedTitle });
    if (expanded) {
      return expanded;
    }
  }
  // Identity for the bracket. A path segment like "/2024/" is a poor id: many
  // different images on one page resolve to it and all land under the same name.
  // For images, and for a coarse all-numeric id generally, the URL hash is the
  // only thing that distinguishes one asset from the next.
  //
  // A directory name is the same problem in a worse form: every icon under
  // /cthumbnails/ resolved to the id "cthumbnails", so a 30-icon batch landed as
  // "Title [cthumbnails]" plus browser counters. The id can sit at any directory
  // level, not just the parent: a JustFor.Fans album photo
  // (.../media/8/1/9/<postkey>/<album>/0001-<uuid>.jpeg) derives its id from the
  // postkey two levels up, so a nine-photo album landed under one name and the
  // browser resolved the clash with "(1)".."(8)". Where the id is a directory,
  // the file's own stem carries the identity — with the hash behind it, because
  // two files may share a stem.
  const parts = pathParts(fields.url);
  const idString = String(fields.id || '');
  let sharedDirectory = false;
  if (idString && fields.url) {
    try {
      const directories = new URL(fields.url).pathname
        .split('/')
        .filter(Boolean)
        .slice(0, -1)
        .map(segment => decodeURIComponent(segment));
      sharedDirectory = directories.includes(idString);
    } catch (error) {
      // Not a parseable URL; nothing shared to detect.
    }
  }
  const coarseId = sharedDirectory || !fields.id || /^\d{1,6}$/.test(idString);
  let identity = fields.id;
  if (coarseId && fields.url) {
    const stem = parts.file
      .replace(/\.[a-z0-9]{1,5}$/i, '')
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    // A one- or two-letter stem ("a.jpg") adds nothing; go straight to the hash.
    identity = sharedDirectory && stem.length >= 3
      ? `${stem.slice(0, 6)}-${shortUrlHash(fields.url)}`
      : shortUrlHash(fields.url);
  }
  const base = composeTitleWithId(resolvedTitle, fields.id);
  if (base) {
    // A generic base collides with every other generic asset, so it always takes
    // the hash: otherwise the browser resolves the clash with "(1)", "(2)".
    const genericBase = base === 'downloaded_media';
    const wantsSuffix = fields.uniqueSuffix || genericBase || isImageMedia({ url: fields.url || '' });
    if (wantsSuffix && identity && (genericBase || base !== String(identity))) {
      const suffix = sanitizeFilename(String(identity)).slice(0, 12);
      if (suffix) {
        return `${base} [${suffix}]`;
      }
    }
    return base;
  }
  let fallback = sanitizeFilename(fields.fallback || 'downloaded_media');
  // The fallback itself was junk: the URL is the last thing that identifies the
  // asset, so the name falls through to a hash rather than an empty string.
  if (!fallback) {
    fallback = fields.url ? `downloaded_media [${shortUrlHash(fields.url)}]` : 'downloaded_media';
  }
  // Last resort: without a hash every field-less asset becomes "downloaded_media"
  // and the browser resolves the clash with "(1)", "(2)".
  if (fallback === 'downloaded_media' && fields.url) {
    return `${fallback} [${shortUrlHash(fields.url)}]`;
  }
  return fallback;
}
// Sites append " - SiteName" to their titles. The hostname is the reliable
// source for that suffix, since og:site_name is often absent.
function stripSiteSuffix(title, pageUrl) {
  const raw = String(title || '').trim();
  if (!raw) {
    return null;
  }
  let label = '';
  try {
    label = mediaHosts().hostFromUrl(pageUrl).split('.')[0];
  } catch (error) {
    // No usable page URL; the raw title still stands.
  }
  // Sites append their brand with any of several separators: "Title - host",
  // "Title | RedGIFs", "Title — Brand". Only strip when the tail really is the site,
  // so a genuine "Artist - Track" title keeps its second half.
  const match = raw.match(/^(.*?)\s+[-|—–·]\s+([^-|—–·]+)$/);
  if (match && label) {
    const tail = match[2].trim().toLowerCase().replace(/\s+/g, '');
    if (tail === label || tail.startsWith(label) || label.startsWith(tail)) {
      return match[1].trim() || null;
    }
  }
  const hostTail = label ? ` - ${label}`.toLowerCase() : '';
  if (hostTail && raw.toLowerCase().endsWith(hostTail)) {
    return raw.slice(0, raw.length - hostTail.length).trim() || null;
  }
  return raw;
}
function filenameFromUrl(url) {
  try {
    const pathname = new URL(url).pathname;
    const raw = decodeURIComponent(pathname.split('/').pop() || '');
    // M-139: control-char strip — the point of the replace; pinned inline.
    // eslint-disable-next-line no-control-regex
    // M-139: control-character class is the point of the sanitizer; pinned
    // inline so the global rule can stay on.
    // eslint-disable-next-line no-control-regex
    const cleaned = raw.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 120);
    if (cleaned && /\.[a-z0-9]{2,5}$/i.test(cleaned)) {
      return cleaned;
    }
  } catch (error) {
    // fall through to default
  }
  return 'downloaded_media';
}
// Title-first: the page's title is the human-meaningful name, and a URL basename
// is only trusted when it is not a generic or opaque token. The title already
// carries its "[id]" suffix by the time it reaches here (see addToQueue).
// A card page's URL slug is the per-asset identity when the page <title> is the
// site's one generic headline. A 60-card Faphouse gallery is titled "Faphouse Gay
// VR Porn Videos" on every card, so the queue handed 60 items one name and only
// the browser's "(1)".."(60)" told them apart. The slug is what the site itself
// uses per asset: "/videos/amazing-gay-vr-12345" is "Amazing gay vr". Numbers-only
// and boilerplate slugs ("video", "watch") are rejected so a stub URL still falls
// through to the page title and its identity suffix.
const GENERIC_SLUG_WORDS = /^(videos?|watch|post|posts|item|items|index|home|page|p|media|download|gallery|galleries|embed|share|view)$/i;
const SLUG_ACRONYM = /^(vr|ar|hd|fhd|uhd|4k|8k|pmv|xxx|ts|pov|bbw)$/i;
function slugTitleFromUrl(url) {
  let raw = '';
  try {
    // Relative paths occur (a URL stub from a card); parse against a base.
    const segments = new URL(String(url || ''), 'https://local.invalid').pathname.split('/').filter(Boolean);
    raw = decodeURIComponent(segments[segments.length - 1] || '');
  } catch (error) {
    return '';
  }
  // A file URL's own extension is container, not name.
  raw = raw.replace(/\.[a-z0-9]{2,5}$/i, '');
  // Sites suffix the human slug with a database id: strip it, the id still rides
  // in the bracket suffix the caller adds.
  raw = raw.replace(/[-_]+\d{3,}$/, '');
  raw = raw
    .replace(/[-_+]+/g, ' ')
    .replace(/[^A-Za-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (raw.length < 3 || /^\d+$/.test(raw) || GENERIC_SLUG_WORDS.test(raw)) {
    return '';
  }
  const titled = raw.split(' ').map((word) => (
    SLUG_ACRONYM.test(word) ? word.toLowerCase() : word.charAt(0).toUpperCase() + word.slice(1)
  )).join(' ');
  return titled.slice(0, 80);
}
// A hover preview is a short mp4 cut from the film, served from the CDN as
// ".../<two-char>/<id>/preview/big-720-x.mp4". Faphouse also uses
// ".../heat-preview/fh_heatmap_preview_v6_a-big-720.mp4" for the same kind of
// teaser. A listing page never starts a player, so the queue sees only these
// and saves short files with the listing's name. The path's id is the film's
// own page id, so the owner page can be rebuilt from it: <origin>/videos/<id>.
// A direct HLS manifest has no page extractor to supply a title. yt-dlp's
// generic extractor then names the artifact `_TPL_`, even though the owning
// page has a useful title. Build a literal title template for that one case;
// page jobs and custom user templates keep their normal yt-dlp naming.
function ytDlpManifestTemplate(pageUrl, pageTitle, targetUrl) {
  const supplied = String(pageTitle || '').trim();
  const described = stripSiteSuffix(supplied, pageUrl) || supplied;
  let title = sanitizeFilename(tidyTitle(described));
  if (!title) title = sanitizeFilename(tidyTitle(slugTitleFromUrl(pageUrl || '')));
  if (!title || /^_TPL_$/i.test(title)) return null;
  // The generic extractor also uses `_TPL_` for the id. Use a stable literal
  // discriminator rather than leaving either placeholder in the filename.
  const id = shortUrlHash(targetUrl || pageUrl);
  return `${title.replace(/%/g, '_')} [${id}].%(ext)s`;
}

function previewOwnerUrl(mediaUrl, pageUrl) {
  let origin = '';
  try {
    origin = new URL(String(pageUrl || '')).origin;
  } catch (error) {
    return '';
  }
  if (!origin || origin === 'null') {
    return '';
  }
  let id = '';
  try {
    const match = new URL(String(mediaUrl || '')).pathname.match(/\/([A-Za-z0-9]{4,12})\/(?:heat-)?preview\//);
    id = match ? match[1] : '';
  } catch (error) {
    return '';
  }
  return id ? `${origin}/videos/${id}` : '';
}

// sex.com serves the same master from two hosts and only one answers per video:
// the plain host 403s on some ids, the premium- one on others, and the page
// names whichever is live for that video. Nothing is signed, so probing costs
// two ranged GETs and saves the yt-dlp exits that came from queueing the dead
// one blind. Any other URL passes through untouched.
const SEXCOM_MASTER_URL = /^https?:\/\/videos2\.sex\.com\/([^/]+)\/(video[^/]*)\.m3u8(?:\?[^#]*)?$/i;

async function sexComReachableMaster(url, referer) {
  const current = String(url || '');
  if (!SEXCOM_MASTER_URL.test(current)) {
    return current;
  }
  const other = current.replace('://videos2.', '://premium-videos2.');
  const answers = async (candidate) => {
    try {
      const response = await fetchWithTimeout(candidate, {
        method: 'GET',
        headers: {
          Range: 'bytes=0-0',
          ...(referer ? { Referer: referer } : {})
        }
      }, 8000);
      return Boolean(response && (response.ok || response.status === 206 || response.status === 200));
    } catch (error) {
      return false;
    }
  };
  if (await answers(current)) {
    return current;
  }
  return (await answers(other)) ? other : current;
}
// A synthesized last-resort title (`item_1`, `item_1 [hash]`) must never beat
// an explicit filename from the caller. Without this, a URL with no metadata is
// saved as "item_1 [34736999].mp4" even though the caller passed a real name.
const GENERATED_TITLE_PATTERN = /^item_\d+(?:\s*\[[^\]]+\])?$/i;

function pickBaseFilename(candidateFilename, title, pageUrl) {
  // A smart-rule directory travels with the candidate filename. Preserve that
  // relative prefix while choosing the leaf name; otherwise the first HLS/DASH
  // rename would silently move the file back to the download root.
  const rawCandidate = String(candidateFilename || '').replace(/\\/g, '/');
  const slash = rawCandidate.lastIndexOf('/');
  const directory = slash >= 0 && !/^[A-Za-z]:\//.test(rawCandidate) && !rawCandidate.startsWith('/')
    ? rawCandidate.slice(0, slash + 1)
    : '';
  const leafCandidate = directory ? rawCandidate.slice(directory.length) : rawCandidate;
  const base = leafCandidate.replace(/\.[a-z0-9]{1,5}$/i, '');
  const cleanTitle = sanitizeFilename(title || '').slice(0, 90);
  let chosen;
  if (cleanTitle && cleanTitle !== 'downloaded_media' &&
      !GENERIC_FILENAME_PATTERN.test(cleanTitle) &&
      !GENERATED_TITLE_PATTERN.test(cleanTitle)) {
    chosen = cleanTitle;
  } else if (base && !GENERIC_FILENAME_PATTERN.test(base)) {
    chosen = base;
  } else {
    // A manifest's URL leaf names the packaging, not the film: master.m3u8,
    // 720p.m3u8 and index.mpd all collapsed to "master"/"720p"/"index" and the
    // browser numbered the repeats. The page the stream was queued from does
    // name it, so spend that before falling back to the placeholder.
    chosen = slugTitleFromUrl(pageUrl || '') || 'downloaded_media';
  }
  return `${directory}${chosen.replace(/[. ]+$/, '') || 'downloaded_media'}`;
}
// The known-media and image-container tests live in lib/media-kinds.js, read
// through mediaKinds(): ThisVid-style thumbnail URLs lie about the container
// that arrives, so the image set must stay a single definition everywhere.
// v2: one identity per asset, not per URL. Token churn, quality swaps and
// re-opens of the same page collapse onto one registry key, which is how
// revisits stop becoming (1)..(N) download piles.
function assetRegistryKey(site, videoId) {
  if (!site || !videoId) {
    return null;
  }
  return 'v2:' + site + ':' + videoId;
}
// A gallery page gives every asset the same page title, and often no id at all,
// so a title-only filename is identical for all of them and the browser resolves
// the clash with "(1)".."(100)". The asset already has a unique identity — the
// registry key — so the fix is to spend it on the name when the item is an image
// (gallery content) rather than a titled video, which keeps its clean name.
function galleryAssetNeedsSuffix(downloadOptions, canonicalKey, assetKey) {
  if (!assetKey) {
    return false;
  }
  if (downloadOptions.kind === 'gif' || isImageMedia({ url: canonicalKey })) {
    return true;
  }
  // An untitled queue entry falls back to a generated name, which is exactly the
  // case where two assets collapse; a real title is trusted to be distinct.
  return !downloadOptions.title;
}
// A scrape result with no file extension (e.g. /shorts/twink-middle-GpYts4)
// is a page, not a file: the browser engine gets text/html back for it.
function looksLikePageUrl(url) {
  let path = '';
  try {
    path = new URL(url).pathname;
  } catch {
    return false;
  }
  if (mediaKinds().knownMediaExtensions.test(path)) {
    return false;
  }
  // Stream endpoints are media URLs, not pages to scrape.
  if (/^\/stream\//i.test(path)) {
    return false;
  }
  return !/\.[a-z0-9]{2,5}$/i.test(path);
}
const EXTENSION_BY_CONTENT_TYPE = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/x-matroska': '.mkv',
  'video/quicktime': '.mov',
  'video/mp2t': '.ts',
  'video/x-msvideo': '.avi',
  'video/x-flv': '.flv',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/wav': '.wav',
  // Photo containers belong here for the same reason the video ones do: without
  // an entry, `ensureMediaExtension` has nothing to correct the name with and the
  // caller appends ".mp4". That is how WebP bytes came to sit on disk as
  // "downloaded_media (2).mp4" and "…RedGIFs (7).mp4".
  'image/webp': '.webp',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'application/vnd.apple.mpegurl': '.m3u8',
  'application/x-mpegurl': '.m3u8',
  'application/dash+xml': '.mpd'
};
// A media-looking URL says nothing about what the server actually sent. These
// sites answer a video request with their HTML page when the request is blocked,
// logged out, or missing a session, and a 200 HTML response written to disk is
// junk named like a video. Reject page payloads; images are media now — photo-first
// sites (OnlyFans posts) save photos, and the signature gate below still keeps
// blocked requests and tracking pixels out.
function isMediaContentType(contentType) {
  const type = (contentType || '').split(';')[0].trim().toLowerCase();
  if (!type) {
    // No content type at all: let the size and range checks judge it.
    return true;
  }
  // A DASH manifest is served as application/xml by some CDNs (api.xvid.com does):
  // XML is not automatically an interstitial, and the payload guard below decides
  // what it actually was.
  if (/^(application|text)\/xml$/i.test(type)) {
    return true;
  }
  return !/^(text\/|application\/(json|javascript|xml))/i.test(type);
}
// A media content-type header is a claim, not proof: blocked requests come back
// as 200 with `video/mp4` and a JSON or HTML body. The first bytes of a real
// download have to look like a container, or the file is junk named like a video.
const MEDIA_SIGNATURES = [
  { name: 'mp4', offset: 4, bytes: [0x66, 0x74, 0x79, 0x70] }, // ....ftyp
  { name: 'matroska', offset: 0, bytes: [0x1a, 0x45, 0xdf, 0xa3] },
  { name: 'ogg', offset: 0, bytes: [0x4f, 0x67, 0x67, 0x53] },
  { name: 'flv', offset: 0, bytes: [0x46, 0x4c, 0x56] },
  { name: 'asf', offset: 0, bytes: [0x30, 0x26, 0xb2, 0x75] },
  { name: 'mpeg-ps', offset: 0, bytes: [0x00, 0x00, 0x01, 0xba] },
  { name: 'mpeg-ts', offset: 0, bytes: [0x47] },
  // Photo containers: image content types pass now, so real JPEG/PNG magic
  // bytes must gate them; GIF stays excluded (1x1 tracking pixels, see below).
  { name: 'jpeg', offset: 0, bytes: [0xff, 0xd8, 0xff] },
  { name: 'png', offset: 0, bytes: [0x89, 0x50, 0x4e, 0x47] },
  // Audio that arrives without an ID3 tag: MPEG frame sync, FLAC, ADTS AAC.
  { name: 'mp3', offset: 0, bytes: [0xff, 0xfb] },
  { name: 'mp3', offset: 0, bytes: [0xff, 0xfa] },
  { name: 'mp3', offset: 0, bytes: [0xff, 0xf3] },
  { name: 'mp3', offset: 0, bytes: [0xff, 0xf2] },
  { name: 'flac', offset: 0, bytes: [0x66, 0x4c, 0x61, 0x43] },
  { name: 'adts', offset: 0, bytes: [0xff, 0xf1] },
];
// GIF is excluded by default because 1x1 tracking pixels are GIFs, so it must not
// pass as a video. When the target is explicitly an image it is exactly what we want.
function looksLikeMediaPayload(bytes, { allowGif = false } = {}) {
  if (!bytes || bytes.byteLength === 0) {
    return false;
  }
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // Playlists are text by design; a manifest is a legitimate download target.
  const head = new TextDecoder().decode(view.subarray(0, 512));
  if (head.startsWith('#EXTM3U')) {
    return true;
  }
  // A DASH manifest is XML, so the "a leading < means interstitial" rule below
  // must not swallow it. Tokenised MPD URLs (justfor.fans/blurred/<token>) carry
  // no .mpd suffix, and this is the only thing between such a manifest and
  // "Server sent a non-media body" — which is what made those videos fail while
  // every other client simply saved the XML.
  if (/^[^<]*<(?:\?xml[\s\S]{0,200}?<)?MPD[\s>]/i.test(head)) {
    return true;
  }
  // JSON, HTML and XML bodies are error or interstitial pages, never media.
  let i = 0;
  while (i < view.length && (view[i] === 9 || view[i] === 10 || view[i] === 13 || view[i] === 32)) {
    i++;
  }
  const first = view[i];
  if (first === 0x7b || first === 0x3c || first === 0x5b) {
    return false;
  }
  // "GIF89a" starts with 0x47, the byte an MPEG-TS packet syncs on, so the GIF
  // test has to come first — a tracking pixel must never pass as a video.
  if (view.length >= 4 && view[0] === 0x47 && view[1] === 0x49 && view[2] === 0x46) {
    return allowGif;
  }
  // A lone 0x47 proves nothing; require the next TS packet header at 188 bytes.
  if (view[0] === 0x47) {
    return view.length >= 189 && view[188] === 0x47;
  }
  // RIFF containers: size field then 'AVI '/'WEBP'/'WAVE'.
  if (view.length >= 12 && view[0] === 0x52 && view[1] === 0x49 && view[2] === 0x46 && view[3] === 0x46) {
    return true;
  }
  // ID3-tagged audio.
  if (view.length >= 3 && view[0] === 0x49 && view[1] === 0x44 && view[2] === 0x33) {
    return true;
  }
  return MEDIA_SIGNATURES.some(({ offset, bytes: sig }) => {
    if (view.length < offset + sig.length) {
      return false;
    }
    return sig.every((byte, n) => view[offset + n] === byte);
  });
}
// What a payload actually is, judged by walking the top-level boxes in its first
// bytes. looksLikeMediaPayload answers "is this media at all"; this answers
// "which container", which is what decides whether an MPEG-TS → MP4 remux is
// even the right instrument. A fragmented MP4 capture (styp/moof, no moov) is
// the case that used to be named .ts and handed to ffmpeg: a fragment has no
// init segment, so ffmpeg's "trun track id unknown, no tfhd was found" was the
// truth about the file, not a broken remux.
function sniffContainer(bytes) {
  if (!bytes || bytes.byteLength === 0) {
    return null;
  }
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // MPEG-TS first: packet sync must repeat at 188 bytes, and a leading 0x47 also
  // reads as a box size in the walk below.
  if (view.length >= 189 && view[0] === 0x47 && view[188] === 0x47) {
    return 'mpegts';
  }
  if (view.length >= 4 && view[0] === 0x1a && view[1] === 0x45 && view[2] === 0xdf && view[3] === 0xa3) {
    return 'matroska';
  }
  let offset = 0;
  let sawFtyp = false;
  let sawMoov = false;
  let sawMoof = false;
  let sawStyp = false;
  for (let box = 0; box < 64 && offset + 8 <= view.length; box++) {
    const size = ((view[offset] << 24) | (view[offset + 1] << 16) | (view[offset + 2] << 8) | view[offset + 3]) >>> 0;
    const type = String.fromCharCode(view[offset + 4], view[offset + 5], view[offset + 6], view[offset + 7]);
    if (!/^[A-Za-z][A-Za-z0-9 ]{3}$/.test(type)) {
      break;
    }
    if (type === 'ftyp') sawFtyp = true;
    else if (type === 'moov') sawMoov = true;
    else if (type === 'moof') sawMoof = true;
    else if (type === 'styp') sawStyp = true;
    // A size below 8 is either "to end of file" (0) or a 64-bit size (1);
    // neither can be walked from here.
    if (size < 8) break;
    offset += size;
  }
  if (sawMoof || sawStyp) {
    return 'mp4-fragment';
  }
  if (sawMoov || sawFtyp) {
    return 'mp4';
  }
  return null;
}

// A DASH/HLS init segment is ftyp + moov with NO media data at all. It is a
// legitimate thing to fetch when reconstructing a stream, but saving it alone
// produces a 786-byte "complete video" that plays nothing.
// Deliberately conservative: the box walk must consume the WHOLE body and the
// body must be small. A real MP4 with faststart moov at the front keeps its
// mdat in later chunks, so the first chunk must never be judged init-only.
function isInitOnlyMp4(bytes) {
  if (!bytes || bytes.byteLength === 0 || bytes.byteLength > 64 * 1024) {
    return false;
  }
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let offset = 0;
  let sawFtyp = false;
  let sawMoov = false;
  let sawData = false;
  for (let box = 0; box < 64 && offset + 8 <= view.length; box++) {
    const size = ((view[offset] << 24) | (view[offset + 1] << 16) |
      (view[offset + 2] << 8) | view[offset + 3]) >>> 0;
    const type = String.fromCharCode(view[offset + 4], view[offset + 5],
      view[offset + 6], view[offset + 7]);
    if (!/^[A-Za-z][A-Za-z0-9 ]{3}$/.test(type)) return false;
    if (type === 'ftyp') sawFtyp = true;
    else if (type === 'moov') sawMoov = true;
    else if (type === 'mdat' || type === 'moof' || type === 'styp') sawData = true;
    if (size < 8 || offset + size > view.length) return false;
    offset += size;
  }
  // Trailing bytes we could not walk means this is a prefix of something larger.
  return offset === view.length && sawFtyp && sawMoov && !sawData;
}

// Whether a saved file should go through the ffmpeg remux, and what to tell the
// user when it should not. Pure: the inputs are the landed path and the
// container the first chunk proved. Only MPEG-TS (or a body still named .ts whose
// container is unknown) has anything to gain; asking ffmpeg to open a fragment
// produced the "no tfhd was found" failure that read as a broken remux.
function remuxPlan({ path, container } = {}) {
  if (!/\.ts$/i.test(String(path || ''))) {
    return { mode: 'skip', note: null };
  }
  if (container === 'mp4') {
    return { mode: 'skip', note: 'the saved bytes are already MP4, not MPEG-TS, so there was nothing to remux' };
  }
  if (container === 'mp4-fragment') {
    return {
      mode: 'skip',
      note: 'this capture is a fragmented MP4 segment without its init segment: the bytes were saved, '
        + 'but they cannot be played on their own'
    };
  }
  if (container === 'matroska') {
    return { mode: 'skip', note: 'the saved bytes are Matroska/WebM, not MPEG-TS, so there was nothing to remux' };
  }
  return { mode: 'remux', note: null };
}

// The video pages linked from a page — the "Related Videos" grid and anything
// shaped like it. ThisVid cards are <a class="tumbpu" href="/videos/<slug>/">.
// Share links point at other hosts and the page's own video is skipped, so one
// click can hand the whole set to yt-dlp without re-fetching what is on screen.
const SHARE_HOST_PATTERN = /(?:blogger|twitter|reddit|tumblr|stumbleupon|plus\.google|facebook|pinterest|telegram|whatsapp|linkedin|addtoany|sharethis|vk)\./i;
function decodeEntities(text) {
  return String(text || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'");
}
// The ordered set of scraping methods a context should run, in the order in
// which they should run. Pure: no chrome.* globals, no async, no side effects.
// The caller runs each method in order and may skip any whose context is
// missing; the plan only says which methods exist, not which ones will find
// anything. `exclude` drops methods the caller knows it cannot use (a Tor
// build, a crawl that must stay in-extension).
function planScraping({ pageUrl, tabId, exclude = [], order = null } = {}) {
  const plan = [];
  const skip = new Set(exclude);
  // The sniffer is the only method that needs nothing but a tab: it is the
  // only source of media for a page that never rendered its player.
  if (tabId !== undefined && tabId !== null && !skip.has('sniff')) {
    plan.push({ method: 'sniff', tabId });
  }
  // The page's own resource timeline covers the case the sniffer structurally
  // cannot - a tab opened before the worker started.
  if (tabId !== undefined && tabId !== null && !skip.has('harvest')) {
    plan.push({ method: 'harvest', tabId });
  }
  // The HTML scrape is the only method that works without a live tab. When a
  // tab exists it rides along, so the scrape can read the page in-context
  // instead of through a SW fetch.
  if (pageUrl && !skip.has('scrape')) {
    plan.push({ method: 'scrape', pageUrl, ...(tabId !== undefined && tabId !== null ? { tabId } : {}) });
  }
  // The native host parses best (manifests, paywalled DOM) and is optional.
  if (pageUrl && !skip.has('native')) {
    plan.push({ method: 'native', pageUrl });
  }
  // The caller may name the order it wants; anything not named keeps its
  // canonical position.
  if (order) {
    const rank = new Map(order.map((method, index) => [method, index]));
    plan.sort((a, b) => (rank.get(a.method) ?? 99) - (rank.get(b.method) ?? 99));
  }
  return plan;
}
function decodeMediaText(text) {
  return decodeEntities(String(text || ''))
    .replace(/\\u([0-9a-f]{4})/gi, (whole, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\x([0-9a-f]{2})/gi, (whole, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\([/"'\\])/g, '$1');
}
function isListingPageUrl(pageUrl) {
  try {
    const path = new URL(pageUrl).pathname;
    return /^\/(?:c|best|tag|tags|studios?|pornstars?|channels?)\/[^/]+\/?$/i.test(path) ||
      /^\/search(?:\/|$)/i.test(path) ||
      /^\/videos?\/[a-z0-9]{1,6}\/?$/i.test(path) ||
      // A user playlist page is a listing of watch cards, not a video. Measured
      // 2026-12-14 on justthegays.tv: /playlists carries 130 anchors shaped
      // /playlists/1126-244 and only 10 the old rules accepted (the
      // /playlists/<id>/watch/playall links, which 302 to each playlist's FIRST
      // video). A crawl started on the directory therefore opened 10 single
      // videos out of ~7,800, and the operator's "every video in the playlist"
      // was 10 of 60 by construction. /playlists/1126-244 holds 60 watch cards.
      /^\/playlists?\/[^/]+\/?$/i.test(path);
  } catch {
    return false;
  }
}
// Eporner hands out download links as /login/<base64 of the path>. yt-dlp's
// generic extractor cannot parse those ("Unsupported URL"), and the extension
// loses the extension it needs for classification and naming. The payload is
// just the file path, so decode it and use that.
function epornerDirectUrl(url) {
  const match = String(url || '').match(/eporner\.com\/login\/([A-Za-z0-9+/=]+)/i);
  if (!match) {
    return null;
  }
  try {
    const decoded = atob(match[1]);
    if (!decoded.startsWith('/') || !/\.(mp4|webm|m3u8|mpd)(\?|$)/i.test(decoded)) {
      return null;
    }
    return new URL(decoded, 'https://www.eporner.com').href;
  } catch (error) {
    return null;
  }
}
function isVideoPageUrl(url) {
  const path = url.pathname;
  if (/\/(?:videos?|embed|shorts)\/[^/]/i.test(path)) {
    return true;
  }
  if (/^\/watch\b/i.test(path)) {
    return true;
  }
  // /watch/<slug> nested under a listing path, not just at the root. Measured
  // 2026-12-14 on justthegays.tv: the playlist page committed 60 anchors of the
  // shape /playlists/2512-173/watch/<slug>, every one of them failed the root
  // test above, the crawl reported `total: 0`, and the operator's click ended
  // as "Queued 0 items from 0 cards" — nothing reached the hub at all.
  if (/\/watch\/[^/]/i.test(path)) {
    return true;
  }
  // RedGIFs gif pages are /gifs/<slug> (its categories live under /niches/ and
  // /users/), so a card listing's anchors only crawl if this shape is a page.
  if (/^\/gifs\/[^/]+\/?$/i.test(path)) {
    return true;
  }
  if (url.searchParams.has('v') || url.searchParams.has('viewkey')) {
    return true;
  }
  // Eporner wraps the file path in /login/<base64>; decode it to tell whether a
  // link names media at all (it has no extension to match on).
  if (epornerDirectUrl(url.toString())) {
    return true;
  }
  return /\.(?:mp4|webm|m4v|mkv|mov|m3u8|mpd)$/i.test(path);
}
// Shared anchor walk for the two page-shaped link sweeps. `isTarget` decides
// what counts, so a card listing and a listing of listings share one origin,
// self-link, share-host, fragment and dedupe policy — the two sweeps were the
// same code twice, and only one of them was ever fixed.
function extractPageLinksBy(rawHtml, pageUrl, isTarget) {
  const html = decodeEntities(rawHtml);
  const links = [];
  const seen = new Set();
  let origin = '';
  let ownPath = '';
  try {
    const page = new URL(pageUrl);
    origin = page.origin;
    ownPath = page.pathname.replace(/\/+$/, '');
  } catch (error) {
    return links;
  }
  const anchorPattern = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let match;
  while ((match = anchorPattern.exec(html)) !== null) {
    const rawHref = match[1].trim();
    if (!rawHref || /^(?:javascript:|mailto:|data:|#)/i.test(rawHref)) {
      continue;
    }
    let url;
    try {
      url = new URL(rawHref, pageUrl);
    } catch (error) {
      continue;
    }
    if (url.origin !== origin || SHARE_HOST_PATTERN.test(url.hostname)) {
      continue;
    }
    if (url.pathname.replace(/\/+$/, '') === ownPath) {
      continue;
    }
    if (!isTarget(url)) {
      continue;
    }
    url.hash = '';
    const key = url.toString();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const titleMatch = /\btitle\s*=\s*["']([^"']+)["']/i.exec(match[0]);
    links.push({
      url: key,
      title: titleMatch ? decodeEntities(titleMatch[1]).trim() : ''
    });
  }
  return links;
}
// The card listing a human reads: anchors that point at a page holding media.
function extractVideoPageLinks(rawHtml, pageUrl) {
  return extractPageLinksBy(rawHtml, pageUrl, isVideoPageUrl);
}
// The listing one level up: anchors that point at another listing. Non-empty
// only on a directory page (/playlists, /categories, /top-performers), which is
// what lets the crawl tell "this page holds cards" from "this page holds
// shelves of cards" without a site-specific table.
function extractListingPageLinks(rawHtml, pageUrl) {
  return extractPageLinksBy(rawHtml, pageUrl, isListingPageUrl);
}
// A stable, short discriminator for a media URL. Used when a URL carries no id
// of its own, so two different assets on one page can never collapse onto the
// same filename — the failure that shows up as "Title.mp4", "Title (1).mp4", …
function shortUrlHash(url) {
  const text = normalizeMediaUrl(String(url || ''));
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = (hash * 31 + text.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}
// Tokenised media URLs carry parameters that are regenerated on every page load,
// so one video looks like a new URL each time and dedup never fires. Stripping
// them is what stops a single video being fetched dozens of times over.
const VOLATILE_QUERY_PARAMS = /^(rnd|rand|random|token|ts|time|timestamp|_|license_code|expire|expires|expiry|signature|sig|auth|nonce|sign|exp|acl|auth_key|authmod|ipoverride|hmac|md5|policy|hdnts|keypairid|key_pair_id|key-pair-id|x-amz-credential|x-amz-date|x-amz-expires|x-amz-security-token|x-goog-credential|x-goog-date|x-goog-expires)$/i;
function normalizeMediaUrl(url) {
  try {
    const parsed = new URL(url);
    // A signed URL's parameters are one credential: dropping `Signature` beside
    // `Policy` and `Key-Pair-Id` (CloudFront) leaves a URL that answers 403. Only
    // unsigned URLs get the volatile-parameter treatment.
    const keys = new Set([...parsed.searchParams.keys()].map(key => key.toLowerCase()));
    const cloudFrontSigned = keys.has('policy') && keys.has('signature') && keys.has('key-pair-id');
    const signed = cloudFrontSigned || keys.has('x-amz-signature') || keys.has('x-goog-signature');
    if (!signed) {
      for (const key of [...parsed.searchParams.keys()]) {
        if (VOLATILE_QUERY_PARAMS.test(key)) {
          parsed.searchParams.delete(key);
        }
      }
    }
    parsed.hash = '';
    return parsed.toString();
  } catch (error) {
    return url;
  }
}
// yt-dlp calls this clean_ext. These stems describe a *fragment or manifest* the
// URL pointed at, not the container that arrived: ".m4s" is an ISO fragmented-MP4
// segment, ".ism"/".mss" Smooth Streaming, ".mpd"/".m3u8" a manifest. Leaving one
// on the base name and then appending the container default is what produced
// "Title.m4s.mp4" in the library.
const STREAM_STEM_EXTENSIONS = /\.(m4s|ism|mss|m2ts|mpd|m3u8)$/i;
function ensureMediaExtension(filename, contentType) {
  const baseType = (contentType || '').split(';')[0].trim().toLowerCase();
  const extension = EXTENSION_BY_CONTENT_TYPE[baseType];
  // A name ending in an image extension describes the SOURCE URL (a thumbnail),
  // not the container that arrived. Video arriving under "…jpg.mp4" was Chrome
  // stacking extensions because we handed it the stale .jpg name — strip first.
  if (extension && mediaKinds().imageMediaExtensions.test(filename)) {
    return filename.replace(/\.[a-z0-9]{1,5}$/i, '') + extension;
  }
  // Stream names are not containers: a ".m3u8"/".ism"/".m4s" suffix describes
  // the playlist or segment the bytes were cut from, so it may not vouch for
  // the name here; the stem branch below strips it before the default lands.
  if (mediaKinds().knownMediaExtensions.test(filename) && !STREAM_STEM_EXTENSIONS.test(filename)) {
    // A media extension on the name is only trustworthy when it agrees with what
    // the server actually sent. "downloaded_media.mp4" carrying image/webp is
    // the name lying about the bytes: the header is the authority, so re-label.
    const current = (filename.match(/\.[a-z0-9]{1,5}$/i) || [''])[0].toLowerCase();
    if (extension && current && current !== extension) {
      return filename.slice(0, filename.length - current.length) + extension;
    }
    return filename;
  }
  if (extension) {
    return filename.replace(/\.[a-z0-9]{1,5}$/i, '') + extension;
  }
  // Type unmappable (octet-stream etc.). If the type itself says image, the
  // .jpg/.png name is honest and stays; otherwise an image suffix describes
  // a thumbnail URL and cannot be trusted — drop it so the caller appends
  // the container default exactly once, instead of Chrome stacking .jpg.mp4.
  if (mediaKinds().imageMediaExtensions.test(filename) && !/^image\//i.test(baseType)) {
    return filename.replace(/\.[a-z0-9]{1,5}$/i, '');
  }
  // A stream stem is not a container either, and the caller is about to append
  // ".mp4" because the name still does not look like media. Strip the fragment
  // marker so the container lands exactly once instead of stacking.
  if (STREAM_STEM_EXTENSIONS.test(filename)) {
    return filename.replace(/\.[a-z0-9]{1,5}$/i, '');
  }
  return filename;
}
function isImageMedia(media) {
  // Strip query/fragment by hand: the vocabulary tests anchor at the very end,
  // and the old pattern matched names at a URL end the same way.
  return /^image\//i.test(media.mimeType || '') ||
    /(?:^|\/)covers?(?:\/|$)/i.test(String(media.url || '')) ||
    mediaKinds().imageMediaExtensions.test(String(media.url || '').split('#')[0].split('?')[0]);
}
// The two ways a direct file can land: one body straight to chrome.downloads,
// or chunked in the worker. The chunk engine buffers the whole body in the
// worker's heap (a 2 GB file is a 2 GB ArrayBuffer, before the merge Blob and
// the SHA-256 pass copy it again), and a worker OOM dies mid-download with
// nothing on disk. Past this threshold the URL goes straight to chrome.downloads:
// the browser process streams it to disk.
const DIRECT_STREAM_MIN_BYTES = 256 * 1024 * 1024;
// Onion URLs require page-context fetch: direct HTTP from the service worker
// lacks the browser's session/cookies and gets HTML error pages back.
function isOnionUrl(url) {
  return mediaHosts().hostFromUrl(url).endsWith('.onion');
}

// A manifest is not a file to save: it is the thing that points at the files.
function isHlsUrl(url) {
  return /\.m3u8([?#]|$)/i.test(url || '');
}

function isDashUrl(url) {
  return /\.mpd([?#]|$)/i.test(url || '');
}
// The single download method a task should use. Pure: no chrome.* globals, no
// async, no side effects. Unlike the scraping plan — which runs every entry in
// order — a download task runs exactly one method, so the plan always carries
// at most one entry. An explicit segment list is a segments job by definition;
// a manifest is a manifest; everything else is a direct file.
function planDownload({ url, urls = null, exclude = [], mimeType = '' } = {}) {
  const plan = [];
  const skip = new Set(exclude);
  const hasSegments = Array.isArray(urls) && urls.length > 0;
  if (hasSegments) {
    if (!skip.has('segments')) {
      plan.push({ method: 'segments' });
    }
    return plan;
  }
  if (!skip.has('dash') && (isDashUrl(url) || /dash\+xml/i.test(mimeType))) {
    plan.push({ method: 'dash' });
    return plan;
  }
  if (!skip.has('hls') && (isHlsUrl(url) || /mpegurl/i.test(mimeType))) {
    plan.push({ method: 'hls' });
    return plan;
  }
  if (!skip.has('http')) {
    plan.push({ method: 'http' });
  }
  return plan;
}
// How a direct file should land, given the probe's answers. Pure: the inputs
// are the answers, never the probe itself. A non-Range host answers the whole
// file in one body; past the threshold that body must not be buffered in the
// worker.
function planHttpMode({ supportsRange, size } = {}) {
  if (!supportsRange && size >= DIRECT_STREAM_MIN_BYTES) {
    return 'direct';
  }
  return 'chunked';
}

// A live stream is a playlist that never ends: no EXT-X-ENDLIST means the
// window keeps rolling. Pure: the input is the playlist text.
function isLivePlaylist(text) {
  return !/#EXT-X-ENDLIST/i.test(String(text || ''));
}
// A live manifest is a rolling window: no mediaPresentationDuration (VOD
// manifests always carry it), a timeShiftBufferDepth, or a dynamic type. Pure:
// the input is the MPD text.
function isDashLive(mpdText) {
  const text = String(mpdText || '');
  if (/type="dynamic"/i.test(text)) {
    return true;
  }
  if (/timeShiftBufferDepth/i.test(text)) {
    return true;
  }
  if (!/mediaPresentationDuration="[^"]+"/i.test(text)) {
    return true;
  }
  return false;
}
// The subtitle rendition to pick from a master's EXT-X-MEDIA list: DEFAULT=YES
// wins, then the first declared, else null. Pure.
function pickSubtitleRendition(renditions) {
  const list = Array.isArray(renditions) ? renditions : [];
  return list.find(r => r && r.isDefault) || list[0] || null;
}

// Only defined in Node. In the service worker this whole file is inlined and
// `module` does not exist, so the block is skipped there.
// W2: one probe run costs up to 8 HEAD requests per asset, and the same URL
// re-enters on every auto-download batch of the tab. Cache the verdict per URL
// — including the "no quality segment" early return (negative caching) — and
// evict the oldest key at the cap. tabId is accepted for call-site context but
// the cache is keyed on the URL alone: the probe result is host state, not tab
// state.
const QUALITY_VARIANT_CACHE = new Map();
const QUALITY_VARIANT_CACHE_MAX = 200;

function rememberQualityVariants(url, result) {
  if (QUALITY_VARIANT_CACHE.size >= QUALITY_VARIANT_CACHE_MAX) {
    const oldest = QUALITY_VARIANT_CACHE.keys().next().value;
    if (oldest !== undefined) {
      QUALITY_VARIANT_CACHE.delete(oldest);
    }
  }
  QUALITY_VARIANT_CACHE.set(url, result);
  return result;
}

// Detect quality variants from a base URL. Sites like pedohub serve different
// qualities at /stream/ID/80p, /stream/ID/240p, etc. Given one variant URL,
// try to discover higher quality variants by probing common quality suffixes.
// RT-LINTGREEN: `tabId` is read nowhere in this function — the variant cache is keyed by
// URL, which is the right key because a quality suffix is a property of the stream, not of
// the tab that asked. The parameter stays (callers pass a tab) and is named `_tabId` so the
// no-unused-vars exception says out loud that this is deliberate, not unfinished.
async function discoverQualityVariants(url, _tabId) {
  if (QUALITY_VARIANT_CACHE.has(url)) {
    return QUALITY_VARIANT_CACHE.get(url);
  }
  const qualities = ['80p', '144p', '240p', '360p', '480p', '720p', '1080p', '1440p', '2160p'];
  const variants = [];
  
  // Try to find the quality segment in the URL
  let foundQuality = null;
  for (const q of qualities) {
    if (url.includes('/' + q) || url.includes('/' + q + '/')) {
      foundQuality = q;
      break;
    }
  }
  
  if (!foundQuality) {
    return rememberQualityVariants(url, { variants: [url], best: url });
  }
  
  // Probe higher qualities
  for (const q of qualities) {
    if (qualities.indexOf(q) <= qualities.indexOf(foundQuality)) {
      continue;
    }
    const candidate = url.replace('/' + foundQuality, '/' + q);
    try {
      let response = null;
      try {
        response = await fetchWithTimeout(candidate, {
          method: 'HEAD',
          timeoutMs: 5000
        });
      } catch {
        // Some origins refuse HEAD at the transport level; try the ranged GET.
      }
      if (!response || !response.ok) {
        response = await fetchWithTimeout(candidate, {
          method: 'GET',
          headers: { Range: 'bytes=0-0' },
          timeoutMs: 5000
        });
        if (response.body && typeof response.body.cancel === 'function') {
          Promise.resolve(response.body.cancel()).catch(() => {});
        }
      }
      if (response.ok) {
        variants.push({ url: candidate, quality: q });
      }
    } catch (e) {
      // Quality not available
    }
  }
  
  if (variants.length === 0) {
    return rememberQualityVariants(url, { variants: [url], best: url });
  }
  
  variants.sort((a, b) => qualities.indexOf(b.quality) - qualities.indexOf(a.quality));
  return rememberQualityVariants(url, { variants, best: variants[0].url });
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    tidyTitle,
    GENERIC_FILENAME_PATTERN,
    KNOWN_MEDIA_EXTENSIONS: mediaKinds().knownMediaExtensions,
    IMAGE_MEDIA_EXTENSIONS: mediaKinds().imageMediaExtensions,
    EXTENSION_BY_CONTENT_TYPE,
    VOLATILE_QUERY_PARAMS,
    SHARE_HOST_PATTERN,
    sanitizeFilename,
    isJunkName,
    extensionFromContentType,
    contentTypeNoun,
    resolveItemTitle,
    chaseTitleCandidate,
    chaseCollisionSuffix,
    deriveVideoId,
    composeTitleWithId,
    deriveSiteName,
    deriveExtension,
    expandFilenameTemplate,
    buildDownloadFilename,
    smartRulesFromConfig,
    parseSmartNamingToml,
    matchSmartRule,
    smartRuleMatchesUrl,
    applySmartMaxLength,
    sanitizeSmartName,
    applySmartReplacements,
    smartDirectoryFor,
    withSmartDirectory,
    SMART_NAMING_DEFAULT_RULE,
    stripSiteSuffix,
    filenameFromUrl,
    slugTitleFromUrl,
    ytDlpManifestTemplate,
    discoverQualityVariants,
    previewOwnerUrl,
    pickBaseFilename,
    assetRegistryKey,
    galleryAssetNeedsSuffix,
    looksLikePageUrl,
    isMediaContentType,
    looksLikeMediaPayload,
    sniffContainer,
    remuxPlan,
    isInitOnlyMp4,
    decodeEntities,
    decodeMediaText,
    isListingPageUrl,
    planScraping,
    isVideoPageUrl,
    epornerDirectUrl,
    extractVideoPageLinks,
    extractListingPageLinks,
    extractPageLinksBy,
    shortUrlHash,
    normalizeMediaUrl,
    ensureMediaExtension,
    isImageMedia,
    DIRECT_STREAM_MIN_BYTES,
    isOnionUrl,
    isHlsUrl,
    isDashUrl,
    planDownload,
    planHttpMode,
    isLivePlaylist,
    isDashLive,
    pickSubtitleRendition,
    sexComReachableMaster,
    SEXCOM_MASTER_URL
  };
}
