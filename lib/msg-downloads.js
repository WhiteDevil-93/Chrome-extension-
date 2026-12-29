// lib/msg-downloads.js -- handleMessage actions for the downloads domain.
//
// the download queue lifecycle: queueing, the yt-dlp lane, pause/resume/cancel/retry, the library view and cleanup actions.
//
// Extracted from the handleMessage switch so the router is a table and each
// domain is require()able in tests. Inlined into background.js between its
// sentinels by scripts/build-background.mjs -- edit here, then rebuild.

// Retry needs the owning tab for an onion page's session. Keep this helper in
// the source module so per-file lint and direct module loads see the same
// declaration that the generated worker bundle receives.
async function tabIdForDownloadRetry(record) {
  const url = record && (record.url || (record.urls && record.urls[0]));
  if (!url) return null;
  if (!isOnionUrl(url)) {
    return Number.isFinite(record.tabId) ? record.tabId : null;
  }
  // A popup retry has no sender.tab. Resolve the live onion page again instead
  // of trusting a stale stored tab ID; the page lane needs its session cookie.
  return await tabIdForPageUrl(record.pageUrl || url).catch(() => null);
}

async function handleMsgDownloadInlineData(request, respond, _sender) {
{
  const mediaInfo = request.mediaInfo || {};
  const url = typeof mediaInfo.url === 'string' ? mediaInfo.url : '';
  const filename = typeof mediaInfo.filename === 'string' ? mediaInfo.filename : '';
  if (!/^data:(?:image|video|audio)\/[a-z0-9][a-z0-9.+-]*;base64,/i.test(url) || url.length < 15000) {
    respond({ success: false, error: 'Not a supported inline media payload' });
    return;
  }
  if (!/^[a-z0-9_-]+\/[a-z0-9_-]+\.[a-z0-9]+$/i.test(filename)) {
    respond({ success: false, error: 'Invalid inline media filename' });
    return;
  }
  const settings = await chrome.storage.local.get('autoDownloadEnabled');
  if (settings.autoDownloadEnabled === false) {
    respond({ success: true, skipped: true });
    return;
  }
  const blob = await (await fetchWithTimeout(url, { timeoutMs: FETCH_CHUNK_TIMEOUT_MS })).blob();
  const hash = await hashBlob(blob);
  const existing = await findContentHash(hash);
  if (existing) {
    respond({
      success: true,
      skipped: true,
      reason: 'duplicate-content',
      savedPath: existing.savedPath,
      unverified: existing.receiptVerified === false
    });
    return;
  }
  // An in-flight twin is not proof the file lands: it may fail after this
  // response said "duplicate". Wait for the twin to settle and re-check the
  // receipt, so a failed first save cannot permanently skip this one.
  while (contentHashesInFlight.has(hash)) {
    const completion = contentHashCompletions.get(hash);
    if (!completion) {
      respond({
        success: true,
        skipped: true,
        reason: 'duplicate-content',
        savedPath: null
      });
      return;
    }
    await completion;
    const landed = await findContentHash(hash);
    if (landed) {
      respond({
        success: true,
        skipped: true,
        reason: 'duplicate-content',
        savedPath: landed.savedPath,
        unverified: landed.receiptVerified === false
      });
      return;
    }
  }
  contentHashesInFlight.add(hash);
  let completeInflight;
  contentHashCompletions.set(hash, new Promise(resolve => { completeInflight = resolve; }));
  try {
    let outputFilename = filename;
    const title = sanitizeFilename(mediaInfo.title || '').replace(/[. ]+$/, '');
    if (title && title !== 'downloaded_media' && !GENERIC_FILENAME_PATTERN.test(title)) {
      const folder = filename.split('/')[0];
      const extension = filename.split('.').pop();
      outputFilename = `${folder}/${title} [${shortUrlHash(url).slice(0, 8)}].${extension}`;
    }
    // data: URLs are not accepted by downloads.download on Firefox;
    // convert to a blob URL so both runtimes can download the file.
    let downloadUrl = url;
    try {
      downloadUrl = URL.createObjectURL(blob);
    } catch (error) {
      console.warn('URL.createObjectURL failed; falling back to data URL:', error.message);
    }
    const headerPairs = await downloadHeaderPairs(url, mediaInfo.pageUrl);
    const headerRuleId = await applyDownloadHeaders(url, headerPairs);
    try {
      if (headerPairs.length > 0) {
        await chrome.downloads.download({
          url: downloadUrl,
          filename: outputFilename,
          saveAs: false,
          headers: headerPairs
        });
      } else {
        await chrome.downloads.download({ url: downloadUrl, filename: outputFilename, saveAs: false });
      }
    } catch (error) {
      // A runtime that rejects the headers member still gets them from the
      // session rule; losing the member must not lose the file.
      await chrome.downloads.download({ url: downloadUrl, filename: outputFilename, saveAs: false });
    }
    // The rule must outlive the call rather than the request: download() returns
    // before Chrome has issued the request, so clearing here could strip the
    // headers before they are ever sent. Session rules expire with the session.
    setTimeout(() => clearDownloadHeaders(headerRuleId), 15000);
    // Revoke the blob URL after a delay to give downloads.download time
    // to start the download.
    if (downloadUrl !== url) {
      setTimeout(() => {
        try { URL.revokeObjectURL(downloadUrl); } catch (error) { /* ignore */ }
      }, 30000);
    }
    // Unverified on purpose: the receipt records the intent, and findHash's
    // streaming host check decides whether those bytes are actually on disk.
    await rememberContentHash(hash, outputFilename, outputFilename, false);
    respond({ success: true });
  } finally {
    contentHashesInFlight.delete(hash);
    completeInflight();
    contentHashCompletions.delete(hash);
  }
  return;
}
}

