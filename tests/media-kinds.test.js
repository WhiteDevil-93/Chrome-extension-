'use strict';

// The media-kind vocabulary is a contract across four lanes: the popup chips,
// the naming layer, the native host library scan and the hub page scraper
// (mirrored in Python, since it cannot import JS). The failure this fixes was
// a container one lane knew and another did not: the popup vetoed a format
// before the worker could fetch it. So the tests pin both the membership of
// the one vocabulary and the fact that no JS lane retypes the sets beside it.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');

const mediaKinds = require('../lib/media-kinds.js');
const { KIND_CONTAINERS, classifyMedia, hasTypeClaim } = mediaKinds;
const KNOWN_MEDIA_EXTENSIONS = mediaKinds.KNOWN_MEDIA_EXTENSIONS;
const IMAGE_MEDIA_EXTENSIONS = mediaKinds.IMAGE_MEDIA_EXTENSIONS;
const MEDIA_EXTENSIONS = mediaKinds.MEDIA_EXTENSIONS;
const MEDIA_NAME_EXTENSIONS = mediaKinds.MEDIA_NAME_EXTENSIONS;

// Comments may quote a container name; only code is checked.
const stripComments = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

test('the vocabulary is frozen and carries the formats lanes used to miss', () => {
  expect(Object.isFrozen(KIND_CONTAINERS)).toBe(true);
  for (const ext of ['avi', 'flv', 'wmv', 'm2ts', 'ism', 'mss', 'm4s']) {
    expect(KIND_CONTAINERS.video).toContain(ext);
  }
  for (const ext of ['oga', 'flac', 'mka']) {
    expect(KIND_CONTAINERS.audio).toContain(ext);
  }
  for (const ext of ['heic', 'heif', 'jxl', 'tiff', 'apng', 'ico']) {
    expect(KIND_CONTAINERS.image).toContain(ext);
  }
  expect(KIND_CONTAINERS.gif).toContain('gifv');
});

test('the derived tests come from the vocabulary: end-anchored, any case', () => {
  expect(KNOWN_MEDIA_EXTENSIONS.test('clip.avi')).toBe(true);
  expect(KNOWN_MEDIA_EXTENSIONS.test('CLIP.AVI')).toBe(true);
  // Callers hand pathnames; a query parameter value must not claim a container.
  expect(KNOWN_MEDIA_EXTENSIONS.test('clip.avi?q=1')).toBe(false);
  // A poster jpg on a video page is not the video-name claim.
  expect(KNOWN_MEDIA_EXTENSIONS.test('poster.jpg')).toBe(false);
  expect(KNOWN_MEDIA_EXTENSIONS.test('anim.gif')).toBe(false);
  expect(IMAGE_MEDIA_EXTENSIONS.test('loop.gifv')).toBe(true);
  expect(IMAGE_MEDIA_EXTENSIONS.test('clip.mp4')).toBe(false);
  expect(MEDIA_EXTENSIONS.test('photo.HEIC')).toBe(true);
  expect(MEDIA_EXTENSIONS.test('page.html')).toBe(false);
  expect(MEDIA_NAME_EXTENSIONS.test('avi')).toBe(true);
  expect(MEDIA_NAME_EXTENSIONS.test('html')).toBe(false);
});

test('classifyMedia names the widened formats and keeps the gif rules', () => {
  // GIF before image: an image/gif MIME still wants its own row.
  expect(classifyMedia({ url: 'https://s.test/a.gif', mimeType: 'image/gif' }))
    .toBe('gif');
  expect(classifyMedia({ url: 'https://s.test/a.gif' })).toBe('gif');
  // Sex.com serves animated listings as WebP under a /gifs/ page path.
  expect(classifyMedia({
    url: 'https://s.test/pics/a.webp',
    pageUrl: 'https://s.test/gifs/set'
  })).toBe('gif');
  expect(classifyMedia({
    url: 'https://s.test/pics/a.webp',
    pageUrl: 'https://s.test/gifsx/set'
  })).toBe('image');
  expect(classifyMedia({ url: 'https://s.test/clip.avi' })).toBe('video');
  expect(classifyMedia({ url: 'https://s.test/track.mka' })).toBe('audio');
  // A tokenised endpoint the server could not name stays unknown.
  expect(classifyMedia({
    url: 'https://s.test/a1b2c3',
    mimeType: 'application/octet-stream'
  })).toBe(null);
  // But the sniffer's streamType is a claim the popup may use.
  expect(classifyMedia({
    url: 'https://s.test/a1b2c3',
    streamType: 'hls'
  })).toBe('video');
});

