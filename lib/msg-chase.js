// lib/msg-chase.js -- worker runtime for Mode 2 (tab + chase) and Mode 3 (all
// open tabs + chase). Mode 1 never calls this module. Harvest, quality choice,
// queue admission, naming, retries and telemetry reuse the ordinary pipeline.

const chaseRuns = new Map();
const CHASE_RUN_LIMIT = 20;
let chasePoolLimit = 2;
let chasePoolActive = 0;
const chasePoolWaiters = [];

function setChasePoolLimit(value) {
  const numeric = Number(value);
  chasePoolLimit = Number.isFinite(numeric) ? Math.max(1, Math.min(8, Math.floor(numeric))) : 2;
}

async function acquireChaseContext() {
  if (chasePoolActive >= chasePoolLimit) {
    await new Promise(resolve => chasePoolWaiters.push(resolve));
  }
  chasePoolActive += 1;
}

function releaseChaseContext() {
  chasePoolActive = Math.max(0, chasePoolActive - 1);
  const next = chasePoolWaiters.shift();
  if (next) next();
}

function chaseTools() {
  if (typeof module !== 'undefined' && module.exports) {
    const scheduler = require('./chase-scheduler.js');
    const purity = require('./content-purity.js');
    const naming = require('./media-naming.js');
    const classifier = require('./chase-classifier.js');
    return {
      defaults: scheduler.CHASE_DEFAULTS,
      Scheduler: scheduler.ChaseScheduler,
      stages: scheduler.CHASE_FUNNEL_STAGES,
      drops: require('./drop-classes.js').DROP_CLASSES,
      purity,
      naming,
      classifier
    };
  }
  return {
    defaults: CHASE_DEFAULTS,
    Scheduler: ChaseScheduler,
    stages: CHASE_FUNNEL_STAGES,
    drops: DROP_CLASSES,
    purity: {
      partitionContentItems,
      previewEvidence,
      selectBestVariant,
      contentIdentityKeys,
      contentQuality,
      contentQualityEvent,
      contentQualityContest,
      qualityMarker
    },
    naming: {
      chaseTitleCandidate,
      chaseCollisionSuffix,
      previewOwnerUrl,
      slugTitleFromUrl,
      filenameFromUrl,
      normalizeMediaUrl,
      deriveSiteName
    },
    classifier: { collectChasePageData, settleChasePageInPage, peekChasePageInPage, chaseLinkPattern }
  };
}

function chaseDelay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function chaseSources(value) {
  if (value == null) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.filter(Boolean).map(source => typeof source === 'object'
    ? { tabId: Number.isFinite(source.tabId) ? source.tabId : null, pageUrl: source.pageUrl || null }
    : { tabId: Number.isFinite(source) ? source : null, pageUrl: null });
}

function mergeChaseSources(...groups) {
  const merged = new Map();
  for (const source of groups.flatMap(group => chaseSources(group))) {
    const key = String(source.tabId == null ? source.pageUrl || 'unknown' : source.tabId);
    const prior = merged.get(key) || source;
    merged.set(key, { tabId: source.tabId, pageUrl: source.pageUrl || prior.pageUrl || null });
  }
  return [...merged.values()];
}

function chaseSourceIds(sources) {
  return chaseSources(sources).map(source => source.tabId).filter(Number.isFinite);
}

function createChaseRunState(runId, mode) {
  return {
    runId,
    mode,
    active: true,
    sourceTabIds: new Set(),
    pageUrls: new Set(),
    managedTabs: new Set(),
    progress: new Map(),
    drops: {},
    purityDrops: {},
    directFullCount: 0,
    directQueued: 0,
    chased: 0,
    chasedYield: 0,
    chasedQueued: 0,
    deduped: 0,
    displayCount: 0,
    displayCandidates: new Map(),
    chasedIdentities: new Set(),
    directIdentities: new Map(),
    naming: { titles: new Map() },
    nextIndex: 0,
    errors: []
  };
}

function chasePublicStatus(state) {
  if (!state) return null;
  return {
    runId: state.runId,
    active: state.active,
    mode: state.mode,
    displayCount: state.displayCount,
    directFullCount: state.directFullCount,
    directQueued: state.directQueued,
    chased: state.chased,
    chasedYield: state.chasedYield,
    chasedQueued: state.chasedQueued,
    deduped: state.deduped,
    drops: { ...state.drops },
    purityDrops: { ...state.purityDrops },
    managedTabs: state.managedTabs.size,
    progress: [...state.progress.values()],
    errors: state.errors.slice(-5)
  };
}

function directDisplayKey(item, identities = null) {
  const keys = identities || chaseTools().purity.contentIdentityKeys(item, item && item.pageUrl);
  return `direct:${keys[0] || (item && item.url) || 'unknown'}`;
}

function chaseDisplayKey(entry) {
  return `chase:${entry.canonicalKey || entry.url}`;
}

function addDirectDisplayCandidates(state, items) {
  for (const item of items || []) {
    if (!item || !item.url || chaseTools().purity.previewEvidence(item)) continue;
    const identities = chaseTools().purity.contentIdentityKeys(item, item.pageUrl);
    const key = directDisplayKey(item, identities);
    const prior = state.displayCandidates.get(key);
    state.displayCandidates.set(key, {
      origin: 'direct',
      identities: new Set([...(prior ? prior.identities : []), ...identities])
    });
  }
}

