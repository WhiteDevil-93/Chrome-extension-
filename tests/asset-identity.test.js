'use strict';

// Phase 1 of docs/VDH-PARITY-PLAN.md: capture-side consolidation and asset
// identity. The module is pure and dependency-free, so these pins run it
// straight from lib/ — the same file the build inlines into background.js.

const ASSET_IDENTITY = require('../lib/asset-identity.js');

describe('asset identity', () => {
  test('token churn collapses to one key', () => {
    const page = 'https://site.test/video/some-slug';
    const first = ASSET_IDENTITY.identityFor(
      'https://cdn.test/v/9.mp4?token=aaa&sig=bbb', page).key;
    const second = ASSET_IDENTITY.identityFor(
      'https://cdn.test/v/9.mp4?token=ccc&sig=ddd', page).key;
    expect(first).toBe(second);
  });

  test('renditions and the progressive file fold into one family', () => {
    const page = 'https://site.test/video/some-slug';
    const manifest = ASSET_IDENTITY.identityFor(
      'https://cdn.test/v/9_1080p.m3u8', page).key;
    const low = ASSET_IDENTITY.identityFor(
      'https://cdn.test/v/9_480p.m3u8', page).key;
    const progressive = ASSET_IDENTITY.identityFor(
      'https://cdn.test/v/9.mp4', page).key;
    expect(low).toBe(manifest);
    expect(progressive).toBe(manifest);
  });

  test('siblings and chrome stay distinct', () => {
    const page = 'https://site.test/video/some-slug';
    const one = ASSET_IDENTITY.identityFor('https://cdn.test/v/9.mp4', page).key;
    const two = ASSET_IDENTITY.identityFor('https://cdn.test/v/10.mp4', page).key;
    const logo = ASSET_IDENTITY.identityFor('https://cdn.test/logo.png', page).key;
    expect(two).not.toBe(one);
    expect(logo).not.toBe(one);
  });

  test('a listing page does not fold its own assets together', () => {
    const listing = 'https://site.test/videos/';
    const a = ASSET_IDENTITY.identityFor('https://cdn.test/v/9.mp4', listing).key;
    const b = ASSET_IDENTITY.identityFor('https://cdn.test/v/10.mp4', listing).key;
    expect(a).not.toBe(b);
  });

  test('consolidate keeps the best variant and counts the rest', () => {
    const page = 'https://site.test/video/some-slug';
    const consolidated = ASSET_IDENTITY.consolidate([
      { url: 'https://cdn.test/v/9_480p.m3u8', size: 10 },
      { url: 'https://cdn.test/v/9_1080p.m3u8', size: 50 },
      { url: 'https://cdn.test/v/9.mp4', size: 5 },
      { url: 'https://cdn.test/v/10.mp4', size: 7 },
    ], page);
    expect(consolidated).toHaveLength(2);
    const nine = consolidated.find((a) => a.url.includes('_1080p'));
    expect(nine).toBeDefined();
    expect(nine.variants).toBe(3);
    const ten = consolidated.find((a) => a.url.includes('v/10'));
    expect(ten.variants).toBe(1);
  });

  test('consolidate keeps first-appearance order', () => {
    const page = 'https://site.test/video/some-slug';
    const consolidated = ASSET_IDENTITY.consolidate([
      { url: 'https://cdn.test/v/10.mp4' },
      { url: 'https://cdn.test/v/9.mp4' },
    ], page);
    expect(consolidated.map((a) => a.url)).toEqual([
      'https://cdn.test/v/10.mp4',
      'https://cdn.test/v/9.mp4',
    ]);
  });

  test('the kind gate refuses chrome with the drop-classes vocabulary', () => {
    const gate = ASSET_IDENTITY.kindGate({ url: 'https://cdn.test/logo.png' });
    expect(gate.keep).toBe(false);
    expect(gate.drop).toBe('decor/siteArt');
    const banner = ASSET_IDENTITY.kindGate({ url: 'https://cdn.test/banners/home.jpg' });
    expect(banner.keep).toBe(false);
    const media = ASSET_IDENTITY.kindGate({ url: 'https://cdn.test/v/9.mp4' });
    expect(media.keep).toBe(true);
    expect(media.drop).toBeNull();
  });

  test('resolutionOf reads rendition heights and nothing else', () => {
    expect(ASSET_IDENTITY.resolutionOf('https://cdn.test/v/9_1080p.m3u8')).toBe(1080);
    expect(ASSET_IDENTITY.resolutionOf('https://cdn.test/v/9_720.mp4')).toBe(720);
    expect(ASSET_IDENTITY.resolutionOf('https://cdn.test/v/9.mp4')).toBeNull();
    expect(ASSET_IDENTITY.resolutionOf('https://cdn.test/2024/clip.mp4')).toBeNull();
  });
});