test('hasTypeClaim treats absent and octet-stream as unidentified', () => {
  expect(hasTypeClaim({ url: 'x' })).toBe(false);
  expect(hasTypeClaim({ url: 'x', mimeType: '' })).toBe(false);
  expect(hasTypeClaim({ url: 'x', mimeType: 'application/octet-stream' })).toBe(false);
  expect(hasTypeClaim({ url: 'x', mimeType: 'application/octet-stream;q=1' })).toBe(false);
  expect(hasTypeClaim({ url: 'x', mimeType: 'video/mp4' })).toBe(true);
  expect(hasTypeClaim({ url: 'x', mimeType: 'text/html' })).toBe(true);
  expect(hasTypeClaim({ url: 'x', mimeType: 'application/json;charset=utf-8' })).toBe(true);
});

test('no JS lane retypes the containers beside the vocabulary', () => {
  for (const name of ['popup.js', 'native-host/host.js']) {
    const code = stripComments(read(name));
    for (const marker of ['.avi', '.flv', '.wmv', '.gifv', "'avi'", '"avi"', "'flv'", '"flv"']) {
      expect(code).not.toContain(marker);
    }
  }
});

test('the popup loads the vocabulary before it runs', () => {
  const html = read('popup.html');
  const vocabulary = html.indexOf('lib/media-kinds.js');
  const popup = html.indexOf('popup.js');
  expect(vocabulary).toBeGreaterThan(-1);
  expect(vocabulary).toBeLessThan(popup);
});

test('the packaging lists copy the vocabulary to every artifact', () => {
  expect(read('tor/build.mjs')).toContain("'lib/media-kinds.js'");
  expect(read('scripts/package.mjs')).toContain("'lib/media-kinds.js'");
});

test('the bundle inlines the vocabulary before the naming bridge', () => {
  const background = read('background.js');
  const kinds = background.indexOf('// >>> lib/media-kinds.js');
  const naming = background.indexOf('// >>> lib/media-naming.js');
  expect(kinds).toBeGreaterThan(-1);
  expect(naming).toBeGreaterThan(-1);
  expect(kinds).toBeLessThan(naming);
});

test('Node and the plain-script browser fallback match the packaged JSON', () => {
  const shared = JSON.parse(read('hub/hub/media-kinds.json'));
  expect(JSON.parse(JSON.stringify(KIND_CONTAINERS))).toEqual(shared);
  const sandbox = { console };
  vm.createContext(sandbox);
  vm.runInContext(`${read('lib/media-kinds.js')}\n;globalThis.browserKinds = KIND_CONTAINERS;`, sandbox);
  expect(JSON.parse(JSON.stringify(sandbox.browserKinds))).toEqual(shared);
});

test('the staged Node vocabulary has its packaged JSON beside it', () => {
  const stagedRoot = path.join(ROOT, 'dist', 'pack', 'extension');
  const jsonPath = path.join(stagedRoot, 'hub', 'hub', 'media-kinds.json');
  expect(fs.existsSync(jsonPath)).toBe(true);
  const staged = require(path.join(stagedRoot, 'lib', 'media-kinds.js'));
  expect(staged.KIND_CONTAINERS.audio).toContain('ogg');
  expect(staged.KIND_CONTAINERS.video).toContain('ism');
});
