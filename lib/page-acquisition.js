// lib/page-acquisition.js -- the page-context acquisition lane (R2): the
// strongest soldier against hostile hosts. The service-worker fetch loses to
// hosts that fingerprint it; the owning page shares the player's session,
// posture and headers, and a page-history tap (performance resource entries)
// carries the current signed token.
//
// Extracted from background.js: inlined by scripts/build-background.mjs like
// the other lib modules, edit here and run `node scripts/build-background.mjs`.
//
// The `collectPage*` / `fetchMediaBytesInPage` / `witnessMediaLoad` bodies are
// serialized into the page by chrome.scripting.executeScript, so they cannot
// close over anything in this file — that is why the URL pattern is repeated
// inside them on purpose. Everything else here runs in the worker.
//
// Escalation ladder (R2c), strongest first, each step only when the previous
// returned nothing: page-lane fetch -> DOM-witness reload -> SW-fetch HTML
// sweep -> scraper. retryViaPageResolution takes the engine because the
// re-queue tail touches the queue and the ledger.

// The page keeps its own network history. performance.getEntriesByType('resource')
// lists every URL the document fetched, including the media it fetched *before this
// extension existed* — and before the service worker last restarted, which is the
// state the sniffer map cannot recover from. Reading it needs no content script, no
// injection of content.js and no settle wait, so it covers the whole class of tab
// that produced "found 3" out of 16 open tabs.
// Stolen from Video Download Helper's per-tab media history (content/history.js),
// with one difference: VDH builds that list from its own listeners, while Chrome
// already keeps the list inside the page, so reading it is the cheaper answer.
// Serialized into the page by chrome.scripting, so it cannot close over anything:
// the pattern is repeated here on purpose, and the return value is plain JSON.
function collectPageMediaHistory() {
  const found = [];
  const pattern = /\.(mp4|webm|m4v|mkv|mov|mp3|m4a|ogg|opus|m3u8|mpd|gif|jpe?g|png|webp|avif|ts|m2ts|ism)([?#]|$)/i;

  try {
    for (const entry of performance.getEntriesByType('resource')) {
      const name = entry && entry.name;
      const contentType = String(entry.contentType || '');
      const mediaResponse = /^(?:video|audio)\/|mpegurl|dash\+xml/i.test(contentType);
      const mediaElement = /^(?:video|audio|media)$/i.test(String(entry.initiatorType || ''));
      const mediaQuery = /[?&](?:format|type|container)=(?:m3u8|mpd|mp4|webm|mp3|m4a)(?:&|$)/i.test(name || '');
      if (name && (pattern.test(name) || mediaResponse || mediaElement || mediaQuery)) {
        // transferSize is 0 for a cross-origin response without Timing-Allow-Origin,
        // which is the common case; a null size stays "unknown" rather than becoming
        // a 0-byte file that the size filter would then discard.
        found.push({ url: name, size: entry.transferSize > 0 ? entry.transferSize : null });
      }
    }
  } catch (error) {
    // Timing entries are hidden in some sandboxed frames; the DOM pass still runs.
  }

  try {
    const nodes = document.querySelectorAll(
      'video, audio, source, meta[property="og:video"], meta[property="og:video:url"], link[rel="preload"][as="video"]'
    );
    for (const node of nodes) {
      // currentSrc is what is actually playing; src is what the markup asked for.
      // og:video and a video preload are how a player advertises its file without
      // having fetched it yet.
      const value = node.currentSrc || node.src || node.content || node.href;
      if (value) found.push({ url: String(value), size: null });
    }
  } catch (error) {
    // Malformed selector list on an odd document; the timing pass already ran.
  }

  return found;
}

// Serialized into the page by chrome.scripting, so it cannot close over
// anything: the pattern is repeated here on purpose, and the return value is
// the raw HTML string, same contract as the SW fetch path.
function collectPageOuterHtml() {
  return document.documentElement ? document.documentElement.outerHTML : '';
}

// M-123/M-130: the page heap carries the whole body as a data URL and the worker
// atob's its own copy — a huge response is two heaps of it. The cap matches the
// worker's data-URL gate. Declared before fetchMediaBytesInPage, whose serialized
// body reads it, so the ceiling is in scope at the one site that enforces it.
// Serialized into the page by chrome.scripting: fetches the asset in the page's
// own context - same session, same referer posture as the player - and returns
// the bytes as base64 plus the response headers. The SW never touches a byte of
// media when a tab is alive; the page is the stronger soldier.
function fetchMediaBytesInPage(url, startByte, endByte, budgetMs = 120000) {
  const PAGE_FETCH_MAX_BYTES = 128 * 1024 * 1024;
  return (async () => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller && typeof setTimeout === 'function'
      ? setTimeout(() => controller.abort(), budgetMs)
      : null;
    try {
      const headers = {};
      if (Number.isFinite(startByte) && Number.isFinite(endByte)) {
        headers.Range = `bytes=${startByte}-${endByte}`;
      }
      const response = await fetch(url, {
        credentials: 'include', headers,
        ...(controller ? { signal: controller.signal } : {})
      });
      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          retryAfter: response.headers.get('Retry-After') || null
        };
      }
      // Cap before reading: a full-body read that then rejects the cap makes
      // the worker fall back and re-fetch the same range — the page pays for
      // a body nobody will use, twice. Content-Length first, then a bounded
      // stream read that cancels the moment the ceiling is passed.
      const declared = Number(response.headers.get('Content-Length'));
      if (Number.isFinite(declared) && declared > PAGE_FETCH_MAX_BYTES) {
        return {
          ok: false,
          error: `body ${declared} bytes exceeds the page fetch cap`
        };
      }
      let blob;
      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const parts = [];
        let size = 0;
        for (;;) {
          const piece = await reader.read();
          if (piece.done) {
            break;
          }
          parts.push(piece.value);
          size += piece.value.byteLength;
          if (size > PAGE_FETCH_MAX_BYTES) {
            try { await reader.cancel(); } catch (cancelError) { /* best effort */ }
            return {
              ok: false,
              error: `body over ${size} bytes exceeds the page fetch cap`
            };
          }
        }
        blob = new Blob(parts, { type: response.headers.get('Content-Type') || '' });
      } else {
        blob = await response.blob();
      }
      // M-123: the page heap carries the whole body as a data URL and the
      // worker atob's its own copy — a huge response is two heaps of it. The
      // cap matches the worker's data-URL gate (M-130). Safety net for
      // chunked responses whose Content-Length was absent or a lie.
      if (blob.size > PAGE_FETCH_MAX_BYTES) {
        return {
          ok: false,
          error: `body ${blob.size} bytes exceeds the page fetch cap`
        };
      }
      const base64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
      const prefix = base64.indexOf(',');
      return {
        ok: true,
        status: response.status,
        contentType: response.headers.get('Content-Type') || '',
        contentRange: response.headers.get('Content-Range') || '',
        base64: prefix >= 0 ? base64.slice(prefix + 1) : base64
      };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  })();
}

