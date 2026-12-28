'use strict';

// Video DownloadHelper's smartnaming.toml gives the operator a per-host rule:
// a template, a length cap, a directory, and an optional page selector. The
// steal lives in lib/media-naming.js. These tests pin the semantics that make
// a VDH rule file load without surprises, and pin the one thing that must not
// change: with no rules configured, names are exactly what they used to be.

const naming = require('../lib/media-naming.js');

describe('smart naming rules: parsing', () => {
  test('nothing configured is an empty rule list, not a crash', () => {
    expect(naming.smartRulesFromConfig(undefined)).toEqual([]);
    expect(naming.smartRulesFromConfig(null)).toEqual([]);
    expect(naming.smartRulesFromConfig('not json')).toEqual([]);
    expect(naming.smartRulesFromConfig({})).toEqual([]);
    expect(naming.smartRulesFromConfig([{ url: 'foo.com', template: 'x' }])).toHaveLength(1);
  });

  test('a JSON string is accepted, and camelCase maxLength is the same knob', () => {
    const rules = naming.smartRulesFromConfig('[{"url":"foo.com","template":"fb-{title}","maxLength":20}]');
    expect(rules[0].max_length).toBe(20);
    expect(rules[0].template).toBe('fb-{title}');
  });
});

describe('smart naming rules: matching', () => {
  test('host match, subdomain match, path-prefix rule, and a rule with no url', () => {
    expect(naming.smartRuleMatchesUrl({ url: 'foo.com' }, 'https://foo.com/a/b.mp4')).toBe(true);
    expect(naming.smartRuleMatchesUrl({ url: 'foo.com' }, 'https://cdn.foo.com/a/b.mp4')).toBe(true);
    expect(naming.smartRuleMatchesUrl({ url: 'foo.com/bar' }, 'https://foo.com/bar/baz/x.mp4')).toBe(true);
    expect(naming.smartRuleMatchesUrl({ url: 'foo.com' }, 'https://bar.com/a.mp4')).toBe(false);
    expect(naming.smartRuleMatchesUrl({}, 'https://anywhere.test/x')).toBe(true);
  });

  test('first matching rule wins; no match returns null so the caller keeps its own template', () => {
    const rules = naming.smartRulesFromConfig([
      { url: 'bar.com', template: 'B-{title}' },
      { url: 'foo.com', template: 'F-{title}' }
    ]);
    expect(naming.matchSmartRule(rules, 'https://foo.com/v/1.mp4').template).toBe('F-{title}');
    expect(naming.matchSmartRule(rules, 'https://zzz.test/v/1.mp4')).toBeNull();
  });
});

describe('smart naming rules: templates', () => {
  test('VDH percent syntax drops in: %title and %hostname', () => {
    expect(naming.expandFilenameTemplate('%title', { title: 'Big Scene', site: 'foo.com' }))
      .toBe('Big Scene');
    expect(naming.expandFilenameTemplate('%title-%hostname', { title: 'Big Scene', site: 'foo.com' }))
      .toBe('Big Scene-foo.com');
  });

  test('%selector reads the field the content script would fill in', () => {
    expect(naming.expandFilenameTemplate('{selector} {id}', { selector: 'Chapter 3', id: 'x9' }))
      .toBe('Chapter 3 x9');
  });

  test('a rule template beats the global template, and a non-matching host keeps the global one', () => {
    const fields = {
      url: 'https://cdn.foo.com/v/1.mp4',
      pageUrl: 'https://foo.com/v/1',
      title: 'Scene One',
      template: 'GLOBAL-{title}',
      smartRules: naming.smartRulesFromConfig([{ url: 'foo.com', template: 'RULE-{title}' }])
    };
    expect(naming.buildDownloadFilename(fields)).toBe('RULE-Scene One');
    const other = { ...fields, url: 'https://cdn.zzz.test/v/1.mp4', pageUrl: 'https://zzz.test/v/1' };
    expect(naming.buildDownloadFilename(other)).toBe('GLOBAL-Scene One');
  });
});

