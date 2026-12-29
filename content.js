'use strict';

// Gecko has no `chrome` namespace on some surfaces; alias it before first use.
if (typeof globalThis.chrome === 'undefined' && typeof globalThis.browser !== 'undefined') {
  globalThis.chrome = globalThis.browser;
}

// A second injection (the export recovery path) must not stack a second
// observer and message listener on the same document.
var MediaDetector;

function logDiagnostic(event, detail) {
  try {
    if (chrome.runtime && chrome.runtime.sendMessage) {
      chrome.runtime.sendMessage({ action: 'logDiagnostic', event, detail }).catch(() => {});
    }
  } catch (error) {
    // Extension context invalidated mid-navigation; logging never costs the click.
  }
}

function isMediaForPath(path) {
  // /gifs/<slug> covers RedGIFs gif pages (and Giphy's gif pages share the shape);
  // its category pages live under /niches/ and /users/ instead.
  return /(?:^|\/)(?:watch|view|videos?|embed|shorts)\/[^/]/i.test(path) || /^\/gifs\/[^/]+\/?$/i.test(path) || /\.(?:mp4|webm|m3u8|mpd)(?:[?#]|$)/i.test(path);
}


function isChallengeDocument() {
  const text = String((document.documentElement && document.documentElement.innerHTML) || '').slice(0, 200000).toLowerCase();
  return /just a moment|cf-chl|challenge-platform|cf-browser-verification|enable javascript and cookies|checking your browser|verify you are human/.test(text) ||
    Boolean(document.querySelector('#challenge-form, #challenge-stage, iframe[src*="challenges.cloudflare.com"]'));
}

function isAdUrl(url) {
  try {
    const parsed = new URL(String(url || ''), location.href);
    return /(?:^|\/)(?:ads?|advert(?:ising)?|sponsor(?:ed)?|promoted)(?:[/._-]|$)/i.test(parsed.pathname) ||
      (/(?:^|\/)iframe\.php(?:\?|$)/i.test(parsed.pathname) && /[?&]idzone=/.test(parsed.search)) ||
      /(?:^|\.)(?:doubleclick\.net|googlesyndication\.com|adnxs\.com|googleadservices\.com|adservice\.google\.com|exdynsrv\.com)$/i.test(parsed.hostname);
  } catch {
    return false;
  }
}

function isAdContainer(node) {
  if (!node || !node.closest) return false;
  const container = node.closest(
    '.ads, .ad, .ad-container, .ad-slot, .slot-frame, .slot-place, [class*="slot-band"], [data-ad], [data-ad-slot], [data-testid*="ad-" i], [aria-label*="advertisement" i]'
  );
  if (!container) return false;
  // Some test doubles return a card for every selector. Require an actual ad
  // marker on the returned element instead of treating any ancestor as an ad.
  const marker = [
    container.className || '', container.id || '',
    container.getAttribute?.('data-ad') || '',
    container.getAttribute?.('data-ad-slot') || '',
    container.getAttribute?.('data-testid') || '',
    container.getAttribute?.('aria-label') || '',
  ].join(' ');
  return /(?:^|\s)(?:ads?|ad-container|ad-slot|slot-frame|slot-place|slot-band)(?:\s|$)|data-ad|advertisement|ad-/i.test(marker);
}

// FamilypornER and similar sites keep the real per-video title in a
// `toStore` object, while an ad or related player can supply a different
// heading. Prefer that structured title over generic DOM text.
function structuredPageTitle(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return null;
  for (const script of container.querySelectorAll('script')) {
    const text = script.textContent || '';
    const start = text.indexOf('toStore');
    if (start < 0) continue;
    const block = text.slice(start, start + 5000);
    const match = block.match(/"title"\s*:\s*"((?:\\.|[^"\\])*)"/);
    if (!match) continue;
    let title = match[1];
    try { title = JSON.parse(`"${title}"`); } catch { /* keep the raw string */ }
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      const decoder = document.createElement('textarea');
      decoder.innerHTML = title;
      title = decoder.value;
    } else {
      title = title.replace(/&amp;/g, '&').replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
    }
    const clean = String(title).replace(/\s+/g, ' ').trim();
    if (clean) return clean.slice(0, 180);
  }
  return null;
}

