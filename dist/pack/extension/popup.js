/* global MEDIA_EXTENSIONS, classifyMedia, hasTypeClaim */
'use strict';

let downloadList;
// Set from the host-status probe: a site whose videos live in iframes (an
// embedded YouTube/BoyFriendTV player) has no file in its HTML at all, so a
// failed crawl means something specific when the local tools are missing.
let nativeHostDown = false;
// Where finished files actually land, read from the same host probe. A queued file
// that relocates off the browser folder reads as a download that vanished, so the
// destination is printed next to the counts instead of left to the user's memory.
let libraryTarget = '';
let detectedMediaList;
// Last list the Detected panel rendered: the Download all button decides from
// it and the kind chips re-decide without another round trip.
let lastDetectedMedia = [];
let statusIndicator;
// Ticked detections and their checkbox elements, plus the scope the label falls
// back to. Module scope because the row builder lives outside the init closure.
const selectedMedia = new Map();
const rowTicks = new Map();
let currentPrimaryScope = 'single';
// The kind/scope the primary button will use; the Download all button shares
// the kind so its count and the click agree.
let primaryKind = 'auto';
// VDH-shape output choices: the container the file is converted into (source/
// mp4/mkv/webm) and whether to extract the audio to MP3. Default is Source —
// no ffmpeg spend — so a plain download is byte-for-byte what it was before.
let outputFormat = 'source';
let extractAudioMp3 = false;
// The active page's title (brand-stripped): the fallback name for detections
// that carry no own title, so a saved file reads like the page it came from.
let currentPageTitle = null;
let pagePaywalled = false;
let statusText;

// The Gecko/Tor build ships tor-build.json with torBuild: true. Its native yt-dlp/ffmpeg
// path is removed because those run as OS processes and would leave the Tor circuit, so
// the controls that drive it are reported as unavailable rather than failing obscurely.
let torBuild = false;
fetch(chrome.runtime.getURL('tor-build.json'))
  .then((response) => response.ok ? response.json() : null)
  .then((marker) => { torBuild = Boolean(marker && marker.torBuild === true); })
  .catch(() => {});

