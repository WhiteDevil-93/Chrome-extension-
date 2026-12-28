'use strict';

// Offscreen document: the download leg the service worker cannot run alone.
//
// A Chrome MV3 service worker has no URL.createObjectURL (the static lives in
// document contexts only), so a merged download blob — the chunks the engine
// staged in IndexedDB — has no URL to hand chrome.downloads. An offscreen
// document is a real document context that can: the worker streams bounded
// base64 batches over a runtime port (Chrome messages use JSON), this
// document assembles the blob, mints the blob: URL, starts the download
// itself, and revokes the URL when that download reaches a terminal state.
// Keeping URL, download and revocation in one context is the documented
// offscreen pattern and leaves no cross-context lifetime to reason about.
//
// Protocol, one port per merge:
//   worker -> document: { type: 'chunk-batch', parts: [base64, ...] }  (1..n)
//   worker -> document: { type: 'save', mime, filename, conflictAction }
//   document -> worker: { type: 'saved', chromeDownloadId } | { type: 'error', message }
//
// The document closes itself once every port has disconnected and no download
// it started is still running; the next merge recreates it (background.js
// re-probes with chrome.offscreen.hasDocument). Gecko builds ship no
// chrome.offscreen and never open this document — their event page creates
// object URLs directly.

const OFFSCREEN_CLOSE_GRACE_MS = 30000;

const activePorts = new Set();
const activeDownloads = new Map(); // chromeDownloadId -> { url }
const backgroundDownloadUrls = new Set(); // no chrome.downloads here: the worker downloads
let closeTimer = null;

function scheduleClose() {
  if (closeTimer !== null) {
    clearTimeout(closeTimer);
    closeTimer = null;
  }
  if (activePorts.size > 0 || activeDownloads.size > 0 || backgroundDownloadUrls.size > 0) {
    return;
  }
  closeTimer = setTimeout(() => {
    closeTimer = null;
    if (activePorts.size === 0 && activeDownloads.size === 0 && backgroundDownloadUrls.size === 0) {
      try {
        chrome.offscreen.closeDocument();
      } catch (error) {
        // A close that races the worker's next merge costs nothing: the next
        // createDocument call finds no document and makes one.
      }
    }
  }, OFFSCREEN_CLOSE_GRACE_MS);
}

function cancelClose() {
  if (closeTimer !== null) {
    clearTimeout(closeTimer);
    closeTimer = null;
  }
}

chrome.runtime.onConnect.addListener((port) => {
  activePorts.add(port);
  cancelClose();
  // Each entry is a browser-managed Blob containing one decoded batch. Raw
  // Uint8Arrays do not accumulate in this array while a large merge arrives.
  const parts = [];
  const portBackgroundUrls = new Set();

  port.onMessage.addListener((message) => {
    if (!message || typeof message !== 'object') {
      return;
    }
    if (message.type === 'chunk-batch') {
      const batch = [];
      for (const part of message.parts || []) {
        if (typeof part !== 'string') {
          batch.push(part);
          continue;
        }
        const binary = atob(part);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
          bytes[i] = binary.charCodeAt(i);
        }
        batch.push(bytes);
      }
      if (batch.length) {
        // Blob is the spill boundary: the browser owns the batch bytes and the
        // temporary decoded array can be collected after this callback.
        parts.push(new Blob(batch));
        batch.length = 0;
      }
      return;
    }
    if (message.type === 'revoke') {
      const url = message.url;
      if (url) {
        portBackgroundUrls.delete(url);
        backgroundDownloadUrls.delete(url);
        try {
          URL.revokeObjectURL(url);
        } catch (error) {
          // Already revoked.
        }
      }
      scheduleClose();
      return;
    }
    if (message.type === 'save') {
      // The bytes are staging data the worker already has in its own store;
      // keep them for a retry under a different filename, but never grow past
      // the merge that asked for them.
      try {
        const blob = new Blob(parts, { type: message.mime || 'application/octet-stream' });
        // The final Blob owns its inputs now; do not keep a second array of
        // references alive for the lifetime of the port/download.
        parts.length = 0;
        const url = URL.createObjectURL(blob);
        if (!chrome.downloads || typeof chrome.downloads.download !== 'function') {
          // Offscreen documents do not get chrome.downloads. Keep the blob URL
          // alive here and let the service worker start the download; the
          // worker sends {type:'revoke'} when Chrome reports a terminal state.
          portBackgroundUrls.add(url);
          backgroundDownloadUrls.add(url);
          port.postMessage({
            type: 'blob-url',
            url,
            filename: message.filename,
            conflictAction: message.conflictAction || 'uniquify'
          });
          return;
        }
        const options = {
          url,
          filename: message.filename,
          conflictAction: message.conflictAction || 'uniquify',
          saveAs: false
        };
        chrome.downloads.download(options).then((chromeDownloadId) => {
          activeDownloads.set(chromeDownloadId, { url });
          const onChange = (delta) => {
            if (delta.id !== chromeDownloadId || !delta.state) {
              return;
            }
            const state = delta.state.current;
            if (state !== 'complete' && state !== 'interrupted') {
              return;
            }
            chrome.downloads.onChanged.removeListener(onChange);
            const entry = activeDownloads.get(chromeDownloadId);
            activeDownloads.delete(chromeDownloadId);
            if (entry) {
              try {
                URL.revokeObjectURL(entry.url);
              } catch (error) {
                // Already revoked; nothing left to clean.
              }
            }
            scheduleClose();
          };
          chrome.downloads.onChanged.addListener(onChange);
          port.postMessage({ type: 'saved', chromeDownloadId });
        }).catch((error) => {
          try {
            URL.revokeObjectURL(url);
          } catch (revokeError) {
            // The download never started; nothing holds the blob.
          }
          port.postMessage({
            type: 'error',
            message: String((error && error.message) || error)
          });
        });
      } catch (error) {
        port.postMessage({
          type: 'error',
          message: String((error && error.message) || error)
        });
      }
    }
  });

  port.onDisconnect.addListener(() => {
    activePorts.delete(port);
    parts.length = 0;
    // The worker holds the port until the download reaches a terminal state.
    // An unexpected disconnect means no one will revoke these; do it here.
    for (const url of portBackgroundUrls) {
      backgroundDownloadUrls.delete(url);
      try {
        URL.revokeObjectURL(url);
      } catch (error) {
        // Already revoked.
      }
    }
    portBackgroundUrls.clear();
    scheduleClose();
  });
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { OFFSCREEN_CLOSE_GRACE_MS };
}