if (!window.__ablieratedContentLoaded) {
window.__ablieratedContentLoaded = true;

MediaDetector = class MediaDetector {
  constructor() {
    this.mediaElements = new WeakMap();
    this.mutationObserver = new MutationObserver(this.handleMutations.bind(this));
    this.destroyed = false;
    this.scrollDriveActive = false;
    this.inlineSeen = new Set();
    this.inlineCount = 0;
    this.inlineBytes = 0;
    // Quiet-period settle: the last time the DOM grew media-bearing nodes. The
    // settle heuristic waits for this to go quiet before re-running the tap.
    this.lastMediaBearingMutationAt = Date.now();
    this.settled = false;
  }

  init() {
    if (this.destroyed) {
      return;
    }
    if (!chrome.runtime || !chrome.runtime.id) {
      this.destroyed = true;
      return;
    }
    if (document.body) {
      this.mutationObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributeOldValue: true,
        attributeFilter: ['src', 'srcset', 'data-src', 'data-srcset', 'data-hls-player', 'data-dash-player']
      });

      this.processExistingMedia();
      this.autoRevealLazy();
      this.inlineDataDownload();

      // Quiet-period settle: stop once the page has been quiet for QUIET_MS
      // (capped at SETTLE_CAP_MS), then re-run the tap. A fixed retry ladder
      // is a fingerprint: a page that hydrates in 800ms gets the same 5 ticks
      // as one that never settles.
      const QUIET_MS = 900;
      const SETTLE_CAP_MS = 12000;
      const MAX_TICKS = Math.ceil(SETTLE_CAP_MS / 250);
      const startedAt = Date.now();
      let tickCount = 0;
      const tick = () => {
        if (this.destroyed) {
          return;
        }
        tickCount += 1;
        const quiet = Date.now() - this.lastMediaBearingMutationAt;
        if (quiet >= QUIET_MS || Date.now() - startedAt >= SETTLE_CAP_MS || tickCount >= MAX_TICKS) {
          // Re-run the tap after settle: a lazy-loaded player that mounted
          // during the quiet window is now visible to the scan.
          this.settled = true;
          this.processExistingMedia();
          this.autoRevealLazy();
          this.inlineDataDownload();
          return;
        }
        setTimeout(tick, 250);
      };
      setTimeout(tick, 250);
    }
  }

  mediaMutationCandidate(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
    const tag = String(node.tagName || '').toLowerCase();
    if (tag === 'video' || tag === 'audio') return true;
    if (tag === 'source') return this.isMediaSource(node);
    if (node.querySelector && node.querySelector('video, audio, source')) return true;
    const url = this.getMediaUrl(node);
    if (!url) return false;
    try {
      return isMediaForPath(new URL(url).pathname);
    } catch (error) {
      return false;
    }
  }

  handleMutations(mutations) {
    for (const mutation of mutations) {
      if (mutation.type === 'childList' && mutation.addedNodes.length > 0) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            // Only media-bearing additions restart the quiet window. A gallery
            // wrapper counts through its descendants; an avatar or plain div
            // does not keep a busy page artificially unsettled.
            if (this.mediaMutationCandidate(node)) {
              this.lastMediaBearingMutationAt = Date.now();
              this.settled = false;
            }
            this.processNodeTree(node);
            this.autoRevealLazy(node);
            this.inlineDataDownload(node);
          }
        }
      }

      if (mutation.type === 'attributes') {
        if (this.mediaMutationCandidate(mutation.target)) {
          this.lastMediaBearingMutationAt = Date.now();
          this.settled = false;
        }
        this.processNode(mutation.target);
        this.inlineDataDownload(mutation.target);
      }
    }
  }

  processExistingMedia() {
    const mediaElements = document.querySelectorAll('video, audio, source, img');
    for (const element of mediaElements) {
      this.processNode(element);
    }
  }

  // Lazy-load auto-reveal: media below the fold is only requested once the
  // site's IntersectionObserver (or data-src swap) fires on scroll, so the
  // sniffer otherwise sees just the above-the-fold assets. Promote lazy attributes
  // on initial content and later mutation batches, then drive the site's loaders.
  autoRevealLazy(root = document) {
    if (!document.body || this.destroyed) {
      return;
    }

    const lazyAttr = (node) => {
      for (const attr of ['data-src', 'data-lazy-src', 'data-srcset', 'data-lazy-srcset']) {
        const value = node.getAttribute(attr);
        if (value && value.trim()) {
          return { target: attr.endsWith('srcset') ? 'srcset' : 'src', value: value.trim() };
        }
      }
      return null;
    };
    const looksReal = (value) =>
      /\.(jpe?g|png|webp|gif|avif|mp4|webm|m3u8|mpd|mp3|m4a|ogg|opus)([?#]|$)/i.test(value || '');

    let promoted = 0;
    const descendants = root.querySelectorAll
      ? Array.from(root.querySelectorAll('img, source, video, audio, iframe'))
      : [];
    for (const element of [root, ...descendants]) {
      if (!element.getAttribute) {
        continue;
      }
      if (looksReal(element.getAttribute('src') || element.getAttribute('srcset') || '') ||
          looksReal(element.getAttribute('poster') || '')) {
        continue;
      }
      const lazy = lazyAttr(element);
      if (lazy && lazy.target && element.getAttribute(lazy.target) !== lazy.value) {
        try {
          element.setAttribute(lazy.target, lazy.value);
          promoted++;
        } catch {
          // Frozen attribute (custom elements): nothing to promote.
        }
      }
      if (element.getAttribute('loading') === 'lazy') {
        element.setAttribute('loading', 'eager');
      }
      if (promoted >= 400) {
        break;
      }
    }

    // Autoscroll has exactly one trigger: a bulk download click (the driveScroll
    // message). A page that keeps loading clips never scrolls under someone who
    // is just reading, and a single-item pick leaves the view where it was.
  }

  async driveScrollLazyIfEnabled() {
    if (this.destroyed || this.scrollDriveActive) {
      return;
    }
    try {
      const settings = await chrome.storage.local.get(['autoScrollFeeds', 'primaryScope']);
      if (settings.autoScrollFeeds !== true) {
        return;
      }
      // Only the two bulk scopes scroll. 'item' means "the best thing on this
      // view", so scrolling away from it is the wrong move; the scope is the
      // reader's intent, and no scope picked yet reads as 'item'.
      const scope = settings.primaryScope || 'single';
      if (scope !== 'tab' && scope !== 'tabs') {
        return;
      }
      await this.driveScrollLazy();
    } catch {
      // Storage failure leaves auto-scroll off.
    }
  }

  async driveScrollLazy() {
    if (this.scrollDriveActive || this.destroyed) {
      return;
    }
    console.log('[autoscroll] driveScrollLazy starting');
    this.scrollDriveActive = true;
    const step = Math.max(400, Math.floor((window.innerHeight || 800) / 2));
    let y = step;
    try {
      // Re-read scrollHeight every step: virtualized feeds grow as you scroll.
      // A later mutation batch restarts this driver after a completed pass.
      for (let ticks = 0; ticks < 60 && !this.destroyed && y < document.body.scrollHeight; ticks++) {
        window.scrollTo(0, y);
        y += step;
        try {
          await new Promise((advance) => setTimeout(advance, 120));
        } catch {
          return;
        }
      }
      window.scrollTo(0, 0);
    } finally {
      this.scrollDriveActive = false;
    }
  }

  processNodeTree(node) {
    this.processNode(node);
    if (node.querySelectorAll) {
      for (const element of node.querySelectorAll('video, audio, source')) {
        this.processNode(element);
      }
      for (const element of node.querySelectorAll('img')) {
        this.processNode(element);
      }
    }
  }

  isPromotedPost(node) {
    const article = node.closest && node.closest('article');
    if (!article) return false;
    if (article.querySelector && article.querySelector('[data-testid="promotedIndicator"]')) {
      return true;
    }
    const labels = article.querySelectorAll ? article.querySelectorAll('span') : [];
    return Array.from(labels).some(label =>
      /^(?:ad|promoted|sponsored)$/i.test(String(label.textContent || '').trim()));
  }

  reportAd(node, url, dropClass) {
    if (!url || !/^https?:/i.test(url)) return;
    this.mediaElements.set(node, { detectedUrl: url, ad: true });
    try {
      chrome.runtime.sendMessage({
        action: 'adDetected',
        mediaInfo: { detectedUrl: url, dropClass }
      }).catch(() => {});
    } catch (error) {
      this.destroy();
    }
  }

  isMainMedia(node) {
    return Boolean(node && node.closest && node.closest('.gff-player, .jtg-watch, .watch-main, .video-container'));
  }

  processNode(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) {
      return;
    }

    const mediaTag = node.tagName.toLowerCase();
    if (mediaTag === 'img') {
      const detectedUrl = this.getMediaUrl(node);
      const previous = this.mediaElements.get(node);
      if (previous && previous.detectedUrl === detectedUrl) return;
      const promoted = this.isPromotedPost(node);
      if (promoted || isAdContainer(node)) {
        this.reportAd(node, detectedUrl, promoted ? DROP_CLASSES.AD_CREATIVE : DROP_CLASSES.AD_SLOT);
        return;
      }
      if (!detectedUrl || !/^https?:/i.test(detectedUrl) || !this.isMainMedia(node)) return;
      const mediaInfo = {
        visible: this.isVisible(node),
        streamType: 'image',
        detectedUrl,
        filename: this.suggestFilename(detectedUrl),
        title: this.pageTitle(),
        itemTitle: this.tidyItemTitle(this.itemTitle(node)),
        metadata: this.itemMetadata(node),
        site: this.siteName(),
        tags: this.pageTags(),
        thumbnail: detectedUrl,
        pageUrl: location.href,
        mediaCount: document.querySelectorAll('video, audio').length,
        timestamp: Date.now()
      };
      this.mediaElements.set(node, mediaInfo);
      try {
        chrome.runtime.sendMessage({ action: 'mediaDetected', mediaInfo }).catch(() => {});
      } catch (error) {
        this.destroy();
      }
      return;
    }
    if (mediaTag === 'video' || mediaTag === 'audio' || mediaTag === 'source') {
      const detectedUrl = this.getMediaUrl(node);
      const previous = this.mediaElements.get(node);
      if (previous && previous.detectedUrl === detectedUrl) {
        return;
      }
      const promoted = this.isPromotedPost(node);
      if (promoted || isAdContainer(node)) {
        this.reportAd(node, detectedUrl, promoted ? DROP_CLASSES.AD_CREATIVE : DROP_CLASSES.AD_SLOT);
        return;
      }
      // A <source> with no media MIME on its parent is almost always an
      // image srcset (e.g. a footer banner PNG) rather than a real media
      // source. The background sniffer already sees the JS-loaded stream,
      // so the DOM scan here is best-effort: don't pollute it with image
      // URLs that the download engine will try to fetch and fail on.
      if (mediaTag === 'source' && !this.isMediaSource(node)) {
        return;
      }
      // Skip blob:, data:, and anything else the worker can't fetch.
      if (!detectedUrl || !/^https?:/i.test(detectedUrl)) {
        return;
      }
      if (isAdUrl(detectedUrl)) {
        this.reportAd(node, detectedUrl, DROP_CLASSES.AD_NETWORK);
        return;
      }

      const mediaInfo = {
        visible: this.isVisible(node),
        streamType: this.detectStreamType(detectedUrl),
        detectedUrl,
        filename: this.suggestFilename(detectedUrl),
        title: this.pageTitle(),
        itemTitle: this.tidyItemTitle(this.itemTitle(node)),
        metadata: this.itemMetadata(node),
        site: this.siteName(),
        tags: this.pageTags(),
        // The poster is the card's thumbnail; sites set it relative
        // (poster="thumb.jpg"), so resolve against the page before trusting it.
        // On a <source>, the poster sits on the wrapping <video>.
        thumbnail: (() => {
          const posterHost = mediaTag === 'source'
            ? (node.closest('video') || node.parentElement)
            : node;
          const poster = posterHost && posterHost.poster;
          if (!poster) return null;
          try {
            const abs = new URL(poster, location.href).href;
            return /^https?:/i.test(abs) ? abs : null;
          } catch { return null; }
        })(),
        pageUrl: location.href,
        mediaCount: document.querySelectorAll('video, audio').length,
        timestamp: Date.now()
      };

      this.mediaElements.set(node, mediaInfo);

      // After an extension reload, orphaned content scripts throw
      // synchronously from sendMessage ("Extension context invalidated");
      // a .catch cannot see it.
      if (!chrome.runtime || !chrome.runtime.id) {
        this.destroy();
        return;
      }
      try {
        chrome.runtime.sendMessage({
          action: 'mediaDetected',
          mediaInfo
        }).then(() => console.log('Media detected:', mediaInfo.detectedUrl))
          .catch(() => {});
      } catch {
        this.destroy();
      }
    }
  }

  // F9: the localStorage-token capture lane (sendSiteTokens -> saveSiteTokens ->
  // siteAuth[origin].tokens) was write-only -- nothing ever read those tokens
  // back out, so it only vacuumed page-controlled secrets into persistent
  // extension storage (attacker-seeding + over-capture of real user sessions).
  // Removed: the page's localStorage is no longer read or forwarded.

  detectStreamType(url) {
    if (url.includes('.m3u8') || url.includes('m3u8')) {
      return 'hls';
    }
    if (url.includes('.mpd') || url.includes('dash')) {
      return 'dash';
    }
    return 'standard';
  }

  isMediaSource(node) {
    // A <source> is media if:
    //   - its nearest media ancestor (<video>/<audio>) exists and the source
    //     itself (or its ancestor) declares a video/audio MIME type, OR
    //   - the source's src/srcset URL has a video/audio extension.
    // Otherwise it's an image srcset (banner, avatar, etc.) and should be
    // ignored: the background sniffer already picks up the real stream.
    const mime = (node.getAttribute && node.getAttribute('type')) || '';
    if (/^(video|audio)\//i.test(mime)) return true;
    const mediaAncestor = node.closest('video, audio');
    if (!mediaAncestor) return false;
    const src = node.getAttribute && node.getAttribute('src');
    const srcset = node.getAttribute && node.getAttribute('srcset');
    const candidate = (src || (srcset && srcset.split(' ')[0]) || '');
    return /\.(mp4|webm|m4v|mkv|mov|m3u8|mpd|mp3|m4a|ogg|opus)([?#]|$)/i.test(candidate);
  }

  getMediaUrl(element) {
    const attributes = ['src', 'data-src', 'data-srcset', 'srcset'];
    for (const attr of attributes) {
      if (element.hasAttribute && element.hasAttribute(attr)) {
        const value = element.getAttribute(attr);
        if (value && value.trim()) {
          try {
            const absolute = new URL(value.trim().split(' ')[0], window.location.href);
            // A blob/data/placeholder src is not a reason to ignore a valid
            // lazy attribute later in the list.
            if (/^https?:$/.test(absolute.protocol)) return absolute.href;
          } catch {
            // Try the next attribute rather than returning a placeholder null.
          }
        }
      }
    }
    return null;
  }

  suggestFilename(url) {
    try {
      const pathname = new URL(url, window.location.href).pathname;
      const raw = decodeURIComponent(pathname.split('/').pop() || '');
      // M-139: control-char strip — the point of the replace; pinned inline so
      // the global no-control-regex rule can stay on.
      // eslint-disable-next-line no-control-regex
      const cleaned = raw.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 120);
      if (cleaned) {
        return cleaned;
      }
    } catch (error) {
      // fall through
    }
    return 'downloaded_media';
  }

  // og:title is the video's own title; document.title on a listing page
  // describes the list instead, which is how downloads end up sharing a name.
  // Sites append " - SiteName", so strip exactly that suffix when it is known.
  pageTitle() {
    const structured = structuredPageTitle(document);
    if (structured) return structured;
    const meta = (name) => {
      const element = document.querySelector(`meta[property="${name}"]`);
      return element ? (element.getAttribute('content') || '').trim() : '';
    };

    const raw = meta('og:title') || document.title || '';
    // og:site_name is frequently missing, so also compare against the hostname,
    // which is exactly what sites append: "Title - ThisVid.com" on thisvid.com.
    const host = normalizeHost(location.hostname);
    const brand = host.split('.')[0];
    const suffixes = [meta('og:site_name'), host, brand, host.split('.').pop()]
      .filter(Boolean)
      .map((suffix) => suffix.toLowerCase());

    // Sites append the brand with any of several separators, and brand names are not
    // always the hostname (" | RedGIFs" on redgifs.com), so match the word, not the
    // whole dotted host, and only drop it when it really is the site.
    for (const separator of [' - ', ' | ', ' — ', ' · ']) {
      const cut = raw.lastIndexOf(separator);
      if (cut === -1) {
        continue;
      }
      const tail = raw.slice(cut + separator.length).trim().toLowerCase().replace(/\s+/g, '');
      if (!tail) {
        continue;
      }
      if (suffixes.some((suffix) => tail === suffix || tail.startsWith(suffix) || suffix.startsWith(tail))) {
        return raw.slice(0, cut).trim() || null;
      }
    }
    return raw.trim() || null;
  }

  tidyItemTitle(raw) {
    // Same furniture strip as lib/media-naming's tidyTitle: content.js is a
    // standalone script and cannot import it, so the three lines live twice.
    if (!raw) {
      return raw;
    }
    let t = String(raw).replace(/\s+/g, ' ').trim();
    t = t.replace(/\s*\(\s*[0-9a-f]{6,16}\s*\)\s*$/i, '');
    t = t.replace(/\s*\(\s*[0-9a-f]{6,16}\s*$/i, '');
    return t.trim() || null;
  }

  itemTitle(node) {
    // The media element's own data-title is the strongest signal.
    const direct = node.getAttribute && node.getAttribute('data-title');
    if (direct && direct.trim()) {
      return direct.trim().slice(0, 180);
    }

    const container = node.closest('article, figure, li, [data-title], [data-video-id], [data-id]') || node.parentElement;
    if (!container) {
      return null;
    }
    const structured = structuredPageTitle(container);
    if (structured) return structured;

    const tweetText = container.querySelector && container.querySelector('[data-testid="tweetText"]');
    if (tweetText) {
      const text = String(tweetText.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) return text.slice(0, 180);
    }

    // Look for a heading or title element within the container.
    const heading = container.querySelector && container.querySelector('h1, h2, h3, h4, h5, h6, .title, .video-title, [class*="title"]');
    if (heading) {
      const text = String(heading.textContent || '').replace(/\s+/g, ' ').trim();
      if (text && text.length <= 180) {
        return text;
      }
    }

    // Fall back to the container's own data-title or aria-label.
    const containerLabel = ['data-title', 'aria-label']
      .map(name => container.getAttribute && container.getAttribute(name))
      .find(Boolean);
    if (containerLabel && containerLabel.trim()) {
      return containerLabel.trim().slice(0, 180);
    }

    // The container's text content is a real title when it's short and distinct.
    // Filter out common UI words that indicate buttons/links, not titles.
    const text = String(container.textContent || '').replace(/\s+/g, ' ').trim();
    if (text && text.length <= 160) {
      // M-139: these were two raw backspace bytes where word boundaries were
      // intended — the pattern never matched a word edge. Restored as \b.
      const uiWords = /\b(add|remove|favourite|favorites|bookmark|share|download|play|pause|next|prev|close|menu|settings)\b/i;
      if (!uiWords.test(text)) {
        return text;
      }
    }

    // Last resort: the page title.
    return this.pageTitle();
  }

  // The full metadata set the naming cascade reads. One enriched entry per item:
  // the nearest source wins, and every value is a real string or absent — never
  // an empty array, never the literal "null". Content-Disposition is not here;
  // it is a response header and rides in the sniffer's entry, not the DOM.
  itemMetadata(node) {
    const out = {
      alt: null,
      ariaLabel: null,
      datasetName: null,
      figcaption: null,
      figure: null,
      jsonLdName: null,
      nextDataAlt: null
    };
    if (!node || !node.getAttribute) {
      return out;
    }
    const attr = (name) => {
      try { return String(node.getAttribute(name) || '').trim(); } catch { return ''; }
    };
    out.alt = attr('alt') || null;
    out.ariaLabel = attr('aria-label') || null;
    out.datasetName = attr('data-name') || attr('data-title') || null;

    // Parent traversal: the figure's own caption is the strongest context name
    // the DOM can offer, and it is not the shared page title.
    const container = node.closest &&
      node.closest('article, figure, li, [data-title], [data-video-id], [data-id]');
    if (container) {
      const figcaption = container.querySelector && container.querySelector('figcaption');
      if (figcaption) {
        out.figcaption = String(figcaption.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 180) || null;
      }
      const figure = container.closest && container.closest('figure');
      if (figure && !out.figure) {
        const figcaptionText = figure.querySelector && figure.querySelector('figcaption');
        if (figcaptionText) {
          out.figure = String(figcaptionText.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 180) || null;
        }
      }
      // The container's own label attribute is a real source, not the page title.
      const containerLabel = ['data-title', 'title', 'aria-label', 'alt']
        .map(name => container.getAttribute && container.getAttribute(name))
        .find(Boolean);
      if (containerLabel && !out.alt) {
        out.alt = String(containerLabel).trim().slice(0, 180);
      }
    }

    // JSON-LD: the page's structured data carries the real name of the asset.
    try {
      for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
        const data = JSON.parse(script.textContent || 'null');
        const nodes = Array.isArray(data) ? data : [data];
        for (const entry of nodes) {
          const name = entry && (entry.name || entry.headline || entry.title);
          if (name) {
            out.jsonLdName = String(name).trim().slice(0, 180);
            break;
          }
        }
        if (out.jsonLdName) {
          break;
        }
      }
    } catch {
      // Malformed JSON-LD is common; fall through.
    }

    // __NEXT_DATA__: the embedded JSON blob carries the same alt fields.
    try {
      const next = document.querySelector('script#__NEXT_DATA__');
      if (next) {
        const data = JSON.parse(next.textContent || 'null');
        const alt = this.findNextDataAlt(data);
        if (alt) {
          out.nextDataAlt = alt.slice(0, 180);
        }
      }
    } catch {
      // Malformed __NEXT_DATA__ is common; fall through.
    }
    if (this.isMainMedia(node)) out.mainMedia = true;
    return out;
  }

  // A positive visibility signal: media inside a display:none container is
  // recorded as hidden so the popup can drop it with the reason 'visibility'.
  // Unknown (null) is kept — the sniffer and the scrape never see the DOM.
  isVisible(node) {
    try {
      if (!node || !node.getBoundingClientRect) {
        return null;
      }
      const rect = node.getBoundingClientRect();
      if (rect && (rect.width > 0 || rect.height > 0)) {
        return true;
      }
      if (node.offsetParent !== null) {
        return true;
      }
      return false;
    } catch {
      return null;
    }
  }

  findNextDataAlt(data) {
    const seen = new Set();
    const walk = (node, depth) => {
      if (!node || typeof node !== 'object' || depth > 8 || seen.has(node)) {
        return null;
      }
      seen.add(node);
      for (const key of ['alt', 'altText', 'alt_text', 'alt_description']) {
        const value = node[key];
        if (typeof value === 'string' && value.trim()) {
          return value.trim();
        }
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) {
          for (const entry of value) {
            const found = walk(entry, depth + 1);
            if (found) {
              return found;
            }
          }
        } else if (value && typeof value === 'object') {
          const found = walk(value, depth + 1);
          if (found) {
            return found;
          }
        }
      }
      return null;
    };
    return walk(data, 0);
  }

  siteName() {
    const meta = document.querySelector('meta[property="og:site_name"]');
    const declared = meta ? (meta.getAttribute('content') || '').trim() : '';
    return declared || location.hostname.replace(/^www\./i, '') || null;
  }

  pageTags() {
    const tags = new Set();
    const add = (value) => {
      for (const part of String(value || '').split(',')) {
        const tag = part.trim();
        if (tag && tag.length <= 60) {
          tags.add(tag);
        }
      }
    };

    for (const meta of document.querySelectorAll(
      'meta[property="og:video:tag"], meta[property="video:tag"], meta[name="keywords"]'
    )) {
      add(meta.getAttribute('content'));
    }

    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const data = JSON.parse(script.textContent || 'null');
        for (const node of (Array.isArray(data) ? data : [data])) {
          const kw = node && (node.keywords || node.tags);
          if (kw) {
            add(Array.isArray(kw) ? kw.join(',') : kw);
          }
        }
      } catch {
        // Malformed JSON-LD is common; the meta tags above already cover most sites.
      }
    }

    return Array.from(tags).slice(0, 20);
  }

  destroy() {
    this.destroyed = true;
    if (this.mutationObserver) {
      this.mutationObserver.disconnect();
    }
  }

  // Inline data URIs never reach the network sniffer. Scan initial and inserted
  // content on any site; the background applies the user's auto-download setting
  // and saves the data directly, avoiding a second in-memory media fetch.
  inlineDataDownload(root = document) {
    // M-76: total byte ceiling for inline data: harvests. The per-item count
    // cap (300) and the per-item floor (15000 chars) bound how many, never how
    // much. Function-scoped: a second injection re-runs this file in one context.
    const MAX_INLINE_BYTES = 32 * 1024 * 1024;
    const channel = (location.href.match(/[?&]channel=([^&]+)/) || [null, ''])[1];
    const pathSlug = location.pathname.split('/').filter(Boolean).join('-');
    const sourceName = channel || `${location.hostname}${pathSlug ? `-${pathSlug}` : ''}`;
    const slug = sourceName.replace(/[^a-z0-9_-]/gi, '_').slice(0, 80);
    const descendants = root.querySelectorAll
      ? Array.from(root.querySelectorAll('img, image, video, audio'))
      : [];
    for (const element of [root, ...descendants]) {
      if (!element.getAttribute) {
        continue;
      }
      const src = element.getAttribute('src') || element.getAttribute('data-src') || '';
      const mimeMatch = /^data:(image|video|audio)\/([a-z0-9][a-z0-9.+-]*);base64,/i.exec(src);
      if (!mimeMatch || src.length < 15000) {
        continue;
      }
      const key = src.length + ':' + src.slice(200, 2200);
      if (this.inlineSeen.has(key)) {
        continue;
      }
      this.inlineSeen.add(key);
      // M-76: 300 items is a count cap; the bytes behind them were not capped.
      // A page of arbitrary-size data URIs would buffer and post without bound.
      if (this.inlineBytes + src.length > MAX_INLINE_BYTES) {
        continue;
      }
      this.inlineBytes += src.length;
      const subtype = mimeMatch[2].toLowerCase();
      const ext = ({ jpeg: 'jpg', jpe: 'jpg', mpeg: 'mp3', quicktime: 'mov' })[subtype] || subtype;
      this.inlineCount++;
      const filename = slug + '/' + slug + '_' + String(this.inlineCount).padStart(3, '0') + '.' + ext;
      try {
        chrome.runtime.sendMessage({
          action: 'downloadInlineData',
          mediaInfo: {
            url: src,
            filename,
            pageUrl: location.href,
            title: this.tidyItemTitle(this.itemTitle(element))
          }
        }).catch(() => {});
      } catch {
        return;
      }
      if (this.inlineCount >= 300) {
        return;
      }
    }
  }
};