document.addEventListener('DOMContentLoaded', async () => {
  downloadList = document.getElementById('downloadList');
  detectedMediaList = document.getElementById('detectedMediaList');
  statusIndicator = document.querySelector('.status-indicator');
  statusText = document.querySelector('.status-text');

  const syncStickyHeader = () => {
    const header = document.querySelector('header');
    if (header && document.documentElement && document.documentElement.style) {
      document.documentElement.style.setProperty('--sticky-header', `${header.offsetHeight || 52}px`);
    }
  };
  syncStickyHeader();
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('resize', syncStickyHeader);
  }

  // Theme is a token swap chosen on the options page; apply it before first paint.
  try {
    const { theme } = await chrome.storage.local.get('theme');
    if (theme) {
      document.documentElement.dataset.theme = theme;
    }
  } catch (error) {
    // Default (dark) tokens already apply without this.
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.theme) {
      document.documentElement.dataset.theme = changes.theme.newValue || 'dark';
    }
    if (area === 'local' && changes.useHub) {
      hubPillUseHub = changes.useHub.newValue === true;
      void renderHubPill();
    }
  });

  const versionBadge = document.getElementById('versionBadge');
  if (versionBadge) {
    versionBadge.textContent = `v${chrome.runtime.getManifest().version}`;
  }
  void renderHubPill();

  // The Gecko manifest carries browser_specific_settings, so the build can be
  // recognised synchronously — before tor-build.json has finished loading.
  const geckoManifest = Boolean(
    chrome.runtime.getManifest().browser_specific_settings
    || (chrome.runtime.getManifest().browser_specific_settings || {}).gecko);
  const noNativeTools = () => torBuild || geckoManifest;

  const adBlockingToggle = document.getElementById('adBlockingToggle');
  const trackersToggle = document.getElementById('trackersToggle');
  const autoDownloadToggle = document.getElementById('autoDownloadToggle');
  const refreshButton = document.getElementById('refreshButton');
  const optionsButton = document.getElementById('optionsButton');
  const pauseResumeButton = document.getElementById('pauseResumeButton');
  const clearFinishedButton = document.getElementById('clearFinishedButton');
  const cancelAllButton = document.getElementById('cancelAllButton');
  const retryFailedButton = document.getElementById('retryFailedButton');
  const toolsToggle = document.getElementById('toolsToggle');
  const toolsBody = document.getElementById('toolsBody');

  if (toolsToggle && toolsBody && toolsToggle.dataset.wired !== 'true') {
    // Guarded: wiring twice stacks two listeners, and a click then toggles twice and looks broken.
    toolsToggle.dataset.wired = 'true';
    toolsToggle.addEventListener('click', () => {
      const nextOpen = toolsToggle.getAttribute('aria-expanded') !== 'true';
      toolsToggle.setAttribute('aria-expanded', String(nextOpen));
      // `hidden` is what guarantees the controls are gone, not just styled away.
      toolsBody.hidden = !nextOpen;
    });
  }

  // The header gear: one tap from any scroll position opens Settings & tools.
  // The section itself now sits at the top of the popup — it used to be the
  // bottom, below the download list — so the common case is already in sight;
  // this is the deep-list case. Expand if closed, then bring the section into
  // view (scroll-margin-top in the CSS keeps the sticky header off it).
  const settingsJump = document.getElementById('settingsJump');
  const toolsSection = document.getElementById('toolsSection');
  if (settingsJump && toolsSection && settingsJump.dataset.wired !== 'true') {
    settingsJump.dataset.wired = 'true';
    settingsJump.addEventListener('click', () => {
      if (toolsToggle && toolsBody && toolsToggle.getAttribute('aria-expanded') !== 'true') {
        toolsToggle.setAttribute('aria-expanded', 'true');
        toolsBody.hidden = false;
      }
      toolsSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }

  // The failure log names the code path that threw (initialize, startDownload,
  // message:<action>…) with the stack. The worker persists the last 100 entries
  // in storage.local, which survives the worker restarts that are exactly what
  // make the service-worker console useless.
  const failureToggle = document.getElementById('failureToggle');
  const failureLogBody = document.getElementById('failureLogBody');
  const failureCount = document.getElementById('failureCount');
  const headerFailureCount = document.getElementById('headerFailureCount');
  const failureStatus = document.getElementById('failureStatus');
  const failureList = document.getElementById('failureList');

  const refreshFailureLog = async (expand) => {
    let entries = [];
    try {
      const response = await chrome.runtime.sendMessage({ action: 'getFailureLog' });
      entries = (response && Array.isArray(response.entries)) ? response.entries : [];
    } catch (error) {
      // A dead worker is itself the failure worth reading.
      if (expand && failureStatus) {
        failureStatus.textContent = `Worker unreachable: ${error.message}`;
      }
    }
    if (failureCount) {
      failureCount.hidden = entries.length === 0;
      failureCount.textContent = String(entries.length);
    }
    // The header gear mirrors the same count: while the section is collapsed
    // or scrolled out of sight, the red badge in the sticky header is the sign
    // that something broke. One count, two places, no drift.
    if (headerFailureCount) {
      headerFailureCount.hidden = entries.length === 0;
      headerFailureCount.textContent = String(entries.length);
    }
    if (!expand || !failureList || !failureStatus) {
      return entries;
    }
    failureStatus.textContent = entries.length === 0
      ? 'No recorded failures. The log keeps the last 100.'
      : `${entries.length} recorded, newest last; the log keeps the last 100.`;
    while (failureList.firstChild) {
      failureList.removeChild(failureList.firstChild);
    }
    for (const entry of entries.slice(-15)) {
      failureList.appendChild(renderFailureEntry(entry));
    }
    return entries;
  };

  if (failureToggle && failureLogBody && failureToggle.dataset.wired !== 'true') {
    failureToggle.dataset.wired = 'true';
    failureToggle.addEventListener('click', async () => {
      const nextOpen = failureToggle.getAttribute('aria-expanded') !== 'true';
      failureToggle.setAttribute('aria-expanded', String(nextOpen));
      failureLogBody.hidden = !nextOpen;
      if (nextOpen) {
        await refreshFailureLog(true);
      }
    });
  }

  const failureCopyButton = document.getElementById('failureCopyButton');
  if (failureCopyButton) {
    failureCopyButton.addEventListener('click', async () => {
      const entries = await refreshFailureLog(true);
      const text = entries.length
        ? entries.map((entry) =>
          `${entry.at} [${entry.where}] ${entry.message}`
          + (entry.stack ? `\n${entry.stack}` : '')
          + (entry.extra ? ` ${JSON.stringify(entry.extra)}` : '')
        ).join('\n\n')
        : '(empty log)';
      try {
        // M-64: the copied log is the log — query strings and serialized
        // extras carry signed tokens; the clipboard is another log surface.
        await navigator.clipboard.writeText(
          text.replace(/\?[^\s"'<>\\]+/g, '?[REDACTED-QUERY]'));
        showStatus('Failure log copied to the clipboard');
      } catch (error) {
        showStatus(`Copy failed: ${error.message}`);
      }
    });
  }
  const failureClearButton = document.getElementById('failureClearButton');
  if (failureClearButton) {
    failureClearButton.addEventListener('click', async () => {
      try {
        await chrome.runtime.sendMessage({ action: 'clearFailureLog' });
        await refreshFailureLog(true);
        showStatus('Failure log cleared');
      } catch (error) {
        showStatus(`Could not clear the failure log: ${error.message}`);
      }
    });
  }

  // Badge only: the count on the collapsed row, without building the list at boot.
  refreshFailureLog(false).catch(() => {});

  await loadSettings();
  await refreshDownloads();
  await refreshDetectedMedia();
  await refreshSentinelStreams();

  if (adBlockingToggle) {
    adBlockingToggle.addEventListener('change', () => toggleSetting('toggleAdBlocking', 'adBlockingEnabled', adBlockingToggle.checked));
  }
  if (trackersToggle) {
    trackersToggle.addEventListener('change', () => toggleSetting('toggleTrackers', 'trackersEnabled', trackersToggle.checked));
  }
  if (autoDownloadToggle) {
    autoDownloadToggle.addEventListener('change', () => toggleSetting('toggleAutoDownload', 'autoDownloadEnabled', autoDownloadToggle.checked));
  }
  const autoScrollFeedToggle = document.getElementById('autoScrollFeedToggle');
  if (autoScrollFeedToggle) {
    autoScrollFeedToggle.addEventListener('change', () => toggleSetting('toggleAutoScrollFeeds', 'autoScrollFeeds', autoScrollFeedToggle.checked));
  }
  if (refreshButton) {
    refreshButton.addEventListener('click', async () => {
      await refreshDownloads();
      await refreshDetectedMedia();
      await refreshSentinelStreams();
    });
  }
  // The tab sweep, and the one line that answers "which tabs got scrapped and how
  // many payloads came out of them" without opening DevTools or reading a log.
  const scrapeTabsButton = document.getElementById('scrapeTabsButton');
  const crawlNote = document.getElementById('crawlNote');
  const fillCrawlLedger = async () => {
    if (!crawlNote || crawlNote.textContent) {
      return;
    }
    const ledger = await chrome.runtime.sendMessage({ action: 'crawlCardsLedger', limit: 200 })
      .catch(() => null);
    const done = ((ledger && ledger.ledger) || [])
      .filter((entry) => entry.verdict === 'QUEUED' || entry.verdict === 'NO MEDIA');
    if (done.length > 0) {
      const last = done[done.length - 1];
      crawlNote.textContent = `Scrapped ${done.length} tab(s), ${ledger.payloads} payload(s); ` +
        `last ${last.pageUrl} → ${last.queued} queued`;
    }
  };
  if (scrapeTabsButton) {
    scrapeTabsButton.addEventListener('click', async () => {
      const label = scrapeTabsButton.textContent;
      scrapeTabsButton.disabled = true;
      scrapeTabsButton.textContent = 'Scraping…';
      const response = await chrome.runtime.sendMessage({
        action: 'crawlCardsAcrossTabs', staggerMs: 4000
      }).catch((error) => ({ success: false, error: String((error && error.message) || error) }));
      scrapeTabsButton.disabled = false;
      scrapeTabsButton.textContent = label;
      if (crawlNote) {
        const totals = response && response.totals;
        if (response && response.success && totals && totals.tabs > 0) {
          crawlNote.textContent = `Scraped ${totals.tabs} tab(s): ${totals.done}/${totals.total} cards ` +
            `of ${totals.pageLinks} link(s) on those pages` +
            (totals.capped ? ` (cap bit on ${totals.capped})` : '') + `, ` +
            `${totals.queued} payload(s), ${totals.moved} moved to “${response.groupTitle}”` +
            (totals.failed ? `, ${totals.failed} failed` : '');
        } else if (response && response.success) {
          crawlNote.textContent = 'Nothing to scrape — every open tab is already in the ledger.';
        } else {
          // An unpacked MV3 service worker does not hot-reload, so a fresh popup can
          // ask the router for an action the running worker has never heard of. That
          // is a stale worker, not a broken scrape — say so instead of dumping the
          // router's own string, and do NOT reload anything ourselves.
          const errText = String((response && response.error) || 'unknown');
          if (/Unknown action:\s*crawlCards/i.test(errText)) {
            crawlNote.textContent = 'Scrape failed: the running service worker predates this popup. ' +
              'Reload “Ablierated Media Downloader” in chrome://extensions (your tabs stay open), then click Scrape again.';
          } else {
            crawlNote.textContent = `Scrape failed: ${errText}`;
          }
        }
      }
      await refreshDetectedMedia().catch(() => {});
    });
  }
  fillCrawlLedger().catch(() => {});
  if (optionsButton) {
    optionsButton.addEventListener('click', openOptions);
  }
  const panelButton = document.getElementById('panelButton');
  if (panelButton) {
    panelButton.addEventListener('click', async () => {
      const response = await chrome.runtime.sendMessage({ action: 'openSidePanel' })
        .catch(() => null);
      if (response && response.success) {
        window.close();
      }
    });
  }
  // The worker suppresses completion notifications while this popup is the
  // surface in view. Closing the popup stops the heartbeat and notifications
  // resume on the next grace expiry; a missed final beat inside the grace
  // window is covered by the window itself.
  const popupBeat = () => {
    chrome.runtime.sendMessage({ action: 'popupVisible' }).catch(() => {});
  };
  popupBeat();
  if (typeof setInterval === 'function') {
    setInterval(popupBeat, 5000);
  }
  if (pauseResumeButton) {
    // One button, labelled with what the NEXT click does. Which word it wears now
    // follows the actual state (see syncToolAvailability), not the last click.
    pauseResumeButton.addEventListener('click', async () => {
      if (pauseButtonOffersResume()) {
        await resumeAllDownloads();
      } else {
        await pauseAllDownloads();
      }
    });
  }
  // Cancel-all, two-step: the first click arms the button with the live row
  // count, the second spends it. One click that destroys a queue is a click
  // nobody rereads; the arm word is the reread. The arm deadline is module
  // level because syncToolAvailability reads it too.
  if (cancelAllButton) {
    cancelAllButton.addEventListener('click', async () => {
      const live = countByStatus(CANCELLABLE_STATUSES);
      if (live === 0) {
        syncToolAvailability();
        return;
      }
      const now = Date.now();
      if (now > cancelAllArmedUntil) {
        cancelAllArmedUntil = now + 4000;
        cancelAllButton.textContent = `⏹ Cancel all ${live}?`;
        setTimeout(() => {
          if (Date.now() >= cancelAllArmedUntil) {
            cancelAllArmedUntil = 0;
            cancelAllButton.textContent = '⏹ Cancel all';
            syncToolAvailability();
          }
        }, 4100);
        return;
      }
      cancelAllArmedUntil = 0;
      cancelAllButton.textContent = '⏹ Cancel all';
      const result = await chrome.runtime.sendMessage({ action: 'cancelAllDownloads' })
        .catch(() => null);
      if (result && result.success) {
        showStatus(`Cancelled ${result.cancelled} download${result.cancelled === 1 ? '' : 's'}`);
      } else {
        showStatus('Cancel all failed — see the failure log');
      }
      syncToolAvailability();
    });
  }
  // Retry-failed is one click, not two: it is not destructive — the dead rows
  // are replaced by their successors, and the list shows the swap happen.
  if (retryFailedButton) {
    retryFailedButton.addEventListener('click', async () => {
      retryFailedButton.disabled = true;
      const result = await chrome.runtime.sendMessage({ action: 'retryAllFailed' })
        .catch(() => null);
      if (result && result.success) {
        showStatus(`Retried ${result.retried} failed download${result.retried === 1 ? '' : 's'}` +
          (result.skipped ? ` — ${result.skipped} had no URL left` : ''));
      } else {
        showStatus('Retry failed — see the failure log');
      }
      syncToolAvailability();
    });
  }
  if (clearFinishedButton) {
    clearFinishedButton.addEventListener('click', async () => {
      clearFinishedButton.disabled = true;
      try {
        const history = await chrome.runtime.sendMessage({ action: 'getLibraryDownloads' });
        const finished = ((history && history.downloads) || []).filter(download =>
          ['complete', 'failed', 'cancelled', 'skipped'].includes(download.status)).length;
        if (finished === 0) {
          showStatus('Nothing to clear');
          return;
        }
        const plural = finished === 1 ? 'notice' : 'notices';
        const result = await chrome.runtime.sendMessage({ action: 'clearFinishedDownloads' });
        if (!result || result.success === false) {
          throw new Error((result && result.error) || 'clear failed');
        }
        const cleared = result.count || 0;
        const stranded = finished - cleared;
        showStatus(stranded > 0
          ? `Cleared ${cleared} of ${finished} ${plural}; ${stranded} could not be removed`
          : `Cleared ${cleared} finished ${plural}; saved files kept`);
      } catch (error) {
        showStatus(`Could not clear finished notices: ${error.message}`);
      } finally {
        // Always re-read: a partial clear must still show what is left, and the
        // button has to come back to the right enabled state either way.
        await refreshDownloads();
      }
    });
  }

  // Type x scope matrix. "Single" takes the best one, "this tab" reads the page plus
  // whatever the sniffer already saw, "all tabs" uses the sniffer across every tab.
  // The kind vocabulary and classifyMedia live in lib/media-kinds.js, loaded by
  // popup.html before this file: one name per container means no button here can
  // be blind to a stream format the worker will happily save.

  // A tab that was already open when the extension reloaded has no content
  // script, so DOM work silently does nothing. Inject once and retry before
  // giving up, rather than asking the reader to reload every tab by hand.
  async function askTab(tabId, message, { topFrame = false } = {}) {
    if (message && message.action === 'wakeForSniff') {
      // Install the page-world alert stub before the player is woken: the
      // pmvhaven cast dialog raised from the wake would otherwise park the
      // page on a native dialog nobody is watching.
      await chrome.runtime.sendMessage({ action: 'suppressDialogs', tabId }).catch(() => null);
    }
    // Content scripts run in every frame (all_frames), and a tab with ads or an
    // embedded player has several listeners. Without a target the reply is
    // whichever frame answers first — an ad iframe's empty answer beats the
    // listing that actually holds the items. DOM-census actions name frame 0;
    // wake/scroll stay frame-agnostic because the player may live in an iframe.
    const options = topFrame ? { frameId: 0 } : undefined;
    const first = await chrome.tabs.sendMessage(tabId, message, options).catch(() => null);
    if (first) {
      return first;
    }
    const injected = await chrome.runtime
      .sendMessage({ action: 'ensureContentScript', tabId })
      .catch(() => null);
    if (!injected || !injected.success) {
      return null;
    }
    return chrome.tabs.sendMessage(tabId, message, options).catch(() => null);
  }

  const SETTLE_MS = 2500;

  // The worker caps its own all-tabs pass at 25 s. The popup asks for a shorter
  // budget so both sides stop at the same moment, then waits a little past it: the
  // worker's own partial answer (which carries how many tabs it covered) wins the
  // race instead of the popup timing out and throwing the whole scrape away.
  const SCRAPE_ALL_TABS_POPUP_BUDGET_MS = 20000;
  const SCRAPE_ALL_TABS_POPUP_GRACE_MS = 3000;

  // A player only requests its manifest once it starts, and muted playback needs
  // no gesture. Waking every tab turns a mass download from "whatever the
  // sniffer happened to catch" into the pages actually loading their media. Tabs
  // off-screen count too: Chrome keeps them alive.
  async function wakeTabs(tabIds) {
    await Promise.all(tabIds.map((tabId) => askTab(tabId, { action: 'wakeForSniff' })));
  }

  async function settle() {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  }

  // Set when the all-tabs scrape ran out of its time budget, so the final status line
  // can say how much of the browser was actually covered.
  let lastScrapeNote = null;
  // Set when the all-tabs scrape handed linked video pages to the hub, so the
  // run summary can say how many left for the hub instead of failing silently.
  let lastPageEnqueueNote = null;

  // The sniffer, the DOM and the HTML scan each name the same asset with their own
  // query strings (Pinterest regenerates its parameters on every load), and the
  // exact-string merge further down keeps all of them - so the worker probes one
  // image once per variant. Key on the same canonical form the engine uses to tell
  // one asset from its re-loads: the URL minus fragment and volatile parameters.
  const VOLATILE_QUERY_PARAMS = /^(rnd|rand|random|token|ts|time|timestamp|_|license_code|expire|expires|expiry|signature|sig|auth|nonce|sign|exp|acl|auth_key|authmod|ipoverride|hmac|md5|policy|hdnts|keypairid|key_pair_id|key-pair-id|x-amz-credential|x-amz-date|x-amz-expires|x-amz-security-token|x-goog-credential|x-goog-date|x-goog-expires)$/i;

  function candidateKey(url) {
    try {
      const parsed = new URL(url);
      const keys = new Set([...parsed.searchParams.keys()].map((key) => key.toLowerCase()));
      const signed = (keys.has('policy') && keys.has('signature') && keys.has('key-pair-id'))
        || keys.has('x-amz-signature')
        || keys.has('x-goog-signature');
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
      return String(url || '').split('#')[0];
    }
  }

  async function collectCandidates(scope, kind, tab) {
    lastScrapeNote = null;
    lastPageEnqueueNote = null;
    // Waking a tab is a direct tabs.sendMessage and does not start the service
    // worker, so on a cold worker the player's first requests would pass the
    // sniffer unrecorded. This barrier lands before the wake below.
    await chrome.runtime.sendMessage({ action: 'ensureSniffer' }).catch(() => null);
    if (scope === 'tabs') {
      const open = await chrome.tabs.query({}).catch(() => []);
      const ids = (open || [])
        .filter((entry) => entry.id != null && /^https?:/i.test(entry.url || ''))
        .map((entry) => entry.id);
      if (ids.length > 0) {
        await wakeTabs(ids);
        await settle();
      }

      // The sniffer only knows what a tab actually requested: a tab nobody scrolled,
      // or whose player never started, contributes nothing - which is why "all tabs"
      // used to return a handful of items out of dozens of tabs. scrapeAllTabs reads
      // each tab's HTML in the service worker too, under a wall-clock budget, so a
      // big browser cannot outlive the popup that asked for it. The sniffed list is
      // kept either way; the scrape only adds to it.
      // A silent null is what made "all tabs" look like a broken button: if the service
      // worker was restarting, or the scrape threw, the popup showed "nothing new" and
      // the reason existed only in a console nobody was looking at.
      let sniffError = null;
      const all = await chrome.runtime.sendMessage({ action: 'getAllDetectedMedia' })
        .catch((error) => {
          sniffError = error;
          return null;
        });
      let scrapeError = null;
      const scraped = await Promise.race([
        chrome.runtime.sendMessage({
          action: 'scrapeAllTabs',
          maxTabs: ids.length,
          budgetMs: SCRAPE_ALL_TABS_POPUP_BUDGET_MS
        }).catch((error) => {
          scrapeError = error;
          return null;
        }),
        new Promise((resolve) => setTimeout(
          resolve,
          SCRAPE_ALL_TABS_POPUP_BUDGET_MS + SCRAPE_ALL_TABS_POPUP_GRACE_MS,
          null
        ))
      ]);

      const out = [];
      const seenUrls = new Set();
      const add = (item) => {
        const key = candidateKey((item && item.url) || '');
        if (!key || seenUrls.has(key)) {
          return;
        }
        seenUrls.add(key);
        out.push(item);
      };

      for (const group of (all && all.tabs) || []) {
        for (const item of (group.media || [])) {
          add({ ...item, pageUrl: item.pageUrl || group.tabUrl || null });
        }
      }
      for (const item of (scraped && scraped.videos) || []) {
        add(item);
      }
      if (scrapeError) {
        // "Receiving end does not exist" is the service worker restarting mid-click;
        // it is the single most common reason a bulk button appears dead.
        lastScrapeNote = `the all-tabs scrape failed: ${scrapeError.message}`;
      } else if (scraped === null) {
        lastScrapeNote =
          `the all-tabs scrape did not answer within ` +
          `${(SCRAPE_ALL_TABS_POPUP_BUDGET_MS + SCRAPE_ALL_TABS_POPUP_GRACE_MS) / 1000}s`;
      } else if (scraped && scraped.partial) {
        lastScrapeNote =
          `scraped ${scraped.tabs} of ${scraped.openTabs} tabs in the time budget; ` +
          'the rest land on the next pass';
      }
      if (sniffError && !lastScrapeNote) {
        lastScrapeNote = `the sniffed list was unavailable: ${sniffError.message}`;
      }
      // Linked video pages the scrape found (kind:'page'): the hub's server-safe
      // lane scrapes a page URL for its stream, so hand them over instead of the
      // old drop throwing them away. Fire-and-forget — the hub processes them out
      // of band; the note feeds the run summary so the count is not silent.
      const linkedPages = (scraped && scraped.pages) || [];
      if (linkedPages.length > 0) {
        const pageResult = await chrome.runtime
          .sendMessage({ action: 'enqueuePagesToHub', pages: linkedPages })
          .catch(() => null);
        if (pageResult && pageResult.enqueued > 0) {
          lastPageEnqueueNote =
            `handed ${pageResult.enqueued} linked page${pageResult.enqueued === 1 ? '' : 's'} to the hub`;
          if (pageResult.skipped > 0) {
            lastPageEnqueueNote += ` (${pageResult.skipped} skipped)`;
          }
        } else if (pageResult && pageResult.skipped === linkedPages.length) {
          lastPageEnqueueNote =
            `the hub did not take the ${linkedPages.length} linked page${linkedPages.length === 1 ? '' : 's'} (hub off?)`;
        }
      }
      return out;
    }

    if (pageCannotBeScanned(tab)) {
      return null;
    }
    const [tabId, title] = await Promise.all([getActiveTabId(), getActiveTabTitle()]);
    // Same reasoning as the all-tabs pass, but a single pick stays snappy: only
    // a bulk action pays the settle delay.
    if (scope !== 'single' && await askTab(tabId, { action: 'wakeForSniff' })) {
      await settle();
    }
    const detected = await chrome.runtime.sendMessage({ action: 'getDetectedMedia', tabId });
    const out = ((detected && detected.media) || []).map(item => ({
      ...item,
      pageUrl: item.pageUrl || tab.url || null,
      // The item's own label is the title; the page title is the shared fallback.
      title: item.itemTitle || null
    }));

    if (kind === 'image' || kind === 'gif') {
      try {
        const dom = await askTab(tabId, { action: 'collectImages' }, { topFrame: true });
        for (const entry of (dom && dom.items) || []) {
          // The alt text names this image; the page title is only the fallback.
          // The full metadata set rides along so the naming cascade can read the
          // figure caption, JSON-LD and __NEXT_DATA__ sources, not just the
          // nearest attribute.
          out.push({ url: entry.url, pageUrl: tab.url || null, title: entry.alt || null,
            metadata: entry.metadata || null });
        }
      } catch (error) {
        // No content script (chrome:// or a page that blocked it): sniffed list stands.
      }
    }

    // A page nobody has scrolled yet has nothing sniffed; read its HTML too.
    if (tab && tab.url && /^https?:/i.test(tab.url)) {
      try {
        const scan = await chrome.runtime.sendMessage({ action: 'fetchArticle', url: tab.url, mode: 'media' });
        if (scan && scan.success) {
          const found = [
            ...(scan.hls_streams || []),
            ...(scan.video_sources || []),
            ...(scan.images || [])
          ];
          for (const url of found) {
            // The scan reports paths like "/clip.mp4"; the queue needs an absolute URL
            // or the fetch throws "Failed to fetch".
            try {
              out.push({ url: new URL(url, tab.url).href, pageUrl: tab.url || null, title });
            } catch (error) {
              // Not resolvable: skip it rather than queue a broken entry.
            }
          }
        }
      } catch (error) {
        // The scan is best effort; the sniffed list above still counts.
      }
    }
    // The single-page path has no merge of its own: the sniffer list, the DOM
    // images and the HTML scan each restate the same assets, so canonicalise
    // here and keep the first sighting of each asset.
    const seenKeys = new Set();
    return out.filter((item) => {
      const key = candidateKey((item && item.url) || '');
      if (!key || seenKeys.has(key)) {
        return false;
      }
      seenKeys.add(key);
      return true;
    });
  }

  // A listing has no video of its own for yt-dlp to open, so the generic
  // extractor answers "Unsupported URL" and the row fails. Category and search
  // paths, plus the short /videos/<token> forms (faphouse's /videos/vr), are
  // listings; a real slug is long and hyphenated.
  function looksLikeListing(pageUrl) {
    let path = '';
    try {
      path = new URL(pageUrl).pathname;
    } catch (error) {
      return false;
    }
    if (/^\/(?:c|best|tag|tags|studios?|pornstars?|channels?)\/[^/]+\/?$/i.test(path) ||
        /^\/search(?:\/|$)/i.test(path)) {
      return true;
    }
    if (/^\/videos?\/[a-z0-9]{1,6}\/?$/i.test(path)) {
      return true;
    }
    return false;
  }

  // The Single button earns one forced re-run after an "already in library" answer,
  // and only that one: a page whose download just started must not be fetched twice.
  let singleRetryForced = false;

  async function startSingleVideo(tab) {
    if (pageCannotBeScanned(tab)) {
      showStatus(RESTRICTED_PAGE_MESSAGE, true);
      return false;
    }
    if (!tab.url || !/^https?:/i.test(tab.url)) {
      throw new Error('cannot download this page with yt-dlp');
    }
    const started = await startVideoWithYtDlp(tab, singleRetryForced);
    // A start that skipped everything is the library saying it already holds this page:
    // this line used to promise "Downloading via yt-dlp -> <dir>" while nothing ran.
    showStatus(started.skippedAll
      ? `Already in library - ${tab.url}`
      : `Downloading via yt-dlp -> ${started.outputDir}`);
    singleRetryForced = started.skippedAll === true;
    return true;
  }

  // Auto ranks whole media classes above stills: a page that offers one clip and
  // forty thumbnails should hand you the clip.
  const KIND_RANK = { video: 0, audio: 1, gif: 2, image: 3 };
  // Below this an image is nearly always page furniture rather than content.
  const AUTO_IMAGE_FLOOR = 25 * 1024;
  // Trailers and hover previews are what fills a "mostly 5-15 second clips" list.
  // pv_<hash> is pmvhaven's preview asset name; preview_240p is its rendition.
  const PREVIEW_HINT = /(preview|trailer|teaser|promo|sample|thumb|poster|sprite|heatmap|[._-]tr\d{2,4}(?![\d])|(?:^|[/._-])pv_[0-9a-f]{8,})/i;
  // One clip on a page is content; a handful of media hrefs is a card listing.
  // Sites that need a click to render leave the static fetch with zero links,
  // so a root or niche URL only becomes a crawl once anchors prove otherwise.
  const LISTING_DOM_FLOOR = 6;
  // "Download this page" means the page, so the anchor list is not cut at 60 any more —
  // that cap silently turned a 178-video listing into a 60-video one. 500 is the same
  // ceiling the background crawl accepts (CARD_CRAWL_MAX_LIMIT); the crawl's deadline is
  // sized from the card count (cardCrawlBudgetMs), so a long page no longer runs out of
  // time and still reports success.
  const LISTING_DOM_LIMIT = 500;
  // Mirrors CARD_CRAWL_MAX_ALL in background.js: the popup and the worker are separate
  // scripts, so the sentinel is duplicated here rather than imported.
  const CARD_CRAWL_MAX_ALL = -1;

  // The ticked rows, queued in list order. A selection is explicit intent, so it
  // outranks the scope: the scope only decides where an unticked click looks.
  async function queueSelected(button) {
    const picked = [...selectedMedia.values()];
    if (picked.length === 0) {
      return;
    }
    button.disabled = true;
    const tab = await activePageTab();
    const title = await getActiveTabTitle();
    let queued = 0;
    for (let i = 0; i < picked.length; i++) {
      const item = picked[i];
      const outcome = await queueItem(
        item.pageUrl || !tab || !tab.url ? item : { ...item, pageUrl: tab.url },
        title, classifyMedia(item), false, true, i);
      if (outcome.id) {
        queued += 1;
      }
    }
    selectedMedia.clear();
    applyPrimaryLabel(primaryScope);
    button.disabled = false;
    showStatus(queued > 0 ? `Queued ${queued} selected item${queued === 1 ? '' : 's'}` : 'Nothing new to queue');
    await refreshDownloads();
  }

  function chaseRunSummary(result) {
    const parts = [
      `Mode ${result.mode}`,
      `${result.directQueued || 0} direct queued`,
      `${result.chasedQueued || 0} chased queued`,
      `${result.chasedYield || 0} full-video yields`
    ];
    for (const [reason, count] of Object.entries(result.drops || {})) {
      parts.push(`${reason}: ${count}`);
    }
    for (const [reason, count] of Object.entries(result.purityDrops || {})) {
      parts.push(`purity ${reason}: ${count}`);
    }
    if (result.deduped) parts.push(`${result.deduped} deduped`);
    if (result.managedTabs) parts.push(`${result.managedTabs} chase contexts still open`);
    if (result.errors && result.errors.length) parts.push(`${result.errors.length} tab errors`);
    if (libraryTarget) parts.push(`-> ${libraryTarget}`);
    return parts.join(' · ');
  }

  async function runMatrix(button, forcedScope) {
    const kind = primaryKind;
    // The Download all button names its scope for this click only; the saved
    // preference is the primary button's business.
    const scope = forcedScope || primaryScope;
    // M-70: the includePreviews control has no markup in popup.html.
    button.disabled = true;
    try {
      const tab = await activePageTab();
      if (pageCannotBeScanned(tab)) {
        showStatus(RESTRICTED_PAGE_MESSAGE, true);
        return;
      }
      // Modes 2 and 3 are worker-owned end to end. Mode 1 never enters this
      // branch and keeps the existing explicit-item path unchanged.
      if (scope !== 'single' && (kind === 'video' || kind === 'auto')) {
        const chased = await chrome.runtime.sendMessage({
          action: 'downloadScope',
          scope,
          tabId: tab.id,
          pageUrl: tab.url,
          kind,
          targetFormat: outputFormat !== 'source' ? outputFormat : null,
          extractAudio: extractAudioMp3
        });
        if (!chased || chased.success === false) {
          throw new Error((chased && chased.error) || 'tab + chase failed');
        }
        showStatus(chaseRunSummary(chased));
        await refreshDownloads();
        await refreshDetectedMedia();
        return;
      }
      // A page showing several real files is a timeline/gallery, not a
      // single-player page. The Single shortcut below hands the PAGE to yt-dlp
      // and returns, so every file the sniffer found sat untouched — "24
      // detected, no downloads started". Count them before choosing a lane.
      let detectedVideos = 0;
      let ytDlpPreferred = true;
      try {
        const tabId = await getActiveTabId();
        const detected = await chrome.runtime.sendMessage({ action: 'getDetectedMedia', tabId });
        detectedVideos = ((detected && detected.media) || [])
          .filter(item => classifyMedia(item) === 'video').length;
      } catch (error) {
        detectedVideos = 0;
      }
      try {
        const ytSettings = await chrome.storage.local.get(['useYtDlp']);
        ytDlpPreferred = ytSettings.useYtDlp !== false;
      } catch (error) {
        ytDlpPreferred = true;
      }
      const manyVideos = detectedVideos > 1;
      const listing = looksLikeListing(tab.url);
      let domLinks = [];
      // Bulk only: give the feed a scroll pass so lazy items mount before the
      // crawl or the scrape reads the page. The card crawl returns without ever
      // reaching a later pass, so this is the only place it can happen. A single
      // pick stays put, which is what stops it fighting the reader.
      if (scope !== 'single' && !pageCannotBeScanned(tab)) {
        const scrolled = await askTab(tab.id, { action: 'driveScroll' }, { topFrame: true });
        if (!scrolled) {
          showStatus('Could not reach this page to scroll it - reload the tab once', true);
        }
      }
      if (scope !== 'single' && (kind === 'video' || kind === 'auto')) {
        // Read the anchors the rendered page already committed to — after the
        // scroll, because a lazy listing has committed almost none before it.
        // A card page reports own=true so its related-video strip cannot
        // become a crawl.
        const probe = await askTab(tab.id, { action: 'collectMediaLinks' }, { topFrame: true });
        if (probe && !probe.own && Array.isArray(probe.links) && probe.links.length >= LISTING_DOM_FLOOR) {
          // Every anchor the page committed to, not the first 60: a 178-video listing
          // asked to download "this page" means 178, and a silent 60 is what made a
          // finished tab look like it had downloaded nothing.
          domLinks = probe.links.slice(0, LISTING_DOM_LIMIT);
        }
      }
      const crawlListing = scope !== 'single' && (listing || domLinks.length > 0);
      if (crawlListing && (kind === 'video' || kind === 'auto')) {
        const result = await chrome.runtime.sendMessage({
          action: 'crawlCardsInTabs',
          url: tab.url,
          // Every card the page holds. A ceiling here silently redefines "this page".
          max: CARD_CRAWL_MAX_ALL,
          links: domLinks
        });
        if (!result || !result.success) {
          throw new Error((result && result.error) || 'card crawl failed');
        }
        showStatus(result.cancelled
          ? `Card crawl cancelled after ${result.done} of ${result.total}`
          : `Queued ${result.queued} item${result.queued === 1 ? '' : 's'} from ${result.total} cards`);
        await refreshDownloads();
        return;
      }
      if ((kind === 'video' || kind === 'auto') && scope === 'single' && !listing && !manyVideos && ytDlpPreferred) {
        // The page's own video beats anything else when one exists; only fall
        // through to the generic picker when it does not. In auto the throw from
        // a non-page URL must not stop the fallback.
        let started = false;
        try {
          // Only spend a yt-dlp job on a page that actually has a video; on an
          // image or audio page it would fail after the fact and hide the real pick.
          let hasVideo = kind === 'video';
          if (!hasVideo) {
            const tabId = await getActiveTabId();
            const detected = await chrome.runtime.sendMessage({ action: 'getDetectedMedia', tabId });
            hasVideo = ((detected && detected.media) || []).some((item) => classifyMedia(item) === 'video');
          }
          // No host, no yt-dlp: on Gecko the native path is refused by design, so
          // asking it only produces "native host not accepting jobs" before the
          // picker runs anyway.
          started = hasVideo && !noNativeTools() ? await startSingleVideo(tab) : false;
        } catch (error) {
          started = false;
        }
        if (started) {
          await refreshDownloads();
          return;
        }
      }

      const title = await getActiveTabTitle();
      // Auto still wants the page's images scraped; it only ranks them last.
      const scanned = await collectCandidates(scope, kind === 'auto' ? 'image' : kind, tab);
      // Null means the page was gated inside; never fall through to "No ... found here".
      if (!scanned) {
        return;
      }
      let linked = [];
      // A listing has no playable item of its own, only links to them, so the
      // crawl is not optional there — otherwise a whole category page yields the
      // one card that happens to be previewing.
      const shouldCrawl = crawlListing ||
        (includeLinkedInput && includeLinkedInput.checked);
      if (scope !== 'single' && shouldCrawl) {
        // Listing pages are where "related videos" actually live, and yt-dlp
        // resolves them better than a raw crawl; run both and let the queue's
        // dedup drop the overlap. The crawl also covers plain gallery pages.
        if (kind === 'video' || kind === 'auto') {
          if (!torBuild) {
            // Still fire-and-forget — it runs alongside the crawl, not before
            // it — but no longer silent. The discarded .catch(() => null) threw
            // away this lane's own answer ("No related video pages found on
            // this page"), which on 2026-12-14 was the only explanation
            // available for a listing that looked like it did nothing.
            chrome.runtime.sendMessage({
              action: 'downloadRelatedWithYtDlp',
              url: tab.url
            }).then((r) => {
              if (r && r.success === false && r.error) {
                showStatus(`Related videos: ${r.error}`, true);
              }
            }).catch(() => null);
          }
        }
        linked = await collectFromLinkedPages(kind, tab);
      }
      // RedGifs: the cards are poster art and the clip is behind an id, so a
      // "gif" download that follows the DOM gets a still. Resolve the ids (the
      // page's own for a single pick, the cards' for a batch) and put the files
      // in front of everything else.
      let gifs = [];
      if (/(^|\.)redgifs\.com$/i.test(hostFromUrl(tab.url))) {
        const ownSlug = (String(tab.url).match(/\/(?:watch|gifs)\/([A-Za-z0-9]+)/) || [])[1];
        const found = scope === 'single'
          ? (ownSlug ? [ownSlug] : [])
          : (((await askTab(tab.id, { action: 'collectGifSlugs' }, { topFrame: true })) || {}).slugs || []);
        const resolved = await Promise.all(found.slice(0, 40).map(async (slug) => {
          const answer = await chrome.runtime
            .sendMessage({ action: 'redGifsResolve', slug })
            .catch(() => null);
          if (!answer || !answer.success || !answer.media) {
            return null;
          }
          return {
            url: answer.media,
            pageUrl: `https://www.redgifs.com/watch/${slug}`,
            sourcePageUrl: tab.url,
            title: answer.title || null,
            site: 'redgifs'
          };
        }));
        gifs = resolved.filter(Boolean);
      }

      const unsifted = scanned.concat(linked, gifs);
      // The ledger of everything this flow drops before queueing, with the class
      // of the reason: the funnel reports WHY each item died, not just the count.
      const filteredOut = [];
      const pushFiltered = (item, reason) => {
        if (!item || !item.url) {
          return;
        }
        filteredOut.push({ item, reason });
      };
      // A poster or a preview clip is furniture *of the page it sits on*, so the
      // rule is applied per page, not across the batch. Judging all tabs as one
      // set meant a single ordinary video anywhere deleted every other tab's
      // previews — on a site whose clips are all named `preview` that left one.
      const byPage = new Map();
      for (const item of unsifted) {
        if (!item || !item.url) {
          continue;
        }
        const key = item.sourcePageUrl || item.pageUrl || '';
        if (!byPage.has(key)) {
          byPage.set(key, []);
        }
        byPage.get(key).push(item);
      }
      // M-70: with no includePreviews markup, previews stay excluded.
      const includePreviews = false;
      const narrowed = [];
      for (const group of byPage.values()) {
        const realHere = group.some((item) =>
          classifyMedia(item) === 'video' && !PREVIEW_HINT.test(item.url));
        for (const item of group) {
          const itemKind = classifyMedia(item);
          // Stills belong to their own page; a clip on another page must not
          // suppress them. Resolved RedGifs clips share the listing's group key.
          if (kind === 'auto' && realHere && (itemKind === 'image' || itemKind === 'gif')) {
            pushFiltered(item, 'video-present');
            continue;
          }
          // The same for the clip itself: a preview next to a real file is a look
          // at that file, not a download. Unless the user explicitly wants previews.
          if (!includePreviews && realHere && kind !== 'image' && kind !== 'gif' &&
            itemKind === 'video' && PREVIEW_HINT.test(item.url)) {
            pushFiltered(item, 'preview-present');
            continue;
          }
          // A bulk pass must not fill the library with hover previews even when
          // the page offers nothing else: a listing whose cards only expose their
          // teasers saved 44 ten-second "videos". A single pick stays exempt —
          // that is the reader pointing at one clip on purpose.
          if (scope !== 'single' && !includePreviews && kind !== 'image' && kind !== 'gif' &&
            itemKind === 'video' && PREVIEW_HINT.test(item.url)) {
            pushFiltered(item, 'preview-clip');
            continue;
          }
          narrowed.push(item);
        }
      }
      const candidates = [];
      for (const item of narrowed) {
        if (!item || !item.url) {
          pushFiltered(item, 'no-url');
          continue;
        }
        // A positively-hidden item (display:none, zero rect) is dropped with the
        // reason 'visibility'; an unknown one (sniffer/scrape items) is kept.
        if (item.visible === false) {
          pushFiltered(item, DROP_CLASSES.VISIBILITY);
          continue;
        }
        const itemKind = classifyMedia(item);
        // No name and no type claim is not a mismatch: tokenised stream endpoints
        // (a URL like /a1b2c3 that never says what it is) classify as null, and
        // under Auto the worker's Content-Type gate plus the payload-not-media
        // drop class are the real instrument — refusing them here hides real media.
        if (kind === 'auto' ? (!itemKind && hasTypeClaim(item)) : itemKind !== kind) {
          pushFiltered(item, 'kind-mismatch');
          continue;
        }
        // Icons and theme art are images too; saving them is only ever noise.
        if ((itemKind === 'image' || itemKind === 'gif') && isStaticAssetUrl(item.url)) {
          pushFiltered(item, DROP_CLASSES.SITE_ART);
          continue;
        }
        candidates.push({ item, kind: itemKind });
      }

      // The sniffer and the DOM describe the same URL differently: the sniffer knows the
      // type, the DOM knows the image's alt text. Merge by URL and keep the better title
      // rather than letting whichever arrived first win.
      const byUrl = new Map();
      const unique = [];
      for (const entry of candidates) {
        const item = entry.item;
        const prior = byUrl.get(item.url);
        if (!prior) {
          byUrl.set(item.url, item);
          unique.push(item);
          continue;
        }
        pushFiltered(item, DROP_CLASSES.DUPLICATE);
        if (item.title && (!prior.title || prior.title === title)) {
          prior.title = item.title;
        }
      }

      if (unique.length === 0) {
        // "No videos found here" over a page of thumbnails reads as a broken
        // extension. Say what was there instead, and point at the way out.
        const others = unsifted.filter((item) => item && item.url && classifyMedia(item) !== kind).length;
        if (nativeHostDown && (kind === 'video' || kind === 'auto')) {
          showStatus('No file on these pages - the players are embedded, so they need the local tools (Settings & tools -> Test local tools)');
        } else if (kind !== 'auto' && others > 0) {
          showStatus(`No ${kind}s here - ${others} other item${others === 1 ? '' : 's'} detected. Switch the type, or use Auto`);
        } else {
          const failure = scanFailureLine() || lastScrapeNote;
          showStatus(failure
            ? `${failure} — not "no media"`
            : (kind === 'auto' ? 'No media found here' : `No ${kind}s found here`));
        }
        return;
      }

      // Sites that keep the real title in their own API (RedGifs) get asked for it,
      // otherwise the filename is just the niche page name.
      const looksRedGifs = unique.some((item) => /redgifs\.com/i.test(item.url)
        || /[?&]gif=/i.test(item.pageUrl || ''));
      if (looksRedGifs && gifs.length === 0) {
        await Promise.all(unique.slice(0, 12).map(async (item) => {
          const response = await chrome.runtime.sendMessage({
            action: 'resolveTitle',
            url: item.pageUrl || item.url
          }).catch(() => null);
          if (response && response.title) {
            item.title = response.title;
          }
        }));
      }

      const ranked = unique.slice().sort((a, b) => {
        // Unnameable items rank as video: a tokenised stream endpoint is far more
        // likely a clip than chrome, and ranking only orders — it never vetoes.
        const rank = (KIND_RANK[classifyMedia(a) || 'video'] ?? 9) - (KIND_RANK[classifyMedia(b) || 'video'] ?? 9);
        if (rank !== 0) {
          return rank;
        }
        // Same class: page furniture (a bare favicon/brand art that slipped the
        // static filter) loses to a content asset — the OnlyFans run surfaced a
        // site icon as the *only* postFilter survivor, so it must never win a tie.
        const art = Number(isStaticAssetUrl(a.url)) - Number(isStaticAssetUrl(b.url));
        if (art !== 0) {
          return art;
        }
        // Then a real asset outranks a preview of it, then size decides.
        const preview = Number(PREVIEW_HINT.test(a.url)) - Number(PREVIEW_HINT.test(b.url));
        return preview !== 0 ? preview : (b.size || 0) - (a.size || 0);
      });

      let picked;
      if (scope === 'single' && !manyVideos) {
        picked = [ranked[0]];
      } else if (kind === 'auto') {
        // Bulk: keep the media worth having. Stills below the floor are dropped
        // unless they are all there is, so a gallery page does not bury the clip.
        // An unknown size is kept: linked pages report no size, and guessing them
        // away would silently thin every crawl.
        const substantial = ranked.filter((item) =>
          classifyMedia(item) !== 'image' || !item.size || (item.size || 0) >= AUTO_IMAGE_FLOOR);
        picked = substantial.length > 0 ? substantial : ranked;
      } else {
        picked = unique;
      }
      if (picked.length === 0) {
        // An empty pick used to return in total silence, which reads as a dead
        // button on a page whose player the sniffer could not name.
        showStatus('No media found here - if the player hides it, retry once the video has started');
      }
      // Record what this flow dropped to reach the picked set, with the class of
      // the reason: the funnel's rendered count alone cannot say why a 5-item
      // page rendered one.
      const pickedSet = new Set(picked);
      for (const item of unique) {
        if (pickedSet.has(item)) continue;
        pushFiltered(item, scope === 'single' ? 'single-pick' : DROP_CLASSES.BELOW_FLOOR);
      }

      // The worker sees every outcome after the queue, but only the popup knows
      // what the page actually held. Report the detected count per page before
      // queueing, so the run summary can say detected vs downloaded vs why not -
      // the gap between the two is the items this flow filtered below.
      const detectedByPage = new Map();
      for (const item of unique) {
        const pageKey = item.pageUrl || tab.url || null;
        detectedByPage.set(pageKey, (detectedByPage.get(pageKey) || 0) + 1);
      }
      for (const [pageUrl, count] of detectedByPage) {
        chrome.runtime.sendMessage({ action: 'runStart', pageUrl, detected: count })
          .catch(() => null);
      }

      let queued = 0;
      let alreadyKnown = 0;
      let rejected = 0;
      let siteArt = 0;
      const itemOutcomes = new Map();
      for (let itemIndex = 0; itemIndex < picked.length; itemIndex++) {
        const item = picked[itemIndex];
        // The queued request needs a page to send as Referer: erome's CDN (and
        // every other hotlink guard) answers 403 without one, and sniffer items
        // do not always carry their page. The tab is the page being acted on —
        // spread rather than mutate, so a reused item keeps its own identity.
        const toQueue = (item.pageUrl || !tab.url)
          ? item
          : { ...item, pageUrl: tab.url };
        const outcome = await queueItem(toQueue, title, kind, false, true, itemIndex);
        const itemKey = `${item.pageUrl || tab.url || ''}|${candidateKey(item.url)}`;
        if (outcome.junk) {
          siteArt += 1;
          itemOutcomes.set(itemKey, { stage: DROP_CLASSES.SITE_ART, reason: outcome.junk });
        } else if (outcome.signatureExpired) {
          // The worker waved the item off because its signature died: the ledger
          // must say so, not let the item look merely 'rejected'.
          rejected += 1;
          itemOutcomes.set(itemKey, { stage: DROP_CLASSES.SIGNATURE_EXPIRED, reason: DROP_CLASSES.SIGNATURE_EXPIRED });
        } else if (outcome.deduped) {
          // An id here is an existing record, not new work: counting it as queued
          // is what made "Queued 1" appear while nothing started.
          alreadyKnown += 1;
          itemOutcomes.set(itemKey, { stage: 'alreadyKnown', reason: outcome.deduped });
        } else if (outcome.id) {
          queued += 1;
          itemOutcomes.set(itemKey, { stage: 'queued', reason: null });
        } else {
          rejected += 1;
          itemOutcomes.set(itemKey, { stage: 'rejected', reason: null });
        }
      }

      // Funnel instrumentation: report the render side so the worker's funnel can
      // say where each item died instead of just how many were found.
      const stageByPage = new Map();
      for (const pageKey of new Set((unique || []).map(item => item.pageUrl || tab.url || null))) {
        stageByPage.set(pageKey, { scanned: 0, candidates: 0, postFilter: 0, dedupe: 0, rendered: 0 });
      }
      for (const item of scanned || []) {
        const pageKey = item.pageUrl || tab.url || null;
        if (stageByPage.has(pageKey)) stageByPage.get(pageKey).scanned += 1;
      }
      for (const item of unsifted || []) {
        const pageKey = item.pageUrl || tab.url || null;
        if (stageByPage.has(pageKey)) stageByPage.get(pageKey).candidates += 1;
      }
      for (const item of candidates || []) {
        const pageKey = item.pageUrl || tab.url || null;
        if (stageByPage.has(pageKey)) stageByPage.get(pageKey).postFilter += 1;
      }
      for (const item of unique || []) {
        const pageKey = item.pageUrl || tab.url || null;
        if (stageByPage.has(pageKey)) stageByPage.get(pageKey).dedupe += 1;
      }
      for (const item of picked || []) {
        const pageKey = item.pageUrl || tab.url || null;
        if (stageByPage.has(pageKey)) stageByPage.get(pageKey).rendered += 1;
      }
      // Loud log when the scan is suspiciously thin: the stages say WHY, but the
      // one-line summary has to say it too.
      for (const [pageUrl, stages] of stageByPage) {
        if (stages.scanned <= 5 && stages.scanned > 0) {
          // M-64: the funnel ledger is a log surface; the page URL carries its
          // query into every console line.
          console.warn('[funnel] suspiciously thin scan:',
            String(pageUrl).replace(/\?[^\s"'<>]+/g, '?[REDACTED-QUERY]'), JSON.stringify(stages));
        }
      }
      for (const [pageUrl, stages] of stageByPage) {
        const items = [];
        for (const item of unique || []) {
          const pageKey = item.pageUrl || tab.url || null;
          if (pageKey !== pageUrl) {
            continue;
          }
          const itemKey = `${pageUrl}|${candidateKey(item.url)}`;
          const outcome = itemOutcomes.get(itemKey);
          items.push({
            url: item.url,
            kind: classifyMedia(item),
            key: candidateKey(item.url),
            stage: outcome ? outcome.stage : 'dedupe',
            reason: outcome ? outcome.reason : null
          });
        }
        // Every item this flow dropped before queueing, with the class of the
        // reason — the funnel's stages alone cannot say why a page of 5 died at 2.
        // The key carries a suffix so a dropped duplicate never clobbers the
        // surviving item's terminal stage in the worker's ledger.
        for (let droppedIndex = 0; droppedIndex < (filteredOut || []).length; droppedIndex++) {
          const dropped = filteredOut[droppedIndex];
          const item = dropped.item;
          const pageKey = item.pageUrl || tab.url || null;
          if (pageKey !== pageUrl) {
            continue;
          }
          items.push({
            url: item.url,
            kind: classifyMedia(item),
            key: `${candidateKey(item.url)}|filtered|${droppedIndex}`,
            stage: 'filtered',
            reason: dropped.reason
          });
        }
        chrome.runtime.sendMessage({
          action: 'funnelReport',
          pageUrl,
          payload: {
            stages,
            rendered: stages.rendered,
            items
          }
        }).catch(() => null);
      }
      const plural = (count) => `${count} item${count === 1 ? '' : 's'}`;
      // Surface the floor so the rendered≠queued gap is not invisible: a page
      // whose stills all fall under it says so, instead of looking like a miss.
      const belowFloor = (filteredOut || []).filter(entry => entry && entry.reason === DROP_CLASSES.BELOW_FLOOR).length;
      const floorNote = belowFloor > 0 ? ` - ${plural(belowFloor)} below the 25KB floor` : '';
      // Both notes ride the same parenthetical: what the scrape could not cover,
      // and what it handed to the hub for the linked pages.
      const noteParts = [];
      if (lastScrapeNote) noteParts.push(lastScrapeNote);
      if (lastPageEnqueueNote) noteParts.push(lastPageEnqueueNote);
      const notes = noteParts.length > 0 ? ` (${noteParts.join('; ')})` : '';
      showStatus(queued > 0
        ? (kind === 'auto'
          ? `Queued ${plural(queued)}`
          : `Queued ${queued} ${kind}${queued === 1 ? '' : 's'}`) +
          (alreadyKnown > 0 ? ` - ${plural(alreadyKnown)} already in library` : '') +
          (siteArt > 0 ? ` - ${plural(siteArt)} site art skipped` : '') +
          (rejected > 0 ? ` - ${plural(rejected)} rejected` : '') +
          floorNote +
          notes + (libraryTarget ? ` -> ${libraryTarget}` : '')
        : (siteArt === picked.length && siteArt > 0
          ? `Nothing new to queue - ${plural(siteArt)} site art`
          : alreadyKnown > 0
          ? `Nothing new to queue - ${plural(alreadyKnown)} already in library`
          : `Nothing new to queue - ${picked.length} candidate${picked.length === 1 ? '' : 's'} rejected`) +
          (rejected > 0 && alreadyKnown > 0 ? ` - ${plural(rejected)} rejected` : '') +
          floorNote +
          notes);
      await refreshDownloads();
    } catch (error) {
      showStatus(`${kind} download failed: ${error.message}`);
    } finally {
      button.disabled = false;
    }
  }

  let primaryScope = 'single';

  // The one button says what it will actually take. "Download" beside a scope
  // switch left the reader guessing which scope won; the label answers it, and
  // doubles as the "is there a Download All" answer a bulk user asks first.

  // The scope is a preference: it gates auto-scroll, and the button the reader
  // used last should be the one lit when they come back.
  chrome.storage.local.get('primaryScope').then((stored) => {
    const saved = stored && stored.primaryScope;
    if (saved !== 'single' && saved !== 'tab' && saved !== 'tabs') {
      return;
    }
    primaryScope = saved;
    applyPrimaryLabel(saved);
    const scopeGroup = document.getElementById('scopeToggle');
    for (const button of (scopeGroup ? scopeGroup.querySelectorAll('button') : [])) {
      button.classList.toggle('active', button.dataset.scope === saved);
      button.setAttribute('aria-pressed', String(button.dataset.scope === saved));
    }
  }).catch(() => {});

  const includeLinkedInput = document.getElementById('includeLinked');
  if (includeLinkedInput) {
    chrome.storage.local.get('includeLinked').then((stored) => {
      includeLinkedInput.checked = stored.includeLinked === true;
    }).catch(() => {});
    includeLinkedInput.addEventListener('change', () => {
      // A preference, not a one-shot: the next popup keeps the choice.
      chrome.storage.local.set({ includeLinked: includeLinkedInput.checked }).catch(() => {});
    });
  }

  // The crawl for "include linked pages" is the same listing walk the old
  // per-button panel ran; only the trigger changed.
  const LINK_KINDS = {
    auto: undefined,
    video: ['video', 'shorts'],
    audio: ['video', 'shorts', 'page'],
    image: ['gallery', 'page'],
    gif: ['gallery', 'page']
  };

  // Structured failures from the worker, so an empty result can say why instead
  // of "No media found". Set by every scan that reports them.
  let lastScanFailures = [];

  function scanFailureLine() {
    const first = lastScanFailures && lastScanFailures[0];
    if (!first) {
      return null;
    }
    return `${first.stage || 'scan'} failed: ${first.error}`;
  }

  async function collectFromLinkedPages(kind, tab) {
    if (!tab || !tab.url || !/^https?:/i.test(tab.url)) {
      return [];
    }
    const response = await chrome.runtime.sendMessage({
      action: 'scanLinks',
      url: tab.url,
      // The tab is where an onion host's session lives; without it the in-page
      // scrape throws and the crawl comes back empty.
      tabId: tab.id,
      kinds: LINK_KINDS[kind],
      maxLinks: looksLikeListing(tab.url) ? 20 : 25
    }).catch(() => null);
    if (!response || !response.success) {
      return [];
    }
    if (Array.isArray(response.failures) && response.failures.length > 0) {
      lastScanFailures = response.failures;
      const first = response.failures[0];
      lastScrapeNote = `linked-page scan: ${first.stage || 'scan'} failed: ${first.error}`;
    }
    const out = [];
    const seenUrls = new Set();
    const add = (item, page, fallbackKind) => {
      if (!item || !item.url || seenUrls.has(item.url)) return;
      seenUrls.add(item.url);
      out.push({
        ...item,
        kind: item.kind || fallbackKind,
        pageUrl: item.pageUrl || page.pageUrl || tab.url,
        site: item.site || page.site || null,
        title: item.title || page.listingTitle || null,
        thumbnail: item.thumbnail || page.listingThumbnail || null,
        filename: item.filename || item.serverFilename || null,
        contentDispositionName: item.contentDispositionName || item.serverFilename || item.filename || null,
        scan: true
      });
    };
    for (const page of response.pages || []) {
      for (const item of page.items || []) {
        add(item, page, null);
      }
      for (const [key, kind] of [['hls_streams', 'media'], ['video_sources', 'media'], ['images', 'image']]) {
        for (const url of page[key] || []) {
          add({ url }, page, kind);
        }
      }
    }
    return out;
  }

  const smallerButton = document.getElementById('uiSmaller');
  if (smallerButton) {
    smallerButton.addEventListener('click', () => { shiftUiScale(-UI_SCALE_STEP); });
  }
  const largerButton = document.getElementById('uiLarger');
  if (largerButton) {
    largerButton.addEventListener('click', () => { shiftUiScale(UI_SCALE_STEP); });
  }

  const primaryButton = document.getElementById('downloadPrimary');
  if (primaryButton) {
    // M-70: the selectAll control has no markup in popup.html; the primary
    // button stands alone and the selection wiring is dead weight.

    primaryButton.addEventListener('click', async () => {
      if (primaryButton.disabled) {
        return;
      }
      primaryButton.disabled = true;
      primaryButton.dataset.working = 'true';
      primaryButton.setAttribute('aria-busy', 'true');
      try {
        if (selectedMedia.size > 0) {
          await queueSelected(primaryButton);
        } else {
          await runMatrix(primaryButton);
        }
      } finally {
        delete primaryButton.dataset.working;
        if (typeof primaryButton.removeAttribute === 'function') {
          primaryButton.removeAttribute('aria-busy');
        }
        primaryButton.disabled = false;
        applyPrimaryLabel();
      }
    });
  }

  const downloadAllButton = document.getElementById('downloadAll');
  if (downloadAllButton) {
    downloadAllButton.addEventListener('click', async () => {
      if (downloadAllButton.disabled) {
        return;
      }
      downloadAllButton.disabled = true;
      try {
        // Same bulk lane as the "This page" scope, without moving the saved
        // scope the primary button follows.
        await runMatrix(downloadAllButton, 'tab');
      } finally {
        downloadAllButton.disabled = false;
      }
    });
  }
  for (const group of [document.getElementById('scopeToggle'), document.getElementById('kindChips'), document.getElementById('outputChips')]) {
    if (!group) {
      continue;
    }
    group.addEventListener('click', (event) => {
      const choice = event.target.closest('button');
      if (!choice) {
        return;
      }
      for (const sibling of group.querySelectorAll('button')) {
        sibling.classList.toggle('active', sibling === choice);
        sibling.setAttribute('aria-pressed', String(sibling === choice));
      }
      if (choice.dataset.scope) {
        primaryScope = choice.dataset.scope;
        applyPrimaryLabel(primaryScope);
        // Persisted: the content script only auto-scrolls for the two bulk
        // scopes, and the popup is closed by then.
        chrome.storage.local.set({ primaryScope }).catch(() => {});
      }
      if (choice.dataset.kind) {
        primaryKind = choice.dataset.kind;
        updateDownloadAllButton(lastDetectedMedia);
      }
      // Output chips are a different axis: a container choice and an audio
      // choice are independent, so each sets its own flag and the other keeps
      // its state (unlike the kind chips, which are mutually exclusive).
      if (choice.dataset.format) {
        outputFormat = choice.dataset.format;
        for (const sibling of group.querySelectorAll('button[data-format]')) {
          const active = sibling === choice;
          sibling.classList.toggle('active', active);
          sibling.setAttribute('aria-pressed', String(active));
        }
      }
      if (choice.dataset.audio) {
        extractAudioMp3 = !extractAudioMp3;
        choice.classList.toggle('active', extractAudioMp3);
        choice.setAttribute('aria-pressed', String(extractAudioMp3));
      }
    });
  }

  const testHostButton = document.getElementById('testHostButton');
  if (testHostButton) {
    testHostButton.addEventListener('click', async () => {
      testHostButton.disabled = true;
      testHostButton.textContent = 'Testing…';
      try {
        const response = await chrome.runtime.sendMessage({ action: 'testNativeHost' });
        if (response && response.success && response.response && response.response.ffmpeg) {
          testHostButton.textContent = 'Tools OK';
          showStatus(`Local tools OK: ${response.response.ffmpeg}`);
        } else {
          testHostButton.textContent = 'Tools issue';
          showStatus('Local tools reachable but ffmpeg is not runnable');
        }
      } catch (error) {
        testHostButton.textContent = 'Tools unavailable';
        showStatus(`Local tools failed: ${error.message}`);
      }
      setTimeout(() => {
        testHostButton.disabled = false;
        testHostButton.textContent = 'Test local tools';
      }, 4000);
    });
  }

  const arsenalButton = document.getElementById('arsenalButton');
  if (arsenalButton) {
    arsenalButton.addEventListener('click', async () => {
      const status = document.getElementById('arsenalStatus');
      arsenalButton.disabled = true;
      if (status) status.textContent = 'Starting BLACK ARSENAL scan…';
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        const target = tab && tab.url && /^https?:\/\//.test(tab.url)
          ? tab.url : 'http://127.0.0.1:8378/';
        const response = await chrome.runtime.sendMessage({ action: 'arsenalRun', target });
        if (response && response.success) {
          const jobId = response.data && response.data.job_id;
          const message = jobId ? `BLACK ARSENAL scan queued as job ${jobId}` : 'BLACK ARSENAL scan queued';
          if (status) status.textContent = message;
          showStatus(message);
          await chrome.tabs.create({ url: 'http://127.0.0.1:8377/' });
        } else {
          const message = (response && response.error) || 'BLACK ARSENAL is not reachable. Run start-black-arsenal.bat first.';
          if (status) status.textContent = message;
          showStatus(message);
        }
      } catch (error) {
        const message = `BLACK ARSENAL failed: ${error.message}`;
        if (status) status.textContent = message;
        showStatus(message);
      } finally {
        arsenalButton.disabled = false;
      }
    });
  }

  const hostStatusLine = document.getElementById('hostStatusLine');
  if (hostStatusLine) {
    workerMessage({ action: 'nativeStatus' }).then((response) => {
      nativeHostDown = !(response && response.success && response.ytdlp);
      libraryTarget = (response && response.library) || '';
      if (!nativeHostDown) {
        const tor = torBuild
          ? (response.torSocksReachable === false
              ? ` · Tor SOCKS unreachable (${response.torSocksError || 'unknown'})`
              : ` · Tor SOCKS ${response.torSocks || ''}`.trimEnd())
          : '';
        hostStatusLine.textContent = `yt-dlp ${response.ytdlp} · ${response.ffmpeg ? 'ffmpeg ok' : 'ffmpeg missing'}${tor}${libraryTarget ? ` · library ${libraryTarget}` : ''}`;
      } else if (noNativeTools()) {
        // This build has no host on purpose: yt-dlp and ffmpeg would leave the
        // Tor circuit. Say that rather than reporting a broken install.
        nativeHostDown = true;
        hostStatusLine.textContent = 'Tor build: yt-dlp and ffmpeg are disabled by design';
      } else {
        hostStatusLine.textContent = `Native host unavailable: ${(response && response.error) || 'no response'}`;
      }
    }).catch((error) => {
      nativeHostDown = true;
      hostStatusLine.textContent = noNativeTools()
        ? 'Tor build: yt-dlp and ffmpeg are disabled by design'
        : `Native host unavailable: ${error.message}`;
    }).finally(() => storageModeNotice(hostStatusLine));
  }

  const fetchArticleButton = document.getElementById('fetchArticleButton');
  if (fetchArticleButton) {
    fetchArticleButton.addEventListener('click', async () => {
      fetchArticleButton.disabled = true;
      const originalLabel = fetchArticleButton.textContent;
      try {
        const tab = await activePageTab();
        if (pageCannotBeScanned(tab)) {
          showStatus(RESTRICTED_PAGE_MESSAGE, true);
          return;
        }
        if (!tab.url || !/^https?:/i.test(tab.url)) {
          showStatus('Cannot read this page');
          return;
        }

        fetchArticleButton.textContent = 'Fetching...';
        const response = await chrome.runtime.sendMessage({
          action: 'fetchArticle',
          url: tab.url
        });
        if (!response || !response.success) {
          throw new Error((response && response.error) || 'No full text found');
        }

        showStatus(`Full text via ${response.source} — saved to Downloads`);
      } catch (error) {
        showStatus(`Full text failed: ${error.message}`);
      } finally {
        fetchArticleButton.disabled = false;
        fetchArticleButton.textContent = originalLabel;
      }
    });
  }

  const filterRow = document.getElementById('downloadFilters');
  if (filterRow) {
    filterRow.addEventListener('click', (event) => {
      const chip = event.target.closest('.filter-chip');
      if (!chip) {
        return;
      }
      downloadFilter = chip.dataset.filter;
      downloadListLimit = 8;
      filterRow.querySelectorAll('.filter-chip').forEach(c => {
      c.classList.toggle('active', c === chip);
      c.setAttribute('aria-pressed', c === chip ? 'true' : 'false');
    });
      renderDownloads(lastDownloads);
    });
  }
});

let toastTimer = null;

// Without the "tabs" permission a browser-internal page (chrome://, edge://, about:,
// chrome-extension://) reports no URL at all, so page-reading flows would answer the
// generic "nothing found" and leave the user guessing. isInfo keeps the explainer out
// of the red error styling showStatus would otherwise derive from the word "cannot".
const RESTRICTED_PAGE_SCHEMES = /^(chrome|edge|about|chrome-extension):/i;
const RESTRICTED_PAGE_MESSAGE =
  'Browser-internal pages cannot be scanned - open the page you want to download from';

function pageCannotBeScanned(tab) {
  return !tab || typeof tab.url !== 'string' || !tab.url ||
    RESTRICTED_PAGE_SCHEMES.test(tab.url);
}

// One log row: the time, the code path that threw, and the message with any
// context the failure site attached. The full stack rides on the Copy log text,
// not the row, so a 500-line stack does not turn the list into a wall.
function renderFailureEntry(entry) {
  const li = document.createElement('li');
  li.className = 'failure-entry';
  const when = new Date(entry.at);
  const time = Number.isFinite(when.getTime()) ? when.toLocaleTimeString() : (entry.at || '');
  const head = document.createElement('span');
  head.className = 'failure-head';
  head.textContent = `${time} · ${entry.where}`;
  const detail = document.createElement('span');
  detail.className = 'failure-detail';
  let text = entry.message || String(entry);
  if (entry.extra && typeof entry.extra === 'object') {
    text += ` — ${Object.entries(entry.extra)
      .map(([key, value]) => `${key}=${value === null ? 'null' : value}`)
      .join(' ')}`;
  }
  detail.textContent = text;
  li.appendChild(head);
  li.appendChild(detail);
  return li;
}

function showStatus(message, isInfo) {
  // A dedicated toast, so the host-tools line under the header survives.
  const toast = document.getElementById('toast');
  if (!toast) {
    return;
  }
  toast.textContent = message;
  toast.classList.toggle('error', !isInfo && /fail|error|cannot|could not/i.test(message));
  toast.hidden = false;
  if (toastTimer) {
    clearTimeout(toastTimer);
  }
  toastTimer = setTimeout(() => { toast.hidden = true; }, 8000);
}

// Interface size, persisted. Clamped so the popup cannot outgrow Chrome's 800px
// limit or shrink into unreadability.
const UI_SCALE_MIN = 0.9;
const UI_SCALE_MAX = 1.6;
const UI_SCALE_STEP = 0.1;

function applyUiScale(scale) {
  const clamped = Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, Number(scale) || 1));
  document.body.style.zoom = String(clamped);
  return clamped;
}

async function shiftUiScale(delta) {
  const stored = await chrome.storage.local.get('uiScale').catch(() => ({}));
  const next = applyUiScale((Number(stored.uiScale) || 1) + delta);
  try {
    await chrome.storage.local.set({ uiScale: next });
  } catch (error) {
    // Losing the preference only costs the setting, not this session's zoom.
  }
}

async function loadSettings() {
  try {
    const saved = await chrome.storage.local.get([
      'adBlockingEnabled',
      'trackersEnabled',
      'autoDownloadEnabled',
      'autoScrollFeeds',
      'uiScale'
    ]);

    const adBlockingToggle = document.getElementById('adBlockingToggle');
    const trackersToggle = document.getElementById('trackersToggle');
    const autoDownloadToggle = document.getElementById('autoDownloadToggle');
    const autoScrollFeedToggle = document.getElementById('autoScrollFeedToggle');

    if (adBlockingToggle) {
      adBlockingToggle.checked = saved.adBlockingEnabled || false;
    }
    if (trackersToggle) {
      trackersToggle.checked = saved.trackersEnabled || false;
    }
    if (autoDownloadToggle) {
      autoDownloadToggle.checked = saved.autoDownloadEnabled !== false;
    }
    if (autoScrollFeedToggle) {
      autoScrollFeedToggle.checked = saved.autoScrollFeeds === true;
    }
    applyUiScale(saved.uiScale);
  } catch (error) {
    console.error('Failed to load settings:', error);
  }
}

async function toggleSetting(action, storageKey, enabled) {
  try {
    await chrome.storage.local.set({ [storageKey]: enabled });
    await chrome.runtime.sendMessage({ action, enabled });
  } catch (error) {
    console.error(`Failed to toggle ${storageKey}:`, error);
  }
}

// Last list rendered, kept so the tools section can decide what it may act on without
// another round trip to the background.
let lastDownloads = [];
// Finished records in the whole library, not just the capped rows on screen.
let finishedTotal = 0;
// Per-status totals for every record the worker holds, sent alongside the capped
// display list. Null means an older worker that does not send them, in which case
// the tiles fall back to counting the rows on screen.
let lastStatusCounts = null;
// Why the parked hub-queued rows could not be settled on this refresh, or null
// when the hub answered and every parked row was settled (or none were parked).
let lastHubReconcile = null;

// The header pill mirrors the side panel's hub readout: the useHub setting says
// on/off, the worker's reconcile says whether the hub actually answered.
let hubPillUseHub = null;
async function renderHubPill() {
  const pill = document.getElementById('hubPill');
  const text = document.getElementById('hubText');
  if (!pill || !text) return;
  if (hubPillUseHub === null) {
    try {
      const stored = await chrome.storage.local.get('useHub');
      hubPillUseHub = stored.useHub === true;
    } catch (error) {
      hubPillUseHub = false;
    }
  }
  const reason = lastHubReconcile && lastHubReconcile.reason;
  const unreachable = hubPillUseHub && reason === 'hub-unreachable';
  pill.classList.toggle('error', unreachable);
  pill.classList.toggle('online', hubPillUseHub && !unreachable);
  let label = hubPillUseHub ? 'Hub on' : 'Hub off';
  if (unreachable) {
    label = 'Hub unreachable';
  } else if (hubPillUseHub && lastHubReconcile && lastHubReconcile.checked > 0 && !reason) {
    label = 'Hub online';
  }
  text.textContent = label;
}

function countByStatus(statuses) {
  return lastDownloads.filter(download => statuses.includes(download.status)).length;
}

// One button, two words. The click handler and the label have to agree on a single
// predicate: with something running *and* something paused, the label used to say
// "Pause" while the click resumed.
function pauseButtonOffersResume() {
  return countByStatus(['downloading', 'pending']) === 0 && countByStatus(['paused', 'awaiting-session']) > 0;
}

// When the cancel-all arm expires; 0 means unarmed. Module level so the
// availability sync can leave an armed label alone instead of flattening it.
let cancelAllArmedUntil = 0;

// RT-CANCELHUB: the statuses Cancel-all stops, named once so the arm label, the disabled
// predicate and the worker's cancelAll filter cannot drift apart again. Pause/Resume
// deliberately does NOT include `hub-queued` — the hub has no pause — which is the only
// reason the two buttons do not share this list.
const CANCELLABLE_STATUSES = ['downloading', 'pending', 'paused', 'awaiting-session',
  'awaiting-browser', 'hub-queued', 'queued'];

function cancelAllArmedAt() {
  return cancelAllArmedUntil;
}

// A control that can do nothing should look like it, and the pause button's word has to
// follow the state rather than the last click, or a finished queue leaves it saying
// "Pause" with nothing to pause.
function syncToolAvailability() {
  const active = countByStatus(['downloading', 'pending']);
  const paused = countByStatus(['paused', 'awaiting-session']);
  // RT-CANCELHUB / RT-QUEUEDTALLY: a row parked on the hub is not active and not paused,
  // so it belonged to neither half of the cancel-all predicate and to no bucket in the
  // queue line — the button sat disabled over a hub queue of 149 while the line read
  // "0 of 149 done" with nothing to explain the other 149. Pause/Resume stays as it was:
  // the hub has no pause.
  const onHub = countByStatus(['hub-queued', 'queued']);

  const pauseResumeButton = document.getElementById('pauseResumeButton');
  if (pauseResumeButton) {
    pauseResumeButton.disabled = active === 0 && paused === 0;
    pauseResumeButton.textContent = pauseButtonOffersResume()
      ? '▶ Resume downloads'
      : '⏸ Pause downloads';
  }

  // Cancel-all rides the same predicate as pause, plus the hub queue: nothing live,
  // nothing parked and nothing waiting on the hub means the button has nothing to stop.
  const cancelAllButton = document.getElementById('cancelAllButton');
  if (cancelAllButton) {
    cancelAllButton.disabled = active === 0 && paused === 0 && onHub === 0;
    if (!cancelAllArmedAt()) {
      cancelAllButton.textContent = '⏹ Cancel all';
    }
  }

  const retryFailedButton = document.getElementById('retryFailedButton');
  if (retryFailedButton) {
    retryFailedButton.disabled = countByStatus(['failed']) === 0;
  }

  // One line for the whole queue: the rows carry their own bars, but nothing
  // said how much of the list was left. Counts ride the same cache the
  // filter chips and the availability sync read, so the line cannot disagree
  // with the list under it.
  const queueSummary = document.getElementById('queueSummary');
  if (queueSummary) {
    const total = lastDownloads.length;
    const done = countByStatus(['complete', 'skipped']);
    const running = countByStatus(['downloading', 'pending']);
    const parked = countByStatus(['paused', 'awaiting-session']);
    const failed = countByStatus(['failed', 'cancelled']);
    if (total === 0) {
      queueSummary.hidden = true;
      queueSummary.textContent = '';
    } else {
      queueSummary.hidden = false;
      const parts = [`${done} of ${total} done`];
      if (running) parts.push(`${running} running`);
      if (onHub) parts.push(`${onHub} on the hub`);
      if (parked) parts.push(`${parked} parked`);
      if (failed) parts.push(`${failed} failed`);
      queueSummary.textContent = parts.join(' · ');
    }
  }

  const clearFinishedButton = document.getElementById('clearFinishedButton');
  if (clearFinishedButton) {
    clearFinishedButton.disabled = finishedTotal === 0;
  }
}

// A hung worker (asleep, mid-boot, dead native host) leaves sendMessage
// pending forever; bound every popup->worker round trip so a visible message
// replaces a spinner that never ends. The test VM fires setTimeout
// synchronously; racing that would reject a healthy response, so where the
// timer fires on the spot the round trip runs unbounded instead.
function workerMessage(payload, ms = 6000) {
  let fired = false;
  const timer = setTimeout(() => { fired = true; }, ms);
  if (fired) {
    clearTimeout(timer);
    return Promise.resolve(chrome.runtime.sendMessage(payload));
  }
  return Promise.race([
    Promise.resolve(chrome.runtime.sendMessage(payload)),
    new Promise((_, reject) => setTimeout(() => reject(new Error('worker timeout')), ms))
  ]);
}

let lastRenderedDownloads = false;

async function refreshDownloads() {
  if (!downloadList) {
    return;
  }

  try {
    // Only blank the list when it holds nothing: re-blanking on every poll
    // flickered good rows away under the stale summary line while the worker
    // was slow, which read as a broken popup.
    if (!lastRenderedDownloads) {
      downloadList.innerHTML = '<p class="no-downloads">Loading downloads...</p>';
    }

    const response = await workerMessage({
      action: 'getActiveDownloads'
    });

    if (response && response.success) {
      lastDownloads = response.downloads || [];
      finishedTotal = typeof response.finishedCount === 'number'
        ? response.finishedCount
        : lastDownloads.filter(download =>
          ['complete', 'failed', 'cancelled', 'skipped'].includes(download.status)).length;
      lastStatusCounts = response.statusCounts && typeof response.statusCounts === 'object'
        ? response.statusCounts
        : null;
      lastHubReconcile = response.hubReconcile && typeof response.hubReconcile === 'object'
        ? response.hubReconcile
        : null;
      void renderHubPill();
      renderDownloads(response.downloads);
      lastRenderedDownloads = true;
    } else if (!lastRenderedDownloads) {
      // Worker answered without a list (wake-up race, internal error): keep the
      // last good rows when we have them, otherwise say it plainly.
      downloadList.innerHTML = '<p class="no-downloads">Downloads list unavailable right now — press Refresh to retry.</p>';
    }
  } catch (error) {
    lastRenderedDownloads = false;
    downloadList.innerHTML = '<p class="no-downloads">Failed to load downloads.</p>';
    // A dead service worker rejects every message, so every button looks broken.
    // Say that instead of leaving the popup silent about it.
    const line = document.getElementById('hostStatusLine');
    if (line) {
      line.textContent = 'Extension worker not responding - reload on chrome://extensions';
    }
    console.error('Failed to refresh downloads:', error);
  } finally {
    syncToolAvailability();
  }
}

// The page the action applies to. A toolbar popup is a panel, so the active tab
// is the page; launchers that open popup.html as a tab (the Suite does) make the
// popup itself active, and 'active' alone then names the extension page. Skip
// those and take the nearest real page in the strip.
async function activePageTab() {
  const tabs = (await chrome.tabs.query({ currentWindow: true })) || [];
  const real = tabs.filter((tab) => tab && /^https?:/i.test(tab.url || ''));
  if (real.length === 0) {
    return null;
  }
  const active = tabs.find((tab) => tab.active);
  if (active && /^https?:/i.test(active.url || '')) {
    return active;
  }
  return real[real.length - 1];
}

// Permanent private browsing makes IndexedDB read-only, so staging falls back to an
// in-RAM store mirrored into extension storage. Say so: it is slower and loses its
// edge over a worker cycle, and nothing in the UI used to admit either.
async function storageModeNotice(line) {
  try {
    const state = await chrome.storage.local.get('storageMemory');
    if (line && state && state.storageMemory) {
      line.textContent = `${line.textContent} · staging in extension storage`;
    }
  } catch (error) {
    // The line already says something useful.
  }
}

async function getActiveTabId() {
  const tab = await activePageTab();
  return tab ? tab.id : null;
}

function formatMediaLabel(media) {
  const size = media.size ? `${(media.size / (1024 * 1024)).toFixed(1)} MB` : '';

  let host = '';
  let path = '';
  try {
    const url = new URL(media.url);
    host = normalizeHost(url.host);
    path = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() || '');
  } catch (error) {
    path = String(media.url || '').split('/').pop() || '';
  }

  // Every container the vocabulary knows: a name ending in one of these is a
  // file worth showing by name, so a new format needs no edit here.
  const looksLikeFile = MEDIA_EXTENSIONS.test(path);
  let label;

  if (looksLikeFile) {
    label = path;
  } else {
    // Endpoints like /remote_control.php are real streams but tell a person
    // nothing, so say what the thing is and where it came from instead.
    const type = String(media.mimeType || media.streamType || '').toLowerCase();
    const kind = type.includes('mpegurl') || type.includes('m3u8') ? 'HLS stream'
      : type.includes('dash') ? 'DASH stream'
        : type.includes('audio') ? 'audio stream'
          : 'video stream';
    label = `${kind} from ${host || 'this page'}`;
  }

  if (label.length > 44) {
    label = label.slice(0, 41) + '...';
  }
  return size ? `${label} (${size})` : label;
}

// The browser title carries the site brand ("Breeding Niche GIFs | RedGIFs"). Names are
// built from this, so drop the brand — but only when the tail really is the site, or
// "Artist - Track" loses its second half.
function stripSiteSuffix(title, pageUrl) {
  const raw = String(title || '').trim();
  if (!raw) {
    return null;
  }
  let brand = '';
  try {
    brand = hostFromUrl(pageUrl);
  } catch (error) {
    return raw;
  }
  const label = brand.split('.')[0];
  const words = [brand, label, brand.split('.').pop()];
  for (const separator of [' - ', ' | ', ' — ', ' · ']) {
    const cut = raw.lastIndexOf(separator);
    if (cut === -1) {
      continue;
    }
    const tail = raw.slice(cut + separator.length).trim().toLowerCase().replace(/\s+/g, '');
    if (tail && words.some((w) => tail === w || tail.startsWith(w) || w.startsWith(tail))) {
      return raw.slice(0, cut).trim() || null;
    }
  }
  return raw;
}

async function getActiveTabTitle() {
  const tab = await activePageTab();
  return tab ? stripSiteSuffix(tab.title, tab.url) : null;
}

// Pages embed brand chrome — favicons, the web-app manifest, logo files — with
// extensions that look like media, and the fetcher's images list hands those to
// the queue like any real hit. This tool saves video/audio only (image payloads
// are refused at the downloader), so drop asset-shaped URLs before they land in
// the list as guaranteed failures. Checked on path and file name, not host:
// onlyfans' branding sits under /static/prof-style trees on its own CDN, and a
// CDN path beats a whitelist for every other site.
function isStaticAssetUrl(url) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    return false;
  }
  const path = (u.pathname || '').toLowerCase();
  const file = path.split('/').filter(Boolean).pop() || '';
  // icon/favicon/theme folders are brand chrome by definition, so they veto
  // whatever sits inside them, mp4 included. /assets/ is different: upload
  // trees there legitimately host clips, so only non-media names get dropped.
  const strictDir = /(^|\/)(icons?|favicon|themes?)\//;
  const staticTree = /^\/(?:_next\/)?static\/(?:prod|staging|test|live|f\/|u\/|v\d|media\/)/;
  const uploadDir = /(^|\/)assets\//;
  // .webmanifest is a manifest by definition; a bare /manifest.json at a path
  // root is the web-app one too. Do not match any file merely named manifest-ish:
  // "manifesto.mp3" is a real song.
  const manifestFile = file.endsWith('.webmanifest') || /(^|\/)manifest\.json$/.test(path);
  // A genuine video/audio extension is a deliberate media claim; directories
  // like /assets/ legitimately serve uploaded clips, so let those through even
  // when the folder name reads like an asset tree. Only the versioned-static
  // brand tree above (static/prod-style) outranks that.
  // Photos stay out of the claim on their own: thumbnails live in the same trees,
  // so only the stream/audio containers (the KNOWN set) survive here.
  const mediaClaim = !/manifest/.test(path) && MEDIA_EXTENSIONS.test(path);
  // Photos and SVG artwork are media now (photo-first sites serve image/*).
  // Only favicon/icon/logo brand files are chrome here; brand directories and
  // the static trees above still veto their contents, including SVG.
  const rootFavicon = /^(?:favicon(?:[-_][^/]*)?\.(?:ico|cur|png|svg)|(?:icon|logo)(?:[-_][^/]*)?\.svg)$/;
  const adPath = /(?:^|\/)(?:ads?|advert(?:ising)?|sponsor(?:ed)?|promoted)(?:[/._-]|$)/i.test(path) ||
    (/(?:^|\/)iframe\.php(?:\?|$)/i.test(path) && /[?&]idzone=/.test(u.search));
  const adHost = /(?:^|\.)(?:doubleclick\.net|googlesyndication\.com|adnxs\.com|googleadservices\.com|adservice\.google\.com|exdynsrv\.com)$/i.test(u.hostname);
  return adPath || adHost || staticTree.test(path) || strictDir.test(path) || manifestFile ||
    rootFavicon.test(file) || (uploadDir.test(path) && !mediaClaim);
}

