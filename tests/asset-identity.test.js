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
    const cover = ASSET_IDENTITY.kindGate({ url: 'https://cdn.test/covers/video-id' });
    expect(cover.keep).toBe(false);
    const media = ASSET_IDENTITY.kindGate({ url: 'https://cdn.test/v/9.mp4' });
    expect(media.keep).toBe(true);
    expect(media.drop).toBeNull();
  });

  test('the kind gate refuses ad assets but keeps real streams', () => {
    const ad = ASSET_IDENTITY.kindGate({
      url: 'http://pedohub3cpqjaav3a5mmje3uweoavma3k4ye5rl4ar72yyz6z3ozrvqd.onion/ads/p6n6mu4n228s/banner',
    });
    expect(ad.keep).toBe(false);
    const external = ASSET_IDENTITY.kindGate({ url: 'https://doubleclick.net/ad.mp4' });
    expect(external.keep).toBe(false);
    const exdy = ASSET_IDENTITY.kindGate({
      url: 'https://z6v2p9a8.bkcdn.net/library/940460/ad.mp4',
      pageUrl: 'https://a.exdynsrv.com/iframe.php?idzone=6126148&size=300x100'
    });
    expect(exdy.keep).toBe(false);
    const stream = ASSET_IDENTITY.kindGate({
      url: 'http://pedohub3cpqjaav3a5mmje3uweoavma3k4ye5rl4ar72yyz6z3ozrvqd.onion/stream/x3mamnfjrwrz/80p',
    });
    expect(stream.keep).toBe(true);
    expect(stream.drop).toBeNull();
  });

  test('page context catches interstitial creatives with clean CDN URLs', () => {
    const page = 'https://creative.sexchatters.com/LPOmega?trafficType=interstitial&usePreroll=1';
    const url = 'https://video.sacdnssedge.com/video/5d7cf007e0dfc5f0984d830039d6ba89.mp4';
    expect(ASSET_IDENTITY.kindGate({ url, pageUrl: page }).keep).toBe(false);
    expect(ASSET_IDENTITY.kindGate({ url }, page).keep).toBe(false);
    expect(ASSET_IDENTITY.kindGate({ url, metadata: { pageUrl: page } }).keep).toBe(false);
    expect(ASSET_IDENTITY.kindGate({
      url: 'https://cdn.test/v/9.mp4', pageUrl: 'https://site.test/video/9'
    }).keep).toBe(true);
  });

  test('resolutionOf reads rendition heights and nothing else', () => {
    expect(ASSET_IDENTITY.resolutionOf('https://cdn.test/v/9_1080p.m3u8')).toBe(1080);
    expect(ASSET_IDENTITY.resolutionOf('https://cdn.test/v/9_720.mp4')).toBe(720);
    expect(ASSET_IDENTITY.resolutionOf('https://cdn.test/v/9.mp4')).toBeNull();
    expect(ASSET_IDENTITY.resolutionOf('https://cdn.test/2024/clip.mp4')).toBeNull();
  });
});