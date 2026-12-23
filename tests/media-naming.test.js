'use strict';

// lib/media-naming.js is required directly here — the point of the extraction is
// that naming rules are testable without booting background.js in a VM. The same
// behaviour is asserted through the bundle elsewhere; these tests pin the module
// itself so a bad edit cannot hide behind the inliner.

const naming = require('../lib/media-naming.js');

describe('filename sanitising', () => {
  test('path separators and reserved characters are stripped', () => {
    expect(naming.sanitizeFilename('a/b\\c:d*e?f"g<h>i|j')).toBe('abcdefghij');
  });

  test('control characters are dropped and whitespace runs collapse', () => {
    expect(naming.sanitizeFilename('a\u0000\u001f  b\t\tc')).toBe('a bc');
  });

  test('an empty name falls back to a generic one', () => {
    expect(naming.sanitizeFilename('   ')).toBe('');
    expect(naming.sanitizeFilename(null)).toBe('');
    expect(naming.sanitizeFilename('_TPL_')).toBe('');
  });

  test('names are capped at 100 characters', () => {
    expect(naming.sanitizeFilename('x'.repeat(400))).toHaveLength(100);
  });

  test('a name is never cut in the middle of an emoji pair', () => {
    const cut = naming.sanitizeFilename(`${'x'.repeat(99)}😀tail`);
    expect(cut).toHaveLength(101);
    expect(cut).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  test('a trailing dot or space is dropped, because Windows rejects it', () => {
    expect(naming.sanitizeFilename('Bunny EP.   ')).toBe('Bunny EP');
    expect(naming.sanitizeFilename('..')).toBe('');
    expect(naming.sanitizeFilename(`${'x'.repeat(99)}...`)).toBe('x'.repeat(99));
  });

  test('a Windows device name is made into a file name', () => {
    for (const title of ['CON', 'nul', 'LPT1', 'COM3', 'CLOCK$']) {
      expect(naming.sanitizeFilename(title)).toBe(`${title}_`);
    }
    expect(naming.sanitizeFilename('CON.mp4')).toBe('CON.mp4');
  });
});

describe('asset id derivation', () => {
  test('the asset URL is consulted before the page URL', () => {
    // fromPage false: the id came from the asset, so it is unique to it.
    // fromLeaf true: a query id names the exact resource, not a directory above it.
    expect(naming.deriveVideoId('https://t.test/v.mp4?viewkey=abc123', 'https://t.test/p?viewkey=abc123'))
      .toEqual({ id: 'abc123', fromPage: false, fromLeaf: true });
  });

  test('a page-only id is flagged, because the caller must mix in the asset hash', () => {
    expect(naming.deriveVideoId('https://t.test/a.mp4', 'https://t.test/p?viewkey=abc123'))
      .toEqual({ id: 'abc123', fromPage: true, fromLeaf: true });
  });

  test('a path id is used when no parameter carries one', () => {
    // The id is the leaf file name itself, so it is leaf-grade even without a page.
    expect(naming.deriveVideoId('https://t.test/get_file/5/deadbeef/14843703.mp4'))
      .toEqual({ id: '14843703', fromPage: false, fromLeaf: true });
  });

  test('a long lowercase slug counts as an id', () => {
    // The slug names the directory the file sits in, not the file: the claim key
    // must add its own discriminator for this one.
    expect(naming.deriveVideoId('https://api.redgifs.com/v2/gifs/celebratedpotablelizard/hd.m3u8'))
      .toEqual({ id: 'celebratedpotablelizard', fromPage: false, fromLeaf: false });
  });

  test('same-resolution trailers from different films keep different ids', () => {
    const a = 'https://video-nss.flixcdn.com/sign/z2/z2Z53a/trailer/1080.mp4';
    const b = 'https://video-nss.flixcdn.com/sign/7l/7l20B1/trailer/1080.mp4';
    expect(naming.deriveVideoId(a, 'https://faphouse.com/videos/z2Z53a')).toMatchObject({
      id: 'z2Z53a', fromPage: false, fromLeaf: true
    });
    expect(naming.deriveVideoId(b, 'https://faphouse.com/videos/heartbreak-dakota-sadness-passion-7l20B1')).toMatchObject({
      id: '7l20B1', fromPage: false, fromLeaf: true
    });
    expect(naming.deriveVideoId(a).id).not.toBe(naming.deriveVideoId(b).id);
  });

  test('CDN preview and HLS paths use the owning film id', () => {
    expect(naming.deriveVideoId(
      'https://thumb-ah.flixcdn.com/xc/vI/vIcI7O/preview/big-720-pm35Nv.mp4'
    ).id).toBe('vIcI7O');
    expect(naming.deriveVideoId(
      'https://video-pr.xhcdn.com/key=x,end=1/data=1/media=hls4/eK/eKXQcS/format/1080.mp4.m3u8'
    ).id).toBe('eKXQcS');
  });

  test('nothing usable yields null', () => {
    expect(naming.deriveVideoId('https://t.test/ab', null)).toBe(null);
  });
});

describe('media text decoding', () => {
  test('HTML entities and JavaScript URL escapes share one decoder', () => {
    const escaped = String.raw`{"src":"https:\u002F\u002Fcdn.test\/clip.mp4?a=1&amp;b=2"}`;
    expect(naming.decodeMediaText(escaped)).toBe('{"src":"https://cdn.test/clip.mp4?a=1&b=2"}');
  });
});

describe('extension handling', () => {
  test('a stale image extension is replaced by the arriving container', () => {
    expect(naming.ensureMediaExtension('thumb.jpg', 'video/mp4')).toBe('thumb.mp4');
    expect(naming.ensureMediaExtension('shot.png', 'image/webp')).toBe('shot.webp');
  });

  test('an honest media extension is left alone', () => {
    expect(naming.ensureMediaExtension('clip.mp3', 'audio/mpeg')).toBe('clip.mp3');
  });

  test('an image suffix is dropped when the type says nothing useful', () => {
    expect(naming.ensureMediaExtension('thumb.jpg', 'application/octet-stream')).toBe('thumb');
  });

  // v2.2.8: the library held "Babe Blonde Boobs Cute OnlyFans Pussy Teen Tits.m4s.mp4"
  // (4,963,561 bytes, ffprobe-valid). The URL pointed at an ISO fragmented-MP4
  // segment, the server sent a content type we cannot map, so the name kept the
  // segment stem and the caller appended its container default on top of it.
  test('a stream stem is not a container and does not survive the default', () => {
    expect(naming.ensureMediaExtension('Babe Blonde Boobs [abc].m4s', 'application/octet-stream'))
      .toBe('Babe Blonde Boobs [abc]');
    expect(naming.ensureMediaExtension('Stream [123].ism', ''))
      .toBe('Stream [123]');
    // A mapped content type already relabels correctly; this is the same answer
    // the caller would build by hand.
    expect(naming.ensureMediaExtension('Stream [123].m4s', 'video/mp4')).toBe('Stream [123].mp4');
  });

  test('a real container on the name is still trusted when the type is unmappable', () => {
    expect(naming.ensureMediaExtension('Title [abc].mp4', 'application/octet-stream')).toBe('Title [abc].mp4');
    expect(naming.ensureMediaExtension('Title [abc].m4a', 'application/octet-stream')).toBe('Title [abc].m4a');
  });

  test('a card slug names the item when the page title is the site headline', () => {
    expect(naming.slugTitleFromUrl('https://faphouse.com/videos/amazing-gay-vr-12345')).toBe('Amazing Gay vr');
    expect(naming.slugTitleFromUrl('https://faphouse.com/videos/amazing-gay-vr-12345.mp4')).toBe('Amazing Gay vr');
    // 'vr' survives lower-case; a real word is title-cased.
    expect(naming.slugTitleFromUrl('/watch/big-tits-video_9912')).toBe('Big Tits Video');
  });

  test('a stub slug falls through instead of naming sixty files alike', () => {
    expect(naming.slugTitleFromUrl('https://site.test/videos/')).toBe('');
    expect(naming.slugTitleFromUrl('https://site.test/v/12345')).toBe('');
    expect(naming.slugTitleFromUrl('https://site.test/watch')).toBe('');
  });

  test('a direct manifest gets a page-title template instead of _TPL_', () => {
    const page = 'https://faphouse.com/videos/amazing-gay-vr-12345';
    const id = naming.shortUrlHash(page);
    expect(naming.ytDlpManifestTemplate(page, 'Amazing Gay VR')).toBe(
      `Amazing Gay VR [${id}].%(ext)s`);
    expect(naming.ytDlpManifestTemplate(page, '_TPL_')).toBe(
      `Amazing Gay vr [${id}].%(ext)s`);
    expect(naming.ytDlpManifestTemplate('https://site.test/videos/12345', '_TPL_')).toBeNull();
  });

  test('a preview URL names the film page that owns it', () => {
    expect(naming.previewOwnerUrl(
      'https://thumb-ah.flixcdn.com/xc/vI/vIcI7O/preview/big-720-pm35Nv.mp4',
      'https://faphouse.com/gay/videos/vr')).toBe('https://faphouse.com/videos/vIcI7O');
    expect(naming.previewOwnerUrl(
      'https://umb-ah.flixcdn.com/xc/eK/eKXQcS/heat-preview/fh_heatmap_preview_v6_a-big-720.mp4',
      'https://faphouse.com/gay/videos/vr')).toBe('https://faphouse.com/videos/eKXQcS');
    // Not a preview: no owner to resolve.
    expect(naming.previewOwnerUrl('https://cdn.test/full.mp4', 'https://site.test/p')).toBe('');
  });

  test('deriveExtension only accepts real containers', () => {
    expect(naming.deriveExtension('https://t.test/a/clip.webm?x=1')).toBe('webm');
    expect(naming.deriveExtension('https://t.test/a/page.html')).toBe('');
  });

  // The pre-download placeholder must not fall back to the mp4 default for a
  // photo: a webp URL that resolves to '' silently becomes ".mp4" in the template.
  test('a photo extension is derived from the path, not a query tail', () => {
    expect(naming.deriveExtension('/site.webp?v=x')).toBe('webp');
    expect(naming.deriveExtension('/site.webp#f')).toBe('webp');
    expect(naming.deriveExtension('/site.WEBP?q')).toBe('webp');
    expect(naming.deriveExtension('/a.b.c.png')).toBe('png');
    expect(naming.deriveExtension('/noext?q=.jpg')).toBe('');
    expect(naming.deriveExtension('https://static2.onlyfans.com/static/prod/f/abc/icons/site.webp?v=x')).toBe('webp');
  });
});

describe('page versus file', () => {
  test('a path with no extension is a page', () => {
    expect(naming.looksLikePageUrl('https://t.test/shorts/twink-middle-GpYts4')).toBe(true);
  });

  test('a media path is not a page, a manifest is media', () => {
    expect(naming.looksLikePageUrl('https://t.test/clip.mp4')).toBe(false);
    expect(naming.looksLikePageUrl('https://t.test/master.m3u8')).toBe(false);
  });

  test('an unparsable URL is not treated as a page', () => {
    expect(naming.looksLikePageUrl('not a url')).toBe(false);
  });
});

describe('volatile query parameters', () => {
  test('regenerated tokens and fragments are stripped', () => {
    expect(naming.normalizeMediaUrl('https://t.test/v.mp4?ts=1&token=x&quality=hi#f'))
      .toBe('https://t.test/v.mp4?quality=hi');
  });

  test('stable parameters survive', () => {
    expect(naming.normalizeMediaUrl('https://t.test/v.mp4?quality=hi')).toBe('https://t.test/v.mp4?quality=hi');
  });
});

describe('short URL hash', () => {
  test('is stable, 8 hex characters, and differs per URL', () => {
    const first = naming.shortUrlHash('https://t.test/a.mp4');
    expect(first).toMatch(/^[0-9a-f]{8}$/);
    expect(naming.shortUrlHash('https://t.test/a.mp4?ts=99')).toBe(first);
    expect(naming.shortUrlHash('https://t.test/b.mp4')).not.toBe(first);
  });
});

describe('site label', () => {
  test('a two-part public suffix keeps the meaningful label', () => {
    expect(naming.deriveSiteName('https://www.example.co.uk/watch')).toBe('example');
  });

  test('an IP literal is kept whole', () => {
    expect(naming.deriveSiteName('http://127.0.0.1:8080/x')).toBe('127.0.0.1');
  });

  test('an empty or unparsable value yields an empty token, not the fallback name', () => {
    expect(naming.deriveSiteName('nope')).toBe('');
  });
});

describe('asset registry identity', () => {
  test('site and id compose into a versioned key', () => {
    expect(naming.assetRegistryKey('sex', '12345')).toBe('v2:sex:12345');
  });

  test('a missing half yields no key', () => {
    expect(naming.assetRegistryKey('sex', null)).toBe(null);
  });

  test('gallery images and untitled items need the suffix, titled videos do not', () => {
    expect(naming.galleryAssetNeedsSuffix({ kind: 'gif' }, 'https://t.test/a.mp4', 'v2:s:1')).toBe(true);
    expect(naming.galleryAssetNeedsSuffix({ url: 'https://t.test/a.webp' }, 'https://t.test/a.webp', 'v2:s:1')).toBe(true);
    expect(naming.galleryAssetNeedsSuffix({ title: 'Named' }, 'https://t.test/a.mp4', 'v2:s:1')).toBe(false);
    expect(naming.galleryAssetNeedsSuffix({ title: 'Named' }, 'https://t.test/a.mp4', null)).toBe(false);
  });
});

describe('filename templates', () => {
  const fields = { title: 'My Clip', id: 'abc123', site: 't', ext: 'mp4', date: '2026-01-01', quality: '1080' };

  test('tokens substitute and the extension is enforced', () => {
    const built = naming.buildDownloadFilename({
      template: '{title} [{id}].{ext}',
      title: 'My Clip',
      id: 'abc123',
      ext: 'mp4'
    });
    expect(built).toBe('My Clip [abc123].mp4');
  });

  test('an unknown token stays visible instead of vanishing', () => {
    expect(naming.expandFilenameTemplate('{title}-{nope}', fields)).toBe('My Clip-{nope}');
  });

  test('every substituted value is sanitised against traversal', () => {
    const built = naming.expandFilenameTemplate('{title}', { title: 'a/../b' });
    expect(built).not.toContain('/');
  });
});

describe('VDH smart naming rules', () => {
  test('the recovered VDH default uses %title and its length cap', () => {
    const rules = naming.smartRulesFromConfig('[{"template":"%title","max_length":64}]');
    const built = naming.buildDownloadFilename({
      title: 'My Clip', id: 'abc123', url: 'https://cdn.test/v.mp4',
      pageUrl: 'https://site.test/watch', smartRules: rules
    });
    expect(built).toBe('My Clip');
    expect(naming.buildDownloadFilename({
      title: 'x'.repeat(90), url: 'https://cdn.test/v.mp4',
      pageUrl: 'https://site.test/watch', smartRules: rules
    })).toHaveLength(64);
  });

  test('compiled VDH state keeps specific rules ahead of its default', () => {
    const rules = naming.smartRulesFromConfig({
      default_: { template: '%title', max_length: 64 },
      rules: [{ url: 'site.test', template: '%title - Site', subdir: 'site' }]
    });
    const fields = {
      title: 'My Clip', url: 'https://cdn.test/v.mp4',
      pageUrl: 'https://site.test/watch', smartRules: rules
    };
    expect(naming.buildDownloadFilename(fields)).toBe('My Clip - Site');
    expect(naming.smartDirectoryFor(rules, fields)).toBe('site');
    expect(naming.buildDownloadFilename({
      ...fields, pageUrl: 'https://other.test/watch'
    })).toBe('My Clip');
  });

  test('VDH directory and compiled subdir both survive later renames', () => {
    const rules = naming.smartRulesFromConfig([
      { url: 'site.test', template: '%title', subdir: 'gays/{site}', selector: 'h2.title' }
    ]);
    const directory = naming.smartDirectoryFor(rules, {
      pageUrl: 'https://site.test/watch', site: 'site', title: 'My Clip'
    });
    expect(directory).toBe('gays/site');
    expect(naming.withSmartDirectory('clip.mp4', directory)).toBe('gays/site/clip.mp4');
    expect(naming.pickBaseFilename('gays/site/clip.mp4', 'My Clip', 'https://site.test/watch'))
      .toBe('gays/site/My Clip');
  });

  test('VDH percent tokens include selector and hostname', () => {
    expect(naming.expandFilenameTemplate('%selector - %title', {
      selector: 'Card title', title: 'My Clip', site: 'site'
    })).toBe('Card title - My Clip');
    expect(naming.expandFilenameTemplate('%hostname/%title', {
      title: 'My Clip', site: 'site'
    })).toBe('site-My Clip');
  });
  test('TOML source imports defaults, rules, and multiline replacements', () => {
    const rules = naming.smartRulesFromConfig(`
      max_length = 64
      template = '%title'
      force_doc_title = true
      [[rule]]
      url = "site.test"
      template = '%title - %hostname'
      directory = 'gays'
      selector = 'h2.title'
      max_length = 190
      replace = [
        {from = "foo", to = "bar"},
        {from = "[", to = ""}
      ]
    `);
    expect(rules).toHaveLength(2);
    expect(rules[0]).toMatchObject({
      url: 'site.test', template: '%title - %hostname', max_length: 190,
      directory: 'gays', selector: 'h2.title', force_doc_title: true
    });
    expect(rules[0].replace).toEqual([{ from: 'foo', to: 'bar' }, { from: '[', to: '' }]);
    expect(rules[1]).toMatchObject({ template: '%title', max_length: 64, force_doc_title: true });
    expect(naming.buildDownloadFilename({
      title: 'Foo [foo]', url: 'https://cdn.test/v.mp4',
      pageUrl: 'https://site.test/watch', smartRules: rules
    })).toBe('bar bar - site');
  });

  test('VDH replacements and sanitizing are applied in order', () => {
    expect(naming.applySmartReplacements('Foo foo', [{ from: 'foo', to: 'bar' }])).toBe('bar bar');
    expect(naming.applySmartReplacements('A [B]', [{ from: '[', to: '' }])).toBe('A B]');
    expect(naming.sanitizeSmartName('  Hello: [World]!  ')).toBe('Hello World');
  });
});

describe('DASH manifests as payloads', () => {
  const enc = (text) => new TextEncoder().encode(text);

  // A manifest served from a tokenised URL carries no .mpd suffix, so the
  // magic-byte gate is the only thing between it and "non-media body".
  test('an MPD with an XML declaration is media', () => {
    expect(naming.looksLikeMediaPayload(enc('<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash" profiles="x"><Period/></MPD>')))
      .toBe(true);
  });

  test('a bare MPD root is media', () => {
    expect(naming.looksLikeMediaPayload(enc('<MPD xmlns="urn:mpeg:dash">'))).toBe(true);
  });

  test('HTML is still an interstitial, with or without an XML declaration', () => {
    expect(naming.looksLikeMediaPayload(enc('<!DOCTYPE html><html><body>nope</body></html>'))).toBe(false);
    expect(naming.looksLikeMediaPayload(enc('<?xml version="1.0"?><html><body>x</body></html>'))).toBe(false);
  });

  test('JSON is still rejected', () => {
    expect(naming.looksLikeMediaPayload(enc('{"gif":{}}'))).toBe(false);
  });
});

describe('content-type gate knows a DASH manifest', () => {
  // api.xvid.com serves JFF's MPD as application/xml; rejecting it refused the
  // manifest before the payload guard could see it.
  test('xml types are allowed through to the payload guard', () => {
    expect(naming.isMediaContentType('application/xml')).toBe(true);
    expect(naming.isMediaContentType('text/xml; charset=utf-8')).toBe(true);
  });

  test('html and json are still refused', () => {
    expect(naming.isMediaContentType('text/html; charset=UTF-8')).toBe(false);
    expect(naming.isMediaContentType('application/json')).toBe(false);
  });
});

describe('signed URLs keep their credential', () => {
  // CloudFront carries Policy + Signature + Key-Pair-Id; dropping Signature (it is
  // in the volatile list) turned every preview into a 403.
  test('a CloudFront signed URL is left intact', () => {
    const url = 'https://d.cloudfront.net/a.mp3?Policy=p&Signature=s&Key-Pair-Id=k&ts=1';
    expect(naming.normalizeMediaUrl(url)).toContain('Signature=s');
    expect(naming.normalizeMediaUrl(url)).toContain('Key-Pair-Id=k');
  });

  test('an S3 presigned URL is left intact', () => {
    const url = 'https://s3.amazonaws.com/b/a.mp3?X-Amz-Signature=abc&X-Amz-Expires=60&token=x';
    expect(naming.normalizeMediaUrl(url)).toBe(url);
  });

  test('unsigned URLs still lose their volatile parameters', () => {
    expect(naming.normalizeMediaUrl('https://h/a.mp3?token=t&quality=hi'))
      .toBe('https://h/a.mp3?quality=hi');
  });
});

describe('asset identity in names', () => {
  // "/2024/" is a year in the path, not an id: a whole page of images collapsed
  // onto one name and the browser added "(1)".. "(n)".
  test('a numeric path segment is replaced by the URL hash', () => {
    const name = naming.buildDownloadFilename({ title: 'Sex Male Moan', id: '2024', url: 'https://a.test/img/2024/a.jpg' });
    expect(name).toMatch(/^Sex Male Moan \[[0-9a-f]{8}\]$/);
  });

  test('a titled video keeps its clean name even with a numeric id', () => {
    expect(naming.buildDownloadFilename({ title: 'Clip', id: '12345', url: 'https://a.test/v/12345.mp4' }))
      .toBe('Clip');
  });

  test('a shared directory name gives each icon its own name', () => {
    // Every file under /cthumbnails/ derived the id "cthumbnails", so a whole
    // icon batch landed as one name and the browser counted (1)..(n).
    const a = naming.buildDownloadFilename({
      title: 'Twinkaboo - Gay Twink Porn Site',
      id: 'cthumbnails',
      url: 'https://assets.test/cthumbnails/blue.png'
    });
    const b = naming.buildDownloadFilename({
      title: 'Twinkaboo - Gay Twink Porn Site',
      id: 'cthumbnails',
      url: 'https://assets.test/cthumbnails/red.png'
    });
    expect(a).not.toBe(b);
    expect(a).toMatch(/^Twinkaboo - Gay Twink Porn Site \[blue-[0-9a-f]{6,8}\]$/);
    expect(b).toMatch(/^Twinkaboo - Gay Twink Porn Site \[red-[0-9a-f]{6,8}\]$/);
  });

  test('icons sharing a stem under different hosts still differ', () => {
    const a = naming.buildDownloadFilename({ title: 'T', id: 'cthumbnails', url: 'https://a.test/cthumbnails/icon.png' });
    const b = naming.buildDownloadFilename({ title: 'T', id: 'cthumbnails', url: 'https://b.test/cthumbnails/icon.png' });
    expect(a).not.toBe(b);
  });

  test('an id that is a higher-level directory still gives each file its own name', () => {
    // JustFor.Fans album photos: .../media/8/1/9/<postkey>/<album>/0001-<uuid>.jpeg.
    // deriveVideoId finds the 32-char hex postkey before the dashed per-photo stem,
    // so every photo in the album derived the same id and nine distinct photos
    // landed under one name, which the browser resolved with "(1)".."(8)".
    const postkey = '819975a398067dff95f63ad170c44fe8';
    const album = '1507523-MC-1641758928401';
    const photo = (n, uuid) => naming.buildDownloadFilename({
      title: 'Fitness_Mgs @ JustFor.Fans',
      id: postkey,
      url: `https://media.justfor.fans/media/8/1/9/${postkey}/${album}/000${n}-${uuid}.jpeg`
    });
    const one = photo(1, 'F9A81672-0FCF-4106-A8E2-5D09F64D8F6F');
    const two = photo(2, '403F532F-9457-4909-B5D5-70D80B97D920');
    const four = photo(4, '14F2F0A3-46E7-404A-9610-85DFAF5D9D93');
    expect(one).not.toBe(two);
    expect(one).not.toBe(four);
    expect(two).not.toBe(four);
    expect(one).toMatch(/^Fitness_Mgs @ JustFor\.Fans \[0001-F-[0-9a-f]{5}\]$/);
    expect(two).toMatch(/^Fitness_Mgs @ JustFor\.Fans \[0002-4-[0-9a-f]{5}\]$/);
  });

  test('a path id that is not the parent directory is left alone', () => {
    expect(naming.buildDownloadFilename({
      title: 'Clip',
      id: 'nice-clip-name',
      url: 'https://a.test/v/nice-clip-name.mp4'
    })).toBe('Clip');
  });

  test('signed-token spellings of one manifest collapse to one key', () => {
    // Each tab mints its own md5/expires pair; without stripping them the same
    // video queues once per tab and lands as (1), (2), ...
    const a = naming.normalizeMediaUrl('https://cdn.test/master.m3u8?md5=aaa&expires=111');
    const b = naming.normalizeMediaUrl('https://cdn.test/master.m3u8?md5=bbb&expires=222');
    expect(a).toBe(b);
    expect(a).toBe('https://cdn.test/master.m3u8');
  });

  test('a real CloudFront signature is left whole', () => {
    const url = 'https://cdn.test/v.mp4?Policy=p&Signature=s&Key-Pair-Id=k';
    expect(naming.normalizeMediaUrl(url)).toBe(url);
  });

  test('a generic base always gets a hash so it cannot collide', () => {
    const a = naming.buildDownloadFilename({ title: null, id: null, url: 'https://a.test/a.mp4' });
    const b = naming.buildDownloadFilename({ title: null, id: null, url: 'https://a.test/b.mp4' });
    expect(a).not.toBe(b);
    expect(a).toMatch(/^downloaded_media \[[0-9a-f]{8}\]$/);
  });

  test('a titled video keeps its clean name', () => {
    expect(naming.buildDownloadFilename({ title: 'Nice Clip', id: 'abcdef12', url: 'https://a.test/v.mp4' }))
      .toBe('Nice Clip');
  });
});

describe('container sniffing decides whether the remux is the right instrument', () => {
  // The log that started this: a capture named .ts whose bytes were fragmented
  // MP4. ffmpeg said "trun track id unknown, no tfhd was found" and the remux
  // path treated that as a remux failure, when the truth was that the fragment
  // never carried an init segment and no tool could open it alone.
  const ts = () => {
    // Three MPEG-TS packets: sync byte 0x47 every 188 bytes.
    const packets = new Uint8Array(188 * 3);
    packets[0] = 0x47;
    packets[188] = 0x47;
    packets[376] = 0x47;
    return packets;
  };
  const box = (type, payload = 0) => {
    const size = 8 + payload;
    const bytes = new Uint8Array(size);
    bytes[0] = (size >>> 24) & 0xff;
    bytes[1] = (size >>> 16) & 0xff;
    bytes[2] = (size >>> 8) & 0xff;
    bytes[3] = size & 0xff;
    for (let i = 0; i < 4; i++) bytes[4 + i] = type.charCodeAt(i);
    return bytes;
  };
  const join = (...parts) => {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  };

  test('an MPEG-TS capture is recognised by its repeated packet sync', () => {
    expect(naming.sniffContainer(ts())).toBe('mpegts');
  });

  test('a complete MP4 is MP4, not a fragment', () => {
    expect(naming.sniffContainer(join(box('ftyp'), box('moov')))).toBe('mp4');
  });

  test('ftyp + moof is a fragment: it has no init segment of its own', () => {
    expect(naming.sniffContainer(join(box('ftyp'), box('moof'), box('mdat', 16)))).toBe('mp4-fragment');
    expect(naming.sniffContainer(join(box('styp'), box('moof')))).toBe('mp4-fragment');
  });

  test('an empty or unreadable body has no container', () => {
    expect(naming.sniffContainer(new Uint8Array(0))).toBeNull();
    expect(naming.sniffContainer(null)).toBeNull();
    expect(naming.sniffContainer(new TextEncoder().encode('{"error":"denied"}'))).toBeNull();
  });

  test('only MPEG-TS (or an unknown .ts body) is sent to ffmpeg', () => {
    expect(naming.remuxPlan({ path: 'a.ts', container: 'mpegts' }).mode).toBe('remux');
    expect(naming.remuxPlan({ path: 'a.ts', container: null }).mode).toBe('remux');
    for (const container of ['mp4', 'mp4-fragment', 'matroska']) {
      const plan = naming.remuxPlan({ path: 'a.ts', container });
      expect(plan.mode).toBe('skip');
      expect(plan.note).toBeTruthy();
    }
  });

  test('a non-.ts file is never remuxed, whatever the container says', () => {
    expect(naming.remuxPlan({ path: 'a.mp4', container: 'mpegts' })).toEqual({ mode: 'skip', note: null });
    expect(naming.remuxPlan({})).toEqual({ mode: 'skip', note: null });
  });
});

describe('a DASH init segment is not a playable video', () => {
  const box = (type, payload = 0) => {
    const size = 8 + payload;
    const bytes = new Uint8Array(size);
    bytes[0] = (size >>> 24) & 0xff;
    bytes[1] = (size >>> 16) & 0xff;
    bytes[2] = (size >>> 8) & 0xff;
    bytes[3] = size & 0xff;
    for (let i = 0; i < 4; i++) bytes[4 + i] = type.charCodeAt(i);
    return bytes;
  };
  const join = (...parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };

  test('ftyp + free + moov with no mdat is an init segment', () => {
    const init = join(box('ftyp', 8), box('free', 8), box('moov', 64));
    expect(naming.sniffContainer(init)).toBe('mp4');
    expect(naming.isInitOnlyMp4(init)).toBe(true);
  });

  test('init plus a fragment with mdat is a real video', () => {
    const withData = join(box('ftyp', 8), box('moov', 64), box('moof', 16), box('mdat', 32));
    expect(naming.sniffContainer(withData)).toBe('mp4-fragment');
    expect(naming.isInitOnlyMp4(withData)).toBe(false);
  });

  test('a plain MP4 with mdat stays mp4', () => {
    const full = join(box('ftyp', 8), box('moov', 16), box('mdat', 32));
    expect(naming.sniffContainer(full)).toBe('mp4');
    expect(naming.isInitOnlyMp4(full)).toBe(false);
  });

  test('a faststart prefix (moov first, mdat in a later chunk) is not init-only', () => {
    const prefix = join(box('ftyp', 8), box('moov', 16));
    // The guard only fires on a complete single-chunk body; a truncated walk
    // with trailing bytes must never reject a real video.
    const truncated = join(prefix, new Uint8Array([0, 0, 0x20, 0x6d, 0x64, 0x61, 0x74, 0x00]));
    expect(naming.isInitOnlyMp4(truncated)).toBe(false);
  });
});

// The pmvhaven filename: site title furniture ("( 6c204ccd)") plus a
// mid-token truncation that left a dangling paren. VDH's name for the same
// video carried neither.
describe('title furniture and truncation', () => {
  const { tidyTitle, sanitizeFilename, resolveItemTitle } = require('../lib/media-naming.js');

  test('tidyTitle strips a trailing id paren, closed or dangling', () => {
    expect(tidyTitle('Some Credits (A Series PMV) ( 6c204ccd)'))
      .toBe('Some Credits (A Series PMV)');
    expect(tidyTitle('Some Credits ( 6c204ccd'))
      .toBe('Some Credits');
    expect(tidyTitle('Some Credits (A Series PMV)'))
      .toBe('Some Credits (A Series PMV)');
  });

  test('sanitizeFilename cuts on a word, never mid-token', () => {
    const title = 'word '.repeat(20).trim();
    const out = sanitizeFilename(title);
    expect(out.length).toBeLessThanOrEqual(100);
    expect(out.endsWith('word')).toBe(true);
  });

  test('sanitizeFilename drops a dangling open paren left by truncation', () => {
    expect(sanitizeFilename('Some Credits (part')).toBe('Some Credits');
    expect(sanitizeFilename('Some Credits ( 6c204ccd')).toBe('Some Credits');
  });

  test('resolveItemTitle keeps the id paren out of the name', () => {
    const name = resolveItemTitle({ jsonLdName: 'Episode Four Credits ( 6c204ccd)' }, 0);
    expect(name).toBe('Episode Four Credits');
  });
});

describe('impostor titles are vetoed before they reach disk', () => {
  const { isJunkName, sanitizeFilename } = require('../lib/media-naming.js');

  test('the <video> element fallback text is not a name (67 of 710 measured rows)', () => {
    expect(isJunkName('Your browser does not support the video tag.')).toBe(true);
    expect(isJunkName("Sorry, your browser doesn't support embedded videos")).toBe(true);
    expect(isJunkName('Your browser does not support HTML5 video.')).toBe(true);
    expect(isJunkName('This browser does not support the video element')).toBe(true);
  });

  test('a vetoed title sanitises to empty so the cascade falls through', () => {
    expect(sanitizeFilename('Your browser does not support the video tag')).toBe('');
  });

  test('a re-enqueued itemId echo is not a name (27 measured rows)', () => {
    expect(isJunkName('retry-item-f8c3a694-1b2c-4d5e-8f90-abcdef123456-1797014502617')).toBe(true);
    expect(isJunkName('retry-retry-retry-item-f8c3a694-1b2c-4d5e-8f90-abcdef123456-1797014502617')).toBe(true);
  });

  test('a real title survives the veto, including one that mentions tags', () => {
    expect(isJunkName('Zayn Dom Fucks Braden Sherota Before Cumming On His Ass')).toBe(false);
    expect(isJunkName('View and share playlists - JustTheGays')).toBe(false);
    expect(isJunkName('Hot Video Tags')).toBe(false);
    expect(isJunkName('trending recent')).toBe(false);
  });
});
