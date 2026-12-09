// lib/content-signatures.js -- magic-byte classifiers for "is this payload
// actually the media the URL promised?".
//
// Extracted from background.js's DownloadEngine so the classifiers can be
// require()d and pinned directly instead of reached through a whole-sandbox
// VM load. Both browser targets still get one copy: scripts/build-background.mjs
// inlines this file into background.js between its sentinels. Edit here, then
// run `node scripts/build-background.mjs` (npm run build does it).
//
// The engine keeps same-named methods (isRealImageHead & co.) that delegate
// here, so call sites and engine-level tests keep working.

function looksLikeImageHead(b) {
  if (b[0] === 0xff && b[1] === 0xd8) return true;                 // JPEG
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true; // PNG
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return true; // GIF
  return b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;  // WEBP
}

function looksLikeSvgHead(b) {
  const head = new TextDecoder().decode(b.subarray(0, 512));
  return /<svg[\s>]/i.test(head);
}

function looksLikeJsonHead(b) {
  let i = 0;
  while (i < b.length && (b[i] === 9 || b[i] === 10 || b[i] === 13 || b[i] === 32)) i++;
  return b[i] === 0x7b || b[i] === 0x5b;
}

// v2: SVG ships as text; a leading '<' after any whitespace is the only
// practical signature (binary video never starts with markup).
function looksLikeMarkupHead(b) {
  for (let i = 0; i < Math.min(b.length, 16); i++) {
    const c = b[i];
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
      continue;
    }
    return c === 0x3c;
  }
  return false;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    looksLikeImageHead,
    looksLikeSvgHead,
    looksLikeJsonHead,
    looksLikeMarkupHead
  };
}