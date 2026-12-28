'use strict';

const fs = require('fs');
const path = require('path');
const {
  learnContentAdHost,
  clearLearnedContentAdHosts,
  learnContentAdEvidence,
  learnContentMainPoster,
  contentQuality,
  compareContentQuality,
  qualityMarker,
  selectBestVariant,
  parseSrcset,
  previewEvidence,
  classifyContentItem,
  partitionContentItems,
  contentQualityContest,
  contentQualityEvent
} = require('../lib/content-purity.js');
const { DROP_CLASSES } = require('../lib/drop-classes.js');

const PAGE = 'https://tube.test/video/shared-123456';
const media = (url, extra = {}) => ({ url, pageUrl: PAGE, kind: 'video', ...extra });

afterEach(() => clearLearnedContentAdHosts());

test('T1 preview+full pair queues only full and names preview-superseded', () => {
  const preview = media('https://cdn.test/123456/preview.mp4', { size: 4 * 1024 * 1024 });
  const full = media('https://cdn.test/123456/full.m3u8', { size: 90 * 1024 * 1024 });
  const result = partitionContentItems([preview, full], { pageUrl: PAGE, detailPage: true });
  expect(result.keep.map(item => item.url)).toEqual([full.url]);
  expect(result.drops).toEqual(expect.arrayContaining([
    expect.objectContaining({ item: preview, dropClass: DROP_CLASSES.PREVIEW_SUPERSEDED })
  ]));
  expect(result.drops.some(entry => entry.item === full)).toBe(false);
});

test('T2 short standalone is content; a listing teaser waits for detail', () => {
  const short = media('https://cdn.test/123456/short.mp4', { size: 1024 });
  expect(previewEvidence(short)).toBe(true);
  const detail = partitionContentItems([short], { pageUrl: PAGE, detailPage: true });
  expect(detail.keep).toEqual([short]);
  expect(detail.drops).toHaveLength(0);
  const listing = partitionContentItems([short], { pageUrl: 'https://tube.test/list', detailPage: false });
  expect(listing.keep).toHaveLength(0);
  expect(listing.needsDetail).toEqual([short]);
  expect(listing.drops).toHaveLength(0);
});

test('T3 ad-network and learned session hosts drop before queue', () => {
  for (const host of ['doubleclick.net', 'googlesyndication.com', 'exoclick.com', 'juicyads.com',
    'trafficjunky.com', 'plugrush.com', 'adnium.com', 'popads.net', 'popcash.net',
    'revcontent.com', 'outbrain.com', 'taboola.com']) {
    expect(classifyContentItem(media(`https://${host}/30mb-creative.mp4`))).toBe(DROP_CLASSES.AD_NETWORK);
  }
  learnContentAdHost('ads.learned.test');
  expect(classifyContentItem(media('https://ads.learned.test/creative.mp4'))).toBe(DROP_CLASSES.AD_NETWORK);
  expect(classifyContentItem(media('https://cdn.test/ads/30mb.mp4'))).toBe(DROP_CLASSES.AD_SLOT);
  expect(classifyContentItem(media('https://cdn.test/promo/30mb.mp4'))).toBe(DROP_CLASSES.AD_CREATIVE);
  expect(classifyContentItem(media('https://cdn.test/video/full.mp4', { dataAd: true }))).toBe(DROP_CLASSES.AD_CREATIVE);
});

test('T4 chrome/storyboards drop while watermarked full video stays', () => {
  for (const url of [
    'https://cdn.test/images/logo.png',
    'https://cdn.test/favicon.ico',
    'https://cdn.test/icons/system.svg',
    'https://cdn.test/storyboards/123456/scrub.jpg',
    'https://cdn.test/vtt/123456/thumbs.vtt',
    'https://cdn.test/sprites/123456/animated.webp'
  ]) {
    expect([DROP_CLASSES.SITE_CHROME, DROP_CLASSES.STORYBOARD_ARTIFACT]).toContain(classifyContentItem(media(url)));
  }
  expect(classifyContentItem(media('https://cdn.test/123456/watermarked-full.mp4'))).toBeNull();
});

test('T5 related-video thumbnails are chase pointers, not ads or loot', () => {
  const thumb = media('https://img.test/thumbs/related-999999.jpg', { kind: 'image' });
  const result = partitionContentItems([thumb], { pageUrl: 'https://tube.test/video/current-123456', detailPage: false });
  expect(result.needsDetail).toEqual([thumb]);
  expect(result.keep).toHaveLength(0);
  expect(result.drops.some(entry => entry.dropClass === DROP_CLASSES.AD_NETWORK)).toBe(false);
});

test('T6 best-variant failure has an auditable quality-downgrade event', () => {
  const best = media('https://cdn.test/123456/1080p.m3u8', { height: 1080, bandwidth: 5000000 });
  const fallback = media('https://cdn.test/123456/360p.mp4', { height: 360, bandwidth: 500000 });
  const event = contentQualityEvent(DROP_CLASSES.QUALITY_DOWNGRADE, best, fallback, 'best variant failed');
  expect(event.dropClass).toBe('quality-downgrade');
  expect(event.from).toContain('1080p');
  expect(event.to).toContain('360p');
  expect(event.fromQuality.bandwidth).toBe(5000000);
  expect(event.toQuality.bandwidth).toBe(500000);
  expect(event.reason).toBe('best variant failed');
});