function addChaseDisplayCandidates(state, entries) {
  for (const entry of entries || []) {
    const key = chaseDisplayKey(entry);
    if (!state.displayCandidates.has(key)) {
      state.displayCandidates.set(key, { origin: 'chase', identities: new Set() });
    }
  }
}

function reconcileChaseDisplayYield(state, payload) {
  const key = chaseDisplayKey(payload.entry);
  const identities = new Set(payload.identities || []);
  for (const [candidateKey, candidate] of [...state.displayCandidates.entries()]) {
    if (candidateKey !== key && [...candidate.identities].some(identity => identities.has(identity))) {
      state.displayCandidates.delete(candidateKey);
    }
  }
  state.displayCandidates.set(key, { origin: 'chase', identities });
}

function updateChaseDisplay(state) {
  state.displayCount = state.displayCandidates.size;
  state.directFullCount = [...state.displayCandidates.values()]
    .filter(candidate => candidate.origin === 'direct').length;
  return state.displayCount;
}

async function chaseSettings() {
  const tools = chaseTools();
  const stored = await chrome.storage.local.get(['chaseCapPerTab', 'chasePoolSize']).catch(() => ({}));
  const cap = Number(stored.chaseCapPerTab);
  const pool = Number(stored.chasePoolSize);
  const settings = {
    capPerTab: Number.isFinite(cap) ? Math.max(0, Math.min(500, Math.floor(cap))) : tools.defaults.capPerTab,
    poolSize: Number.isFinite(pool) ? Math.max(1, Math.min(8, Math.floor(pool))) : tools.defaults.poolSize,
    loadTimeoutMs: tools.defaults.loadTimeoutMs
  };
  setChasePoolLimit(settings.poolSize);
  return settings;
}

async function chaseExecuteFrames(tabId, func, args = []) {
  for (const allFrames of [true, false]) {
    try {
      return await chrome.scripting.executeScript({ target: { tabId, allFrames }, func, args }) || [];
    } catch (error) { /* try the top frame after an inaccessible iframe */ }
  }
  return [];
}

async function ensureChaseContentScript(tabId) {
  for (const allFrames of [true, false]) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames },
        files: ['lib/drop-classes.js', 'lib/host-normalizer.js', 'content.js']
      });
      return true;
    } catch (error) { /* top-frame fallback */ }
  }
  return false;
}

async function waitForChaseTab(tabId, timeoutMs) {
  const startedAt = Date.now();
  for (;;) {
    const tab = await chrome.tabs.get(tabId);
    if (tab && tab.status === 'complete') return tab;
    if (Date.now() - startedAt >= timeoutMs) throw new Error(`Chase load timed out after ${timeoutMs}ms`);
    await chaseDelay(100);
  }
}

async function reviveChaseSourceTab(tab) {
  let current = await chrome.tabs.get(tab.id);
  if (current.discarded === true) {
    // Reuse the ordinary tab revive path only for discarded tabs. Healthy user
    // tabs are never reloaded, navigated, closed or otherwise repurposed.
    await chrome.tabs.reload(tab.id);
    current = await waitForChaseTab(tab.id, chaseTools().defaults.loadTimeoutMs);
  }
  await ensureChaseContentScript(tab.id);
  return chrome.tabs.get(tab.id).catch(() => current);
}

async function collectChaseData(tabId) {
  const tools = chaseTools();
  const frames = await chaseExecuteFrames(tabId, tools.classifier.collectChasePageData);
  const merged = { links: [], media: [], pageMetadata: {}, href: null };
  for (const frame of frames) {
    const data = frame && frame.result;
    if (!data) continue;
    merged.links.push(...(data.links || []));
    merged.media.push(...(data.media || []));
    merged.href = merged.href || data.href || null;
    for (const [key, value] of Object.entries(data.pageMetadata || {})) {
      if (!merged.pageMetadata[key] && value) merged.pageMetadata[key] = value;
    }
  }
  return merged;
}

async function settleChaseContext(tabId) {
  const tools = chaseTools();
  await chrome.tabs.sendMessage(tabId, { action: 'wakeForSniff' }).catch(() => null);
  await chaseExecuteFrames(tabId, tools.classifier.settleChasePageInPage, [12000, 900]);
}

function enrichChaseMedia(items, data, pageUrl) {
  const metadata = new Map((data.media || []).map(item => [item.url, item.metadata || {}]));
  const enriched = (items || []).map(item => {
    const found = metadata.get(item.url) || {};
    const combined = { ...(data.pageMetadata || {}), ...found, ...(item.metadata || {}) };
    if (combined.mainMedia && item.thumbnail) learnContentMainPoster(item.thumbnail, pageUrl);
    return {
      ...item,
      pageUrl: item.pageUrl || pageUrl,
      metadata: combined,
      itemTitle: item.itemTitle || found.title || found.alt || found.figcaption || null
    };
  });
  const known = new Set(enriched.map(item => item.url));
  for (const item of data.media || []) {
    if (known.has(item.url)) continue;
    if (item.metadata && item.metadata.mainMedia && item.thumbnail) {
      learnContentMainPoster(item.thumbnail, pageUrl);
    }
    enriched.push({
      ...item,
      kind: item.kind || 'media',
      scan: true,
      pageUrl,
      metadata: { ...(data.pageMetadata || {}), ...(item.metadata || {}) },
      itemTitle: item.itemTitle || item.metadata && (item.metadata.title || item.metadata.alt) || null
    });
  }
  return enriched;
}