// A dedupe stop is not a download, and a request that was refused is not one either.
// Both used to land on the same "Queued" label, which is how an asset that was already
// in the library read as a job that had gone missing.
function queueOutcomeLabel(outcome, detail) {
  const state = outcome && outcome.junk
    ? `Site art skipped (${outcome.junk})`
    : outcome && outcome.signatureExpired
    ? 'Signature expired on select'
    : outcome && outcome.deduped
    ? 'Already in library'
    : (outcome && outcome.id ? 'Queued' : 'Not queued');
  return detail ? `${state}: ${detail}` : state;
}

function queueMedia(url, title, meta, force) {
  if (isStaticAssetUrl(url)) {
    return Promise.resolve({ id: null, deduped: null });
  }
  return (async () => {
    const response = await chrome.runtime.sendMessage({
      action: 'download',
      downloadOptions: {
        url,
        filename: null,
        title: (meta && meta.title) || null,
        sharedFallbackTitle: title || null,
        metadata: (meta && meta.metadata) || null,
        mimeType: (meta && (meta.mimeType || meta.contentType)) || null,
        contentDispositionName: (meta && meta.contentDispositionName) || null,
        index: Number.isFinite((meta && meta.index)) ? meta.index : null,
        site: (meta && meta.site) || null,
        tags: (meta && meta.tags) || null,
        pageUrl: (meta && meta.pageUrl) || null,
        thumbnail: (meta && meta.thumbnail) || null,
        // A rendition the person picked by name: {quality} in the naming
        // template, and the id the dedup registry keys on, both read it.
        quality: (meta && meta.quality) || null,
        // force is the row's second click: the persistent index claims the asset, and
        // the person looking at the row wants the file fetched whatever that claim says.
        uniqueSuffix: !(meta && meta.title),
        force: force === true
      }
    });
    return {
    id: (response && response.downloadId) || null,
    deduped: (response && response.deduped) || null,
    junk: (response && response.junk) || null,
    signatureExpired: (response && response.signatureExpired) === true
    };
  })().catch((error) => {
    console.error('Failed to queue media:', error);
    return { id: null, deduped: null, signatureExpired: false };
  });
}

