// Pure classifier: DRM-shaped URL + page context -> candidate or not.
const { isDrmCandidate } = require('../lib/drm-candidates.js');

describe('isDrmCandidate', () => {
  test.each([
    'https://cdn.example/master.mpd',
    'https://cdn.example/master.m3u8?token=abc',
    'https://cdn.example/video.mp4?encryption=true',
    'https://justfor.fans/ajax/video-key.php?f=DASH',
    'https://cdn.example/widevine/licence'
  ])('manifest, encryption= or key endpoint: %s', (url) => {
    expect(isDrmCandidate(url)).toBe(true);
  });

  test.each([
    'https://cdn.example/video.mp4',
    'https://cdn.example/clip.webm?x=1',
    'https://cdn.example/image.jpg',
    ''
  ])('plain media is not a candidate: %s', (url) => {
    expect(isDrmCandidate(url)).toBe(false);
  });

  test('page context can promote a URL that carries no DRM shape itself', () => {
    expect(isDrmCandidate('https://cdn.example/video.mp4', { drm: true })).toBe(true);
    expect(isDrmCandidate('https://cdn.example/video.mp4', { contentProtection: true })).toBe(true);
    expect(isDrmCandidate('https://cdn.example/video.mp4', {
      pageText: '<ContentProtection schemeIdUri="urn:uuid:edef8ba9..." />'
    })).toBe(true);
    expect(isDrmCandidate('https://cdn.example/video.mp4', { pageText: 'a plain page' })).toBe(false);
  });

  test('audit 1.3: a context hint never promotes a bare page URL', () => {
    // The page is not the stream. Its URL — and any extensionless link it
    // carries — goes to lane 2 and fails with a named error; lane 3 would
    // have failed it as payload-not-media. The URL-shaped rules above stay
    // unconditional; the gate binds only the hints.
    expect(isDrmCandidate('https://justfor.fans/post/123', { pageText: 'Widevine' })).toBe(false);
    expect(isDrmCandidate('https://justfor.fans/post/123', { drm: true })).toBe(false);
    expect(isDrmCandidate('https://justfor.fans/post/123', { contentProtection: true })).toBe(false);
    expect(isDrmCandidate('https://cdn.example/stream/abc123', { drm: true })).toBe(false);
  });

  test('empty URL and missing context are false', () => {
    expect(isDrmCandidate(null)).toBe(false);
    expect(isDrmCandidate(undefined, {})).toBe(false);
  });
});