// Serialized into the page by chrome.scripting: the manifest fetch, in the
// page's own session. A worker fetch that Cloudflare/CORS kills at the socket
// still works here because it is the page talking to its own origin.

function fetchTextInPage(url, budgetMs = 120000) {
  const PAGE_TEXT_MAX_BYTES = 4 * 1024 * 1024;
  return (async () => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller && typeof setTimeout === 'function'
      ? setTimeout(() => controller.abort(), budgetMs)
      : null;
    try {
      const response = await fetch(url, {
        credentials: 'include',
        ...(controller ? { signal: controller.signal } : {})
      });
      const declared = Number(response.headers.get('Content-Length'));
      if (Number.isFinite(declared) && declared > PAGE_TEXT_MAX_BYTES) {
        if (controller) controller.abort();
        return { ok: false, status: response.status,
          error: `body ${declared} bytes exceeds the page text cap` };
      }
      if (response.body && typeof response.body.getReader === 'function' &&
          typeof TextDecoder === 'function') {
        const reader = response.body.getReader();
        const parts = [];
        let size = 0;
        for (;;) {
          const piece = await reader.read();
          if (piece.done) break;
          parts.push(piece.value);
          size += piece.value.byteLength;
          if (size > PAGE_TEXT_MAX_BYTES) {
            try { await reader.cancel(); } catch (cancelError) { /* best effort */ }
            return { ok: false, status: response.status,
              error: `body over ${size} bytes exceeds the page text cap` };
          }
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) {
          bytes.set(part, offset);
          offset += part.byteLength;
        }
        return {
          ok: response.ok,
          status: response.status,
          contentType: response.headers.get('Content-Type') || '',
          text: new TextDecoder().decode(bytes)
        };
      }
      // Legacy page without a readable stream: retain the old fallback, but
      // never present its post-read slice as proof of a bounded network read.
      const text = await response.text();
      return {
        ok: response.ok,
        status: response.status,
        contentType: response.headers.get('Content-Type') || '',
        text: text.slice(0, PAGE_TEXT_MAX_BYTES),
        truncated: text.length > PAGE_TEXT_MAX_BYTES
      };
    } catch (error) {
      return { ok: false, status: 0, error: String((error && error.message) || error) };
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  })();
}