async function getFreshDetectedMedia(tabId) {
  const legacy = getDetectedMediaForTabLegacy(tabId);
  if (legacy.length === 0) return legacy;
  const pageUrl = (legacy.find(item => item && item.pageUrl) || {}).pageUrl || null;
  try {
    const data = await collectChaseData(tabId);
    const enriched = enrichChaseMedia(legacy, data, data.href || pageUrl);
    const partitioned = chaseTools().purity.partitionContentItems(enriched, {
      pageUrl: data.href || pageUrl,
      detailPage: chaseDetailPage(data.href || pageUrl)
    });
    return partitioned.keep.concat(partitioned.needsDetail.map(item => ({ ...item, needsDetail: true })))
      .filter(item => item && /^https?:/i.test(item.url || '') && !isSegmentMedia(item) &&
        (!looksLikePageUrl(item.url) || isManifestMedia(item)));
  } catch (error) {
    return getDetectedMediaForTab(tabId);
  }
}

async function harvestChaseContext(tabId, pageUrl, detailPage) {
  // Read before the quiet barrier as well as after it. A site popunder can
  // navigate a healthy user tab while we wait; the early snapshot keeps the
  // requested page's links without reloading, closing or rewriting that tab.
  const earlyData = await collectChaseData(tabId).catch(() => ({ links: [], media: [], pageMetadata: {}, href: null }));
  await ensureChaseContentScript(tabId);
  await suppressPageDialogs(tabId).catch(() => false);
  await settleChaseContext(tabId);
  const raw = [];
  const plan = planScraping({ tabId, pageUrl, exclude: ['native'], order: ['harvest', 'scrape', 'sniff'] });
  for (const method of plan) {
    try {
      const result = await scrapeByMethod(method);
      if (method.method === 'harvest' || method.method === 'sniff') {
        raw.push(...getDetectedMediaForTab(tabId));
      } else if (Array.isArray(result)) {
        raw.push(...result);
      }
    } catch (error) {
      noteScrapeFailure(`chase-${method.method}`, pageUrl, error);
    }
  }
  // Tap re-run after the quiet barrier: resource history and DOM/framework data
  // are read again, not merely the candidates captured before settling. If the
  // document changed underneath us, the early snapshot is the only one that
  // belongs to the requested URL; never attribute the popunder's links to it.
  const lateData = await collectChaseData(tabId);
  const navigatedAway = Boolean(earlyData.href && pageUrl &&
    earlyData.href === pageUrl && lateData.href !== pageUrl);
  const data = navigatedAway ? earlyData : lateData;
  const enriched = enrichChaseMedia(raw, data, pageUrl);
  const partitioned = chaseTools().purity.partitionContentItems(enriched, { pageUrl, detailPage });
  return { ...partitioned, data, pageUrl, raw: enriched };
}

function recordPurityDrops(state, pageUrl, drops, origin = 'direct') {
  const tools = chaseTools();
  for (const entry of drops || []) {
    const dropClass = entry.dropClass;
    state.purityDrops[dropClass] = (state.purityDrops[dropClass] || 0) + 1;
    funnelStage(pageUrl, dropClass, 1);
    funnelItem(pageUrl, { url: entry.item.url, key: entry.item.canonicalKey || entry.item.url, kind: entry.item.kind }, dropClass, dropClass);
    logNativeEvent('content-drop', { pageUrl: redactUrl(pageUrl), url: redactUrl(entry.item.url), dropClass, origin });
    if (dropClass === tools.drops.PREVIEW_SUPERSEDED) {
      // Keep the skipped preview as the ordinary fallback row used by the
      // quality-downgrade path; ads/chrome/storyboards do not flood the list.
      createChaseDropRecord(state, {
        tab: { tabId: null, pageUrl },
        entry: entry.item,
        dropClass,
        origin,
        sourceTabs: []
      }).catch(() => {});
    }
  }
}

function chaseDetailPage(url) {
  try {
    return Boolean(chaseTools().classifier.chaseLinkPattern(new URL(url)).pattern);
  } catch (error) {
    return false;
  }
}

async function loadChaseDestination(entry, tab, claim, state) {
  const created = await chrome.tabs.create({ url: entry.url, active: false });
  claim.managedTabId = created.id;
  state.managedTabs.add(created.id);
  chaseContexts.set(created.id, { chaseDepth: 1, runId: state.runId, sourceTabs: chaseSources(tab) });
  const loaded = await waitForChaseTab(created.id, chaseTools().defaults.loadTimeoutMs);
  const pageUrl = loaded.url || entry.url;
  const harvested = await harvestChaseContext(created.id, pageUrl, true);
  recordPurityDrops(state, tab.pageUrl, harvested.drops, 'chased');
  const usable = harvested.keep.filter(item => item && item.url && !isImageMedia(item) && !isSegmentMedia(item) &&
    (!looksLikePageUrl(item.url) || isManifestMedia(item)));
  let winner = pickBestCandidate(usable);
  if (!winner) return { media: null, pageUrl, managedTabId: created.id, pageData: harvested.data };
  try {
    const variants = await discoverQualityVariants(winner.url, created.id);
    if (variants.best && variants.best !== winner.url) winner = { ...winner, url: variants.best };
  } catch (error) { /* the session's current best remains the candidate */ }
  winner = {
    ...winner,
    pageUrl,
    qualityAlternatives: usable,
    qualityMetadata: chaseTools().purity.contentQuality(winner)
  };
  return { media: winner, pageUrl, managedTabId: created.id, pageData: harvested.data };
}

