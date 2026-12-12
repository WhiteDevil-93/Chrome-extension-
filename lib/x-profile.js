/* exported resolveXProfile */
// X profiles are timelines, not yt-dlp video URLs. Resolve only the matching
// open profile tab; another X tab's session/history is not this user's media.
const xProfileHosts = (typeof module !== 'undefined' && module.exports)
  ? require('./host-normalizer.js')
  : { normalizeHost, hostFromUrl };

function xProfileName(value) {
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol) || !['x.com', 'twitter.com'].includes(xProfileHosts.normalizeHost(url.host))) return null;
    const match = url.pathname.match(/^\/([a-z0-9_]{1,15})(?:\/media)?\/?$/i);
    if (!match || /^(home|explore|search|notifications|messages|settings|i|intent|login|logout)$/i.test(match[1])) return null;
    return match[1].toLowerCase();
  } catch (error) {
    return null;
  }
}

// Serialized into the page: no closure dependencies. X renders only the posts
// near the viewport and fetches a video only when its post approaches the
// screen, so a static read of the DOM sees one or two videos no matter how long
// the timeline is. The only honest harvest is to scroll: collect, advance one
// viewport, wait for the next slice to render, repeat until several viewports
// in a row add nothing (end of timeline or an X "Retry" wall).
//
// The author check stays: recommendations, ads and quoted posts carry status
// links to other accounts, and collecting those would turn a profile download
// into other people's videos. Retweets wrap the original author's status, so
// they are excluded by the same rule.
async function scrollXVideoPosts(username, opts) {
  const options = Object.assign(
    { maxScrolls: 150, maxPosts: 500, idleLimit: 4, waitMs: 900 },
    opts || {}
  );
  const seen = new Set();
  const collect = () => {
    for (const article of document.querySelectorAll('article')) {
      if (!article.querySelector('video')) continue;
      for (const link of article.querySelectorAll('a[href]')) {
        try {
          const url = new URL(link.href, location.href);
          if (!/^(?:www\.)?(?:x|twitter)\.com$/i.test(url.hostname)) continue;
          const match = url.pathname.match(/^\/([a-z0-9_]+)\/status\/(\d+)(?:\/|$)/i);
          if (match && match[1].toLowerCase() === username.toLowerCase()) {
            seen.add(`https://x.com/${match[1]}/status/${match[2]}`);
          }
        } catch (error) { /* Ignore malformed page links. */ }
      }
      if (seen.size >= options.maxPosts) break;
    }
  };

  const startY = window.scrollY;
  let idle = 0;
  try {
    for (let i = 0; i < options.maxScrolls && idle < options.idleLimit && seen.size < options.maxPosts; i++) {
      const before = seen.size;
      collect();
      window.scrollBy(0, Math.max(400, Math.round(window.innerHeight * 0.9)));
      await new Promise((resolve) => setTimeout(resolve, options.waitMs));
      collect();
      // A viewport that adds nothing is progress toward the end; consecutive
      // empty viewports mean the timeline is done or blocked.
      idle = seen.size === before ? idle + 1 : 0;
    }
  } finally {
    // The scroller borrows the user's tab; leave it where it was found. The
    // posts collected are status URLs, not DOM nodes, so virtualization
    // discarding them afterwards costs nothing.
    window.scrollTo(0, startY);
  }
  return [...seen];
}

async function resolveXProfile(value) {
  const username = xProfileName(value);
  if (!username) return null;
  const tabs = (await chrome.tabs.query({}).catch(() => [])) || [];
  const tab = tabs.find(item => Number.isFinite(item.id) && xProfileName(item.url) === username);
  if (!tab) {
    throw new Error('X profile downloads need the matching profile open in a tab. Open its Media tab, then retry; or download an individual /status/ post.');
  }
  let posts = [];
  try {
    const frames = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, func: scrollXVideoPosts, args: [username]
    });
    posts = [...new Set(frames.flatMap(frame => Array.isArray(frame.result) ? frame.result : []))];
  } catch (error) { /* Network history may still contain playable media. */ }
  // The scroll also makes X fetch the manifests of everything it passed, so the
  // network tap below is a second harvest of the same pass, not a stale read.
  await harvestTabHistory(tab.id);
  const media = getDetectedMediaForTab(tab.id).filter(item => {
    return xProfileHosts.hostFromUrl(item.url) === 'video.twimg.com' && !isSegmentMedia(item);
  });
  if (!posts.length && !media.length) {
    throw new Error('No video posts found while scrolling this profile. Open its Media tab and make sure videos play, then retry; or download an individual /status/ post.');
  }
  return { posts, media, tabId: tab.id };
}

// Only defined in Node. In the service worker this whole file is inlined and
// `module` does not exist, so the block is skipped there. Same convention as
// lib/adaptive-throttle.js: M-126 — the file can be required for a unit test
// without leaning on the sandbox loader alone.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { xProfileName, scrollXVideoPosts, resolveXProfile };
}
