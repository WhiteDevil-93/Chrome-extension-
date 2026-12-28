// lib/funnel-classes.js -- what a funnel stage *means*, so the summary never has
// to guess by string comparison in the middle of a flush.
//
// Three classes, and only three:
//   terminal  -- the item is done: complete/failed/expired/skipped/cancelled
//   render    -- the popup decided about it and no worker task exists: rendered
//                (shown, not picked), filtered, alreadyKnown, decor/siteArt, rejected,
//                dedupe, signature-expired-on-select
//   in-flight -- a worker task exists or is about to: queued, awaiting-session,
//                dispatched, paused, downloading, and anything unrecognised
//
// Only in-flight counts as unfinished. Render-side outcomes are 'notPursued':
// nothing is still running for them, and calling them unfinished was what let a
// page of filtered thumbnails read as a stalled run.
// Bridge to lib/drop-classes.js: Node require()s the sibling file; the bundles
// inline drop-classes.js first, so the inlined scope resolves the global. Read
// through a function so a regenerated block can never land before its
// declarations (same pattern as lib/media-naming.js).
function dropClasses() {
  if (typeof module !== 'undefined' && module.exports) {
    return require('./drop-classes.js').DROP_CLASSES;
  }
  return DROP_CLASSES;
}

const FUNNEL_TERMINAL_STAGES = new Set([
  'complete', 'failed', 'expired', 'skipped', 'cancelled',
  dropClasses().CHASE_LOAD_FAILED,
  dropClasses().CHASE_NO_VIDEO_FOUND
]);
const FUNNEL_RENDER_STAGES = new Set([
  'rendered',
  'filtered',
  'alreadyKnown',
  dropClasses().SITE_ART,
  'rejected',
  'dedupe',
  dropClasses().SIGNATURE_EXPIRED,
  dropClasses().CHASE_BUDGET_EXCEEDED
]);

function funnelStageClass(stage) {
  const value = String(stage || '');
  if (FUNNEL_TERMINAL_STAGES.has(value)) return 'terminal';
  if (FUNNEL_RENDER_STAGES.has(value)) return 'render';
  // queued / dispatched / awaiting-session / paused / downloading, and an
  // unknown stage: an unknown one may still be running, so it is not reported
  // as finished.
  return 'in-flight';
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { FUNNEL_TERMINAL_STAGES, FUNNEL_RENDER_STAGES, funnelStageClass };
}