describe('smart naming rules: length cap', () => {
  test('max_length truncates and keeps the extension', () => {
    expect(naming.applySmartMaxLength('A Very Long Scene Name Indeed.mp4', 15)).toBe('A Very Long.mp4');
    expect(naming.applySmartMaxLength('no extension here', 8)).toBe('no exten');
  });

  test('no cap means no opinion: today\'s names survive untouched', () => {
    const long = 'Andrewxtyler Suck Eachother Tyxxxdrew 89 playlists-61';
    expect(naming.applySmartMaxLength(long, 0)).toBe(long);
    expect(naming.applySmartMaxLength(long, undefined)).toBe(long);
    expect(naming.applySmartMaxLength(long, 64)).toBe(long);
  });

  test('the cap only fires through a rule (or an explicit fields.maxLength)', () => {
    const fields = {
      url: 'https://foo.com/v/1.mp4',
      pageUrl: 'https://foo.com/v/1',
      title: 'Andrewxtyler Suck Eachother Tyxxxdrew 89 playlists-61',
      ext: 'mp4',
      smartRules: naming.smartRulesFromConfig([{ url: 'foo.com', max_length: 24 }])
    };
    expect(naming.buildDownloadFilename(fields).length).toBeLessThanOrEqual(24);
    expect(naming.buildDownloadFilename({ ...fields, smartRules: [] })).toBe(fields.title);
  });
});

describe('smart naming rules: directory', () => {
  test('per-rule directory expands {site} and cannot escape with separators', () => {
    const rules = naming.smartRulesFromConfig([{ url: 'foo.com', directory: 'foo/{site}/downloads' }]);
    expect(naming.smartDirectoryFor(rules, { pageUrl: 'https://foo.com/v/1', site: 'foo.com' }))
      .toBe('foo/foo.com/downloads');
    const escape = naming.smartRulesFromConfig([{ url: 'foo.com', directory: '../../../etc' }]);
    expect(naming.smartDirectoryFor(escape, { pageUrl: 'https://foo.com/v/1', site: 'foo.com' }))
      .toBe('etc');
  });

  test('no rule or no directory means null: the caller keeps the single download root', () => {
    expect(naming.smartDirectoryFor([], { pageUrl: 'https://foo.com/' })).toBeNull();
    expect(naming.smartDirectoryFor(
      naming.smartRulesFromConfig([{ url: 'foo.com' }]),
      { pageUrl: 'https://foo.com/' }
    )).toBeNull();
  });
});

describe('smart naming rules: no behaviour change without configuration', () => {
  test('an asset named with no rules and no template is named as before', () => {
    const fields = {
      url: 'https://cdn.gff.network/p/bFuoWDqVnqN6j7oM.mp4',
      pageUrl: 'https://justthegays.tv/playlists/2512-173/watch/x',
      title: 'AndrewxTyler suck eachother',
      id: 'tk9'
    };
    const plain = naming.buildDownloadFilename(fields);
    const withEmptyRules = naming.buildDownloadFilename({ ...fields, smartRules: [] });
    expect(withEmptyRules).toBe(plain);
    expect(plain).toContain('AndrewxTyler suck eachother');
  });
});


describe('smart naming rules: host and path boundaries', () => {
  test('a lookalike host and a lookalike path do not inherit a rule', () => {
    expect(naming.smartRuleMatchesUrl({ url: 'pornhub.com' }, 'https://notpornhub.com/v/1')).toBe(false);
    expect(naming.smartRuleMatchesUrl({ url: 'pornhub.com' }, 'https://sub.pornhub.com/v/1')).toBe(true);
    expect(naming.smartRuleMatchesUrl({ url: 'foo.com/bar' }, 'https://foo.com/barista/x.mp4')).toBe(false);
    expect(naming.smartRuleMatchesUrl({ url: 'foo.com/bar' }, 'https://foo.com/bar/x.mp4')).toBe(true);
  });
});
