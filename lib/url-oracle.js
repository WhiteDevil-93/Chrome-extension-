// lib/url-oracle.js — URL space prediction engine (Module O1)
// STATUS: not inlined since e09c1d3 (no call site). Resurrect for numbered-gallery
// completion (proactive neighbour fetching); needs validateCandidate's missing
// engine.probeMedia() repaired, and a per-host politeness cap before it ships.
//
// Takes harvested exemplar URLs and infers the address-space grammar,
// then generates and validates candidate URLs for media that the page
// never revealed. Operates on behalf of the user's authenticated session.
//
// Strategies:
//   a) Enumerated neighbors (n±1, n±2... with configurable halt)
//   b) Numeric sweeps with exponent pacing (dense near known hits)
//   c) Day-window sweeps on dated stems (±N days around observed timestamps)
//   d) Hash-prefix widening (test truncated hash forms)
//
// Validation: cheap probes (HEAD or 16KB ranged GET) through normal lanes.
// Soft-404 detection: content-length clustering, ETag repetition, body sniffing.

const PROBE_SIZE = 16 * 1024; // 16KB for validation probes
const MAX_NEIGHBORS = 10; // default halt for enumerated neighbors
const DAY_WINDOW = 3; // ±3 days around observed timestamps

// Regex patterns for URL slot inference
const NUMERIC_SLOT = /(\d{3,})/; // sequences of 3+ digits
const DATE_SLOT = /(\d{4}[/-]\d{2}[/-]\d{2})/; // YYYY-MM-DD or YYYY/MM/DD
const HASH_SLOT = /([a-f0-9]{8,})/i; // hex hashes (8+ chars)
const SLUG_SLOT = /([a-z0-9-]{5,})/i; // URL slugs (5+ chars)

function inferUrlGrammar(exemplars) {
  // Analyze exemplar URLs to identify fixed stems and varying slots
  if (!exemplars || exemplars.length === 0) {
    return null;
  }

  // Group by host
  const byHost = new Map();
  for (const url of exemplars) {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname;
      if (!byHost.has(host)) {
        byHost.set(host, []);
      }
      byHost.get(host).push(parsed);
    } catch (e) {
      // Skip unparseable URLs
    }
  }

  const grammars = [];
  for (const [host, urls] of byHost.entries()) {
    if (urls.length < 2) {
      // Need at least 2 URLs to infer a pattern
      continue;
    }

    // Find common prefix (fixed stem)
    let commonPrefix = urls[0].pathname;
    for (let i = 1; i < urls.length; i++) {
      commonPrefix = commonPrefixPrefix(commonPrefix, urls[i].pathname);
    }

    // Find varying slots
    const slots = [];
    for (const url of urls) {
      const varying = url.pathname.substring(commonPrefix.length);
      const slotInfo = identifySlot(varying);
      if (slotInfo) {
        slots.push(slotInfo);
      }
    }

    if (slots.length > 0) {
      grammars.push({
        host,
        prefix: commonPrefix,
        slots: dedupeSlots(slots),
        exemplars: urls.length
      });
    }
  }

  return grammars.length > 0 ? grammars : null;
}

function commonPrefixPrefix(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) {
    i++;
  }
  return a.substring(0, i);
}

function identifySlot(varying) {
  if (NUMERIC_SLOT.test(varying)) {
    const match = varying.match(NUMERIC_SLOT);
    return { type: 'numeric', value: match[1], width: match[1].length };
  }
  if (DATE_SLOT.test(varying)) {
    const match = varying.match(DATE_SLOT);
    return { type: 'date', value: match[1] };
  }
  if (HASH_SLOT.test(varying)) {
    const match = varying.match(HASH_SLOT);
    return { type: 'hash', value: match[1], width: match[1].length };
  }
  if (SLUG_SLOT.test(varying)) {
    const match = varying.match(SLUG_SLOT);
    return { type: 'slug', value: match[1] };
  }
  return null;
}

function dedupeSlots(slots) {
  const byType = new Map();
  for (const slot of slots) {
    if (!byType.has(slot.type)) {
      byType.set(slot.type, []);
    }
    byType.get(slot.type).push(slot);
  }
  return Array.from(byType.values()).flat();
}

