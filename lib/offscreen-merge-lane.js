// lib/offscreen-merge-lane.js -- the merged-blob download lane for runtimes
// with no object URLs.
//
// The offscreen-document lane: a service worker cannot mint object URLs, so
// the merged blob is streamed over a runtime port to offscreen-merge.html --
// a document context that can -- which assembles it, starts the download and
// revokes the URL when that download finishes; the worker gets the
// chrome.downloads id back and resolves the path through its ordinary flow.
// The document side lives in offscreen-merge.js; Gecko builds ship no
// chrome.offscreen and keep their working direct path.
//
// Extracted from background.js so the lane can be require()d directly instead
// of reached through a whole-sandbox VM load. Both browser targets still get
// one copy: scripts/build-background.mjs inlines this file into background.js
// between its sentinels. Edit here, then run `node scripts/build-background.mjs`.

// The offscreen-document lane: a service worker cannot mint object URLs, so
// the merged blob is streamed over a runtime port to offscreen-merge.html —
// a document context that can — which assembles it, starts the download and
// revokes the URL when that download finishes; the worker gets the
// chrome.downloads id back and resolves the path through its ordinary flow.
// The document side lives in offscreen-merge.js; Gecko builds ship no
// chrome.offscreen and keep their working direct path.
const OFFSCREEN_MERGE_BATCH_BYTES = 4 * 1024 * 1024;
const OFFSCREEN_MERGE_ANSWER_MS = 120000;

function offscreenMergeLaneAvailable() {
  // The capability matrix (lib/platform-probe.js) is the boot-time source for
  // lane selection; this lane keeps a direct surface read because the merge
  // flow runs inside a vm sandbox whose chrome global does not survive the
  // probe's path walk the way the live runtime's does. The matrix still
  // gates boot-time degradation; this check stays honest per call.
  return Boolean(chrome.offscreen
    && typeof chrome.offscreen.createDocument === 'function'
    && chrome.runtime
    && typeof chrome.runtime.connect === 'function');
}

let offscreenMergeDocument = null;

function resetOffscreenMergeDocument() {
  // hasDocument() is the authority on the next merge. Never let a resolved
  // promise outlive the document it happened to create.
  offscreenMergeDocument = null;
}

async function ensureOffscreenMergeDocument() {
  if (offscreenMergeDocument) {
    return offscreenMergeDocument;
  }
  offscreenMergeDocument = (async () => {
    // hasDocument (Chrome 116+) reuses a document an earlier worker life left
    // open; without it, a duplicate create is the same answer — the document
    // is there, which is all the caller needs.
    if (typeof chrome.offscreen.hasDocument === 'function'
        && await chrome.offscreen.hasDocument()) {
      return;
    }
    try {
      await chrome.offscreen.createDocument({
        url: chrome.runtime.getURL('offscreen-merge.html'),
        reasons: ['BLOBS'],
        justification: 'Merged blob downloads: a service worker cannot call URL.createObjectURL, so the offscreen document mints the blob URL for chrome.downloads.'
      });
    } catch (error) {
      if (!/duplicate/i.test(String((error && error.message) || error))) {
        throw error;
      }
    }
  })().catch((error) => {
    // A failed document must not pin the lane off for the whole worker life.
    resetOffscreenMergeDocument();
    throw error;
  });
  return offscreenMergeDocument;
}

// Streams the staged chunks to the offscreen document, which assembles the
// blob, mints the object URL the service worker lacks, starts the download
// itself and revokes the URL when that download finishes. Returns the
// chrome.downloads id. Throws on any step — the caller falls back to the
// data-URL / source-URL chain and logs which lane died.
function mergeBytesView(part) {
  if (part && part.buffer && typeof part.byteLength === 'number') {
    return new Uint8Array(part.buffer, part.byteOffset || 0, part.byteLength);
  }
  if (part && typeof part.byteLength === 'number') {
    return new Uint8Array(part);
  }
  return new Uint8Array(0);
}