function queueItem(item, title, kind, force, scan, index) {
  // `title` is the active tab title: the shared fallback. The item's own title
  // is a real source; the tab title only survives as the indexed last resort.
  return (async () => {
    const downloadOptions = {
      filename: null,
      kind: kind || item.kind || null,
      // The worker's junk filters — site-art names and the image byte floor — only
      // apply to saves that came from reading a page. Omitting the argument keeps
      // whatever the row itself was scanned from; an explicit false is the human
      // clicking a specific row, which outranks that.
      scan: scan === undefined ? item.scan === true : scan === true,
      title: item.title || null,
      sharedFallbackTitle: title || null,
      metadata: item.metadata || null,
      mimeType: item.mimeType || item.contentType || null,
      contentDispositionName: item.contentDispositionName || item.serverFilename || item.filename || null,
      index: Number.isFinite(index) ? index : null,
      size: Number.isFinite(item.size) ? item.size : null,
      site: item.site || null,
      tags: item.tags || null,
      pageUrl: item.pageUrl || null,
      thumbnail: item.thumbnail || null,
      // No per-item title means the name would be the page title for every
      // row of the page; the id suffix keeps them apart at the source.
      uniqueSuffix: !item.title,
      force: force === true,
      // VDH-shape output: the container to convert into (null = source) and
      // whether to pull the audio to MP3. The engine applies these after the
      // file lands, through the native ffmpeg host.
      targetFormat: outputFormat !== 'source' ? outputFormat : null,
      extractAudio: extractAudioMp3
    };
    if (item.synthetic && item.urls && item.urls.length > 0) {
      downloadOptions.urls = item.urls;
    } else {
      downloadOptions.url = item.url;
    }
    // `deduped` separates "the worker already has this asset" from "the request
    // failed", which used to collapse into the same null and made the popup guess.
    const response = await chrome.runtime.sendMessage({
      action: 'download',
      downloadOptions
    });
    return {
      id: (response && response.downloadId) || null,
      deduped: (response && response.deduped) || null,
      junk: (response && response.junk) || null,
      signatureExpired: (response && response.signatureExpired) === true
    };
  })().catch((error) => {
    console.error('Failed to queue media:', error);
    return { id: null, deduped: null, signatureExpired: false };
  });
}