// Same lane as fetchBytesInPageContext, but for the manifest text every HLS
// and DASH run starts with. Returns null when the tab is gone, the page fetch
// fails, or the request outruns its budget - the caller keeps its own retry.
async function fetchTextInPageContext(tabId, url, budgetMs) {
  if (!Number.isFinite(tabId)) return null;
  const budget = Number.isFinite(budgetMs) && budgetMs > 0
    ? budgetMs
    : FETCH_CHUNK_TIMEOUT_MS * fetchWindowScale();
  let timer = null;
  const expiry = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), budget);
  });
  let settled = false;
  const roundTrip = Promise.resolve()
    .then(() => chrome.scripting.executeScript({
      target: { tabId },
      func: fetchTextInPage,
      args: [url, budget]
    }))
    .then((value) => { settled = true; injection = value; return value; },
      () => { settled = true; return null; });
  let injection = null;
  try {
    injection = await Promise.race([roundTrip, expiry]);
  } finally {
    clearTimeout(timer);
  }
  // A timer can beat a promise that was a turn from resolving (a sandbox whose
  // timers are microtasks does exactly that). Give the round trip a few turns.
  for (let turn = 0; turn < 8 && !settled; turn++) {
    await Promise.resolve();
  }
  if (!settled) return null;
  const result = injection && injection[0] && injection[0].result;
  if (!result || !result.ok || typeof result.text !== 'string') return null;
  return result.text;
}

// Serialized into the page by chrome.scripting: asks the browser to load the
// asset with its own headers and posture - the one lane nothing fingerprints.
// The probe element is removed after the verdict. Returns { ok } only.
// M-123: same ceiling as the worker's data-URL gate (M-130).
function witnessMediaLoad(url) {
  return (async () => {
    // M-124: callers filter schemes today; the probe itself is a request the
    // page makes, so a javascript:/data:/file: URL must not reach src.
    let witnessProtocol = '';
    try {
      witnessProtocol = new URL(String(url || ''), document.baseURI).protocol;
    } catch (error) {
      return { ok: false, scheme: 'unparseable' };
    }
    if (witnessProtocol !== 'http:' && witnessProtocol !== 'https:') {
      return { ok: false, scheme: witnessProtocol };
    }
    const isVideo = /.(mp4|webm|m4v|mkv|mov|ts|m2ts|ism)([?#]|$)/i.test(String(url || ''));
    const probe = document.createElement(isVideo ? 'video' : 'img');
    if (isVideo) {
      probe.preload = 'auto';
      probe.muted = true;
      probe.playsInline = true;
    }
    probe.style.display = 'none';
    probe.alt = '';
    document.body.appendChild(probe);
    try {
      return await new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ ok: false, timeout: true }), 10000);
        const done = (ok) => { clearTimeout(timer); resolve({ ok }); };
        if (isVideo) {
          probe.addEventListener('loadeddata', () => done(true), { once: true });
          probe.addEventListener('error', () => done(false), { once: true });
        } else {
          probe.addEventListener('load', () => done(true), { once: true });
          probe.addEventListener('error', () => done(false), { once: true });
        }
        probe.src = String(url || '');
      });
    } finally {
      probe.remove();
    }
  })();
}

async function fetchHtmlInPageContext(tabId) {
  const injection = await chrome.scripting.executeScript({
    target: { tabId },
    func: collectPageOuterHtml
  });
  const result = injection && injection[0] && injection[0].result;
  return typeof result === 'string' && result ? result : null;
}