async function closeChaseDestination(state, tab, claim, result) {
  const tabId = claim.managedTabId || (result && result.managedTabId);
  if (!Number.isFinite(tabId) || tabId === tab.tabId) return;
  await chrome.tabs.remove(tabId).catch(() => {});
  chaseContexts.delete(tabId);
  state.managedTabs.delete(tabId);
}

// Final URL minting happens at dispatch, not during link classification or the
// first chase harvest. The detail context is ordinary and short-lived: open,
// full harvest, select, close. Canonical asset identity stays stable while the
// signed media URL and its quality metadata are refreshed for this exact start.
async function mintChaseUrlAtDispatch(downloadTask) {
  if (!(downloadTask.chaseDepth > 0 && downloadTask.chaseUrl) || downloadTask.dispatchFresh === true) {
    return downloadTask;
  }
  const tools = chaseTools();
  await acquireChaseContext();
  let tabId = null;
  try {
    const created = await chrome.tabs.create({ url: downloadTask.chaseUrl, active: false });
    tabId = created.id;
    chaseContexts.set(tabId, {
      chaseDepth: 1,
      runId: downloadTask.runId || 'dispatch',
      sourceTabs: chaseSources(downloadTask.sourceTabs)
    });
    const loaded = await waitForChaseTab(tabId, tools.defaults.loadTimeoutMs);
    const pageUrl = loaded.url || downloadTask.chaseUrl;
    const harvested = await harvestChaseContext(tabId, pageUrl, true);
    const usable = harvested.keep.filter(item => item && item.url && !isImageMedia(item) && !isSegmentMedia(item) &&
      (!looksLikePageUrl(item.url) || isManifestMedia(item)));
    let winner = pickBestCandidate(usable);
    if (!winner) throw new Error(tools.drops.CHASE_NO_VIDEO_FOUND);
    try {
      const variants = await discoverQualityVariants(winner.url, tabId);
      if (variants.best && variants.best !== winner.url) winner = { ...winner, url: variants.best };
    } catch (error) { /* the dispatch-time candidate remains the best reachable one */ }

    const previousCanonical = downloadTask.canonicalKey;
    const canonicalKey = tools.naming.normalizeMediaUrl(winner.url) || winner.url;
    const sourceTabId = chaseSourceIds(downloadTask.sourceTabs)[0];
    const quality = tools.purity.qualityMarker(winner);
    const qualityMetadata = tools.purity.contentQuality(winner);
    Object.assign(downloadTask, {
      url: winner.url,
      urls: winner.urls || null,
      canonicalKey,
      tabId: Number.isFinite(sourceTabId) ? sourceTabId : null,
      quality,
      qualityMetadata,
      qualityAlternatives: usable,
      mimeType: winner.mimeType || winner.contentType || (winner.metadata && winner.metadata.contentType) || downloadTask.mimeType || null,
      dispatchFresh: true,
      resolvedFromPage: true
    });
    await rememberDownloadKey(canonicalKey, 'pending', { quality, qualityMetadata });
    if (previousCanonical && previousCanonical !== canonicalKey) {
      await forgetDownloadKey(previousCanonical);
    }
    await downloadEngine.updateDownloadIgnoreMissing(downloadTask.id, {
      url: winner.url,
      urls: winner.urls || null,
      canonicalKey,
      tabId: downloadTask.tabId,
      quality,
      qualityMetadata,
      qualityAlternatives: usable,
      mimeType: winner.mimeType || winner.contentType || (winner.metadata && winner.metadata.contentType) || downloadTask.mimeType || null,
      dispatchFresh: true,
      resolvedFromPage: true
    }).catch(() => {});
    notePageReScrape(downloadTask.pageUrl || pageUrl);
    return downloadTask;
  } finally {
    if (tabId != null) {
      await chrome.tabs.remove(tabId).catch(() => {});
      chaseContexts.delete(tabId);
    }
    releaseChaseContext();
  }
}

async function tagChaseRecord(state, { downloadId = null, identities = [], sourceTabs = [] }) {
  const all = await downloadEngine.storage.getAllDownloads().catch(() => []);
  const keys = new Set(identities || []);
  const record = all.find(row => row && row.id === downloadId) || all.find(row => {
    if (!row) return false;
    const own = chaseTools().purity.contentIdentityKeys(row, row.pageUrl);
    if (row.canonicalKey) own.push(row.canonicalKey);
    if (row.assetKey) own.push(row.assetKey);
    return own.some(key => keys.has(key));
  });
  if (!record) return null;
  const sourceTabsMerged = mergeChaseSources(record.sourceTabs, sourceTabs);
  const patch = {
    sourceTabs: sourceTabsMerged,
    sourceTabIds: chaseSourceIds(sourceTabsMerged),
    runId: record.runId || state.runId
  };
  await downloadEngine.storage.updateDownload(record.id, patch).catch(() => {});
  return record.id;
}