async function handleMsgDownloadWithYtDlp(request, respond, _sender) {
{
  if (!request.url) {
    respond({ success: false, error: 'downloadWithYtDlp requires url' });
    return;
  }
  try {
    const result = await startYtDlpDownload(request.url, request.playlist === true, request.force === true);
    respond(result);
  } catch (error) {
    logFailure('downloadWithYtDlp', error, { url: request.url });
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgDownloadRelatedWithYtDlp(request, respond, _sender) {
{
  // Related videos are pages, not files: the page is read, its video links
  // are collected, and the whole list goes to yt-dlp as one job. On sites
  // like ThisVid only yt-dlp can reach the video behind the player, so this
  // is the difference between "every related video" and "every preview".
  if (!request.url) {
    respond({ success: false, error: 'downloadRelatedWithYtDlp requires url' });
    return;
  }
  try {
    const settings = await chrome.storage.local.get('maxRelatedPages');
    const limit = request.limit !== undefined
      ? Number(request.limit)
      : (settings.maxRelatedPages !== undefined
        ? Number(settings.maxRelatedPages)
        : DEFAULT_SETTINGS.maxRelatedPages);
    if (!Number.isFinite(limit) || limit <= 0) {
      respond({ success: false, error: 'Related downloads are disabled: set "Max Related Pages" above 0 in Options' });
      return;
    }

    const pageResponse = await fetchWithTimeout(request.url, { credentials: 'include', timeoutMs: FETCH_PAGE_TIMEOUT_MS });
    if (!pageResponse.ok) {
      throw new Error(`Could not read the page (HTTP ${pageResponse.status})`);
    }
    const links = extractVideoPageLinks(await pageResponse.text(), request.url).slice(0, limit);
    if (links.length === 0) {
      respond({ success: false, error: 'No related video pages found on this page' });
      return;
    }

    // A link that already names a file (eporner's /login wrappers do, once
    // decoded) needs no extractor: queueing it directly avoids a second
    // round of requests — and the 429 that ten extractor fetches earn.
    const direct = [];
    const pageLinks = [];
    for (const link of links) {
      const file = epornerDirectUrl(link.url);
      if (file) {
        direct.push({ file, title: link.title });
      } else {
        pageLinks.push(link);
      }
    }

    let queuedDirectly = 0;
    for (const item of direct) {
      const id = await downloadEngine.addToQueue({
        url: item.file,
        pageUrl: request.url,
        title: item.title || null,
        site: deriveSiteName(item.file),
        force: request.force === true
      });
      if (id) {
        queuedDirectly += 1;
      }
    }

    const result = pageLinks.length > 0
      ? await startYtDlpDownload(pageLinks.map(link => link.url), false, request.force === true)
      : { success: true, downloadId: null, count: 0, skipped: 0 };
    console.log('Related download queued:', queuedDirectly, 'direct,', pageLinks.length, 'page(s)');
    respond({
      ...result,
      count: direct.length + pageLinks.length,
      queuedDirectly,
      titles: links.map(link => link.title).filter(Boolean)
    });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgCancelYtDlp(request, respond, _sender) {
{
  try {
    respond(await stopYtDlpJob(request.jobId, request.downloadId));
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgCancelAllDownloads(request, respond, _sender) {
{
  try {
    respond(Object.assign({ success: true }, await downloadEngine.cancelAll()));
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgOpenFolderNative(request, respond, _sender) {
// The row's Folder button: the host opens the directory in the platform
// file manager. A Gecko build has no host; the rejection is the answer.
{
  try {
    const host = await nativeRequest({ action: 'openFolder', path: request.path }, 15000);
    respond(host && host.success === false ? host : { success: true });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgRetryAllFailed(request, respond, _sender) {
{
  try {
    respond(Object.assign({ success: true }, await downloadEngine.retryAllFailed()));
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgPauseDownload(request, respond, _sender) {
  await downloadEngine.pauseDownload(request.downloadId);
  respond({ success: true });
  return;
}

async function handleMsgResumeDownload(request, respond, _sender) {
  await downloadEngine.resumeDownload(request.downloadId);
  respond({ success: true });
  return;
}

async function handleMsgCancelDownload(request, respond, _sender) {
  await downloadEngine.cancelDownload(request.downloadId);
  respond({ success: true });
  return;
}

async function handleMsgGetLibraryDownloads(request, respond, _sender) {
{
  // The Library tab is the full history, not the popup's short list,
  // so it reads straight from storage: every record, newest first.
  const all = await downloadEngine.storage.getAllDownloads();
  all.sort((a, b) => (b.startTime || 0) - (a.startTime || 0));
  respond({ success: true, downloads: all });
  return;
}
}

async function handleMsgOpenDownload(request, respond, _sender) {
{
  // Open the finished file in the OS player via the browser's download entry,
  // located by the saved path we recorded at completion.
  const all = await downloadEngine.storage.getAllDownloads();
  const download = all.find(entry => entry.id === request.downloadId);
  if (!download) {
    respond({ success: false, error: 'Unknown download' });
    return;
  }
  const filename = download.savedPath || download.filename;
  const results = await new Promise(resolve =>
    chrome.downloads.search({ filename, limit: 1 }, resolve));
  if (results && results.length > 0) {
    try {
      if (typeof chrome.downloads.open === 'function') {
        chrome.downloads.open(results[0].id);
      } else {
        // Firefox < 109: downloads.open is not available; open via URL.
        // M-13: re-validate the saved path — absolute shape, folded
        // backslashes, percent-encoded — instead of pasting it raw into
        // a URL a tab then trusts.
        const fileUrl = toFileUrl(results[0].filename);
        if (!fileUrl) {
          respond({ success: false, error: 'saved path is not an absolute file path' });
          return;
        }
        chrome.tabs.create({ url: fileUrl, active: true });
      }
      respond({ success: true });
    } catch (openError) {
      respond({ success: false, error: 'Failed to open download: ' + openError.message });
    }
  } else {
    respond({ success: false, error: 'File not found in browser downloads' });
  }
  return;
}
}

async function handleMsgRetryDownload(request, respond, _sender) {
{
  // Re-queue a failed row from its own record. The dedup index still holds
  // the URL (forgetDownloadKey is only called on cancel), so the retry has
  // to force past it or addToQueue answers "already downloaded" with the id
  // of the dead record.
  const all = await downloadEngine.storage.getAllDownloads();
  const record = all.find(entry => entry.id === request.downloadId);
  if (!record) {
    respond({ success: false, error: 'Unknown download' });
    return;
  }
  if (!record.url && !(record.urls && record.urls.length > 0)) {
    respond({ success: false, error: 'This record has no URL left to retry' });
    return;
  }
  const retried = await downloadEngine.addToQueue({
    url: record.url,
    urls: record.urls || null,
    kind: record.kind || null,
    mimeType: record.mimeType || null,
    title: record.title || null,
    sharedFallbackTitle: record.sharedFallbackTitle || null,
    metadata: record.metadata || null,
    contentDispositionName: record.contentDispositionName || null,
    site: record.site || null,
    tags: record.tags || null,
    origin: record.origin || null,
    chaseDepth: record.chaseDepth || 0,
    chaseUrl: record.chaseUrl || null,
    runId: record.runId || null,
    sourceTabs: record.sourceTabs || null,
    sourceTabIds: record.sourceTabIds || null,
    quality: record.quality || null,
    qualityMetadata: record.qualityMetadata || null,
    qualityAlternatives: record.qualityAlternatives || null,
    // A row queued before pages were stamped on items has no pageUrl, and
    // without one no Referer goes out — the retry would 403 exactly like
    // the original. The tab on screen is the page it came from.
    pageUrl: record.pageUrl || (await activeTabUrl()),
    tabId: await tabIdForDownloadRetry(record),
    thumbnail: record.thumbnail || null,
    force: true
  });
  if (!retried) {
    respond({ success: false, error: 'Could not queue the retry' });
    return;
  }
  // The failed row would otherwise sit beside its own retry.
  await downloadEngine.deleteDownload(record.id).catch(() => {});
  respond({ success: true, downloadId: retried });
  return;
}
}

async function handleMsgBypassDownload(request, respond, _sender) {
{
  // The Bypass action: same re-queue as retry, but the task spends the page's
  // own session before the plain fetch (runHttpDownload's bypass branch). It is
  // for the row that failed because the host gates hotlinks or the login, where
  // another identical fetch would fail identically.
  const all = await downloadEngine.storage.getAllDownloads();
  const record = all.find(entry => entry.id === request.downloadId);
  if (!record) {
    respond({ success: false, error: 'Unknown download' });
    return;
  }
  if (!record.url && !(record.urls && record.urls.length > 0)) {
    respond({ success: false, error: 'This record has no URL left to bypass' });
    return;
  }
  const queued = await downloadEngine.addToQueue({
    url: record.url,
    urls: record.urls || null,
    kind: record.kind || null,
    mimeType: record.mimeType || null,
    title: record.title || null,
    sharedFallbackTitle: record.sharedFallbackTitle || null,
    metadata: record.metadata || null,
    contentDispositionName: record.contentDispositionName || null,
    site: record.site || null,
    tags: record.tags || null,
    origin: record.origin || null,
    chaseDepth: record.chaseDepth || 0,
    chaseUrl: record.chaseUrl || null,
    runId: record.runId || null,
    sourceTabs: record.sourceTabs || null,
    sourceTabIds: record.sourceTabIds || null,
    quality: record.quality || null,
    qualityMetadata: record.qualityMetadata || null,
    qualityAlternatives: record.qualityAlternatives || null,
    pageUrl: record.pageUrl || (await activeTabUrl()),
    tabId: await tabIdForDownloadRetry(record),
    thumbnail: record.thumbnail || null,
    bypass: true,
    force: true
  });
  if (!queued) {
    respond({ success: false, error: 'Could not queue the bypass' });
    return;
  }
  await downloadEngine.deleteDownload(record.id).catch(() => {});
  respond({ success: true, downloadId: queued });
  return;
}
}

async function handleMsgRemoveDownload(request, respond, _sender) {
{
  // Remove from the list and forget the dedup entries so it can be
  // re-downloaded. A batch is remembered under canonicalKey or under each of
  // its urls, so forgetting only record.url left every other page of that
  // batch marked as already downloaded.
  const all = await downloadEngine.storage.getAllDownloads();
  const download = all.find(entry => entry.id === request.downloadId);
  await downloadEngine.deleteDownload(request.downloadId);
  if (download) {
    for (const key of dedupKeysForRecord(download)) {
      await forgetDownloadKey(key);
    }
  }
  respond({ success: true });
  return;
}
}

async function handleMsgGetActiveDownloads(request, respond, _sender) {
{
  // Self-heal: re-enqueue anything stalled as pending/downloading.
  await downloadEngine.recoverPendingDownloads();
  // Hub rows settle on the event stream, and the stream died with the
  // worker that queued them. Ask the hub before rendering the list the
  // operator is about to read, or the stranded rows render stranded.
  // The reason travels with the response so the popup can say why rows
  // are still parked instead of leaving them silently "Queued on hub...".
  const hubReconcile = await reconcileHubRows().catch(() => null);
  const active = await downloadEngine.getActiveDownloads();
  // This list is what the popup renders, and finished downloads used to be
  // filtered out before display — so a failure showed as a bare "Error"
  // with no row explaining it, and a completed file vanished silently.
  // Active work stays first; recently finished work follows.
  const all = await downloadEngine.storage.getAllDownloads();
  const finished = all
    .filter(download => download.status !== 'pending' && download.status !== 'downloading')
    .sort((a, b) => (b.startTime || 0) - (a.startTime || 0))
    .slice(0, 8);
  // The list is capped at 8 finished rows, so the Clear button cannot count
  // what it can see; the total travels with the response instead.
  const finishedCount = all.filter(download =>
    ['complete', 'complete-no-path', 'failed', 'cancelled', 'skipped'].includes(download.status)).length;
  // The popup's tiles were counted from the capped list above, so "finished" could
  // never pass 8 and `skipped` rows appeared in no tile at all - a session that
  // waved off 21 duplicates read as "3 finished, 0 failed". The true totals travel
  // with the response so the tiles can be honest about the whole store.
  const statusCounts = {};
  for (const download of all) {
    statusCounts[download.status] = (statusCounts[download.status] || 0) + 1;
  }
  respond({
    success: true,
    downloads: active.concat(finished),
    finishedCount,
    statusCounts,
    hubReconcile,
    // RT-CONCURRENCYTRUTH: the footer read concurrentDownloads straight out of storage, which
    // is what the operator TYPED, not what runs — loadSettings halves it in place when the Tor
    // proxy is set (background.js:1329 torAwareConcurrency, applied at :6220), so a stored 3 that
    // Tor halves to 1 displayed as "Concurrency 3". The engine's live value is the number that
    // gates startDownload, and a halving the panel can see explains a slow Tor session without logs.
    engineConcurrency: downloadEngine.concurrentDownloads,
    engineConcurrencyBase: downloadEngine.configuredConcurrency,
    engineConcurrencyHalved: downloadEngine.torHalvedConcurrency === true
  });
  return;
}
}

async function handleMsgGetStats(request, respond, _sender) {
{
  const stats = await downloadEngine.storage.getStats();
  respond({ success: true, stats });
  return;
}
}

async function handleMsgClearStatistics(request, respond, _sender) {
{
  // Reset counters only: getStats drops records created before statsResetAt,
  // so the library survives with its dedup index intact (wiping recentDownloads
  // here would re-download media whose records still block nothing else).
  await chrome.storage.local.set({ statsResetAt: Date.now() });
  respond({ success: true });
  return;
}
}

async function handleMsgClearFailedDownloads(request, respond, _sender) {
{
  // Whole-history clear: the popup only ever renders its short list, so
  // its Clear Failed button could previously sweep just those rows.
  // Forget the dedup hints along the way, otherwise the failed pages
  // stay marked as downloaded and can never be retried.
  const all = await downloadEngine.storage.getAllDownloads();
  const failed = all.filter(record =>
    record && (record.status === 'failed' || record.status === 'cancelled'));
  for (const record of failed) {
    for (const key of dedupKeysForRecord(record)) {
      await forgetDownloadKey(key);
    }
    await downloadEngine.cancelDownload(record.id);
  }
  respond({ success: true, count: failed.length });
  return;
}
}

async function handleMsgClearFinishedDownloads(request, respond, _sender) {
{
  // Clear extension records and this extension's Chrome history entries.
  // erase() removes history only; no local file is deleted or changed.
  const all = await downloadEngine.storage.getAllDownloads();
  const finished = all.filter(record => record && [
    'complete', 'complete-no-path', 'failed', 'cancelled', 'skipped'
  ].includes(record.status));
  let cleared = 0;
  for (const record of finished) {
    // One unreadable record must not abort the sweep: deleteDownload throws
    // when the record is already gone, and that used to leave the rest behind.
    try {
      if (record.status === 'failed' || record.status === 'cancelled') {
        for (const key of dedupKeysForRecord(record)) {
          await forgetDownloadKey(key);
        }
      }
      await downloadEngine.deleteDownload(record.id);
      cleared += 1;
    } catch (error) {
      console.warn('Could not clear record', record.id, error.message);
    }
  }
  const browserHistory = await chrome.downloads.search({});
  const extensionHistory = browserHistory.filter(item =>
    item.byExtensionId === chrome.runtime.id && item.state !== 'in_progress');
  let browserCleared = 0;
  for (const item of extensionHistory) {
    // erase() rejects when the entry is already gone (another sweep or the
    // user cleared browsing data). One 404 must not strand the rest.
    try {
      await chrome.downloads.erase({ id: item.id });
      browserCleared += 1;
    } catch (error) {
      console.warn('Could not erase download entry', item.id, error.message);
    }
  }
  respond({
    success: true,
    count: cleared,
    browserCount: browserCleared,
    browserFound: extensionHistory.length
  });
  return;
}
}