// Page-context fetch lane (R2): the asset is fetched inside the owning tab —
// same session, same posture as the player. The SW never touches a byte of
// media when a tab is alive. Returns null when the tab is gone or the page
// refuses the load; the caller falls back to the SW fetch.
async function fetchBytesInPageContext(tabId, url, startByte, endByte, budgetMs) {
  if (!Number.isFinite(tabId)) return null;
  // The page fetch has no deadline of its own and executeScript waits on it:
  // a hung CDN request would park a concurrency slot forever. Race the round
  // trip against the chunk budget and treat a timeout as "lane unavailable" so
  // the caller falls through to the SW lane, which re-fetches the same range.
  const budget = Number.isFinite(budgetMs) && budgetMs > 0
    ? budgetMs
    : FETCH_CHUNK_TIMEOUT_MS * fetchWindowScale();
  let timer = null;
  const expiry = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), budget);
  });
  let settled = false;
  let injection = null;
  let failure = null;
  const roundTrip = Promise.resolve()
    .then(() => chrome.scripting.executeScript({
      target: { tabId },
      func: fetchMediaBytesInPage,
      args: [url, startByte, endByte, budget]
    }))
    .then((value) => { settled = true; injection = value; return value; },
      (error) => { settled = true; failure = error; return null; });
  try {
    await Promise.race([roundTrip, expiry]);
  } finally {
    clearTimeout(timer);
  }
  // A timer can beat a promise that was a turn from resolving (a sandbox whose
  // timers are microtasks does exactly that). Give the round trip a few turns
  // before declaring the lane unavailable.
  for (let turn = 0; turn < 8 && !settled; turn++) {
    await Promise.resolve();
  }
  if (!settled) return null;
  if (failure) return null;
  if (!injection) return null;
  const result = injection && injection[0] && injection[0].result;
  if (!result) return null;
  if (!result.ok) {
    return { ok: false, status: Number.isFinite(result.status) ? result.status : 0, retryAfter: result.retryAfter || null };
  }
  let bytes = null;
  try {
    const bin = atob(String(result.base64 || ''));
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch (error) {
    bytes = null;
  }
  if (!bytes) return null;
  return {
    ok: true,
    status: Number.isFinite(result.status) ? result.status : 200,
    contentType: result.contentType || '',
    contentRange: result.contentRange || '',
    bytes
  };
}

// The probe, taken inside the page for the same reason the bytes are: an onion
// host answers the worker's anonymous HEAD with the sign-in page, so the probe
// would call a live stream "text/html" and the chunk lane would never run.
// Serialized by chrome.scripting, so it closes over nothing.
function probeMediaHeaders(url) {
  return (async () => {
    try {
      const head = await fetch(url, { method: 'HEAD', credentials: 'include' });
      const length = head.headers.get('Content-Length');
      const type = head.headers.get('Content-Type') || '';
      if (head.ok && length && Number(length) > 0) {
        return {
          status: head.status,
          size: Number(length),
          supportsRange: head.headers.get('Accept-Ranges') === 'bytes',
          contentType: type
        };
      }
      const ranged = await fetch(url, { headers: { Range: 'bytes=0-0' }, credentials: 'include' });
      const rangedType = ranged.headers.get('Content-Type') || type;
      if (ranged.status >= 400) {
        return { status: ranged.status, size: 0, supportsRange: false, contentType: rangedType };
      }
      if (ranged.status === 206) {
        const total = (ranged.headers.get('Content-Range') || '').match(/\/(\d+)\s*$/);
        return { status: 206, size: total ? Number(total[1]) : 0, supportsRange: true, contentType: rangedType };
      }
      return { status: ranged.status, size: 0, supportsRange: false, contentType: rangedType };
    } catch (error) {
      return { status: 0, size: 0, supportsRange: false, contentType: '' };
    }
  })();
}

/* exported probeMediaInPage */
// The page-lane probe. Null when the tab is gone or the injection fails; a status
// 0 answer means the page fetch itself was refused, never a verdict on the URL.
async function probeMediaInPage(tabId, url) {
  if (!Number.isFinite(tabId)) return null;
  let injection = null;
  try {
    injection = await chrome.scripting.executeScript({
      target: { tabId },
      func: probeMediaHeaders,
      args: [url]
    });
  } catch (error) {
    return null;
  }
  const result = injection && injection[0] && injection[0].result;
  if (!result || typeof result !== 'object') return null;
  return {
    status: Number.isFinite(result.status) ? result.status : 0,
    size: Number.isFinite(result.size) ? result.size : 0,
    supportsRange: result.supportsRange === true,
    contentType: result.contentType || ''
  };
}

// DOM-witness re-load (R3): the browser performs the load with its own
// headers and posture — the one lane nothing fingerprints. Returns the
// witness's verdict, or null when the tab is gone.
async function domWitnessReload(tabId, url) {
  if (!Number.isFinite(tabId)) return null;
  let injection = null;
  try {
    injection = await chrome.scripting.executeScript({
      target: { tabId },
      func: witnessMediaLoad,
      args: [url]
    });
  } catch (error) {
    return null;
  }
  const result = injection && injection[0] && injection[0].result;
  return result && typeof result === 'object' ? result : null;
}

