// lib/msg-detection.js -- handleMessage actions for the detection domain.
//
// page detection and scraping: the sniffer map, card crawls, link scans, HLS variants, title resolution and article text.
//
// Extracted from the handleMessage switch so the router is a table and each
// domain is require()able in tests. Inlined into background.js between its
// sentinels by scripts/build-background.mjs -- edit here, then rebuild.

async function handleMsgMediaDetected(request, respond, sender) {
{
  const settings = await chrome.storage.local.get('autoDownloadEnabled');
  // With `request.sender` here (always undefined) every tab shared the `-1`
  // timer key, so a detection in one tab cancelled another tab's pending
  // auto-download, and queueBestForTab(-1) never saw the sniffer's streams.
  const tabId = sender && sender.tab && sender.tab.id;
  const detectedTabUrl = sender && sender.tab && sender.tab.url;
  if (detectedTabUrl) {
    captureSiteAuth(detectedTabUrl, detectedTabUrl);
  }

  // The DOM knows two things the sniffer never sees: the player's poster
  // frame and the card's own label. Fold them into the sniffer's entry so
  // the popup row gets a thumbnail and a real name before anything is
  // queued. This runs whether or not auto-download is on.
  const domInfo = request.mediaInfo || {};
  if (tabId != null && /^https?:/i.test(domInfo.detectedUrl || '')) {
    let domTabMedia = detectedMediaByTab.get(tabId);
    if (!domTabMedia) {
      domTabMedia = new Map();
      detectedMediaByTab.set(tabId, domTabMedia);
    }
    const domPrior = domTabMedia.get(domInfo.detectedUrl) || {};
    domTabMedia.set(domInfo.detectedUrl, {
      ...domPrior,
      url: domInfo.detectedUrl,
      mimeType: domPrior.mimeType || domInfo.streamType || 'unknown',
      thumbnail: domInfo.thumbnail || domPrior.thumbnail || null,
      itemTitle: domInfo.itemTitle || domPrior.itemTitle || null,
      pageUrl: domInfo.pageUrl || domPrior.pageUrl || detectedTabUrl || null,
      timestamp: Date.now()
    });
    scheduleDetectedMediaPersist();
  }

  if (settings.autoDownloadEnabled === false) {
    console.log('Auto-download disabled; not queuing download');
    respond({ success: true, downloadId: null });
    return;
  }

  // Detections arrive per element, and the full stream usually appears a
  // moment after the player's placeholder. Choosing instantly is what put
  // 20-second clips on disk, so the pick is deferred and made once per
  // page from every candidate seen in the meantime (see queueBestForTab).
  const timerKey = tabId != null ? tabId : -1;
  if (autoDownloadTimers.has(timerKey)) {
    clearTimeout(autoDownloadTimers.get(timerKey));
  }
  const detectedInfo = request.mediaInfo || {};
  autoDownloadTimers.set(timerKey, setTimeout(() => {
    autoDownloadTimers.delete(timerKey);
    queueBestForTab(timerKey, detectedInfo).catch((error) => {
      console.warn('Auto-download failed:', error.message);
    });
  }, AUTO_DOWNLOAD_SETTLE_MS));
  respond({ success: true, downloadId: null, scheduled: true });
  return;
}
}

