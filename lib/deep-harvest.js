// lib/deep-harvest.js — Content completion probes (Module O3)
// STATUS: not inlined since e09c1d3 (no call site). The first candidate to resurrect:
// wire harvestFrameworkStores into planScraping as a lowest-priority fifth method,
// behind a flag, when funnel summaries show filteredOut high with notPursued dominated
// by SPA-rendered state the sniffer and scrape never surfaced.
//
// Beyond passive detection: actively interrogate the page's own
// client-side state for media arrays, API endpoints, and thumbnail
// transforms that reveal full collections.
//
// Strategies:
//   a) Framework store spelunking: read window.__INITIAL_STATE__,
//      __NEXT_DATA__, __NUXT__, embedded JSON stores
//   b) API endpoint mirroring: replay internal API endpoints the page
//      called, with identical headers through the page lane
//   c) Thumbnail→fullsize inference: learned transforms per-host

// Known framework state objects
const FRAMEWORK_STORES = [
  '__INITIAL_STATE__',
  '__NEXT_DATA__',
  '__NUXT__',
  '__PRELOADED_STATE__',
  '__APP_DATA__',
  'window.__data'
];

// Media array field names to look for
const MEDIA_FIELDS = [
  'mediaItems', 'photos', 'images', 'videos', 'clips',
  'photoSets', 'albums', 'gallery', 'carousel',
  'items', 'assets', 'files', 'attachments'
];

async function harvestFrameworkStores(tabId) {
  // Read framework state objects for media arrays
  if (!tabId) {
    return [];
  }

  try {
    const injection = await chrome.scripting.executeScript({
      target: { tabId },
      func: extractFrameworkMedia
    });

    const result = injection && injection[0] && injection[0].result;
    return result || [];
  } catch (e) {
    // Framework harvest failed
  }

  return [];
}

// In-page function for framework store extraction
function extractFrameworkMedia() {
  const media = [];

  for (const storeName of FRAMEWORK_STORES) {
    let store = null;
    try {
      if (storeName.startsWith('window.')) {
        store = eval(storeName);
      } else {
        store = window[storeName];
      }
    } catch (e) {
      continue;
    }

    if (!store) {
      continue;
    }

    // Search for media arrays in the store
    searchForMedia(store, '', media);
  }

  return media;
}

function searchForMedia(obj, path, results) {
  if (!obj || typeof obj !== 'object') {
    return;
  }

  // Check if this is a media array
  if (Array.isArray(obj) && obj.length > 0) {
    const firstItem = obj[0];
    if (firstItem && typeof firstItem === 'object') {
      // Look for URL fields
      const url = firstItem.url || firstItem.src || firstItem.href ||
                 firstItem.file_url || firstItem.media_url;
      if (url && typeof url === 'string') {
        results.push({
          store: path,
          count: obj.length,
          sampleUrl: url,
          urls: obj.map(item => item.url || item.src || item.href).filter(Boolean)
        });
      }
    }
  }

  // Recurse into object fields
  for (const key of Object.keys(obj)) {
    if (MEDIA_FIELDS.includes(key.toLowerCase())) {
      searchForMedia(obj[key], path + '.' + key, results);
    } else if (typeof obj[key] === 'object' && !Array.isArray(obj[key])) {
      searchForMedia(obj[key], path + '.' + key, results);
    }
  }
}

async function harvestApiEndpoints(tabId, downloadTask) {
  // Replay internal API endpoints the page called
  if (!tabId) {
    return [];
  }

  try {
    const injection = await chrome.scripting.executeScript({
      target: { tabId },
      func: identifyApiEndpoints
    });

    const endpoints = injection && injection[0] && injection[0].result;
    if (!endpoints || endpoints.length === 0) {
      return [];
    }

    // Replay each endpoint through the page lane
    const media = [];
    for (const endpoint of endpoints) {
      const result = await replayEndpoint(tabId, endpoint, downloadTask);
      if (result && result.urls) {
        media.push(...result.urls);
      }
    }

    return media;
  } catch (e) {
    // API harvest failed
  }

  return [];
}

// In-page function to identify API endpoints from resource timing
function identifyApiEndpoints() {
  const endpoints = [];

  try {
    const resources = performance.getEntriesByType('resource');
    for (const res of resources) {
      // Look for JSON API responses
      if (res.initiatorType === 'fetch' || res.initiatorType === 'xhr') {
        if (res.name.includes('/api/') || res.name.includes('.json')) {
          endpoints.push({
            url: res.name,
            type: res.initiatorType
          });
        }
      }
    }
  } catch (e) {
    // Resource timing not available
  }

  return endpoints;
}

async function replayEndpoint(tabId, endpoint, _downloadTask) {
  // Replay an API endpoint through the page lane
  try {
    const injection = await chrome.scripting.executeScript({
      target: { tabId },
      func: fetchEndpoint,
      args: [endpoint.url]
    });

    const result = injection && injection[0] && injection[0].result;
    if (result && result.ok && result.data) {
      // Extract media URLs from API response
      const urls = extractUrlsFromApi(result.data);
      return { urls };
    }
  } catch (e) {
    // Endpoint replay failed
  }

  return null;
}

// In-page function to fetch an API endpoint
function fetchEndpoint(url) {
  return (async () => {
    try {
      const response = await fetch(url, {
        credentials: 'include',
        headers: {
          'Accept': 'application/json'
        }
      });
      if (response.ok) {
        const data = await response.json();
        return { ok: true, data };
      }
      return { ok: false };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  })();
}

function extractUrlsFromApi(data) {
  // Extract media URLs from API response data
  const urls = [];
  if (data && typeof data === 'object') {
    // Look for arrays of media items
    for (const key of Object.keys(data)) {
      if (Array.isArray(data[key])) {
        for (const item of data[key]) {
          if (item && typeof item === 'object') {
            const url = item.url || item.src || item.href ||
                       item.file_url || item.media_url;
            if (url && typeof url === 'string') {
              urls.push(url);
            }
          }
        }
      }
    }
  }
  return urls;
}

// Per-host thumbnail→fullsize transform cache
const thumbTransforms = new Map();

function inferThumbTransform(thumbUrl, fullUrl) {
  // Learn the transform from a known thumb→full pair
  try {
    const thumbParsed = new URL(thumbUrl);
    const fullParsed = new URL(fullUrl);

    // Simple case: different path segments
    if (thumbParsed.pathname !== fullParsed.pathname) {
      thumbTransforms.set(thumbParsed.hostname, {
        type: 'path-replace',
        from: thumbParsed.pathname,
        to: fullParsed.pathname
      });
    }

    // Query param case: different size params
    if (thumbParsed.search !== fullParsed.search) {
      thumbTransforms.set(thumbParsed.hostname, {
        type: 'query-replace',
        from: thumbParsed.search,
        to: fullParsed.search
      });
    }
  } catch (e) {
    // URL parsing failed
  }
}

function applyThumbTransform(thumbUrl) {
  // Apply learned transform to get fullsize URL
  try {
    const parsed = new URL(thumbUrl);
    const transform = thumbTransforms.get(parsed.hostname);

    if (!transform) {
      return null;
    }

    if (transform.type === 'path-replace') {
      parsed.pathname = transform.to;
    } else if (transform.type === 'query-replace') {
      parsed.search = transform.to;
    }

    return parsed.toString();
  } catch (e) {
    // Transform application failed
  }

  return null;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
  harvestFrameworkStores,
  harvestApiEndpoints,
  inferThumbTransform,
  applyThumbTransform,
  thumbTransforms
};
}