// Re-harvest through the page-context lane of the owning tab: the history tap
// reads the page's own resource history, which carries the current signed token.
// Returns the fresh URLs for the same asset (the signed URL rotates, the
// asset-identity does not). Empty when the tab is gone or the tap finds nothing.
async function reHarvestFromOwningTab(tabId, downloadTask) {
  let injection = null;
  try {
    injection = await chrome.scripting.executeScript({
      target: { tabId },
      func: collectPageMediaHistory
    });
  } catch (error) {
    return [];
  }
  const collected = injection && injection[0] && injection[0].result;
  if (!Array.isArray(collected)) return [];
  const dead = String(downloadTask.url || '');
  const fresh = [];
  const seen = new Set();
  for (const item of collected) {
    const url = String(item && item.url || '');
    if (!/^https?:/i.test(url)) continue;
    // A fresh token IS a different URL, even when it normalizes to the same
    // canonical key: the whole point of the re-harvest is the new credential.
    if (url === dead || seen.has(url)) continue;
    seen.add(url);
    fresh.push({ url, size: item.size === undefined ? null : item.size, mimeType: '' });
  }
  // Keep the manifest in the harvest. Returning only progressive files here
  // discarded the player's full HLS stream whenever a trailer was also present;
  // page resolution then re-queued the trailer and saved a 15–40 second clip.
  // The caller ranks the complete candidate set and retains the sex.com
  // unsigned-master fallback described below.
  return fresh;
}

