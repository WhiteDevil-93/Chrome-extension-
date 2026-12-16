'use strict';

// RT-PANELSTOP. The side panel could pause the queue and retry failures, and had no way to
// stop it. The two bulk predicates it had were pausableRows() = downloading|pending and
// resumableRows() = paused|awaiting-session, so a row parked on the hub — `hub-queued`, or the
// `queued` handoff row (background.js:6858) — satisfied neither: with the hub on and a queue
// full of parked rows, Pause all rendered disabled over a full screen while the worker's own
// cancelAll() would have cancelled every one of them. The only stop control in the product
// lived in the popup.
//
// House style: sidepanel.js is a browser script with no module boundary and jest here runs the
// node environment (no jsdom), so these are source-shape pins in the shape of
// tests/sidepanel-design.test.js. Two of them are cross-file: the button's live set is checked
// against the WORKER's cancelAll filter, because the drift between those two lists is exactly
// how this gap was created, and the pill's tally is checked against what reconcileHubRows
// actually returns.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const js = read('sidepanel.js');
const html = read('sidepanel.html');
const worker = read('background.js');

const body = (name) => {
  const start = js.indexOf(`function ${name}(`);
  if (start < 0) return '';
  const rest = js.slice(start + 1);
  const next = rest.search(/\n(?:async )?function [A-Za-z_$]/);
  return next < 0 ? rest : rest.slice(0, next + 1);
};

// The statuses the panel treats as live, parsed from the source rather than restated here.
const panelLive = () => {
  const m = /const IN_PROGRESS = \[([^\]]*)\]/.exec(js);
  if (!m) throw new Error('sidepanel.js no longer declares IN_PROGRESS');
  return m[1].split(',').map((s) => s.trim().replace(/'/g, '')).filter(Boolean);
};

// The statuses the worker's cancelAll() actually stops.
const workerLive = () => {
  const m = /const live = records\.filter\(record => record &&\s*\[([\s\S]*?)\]\s*\.includes\(record\.status\)\);/.exec(worker);
  if (!m) throw new Error('background.js cancelAll no longer filters on a status list');
  return m[1].split(',').map((s) => s.trim().replace(/'/g, '')).filter(Boolean);
};

describe('side panel gains a stop-all (RT-PANELSTOP)', () => {
  test('CONTROL: the button exists in the markup, with an icon from the sprite', () => {
    expect(html).toMatch(/id="stopAllButton"/);
    expect(html).toMatch(/id="stopAllButton"[^>]*aria-label="Stop all"/);
    const icon = /id="stopAllButton"[\s\S]{0,200}?href="#i-([a-z-]+)"/.exec(html);
    expect(icon).not.toBeNull();
    expect(html).toContain(`<symbol id="i-${icon[1]}"`);
  });

  test('the stop set is the worker\'s cancel set, not a hand-copied list that can drift', () => {
    // This arm is the reason the slice exists: the panel's two bulk predicates named four
    // statuses while the worker stops seven, and the hub rows were the missing three.
    expect(js).toMatch(/const stoppableRows = \(\) => lastDownloads\.filter\(\(d\) => IN_PROGRESS\.includes\(d\.status\)\);/);
    expect(new Set(panelLive())).toEqual(new Set(workerLive()));
    for (const status of ['hub-queued', 'queued', 'awaiting-browser']) {
      expect(panelLive()).toContain(status);
    }
  });

  test('the button is disabled only when nothing is live, and names the live count', () => {
    const render = body('renderStopAll');
    expect(render.length).toBeGreaterThan(200);
    expect(render).toMatch(/const live = stoppableRows\(\)\.length;/);
    expect(render).toMatch(/stopAllButton\.disabled = live === 0;/);
    expect(render).toMatch(/live \? `Stop all \(\$\{live\}\)` : 'Stop all'/);
    // The parked rows are named out loud: "Stop all" over a hub queue used to read as a
    // pause-the-current-file button.
    expect(render).toMatch(/including rows parked on the hub/);
  });

  test('a destructive bulk action arms before it sends, like the popup does', () => {
    const stop = body('stopAll');
    expect(stop.length).toBeGreaterThan(300);
    // Armed on the first click and returns without sending; only the second click sends.
    const armAt = stop.indexOf('stopAllArmedUntil = Date.now() + STOP_ARM_MS;');
    const sendAt = stop.indexOf("send('cancelAllDownloads')");
    expect(armAt).toBeGreaterThan(-1);
    expect(sendAt).toBeGreaterThan(armAt);
    expect(stop).toMatch(/stopAllArmedUntil = 0;\s*\n\s*stopAllButton\.disabled = true;/);
    // The arm expires, so an abandoned arm cannot leave the button stuck red.
    expect(stop).toMatch(/setTimeout\(\(\) => \{/);
    expect(stop).toMatch(/STOP_ARM_MS \+ 100\)/);
    // The toast repeats the worker's own numbers rather than a bare "done".
    expect(stop).toMatch(/`Stopped \$\{result\.cancelled\}\$\{engine\}\$\{errors\}`/);
    expect(stop).toMatch(/result\.ytDlpStopped/);
  });

  test('the repaint path calls it, and the click is wired', () => {
    const render = body('render');
    expect(render).toMatch(/renderPauseAll\(\);\s*\n\s*renderStopAll\(\);/);
    expect(js).toMatch(/stopAllButton\.addEventListener\('click', stopAll\);/);
    // The old pair is still wired: the new button replaced nothing.
    expect(js).toMatch(/pauseAllButton\.addEventListener\('click', toggleAll\);/);
    expect(js).toMatch(/retryAllButton\.addEventListener\('click', retryAll\);/);
  });

  test('the hub pill carries the worker\'s parked count and the remedy, when there is one', () => {
    const render = body('renderHub');
    // reconcileHubRows returns {checked, settled} with checked = the whole parked set, so the
    // pill may only claim a number when a reason came with it.
    expect(render).toMatch(/const parked = reconcile && typeof reconcile\.checked === 'number' \? reconcile\.checked : 0;/);
    expect(render).toMatch(/if \(useHub && reason && parked > 0\) \{/);
    expect(render).toMatch(/text = `\$\{text\} · \$\{parked\} parked`;/);
    expect(render).toMatch(/hubPill\.title = useHub/);
    expect(html).toMatch(/id="hubPill"/);
    // 'Hub off' with parked rows must not claim a count it cannot justify.
    expect(render).not.toMatch(/if \(useHub && parked > 0\) \{/);
  });
});
