'use strict';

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
  }

  init(retryCount = 0) {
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

      if (retryCount < 5 && !this.destroyed) {
        setTimeout(() => this.init(retryCount + 1), 1000 * (retryCount + 1));
      }
    }
  }

  handleMutations(mutations) {
    for (const mutation of mutations) {
      if (mutation.type === 'childList' && mutation.addedNodes.length > 0) {
        for (const node of mutation.addedNodes) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            this.processNodeTree(node);
            this.autoRevealLazy(node);
            this.inlineDataDownload(node);
          }
        }
      }

      if (mutation.type === 'attributes') {
        this.processNode(mutation.target);
        this.inlineDataDownload(mutation.target);
      }
    }
  }

  processExistingMedia() {
    const mediaElements = document.querySelectorAll('video, audio, source');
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

    const hasMedia = [root, ...descendants].some((element) => {
      if (!element.getAttribute) {
        return false;
      }
      return lazyAttr(element) || looksReal(element.getAttribute('src') || '') ||
        looksReal(element.getAttribute('poster') || '');
    });
    // Bulk downloads drive the scroll themselves (see the driveScroll message);
    // this passive version only runs when the reader opted into it, so a page that
    // keeps loading clips does not scroll under them unasked.
    if (hasMedia) {
      this.driveScrollLazyIfEnabled();
    }
  }

  async driveScrollLazyIfEnabled() {
    if (this.destroyed || this.scrollDriveActive) {
      return;
    }
    try {
      const settings = await chrome.storage.local.get('autoScrollFeeds');
      if (settings.autoScrollFeeds === true) {
        await this.driveScrollLazy();
      }
    } catch {
      // Storage failure leaves auto-scroll off.
    }
  }

  async driveScrollLazy() {
    if (this.scrollDriveActive || this.destroyed) {
      return;
    }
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
    }
  }

  processNode(node) {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) {
      return;
    }

    const mediaTag = node.tagName.toLowerCase();
    if (mediaTag === 'video' || mediaTag === 'audio' || mediaTag === 'source') {
      // A <source> with no media MIME on its parent is almost always an
      // image srcset (e.g. a footer banner PNG) rather than a real media
      // source. The background sniffer already sees the JS-loaded stream,
      // so the DOM scan here is best-effort: don't pollute it with image
      // URLs that the download engine will try to fetch and fail on.
      if (mediaTag === 'source' && !this.isMediaSource(node)) {
        return;
      }
      const detectedUrl = this.getMediaUrl(node);
      // Skip blob:, data:, and anything else the worker can't fetch.
      if (!detectedUrl || !/^https?:/i.test(detectedUrl)) {
        return;
      }
      const previous = this.mediaElements.get(node);
      if (previous && previous.detectedUrl === detectedUrl) {
        return;
      }

      const mediaInfo = {
        streamType: this.detectStreamType(detectedUrl),
        detectedUrl,
        filename: this.suggestFilename(detectedUrl),
        title: this.pageTitle(),
        itemTitle: this.itemTitle(node),
        site: this.siteName(),
        tags: this.pageTags(),
        thumbnail: (node.poster && /^https?:/i.test(node.poster)) ? node.poster : null,
        pageUrl: location.href,
        mediaCount: document.querySelectorAll('video, audio').length,
        timestamp: Date.now()
      };

      this.mediaElements.set(node, mediaInfo);
      this.sendSiteTokens();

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

  // SPA sites keep their session in localStorage as a bearer token, not a
  // cookie; forward it once per page so background can reuse it on fetches.
  sendSiteTokens() {
    if (this.authTokensSent) {
      return;
    }
    this.authTokensSent = true;
    const tokens = {};
    try {
      for (const [key, value] of Object.entries(localStorage)) {
        if (/token|jwt|auth|session/i.test(key) &&
            typeof value === 'string' && value.length > 0 && value.length < 4096) {
          tokens[key] = value;
        }
      }
    } catch {
      return;
    }
    if (Object.keys(tokens).length === 0) {
      return;
    }
    try {
      chrome.runtime.sendMessage({ action: 'saveSiteTokens', tokens }).catch(() => {});
    } catch {
      // Extension context invalidated; nothing to do.
    }
  }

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
            // Reject blob:, data:, and any other non-http(s) scheme at the source.
            return /^https?:$/.test(absolute.protocol) ? absolute.href : null;
          } catch {
            return null;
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
    const meta = (name) => {
      const element = document.querySelector(`meta[property="${name}"]`);
      return element ? (element.getAttribute('content') || '').trim() : '';
    };

    const raw = meta('og:title') || document.title || '';
    // og:site_name is frequently missing, so also compare against the hostname,
    // which is exactly what sites append: "Title - ThisVid.com" on thisvid.com.
    const host = location.hostname.replace(/^www\./i, '');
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

  itemTitle(node) {
    const direct = ['data-title', 'title', 'aria-label', 'alt']
      .map((name) => node.getAttribute && (node.getAttribute(name) || '').trim())
      .find(Boolean);
    if (direct) {
      return direct.slice(0, 180);
    }

    const container = node.closest('article, figure, li, [data-title], [data-video-id], [data-id]') || node.parentElement;
    if (!container) {
      return null;
    }
    const candidates = [container, ...Array.from(container.querySelectorAll(
      '[data-title], [title], [aria-label], img[alt], a[href]'
    ))];
    for (const candidate of candidates) {
      const label = ['data-title', 'title', 'aria-label', 'alt']
        .map((name) => candidate.getAttribute && (candidate.getAttribute(name) || '').trim())
        .find(Boolean);
      if (label) {
        return label.slice(0, 180);
      }
    }
    const text = String(container.textContent || '').replace(/\s+/g, ' ').trim();
    return text && text.length <= 160 ? text : null;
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
            title: this.itemTitle(element)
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

const bootstrapDetection = () => {
  // Gmail: nothing here is ever "media to sniff", and the observer +
  // scroll-driving + 1s re-init loop measurably break Gmail's virtual-list
  // UI and its account/connect handoffs (blank threads, stuck sign-in tab).
  // Bail out entirely — no observer, no listener, no timers.
  if (/^(gmail\.com|mail\.google\.com|(?:[a-z]+\.)?gstatic\.com)$/i.test(location.hostname)) {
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
      // Bulk download only: give the feed a pass so lazy items mount, then answer
      // so the caller collects after it, not during.
      // A detector created here and never init()ed has no observer behind it, so
      // later mutation batches would not be seen. init() is cheap and guarded.
      if (!mediaDetector) {
        mediaDetector = new MediaDetector();
        mediaDetector.init();
      }
      mediaDetector.driveScrollLazy().then(() => sendResponse({ success: true }));
      return true;
    } else if (request.action === 'wakeForSniff') {
      // The listener stays synchronous; this branch answers later.
      void (async () => {

        // A player that has not started has fetched nothing, so there is nothing to
        // sniff. Muted playback is allowed without a user gesture, so start it and
        // let the network do the talking; click a play control if no element exists.
        // Script-rendered players mount after load, so a single look can find
        // nothing at all. Retry for a few seconds instead of giving up on the
        // first empty document.
        const controlSelector = '.vjs-big-play-button, .plyr__control--overlaid, ' +
          '[class*="play-button"], [class*="playButton"], [class*="poster"], ' +
          'button[aria-label*="lay" i], [aria-label*="play" i]';
        const ready = () => document.querySelector('video, audio') ||
          document.querySelector(controlSelector);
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
        const control = document.querySelector(controlSelector);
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
      for (const anchor of document.querySelectorAll('a[href*="/watch/"]')) {
        const match = (anchor.getAttribute('href') || '').match(/\/watch\/([A-Za-z0-9]+)/);
        if (match) {
          slugs.add(match[1]);
        }
      }
      for (const node of document.querySelectorAll('[data-gif-id],[data-gif]')) {
        const value = node.getAttribute('data-gif-id') || node.getAttribute('data-gif');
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
        if (!src || !/^https?:/i.test(src)) {
          continue;
        }
        const width = img.naturalWidth || img.width;
        const height = img.naturalHeight || img.height;
        if (width > 0 && height > 0 && width <= 4 && height <= 4) {
          continue;
        }
        // The image's own alt/title is the best name it will ever have.
        const label = (img.getAttribute('alt') || img.getAttribute('title') || '').trim().slice(0, 120);
        if (!urls.has(src) || (!urls.get(src) && label)) {
          urls.set(src, label);
        }
      }
      sendResponse({ items: Array.from(urls, ([url, alt]) => ({ url, alt })).slice(0, 300) });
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