async function queueChaseYield(state, payload) {
  const tools = chaseTools();
  const media = payload.media;
  const pageData = payload.pageData || { pageMetadata: {}, media: [] };
  const naming = tools.naming.chaseTitleCandidate(media, pageData.pageMetadata, payload.pageUrl);
  const key = payload.entry.canonicalKey || payload.entry.url;
  const uniqueSuffix = tools.naming.chaseCollisionSuffix(state.naming, naming, key);
  for (const identity of payload.identities || []) state.chasedIdentities.add(identity);
  reconcileChaseDisplayYield(state, payload);
  state.chasedYield += 1;
  const report = {};
  const id = await downloadEngine.addToQueue({
    url: media.url,
    urls: media.urls || null,
    kind: 'video',
    filename: media.filename || tools.naming.filenameFromUrl(media.url),
    title: naming.title,
    sharedFallbackTitle: naming.sharedFallbackTitle,
    metadata: naming.metadata,
    contentDispositionName: media.contentDispositionName || media.serverFilename || media.filename || naming.metadata.contentDispositionName || null,
    mimeType: media.mimeType || media.contentType || null,
    size: media.size || null,
    site: media.site || tools.naming.deriveSiteName(payload.pageUrl),
    tags: media.tags || null,
    pageUrl: payload.pageUrl,
    tabId: payload.claim.managedTabId,
    thumbnail: media.thumbnail || null,
    uniqueSuffix,
    index: state.nextIndex++,
    scan: true,
    origin: 'chased',
    chaseDepth: 1,
    chaseUrl: payload.entry.url,
    runId: state.runId,
    sourceTabs: payload.sourceTabs,
    sourceTabIds: chaseSourceIds(payload.sourceTabs),
    quality: tools.purity.qualityMarker(media),
    qualityMetadata: tools.purity.contentQuality(media),
    qualityAlternatives: media.qualityAlternatives || [media],
    targetFormat: state.targetFormat || null,
    extractAudio: state.extractAudio === true,
    force: payload.force === true
  }, report);
  payload.claim.downloadId = id || payload.claim.downloadId;
  if (id && !report.deduped) state.chasedQueued += 1;
  await tagChaseRecord(state, {
    downloadId: id,
    identities: payload.identities,
    sourceTabs: payload.sourceTabs
  });
  return { id, report };
}

async function createChaseDropRecord(state, payload) {
  const tools = chaseTools();
  const entry = payload.entry || {};
  const url = entry.url || entry.canonicalKey || payload.tab.pageUrl;
  const pageUrl = payload.tab.pageUrl || entry.pageUrl || url;
  const naming = tools.naming.chaseTitleCandidate(entry, entry.pageMetadata || {}, url);
  const dropClass = payload.dropClass;
  const canonicalKey = tools.naming.normalizeMediaUrl(url) || url;
  const existingRecords = await downloadEngine.storage.getAllDownloads().catch(() => []);
  const existing = existingRecords.find(record => record && record.runId === state.runId &&
    record.dropClass === dropClass &&
    (tools.naming.normalizeMediaUrl(record.chaseUrl || record.url) || record.chaseUrl || record.url) === canonicalKey);
  if (existing) {
    const sourceTabs = mergeChaseSources(existing.sourceTabs, payload.sourceTabs, payload.tab);
    await downloadEngine.storage.updateDownload(existing.id, {
      sourceTabs,
      sourceTabIds: chaseSourceIds(sourceTabs)
    }).catch(() => {});
    return existing.id;
  }
  const id = await downloadEngine.storage.createDownload();
  const skipped = dropClass === tools.drops.CHASE_BUDGET_EXCEEDED ||
    dropClass === tools.drops.PREVIEW_SUPERSEDED || dropClass === tools.drops.DUPLICATE;
  const sourceTabs = mergeChaseSources(payload.sourceTabs, payload.tab);
  const record = {
    id,
    url,
    canonicalKey,
    assetKey: null,
    kind: entry.kind || 'video',
    filename: tools.naming.filenameFromUrl(url),
    title: naming.title || tools.naming.slugTitleFromUrl(url) || null,
    metadata: naming.metadata,
    pageUrl,
    chaseUrl: entry.chaseUrl || url,
    status: skipped ? 'skipped' : 'failed',
    reason: dropClass,
    dropClass,
    skipReason: skipped ? dropClass : null,
    errorMessage: skipped ? null : `${dropClass}${payload.error && payload.error.message ? `: ${payload.error.message}` : ''}`,
    origin: payload.origin || 'chased',
    chaseDepth: payload.origin === 'direct' ? 0 : 1,
    runId: state.runId,
    sourceTabs,
    sourceTabIds: chaseSourceIds(sourceTabs),
    quality: tools.purity.qualityMarker(entry),
    qualityMetadata: tools.purity.contentQuality(entry),
    statusTime: Date.now(),
    startTime: Date.now(),
    retryCount: 0
  };
  await downloadEngine.storage.updateDownload(id, record);
  safeSendMessage({ action: skipped ? 'downloadSkipped' : 'downloadFailed', downloadId: id, reason: dropClass });
  return id;
}

