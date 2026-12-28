// lib/media-kinds.js -- what a media kind is, named once.
//
// Four lanes decide what counts as media: the popup classifies items under the
// kind chips, the naming layer guesses containers from URLs, the native host
// lists library downloads, and the hub scrapes pages for streams. They kept
// four hand-typed extension sets that drifted apart, so a container one lane
// knew and another did not simply vanished from the user's view. Every JS lane
// now reads this file and the hub mirrors it in Python (it cannot import JS);
// a name added here reaches every lane.
//
// Loaded three ways, same as the other lib modules: inlined into background.js
// by scripts/build-background.mjs (its block must precede lib/media-naming.js,
// which bridges these names), require()d by tests and the native host, and
// loaded as a plain script by popup.html before popup.js.
// Node and the Python hub read the packaged JSON.  The literal is the
// plain-script browser fallback (popup.html does not provide CommonJS); the
// media-kind tests compare both forms with the JSON so the fallback cannot
// drift unnoticed.
const KIND_CONTAINER_DATA = (typeof module !== 'undefined' && module.exports)
  ? require('../hub/hub/media-kinds.json')
  : {
    video: ['mp4', 'webm', 'm4v', 'mkv', 'mov', 'avi', 'flv', 'wmv', 'ts', 'm2ts', 'mts', 'ism', 'mss', 'm4s', 'm3u8', 'mpd'],
    image: ['jpg', 'jpeg', 'png', 'webp', 'avif', 'bmp', 'ico', 'svg', 'heic', 'heif', 'jxl', 'tiff', 'apng'],
    gif: ['gif', 'gifv'],
    audio: ['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac', 'mka']
  };
const KIND_CONTAINERS = Object.freeze({
  video: Object.freeze([...KIND_CONTAINER_DATA.video]),
  image: Object.freeze([...KIND_CONTAINER_DATA.image]),
  gif: Object.freeze([...KIND_CONTAINER_DATA.gif]),
  audio: Object.freeze([...KIND_CONTAINER_DATA.audio])
});

// The derived forms are built from the vocabulary, never retyped, so they
// cannot drift:
// a ".ext at the very end of a path/name" test, any case.
function suffixPattern(list) {
  const extensions = list.reduce((all, kind) => all.concat(KIND_CONTAINERS[kind]), []);
  return new RegExp('\\.(?:' + extensions.join('|') + ')$', 'i');
}
// Per-kind tests for the popup's chips and classifyMedia.
const KIND_EXTENSIONS = Object.freeze({
  video: suffixPattern(['video']),
  image: suffixPattern(['image']),
  gif: suffixPattern(['gif']),
  audio: suffixPattern(['audio'])
});
// "The name claims media": video, audio and stream manifests only. Deliberately
// excludes photos and GIFs -- looksLikePageUrl and the naming layer use this to
// tell a media file from a page, and a poster jpg on a video page must not
// count as that claim.
const KNOWN_MEDIA_EXTENSIONS = suffixPattern(['video', 'audio']);
// Photo containers plus GIFs: what the naming layer treats as an image asset.
const IMAGE_MEDIA_EXTENSIONS = suffixPattern(['image', 'gif']);
// Every container: what the native host lists in the library, and what the
// popup shows as a real filename instead of a generic stream label.
const MEDIA_EXTENSIONS = suffixPattern(['video', 'audio', 'gif', 'image']);
// Bare-extension test for deriveExtension: the caller already split the name,
// so this matches the extension itself, not ".ext".
const MEDIA_NAME_EXTENSIONS = new RegExp(
  '^(?:' +
  ['video', 'audio', 'gif', 'image'].reduce((all, kind) => all.concat(KIND_CONTAINERS[kind]), []).join('|') +
  ')$'
);

// GIF before image: image/gif is an image MIME but wants its own row. Sites
// such as Sex.com serve the animated items on GIF listings as WebP. (.gifv
// names are MP4 served under a GIF name; the naming layer re-labels by the
// content type when the bytes land.)
function classifyMedia(item) {
  const mime = String((item && item.mimeType) || '').toLowerCase();
  const stream = String((item && item.streamType) || '').toLowerCase();
  let path = '';
  try {
    path = new URL(item.url).pathname;
  } catch (error) {
    path = String((item && item.url) || '');
  }
  let pagePath = '';
  try {
    pagePath = new URL(item.pageUrl || '').pathname;
  } catch (error) {
    pagePath = '';
  }
  const webpOnGifPage = /(?:^|\/)gifs?(?:\/|$)/i.test(pagePath) &&
    (mime === 'image/webp' || /\.webp$/i.test(path));
  if (mime === 'image/gif' || KIND_EXTENSIONS.gif.test(path) || webpOnGifPage) return 'gif';
  if (mime.startsWith('image/') || KIND_EXTENSIONS.image.test(path)) return 'image';
  if (mime.startsWith('audio/') || KIND_EXTENSIONS.audio.test(path)) return 'audio';
  if (mime.startsWith('video/') || stream === 'hls' || stream === 'dash' ||
      KIND_EXTENSIONS.video.test(path)) return 'video';
  return null;
}

// Does the server actually claim a type? An absent or octet-stream Content-
// Type is the server saying "bytes, unidentified" -- the payload-not-media
// drop class is the instrument that judges an unidentified body, so an
// unnameable item without a claim stays a candidate instead of being vetoed
// by its name.
function hasTypeClaim(item) {
  const raw = String((item && item.mimeType) || '').toLowerCase();
  if (!raw) {
    return false;
  }
  const claimed = raw.split(';')[0].trim();
  return claimed !== '' && claimed !== 'application/octet-stream';
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    KIND_CONTAINERS,
    KIND_EXTENSIONS,
    KNOWN_MEDIA_EXTENSIONS,
    IMAGE_MEDIA_EXTENSIONS,
    MEDIA_EXTENSIONS,
    MEDIA_NAME_EXTENSIONS,
    classifyMedia,
    hasTypeClaim
  };
}