/* eslint-disable no-inner-declarations -- these extractors are declared inside the double-injection guard on purpose: a second injection skips the whole block. */
// ---- Site-specific extractors (stolen from Video DownloadHelper's shape) ----
// Each reads the page's OWN player state — the canonical manifest the player was
// handed — rather than guessing from the network. They return items shaped like
// the sniffer's (url, title, pageUrl, kind) so the detection merge treats them as
// first-class. A null/empty result means "this page has no player state to read",
// and the generic sniffer + HTML sweep stand in for it.
//
// The extractors are conservative: they only read globals the page itself set
// (window.ytInitialPlayerResponse, the Vimeo player config, etc.). They never
// execute page code and never touch the DOM beyond reading attributes, so a site
// that changes its player does not break the rest of the detector.
function siteExtractYouTube() {
  try {
    const resp = window.ytInitialPlayerResponse ||
      (window.ytcfg && window.ytcfg.data && window.ytcfg.data.playerResponse);
    if (!resp) {
      return [];
    }
    const items = [];
    const title = (resp.videoDetails && (resp.videoDetails.title || resp.videoDetails.shortDescription)) ||
      document.title || null;
    const push = (url, kind) => {
      if (url && /^https?:/i.test(url) && !items.some(i => i.url === url)) {
        items.push({ url, title, kind: kind || 'video', synthetic: false });
      }
    };
    const formats = ((resp.streamingData || {}).formats) || [];
    const adaptive = ((resp.streamingData || {}).adaptiveFormats) || [];
    const progressive = formats.filter(f => f.url && f.mimeType && /video\//.test(f.mimeType))
      .sort((a, b) => (parseInt(b.bitrate || 0, 10) - parseInt(a.bitrate || 0, 10)));
    if (progressive[0] && progressive[0].url) push(progressive[0].url, 'video');
    const bestVideo = adaptive.filter(f => f.url && /video\//.test(f.mimeType || ''))
      .sort((a, b) => (parseInt(b.bitrate || 0, 10) - parseInt(a.bitrate || 0, 10)));
    if (bestVideo[0] && bestVideo[0].url) push(bestVideo[0].url, 'video');
    const bestAudio = adaptive.filter(f => f.url && /audio\//.test(f.mimeType || ''))
      .sort((a, b) => (parseInt(b.bitrate || 0, 10) - parseInt(a.bitrate || 0, 10)));
    if (bestAudio[0] && bestAudio[0].url) push(bestAudio[0].url, 'audio');
    return items;
  } catch (error) {
    return [];
  }
}

function siteExtractVimeo() {
  try {
    const cfg = window.vimeoPlayerConfig || (window.VimeoPlayer && window.VimeoPlayer.config);
    let url = null;
    if (cfg && cfg.url) {
      url = cfg.url;
    } else if (window.VimeoPlayer && typeof window.VimeoPlayer.getVideoUrl === 'function') {
      try { url = window.VimeoPlayer.getVideoUrl(); } catch (e) { url = null; }
    }
    const title = (document && document.title) || null;
    if (url && /^https?:/i.test(url)) {
      return [{ url, title, kind: 'video', synthetic: false }];
    }
    return [];
  } catch (error) {
    return [];
  }
}

function siteExtractMeta() {
  // Facebook/Instagram/Threads/VK/Bilibili/Kick: the player's source is on the
  // <video> element or its <source> child. Reading the DOM is the one shape that
  // works across all of them without knowing each player's internal config.
  try {
    const items = [];
    const title = document.title || null;
    for (const el of Array.from(document.querySelectorAll('video')).slice(0, 5)) {
      const src = el.currentSrc || el.src ||
        (el.querySelector && (el.querySelector('source') || {}).src) || null;
      if (src && /^https?:/i.test(src) && !items.some(i => i.url === src)) {
        items.push({ url: src, title, kind: 'video', synthetic: false });
      }
    }
    return items;
  } catch (error) {
    return [];
  }
}

// The registry: hostname matcher -> extractor. First match wins; the functions
// keep the registry small and let wildcard hosts share one extractor.
const SITE_EXTRACTORS = [
  { match: (host) => /(^|\.)youtube\.com$|(^|\.)youtube-nocookie\.com$|(^|\.)youtu\.be$/i.test(host), extract: siteExtractYouTube },
  { match: (host) => /(^|\.)vimeo\.com$|player\.vimeo\.com$/i.test(host), extract: siteExtractVimeo },
  { match: (host) => /(^|\.)facebook\.com$|(^|\.)fb\.watch$|(^|\.)instagram\.com$|(^|\.)threads\.net$/i.test(host), extract: siteExtractMeta },
  { match: (host) => /(^|\.)vk\.com$|(^|\.)vk\.ru$|(^|\.)vkvideo\.ru$/i.test(host), extract: siteExtractMeta },
  { match: (host) => /(^|\.)bilibili\.com$|(^|\.)bilibili\.tv$/i.test(host), extract: siteExtractMeta },
  { match: (host) => /(^|\.)kick\.com$/i.test(host), extract: siteExtractMeta }
];

function siteExtractForPage() {
  try {
    const host = normalizeHost(location.hostname);
    for (const entry of SITE_EXTRACTORS) {
      if (entry.match && entry.match(host)) {
        return entry.extract();
      }
    }
  } catch (error) {
    // A hostile or unusual hostname must not break the generic detector.
  }
  return [];
}
/* eslint-enable no-inner-declarations */

const bootstrapDetection = () => {
  // Challenge pages keep Cloudflare's own scripts, UA, canvas and WebGL intact.
  // The broker's read-only destination probe is the only code it needs here.
  if (isChallengeDocument()) {
    return;
  }
  // Gmail: nothing here is ever "media to sniff", and the observer +
  // scroll-driving + 1s re-init loop measurably break Gmail's virtual-list
  // UI and its account/connect handoffs (blank threads, stuck sign-in tab).
  // Bail out entirely — no observer, no listener, no timers.
  if (/^(gmail\.com|mail\.google\.com|(?:[a-z]+\.)?gstatic\.com)$/i.test(normalizeHost(location.hostname))) {
    return;
  }

  let mediaDetector = null;

  function startDetection() {
    if (!mediaDetector) {
      mediaDetector = new MediaDetector();
      mediaDetector.init();
    }
  }

  function stopDetection() {
    if (mediaDetector) {
      mediaDetector.destroy();
      mediaDetector = null;
    }
  }

  // Detection always runs: it feeds the popup's "Detected on This Page" list.
  // Whether a detection triggers a download is decided by the background
  // (autoDownloadEnabled), not here.
  startDetection();

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'startDetection') {
      startDetection();
      sendResponse({ success: true });
    } else if (request.action === 'stopDetection') {
      stopDetection();
      sendResponse({ success: true });
    } else if (request.action === 'driveScroll') {
      console.log('[autoscroll] driveScroll message received');
      // Bulk download only: give the feed a pass so lazy items mount, then answer
      // so the caller collects after it, not during.
      // A detector created here and never init()ed has no observer behind it, so
      // later mutation batches would not be seen. init() is cheap and guarded.
      if (!mediaDetector) {
        mediaDetector = new MediaDetector();
        mediaDetector.init();
      }
      // The gate lives in one place: the setting must be on, and the popup only
      // sends this for the two bulk scopes. Declining still answers, so the
      // caller collects immediately instead of waiting on a scroll that will not run.
      mediaDetector.driveScrollLazyIfEnabled().then(() => sendResponse({ success: true }));
      return true;
    } else if (request.action === 'wakeForSniff') {
      // The listener stays synchronous; this branch answers later.
      void (async () => {

        // M-75: a page that is selling something is not a page to wake. An open
        // dialog or a purchase/subscribe affordance means the click would land
        // in commerce, so the sniff declines instead of clicking.
        const commerceSelector = 'dialog[open], [class*="purchase" i], [class*="paywall" i], ' +
          '[class*="subscribe" i], [class*="buy-button" i], ' +
          '[aria-label*="purchase" i], [aria-label*="subscribe" i], [aria-label*="buy" i]';
        if (document.querySelector(commerceSelector)) {
          logDiagnostic('card-click-skipped', { reason: 'commerce-or-dialog' });
          sendResponse({ success: true, started: 0, skipped: 'commerce-or-dialog' });
          return;
        }

        // A player that has not started has fetched nothing, so there is nothing to
        // sniff. Muted playback is allowed without a user gesture, so start it and
        // let the network do the talking; click a play control if no element exists.
        // Script-rendered players mount after load, so a single look can find
        // nothing at all. Retry for a few seconds instead of giving up on the
        // first empty document.
        const controlSelector = '.vjs-big-play-button, .plyr__control--overlaid, ' +
          '[class*="play-button"], [class*="playButton"], [class*="poster"], ' +
          'button[aria-label*="lay" i], [aria-label*="play" i]';
        const usableControl = candidate => {
          if (!candidate) return false;
          const tag = String(candidate.tagName || '').toLowerCase();
          const label = String(candidate.getAttribute?.('aria-label') || candidate.id || '').trim();
          const href = String(candidate.getAttribute?.('href') || '');
          const className = String(candidate.className || '');
          if (/cast|airplay/i.test(label) || /^playlists?$/i.test(label)) return false;
          // "Playlists" contains "play" but is a navigation link, not a
          // player. Real video/watch anchors and poster controls remain valid.
          if (tag === 'a' && !/(?:^|\b)play(?:\b|$)/i.test(label) &&
              !/\/(?:video|watch|embed)\//i.test(href) && !/poster|play/i.test(className)) {
            return false;
          }
          return true;
        };
        const findControls = () => {
          const found = Array.from(document.querySelectorAll(controlSelector)).filter(usableControl);
          const fallback = document.querySelector(controlSelector);
          if (usableControl(fallback) && !found.includes(fallback)) found.push(fallback);
          return found;
        };
        const ready = () => document.querySelector('video, audio') || findControls().length > 0;
        for (let attempt = 0; attempt < 12; attempt += 1) {
          if (ready()) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
        }

        let started = 0;
        for (const el of Array.from(document.querySelectorAll('video, audio')).slice(0, 3)) {
          try {
            el.muted = true;
            el.autoplay = true;
            const playing = el.play();
            if (playing && typeof playing.catch === 'function') {
              playing.catch(() => {});
            }
            started += 1;
          } catch (error) {
            // A blocked element is not a failure; the next one may work.
          }
          if (started >= 3) {
            break;
          }
        }
        // A card preview playing is not the same as the player running: the real
        // one only starts on a click, so click whenever there is something to
        // click, not only when nothing was found.
        // A play control beats a cast button: "AirPlay" contains "play", so a
        // naive querySelector picks the cast button and parks the page on the
        // cast dialog. Prefer the one that is not a cast button, then fall back
        // to whatever the selector matches.
        const controls = findControls();
        const control = controls[0] || null;
        const controlTag = control ? (control.tagName || '').toLowerCase() : null;
        const controlLabel = control
          ? String(control.getAttribute?.('aria-label') || control.id || '').slice(0, 60)
          : null;
        if (control) {
          // Deferred one tick: a site that raises a blocking native dialog from
          // its click handler (pmvhaven's Chromecast check) would otherwise hold
          // sendResponse below until somebody presses OK, and the crawl tab
          // would burn its whole timeout waiting on a dialog nobody is watching.
          setTimeout(() => {
            try {
              control.click();
            } catch (error) {
              // Nothing to click into.
            }
          }, 0);
          started += 1;
        }
        logDiagnostic('card-click', {
          pageUrl: location.href,
          started,
          clicked: control !== null,
          control: controlTag,
          controlLabel
        });
        sendResponse({ success: true, started });
      })();
      return true;
    } else if (request.action === 'collectSiteMedia') {
      // VDH-shape: read the page's own player state for the canonical manifest.
      // A site-specific hit outranks the generic sniffer because it is the URL
      // the player was actually handed, not a guess from the network.
      const items = siteExtractForPage().map(item => ({
        ...item,
        pageUrl: location.href,
        siteSpecific: true
      }));
      sendResponse({ items });
    } else if (request.action === 'collectMediaLinks') {
      // The extension page is already rendered, so the real anchors are here even
      // when a background fetch would only receive the site's script shell.
      // Media-path shapes only: nav, categories and search hrefs stay out.
      const seen = new Set();
      const links = [];
      for (const anchor of document.querySelectorAll('a[href]')) {
        const raw = anchor.getAttribute('href') || '';
        if (/^(?:javascript|mailto|data):|^#/.test(raw)) {
          continue;
        }
        let resolved;
        try {
          resolved = new URL(raw, window.location.href);
        } catch (error) {
          continue;
        }
        if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
          continue;
        }
        if (!isMediaForPath(resolved.pathname)) {
          continue;
        }
        const key = resolved.origin + resolved.pathname.replace(/\/+$/, '');
        if (!seen.has(key) && links.length < 60) {
          seen.add(key);
          links.push(resolved.href);
        }
      }
      // A card page's related-video strip is not a card listing.
      sendResponse({ success: true, links, own: isMediaForPath(window.location.pathname) });
    } else if (request.action === 'collectGifSlugs') {
      // RedGifs keeps the clip behind an id: the cards link /watch/<id> and the
      // player carries data-gif-id. Read the ids, not the poster art.
      const slugs = new Set();
      for (const anchor of document.querySelectorAll('a[href*="/watch/"],a[href*="/gifs/"]')) {
        const match = (anchor.getAttribute('href') || '').match(/\/(?:watch|gifs)\/([A-Za-z0-9]+)/);
        if (match) {
          slugs.add(match[1]);
        }
      }
      // The current card markup carries the id on the feed item
      // (data-feed-item-id) and renders no per-card anchor; the older
      // data-gif-id/data-gif shapes stay for pages that still emit them.
      for (const node of document.querySelectorAll('[data-gif-id],[data-gif],[data-feed-item-id]')) {
        const value = node.getAttribute('data-gif-id') || node.getAttribute('data-gif') ||
          node.getAttribute('data-feed-item-id');
        if (value && /^[A-Za-z0-9]+$/.test(value)) {
          slugs.add(value);
        }
      }
      sendResponse({ slugs: Array.from(slugs).slice(0, 200) });
    } else if (request.action === 'collectImages') {
      // The background sniffer only sees responses the worker was already attached for;
      // images at the top of a document are requested in the same burst as its HTML and
      // get missed. Read the DOM instead, skipping 1px tracking pixels.
      const urls = new Map();
      for (const img of document.querySelectorAll('img')) {
        const src = img.currentSrc || img.src || img.getAttribute('data-src') || '';
        if (!src || !/^https?:/i.test(src) || isAdContainer(img) || isAdUrl(src)) {
          continue;
        }
        const width = img.naturalWidth || img.width;
        const height = img.naturalHeight || img.height;
        if (width > 0 && height > 0 && width <= 4 && height <= 4) {
          continue;
        }
        // The image's own alt/title is the best name it will ever have.
        const label = (img.getAttribute('alt') || img.getAttribute('title') || '').trim().slice(0, 120);
        // The full metadata set rides with the item so the naming cascade can
        // read the figure caption, JSON-LD and __NEXT_DATA__ sources, not just
        // the nearest attribute. Content-Disposition is not here; the sniffer
        // carries that one.
        // M-74: this listener is an arrow function, so top-level `this` is
        // window — which has no itemMetadata and threw before sendResponse.
        // The instance lives in the closure.
        if (!mediaDetector) {
          mediaDetector = new MediaDetector();
          mediaDetector.init();
        }
        const metadata = mediaDetector.itemMetadata(img);
        metadata.alt = label || metadata.alt || null;
        if (!urls.has(src) || (!urls.get(src) && label)) {
          urls.set(src, { url: src, alt: label || null, metadata });
        }
      }
      sendResponse({ items: Array.from(urls.values()).slice(0, 300) });
    } else if (request.action === 'smartNamingSelector') {
      // VDH's selector is evaluated in the page, not in the service worker.
      // Prefer the card containing the requested media URL, then use the
      // item title/page URL to find the right card on a listing.
      let text = '';
      try {
        const selector = String(request.selector || '');
        const mediaUrl = String(request.mediaUrl || '');
        const pageUrl = String(request.pageUrl || '');
        const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
        const wantedTitle = normalize(request.itemTitle);
        const media = Array.from(document.querySelectorAll('video, audio, source')).find((element) => {
          const candidate = element.currentSrc || element.src || element.getAttribute('src') || '';
          return !mediaUrl || candidate === mediaUrl || candidate.startsWith(mediaUrl) || mediaUrl.startsWith(candidate);
        });
        const mediaContainer = media && media.closest
          ? media.closest('article, figure, li, [data-title], [data-video-id], [data-id]')
          : null;
        let pagePath = '';
        try { pagePath = pageUrl ? new URL(pageUrl, location.href).pathname : ''; } catch (error) { pagePath = ''; }
        const cards = Array.from(document.querySelectorAll('article, figure, li, [data-title], [data-video-id], [data-id]')).slice(0, 500);
        const card = mediaContainer || cards.find((candidate) => {
          if (wantedTitle && normalize(candidate.textContent).includes(wantedTitle)) return true;
          if (!pageUrl) return false;
          return Array.from(candidate.querySelectorAll('a[href]')).some((anchor) => {
            const href = anchor.href || anchor.getAttribute('href') || '';
            if (href === pageUrl) return true;
            try { return pagePath && new URL(href, location.href).pathname === pagePath; } catch (error) { return false; }
          });
        }) || null;
        const element = (card && card.querySelector(selector)) || document.querySelector(selector);
        if (element) {
          const content = element.getAttribute('content');
          text = String(content || element.textContent || element.getAttribute('alt') || '')
            .replace(/\s+/g, ' ').trim();
        }
      } catch (error) {
        // Invalid selectors and pages without the requested element simply use
        // the ordinary title cascade; naming must not block the download.
      }
      sendResponse({ success: true, text: text.slice(0, 180) });
    } else if (request.action === 'smartNamingDocumentTitle') {
      let title = '';
      try {
        title = String(document.title || '').trim();
        if (!title) {
          const meta = document.querySelector("meta[name*=':title' i], meta[property*=':title' i]");
          if (meta) title = String(meta.content || '').trim();
        }
      } catch (error) {
        // The worker falls back to its existing title cascade.
      }
      sendResponse({ success: true, title: title.slice(0, 180) });
    } else if (request.action === 'downloadMedia') {
      chrome.runtime.sendMessage({
        action: 'download',
        downloadOptions: {
          url: request.mediaInfo.detectedUrl,
          filename: request.mediaInfo.filename,
          title: request.mediaInfo.title || null,
          site: request.mediaInfo.site || null,
          tags: request.mediaInfo.tags || null,
          pageUrl: request.mediaInfo.pageUrl || location.href
        }
      }).then(() => sendResponse({ success: true }))
        .catch((error) => sendResponse({ success: false, error: error.message }));
      return true;
    }
    return false;
  });
};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrapDetection);
} else {
  bootstrapDetection();
}
}
