'use strict';

// The drop-class vocabulary is a contract: these strings are written into the
// host log and the funnel ledger and rendered back as row labels, so a rename
// silently breaks every log line already on disk. One frozen source, and the
// popup plus the worker read from it instead of re-typing literals.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(ROOT, name), 'utf8');

const { DROP_CLASSES, CHASE_FUNNEL_STAGES } = require('../lib/drop-classes.js');
const { funnelStageClass } = require('../lib/funnel-classes.js');

// Comments may quote a class name; only code is checked.
const stripComments = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

const CANONICAL = {
  BELOW_FLOOR: 'below-size-floor',
  DUPLICATE: 'dup',
  VISIBILITY: 'visibility',
  SITE_ART: 'decor/siteArt',
  SIGNATURE_EXPIRED: 'signature-expired-on-select',
  STILL_IMAGE: 'still-image',
  AWAITING_SESSION: 'awaiting-session',
  REFERER_DEFEATED: 'referer-defeated',
  LINK_EXPIRED: 'link-expired',
  PAYLOAD_NOT_MEDIA: 'payload-not-media',
  UNRECOVERABLE_403: 'unrecoverable-403',
  DRM_UNARMED: 'drm-unarmed',
  CHASE_BUDGET_EXCEEDED: 'chase-budget-exceeded',
  CHASE_LOAD_FAILED: 'chase-load-failed',
  CHASE_NO_VIDEO_FOUND: 'chase-no-video-found',
  PREVIEW_SUPERSEDED: 'preview-superseded',
  STORYBOARD_ARTIFACT: 'storyboard-artifact',
  AD_NETWORK: 'ad-network',
  AD_SLOT: 'ad-slot',
  AD_CREATIVE: 'ad-creative',
  SITE_CHROME: 'site-chrome',
  QUALITY_DOWNGRADE: 'quality-downgrade',
  QUALITY_UPGRADE: 'quality-upgrade'
};

test('the vocabulary is frozen and matches the canonical strings', () => {
  expect(Object.isFrozen(DROP_CLASSES)).toBe(true);
  expect(DROP_CLASSES).toEqual(CANONICAL);
  expect(Object.isFrozen(CHASE_FUNNEL_STAGES)).toBe(true);
  expect(CHASE_FUNNEL_STAGES).toEqual({ CHASED: 'chased', CHASED_YIELD: 'chasedYield' });
});

test('every canonical string appears once in the vocabulary and nowhere as a bare literal', () => {
  const popup = stripComments(read('popup.js'));
  // The inlined definition block goes first: its sentinels are comments, so
  // stripping comments before it would eat the delimiters.
  const background = read('background.js').replace(
    /\/\/ >>> lib\/drop-classes\.js[\s\S]*?\/\/ <<< lib\/drop-classes\.js <<</, '');
  // Render-side classes are the popup's; dispatch-path classes are the worker's.
  for (const key of ['BELOW_FLOOR', 'DUPLICATE', 'VISIBILITY', 'SITE_ART', 'SIGNATURE_EXPIRED']) {
    expect(popup).toContain(`DROP_CLASSES.${key}`);
  }
  for (const key of ['AWAITING_SESSION', 'REFERER_DEFEATED', 'UNRECOVERABLE_403', 'DRM_UNARMED']) {
    expect(background).toContain(`DROP_CLASSES.${key}`);
  }
  // A bare literal would drift: assert the exact quoted strings are gone from
  // the two sources that use the vocabulary. The inlined definition block is
  // stripped from the worker first — its own values are the definitions, not
  // uses. 'awaiting-session' survives there as a task *status* (a different
  // contract that happens to share the spelling).
  const worker = stripComments(background).replace(/files: \['lib\/drop-classes\.js', /g, 'files: [');
  expect(worker).not.toContain('lib/drop-classes.js');
  for (const value of Object.values(CANONICAL)) {
    // 'awaiting-session' also names a task *status*; those are a different
    // contract that happens to share the spelling, so keep the literal there.
    if (value === 'awaiting-session') continue;
    expect(popup).not.toContain(`'${value}'`);
  }
  for (const value of Object.values(CANONICAL)) {
    if (value === 'awaiting-session') continue;
    expect(worker).not.toContain(`'${value}'`);
  }
});

test('expiry and chase classes keep their distinct terminal and render meanings', () => {
  expect(funnelStageClass('expired')).toBe('terminal');
  expect(funnelStageClass(DROP_CLASSES.SIGNATURE_EXPIRED)).toBe('render');
  expect(funnelStageClass(DROP_CLASSES.CHASE_BUDGET_EXCEEDED)).toBe('render');
  expect(funnelStageClass(DROP_CLASSES.CHASE_LOAD_FAILED)).toBe('terminal');
  expect(funnelStageClass(DROP_CLASSES.CHASE_NO_VIDEO_FOUND)).toBe('terminal');
  expect(funnelStageClass('downloading')).toBe('in-flight');
  expect(funnelStageClass('future-stage')).toBe('in-flight');
});

test('the popup loads the vocabulary before it runs', () => {
  const html = read('popup.html');
  const vocabulary = html.indexOf('lib/drop-classes.js');
  const popup = html.indexOf('popup.js');
  expect(vocabulary).toBeGreaterThan(-1);
  expect(vocabulary).toBeLessThan(popup);
});