async function startVideoWithYtDlp(tab, force) {
  let started = await chrome.runtime.sendMessage({
    action: 'downloadWithYtDlp',
    url: tab.url,
    playlist: false,
    force: force === true
  });
  const error = (started && started.error) || '';
  if ((!started || !started.success) && /unsupported url/i.test(error)) {
    // Listing/category pages have no single video for yt-dlp. Reuse the related-link
    // extractor, but keep Single's scope to the first linked video page.
    started = await chrome.runtime.sendMessage({
      action: 'downloadRelatedWithYtDlp',
      url: tab.url,
      limit: 1,
      force: force === true
    });
  }
  if (!started || !started.success) {
    throw new Error((started && started.error) || 'could not start yt-dlp');
  }
  return started;
}

// The Video DownloadHelper shape: when a page holds more than one video, the
// list is the action. This button queues the page's whole list without moving
// the scope switch, so a feed reader does not have to change modes first.
function updateDownloadAllButton(media) {
  const button = document.getElementById('downloadAll');
  if (!button) {
    return;
  }
  const videos = (media || []).filter((item) => classifyMedia(item) === 'video').length;
  const videoKind = primaryKind === 'auto' || primaryKind === 'video';
  const show = videoKind && videos >= 2;
  button.hidden = !show;
  button.disabled = false;
  const label = document.getElementById('downloadAllLabel');
  if (label) {
    label.textContent = show ? `Download all ${videos}` : 'Download all';
  }
  button.title = show
    ? `Queue all ${videos} videos detected on this page, one per item.`
    : 'Queue every video detected on this page, one per item.';
}

