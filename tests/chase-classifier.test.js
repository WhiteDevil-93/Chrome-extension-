'use strict';

const {
  CHASE_PATTERNS,
  chaseLinkPattern,
  classifyChaseLinks,
  scoreChaseClassification
} = require('../lib/chase-classifier.js');

const PAGE = 'https://example.test/list';
const link = (path, options = {}) => ({
  url: new URL(path, PAGE).href,
  hasMediaThumb: options.thumb === true,
  thumbnail: options.thumb ? `https://img.test/${encodeURIComponent(path)}.jpg` : null,
  title: options.title || null
});

function fixture() {
  return [
    link('/watch?v=101', { thumb: true }),
    link('/watch?v=102', { thumb: true }),
    link('/watch?v=103', { thumb: true }),
    link('/video/abc101', { thumb: true }),
    link('/video/abc102', { thumb: true }),
    link('/videos/great-clip-12345', { thumb: true }),
    link('/videos/other-clip-12346', { thumb: true }),
    link('/view/9001', { thumb: true }),
    link('/view/9002', { thumb: true }),
    link('/embed/7001', { thumb: true }),
    link('/12345', { thumb: true }),
    link('/67890', { thumb: true }),
    link('/some-great-video-12345', { thumb: true }),
    link('/another-great-video-12346', { thumb: true }),
    link('/watch?v=999'),
    link('/video/singleton'),
    link('/categories/12345', { thumb: true }),
    link('/search?q=video'),
    link('https://ads.doubleclick.net/watch?v=101', { thumb: true }),
    link('/assets/video/12345.mp4', { thumb: true })
  ];
}

test('20 mixed links split exactly as annotated; precision and recall are printed', () => {
  const links = fixture();
  expect(links).toHaveLength(20);
  const result = classifyChaseLinks(links, PAGE);
  const strong = new Set(result.qualified.map(entry => entry.url));
  const weak = new Set(result.weak.map(entry => entry.url));
  const excluded = new Set(result.excluded.map(entry => entry.url));

  const expectedStrong = links.slice(0, 9).concat(links.slice(10, 14)).map(entry => entry.url);
  const expectedWeak = [
    'https://example.test/watch?v=7001',
    links[14].url,
    links[15].url
  ];
  const expectedExcluded = links.slice(16).map(entry => entry.url);
  expect([...strong].sort()).toEqual(expectedStrong.sort());
  expect([...weak].sort()).toEqual(expectedWeak.sort());
  expect([...excluded].sort()).toEqual(expectedExcluded.sort());

  const annotations = links.map((entry, index) => ({
    url: entry.url,
    chaseable: index < 9 || (index >= 10 && index < 14)
  }));
  const metrics = scoreChaseClassification(result, annotations);
  expect(metrics).toEqual({ tp: 13, fp: 0, fn: 0, precision: 1, recall: 1 });
  console.log(`chase classifier fixture: precision=${metrics.precision.toFixed(3)} recall=${metrics.recall.toFixed(3)} TP=${metrics.tp} FP=${metrics.fp} FN=${metrics.fn}; strong=${strong.size} weak=${weak.size} excluded=${excluded.size}`);
});

test('embed links unwrap to the detail grammar inferred from the tab', () => {
  const result = classifyChaseLinks([
    link('/watch?v=101', { thumb: true }),
    link('/watch?v=102', { thumb: true }),
    link('/embed/103', { thumb: true })
  ], PAGE);
  const embed = result.weak.find(entry => entry.pattern === CHASE_PATTERNS.EMBED);
  expect(embed.url).toBe('https://example.test/watch?v=103');
  expect(embed.canonicalKey).toBe(embed.url);
});

test('known media siblings pass; unrelated and ad hosts do not', () => {
  const entries = [
    link('/watch?v=1', { thumb: true }),
    link('/watch?v=2', { thumb: true }),
    link('https://media.example.test/watch?v=3', { thumb: true }),
    link('https://unrelated.test/watch?v=4', { thumb: true }),
    link('https://doubleclick.net/watch?v=5', { thumb: true })
  ];
  const result = classifyChaseLinks(entries, PAGE);
  const all = result.qualified.concat(result.weak, result.excluded);
  expect(all.find(entry => entry.url.includes('media.example.test')).reason).toBeUndefined();
  expect(all.find(entry => entry.url.includes('unrelated.test')).reason).toBe('host');
  expect(all.find(entry => entry.url.includes('doubleclick.net')).reason).toBe('host');
});