function encodeMergePart(part) {
  let binary = '';
  for (let offset = 0; offset < part.byteLength; offset += 0x8000) {
    binary += String.fromCharCode.apply(null, part.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

async function downloadViaOffscreenDocument(chunks, mime, downloadOptions) {
  await ensureOffscreenMergeDocument();
  let port;
  try {
    port = chrome.runtime.connect();
  } catch (error) {
    resetOffscreenMergeDocument();
    throw error;
  }
  if (port.onDisconnect && typeof port.onDisconnect.addListener === 'function') {
    port.onDisconnect.addListener(resetOffscreenMergeDocument);
  }
  let keepPort = false;
  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      let backstop = null;
      const finish = (fn, value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const revokeRemote = (url) => {
        try { port.postMessage({ type: 'revoke', url }); } catch (error) {
          // The document is gone; its own disconnect cleanup revokes.
        }
      };
      const startBackgroundDownload = (message) => {
        // Offscreen documents do not expose chrome.downloads; the worker owns
        // the download and holds the port until it reaches a terminal state so
        // the document can keep the blob URL alive.
        if (!chrome.downloads || typeof chrome.downloads.download !== 'function') {
          revokeRemote(message.url);
          finish(reject, new Error('chrome.downloads unavailable in the worker'));
          return;
        }
        keepPort = true;
        Promise.resolve().then(() => chrome.downloads.download({
          url: message.url,
          filename: message.filename,
          conflictAction: message.conflictAction || 'uniquify',
          saveAs: false
        })).then((chromeDownloadId) => {
          const onChange = (delta) => {
            if (delta.id !== chromeDownloadId || !delta.state) {
              return;
            }
            const state = delta.state.current;
            if (state !== 'complete' && state !== 'interrupted') {
              return;
            }
            if (backstop !== null) { clearTimeout(backstop); backstop = null; }
            chrome.downloads.onChanged.removeListener(onChange);
            revokeRemote(message.url);
            try { port.disconnect(); } catch (error) { /* already closed */ }
          };
          if (chrome.downloads.onChanged) {
            chrome.downloads.onChanged.addListener(onChange);
          }
          backstop = setTimeout(() => {
            if (chrome.downloads.onChanged) {
              chrome.downloads.onChanged.removeListener(onChange);
            }
            revokeRemote(message.url);
            try { port.disconnect(); } catch (error) { /* already closed */ }
          }, OBJECT_URL_BACKSTOP_MS);
          finish(resolve, chromeDownloadId);
        }).catch((error) => {
          revokeRemote(message.url);
          finish(reject, new Error(String((error && error.message) || error)));
        });
      };
      const onMessage = (message) => {
        if (!message || typeof message !== 'object') {
          return;
        }
        if (message.type === 'saved') {
          finish(resolve, message.chromeDownloadId);
        } else if (message.type === 'blob-url') {
          startBackgroundDownload(message);
        } else if (message.type === 'error') {
          finish(reject, new Error(String(message.message || 'offscreen document refused')));
        }
      };
      const timer = setTimeout(() => {
        finish(reject, new Error(`offscreen document did not answer within ${OFFSCREEN_MERGE_ANSWER_MS}ms`));
      }, OFFSCREEN_MERGE_ANSWER_MS);
      port.onMessage.addListener(onMessage);
      let batch = [];
      let bytes = 0;
      const flush = () => {
        if (!batch.length) { return; }
        port.postMessage({ type: 'chunk-batch', parts: batch.map(encodeMergePart) });
        batch = [];
        bytes = 0;
      };
      try {
        for (const part of chunks) {
          const view = mergeBytesView(part);
          for (let offset = 0; offset < view.byteLength; offset += OFFSCREEN_MERGE_BATCH_BYTES) {
            const slice = view.subarray(offset, Math.min(offset + OFFSCREEN_MERGE_BATCH_BYTES, view.byteLength));
            if (batch.length && bytes + slice.byteLength > OFFSCREEN_MERGE_BATCH_BYTES) {
              flush();
            }
            batch.push(slice);
            bytes += slice.byteLength;
            if (bytes === OFFSCREEN_MERGE_BATCH_BYTES) {
              flush();
            }
          }
        }
        flush();
        port.postMessage({
          type: 'save',
          mime: mime || 'application/octet-stream',
          filename: downloadOptions.filename,
          conflictAction: downloadOptions.conflictAction || 'uniquify'
        });
      } catch (error) {
        finish(reject, error);
      }
    });
  } finally {
    // A closed document must not leave a resolved creation promise cached.
    // Resetting here also covers browsers that deliver onDisconnect late.
    resetOffscreenMergeDocument();
    if (!keepPort) {
      try {
        port.disconnect();
      } catch (error) {
        // A dead port is already the reason the caller is falling back.
      }
    }
  }
}

// M-131: a merged blob's object URL used to die on a 600 s clock whether the
// download had finished or not — an early clock cancelled a still-reading
// download, a late one held bytes for ten minutes. It now dies when the
// download reaches a terminal state; the clock stays only as the backstop for
// a download that never reports one (refused, or a build without the API).
const objectUrlRevocations = new Map();
const OBJECT_URL_BACKSTOP_MS = 600000;

function scheduleObjectUrlRevocation(downloadId, objectUrl) {
  if (!objectUrl) {
    return;
  }
  if (downloadId !== null && downloadId !== undefined &&
      chrome.downloads && chrome.downloads.onChanged) {
    objectUrlRevocations.set(downloadId, objectUrl);
    return;
  }
  setTimeout(() => URL.revokeObjectURL(objectUrl), OBJECT_URL_BACKSTOP_MS);
}

// The typeof guard keeps the module require()able outside a worker (where
// `chrome` is undefined); in the bundle chrome always exists, so this is the
// same listener that ran at this spot before the extraction.
if (typeof chrome !== 'undefined' && chrome.downloads && chrome.downloads.onChanged) {
  chrome.downloads.onChanged.addListener((delta) => {
    const url = objectUrlRevocations.get(delta.id);
    if (url === undefined) {
      return;
    }
    const state = delta.state && delta.state.current;
    if (state === 'complete' || state === 'interrupted') {
      objectUrlRevocations.delete(delta.id);
      try {
        URL.revokeObjectURL(url);
      } catch (error) {
        // Already revoked; nothing left to clean.
      }
    }
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    OFFSCREEN_MERGE_BATCH_BYTES,
    OFFSCREEN_MERGE_ANSWER_MS,
    offscreenMergeLaneAvailable,
    ensureOffscreenMergeDocument,
    resetOffscreenMergeDocument,
    downloadViaOffscreenDocument,
    scheduleObjectUrlRevocation
  };
}