/* exported mediaUrlInHtml */
// The first media URL named by an HTML wrapper: meta refresh, og:video, a
// <video>/<source> src, or a JSON-LD contentUrl. Used only when a stream
// endpoint answered HTML and the owning page named nothing — some endpoints
// answer a stub that carries the file instead of the player.
async function mediaUrlInHtml(url) {
  const response = await fetchWithTimeout(url, {
    timeoutMs: FETCH_PAGE_TIMEOUT_MS,
    headers: await mediaHeadersFor(url, url),
    credentials: 'include'
  });
  if (!response.ok) {
    return null;
  }
  const html = decodeMediaText(await response.text());
  const base = response.url || url;
  const patterns = [
    /<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"'\s>]+)/i,
    /<meta[^>]+(?:property|name)=["'](?:og:video(?::url)?|twitter:player:stream)["'][^>]+content=["']([^"']+)/i,
    /<(?:video|source)[^>]+src=["']([^"']+)/i,
    /"(?:contentUrl|file|hls|mp4|videoUrl)"\s*:\s*"([^"]+\.(?:mp4|m3u8|mpd|webm)[^"]*)"/i
  ];
  for (const pattern of patterns) {
    const hit = html.match(pattern);
    if (!hit || !hit[1]) continue;
    try {
      // Escaped slashes from embedded JSON, same as mediaUrlInHtml: without the
      // unescape every such hit fails resolution and the page reads as empty.
      const resolved = new URL(hit[1].replace(/&amp;/g, '&').replace(/\\\//g, '/'), base).href;
      if (/^https?:/i.test(resolved) && resolved !== url) {
        return resolved;
      }
    } catch (error) {
      // Next pattern.
    }
  }
  return null;
}

// Absolute media links in a page body, whatever attribute syntax carries them
// (src=, data-src=, JSON blobs). Used by the page-resolution retry only.
async function mediaLinksInPage(pageUrl) {
  const response = await fetchWithTimeout(pageUrl, {
    timeoutMs: FETCH_PAGE_TIMEOUT_MS,
    headers: await authHeadersFor(pageUrl),
    credentials: 'include'
  });
  if (!response.ok) {
    // Returning [] over a 403/503 used to look like "the page has no media
    // links" — the same silence that made bot-walls read as empty pages.
    console.warn('media link scan got HTTP', response.status, 'for', pageUrl);
    return [];
  }
  const html = decodeMediaText(await response.text());
  notePaywall(pageUrl, html);
  const out = [];
  const seen = new Set();
  const pattern = /(?:https?:)?\/\/[^"'\s<>\\]+?\.(?:mp4|webm|m4v|mkv|mov|m3u8|mpd|mp3|m4a|ogg|opus)(?:[?#][^"'\s<>\\]*)?/gi;
  let match;
  while ((match = pattern.exec(html)) !== null) {
    let url = match[0];
    if (url.startsWith('//')) {
      url = 'https:' + url;
    }
    const clean = url.replace(/[),;]+$/, '');
    if (seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    out.push({ url: clean, size: 0, mimeType: '' });
  }
  return out;
}

// Resolves a queued page to the media it embeds and re-queues that, once per
// task. Returns false when the page names nothing the engine can fetch, so the
// caller's original failure still stands.
async function retryViaPageResolution(engine, downloadTask, pageOverride) {
  if (downloadTask.resolvedFromPage) {
    return false;
  }
  downloadTask.resolvedFromPage = true;

  // A signed CDN link is not a page, so the caller can name the page to read
  // instead of the failing URL. Without this the re-resolution re-fetches the dead
  // CDN path, which is exactly what 403'd a moment ago.
  const page = pageOverride || downloadTask.url;

  // The re-harvest runs through the page-context lane of the owning tab first:
  // the history tap reads the page's own resource history, which carries the
  // current signed token. A tab that is gone (closed, crashed, or navigated)
  // falls back to the SW-fetch HTML sweep.
  const tabId = Number.isFinite(downloadTask.tabId) ? downloadTask.tabId : null;
  let found = [];
  if (tabId != null) {
    found = await engine.reHarvestFromOwningTab(tabId, downloadTask).catch(() => []);
  }
  if (found.length === 0) {
    // The scraper skips URLs the sniffer already recorded for the tab, which is
    // exactly the case here (the page's own preview is always sniffed). So read
    // the page directly and sweep it for media links instead of asking the
    // scraper, whose de-duplication would hide them.
    found = await engine.mediaLinksInPage(page).catch(() => []);
  }
  if (found.length === 0) {
    // For onion URLs, the scraper must use tab context (SW fetch fails).
    // For clearnet URLs, resolvePageToMedia is fine.
    let viaScraper = null;
    if (isOnionUrl(page) && tabId != null) {
      viaScraper = await engine.videoScraper.scrapeVideoPage(page, tabId).catch(() => null);
    } else {
      viaScraper = await resolvePageToMedia(page).catch(() => null);
    }
    if (!viaScraper || !viaScraper.url) {
      return false;
    }
    found.push({ url: viaScraper.url, size: 0 });
  }
  // Rank the complete candidate set: a trailer or heat-preview beside the
  // player's manifest must not win merely because it appeared first. Keep the
  // sex.com exception: its signed master can 403 while the plain mp4 works.
  const candidates = found.filter(entry => !isImageMedia(entry));
  const best = pickBestCandidate(candidates);
  const progressive = candidates.filter(entry =>
    !isManifestMedia(entry) && !PREVIEW_URL_PATTERN.test(entry.url || ''));
  const target = (best && SEXCOM_MASTER_URL.test(best.url || '') && progressive.length > 0)
    ? progressive[0].url
    : (best || {}).url;
  if (!target) {
    return false;
  }
  if (String(target || '') === String(downloadTask.url || '')) {
    return false;
  }
  const key = normalizeMediaUrl(target);
  if (key) {
    await forgetDownloadKey(key);
  }
  const fromOwnerPage = String(page) !== String(downloadTask.pageUrl || downloadTask.url);
  await engine.addToQueue({
    url: target,
    filename: filenameFromUrl(target),
    // A different page means the old name was the listing's; the owner page's
    // slug names this film instead.
    title: fromOwnerPage
      ? (slugTitleFromUrl(page) || downloadTask.title || null)
      : (downloadTask.title || null),
    pageUrl: page,
    force: true
  });
  await engine.updateDownloadIgnoreMissing(downloadTask.id, {
    status: 'skipped',
    skipReason: 'resolved-to-media',
    savedPath: null
  });
  recordRunOutcome(downloadTask.pageUrl, downloadTask.canonicalKey, 'skipped', 'resolved-to-media', downloadTask.url);
  noteRunSettled(downloadTask.pageUrl);
  safeSendMessage({
    action: 'downloadProgress',
    downloadId: downloadTask.id,
    progress: 0,
    label: 'resolved to media, re-queued'
  });
  return true;
}


if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    collectPageMediaHistory,
    collectPageOuterHtml,
    fetchMediaBytesInPage,
    fetchTextInPage,
    witnessMediaLoad,
    fetchHtmlInPageContext,
    fetchBytesInPageContext,
    fetchTextInPageContext,
    domWitnessReload,
    reHarvestFromOwningTab,
    mediaLinksInPage,
    retryViaPageResolution
  };
}