test('navigation, pagination, profiles, sort-only links, schemes and assets stay out', () => {
  const entries = [
    '/account/12345', '/authors/12345', '/tags/12345', '/search?q=12345',
    '/listing?sort=new', '/listing?page=2', 'javascript:void(0)', 'mailto:a@example.test',
    '/video/12345.mp4', '/video/12345', '/video/12346'
  ].map(path => link(path, { thumb: true }));
  const result = classifyChaseLinks(entries, PAGE);
  expect(result.excluded).toHaveLength(9);
  expect(result.qualified.concat(result.weak).map(entry => entry.url).sort()).toEqual([
    'https://example.test/video/12345',
    'https://example.test/video/12346'
  ]);
});

test('duplicate detail links merge thumbnail evidence without manufacturing frequency', () => {
  const result = classifyChaseLinks([
    link('/watch?v=101'),
    link('/watch?v=101', { thumb: true })
  ], PAGE);
  expect(result.qualified).toHaveLength(0);
  expect(result.weak).toHaveLength(1);
  expect(result.weak[0].url).toBe('https://example.test/watch?v=101');
  expect(result.weak[0].sources).toHaveLength(2);
  expect(result.weak[0].hasMediaThumb).toBe(true);
  expect(result.weak[0].repeated).toBe(false);
});

test('real GFF performer and rewind links stay navigation while video slugs remain chaseable', () => {
  const entries = [
    link('https://justthegays.tv/performer/legrand-wolf-104', { thumb: true }),
    link('https://justthegays.tv/performer/sean-ford-theonlyseanford-188', { thumb: true }),
    link('https://justthegays.tv/rewind/2026', { thumb: true }),
    link('https://justthegays.tv/video/hazel-hoffman-is-horny-after-his-shower-14rfn', { thumb: true }),
    link('https://justthegays.tv/video/tiktoker-playboysqr-jerks-in-a-cowboy-hat-12mtr', { thumb: true })
  ];
  const result = classifyChaseLinks(entries, 'https://justthegays.tv/p7025/category/youngtwink');
  expect(result.excluded.map(entry => entry.url)).toEqual([
    'https://justthegays.tv/performer/legrand-wolf-104',
    'https://justthegays.tv/performer/sean-ford-theonlyseanford-188',
    'https://justthegays.tv/rewind/2026'
  ]);
  expect(result.qualified.map(entry => entry.url)).toEqual([
    'https://justthegays.tv/video/hazel-hoffman-is-horny-after-his-shower-14rfn',
    'https://justthegays.tv/video/tiktoker-playboysqr-jerks-in-a-cowboy-hat-12mtr'
  ]);
  expect(result.qualified.every(entry => entry.confidence === 'strong')).toBe(true);
});

test('pattern detection distinguishes detail grammar from terminal assets', () => {
  expect(chaseLinkPattern(new URL('https://example.test/watch?v=42')).pattern).toBe(CHASE_PATTERNS.WATCH);
  expect(chaseLinkPattern(new URL('https://example.test/videos/a-slug-12345')).pattern).toBe(CHASE_PATTERNS.VIDEOS);
  expect(chaseLinkPattern(new URL('https://example.test/embed/abc')).pattern).toBe(CHASE_PATTERNS.EMBED);
  expect(chaseLinkPattern(new URL('https://example.test/12345')).pattern).toBe(CHASE_PATTERNS.NUMERIC);
  expect(chaseLinkPattern(new URL('https://example.test/a-slug-12345')).pattern).toBe(CHASE_PATTERNS.SLUG_ID);
  expect(chaseLinkPattern(new URL('https://example.test/video/12345.mp4')).reason).toBe('asset');
});