async function recordChaseDrop(state, payload) {
  const tools = chaseTools();
  const entries = Array.isArray(payload.entry && payload.entry.entries)
    ? payload.entry.entries : [payload.entry || { url: payload.tab.pageUrl }];
  state.drops[payload.dropClass] = (state.drops[payload.dropClass] || 0) + payload.count;
  const claimSources = payload.claim ? [...payload.claim.sources.values()] : [];
  for (const entry of entries) {
    const url = entry.url || entry.canonicalKey || payload.tab.pageUrl;
    if (payload.dropClass === tools.drops.CHASE_LOAD_FAILED ||
        payload.dropClass === tools.drops.CHASE_NO_VIDEO_FOUND) {
      state.displayCandidates.delete(chaseDisplayKey(entry));
    }
    funnelStage(payload.tab.pageUrl, payload.dropClass, 1);
    funnelItem(payload.tab.pageUrl, { url, key: entry.canonicalKey || url, kind: 'video' }, payload.dropClass, payload.dropClass);
    await createChaseDropRecord(state, {
      tab: payload.tab,
      entry,
      dropClass: payload.dropClass,
      error: payload.error,
      origin: 'chased',
      sourceTabs: mergeChaseSources(claimSources, payload.tab)
    });
  }
  logNativeEvent('chase-drop', {
    runId: state.runId,
    pageUrl: redactUrl(payload.tab.pageUrl),
    dropClass: payload.dropClass,
    count: payload.count,
    error: payload.error && payload.error.message || null
  });
}

async function queueDirectItems(state, tab, harvested, kind) {
  const tools = chaseTools();
  const candidates = [...harvested.keep, ...harvested.needsDetail];
  for (const item of candidates) {
    if (!item || !item.url || isSegmentMedia(item)) continue;
    if (kind !== 'auto' && isImageMedia(item)) continue;
    if (looksLikePageUrl(item.url) && !isManifestMedia(item)) continue;
    const identities = tools.purity.contentIdentityKeys(item, item.pageUrl || tab.pageUrl);
    const chasedHit = identities.some(key => state.chasedIdentities.has(key));
    if (chasedHit) {
      const dropClass = tools.purity.previewEvidence(item) ? tools.drops.PREVIEW_SUPERSEDED : tools.drops.DUPLICATE;
      state.deduped += 1;
      state.displayCandidates.delete(directDisplayKey(item, identities));
      funnelStage(tab.pageUrl, dropClass, 1);
      funnelItem(tab.pageUrl, { url: item.url, key: item.canonicalKey || item.url, kind: item.kind }, dropClass, dropClass);
      await tagChaseRecord(state, { identities, sourceTabs: [tab] });
      continue;
    }
    if (tools.purity.previewEvidence(item)) {
      // A listing teaser is not loot. Its owner was offered to the classifier;
      // if no full identity came back, the dead-end stays retryable.
      const owner = item.metadata && item.metadata.detailUrl || item.chaseUrl ||
        tools.naming.previewOwnerUrl(item.url, item.pageUrl || tab.pageUrl) || item.pageUrl || tab.pageUrl;
      await recordChaseDrop(state, {
        tab,
        entry: { ...item, url: owner, chaseUrl: owner },
        dropClass: tools.drops.CHASE_NO_VIDEO_FOUND,
        count: 1,
        error: null
      });
      continue;
    }
    const priorKey = identities.find(key => state.directIdentities.has(key));
    if (priorKey) {
      state.deduped += 1;
      state.displayCandidates.delete(directDisplayKey(item, identities));
      await tagChaseRecord(state, {
        downloadId: state.directIdentities.get(priorKey),
        identities,
        sourceTabs: [tab]
      });
      continue;
    }
    const pageData = harvested.data || { pageMetadata: {} };
    const report = {};
    const id = await downloadEngine.addToQueue({
      url: item.url,
      urls: item.urls || null,
      kind: kind === 'auto' ? classifyMedia(item) : 'video',
      filename: item.filename || tools.naming.filenameFromUrl(item.url),
      title: item.itemTitle || item.title || null,
      sharedFallbackTitle: pageData.pageMetadata.title || null,
      metadata: item.metadata || null,
      contentDispositionName: item.contentDispositionName || item.serverFilename || item.filename || null,
      mimeType: item.mimeType || item.contentType || null,
      size: item.size || null,
      site: item.site || tools.naming.deriveSiteName(tab.pageUrl),
      tags: item.tags || null,
      pageUrl: item.pageUrl || tab.pageUrl,
      tabId: tab.tabId,
      thumbnail: item.thumbnail || null,
      uniqueSuffix: !item.title && !item.itemTitle,
      index: state.nextIndex++,
      scan: true,
      origin: 'direct',
      chaseDepth: 0,
      chaseUrl: item.pageUrl || tab.pageUrl,
      runId: state.runId,
      sourceTabs: [tab],
      sourceTabIds: [tab.tabId],
      quality: tools.purity.qualityMarker(item),
      qualityMetadata: tools.purity.contentQuality(item),
      qualityAlternatives: [item],
      targetFormat: state.targetFormat || null,
      extractAudio: state.extractAudio === true
    }, report);
    if (id && !report.deduped) state.directQueued += 1;
    for (const identity of identities) {
      if (!state.directIdentities.has(identity)) state.directIdentities.set(identity, id);
    }
    await tagChaseRecord(state, { downloadId: id, identities, sourceTabs: [tab] });
    if (report.deduped || report.junk || report.dropClass || report.previewSuperseded) {
      state.displayCandidates.delete(directDisplayKey(item, identities));
    }
    updateChaseDisplay(state);
  }
}