function generateCandidates(grammar, options = {}) {
  const candidates = [];
  const maxNeighbors = options.maxNeighbors || MAX_NEIGHBORS;
  const dayWindow = options.dayWindow || DAY_WINDOW;

  for (const slot of grammar.slots) {
    if (slot.type === 'numeric') {
      const base = parseInt(slot.value, 10);
      // Enumerated neighbors
      for (let i = 1; i <= maxNeighbors; i++) {
        candidates.push({
          url: grammar.host + grammar.prefix + (base + i).toString().padStart(slot.width, '0'),
          strategy: 'neighbor-plus',
          offset: i
        });
        candidates.push({
          url: grammar.host + grammar.prefix + Math.max(0, base - i).toString().padStart(slot.width, '0'),
          strategy: 'neighbor-minus',
          offset: i
        });
      }
    } else if (slot.type === 'date') {
      // Day-window sweep
      const date = new Date(slot.value);
      if (!isNaN(date.getTime())) {
        for (let i = -dayWindow; i <= dayWindow; i++) {
          if (i === 0) continue;
          const testDate = new Date(date.getTime() + i * 24 * 60 * 60 * 1000);
          const dateStr = testDate.toISOString().split('T')[0];
          candidates.push({
            url: grammar.host + grammar.prefix.replace(slot.value, dateStr),
            strategy: 'day-window',
            offset: i
          });
        }
      }
    } else if (slot.type === 'hash') {
      // Hash-prefix widening: test truncated forms
      const hash = slot.value;
      for (let width = hash.length - 4; width >= 4; width -= 4) {
        candidates.push({
          url: grammar.host + grammar.prefix.replace(hash, hash.substring(0, width)),
          strategy: 'hash-truncate',
          width: width
        });
      }
    }
  }

  return candidates;
}

async function validateCandidate(candidate, engine, downloadTask) {
  // Cheap probe: HEAD or 16KB ranged GET through normal lanes
  try {
    // Try HEAD first
    const headResult = await engine.probeMedia(candidate.url, downloadTask);
    if (headResult && headResult.status === 200 && headResult.size > 0) {
      return { alive: true, size: headResult.size, strategy: 'head' };
    }

    // Fall back to ranged GET
    const getTask = {
      ...downloadTask,
      url: candidate.url,
      totalChunks: 1,
      totalSize: PROBE_SIZE,
      chunkSize: PROBE_SIZE
    };
    const bytes = await engine.downloadChunk(getTask, 0);
    if (bytes && bytes.length > 0) {
      return { alive: true, size: PROBE_SIZE, strategy: 'ranged-get' };
    }

    return { alive: false, strategy: 'probe' };
  } catch (e) {
    // Soft-404 detection
    if (e.status === 404) {
      return { alive: false, strategy: '404' };
    }
    if (e.status === 403) {
      return { alive: false, strategy: '403-hotlink', hotlink: true };
    }
    return { alive: false, strategy: 'error', error: e.message };
  }
}

// Per-host soft-404 classifier cache
const soft404Classifiers = new Map();

function classifySoft404(host, response) {
  // Learn per-host whether 404 responses are generator templates
  if (!soft404Classifiers.has(host)) {
    soft404Classifiers.set(host, { samples: [], classifier: null });
  }

  const classifier = soft404Classifiers.get(host);
  classifier.samples.push(response);

  // After 3 samples, build classifier
  if (classifier.samples.length >= 3 && !classifier.classifier) {
    // Simple classifier: if all samples have same content-length, it's a generator
    const lengths = classifier.samples.map(s => s.contentLength);
    if (lengths.every(l => l === lengths[0])) {
      classifier.classifier = 'generator-template';
    } else {
      classifier.classifier = 'real-404';
    }
  }

  return classifier.classifier;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
  inferUrlGrammar,
  generateCandidates,
  validateCandidate,
  classifySoft404,
  PROBE_SIZE,
  MAX_NEIGHBORS,
  DAY_WINDOW
};
}