async function handleMsgGetHlsVariants(request, respond, _sender) {
{
  if (!request.url || !/\.m3u8([?#]|$)/i.test(request.url)) {
    respond({ success: false, error: 'Not an HLS playlist URL' });
    return;
  }
  const variants = await parseHlsVariants(request.url);
  respond({ success: true, variants });
  return;
}
}

async function handleMsgCrawlCardsInTabs(request, respond, _sender) {
{
  if (!request.url || !/^https?:/i.test(request.url)) {
    respond({ success: false, error: 'crawlCardsInTabs requires an HTTP(S) url' });
    return;
  }
  const numericMax = Number(request.max === undefined ? 60 : request.max);
  const max = Number.isFinite(numericMax)
    ? Math.max(0, Math.min(60, Math.floor(numericMax)))
    : 60;
  const job = {
    id: request.jobId || `cards-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    cancelled: false,
    openTabs: new Map(),
    done: 0,
    total: 0,
    queued: 0,
    finished: null
  };
  job.cancellation = new Promise(resolve => { job.resolveCancellation = resolve; });
  activeCardCrawls.set(job.id, job);
  const operation = (async () => {
    const links = await collectCardCrawlLinks(request.url, max, Array.isArray(request.links) ? request.links : null);
    ensureCardCrawlActive(job);
    job.total = links.length;
    reportCardCrawlProgress(job);
    await runCardCrawl(job, links);
  })();
  job.finished = cardCrawlTimeout(Promise.race([operation, job.cancellation]), CARD_CRAWL_OVERALL_TIMEOUT_MS,
    'Card crawl overall timeout', () => stopCardCrawl(job))
    .then(() => ({
      success: true,
      jobId: job.id,
      cancelled: job.cancelled,
      done: job.done,
      total: job.total,
      queued: job.queued
    }))
    .finally(async () => {
      stopCardCrawl(job);
      await closeCardCrawlTabs(job);
      activeCardCrawls.delete(job.id);
    });
  try {
    respond(await job.finished);
  } catch (error) {
    logNativeEvent('card-failed', { pageUrl: redactUrl(request.url), stage: 'listing', jobId: job.id, error: error.message });
    respond({ success: false, jobId: job.id, error: error.message });
  }
  return;
}
}

async function handleMsgCancelCrawlCardsInTabs(request, respond, _sender) {
{
  const cancelled = await cancelCardCrawls(request.jobId || null);
  respond({ success: true, cancelled });
  return;
}
}

async function handleMsgScanLinks(request, respond, sender) {
{
  const startedAt = Date.now();
  // One-level crawl of the current page: every linked video/gallery/
  // pagination URL it lists, scraped for its media. "Page 1, get them all."
  if (!request.url) {
    respond({ success: false, error: 'scanLinks requires url' });
    return;
  }
  try {
    // The caller's tab is the only context an onion host trusts; it is used
    // for the page that tab is showing, never for a linked page.
    const tabId = request.tabId != null
      ? request.tabId
      : (sender && sender.tab && sender.tab.id);
    const listing = isListingPageUrl(request.url);
    const maxLinks = Math.min(request.maxLinks || (listing ? 20 : 25), listing ? 20 : 50);
    const kinds = Array.isArray(request.kinds) && request.kinds.length > 0
      ? request.kinds
      : ['video', 'shorts', 'gallery', 'page'];
    const listingMeta = new Map();
    let links = [];
    try {
      const response = await fetchWithTimeout(request.url, {
        timeoutMs: FETCH_PAGE_TIMEOUT_MS,
        headers: await authHeadersFor(request.url),
        credentials: 'include'
      });
      if (response.ok) {
        const html = await response.text();
        if (typeof DOMParser === 'undefined') {
          links = extractVideoPageLinks(html, request.url).map(link => link.url);
        } else {
          const doc = new DOMParser().parseFromString(html, 'text/html');
          // findListingLinks keeps each anchor's title/thumbnail; a Set of
          // objects would not dedupe, so the metadata rides in a side map
          // keyed by URL and `links` stays a list of strings.
          const found = videoScraper.findListingLinks(doc, request.url, kinds);
          for (const link of found) {
            if (link && link.url && !listingMeta.has(link.url)) {
              listingMeta.set(link.url, {
                title: link.title || null,
                thumbnail: link.thumbnail || null
              });
            }
          }
          links = found.map(link => link.url);
        }
        // A 200 with zero links is checked against the rendered tab below.
      } else {
        // A 403/503 listing used to fall through silently and the scan then
        // reported "no links found" over an error the operator never saw.
        const failure = new Error(`listing fetch returned HTTP ${response.status}`);
        console.warn('Link listing fetch failed:', failure.message);
        noteScrapeFailure('listing', request.url, failure);
      }
    } catch (error) {
      console.warn('Link listing fetch failed:', error.message);
      noteScrapeFailure('listing', request.url, error);
    }
    if (links.length === 0 && tabId != null) {
      const live = await chrome.tabs.sendMessage(tabId, { action: 'collectMediaLinks' })
        .catch(() => null);
      if (live && Array.isArray(live.links)) {
        links = live.links.filter(link => typeof link === 'string' && /^https?:/i.test(link));
      }
    }
    if (links.length === 0) {
      noteScrapeFailure('listing-empty', request.url,
        new Error('listing returned no links in static HTML or the rendered tab'));
    }

    const pages = listing
      ? [request.url, ...[...new Set(links)].slice(0, maxLinks)]
      : [...new Set([request.url, ...links])].slice(0, maxLinks);

    // The native host parses best (manifests, paywalled DOM), but it is
    // optional. With it down this used to return nothing at all and the
    // popup said "No videos found here" over a page full of them. The
    // in-extension scrape always runs; the native pass stops after the
    // first host-level failure instead of paying a timeout per page.
    let useNative = true;

    const media = [];
    for (const url of pages) {
      // Each crawled page can be a different host, and the popup labels every
      // candidate it yields with the site it came from.
      const pageMedia = {
        pageUrl: url,
        site: deriveSiteName(url) || null,
        hls_streams: [],
        video_sources: [],
        images: [],
        items: []
      };
      const listingEntry = listingMeta.get(url);
      if (listingEntry) {
        pageMedia.listingTitle = listingEntry.title;
        pageMedia.listingThumbnail = listingEntry.thumbnail;
      }
      const structuredKeys = new Set();
      const addStructuredItem = (item, fallbackKind) => {
        if (!item || !item.url) return;
        const kind = item.kind || fallbackKind || 'media';
        const key = `${kind}\0${item.url}`;
        if (structuredKeys.has(key)) return;
        structuredKeys.add(key);
        pageMedia.items.push({
          url: item.url,
          kind,
          title: item.title || pageMedia.listingTitle || null,
          contentType: item.contentType || item.mimeType || null,
          mimeType: item.mimeType || item.contentType || null,
          thumbnail: item.thumbnail || pageMedia.listingThumbnail || null,
          filename: item.filename || item.serverFilename || null,
          contentDispositionName: item.contentDispositionName || item.serverFilename || item.filename || null,
          size: Number.isFinite(item.size) ? item.size : null,
          metadata: item.metadata || null,
          scan: true
        });
      };
      // The plan says which methods run for this page; the helpers say
      // what each one does. The tab-local methods (sniff, harvest) stay
      // excluded, but the scrape keeps the caller's tab when this is the
      // page it is showing - that is the only in-page context available.
      const plan = planScraping({
        pageUrl: url,
        tabId: tabId != null && url === request.url ? tabId : null,
        exclude: ['sniff', 'harvest']
      });
      for (const method of plan) {
        if (method.method === 'native' && !useNative) {
          continue;
        }
        try {
          const result = await scrapeByMethod(method);
          if (method.method === 'scrape') {
            for (const item of result) {
              if (!item || !item.url) continue;
              if (item.kind === 'media') {
                const bucket = /\.m3u8(?:[?#]|$)/i.test(item.url) ? 'hls_streams' : 'video_sources';
                pageMedia[bucket].push(item.url);
                addStructuredItem(item, 'media');
              } else if (item.kind === 'image' || item.kind === 'gif') {
                pageMedia.images.push(item.url);
                addStructuredItem(item, item.kind);
              }
            }
          } else if (method.method === 'native') {
            if (result && result.success) {
              pageMedia.hls_streams.push(...(result.hls_streams || []));
              pageMedia.video_sources.push(...(result.video_sources || []));
              pageMedia.images.push(...(result.images || []));
              for (const [key, kind] of [['hls_streams', 'media'], ['video_sources', 'media'], ['images', 'image']]) {
                for (const itemUrl of result[key] || []) {
                  addStructuredItem({
                    url: itemUrl,
                    title: result.title || null,
                    contentType: result.contentType || null,
                    filename: result.filename || result.serverFilename || null
                  }, kind);
                }
              }
            }
          }
        } catch (error) {
          if (method.method === 'scrape') {
            console.warn('In-extension scrape failed for', url, error.message);
          } else {
            console.warn('Link scan failed for', url, error.message);
            if (/native host|connect/i.test(error.message)) {
              useNative = false;
            }
          }
        }
      }
      for (const key of ['hls_streams', 'video_sources', 'images']) {
        pageMedia[key] = [...new Set(pageMedia[key])];
      }
      if (pageMedia.hls_streams.length > 0 || pageMedia.video_sources.length > 0 ||
        pageMedia.images.length > 0) {
        media.push(pageMedia);
      }
    }
    respond({
      success: true,
      pages: media,
      scanned: media.length,
      linksFound: pages.length,
      failures: drainScrapeFailures(startedAt).slice(0, 5)
    });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgScrapeAllTabs(request, respond, _sender) {
{
  // One pass over every open tab: the scraped direct files *and* the
  // streams the sniffer captured, deduplicated across tabs by canonical
  // URL. Queueing each item through addToQueue applies the persistent
  // "already scraped" index, so repeat passes only fetch new media.
  const tabs = (await chrome.tabs.query({}))
    .filter(tab => /^https?:/i.test(tab.url || ''));
  // Sequential scraping over dozens of tabs is what made "all tabs" look broken:
  // the popup that asked for it closed long before the pass finished, and the
  // result was thrown away. So the pass is bounded by a wall-clock budget and
  // reports how far it got; the caller keeps whatever it collected.
  const maxTabs = Math.min(request.maxTabs || tabs.length, tabs.length);
  const budgetMs = Math.min(request.budgetMs || SCRAPE_ALL_TABS_BUDGET_MS, 60000);
  const concurrency = Math.max(1,
    Math.min(request.concurrency || SCRAPE_ALL_TABS_CONCURRENCY, 8));
  const startedAt = Date.now();
  const queue = tabs.slice(0, maxTabs);
  const results = new Array(queue.length).fill(null);
  let nextIndex = 0;
  let scanned = 0;
  let partial = false;
  // "found 3" out of 16 tabs is not answerable from the old event line, so the
  // two ways a tab contributes nothing get counted separately: one is a tab whose
  // content script died with the previous worker session (fixable by injecting),
  // the other is a tab that genuinely holds no media.
  let injectedTabs = 0;
  let emptyTabs = 0;
  let junkDropped = 0;
  // The harvest counter is the one that answers "why was this tab empty before":
  // media the page fetched before the extension had any listeners to hear about
  // it. If harvestedTabs is large and found is still small, the loss is downstream
  // (preview filter or dedup index), not in detection.
  let harvestedTabs = 0;
  let harvestedItems = 0;

  // A tab opened before the extension reloaded has no content script at all, so
  // its DOM half of the scrape is silently gone and the sniffer has nothing for
  // it. content.js tolerates a second injection and re-sends mediaDetected on
  // load, so injecting revives the tab instead of scoring it as empty. allFrames
  // first because a player parked in an iframe is the common case; one
  // inaccessible frame rejects the whole call, so retry the top frame alone.
  const reviveTab = async (tab) => {
    let lastError = null;
    for (const allFrames of [true, false]) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id, allFrames },
          files: ['lib/host-normalizer.js', 'content.js']
        });
        return true;
      } catch (error) {
        lastError = error;
      }
    }
    // Both passes failed: a player parked in an inaccessible iframe is not
    // recoverable from the top frame, and the tab then reads as empty with no
    // record of why.
    noteScrapeFailure('revive', tab.url,
      lastError || new Error('content script injection rejected on both passes'));
    return false;
  };

  const scrapeOneTab = async (tab) => {
    captureSiteAuth(tab.url, tab.url);
    // A listing page that nobody scrolled has no items in the DOM yet, so its
    // scrape returns nothing. Drive the lazy loader first, on listing-ish pages
    // only, where scrolling is what reveals the items.
    if (isListingPageUrl(tab.url)) {
      await chrome.tabs.sendMessage(tab.id, { action: 'driveScroll' }, { frameId: 0 }).catch(() => null);
    }
    // The plan says which methods run for this tab, in order: the resource
    // timeline is durable (it covers the case the sniffer structurally
    // cannot), the scrape is the fallback, and the sniffer is read last so a
    // revived tab has settled.
    let injected = false;
    let harvested = 0;
    let scraped = [];
    let sniffed = [];
    const plan = planScraping({
      tabId: tab.id,
      pageUrl: tab.url,
      exclude: ['native'],
      order: ['harvest', 'scrape', 'sniff']
    });
    for (const method of plan) {
      if (method.method === 'sniff' && injected) {
        await new Promise(resolve => setTimeout(resolve, SNIFF_SETTLE_MS));
      }
      const result = await scrapeByMethod(method);
      if (method.method === 'harvest') {
        harvested = result;
        if (harvested > 0) {
          harvestedTabs++;
          harvestedItems += harvested;
        }
        // Only revive tabs the sniffer knows nothing about: a tab with media already
        // captured has a live script, and re-injecting 16 healthy tabs is wasted
        // work inside a 25 s budget.
        if (getDetectedMediaForTab(tab.id).length === 0 &&
          Date.now() - startedAt < budgetMs) {
          injected = await reviveTab(tab);
        }
        continue;
      }
      if (method.method === 'scrape') {
        scraped = result;
        continue;
      }
      if (method.method === 'sniff') {
        sniffed = result.map(media => ({
          url: media.url,
          urls: media.urls || null,
          synthetic: media.synthetic,
          kind: 'media',
          scan: true,
          title: null,
          site: deriveSiteName(tab.url),
          tags: [],
          pageUrl: tab.url
        }));
        continue;
      }
    }
    return { items: scraped.concat(sniffed), injected };
  };

  // Tabs are independent network round trips, so the pool is what makes the
  // budget useful: sequential scraping covered ~12 tabs in 25 s and the rest
  // silently vanished. Six at a time is where a page's own connection limit
  // (6 per origin in Chrome) stops helping, and past it the waits just queue.
  const worker = async () => {
    while (nextIndex < queue.length) {
      // Checked before starting a tab, never mid-scrape: an in-flight scrape
      // completes instead of being abandoned, so `partial` means "tabs nobody
      // started", not "work thrown away".
      if (Date.now() - startedAt > budgetMs) {
        partial = true;
        return;
      }
      const index = nextIndex++;
      const tab = queue[index];
      const outcome = await scrapeOneTab(tab).catch(error => {
        noteScrapeFailure('tab', tab.url, error);
        return { items: [], injected: false };
      });
      results[index] = { tab, items: outcome.items };
      scanned++;
      if (outcome.injected) {
        injectedTabs++;
      }
      if (outcome.items.length === 0) {
        emptyTabs++;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, () => worker())
  );

  // Merged in tab order so the dedupe winner is deterministic: the earliest
  // tab holding a URL supplies the record, whatever order the workers finished
  // in. A Set filled during the race would make the winner depend on timing.
  const seen = new Set();
  const seenPages = new Set();
  const videos = [];
  // Linked video pages (kind:'page') are not media, but they are not junk
  // either: the hub's server-safe lane scrapes a page URL for its stream
  // (hub/lanes/lane2_direct.py). Collect them deduped so the popup can hand
  // them to the hub instead of the old `kind !== 'media'` drop throwing them
  // away — the same URLs findRelatedVideos worked to find.
  const pages = [];
  for (const entry of results) {
    if (!entry) {
      continue;
    }
    const tab = entry.tab;
    const tabItems = entry.items;
    const tabMediaCount = tabItems.filter(item => item.kind === 'media').length;
    for (const item of tabItems) {
      if (item.kind === 'page') {
        const pageKey = normalizeMediaUrl(item.url) || item.url;
        if (pageKey && !seenPages.has(pageKey)) {
          seenPages.add(pageKey);
          pages.push({ url: item.url, pageUrl: tab.url, title: item.title || null });
        }
        continue;
      }
      if (item.kind !== 'media') {
        continue;
      }
      const key = normalizeMediaUrl(item.url) || item.url;
      if (seen.has(key)) {
        continue;
      }
      // v2: pages crowding several media elements yield their thumbnails
      // and gallery animations as junk, not downloads.
      if (tabMediaCount > 1 &&
        (PREVIEW_URL_PATTERN.test(item.url) || GIF_ENDPOINT_PATTERN.test(item.url))) {
        continue;
      }
      // The block above needs a crowded tab before it dares drop anything;
      // brand chrome never needs that permission.
      if (isImageMedia({ url: item.url }) && siteArtKeyword(item.url)) {
        junkDropped++;
        continue;
      }
      seen.add(key);
      videos.push({ ...item, tabTitle: tab.title || null, pageUrl: tab.url });
    }
  }
  logNativeEvent('scrape-all-tabs', {
    scanned,
    openTabs: tabs.length,
    found: videos.length,
    pages: pages.length,
    partial,
    harvestedTabs,
    harvestedItems,
    injectedTabs,
    emptyTabs,
    junkDropped,
    ms: Date.now() - startedAt
  });
  respond({
    success: true,
    videos,
    count: videos.length,
    pages,
    tabs: scanned,
    openTabs: tabs.length,
    partial,
    harvestedTabs,
    harvestedItems,
    injectedTabs,
    emptyTabs
  });
  return;
}
}

async function handleMsgFetchArticle(request, respond, _sender) {
{
  if (!request.url) {
    respond({ success: false, error: 'fetchArticle requires url' });
    return;
  }
  try {
    // The native host runs bypass.py (requests + BeautifulSoup) for the
    // best parsing; the in-extension fetcher is the no-Python fallback.
    let article = null;
    const siteEntry = (await getSiteAuthMap())[new URL(request.url).origin];
    try {
      article = await nativeRequest({
        action: 'fetchArticle',
        url: request.url,
        mode: request.mode || null,
        cookieHeader: (siteEntry && siteEntry.cookieHeader) || null,
        authHeader: (siteEntry && siteEntry.authHeader) || null
      }, 45000);
    } catch (error) {
      console.warn('bypass.py unavailable, using in-extension fetcher:', error.message);
    }
    if (!article || !article.success) {
      article = await fetchArticleText(request.url);
    }
    if (article.success && request.mode !== 'media') {
      // Data URL keeps it dependency-free; chrome.downloads writes it to disk.
      const filename = `${deriveSiteName(request.url)}-article.txt`;
      await chrome.downloads.download({
        url: `data:text/plain;charset=utf-8,${encodeURIComponent(article.text)}`,
        filename,
        saveAs: false
      });
    }
    respond(article);
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgResolveTitle(request, respond, _sender) {
{
  try {
    const slug = redGifsSlug(request.url);
    respond({ success: true, slug, title: slug ? await resolveSiteTitle(request.url) : null });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgGetDetectedMedia(request, respond, _sender) {
{
  const media = getDetectedMediaForTab(request.tabId);
  const pageUrlForWall = request.pageUrl || (media[0] && media[0].pageUrl) || null;
  const wall = pageUrlForWall ? pagePaywall.get(String(pageUrlForWall)) : null;
  respond({ success: true, media, paywall: wall });
  return;
}
}

async function handleMsgGetSentinelStreams(request, respond, _sender) {
// The sentinel's per-tab list for the popup's "Videos on this page"
// panel: every stream the worker has seen this page load, newest first,
// each carrying its container type and the classifier's DRM verdict.
{
  respond({ success: true, streams: sentinelList(request.tabId) });
  return;
}
}

async function handleMsgGetAllDetectedMedia(request, respond, _sender) {
{
  const tabs = await chrome.tabs.query({});
  const tabById = new Map(tabs.map(tab => [tab.id, tab]));
  const result = [];
  for (const tabId of detectedMediaByTab.keys()) {
    const tab = tabById.get(tabId);
    if (!tab) {
      continue;
    }
    const media = getDetectedMediaForTab(tabId);
    if (media.length > 0) {
      result.push({ tabId, tabTitle: tab.title || null, tabUrl: tab.url || null, media });
    }
  }
  respond({ success: true, tabs: result });
  return;
}
}

// The all-tabs scrape now collects linked video pages (kind:'page') that the
// old `kind !== 'media'` drop threw away. The hub's server-safe lane scrapes a
// page URL for its stream (hub/lanes/lane2_direct.py), so hand them over
// through the same hubEnqueue rail the media queue uses — the hub dedupes
// against its persistent index, and an .onion page rides the Tor SOCKS route
// hubEnqueue already tags. One hub job per page; counts go back so the popup
// can say what left for the hub instead of failing silently.
async function handleMsgEnqueuePagesToHub(request, respond, _sender) {
{
  const pages = Array.isArray(request.pages) ? request.pages : [];
  let enqueued = 0;
  let skipped = 0;
  for (const page of pages) {
    const url = String((page && page.url) || '');
    if (!/^https?:\/\//i.test(url)) {
      skipped += 1;
      continue;
    }
    const downloadTask = {
      id: `page-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      url,
      title: (page && page.title) || null,
      pageUrl: (page && page.pageUrl) || url,
      site: null
    };
    // hubEnqueue returns null when the hub is off or unreachable (it logs the
    // warning itself); count that page as skipped rather than throwing.
    const result = await hubEnqueue(downloadTask).catch(() => null);
    if (result) {
      enqueued += 1;
    } else {
      skipped += 1;
    }
  }
  logNativeEvent('enqueue-pages-to-hub', { enqueued, skipped });
  respond({ success: true, enqueued, skipped });
  return;
}
}
