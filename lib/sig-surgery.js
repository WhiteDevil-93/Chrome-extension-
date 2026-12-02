// lib/sig-surgery.js — Signature surgery for expired/manicured URLs (Module O2)
// STATUS: not inlined since e09c1d3 (no call site). Resurrect only for a signed-URL
// host that defeats the R2 page re-harvest: retimestamping fights normalizeMediaUrl's
// signed-URL canon, and stripSignatureParams risks deleting asset identifiers.
//
// Resurrection lanes for signed URLs that failed with expiry signatures:
//   a) Time-parameter massage: shift expiry windows forward
//   b) Signature-optional test: check if path works without sig params
//   c) Range/cache oracle: use browser's own cache to resurrect expired URLs
//
// Per-host verdict caching: 'sig-optional: yes/no/unknown'

// Per-host sig-optional verdict cache
const sigOptionalCache = new Map();

function massageExpiryParams(url) {
  // Attempt to shift expiry parameters forward
  try {
    const parsed = new URL(url);
    let modified = false;

    // Common expiry parameter names
    const expiryParams = ['expires', 'exp', 't', 'timestamp', 'ts'];
    for (const param of expiryParams) {
      const value = parsed.searchParams.get(param);
      if (value) {
        // Try to parse as timestamp
        const num = parseInt(value, 10);
        if (!isNaN(num)) {
          // Shift forward by 1 hour (3600 seconds)
          parsed.searchParams.set(param, (num + 3600).toString());
          modified = true;
        }
      }
    }

    if (modified) {
      return parsed.toString();
    }
  } catch (e) {
    // URL parsing failed
  }

  return null;
}

function stripSignatureParams(url) {
  // Remove signature-related parameters to test sig-optional access
  try {
    const parsed = new URL(url);
    let modified = false;

    // Common signature parameter names
    const sigParams = ['sig', 'signature', 'hmac', 'token', 'auth', 'key'];
    for (const param of sigParams) {
      if (parsed.searchParams.has(param)) {
        parsed.searchParams.delete(param);
        modified = true;
      }
    }

    if (modified) {
      return parsed.toString();
    }
  } catch (e) {
    // URL parsing failed
  }

  return null;
}

async function testSigOptional(url, engine, downloadTask) {
  // Test whether the same path sans signature params serves
  const host = getHost(url);

  // Check cache first
  if (sigOptionalCache.has(host)) {
    return sigOptionalCache.get(host);
  }

  const stripped = stripSignatureParams(url);
  if (!stripped) {
    // No signature params to strip
    sigOptionalCache.set(host, 'no-sig-params');
    return 'no-sig-params';
  }

  try {
    const result = await engine.probeMedia(stripped, downloadTask);
    if (result && result.status === 200 && result.size > 0) {
      sigOptionalCache.set(host, 'sig-optional-yes');
      return 'sig-optional-yes';
    }
  } catch (e) {
    // Stripped URL didn't work
  }

  sigOptionalCache.set(host, 'sig-optional-no');
  return 'sig-optional-no';
}

async function cacheOracleResurrect(url, tabId) {
  // Use browser's own cache to resurrect expired URLs
  // page-lane re-request with cache:'force-cache'
  if (!tabId) {
    return null;
  }

  try {
    const injection = await chrome.scripting.executeScript({
      target: { tabId },
      func: fetchFromCache,
      args: [url]
    });

    const result = injection && injection[0] && injection[0].result;
    if (result && result.ok) {
      return result;
    }
  } catch (e) {
    // Cache fetch failed
  }

  return null;
}

// In-page function for cache oracle
function fetchFromCache(url) {
  return (async () => {
    try {
      const response = await fetch(url, {
        cache: 'force-cache',
        credentials: 'include'
      });
      return {
        ok: response.ok,
        status: response.status,
        size: parseInt(response.headers.get('content-length') || '0', 10)
      };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  })();
}

function getHost(url) {
  try {
    return new URL(url).hostname;
  } catch (e) {
    return url;
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
  massageExpiryParams,
  stripSignatureParams,
  testSigOptional,
  cacheOracleResurrect,
  sigOptionalCache
};
}