async function knownChaseHosts() {
  const adapters = await loadAdapters().catch(() => null);
  return Object.values(adapters || {}).flatMap(entry => entry.hosts || []);
}

async function handleMsgDownloadScope(request, respond, _sender) {
  const tools = chaseTools();
  const scope = request.scope;
  if (scope !== 'tab' && scope !== 'tabs') {
    respond({ success: false, error: 'downloadScope requires tab or tabs; Mode 1 uses the existing single-item path' });
    return;
  }
  const settings = await chaseSettings();
  const state = createChaseRunState(`chase-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, scope === 'tab' ? 2 : 3);
  state.targetFormat = request.targetFormat || null;
  state.extractAudio = request.extractAudio === true;
  chaseRuns.set(state.runId, state);
  while (chaseRuns.size > CHASE_RUN_LIMIT) chaseRuns.delete(chaseRuns.keys().next().value);
  let tabs;
  if (scope === 'tab') {
    const active = await chrome.tabs.query({ active: true, currentWindow: true });
    const tabId = Number.isFinite(request.tabId) ? request.tabId : (active[0] || {}).id;
    const tab = Number.isFinite(tabId) ? await chrome.tabs.get(tabId).catch(() => null) : null;
    tabs = tab && /^https?:/i.test(tab.url || '') ? [tab] : [];
  } else {
    tabs = (await chrome.tabs.query({})).filter(tab => /^https?:/i.test(tab.url || ''));
  }
  if (tabs.length === 0) {
    state.active = false;
    respond({ success: false, error: 'No open HTTP(S) tab is available to harvest' });
    return;
  }

  const knownHosts = await knownChaseHosts();
  const scheduler = new tools.Scheduler({
    capPerTab: settings.capPerTab,
    poolSize: settings.poolSize,
    loadTimeoutMs: settings.loadTimeoutMs,
    runId: state.runId,
    hooks: {
      classify: (links, pageUrl, options) => tools.classifier.classifyChaseLinks
        ? tools.classifier.classifyChaseLinks(links, pageUrl, options)
        : classifyChaseLinks(links, pageUrl, options),
      probe: async (entry, tab) => {
        const frames = await chaseExecuteFrames(tab.tabId, tools.classifier.peekChasePageInPage, [entry.url, 5000]);
        const proof = frames.map(frame => frame && frame.result).find(result => result && result.ok);
        return proof || { ok: false, ogType: null };
      },
      qualified: async ({ tab, count, candidates }) => {
        state.chased += count;
        addChaseDisplayCandidates(state, candidates.slice(0, settings.capPerTab));
        funnelStage(tab.pageUrl, tools.stages.CHASED, count);
      },
      load: async (entry, tab, claim) => {
        await acquireChaseContext();
        try {
          return await loadChaseDestination(entry, tab, claim, state);
        } catch (error) {
          releaseChaseContext();
          throw error;
        }
      },
      yield: async payload => {
        funnelStage(payload.tab.pageUrl, tools.stages.CHASED_YIELD, 1);
        await queueChaseYield(state, { ...payload, pageData: payload.pageData || (payload.result && payload.result.pageData) });
      },
      drop: payload => recordChaseDrop(state, payload),
      duplicate: async ({ claim, alias }) => {
        state.deduped += 1;
        await tagChaseRecord(state, {
          downloadId: claim.downloadId,
          identities: alias ? [alias] : [claim.key],
          sourceTabs: [...claim.sources.values()]
        });
      },
      close: async ({ tab, claim, result }) => {
        try {
          await closeChaseDestination(state, tab, claim, result);
        } finally {
          releaseChaseContext();
        }
      },
      progress: payload => {
        state.progress.set(String(payload.tabId), payload);
        updateChaseDisplay(state);
        safeSendMessage({ action: 'chaseProgress', ...payload, displayCount: state.displayCount, status: chasePublicStatus(state) });
      },
      starvation: payload => {
        logNativeEvent('chase-starvation', payload);
        console.warn('[chase] classifier-under-selecting', JSON.stringify(payload));
      }
    }
  });

  const summaries = [];
  try {
    for (const source of tabs) {
      state.sourceTabIds.add(source.id);
      state.pageUrls.add(source.url);
      let tab = { tabId: source.id, pageUrl: source.url };
      try {
        const live = await reviveChaseSourceTab(source);
        tab = { tabId: live.id, pageUrl: live.url || source.url };
        await captureSiteAuth(tab.pageUrl, tab.pageUrl).catch(() => {});
        const detailPage = chaseDetailPage(tab.pageUrl);
        const harvested = await harvestChaseContext(tab.tabId, tab.pageUrl, detailPage);
        recordPurityDrops(state, tab.pageUrl, harvested.drops, 'direct');
        const directFull = harvested.keep.filter(item => !chaseTools().purity.previewEvidence(item) &&
          (request.kind === 'auto' || !isImageMedia(item)) && !isSegmentMedia(item) &&
          (!looksLikePageUrl(item.url) || isManifestMedia(item)));
        addDirectDisplayCandidates(state, directFull);
        updateChaseDisplay(state);
        reportRunStart(tab.pageUrl, directFull.length + harvested.needsDetail.length);
        const ownerLinks = harvested.needsDetail.map(item => ({
          url: chaseTools().naming.previewOwnerUrl(item.url, item.pageUrl || tab.pageUrl) || item.pageUrl || tab.pageUrl,
          hasMediaThumb: true,
          title: item.itemTitle || item.title || null,
          metadata: item.metadata || null
        }));
        const summary = await scheduler.runTab({
          ...tab,
          links: [...(harvested.data.links || []), ...ownerLinks],
          chaseDepth: 0,
          classifierOptions: { knownHosts }
        });
        summaries.push(summary);
        await queueDirectItems(state, tab, harvested, request.kind || 'video');
      } catch (error) {
        state.errors.push({ tabId: tab.tabId, pageUrl: tab.pageUrl, error: error.message });
        await recordChaseDrop(state, {
          tab,
          entry: { url: tab.pageUrl },
          dropClass: tools.drops.CHASE_LOAD_FAILED,
          error,
          count: 1
        });
      }
    }
  } finally {
    for (const tabId of [...state.managedTabs]) {
      await chrome.tabs.remove(tabId).catch(() => {});
      chaseContexts.delete(tabId);
      state.managedTabs.delete(tabId);
    }
    state.active = false;
    updateChaseDisplay(state);
  }

  safeSendMessage({ action: 'chaseComplete', status: chasePublicStatus(state) });
  const result = {
    success: true,
    runId: state.runId,
    mode: state.mode,
    tabs: summaries.length,
    directQueued: state.directQueued,
    chased: state.chased,
    chasedYield: state.chasedYield,
    chasedQueued: state.chasedQueued,
    deduped: state.deduped,
    drops: state.drops,
    purityDrops: state.purityDrops,
    displayCount: state.displayCount,
    managedTabs: state.managedTabs.size,
    errors: state.errors,
    status: chasePublicStatus(state)
  };
  logNativeEvent('chase-run', result);
  respond(result);
}

async function handleMsgChaseStatus(request, respond, _sender) {
  let found = null;
  for (const state of chaseRuns.values()) {
    if (Number.isFinite(request.tabId) && state.sourceTabIds.has(request.tabId)) found = state;
    else if (request.pageUrl && state.pageUrls.has(request.pageUrl)) found = state;
    if (request.runId && state.runId === request.runId) found = state;
  }
  respond({ success: true, run: chasePublicStatus(found) });
}

async function handleMsgRetryChase(request, respond, _sender) {
  const tools = chaseTools();
  const all = await downloadEngine.storage.getAllDownloads();
  const record = all.find(entry => entry.id === request.downloadId);
  if (!record) {
    respond({ success: false, error: 'Unknown chase entry' });
    return;
  }
  const state = createChaseRunState(`chase-retry-${Date.now()}`, 2);
  state.targetFormat = record.targetFormat || null;
  state.extractAudio = record.extractAudio === true;
  const url = record.chaseUrl || record.url;
  const tab = {
    tabId: chaseSourceIds(record.sourceTabs)[0] || null,
    pageUrl: record.pageUrl || url
  };
  state.sourceTabIds.add(tab.tabId);
  state.pageUrls.add(tab.pageUrl);
  const entry = { url, canonicalKey: record.canonicalKey || url, title: record.title, metadata: record.metadata || {} };
  const claim = { key: entry.canonicalKey, managedTabId: null, sources: new Map(), aliases: new Set(), downloadId: null };
  claim.sources.set(String(tab.tabId || tab.pageUrl), tab);
  await acquireChaseContext();
  try {
    let timer = null;
    const expiry = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Chase load timed out after ${tools.defaults.loadTimeoutMs}ms`)), tools.defaults.loadTimeoutMs);
      timer.unref?.();
    });
    const result = await Promise.race([loadChaseDestination(entry, tab, claim, state), expiry]).finally(() => clearTimeout(timer));
    if (!result.media) throw new Error(tools.drops.CHASE_NO_VIDEO_FOUND);
    const payload = {
      media: result.media,
      pageUrl: result.pageUrl,
      pageData: result.pageData,
      entry,
      tab,
      claim,
      identities: tools.purity.contentIdentityKeys(result.media, result.pageUrl),
      sourceTabs: mergeChaseSources(record.sourceTabs, tab),
      force: true
    };
    const queued = await queueChaseYield(state, payload);
    if (!queued.id) throw new Error('Could not queue the chase retry');
    await downloadEngine.deleteDownload(record.id).catch(() => {});
    respond({ success: true, downloadId: queued.id });
  } catch (error) {
    await downloadEngine.storage.updateDownload(record.id, {
      status: 'failed',
      reason: tools.drops.CHASE_LOAD_FAILED,
      dropClass: tools.drops.CHASE_LOAD_FAILED,
      errorMessage: error.message
    }).catch(() => {});
    respond({ success: false, error: error.message });
  } finally {
    await closeChaseDestination(state, tab, claim, null);
    releaseChaseContext();
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    mergeChaseSources,
    chaseSourceIds,
    setChasePoolLimit,
    acquireChaseContext,
    releaseChaseContext,
    mintChaseUrlAtDispatch,
    createChaseRunState,
    chasePublicStatus,
    harvestChaseContext,
    getFreshDetectedMedia,
    queueChaseYield,
    createChaseDropRecord,
    handleMsgDownloadScope,
    handleMsgChaseStatus,
    handleMsgRetryChase
  };
}
