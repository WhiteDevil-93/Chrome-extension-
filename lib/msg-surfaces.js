// lib/msg-surfaces.js -- handleMessage actions for the surfaces domain.
//
// context-menu and popup/sidepanel surface actions: queueing a detected item, scrolling, panel control, sniffer and content-script assurance.
//
// Extracted from the handleMessage switch so the router is a table and each
// domain is require()able in tests. Inlined into background.js between its
// sentinels by scripts/build-background.mjs -- edit here, then rebuild.

async function handleMsgDriveScroll(request, respond, sender) {
{
  // Scroll a tab a pass so its lazy items mount; the popup sends this to the
  // content script directly, this route exists for bulk over several tabs.
  const target = request.tabId || (sender && sender.tab && sender.tab.id);
  if (!target) {
    respond({ success: false, error: 'driveScroll needs a tab' });
    return;
  }
  try {
    respond(await chrome.tabs.sendMessage(target, { action: 'driveScroll' }, { frameId: 0 }) || { success: true });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgEnsureSniffer(request, respond, _sender) {
{
  // The popup sends this before it wakes a player. Waking the tab is a
  // direct tabs.sendMessage, which does not start this worker: on a cold
  // worker the player's first manifest and segment requests would fly
  // past the webRequest listener unrecorded, and the first
  // getDetectedMedia answer — the message that does start the worker —
  // would come back empty. Awaiting the restore makes the answer a
  // barrier: when it lands, the listener is registered and the
  // session-cached detections are back in memory.
  await restoreDetectedMedia();
  respond({ success: true });
  return;
}
}

async function handleMsgDownload(request, respond, sender) {
{
  // `sender` is the listener's second argument; `request.sender` is always
  // undefined, which silently disabled the trailer->full-stream upgrade.
  let tabId = sender && sender.tab && sender.tab.id;
  const dlOpts = request.downloadOptions || {};
  // A popup request has no sender.tab. Without one, the page lane is never
  // tried and an onion host has no working lane at all (its session cookie
  // is SameSite=Lax, so the worker's cross-site fetch is anonymous). Recover
  // the owning tab from the row's page URL before giving up on it.
  if (tabId == null && dlOpts.pageUrl) {
    tabId = await tabIdForPageUrl(dlOpts.pageUrl).catch(() => null);
  }
  // Carry the owning tab with the task: the re-harvest needs it to re-run
  // the history tap in that tab, and a page URL cannot be resolved to a tab.
  dlOpts.tabId = tabId != null ? tabId : null;
  request.downloadOptions = dlOpts;
  // Prefer the most complete stream seen for this tab over the DOM
  // <video src>, which is only a trailer on many of these sites.
  if (tabId != null) {
    const preferred = preferFullStream(tabId, dlOpts.url);
    if (preferred && preferred !== dlOpts.url) {
      dlOpts.url = preferred;
      if (Array.isArray(dlOpts.urls)) { dlOpts.urls = [preferred]; }
      request.downloadOptions = dlOpts;
    }
  }
  // Resolve scraped page links to the page's real media file, so the
  // engine fetches video bytes instead of an HTML page.
  if (dlOpts.url && !dlOpts.urls && /^https?:/i.test(dlOpts.url) && looksLikePageUrl(dlOpts.url)) {
    const resolved = await resolvePageToMedia(dlOpts.url, dlOpts.tabId);
    if (resolved && resolved.url) {
      dlOpts.url = resolved.url;
      if (!dlOpts.title && resolved.title) { dlOpts.title = resolved.title; }
      if (!dlOpts.site && resolved.site) { dlOpts.site = resolved.site; }
      if (!dlOpts.tags && resolved.tags) { dlOpts.tags = resolved.tags; }
      if (!dlOpts.pageUrl && resolved.pageUrl) { dlOpts.pageUrl = resolved.pageUrl; }
      request.downloadOptions = dlOpts;
    }
  }
  // Eporner download links are /login/<base64> wrappers around the file.
  if (dlOpts.url && !dlOpts.urls) {
    const direct = epornerDirectUrl(dlOpts.url);
    if (direct) {
      dlOpts.url = direct;
      request.downloadOptions = dlOpts;
    }
  }
  const dedupeReport = {};
  const downloadId = await downloadEngine.addToQueue(request.downloadOptions, dedupeReport);
  respond({
    success: true,
    downloadId,
    deduped: dedupeReport.deduped || null,
    junk: dedupeReport.junk || null,
    dropClass: dedupeReport.dropClass || null,
    qualityUpgrade: dedupeReport.qualityUpgrade || null,
    signatureExpired: dedupeReport.signatureExpired === true
  });
  return;
}
}

async function handleMsgPopupVisible(request, respond, _sender) {
{
  markPopupVisible();
  respond({ success: true });
  return;
}
}

async function handleMsgOpenSidePanel(request, respond, _sender) {
{
  respond({ success: await openSidePanel().catch(() => false) });
  return;
}
}

async function handleMsgOpenSidePanelPopup(request, respond, _sender) {
{
  // The panel's way back to the popup's controls; openPopup needs the
  // click gesture the panel button provides.
  try {
    await chrome.action.openPopup();
    respond({ success: true });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgContextDownload(request, respond, sender) {
{
  const dlUrl = String(request.url || '');
  if (!dlUrl) {
    respond({ success: false, error: 'contextDownload requires url' });
    return;
  }
  try {
    const tabId = request.tabId != null ? request.tabId : (sender && sender.tab && sender.tab.id);
    const downloadId = await downloadEngine.addToQueue({
      url: dlUrl,
      pageUrl: request.pageUrl || null,
      tabId: tabId != null ? tabId : null,
      title: request.title || null,
      fromSurface: 'context-menu'
    }, {});
    respond({ success: true, downloadId });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgContextRelated(request, respond, sender) {
{
  // Same page crawl the popup runs; the surface only supplies the page.
  const pageUrl = String(request.url || request.pageUrl || '');
  if (!pageUrl) {
    respond({ success: false, error: 'contextRelated requires url' });
    return;
  }
  respond(await new Promise(resolve =>
    handleMessage({ action: 'downloadRelatedWithYtDlp', url: pageUrl }, sender, resolve)));
  return;
}
}

async function handleMsgContextWidepipe(request, respond, _sender) {
{
  // Pre-arms the panel; the panel decides once it knows the target.
  const url = String(request.url || '');
  if (!url) {
    respond({ success: false, error: 'contextWidepipe requires url' });
    return;
  }
  await chrome.storage.local.set({
    pendingWidepipeUrl: url,
    pendingWidepipePage: request.pageUrl || null
  });
  const opened = await openSidePanel().catch(() => false);
  respond({ success: true, opened, url });
  return;
}
}

async function handleMsgEnsureContentScript(request, respond, _sender) {
{
  // A tab that was open before the extension reloaded has no content
  // script, so every tabs.sendMessage to it fails and the DOM half of a
  // scrape silently disappears. Inject on demand; content.js is written to
  // tolerate a second injection.
  if (request.tabId == null) {
    respond({ success: false, error: 'ensureContentScript requires tabId' });
    return;
  }
  try {
    // The shipped declaration runs content.js in every frame, so the repair has
    // to cover frames too — a player parked in an iframe stayed dead. One
    // inaccessible frame rejects the whole call, so fall back to the top frame
    // rather than losing the repair altogether.
    await chrome.scripting.executeScript({
      target: { tabId: request.tabId, allFrames: true },
      files: ['lib/drop-classes.js', 'lib/host-normalizer.js', 'content.js']
    });
    respond({ success: true });
  } catch (frameError) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: request.tabId, allFrames: false },
        files: ['lib/drop-classes.js', 'lib/host-normalizer.js', 'content.js']
      });
      respond({ success: true });
    } catch (error) {
      respond({ success: false, error: error.message });
    }
  }
  return;
}
}

async function handleMsgRedGifsResolve(request, respond, _sender) {
{
  // The clip lives behind the id; the API answers with the file. One action
  // for both the page's own gif and a listing's ids, so the popup never
  // has to know the API shape.
  try {
    const slug = redGifsSlug(request.slug ? `https://www.redgifs.com/watch/${request.slug}` : request.url);
    if (!slug) {
      respond({ success: false, error: 'no redgifs id in that url' });
      return;
    }
    const watchUrl = `https://www.redgifs.com/watch/${slug}`;
    const [media, title] = await Promise.all([
      redGifsMediaUrl(watchUrl),
      resolveSiteTitle(watchUrl).catch(() => null)
    ]);
    respond({ success: Boolean(media), media, title, slug });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}