// Rows carry no per-row download: the one button takes the ticked set when there
// is one, and falls back to the scope when there is not.
function applyPrimaryLabel(scope) {
  currentPrimaryScope = scope || currentPrimaryScope;
  const label = document.getElementById('primaryLabel');
  const button = document.getElementById('downloadPrimary');
  if (!label) {
    return;
  }
  const picked = selectedMedia.size;
  if (button) {
    button.classList.toggle('bulk', picked > 0);
  }
  label.textContent = picked > 0
    ? `Download selected (${picked})`
    : pagePaywalled
      ? 'Log in, then Retry'
      : currentPrimaryScope === 'tabs'
      ? 'Download all tabs + chase'
      : currentPrimaryScope === 'tab' ? 'Download tab + chase' : 'Download single video';
}

function createMediaEntry(item) {
  const entry = document.createElement('div');
  entry.className = 'detected-media-item';

  // A detected asset that carries no own title is named after the page it came
  // from: the file reads like the page, not like a bare URL.
  const displayTitle = item.title || item.itemTitle
    || currentPageTitle
    || (item.synthetic && item.label
      ? `${item.label}${item.size ? ` (${(item.size / (1024 * 1024)).toFixed(1)} MB)` : ''}`
      : formatMediaLabel(item));
  entry.title = item.title ? `${item.title}
${item.url}` : displayTitle;

  // The poster frame when the sniffer has one; a photo row previews itself.
  const thumbSrc = item.thumbnail
    || ((classifyMedia(item) === 'image' || classifyMedia(item) === 'gif') ? item.url : null);
  // M-66: only http(s) poster frames. A page-controlled scheme (data:, file:,
  // javascript:) is not fetched from the extension origin.
  const thumbOk = thumbSrc && /^https?:\/\//i.test(String(thumbSrc));
  if (thumbOk) {
    const thumb = document.createElement('img');
    thumb.className = 'detected-media-thumb';
    thumb.src = thumbSrc;
    thumb.alt = '';
    thumb.loading = 'lazy';
    entry.appendChild(thumb);
  } else {
    const placeholder = document.createElement('div');
    placeholder.className = 'detected-media-thumb detected-media-thumb-empty';
    placeholder.textContent = classifyMedia(item) === 'audio' ? '♪' : classifyMedia(item) === 'image' ? '▦' : '▶';
    placeholder.setAttribute('aria-hidden', 'true');
    entry.appendChild(placeholder);
  }

  const label = document.createElement('span');
  label.className = 'detected-media-label';
  label.textContent = displayTitle;

  const actions = document.createElement('div');
  actions.className = 'detected-media-actions';

  const info = el('div', 'detected-media-info');
  info.appendChild(label);

  const metaBits = [];
  const kind = classifyMedia(item);
  if (kind) metaBits.push(kind[0].toUpperCase() + kind.slice(1));
  const size = Number(item.size) || 0;
  // A playlist's few hundred bytes reads as "0 KB" and tells nobody anything;
  // only real payload sizes belong on the card.
  if (size >= 10240) metaBits.push(formatBytes(size));
  if (item.site) metaBits.push(item.site);
  if (Array.isArray(item.tags) && item.tags.length > 0) {
    metaBits.push(item.tags.slice(0, 3).join(', '));
  }
  if (metaBits.length > 0) {
    info.appendChild(el('div', 'detected-media-meta', metaBits.join(' · ')));
  }

  const tick = document.createElement('button');
  tick.type = 'button';
  tick.className = 'row-select';
  tick.setAttribute('role', 'checkbox');
  tick.setAttribute('aria-checked', selectedMedia.has(item.url) ? 'true' : 'false');
  tick.setAttribute('aria-label', `Select ${displayTitle}`);
  tick.title = `Select ${displayTitle}`;
  tick.addEventListener('click', () => {
    if (selectedMedia.has(item.url)) {
      selectedMedia.delete(item.url);
      tick.setAttribute('aria-checked', 'false');
    } else {
      selectedMedia.set(item.url, item);
      tick.setAttribute('aria-checked', 'true');
    }
    applyPrimaryLabel();
  });
  rowTicks.set(item.url, tick);
  entry.insertBefore(tick, entry.firstChild);

  entry.appendChild(info);
  entry.appendChild(actions);

  const markQueued = (text) => {
    actions.innerHTML = '';
    const queued = document.createElement('span');
    queued.className = 'queued-label';
    queued.textContent = text;
    actions.appendChild(queued);
  };

  // A click the index waved off earns exactly one forced re-request; the click after
  // a real queue must not start a second copy of the same asset.
  let retryForced = false;

  const queueSelection = async (url, meta) => {
    const outcome = url === item.url
      ? await queueItem(item, currentPageTitle, null, retryForced, false)
      : await queueMedia(url, currentPageTitle, meta, retryForced);
    markQueued(queueOutcomeLabel(outcome));
    retryForced = Boolean(outcome && outcome.deduped);
    await refreshDownloads();
  };

  const isHls = !item.synthetic && /.m3u8([?#]|$)/i.test(item.url);

  const renderActions = (variants) => {
    actions.innerHTML = '';
    // A resolution picker for adaptive streams: "Best" keeps the source playlist,
    // any other option pins the rendition so the downloader picks exactly that.
    if (variants && variants.length > 1) {
      const select = document.createElement('select');
      select.className = 'res-select';
      select.setAttribute('aria-label', 'Resolution');
      const best = document.createElement('option');
      best.value = '';
      best.textContent = 'Best';
      select.appendChild(best);
      for (const v of variants) {
        const opt = document.createElement('option');
        opt.value = v.url;
        opt.textContent = v.height ? `${v.height}p` : v.label;
        select.appendChild(opt);
      }
      actions.appendChild(select);

      const downloadBtn = document.createElement('button');
      downloadBtn.className = 'action-btn';
      downloadBtn.textContent = 'Download';
      downloadBtn.addEventListener('click', () => {
        const chosen = select.value;
        const variant = chosen ? variants.find((v) => v.url === chosen) : null;
        queueSelection(chosen || item.url, variant ? { title: item.title || null, quality: variant.label, pageUrl: item.pageUrl || null, thumbnail: item.thumbnail || null } : null);
        void 0;
      });
      actions.appendChild(downloadBtn);
      return;
    }

    const downloadBtn = document.createElement('button');
    downloadBtn.className = 'action-btn';
    downloadBtn.textContent = 'Download';
    downloadBtn.addEventListener('click', () => {
      queueSelection(item.url, null);
    });
    actions.appendChild(downloadBtn);
  };

  if (isHls) {
    renderActions(null); // paint the button immediately; variants hydrate below
    chrome.runtime.sendMessage({ action: 'getHlsVariants', url: item.url })
      .then((response) => {
        if (!response || !response.success) return;
        const variants = (response.variants || []).filter((v) => v && v.url);
        if (variants.length > 1) renderActions(variants);
      })
      .catch(() => { /* keep the plain Download button */ });
  } else {
    renderActions(null);
  }

  return entry;
}

// The line under the Download button states what detection actually found. It is a
// count, not a promise: on a page with nothing it says so before a click.
function detectedSummary(media) {
  const counts = { video: 0, audio: 0, gif: 0, image: 0 };
  // Count with the classifier the type buttons use, so the summary line can never
  // advertise a category the matching button would refuse.
  for (const item of media) {
    const kind = classifyMedia(item);
    if (kind && counts[kind] !== undefined) {
      counts[kind] += 1;
    }
  }
  const bits = [];
  for (const [kind, label] of [['video', 'video'], ['audio', 'audio'], ['gif', 'GIF'], ['image', 'image']]) {
    if (counts[kind] > 0) {
      bits.push(`${counts[kind]} ${label}${counts[kind] === 1 ? '' : 's'}`);
    }
  }
  return bits.length > 0 ? `Detected here: ${bits.join(' · ')}` : '';
}

async function refreshDetectedMedia() {
  if (!detectedMediaList) {
    return;
  }

  try {
    const tab = await activePageTab();
    // A restricted page has no URL to refresh with: the toast explains, the list
    // keeps its static "No media detected yet." state.
    if (pageCannotBeScanned(tab)) {
      showStatus(RESTRICTED_PAGE_MESSAGE, true);
      const staleHint = document.getElementById('autoHint');
      if (staleHint) {
        staleHint.textContent = '';
      }
      updateDownloadAllButton([]);
      return;
    }
    currentPageTitle = stripSiteSuffix(tab.title, tab.url);
    const pageTitleLine = document.getElementById('pageTitleLine');
    if (pageTitleLine) {
      pageTitleLine.textContent = currentPageTitle || tab.url || '';
      pageTitleLine.hidden = !pageTitleLine.textContent;
    }
    const tabId = tab.id;

    const response = await chrome.runtime.sendMessage({
      action: 'getDetectedMedia',
      tabId
    });

    if (!response || !response.success) {
      return;
    }

    let media = response.media || [];
    let chaseRun = null;
    if (currentPrimaryScope !== 'single') {
      chaseRun = await chrome.runtime.sendMessage({ action: 'chaseStatus', tabId })
        .then(answer => answer && answer.run)
        .catch(() => null);
      // needsDetail is the worker's identity-based pointer marker, not a
      // duration guess. Short standalone detail-page clips remain visible.
      media = media.filter(item => item.needsDetail !== true);
    }
    lastDetectedMedia = media;
    detectedMediaList.innerHTML = '';
    selectedMedia.clear();
    rowTicks.clear();

    // The heading carries the count so the answer to "did it find anything?" is visible
    // without scrolling the list.
    const countBadge = document.getElementById('detectedCount');
    if (countBadge) {
      const displayCount = chaseRun ? chaseRun.displayCount : media.length;
      countBadge.textContent = displayCount > 0
        ? `${displayCount}${!chaseRun && media.length > 15 ? ' (showing 15)' : ''}`
        : '';
    }
    pagePaywalled = Boolean(response.paywall && response.paywall.paywalled);
    updateDownloadAllButton(media);
    const hint = document.getElementById('autoHint');
    if (hint) {
      hint.textContent = pagePaywalled
        ? 'Paywalled — log in on this page, then press Retry. What lands now is a preview.'
        : chaseRun
          ? `Full videos obtainable: ${chaseRun.displayCount}${chaseRun.active ? ' · chase live' : ''}`
          : detectedSummary(media);
    }
    applyPrimaryLabel();

    if (media.length === 0) {
      detectedMediaList.innerHTML = chaseRun && chaseRun.displayCount > 0
        ? '<p class="no-downloads">Chase is live — full-video candidates appear as destinations yield.</p>'
        : '<p class="no-downloads">Nothing detected on this page. Players that stream through blob/MSE hide the video from detection — use Get under Video → Single for those.</p>';
      return;
    }

    media.slice(0, 15).forEach((item) => {
      detectedMediaList.appendChild(createMediaEntry(item));
    });
  } catch (error) {
    console.error('Failed to refresh detected media:', error);
  }
}

// --- "Videos on this page": the sentinel's per-tab list -------------------
//
// The passive front door's face. The worker watched the page's network
// traffic while the user just browsed; this panel lists what it saw, one
// Queue button per stream. DRM candidates are marked but not treated
// differently here — the worker's hub lane picker routes them to the
// widepipe lane on its own, so one button covers both.

// A readable label for the row: the file leaf when there is one, else the
// host. The full URL rides in the title attribute.
function sentinelLabel(stream) {
  try {
    const url = new URL(stream.url);
    const leaf = url.pathname.split('/').filter(Boolean).pop();
    if (leaf) {
      try {
        return decodeURIComponent(leaf);
      } catch (error) {
        return leaf;
      }
    }
    return url.hostname;
  } catch (error) {
    return String(stream.url || '').slice(0, 80);
  }
}

function createSentinelEntry(stream, tab) {
  const entry = el('div', 'sentinel-item');
  entry.title = stream.url;

  entry.appendChild(el('span', 'sentinel-type', `.${stream.type}`));
  if (stream.drm) {
    const drm = el('span', 'sentinel-drm', 'DRM');
    drm.title = 'The classifier flags this stream: it queues through the widepipe lane and is decrypted.';
    entry.appendChild(drm);
  }

  const info = el('div', 'detected-media-info');
  info.appendChild(el('div', 'sentinel-label', sentinelLabel(stream)));
  entry.appendChild(info);

  const actions = el('div', 'detected-media-actions');
  const button = el('button', 'action-btn', 'Queue');
  button.type = 'button';
  button.addEventListener('click', async () => {
    button.disabled = true;
    button.textContent = 'Queued\u2026';
    const outcome = await queueSentinelStream(stream, tab);
    button.textContent = queueOutcomeLabel(outcome);
    if (outcome && outcome.id) {
      await refreshDownloads();
    }
  });
  actions.appendChild(button);
  entry.appendChild(actions);
  return entry;
}

// Smart naming with zero input: the page title rides as the shared fallback
// name and the tab URL as the referer, so the file lands named like the page
// it came from and the hub's fetch carries the page's own session. Both feed
// the existing media-naming module and hubEnqueue's namingHint/referer — the
// sentinel panel adds no naming logic of its own.
async function queueSentinelStream(stream, tab) {
  const title = currentPageTitle || (tab && tab.title) || null;
  const response = await chrome.runtime.sendMessage({
    action: 'download',
    downloadOptions: {
      url: stream.url,
      // No per-item title: the page title is the name, and the id suffix
      // keeps two streams of one page apart (same rule as queueItem).
      title: null,
      sharedFallbackTitle: title,
      pageUrl: (tab && tab.url) || stream.pageUrl || null,
      kind: 'video',
      // Network-observed, not read from the page DOM: the junk-name filters
      // for page furniture do not apply.
      scan: false,
      uniqueSuffix: true
    }
  }).catch(() => null);
  return {
    id: (response && response.downloadId) || null,
    deduped: (response && response.deduped) || null,
    junk: (response && response.junk) || null,
    signatureExpired: (response && response.signatureExpired) === true
  };
}

async function refreshSentinelStreams() {
  const list = document.getElementById('sentinelList');
  const section = document.getElementById('sentinelSection');
  const count = document.getElementById('sentinelCount');
  if (!list || !section) {
    return;
  }
  let tab = null;
  try {
    tab = await activePageTab();
  } catch (error) {
    return;
  }
  if (!tab || tab.id === undefined || tab.id === null) {
    section.hidden = true;
    return;
  }
  let response = null;
  try {
    response = await chrome.runtime.sendMessage({ action: 'getSentinelStreams', tabId: tab.id });
  } catch (error) {
    // A dead worker is the failure worth keeping quiet about here: the panel
    // keeps its last painted list rather than flashing an error at a popup
    // that is only trying to show what was already detected.
    return;
  }
  const streams = (response && Array.isArray(response.streams)) ? response.streams : [];
  if (streams.length === 0) {
    // One voice for "nothing here": the Detected section's own empty state.
    // The sentinel hides instead of stacking a second, near-identical message
    // ~90px below it; a stream arriving re-shows the panel.
    section.hidden = true;
    list.innerHTML = '';
    if (count) {
      count.textContent = '';
    }
    return;
  }
  section.hidden = false;
  if (count) {
    count.textContent = String(streams.length);
  }
  list.innerHTML = '';
  streams.forEach((stream) => {
    list.appendChild(createSentinelEntry(stream, tab));
  });
}

let downloadFilter = 'all';
let downloadListLimit = 8;

const DOWNLOAD_FILTERS = {
  all: () => true,
  active: d => d.status === 'downloading' || d.status === 'pending' || d.status === 'paused' || d.status === 'awaiting-session' || d.status === 'awaiting-browser' || d.status === 'hub-queued' || d.status === 'queued',
  done: d => d.status === 'complete' || d.status === 'complete-no-path',
  failed: d => d.status === 'failed' || d.status === 'cancelled'
};

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) {
    return '';
  }
  if (n >= 1024 * 1024 * 1024) {
    return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }
  if (n >= 1024 * 1024) {
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.round(n / 1024)} KB`;
}

// "downloading · 45% · 12.3 MB · 2.1 MB/s" — the active row answers size,
// progress and speed at a glance; missing fields simply drop out.
function activeStatusText(download, progress, isYtDlp) {
  const bits = [download.status === 'pending' ? 'queued' : 'downloading', `${progress}%`];
  if (isYtDlp) {
    bits.push('yt-dlp');
  }
  const size = formatBytes(download.totalSize);
  if (size) {
    bits.push(size);
  }
  const speed = formatBytes(download.speed);
  if (speed) {
    bits.push(`${speed}/s`);
  }
  return bits.join(' · ');
}

// Ticks arrive far faster than anyone can read them: a 50 MB body streamed in 8 KB
// reads is thousands of messages per second. They merge per row and paint once per
// 100 ms, so the bar animates without the popup thrashing the DOM.
const tickStates = new Map();
const dirtyTicks = new Set();
const byteSamples = new Map();
let tickFrame = 0;
let tickMaxProgress = 0;
let lastTickRefresh = 0;

// A tick carries only what changed, so a worker label must not wipe the byte counts
// an earlier tick reported, or the other way round.
function mergeTick(prev, msg) {
  const state = Object.assign({}, prev);
  const prevPct = Math.max(0, Number(prev && prev.progress) || 0);
  // A queued batch re-announces its rows at 0% right before the next video starts.
  // Carrying the previous video's byte counts and speed onto that fresh row would
  // read as "the new video is already half downloaded", so a reset drops them.
  const reset = msg && msg.progress !== undefined && msg.progress <= 0 && prevPct > 0;
  if (reset) {
    state.bytesDone = undefined;
    state.totalBytes = undefined;
    state.speed = undefined;
    state.eta = undefined;
  }
  for (const key of ['progress', 'bytesDone', 'totalBytes', 'speed', 'eta', 'label']) {
    if (msg[key] !== undefined && msg[key] !== null) {
      state[key] = msg[key];
    }
  }
  return state;
}

// yt-dlp hands over its own speed and ETA strings; the built-in engine hands over
// bytes, and the popup works the rate out of two samples itself.
function formatTick(state, lane) {
  const pct = Math.max(0, Math.min(100, Number(state.progress) || 0));
  // RT-HUBTICKROW: this said "downloading" wherever a tick landed. On a row parked at the hub
  // it overwrote "Queued on the hub" with a word naming the wrong lane — the worker is not
  // pulling those bytes, the hub is — and the two lanes have different faults (a hub row dies
  // on a signed URL or a closed hub; a worker row dies on the page's session).
  const verb = pct >= 100 ? 'saving' : (lane === 'hub' ? 'hub' : 'downloading');
  const bits = [verb, `${pct.toFixed(1)}%`];
  const done = formatBytes(state.bytesDone);
  const total = formatBytes(state.totalBytes);
  if (done && total) {
    bits.push(`${done} / ${total}`);
  } else if (done) {
    bits.push(done);
  }
  const rate = typeof state.speed === 'number' && state.speed > 0
    ? `${formatBytes(state.speed)}/s`
    : (typeof state.speed === 'string' && state.speed ? state.speed : '');
  if (rate) {
    bits.push(rate);
  }
  if (state.eta) {
    bits.push(`${state.eta} left`);
  }
  return bits.join(' · ');
}

// Two samples are enough for a rate the user can sanity-check, and a download
// that stalled shows it quickly rather than keeping the last speed on screen.
function ratePerSecond(prevBytes, prevAt, bytes, at) {
  const dt = at - prevAt;
  if (dt < 250) {
    return 0;
  }
  return Math.max(0, (bytes - prevBytes) / (dt / 1000));
}

function applyTickRow(downloadId, state) {
  if (!downloadList || !state) {
    return false;
  }
  // CSS.escape: a quote in a download id would otherwise end the attribute
  // selector early and throw a DOMException inside the tick flush.
  const item = downloadList.querySelector(`.download-item[data-id="${CSS.escape(String(downloadId))}"]`);
  if (!item) {
    return false;
  }
  const nameEl = item.querySelector('.download-filename');
  if (nameEl && state.label) {
    nameEl.textContent = state.label;
  }
  const pct = Math.max(0, Math.min(100, Number(state.progress) || 0));
  const bar = item.querySelector('.download-progress-bar');
  if (bar) {
    bar.style.width = `${pct.toFixed(1)}%`;
  }
  const statusLabel = item.querySelector('.download-status');
  if (statusLabel) {
    statusLabel.textContent = formatTick(state, item.dataset.lane);
  }
  if (/\b(downloading|pending)\b/.test(item.className || '')) {
    tickMaxProgress = Math.max(tickMaxProgress, pct);
  }
  return true;
}

function flushTicks() {
  tickFrame = 0;
  if (!downloadList) {
    dirtyTicks.clear();
    return;
  }
  tickMaxProgress = 0;
  let missing = false;
  for (const downloadId of dirtyTicks) {
    if (!applyTickRow(downloadId, tickStates.get(downloadId))) {
      missing = true;
    }
  }
  dirtyTicks.clear();
  if (missing) {
    // The row is not on screen at all — a queue start whose first paint has not
    // arrived yet. Refresh, but at most once a second.
    const now = Date.now();
    if (now - lastTickRefresh > 1000) {
      lastTickRefresh = now;
      refreshDownloads();
    }
    return;
  }
  const active = lastStatusCounts
    ? (lastStatusCounts.downloading || 0) + (lastStatusCounts.pending || 0)
    : 0;
  if (active > 0) {
    updateStatusIndicator('running',
      `Active - ${active} downloading${tickMaxProgress > 0 ? ` · ${tickMaxProgress.toFixed(1)}%` : ''}`);
  }
}

function scheduleTicks() {
  if (tickFrame) {
    return;
  }
  tickFrame = setTimeout(flushTicks, 100);
}

function renderDownloads(downloads) {
  lastDownloads = downloads || [];
  const list = lastDownloads.filter(DOWNLOAD_FILTERS[downloadFilter] || DOWNLOAD_FILTERS.all);

  // A refresh redraws rows from the worker's copy of the progress, which trails
  // the byte stream, so the newest ticks are queued to paint over them.
  for (const downloadId of tickStates.keys()) {
    dirtyTicks.add(downloadId);
  }
  scheduleTicks();

  // Take over the existing rows by id so unchanged rows survive a refresh:
  // their hover, focus and scroll position are not reset by progress ticks.
  const existing = new Map();
  for (const node of downloadList.querySelectorAll('.download-item[data-id]')) {
    existing.set(node.dataset.id, node);
  }
  downloadList.innerHTML = '';

  const appendRow = (download) => {
    let row = existing.get(download.id);
    if (row && row.dataset.sig === rowSignature(download)) {
      existing.delete(download.id);
    } else if (row) {
      updateDownloadRow(row, download);
      row.dataset.sig = rowSignature(download);
      existing.delete(download.id);
    } else {
      row = renderDownloadRow(download);
    }
    downloadList.appendChild(row);
  };

  const all = lastDownloads;
  // The tiles answer "what is the queue doing", so they come from the worker's totals
  // when it sends them. The display list is capped at 8 finished rows, so counting rows
  // understated finished work and left `skipped` - content already in the library by
  // hash - out of every tile, which is how 21 waved-off items showed as "0 failed".
  const counts = lastStatusCounts || all.reduce((tally, download) => {
    tally[download.status] = (tally[download.status] || 0) + 1;
    return tally;
  }, {});
  const active = (counts.downloading || 0) + (counts.pending || 0) + (counts['awaiting-browser'] || 0);
  const failed = (counts.failed || 0) + (counts.cancelled || 0);
  const done = (counts.complete || 0) + (counts['complete-no-path'] || 0);
  const dupes = counts.skipped || 0;
  // RT-QUEUEDTALLY: two statuses belonged to no tile and no header branch. `hub-queued`
  // is the hub's own queue — with the hub on it was every handed-off row, so the header
  // read "Idle - 6 finished" while 149 URLs waited and no tile counted them; `paused`
  // rows disappeared the same way the waved-off dupes used to.
  const queued = (counts['hub-queued'] || 0) + (counts.queued || 0);
  const paused = (counts.paused || 0) + (counts['awaiting-session'] || 0);

  // The header is derived from the list, not from whichever event fired last, so
  // a single failure no longer pins it at "Error" for the rest of the session.
  if (active > 0) {
    const awaitingBrowser = counts['awaiting-browser'] || 0;
    const head = awaitingBrowser > 0
      ? `Active - ${active - awaitingBrowser} downloading, ${awaitingBrowser} awaiting browser`
      : `Active - ${active} downloading`;
    updateStatusIndicator('running', head + (queued > 0 ? ` · ${queued} queued` : ''));
  } else if (queued > 0) {
    // Nothing local is moving but the hub holds work: that is a queue, not an idle
    // list, and reading it as "Idle" is what sent the operator hunting for a dead hub.
    updateStatusIndicator('running',
      `Hub queue - ${queued} waiting${failed > 0 ? ` · ${failed} failed` : ''}`);
  } else if (failed > 0) {
    updateStatusIndicator('failed', `Idle - ${failed} failed`);
  } else {
    // Nothing running and nothing failed used to read as "Active" with 0 active
    // downloads. Say what is actually true and show where the rest went.
    updateStatusIndicator('completed', `Idle - ${done} finished${dupes > 0 ? `, ${dupes} already in library` : ''}${libraryTarget ? ` -> ${libraryTarget}` : ''}`);
  }

  renderSummary({ active, done, failed, dupes, queued, paused });

  if (list.length === 0) {
    downloadList.appendChild(renderEmptyState(downloadFilter));
    return;
  }

  if (downloadFilter !== 'all') {
    const shown = list.slice(0, downloadListLimit);
    for (const download of shown) {
      appendRow(download);
    }
    if (list.length > shown.length) {
      const more = el('button', 'text-action show-more',
        `Show ${Math.min(8, list.length - shown.length)} more (${list.length - shown.length} remaining)`);
      more.type = 'button';
      more.addEventListener('click', () => {
        downloadListLimit += 8;
        renderDownloads(lastDownloads);
      });
      downloadList.appendChild(more);
    }
    attachDownloadButtonListeners();
    return;
  }

  const finished = list.filter(d => ['complete', 'complete-no-path', 'failed', 'cancelled', 'skipped'].includes(d.status));
  // RT-GROUPTALLY. One denominator was used for both groups — `finished.length` — so the
  // In progress group compared its own row count against the FINISHED total and printed
  // a subtraction nobody could do: with the hub on, 149 hub-queued rows and 6 finished
  // ones rendered "In progress (149 of 6)" over a list of 149 rows, because this branch
  // also capped only the finished group. Each group now carries its own total and its own
  // cap, and the shared limit is one number on purpose (documented at the click handler)
  // so a single Show-more gesture cannot leave one group at 8 and the other at 24.
  // RT-HANDOFFROW: `queued` is a second parked status, not a synonym the worker forgot
  // to rename. background.js:6858 stamps it when the hub takes a stream units disk-direct
  // (Parity plan Phase 3), after the worker's staged chunks are deleted. It belonged to
  // neither group, so the default view dropped the row entirely, no tile counted it, and
  // the filtered view printed the internal string. Same class as RT-QUEUEDTALLY's
  // hub-queued and the waved-off dupes.
  const inProgress = list.filter(d => d.status === 'downloading' || d.status === 'pending' || d.status === 'paused' || d.status === 'awaiting-session' || d.status === 'awaiting-browser' || d.status === 'hub-queued' || d.status === 'queued');
  const groups = [
    { title: 'In progress', all: inProgress },
    { title: 'Recently finished', all: finished }
  ];

  for (const group of groups) {
    if (group.all.length === 0) {
      continue;
    }
    const shown = group.all.slice(0, downloadListLimit);
    downloadList.appendChild(el('div', 'download-group-title',
      `${group.title} (${shown.length === group.all.length ? group.all.length : `${shown.length} of ${group.all.length}`})`));
    for (const download of shown) {
      appendRow(download);
    }
    if (group.all.length > shown.length) {
      const remaining = group.all.length - shown.length;
      const more = el('button', 'text-action show-more',
        `Show ${Math.min(8, remaining)} more ${group.title.toLowerCase()} (${remaining} remaining)`);
      more.type = 'button';
      more.addEventListener('click', () => {
        // One counter for both groups: it is reset to 8 with the rest of the view at the
        // top of the refresh (popup.js:1591), and two counters would let one group scroll
        // away under the other's button.
        downloadListLimit += 8;
        renderDownloads(lastDownloads);
      });
      downloadList.appendChild(more);
    }
  }

  // Rows parked on the hub whose settle could not be confirmed say why, instead of
  // sitting at "Queued on download hub..." with no explanation.
  // RT-PARKEDNOTE: two ways this note went silent on the rows that need it most.
  // (1) A hub-handoff row parks as `queued` + hubHandoffItem (background.js:6858), not
  // `hub-queued`, so a store of nothing but handoff rows matched zero parked rows and
  // the note never rendered — while reconcileHubRows had just reported
  // {checked: 149, settled: 0, reason: 'hub-unreachable'} for those exact rows.
  // (2) The count came from lastDownloads, which is capped at 8 finished rows, so the
  // line could only ever claim "8 row(s) still parked". The worker counts the whole
  // store, so its `checked` is the honest number and the visible list is the fallback.
  const parked = lastDownloads.filter(d =>
    d.status === 'hub-queued' || (d.status === 'queued' && d.hubHandoffItem));
  const parkedCount = (lastHubReconcile && typeof lastHubReconcile.checked === 'number'
    && lastHubReconcile.checked > 0) ? lastHubReconcile.checked : parked.length;
  if (parkedCount > 0 && lastHubReconcile && lastHubReconcile.reason) {
    const reason = lastHubReconcile.reason;
    const line = el('div', 'hub-reconcile-note');
    line.textContent = reason === 'hub-unreachable'
      ? `Hub unreachable — ${parkedCount} row(s) still parked. Check the hub (tray/log) or cancel them here.`
      : reason === 'hub-off'
        ? `Hub is off — ${parkedCount} row(s) parked. Turn the hub back on in options, or cancel them here.`
        : `Hub could not settle ${parkedCount} parked row(s) (${reason}).`;
    downloadList.appendChild(line);
  }

  // Rows are rebuilt on every render, so their listeners are re-attached here.
  attachDownloadButtonListeners();
}

// A one-line tally so the popup answers "what is going on" before you read any row.
function renderSummary({ active, done, failed, dupes = 0, queued = 0, paused = 0 }) {
  const bar = document.getElementById('downloadSummary');
  if (!bar) {
    return;
  }
  bar.innerHTML = '';
  const parts = [
    { label: 'active', value: active, tone: active > 0 ? 'busy' : 'idle' },
    { label: 'finished', value: done, tone: 'ok' },
    { label: 'failed', value: failed, tone: failed > 0 ? 'bad' : 'idle' }
  ];
  // Duplicate-content rows were counted in no tile, so a run that waved off 21 items
  // showed "0 failed" next to a detection count of 24. Only shown when non-zero so
  // the common case stays three chips.
  if (dupes > 0) {
    parts.push({ label: 'dupes', value: dupes, tone: 'ok' });
  }
  // RT-QUEUEDTALLY: the hub queue is the largest bucket on a hub run and had no tile at
  // all, so "0 active" read as "nothing left to do" while every URL still waited. The
  // chip is dim rather than green: the hub holds these, and the hub being off parks them
  // just as happily as it drains them.
  if (queued > 0) {
    parts.push({
      label: 'queued',
      value: queued,
      tone: 'idle',
      title: 'On the download hub’s queue — the hub opens them a few at a time.'
    });
  }
  if (paused > 0) {
    parts.push({ label: 'paused', value: paused, tone: 'idle', title: 'Paused, or waiting for a session.' });
  }
  for (const part of parts) {
    const chip = el('span', `summary-chip ${part.tone}`);
    chip.appendChild(el('strong', null, String(part.value)));
    chip.appendChild(document.createTextNode(' ' + part.label));
    if (part.title) {
      chip.title = part.title;
    }
    bar.appendChild(chip);
  }
}

// Empty states should say what to do next, not just that nothing is here.
function renderEmptyState(filter) {
  const wrap = el('div', 'empty-state');
  if (filter && filter !== 'all') {
    wrap.appendChild(el('div', 'empty-title', `Nothing ${filter}`));
    wrap.appendChild(el('p', 'no-downloads', 'Switch filter above, or queue something new.'));
    return wrap;
  }
  wrap.appendChild(el('div', 'empty-title', 'No downloads yet'));
  wrap.appendChild(el('p', 'no-downloads',
    'Open a page with media, then press Download. If a player streams through blob/MSE so detection cannot see the file, switch the type to Video: yt-dlp finds it.'));
  return wrap;
}

// Scraped metadata (site, tags) shown under the filename so a finished row
// says what the file is, not just where it came from.
function buildMetaLine(download) {
  const bits = [];
  if (download.origin === 'chased' || download.chaseDepth > 0) bits.push('chased');
  if (download.quality) bits.push(download.quality);
  if (download.site) {
    bits.push(download.site);
  }
  if (Array.isArray(download.tags) && download.tags.length > 0) {
    bits.push(download.tags.slice(0, 3).join(', '));
  }
  if (Array.isArray(download.sourceTabIds) && download.sourceTabIds.length > 1) {
    bits.push(`${download.sourceTabIds.length} source tabs`);
  }
  if (bits.length === 0) {
    return null;
  }
  const line = el('div', 'download-meta', bits.join(' · '));
  const titles = [];
  if (Array.isArray(download.tags) && download.tags.length > 3) titles.push(download.tags.join(', '));
  if (Array.isArray(download.sourceTabs)) {
    titles.push(download.sourceTabs.map(source => source.pageUrl).filter(Boolean).join('\n'));
  }
  if (titles.length > 0) line.title = titles.filter(Boolean).join('\n');
  return line;
}

// The awaiting-session row's hint names the site the session is missing for;
// a bare "retrying when the jar is captured" told the person nothing about the
// way out. The 2026-12-09 boyfriendtv park left fifteen rows at 0% with no
// named outcome — this is the row telling its half of the story.
function sessionHostOf(url) {
  try {
    return hostFromUrl(url);
  } catch {
    return '';
  }
}

function downloadStatusReason(download) {
  const dropClass = download.dropClass || download.reason;
  if (dropClass === DROP_CLASSES.CHASE_LOAD_FAILED) return ' — chase load failed; Retry chase reopens the detail page';
  if (dropClass === DROP_CLASSES.CHASE_NO_VIDEO_FOUND) return ' — no full video found; Retry chase harvests the detail page again';
  if (dropClass === DROP_CLASSES.CHASE_BUDGET_EXCEEDED) return ' — chase budget exceeded; raise Chase Links per Tab in Settings';
  if (dropClass === DROP_CLASSES.QUALITY_DOWNGRADE || dropClass === DROP_CLASSES.QUALITY_UPGRADE) {
    const event = download.lastQualityEvent;
    return event ? ` — ${dropClass}: ${event.from} → ${event.to}` : ` — ${dropClass}`;
  }
  if (download.receiptUnverified) return ' — existing receipt is unverified; Retry saves a fresh copy';
  if (download.warning) return ` — ${download.warning}`;
  if (['failed', 'awaiting-browser', 'complete-no-path'].includes(download.status) && download.errorMessage) {
    return ` — ${download.errorMessage}`;
  }
  if (download.status === 'awaiting-session') {
    return ` — session not live; sign in to ${sessionHostOf(download.url) || 'the site'} in this browser and the download starts on its own`;
  }
  return '';
}

// The row's frame: the sniffer's poster or the listing thumbnail that travels
// with the record (background.js hands both to the row). M-66: http(s) only —
// a page-controlled scheme (data:, file:, javascript:) is not fetched from the
// extension origin. A row without a frame gets the same kind glyph the
// detected list uses, so "no frame" reads as no frame, not as a broken image.
function downloadThumbGlyph(download) {
  const kind = String((download && download.kind) || '').toLowerCase();
  if (kind === 'audio') return '♪';
  if (kind === 'image' || kind === 'gif') return '▦';
  const name = String((download && download.filename) || (download && download.url) || '');
  if (/\.(mp3|m4a|aac|ogg|opus|flac|wav)([?#]|$)/i.test(name)) return '♪';
  if (/\.(jpe?g|png|webp|avif|bmp)([?#]|$)/i.test(name)) return '▦';
  return '▶';
}

function buildDownloadThumb(download) {
  const src = download && download.thumbnail ? String(download.thumbnail) : '';
  if (src && /^https?:\/\//i.test(src)) {
    const img = document.createElement('img');
    img.className = 'download-item-thumb';
    img.src = src;
    img.alt = '';
    img.loading = 'lazy';
    return img;
  }
  const placeholder = el('span', 'download-item-thumb download-item-thumb-empty', downloadThumbGlyph(download));
  if (typeof placeholder.setAttribute === 'function') {
    placeholder.setAttribute('aria-hidden', 'true');
  } else {
    // Test DOMs carry no attribute surface; the flag still rides the node so
    // the row's semantics do not depend on the engine.
    placeholder.ariaHidden = 'true';
  }
  return placeholder;
}

function renderDownloadRow(download) {
  const item = document.createElement('div');
  item.dataset.id = download.id;
  updateDownloadRow(item, download);
  item.dataset.sig = rowSignature(download);
  return item;
}

// Cheap fingerprint of everything a rendered row shows. Rows whose fingerprint
// has not changed are reused untouched, so progress ticks keep hover state,
// focus, and scroll steady.
// A pipe acquisition is fetched and keyed by widepipe, not by the browser
// engine; mark it so the two provenances are never mistaken for each other.
function displayFilename(download) {
  const name = download.filename || 'Unknown file';
  return download.source === 'widepipe' ? `⛓ ${name}` : name;
}

function rowSignature(download) {
  return [
    download.status,
    download.progress,
    download.downloadedChunks,
    download.totalChunks,
    download.speed,
    download.savedPath,
    download.errorMessage,
    download.warning,
    download.receiptUnverified,
    download.direct,
    download.filename,
    download.origin,
    download.chaseDepth,
    download.dropClass,
    download.quality,
    download.lastQualityEvent && download.lastQualityEvent.at
  ].join('|');
}

function updateDownloadRow(item, download) {
  item.className = `download-item ${download.status}`;
  item.innerHTML = '';
  // RT-HUBTICKROW: which lane is pulling the bytes decides how a live tick must read, and the
  // tick flush only has the element to ask — it does not re-read the record. Marked here, at the
  // one place that knows the record.
  const hubServed = download.status === 'hub-queued' || download.status === 'queued'
    || Boolean(download.hubJobId) || Boolean(download.hubHandoffItem);
  item.dataset.lane = hubServed ? 'hub' : 'worker';
  const isYtDlp = download.viaYtDlp === true || !!download.jobId;
  const progress = isYtDlp
    ? Math.round(download.progress || 0)
    : (download.totalChunks > 0
      ? Math.round((download.downloadedChunks || 0) / download.totalChunks * 100)
      : 0);

  if (download.status === 'downloading' || download.status === 'pending' || download.status === 'hub-queued') {
      const info = el('div', 'download-item-info');
      info.appendChild(el('div', 'download-filename', displayFilename(download)));
      const metaLine = buildMetaLine(download);
      if (metaLine) {
        info.appendChild(metaLine);
      }
      info.appendChild(el('div', 'download-status status-downloading',
        download.status === 'hub-queued'
          ? 'Queued on download hub...'
          : activeStatusText(download, progress, isYtDlp)));

      const progressWrap = el('div', 'download-progress');
      const bar = el('div', 'download-progress-bar');
      bar.style.width = `${progress}%`;
      progressWrap.appendChild(bar);
      info.appendChild(progressWrap);
      item.prepend(el('span', 'status-dot'));
      item.appendChild(buildDownloadThumb(download));
      item.appendChild(info);

      const actions = el('div', 'download-actions');
      if (isYtDlp) {
        const stop = el('button', 'action-btn cancel-btn', 'Stop');
        stop.dataset.action = 'stopYtDlp';
        stop.dataset.jobid = download.jobId || '';
        stop.dataset.downloadid = download.id || '';
        actions.appendChild(stop);
      } else {
        const pause = el('button', 'action-btn pause-btn', 'Pause');
        pause.dataset.action = 'pause';
        pause.dataset.id = download.id;
        actions.appendChild(pause);

        const cancel = el('button', 'action-btn cancel-btn', 'Cancel');
        cancel.dataset.action = 'cancel';
        cancel.dataset.id = download.id;
        actions.appendChild(cancel);
      }
      item.appendChild(actions);
    } else {
      const statusLabel = {
        complete: 'Complete',
        'complete-no-path': 'Complete — path unavailable',
        paused: 'Paused',
        'awaiting-session': 'Awaiting session',
        'awaiting-browser': 'Awaiting browser',
        failed: 'Failed',
        cancelled: 'Cancelled',
        // RT-HANDOFFROW: these two printed their internal string. `queued` is the
        // hub-handoff re-queue (background.js:6858, chunks deleted and the hub serves
        // the units); `skipped` is a content-hash dupe waved off by the dedupe pass
        // (background.js:6571). The tiles already call them "queued" and "dupes", so the
        // row now says the same thing in words instead of kebab-case.
        queued: 'Queued on the hub',
        skipped: 'Already in library'
      }[download.status] || download.status;
      const dropClass = download.dropClass || download.reason;
      let statusText = statusLabel;
      if (dropClass === DROP_CLASSES.CHASE_BUDGET_EXCEEDED) statusText = 'Chase budget exceeded';
      else if (dropClass === DROP_CLASSES.PREVIEW_SUPERSEDED) statusText = 'Preview superseded';
      else if (dropClass === DROP_CLASSES.QUALITY_DOWNGRADE) statusText = 'Quality downgrade';
      else if (dropClass === DROP_CLASSES.QUALITY_UPGRADE) statusText = 'Quality upgrade';
      // A bare "Error" in the header says something broke but not what, so the
      // reason travels with the row that failed.
      const reason = downloadStatusReason(download);

      const info = el('div', 'download-item-info');
      const nameLine = el('div', 'download-filename', displayFilename(download));
      if (download.savedPath) {
        nameLine.title = download.savedPath;
      }
      info.appendChild(nameLine);
      const metaLine = buildMetaLine(download);
      if (metaLine) {
        info.appendChild(metaLine);
      }
      info.appendChild(el('div', `download-status status-${download.status}`,
        `${statusText}${reason}`));

      // RT-HUBTICKROW: a hub-handoff row is live work — the hub is pulling bytes right now — but
      // this branch built no progress bar, so applyTick (which paints .download-progress-bar on
      // every tick) found no bar node and updated only the words. A handoff row therefore read
      // "Queued on the hub" at 0% and then jumped straight to complete with no movement in
      // between. The bar is seeded from download.progress so a re-render keeps its position.
      if (download.status === 'queued' || download.status === 'awaiting-session') {
        const barPct = Math.max(0, Math.min(100, Number(download.progress) || 0));
        const progressWrap = el('div', 'download-progress');
        const bar = el('div', 'download-progress-bar');
        bar.style.width = `${barPct}%`;
        progressWrap.appendChild(bar);
        info.appendChild(progressWrap);
      }

      // Provenance: a file fetched off the operator's own IP must not look like
      // one that came through Tor. The matched line explains why, on hover.
      if (download.direct) {
        const provenance = el('div', 'download-status status-direct',
          'Fetched direct — Tor exit refused');
        if (download.directMatched) {
          provenance.title = download.directMatched;
        }
        info.appendChild(provenance);
      }

      // Where it actually landed. Without this there is no way to find a finished
      // download, since the extension never used to record the location.
      if (download.savedPath) {
        const dir = download.savedPath.replace(/[\\/][^\\/]*$/, '');
        const pathLine = el('div', 'download-path', dir || download.savedPath);
        pathLine.title = download.savedPath;
        info.appendChild(pathLine);
      }
      item.prepend(el('span', 'status-dot'));
      item.appendChild(buildDownloadThumb(download));
      item.appendChild(info);

      const actions = el('div', 'download-actions');
      const chaseDeadEnd = (download.origin === 'chased' || download.chaseDepth > 0) &&
        [DROP_CLASSES.CHASE_LOAD_FAILED, DROP_CLASSES.CHASE_NO_VIDEO_FOUND].includes(dropClass);
      if (chaseDeadEnd) {
        const retryChase = el('button', 'action-btn retry-btn', 'Retry chase');
        retryChase.dataset.action = 'retryChase';
        retryChase.dataset.id = download.id;
        retryChase.title = 'Open the detail page, run the full harvest and select the best full video again';
        actions.appendChild(retryChase);
        const openLink = el('button', 'action-btn clear-btn', 'Open link');
        openLink.dataset.action = 'openLink';
        openLink.dataset.url = download.chaseUrl || download.url;
        openLink.title = download.chaseUrl || download.url;
        actions.appendChild(openLink);
      }
      if (download.status === 'paused' || download.status === 'awaiting-session') {
        const resume = el('button', 'action-btn resume-btn', 'Resume');
        resume.dataset.action = 'resume';
        resume.dataset.id = download.id;
        actions.appendChild(resume);
      }
      if (!chaseDeadEnd && (download.status === 'failed' || download.status === 'cancelled' || download.receiptUnverified)) {
        const retry = el('button', 'action-btn retry-btn', 'Retry');
        retry.dataset.action = 'retry';
        retry.dataset.id = download.id;
        retry.title = 'Queue this URL again';
        actions.appendChild(retry);
        // Same URL, but the task spends the page's own session first: the
        // history tap, the HTML sweep and a fresh cookie read. Use it when the
        // plain fetch was refused by a hotlink or login gate.
        const bypass = el('button', 'action-btn retry-btn bypass-btn', 'Bypass');
        bypass.dataset.action = 'bypass';
        bypass.dataset.id = download.id;
        bypass.title = 'Fetch again through the page’s own session (cookies, Referer, history)';
        actions.appendChild(bypass);
      }
      if (download.status === 'complete' && download.savedPath) {
        const open = el('button', 'action-btn clear-btn', 'Open');
        open.dataset.action = 'open';
        open.dataset.id = download.id;
        open.title = download.savedPath;
        actions.appendChild(open);
        // The directory the file landed in: Open shows the file, this shows
        // where it lives. The host does the opening — the extension has no
        // file-manager API.
        const dir = download.savedPath.replace(/[\\/][^\\/]*$/, '');
        const folder = el('button', 'action-btn clear-btn', 'Folder');
        folder.dataset.action = 'openFolder';
        folder.dataset.id = download.id;
        folder.dataset.dir = dir || download.savedPath;
        folder.title = dir || download.savedPath;
        actions.appendChild(folder);
      }
      // RT-PARKEDNOTE: the row's last button is the same 'cancel' action for every
      // terminal status, but it is not the same verb. On a finished row it removes a
      // record ("Delete"). On a hub-handoff row the download is still live and parked
      // on the hub, so clicking it stops a running pull — "Delete" reads as though the
      // file will be thrown away, which it is not (nothing has landed yet).
      const stillLive = download.status === 'queued' || download.status === 'awaiting-session';
      const del = el('button', 'action-btn clear-btn', stillLive ? 'Cancel' : 'Delete');
      del.dataset.action = 'cancel';
      del.dataset.id = download.id;
      del.title = stillLive ? 'Cancel this download on the hub' : 'Remove this row';
      actions.appendChild(del);
      item.appendChild(actions);
    }

  return item;
}

// Builds an element with its class and text set as properties. Row content includes
// filenames and yt-dlp error strings, so it is assigned as text rather than parsed as
// HTML - that removes the injection surface instead of relying on escaping.
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined && text !== null) {
    node.textContent = text;
  }
  return node;
}

function attachDownloadButtonListeners() {
  downloadList.querySelectorAll('.action-btn').forEach(button => {
    // Rows survive refreshes unchanged now, so wiring must not stack a second
    // listener on a button that already has one.
    if (button.dataset.wired === 'true') {
      return;
    }
    button.dataset.wired = 'true';
    button.addEventListener('click', async () => {
      // Stopping a yt-dlp job is not a chunk-engine action, so it is routed to
      // the native host separately rather than through handleDownloadAction.
      if (button.dataset.action === 'stopYtDlp') {
        try {
          if (button.dataset.jobid) {
            await chrome.runtime.sendMessage({
              action: 'cancelYtDlp',
              jobId: button.dataset.jobid,
              downloadId: button.dataset.downloadid || null
            });
            showStatus('Stopping the yt-dlp download...');
          } else if (button.dataset.downloadid) {
            // Stranded row from a closed tab: there is no job left to kill, so
            // cancel the record directly — Clear Completed cannot see it while
            // it still shows as downloading.
            await chrome.runtime.sendMessage({
              action: 'cancelDownload',
              downloadId: button.dataset.downloadid
            });
            showStatus('Cleared the stuck download row');
          }
        } catch (error) {
          showStatus(`Could not stop the download: ${error.message}`);
        }
        await refreshDownloads();
        return;
      }

      if (button.dataset.action === 'open') {
        // A worker that died between the render and the click rejects the message;
        // without a catch here that became a silent no-op with no row to explain it.
        const response = await chrome.runtime.sendMessage({
          action: 'openDownload',
          downloadId: button.dataset.id
        }).catch((error) => ({ success: false, error: error.message }));
        if (response && !response.success) {
          showStatus(response.error || 'Could not open the file');
        }
        return;
      }

      if (button.dataset.action === 'openFolder') {
        const response = await chrome.runtime.sendMessage({
          action: 'openFolderNative',
          path: button.dataset.dir
        }).catch((error) => ({ success: false, error: error.message }));
        if (response && !response.success) {
          showStatus(response.error || 'Could not open the folder');
        }
        return;
      }

      if (button.dataset.action === 'openLink') {
        try {
          await chrome.tabs.create({ url: button.dataset.url, active: true });
        } catch (error) {
          showStatus(`Could not open the chase link: ${error.message}`, true);
        }
        return;
      }

      if (button.dataset.action === 'retryChase') {
        button.disabled = true;
        const response = await chrome.runtime.sendMessage({
          action: 'retryChase',
          downloadId: button.dataset.id
        }).catch((error) => ({ success: false, error: error.message }));
        showStatus(response && response.success
          ? 'Retrying chase through the detail page'
          : `Retry chase failed: ${(response && response.error) || 'unknown error'}`);
        await refreshDownloads();
        return;
      }

      if (button.dataset.action === 'retry') {
        button.disabled = true;
        const response = await chrome.runtime.sendMessage({
          action: 'retryDownload',
          downloadId: button.dataset.id
        }).catch((error) => ({ success: false, error: error.message }));
        showStatus(response && response.success
          ? 'Retrying that download'
          : `Retry failed: ${(response && response.error) || 'unknown error'}`);
        await refreshDownloads();
        return;
      }

      if (button.dataset.action === 'bypass') {
        button.disabled = true;
        const response = await chrome.runtime.sendMessage({
          action: 'bypassDownload',
          downloadId: button.dataset.id
        }).catch((error) => ({ success: false, error: error.message }));
        showStatus(response && response.success
          ? 'Bypassing through the page’s own session'
          : `Bypass failed: ${(response && response.error) || 'unknown error'}`);
        await refreshDownloads();
        return;
      }

      const action = button.dataset.action;
      const downloadId = button.dataset.id;
      await handleDownloadAction(action, downloadId);
      await refreshDownloads();
    });
  });
}

async function handleDownloadAction(action, downloadId) {
  const actionMap = {
    pause: 'pauseDownload',
    resume: 'resumeDownload',
    cancel: 'cancelDownload'
  };

  const messageAction = actionMap[action];
  if (!messageAction) {
    return;
  }

  try {
    await chrome.runtime.sendMessage({
      action: messageAction,
      downloadId
    });
  } catch (error) {
    console.error(`Failed to ${action} download:`, error);
  }
}

async function getActiveDownloads() {
  try {
    const response = await chrome.runtime.sendMessage({
      action: 'getActiveDownloads'
    });

    if (response && response.success) {
      return response.downloads;
    }
  } catch (error) {
    console.error('Failed to get downloads:', error);
  }
  return [];
}

// getActiveDownloads answers with the active rows plus the most recent finished
// ones, and both bulk actions used to walk the whole list. Pausing a row that was
// already complete flipped that record to 'paused', and the next Resume re-queued
// it as a fresh download of a file that was already on disk.
async function pauseAllDownloads() {
  const downloads = await getActiveDownloads();
  for (const download of downloads.filter(item =>
    item.status === 'downloading' || item.status === 'pending')) {
    await handleDownloadAction('pause', download.id);
  }
  await refreshDownloads();
}

async function resumeAllDownloads() {
  const downloads = await getActiveDownloads();
  // M-69: the button predicate counts awaiting-session as resumable; the sweep
  // has to agree with it or the label lies.
  for (const download of downloads.filter(item => item.status === 'paused' || item.status === 'awaiting-session')) {
    await handleDownloadAction('resume', download.id);
  }
  await refreshDownloads();
}

async function openOptions() {
  try {
    await chrome.runtime.openOptionsPage();
  } catch (error) {
    console.error('Failed to open options page:', error);
  }
}

function updateStatusIndicator(status, text) {
  if (statusIndicator) {
    statusIndicator.className = `status-indicator ${status}`;
  }
  if (statusText) {
    statusText.textContent = text;
  }
}

chrome.runtime.onMessage.addListener((request) => {
  switch (request.action) {
    case 'chaseProgress': {
      const line = document.getElementById('chaseProgress');
      const rows = request.status && Array.isArray(request.status.progress) && request.status.progress.length > 0
        ? request.status.progress : [request];
      if (line) {
        line.hidden = false;
        line.textContent = rows.map(progress => {
          let host = progress.pageUrl || 'tab';
          try { host = new URL(progress.pageUrl).hostname; } catch (error) { /* keep the raw label */ }
          const drops = Object.entries(progress.drops || {}).map(([reason, count]) => `${reason}: ${count}`).join(' · ');
          return `${host}: chasing ${progress.done}/${progress.total} linked videos · ${progress.chasedYield} full${drops ? ` · ${drops}` : ''}`;
        }).join('\n');
      }
      const countBadge = document.getElementById('detectedCount');
      if (countBadge && Number.isFinite(request.displayCount)) {
        countBadge.textContent = String(request.displayCount);
      }
      const hint = document.getElementById('autoHint');
      if (hint && Number.isFinite(request.displayCount)) {
        hint.textContent = `Full videos obtainable: ${request.displayCount}${request.status && request.status.active ? ' · chase live' : ''}`;
      }
      break;
    }

    case 'chaseComplete':
      refreshDetectedMedia();
      refreshDownloads();
      break;

    case 'crawlCardsProgress':
      showStatus(`Card crawl: ${request.done}/${request.total} done, ${request.queued} queued`);
      break;

    // The worker saw a new stream (or a navigation wiped one): repaint the
    // "Videos on this page" panel while the popup is open.
    case 'sentinelUpdated':
      refreshSentinelStreams();
      break;

    case 'downloadProgress': {
      const state = mergeTick(tickStates.get(request.downloadId), request);
      if (request.bytesDone !== undefined && request.bytesDone !== null) {
        const now = Date.now();
        const sample = byteSamples.get(request.downloadId);
        if (sample) {
          const rate = ratePerSecond(sample.bytes, sample.at, request.bytesDone, now);
          if (rate > 0) {
            state.speed = rate;
          }
        }
        byteSamples.set(request.downloadId, { bytes: request.bytesDone, at: now });
      }
      tickStates.set(request.downloadId, state);
      dirtyTicks.add(request.downloadId);
      scheduleTicks();
      break;
    }

    case 'downloadComplete':
      // The row is finished, so its live tick state is history. Dropping it keeps
      // a stale byte count from repainting over the completed row.
      tickStates.delete(request.downloadId);
      dirtyTicks.delete(request.downloadId);
      byteSamples.delete(request.downloadId);
      updateStatusIndicator('completed', 'Completed');
      refreshDownloads();
      break;

    case 'downloadPending':
      tickStates.delete(request.downloadId);
      dirtyTicks.delete(request.downloadId);
      byteSamples.delete(request.downloadId);
      updateStatusIndicator('running', 'Awaiting browser');
      refreshDownloads();
      break;

    case 'downloadFailed':
      tickStates.delete(request.downloadId);
      dirtyTicks.delete(request.downloadId);
      byteSamples.delete(request.downloadId);
      updateStatusIndicator('failed', 'Error');
      refreshDownloads();
      break;

    case 'downloadSkipped':
      tickStates.delete(request.downloadId);
      dirtyTicks.delete(request.downloadId);
      byteSamples.delete(request.downloadId);
      updateStatusIndicator('completed', request.unverified
        ? 'Duplicate skipped — receipt unverified'
        : request.reason === 'duplicate-content'
        ? 'Duplicate skipped'
        : request.reason === 'image-under-byte-floor'
        ? 'Small image skipped'
        : 'Skipped');
      refreshDownloads();
      break;
  }
});
