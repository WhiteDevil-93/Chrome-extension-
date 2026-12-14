#!/usr/bin/env node
// Live service-worker probe: ask the running worker what it currently knows.
//
//   node scripts/sw-probe.mjs [--port 9224]
//
// Read-only. It evaluates one expression inside the extension's own service
// worker over CDP — the same handle live-index-audit.mjs uses — and prints the
// answer. It exists because three questions about the crawl-ahead governor can
// only be answered inside the worker: whether the hub session it holds is valid,
// what backlog number it would read before queueing, and whether the worker's own
// fetch of a Cloudflare-fronted listing is accepted or refused. None of them are
// visible from the hub's side, and none of them are worth a full crawl to find out.
import { findWorker, evaluate } from './sw-harness.mjs';

const PORT = Number(process.env.CDP_PORT || 9224);
const target = await findWorker(PORT);
const expression = `(async () => {
  const LISTING = 'https://justthegays.tv/playlists';
  const internals = (typeof ABLIERATED_INTERNALS === 'function') ? ABLIERATED_INTERNALS() : {};
  const settings = await chrome.storage.local.get(['useHub', 'hubUrl', 'hubToken']);
  const out = {
    build: (typeof ABLIERATED_BUILD !== 'undefined') ? ABLIERATED_BUILD.digest : null,
    internals: Object.keys(internals).filter((k) => typeof internals[k] === 'function').length + ' fns',
    consts: {
      HUB_GATE_MAX_DEPTH: internals.HUB_GATE_MAX_DEPTH || null,
      CARD_CRAWL_DESCEND_MAX_PAGES: internals.CARD_CRAWL_DESCEND_MAX_PAGES || null,
      CARD_CRAWL_CARD_LEDGER_MAX: internals.CARD_CRAWL_CARD_LEDGER_MAX || null,
      LIBRARY_PREVIEW_FLOOR_BYTES: internals.LIBRARY_PREVIEW_FLOOR_BYTES || null
    },
    settings: { useHub: settings.useHub, hubUrl: settings.hubUrl, hubToken: settings.hubToken ? 'present' : 'absent' }
  };
  try {
    out.backlog = await internals.hubQueueBacklog(settings);
  } catch (error) {
    out.backlogError = String((error && error.message) || error).slice(0, 160);
  }
  try {
    const headers = (typeof internals.collectCardCrawlLinks === 'function') ? {} : {};
    const response = await fetch(LISTING, { credentials: 'include', headers });
    out.fetchStatus = response.status;
    if (response.ok) {
      const html = await response.text();
      out.htmlBytes = html.length;
      out.videoLinks = internals.extractVideoPageLinks(html, LISTING).length;
      out.shelfLinks = internals.extractListingPageLinks(html, LISTING).length;
    }
  } catch (error) {
    out.fetchError = String((error && error.message) || error).slice(0, 160);
  }
  return JSON.stringify(out);
})()`;
const raw = await evaluate(target.webSocketDebuggerUrl, expression, 60000);
console.log(raw);
process.exit(0);