test('T7 quality contest upgrades low queued claim and rejects same/worse', () => {
  const low = media('https://cdn.test/123456/360p.mp4', {
    id: 'low', status: 'pending', height: 360, canonicalKey: 'asset-shared'
  });
  const high = media('https://cdn.test/123456/1080p.mp4', {
    status: 'pending', height: 1080, canonicalKey: 'asset-shared'
  });
  const contest = contentQualityContest(high, [low]);
  expect(contest.verdict).toBe('upgrade');
  expect(contest.from).toContain('360p');
  expect(contest.to).toContain('1080p');
  expect(contentQualityContest(low, [high]).verdict).toBe('duplicate');
  expect(contentQualityContest(high, [{ ...low, status: 'complete' }]).verdict).toBe('upgrade');
});

test('T8 remux and mux invocations are stream-copy, never re-encode', () => {
  const host = fs.readFileSync(path.join(__dirname, '..', 'native-host', 'host.js'), 'utf8');
  const remuxAt = host.indexOf('async function handleRemux');
  const muxAt = host.indexOf('async function handleMux');
  const remux = host.slice(remuxAt, host.indexOf('async function handleConvertGif', remuxAt));
  const mux = host.slice(muxAt, host.indexOf('// Container map', muxAt));
  expect(remux).toContain("'-c', 'copy'");
  expect(mux).toContain("'-c', 'copy'");
  expect(remux).not.toMatch(/libx264|libvpx|reencode/i);
  expect(mux).not.toMatch(/libx264|libvpx|reencode/i);
  const convertAt = host.indexOf('async function handleConvert(message)');
  const extractAt = host.indexOf('async function handleExtractAudio');
  const convert = host.slice(convertAt, extractAt);
  const extract = host.slice(extractAt, host.indexOf('function addExtractorRuntimeArgs', extractAt));
  expect(convert).toContain("'-c:v', plan.vcodec");
  expect(convert).toContain("'-c:a', plan.acodec");
  expect(extract).toContain("'-c:a', 'copy'");
  expect(convert).not.toMatch(/libvpx|libopus|libmp3lame/);
  expect(extract).not.toMatch(/libvpx|libopus|libmp3lame/);
});

test('DOM ad evidence drops the exact creative without condemning its host', () => {
  const creative = 'https://publisher-media.gff.media/01a1581a/media/ad-creative.mp4';
  const main = 'https://publisher-media.gff.media/01a1581a/media/main.m3u8';
  learnContentAdEvidence(creative, DROP_CLASSES.AD_SLOT);
  expect(classifyContentItem(media(creative))).toBe(DROP_CLASSES.AD_SLOT);
  expect(classifyContentItem(media(main))).toBeNull();
});

test('real chrome icons, performer avatars and related thumbnails keep their classes', () => {
  expect(classifyContentItem(media('https://justthegays.tv/android-chrome-192x192.png'))).toBe(DROP_CLASSES.SITE_CHROME);
  expect(classifyContentItem(media('https://cdn.gff.network/019e2547/performers/axel-rockham/photo-card.jpg'))).toBe(DROP_CLASSES.SITE_CHROME);
  const related = media('https://cdn.gff.network/019e29e2/thumbnails/2026/12/related-video-card.avif', { kind: 'image' });
  const result = partitionContentItems([related], { pageUrl: 'https://justthegays.tv/video/current-14rfn', detailPage: false });
  expect(result.keep).toHaveLength(0);
  expect(result.needsDetail).toEqual([related]);
});

test('a preview pointing at another context needs that destination even on a detail page', () => {
  const pageUrl = 'https://justthegays.tv/video/current-14rfn';
  const related = media('https://img.doppiocdn.com/282455041', {
    kind: 'image',
    pageUrl,
    metadata: { detailUrl: 'https://justthegayslive.com/ZaneHoward' }
  });
  expect(previewEvidence(related)).toBe(true);
  const result = partitionContentItems([related], { pageUrl, detailPage: true });
  expect(result.keep).toHaveLength(0);
  expect(result.needsDetail).toEqual([related]);
});

test('the main player poster is superseded by its feature, not saved as a second asset', () => {
  const pageUrl = 'https://gayforfans.com/video/axel-rockham-axelrockham-and-jordan-starr-jordanstarrxxx-fuck-aaron-kellar-aaronkellar8';
  const poster = media('https://cdn.gff.network/019e2547/videos/axel/thumb-card.jpg', {
    kind: 'image',
    pageUrl
  });
  const full = media('https://cdn.gff.network/019e2547/videos/axel/index.m3u8', { pageUrl });
  learnContentMainPoster(poster.url, pageUrl);
  const result = partitionContentItems([poster, full], { pageUrl, detailPage: true });
  expect(result.keep.map(item => item.url)).toEqual([full.url]);
  expect(result.drops).toEqual(expect.arrayContaining([
    expect.objectContaining({ item: poster, dropClass: DROP_CLASSES.PREVIEW_SUPERSEDED })
  ]));
});

test('T9 srcset and multi-rendition fixtures always select the best candidate', () => {
  const candidates = parseSrcset('/img/small.jpg 1x, /img/large.jpg 2x, /img/medium.jpg 720w, /img/huge.jpg 1080w', PAGE);
  expect(selectBestVariant(candidates).url).toBe('https://tube.test/img/huge.jpg');
  const low = media('https://cdn.test/123456/360p.m3u8', { height: 360, bandwidth: 900000 });
  const high = media('https://cdn.test/123456/720p.m3u8', { height: 720, bandwidth: 100000 });
  const higherBandwidth = media('https://cdn.test/123456/720p-high.m3u8', { height: 720, bandwidth: 2000000 });
  expect(selectBestVariant([low, high, higherBandwidth])).toBe(higherBandwidth);
  expect(compareContentQuality(higherBandwidth, high)).toBeGreaterThan(0);
  const original = media('https://cdn.test/123456/original.mp4', { original: true, height: 480 });
  expect(selectBestVariant([high, original])).toBe(original);
  expect(contentQuality(original).original).toBe(true);
  expect(qualityMarker(higherBandwidth)).toContain('720p');
});
