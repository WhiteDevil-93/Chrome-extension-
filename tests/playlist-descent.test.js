

'use strict';

const naming = require('../lib/media-naming.js');

// --- a listing of listings (the playlist directory) -------------------------
// Measured 2026-12-14 on justthegays.tv: /playlists carried 130 anchors shaped
// /playlists/1126-244 and 10 the card rules accepted (the /watch/playall links,
// which 302 to each playlist's FIRST video), while /playlists/1126-244 itself
// holds 60 watch cards. A crawl started on the directory therefore opened 10
// single videos and the operator's "every video in the playlist" was 10 of 60 by
// construction. These assertions pin the two sweeps apart so descent can read the
// directory without a site table.
describe('playlist directories are listings, not videos', () => {
  const DIRECTORY_HTML = [
    '<html><body>',
    '<a href="/playlists">Playlists</a>',
    '<a href="/playlists/1126-244" title="Gym Bums">Gym Bums</a>',
    '<a href="https://justthegays.tv/playlists/2512-173">Other shelf</a>',
    '<a href="/playlists/1126-244/watch/11-inch-stuffing">Card</a>',
    '<a href="/playlists/1126-244/watch/playall">Play all</a>',
    '<a href="/performer/braden-sherota-flowasthetao-131">Performer</a>',
    '<a href="https://elsewhere.test/playlists/9-9">Foreign shelf</a>',
    '<a href="/playlists/1126-244">Same shelf twice</a>',
    '</body></html>'
  ].join('\n');
  const PAGE = 'https://justthegays.tv/playlists';

  test('a playlist page is a listing; its watch cards and the directory itself are not', () => {
    expect(naming.isListingPageUrl('https://justthegays.tv/playlists/1126-244')).toBe(true);
    expect(naming.isListingPageUrl('https://justthegays.tv/playlists/1126-244/watch/slug')).toBe(false);
    expect(naming.isListingPageUrl('https://justthegays.tv/playlists')).toBe(false);
    expect(naming.isVideoPageUrl(new URL('https://justthegays.tv/playlists/1126-244'))).toBe(false);
  });

  test('the shelf sweep and the card sweep answer different questions about one page', () => {
    const shelves = naming.extractListingPageLinks(DIRECTORY_HTML, PAGE).map(link => link.url);
    const cards = naming.extractVideoPageLinks(DIRECTORY_HTML, PAGE).map(link => link.url);
    expect(shelves).toEqual([
      'https://justthegays.tv/playlists/1126-244',
      'https://justthegays.tv/playlists/2512-173'
    ]);
    expect(cards).toEqual([
      'https://justthegays.tv/playlists/1126-244/watch/11-inch-stuffing',
      'https://justthegays.tv/playlists/1126-244/watch/playall'
    ]);
  });

  test('both sweeps share origin, self-link, dedupe and title policy', () => {
    // The directory link to itself is the page, not a shelf; the foreign shelf is
    // another origin; the repeated relative link is one shelf. All three rules
    // were written once, for cards — the listing sweep inherits them rather than
    // re-implementing them badly.
    const html = '<a href="/playlists">self</a>' +
      '<a href="https://elsewhere.test/playlists/9-9">foreign</a>' +
      '<a href="/playlists/9-9" title="One">first</a>' +
      '<a href="/playlists/9-9">again</a>';
    expect(naming.extractListingPageLinks(html, PAGE)).toEqual([
      { url: 'https://justthegays.tv/playlists/9-9', title: 'One' }
    ]);
  });

  test('an ordinary card listing has no shelves to descend into', () => {
    // /p6921/trending-recent measured 178 card links and zero shelf anchors: the
    // descent rule must cost that page nothing, which it can only do if the
    // listing sweep stays empty there.
    const html = '<a href="/p6921/trending-recent">self</a>' +
      '<a href="/videos/abc123/watch/twink-one">One</a>' +
      '<a href="/videos/def456/watch/twink-two">Two</a>';
    const page = 'https://justthegays.tv/p6921/trending-recent';
    expect(naming.extractListingPageLinks(html, page)).toEqual([]);
    expect(naming.extractVideoPageLinks(html, page)).toHaveLength(2);
  });
});
