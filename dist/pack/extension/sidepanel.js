'use strict';

// The dockable view of the same queue the popup renders. It survives
// navigation, so it is also the surface the widepipe hand-off pre-arms: a
// context-menu "Send to widepipe" stores the URL and opens this panel. The
// Secure acquire affordance exists only when the manifest host is on
// widepipe's allowlist — fail closed, exactly like the pipeline itself.

const downloadList = document.getElementById('downloadList');
const toast = document.getElementById('toast');
const widepipeCard = document.getElementById('widepipeCard');
const widepipeTargetLine = document.getElementById('widepipeTarget');
const widepipeStatus = document.getElementById('widepipeStatus');
const widepipeButton = document.getElementById('widepipeAcquire');
const widepipePeek = document.getElementById('widepipePeek');
const widepipeHub = document.getElementById('widepipeHub');

let pendingWidepipe = null;
let acquireJobId = null;
let renderQueued = false;
let renderSeq = 0;
let lastDownloads = [];
let latestDone = null;

function showToast(text) {
  if (!toast) return;
  toast.textContent = text;
  toast.hidden = false;
  setTimeout(() => { toast.hidden = true; }, 4000);
}

function setWidepipeStatus(text, hidden) {
  if (!widepipeStatus) return;
  widepipeStatus.textContent = text;
  widepipeStatus.hidden = hidden;
}

async function send(action, payload) {
  return chrome.runtime.sendMessage({ action, ...(payload || {}) }).catch(() => null);
}

const pauseAllButton = document.getElementById('pauseAllButton');
const stopAllButton = document.getElementById('stopAllButton');
const retryAllButton = document.getElementById('retryAllButton');
const hubPill = document.getElementById('hubPill');
// RT-HANDOFFROW (parity with popup.js): `queued` is stamped at background.js:6858 when the
// hub takes a stream units disk-direct and the worker's staged chunks are deleted. It was
// absent here, so rowFor's default sent a row the hub had just taken over to doneRow -
// finished-looking, byte note from a size that is null, folder button hidden by a
// savedPath that is also null - and no tile counted it.
const IN_PROGRESS = ['downloading', 'pending', 'hub-queued', 'queued', 'paused', 'awaiting-session', 'awaiting-browser'];
const FAILED = ['failed', 'cancelled'];

// The hub settles a failed row with its error class in `error` (hub/protocol.py
// ErrorClass). The built-in engine writes prose to `errorMessage` instead, and
// prose is shown as prose: a class guessed from it would offer the wrong button.
const FAILURE_CLASSES = {
  'auth-wall': { icon: 'lock', reason: 'Site requires a signed-in session.', actions: ['bypass', 'ytdlp'] },
  // RT-NOTAFILE: the hub used to call this auth-wall, which put a lock badge and a
  // Bypass button on rows whose URL was a page (…/inc/nativelive15.html,
  // justthegays.tv/embed/<slug>, a .onion fetched at its root, /playlists). No
  // cookie was missing; the link simply was not a file. yt-dlp resolves pages, so
  // that is the first button and the session bypass is gone.
  'not-a-file': { icon: 'file', reason: 'That link served a page, not a file. Resolve it from the page.', actions: ['ytdlp', 'copy'] },
  // RT-PROXYDOWN: a dead circuit is not a dead file — retrying the same URL is the
  // right verb, and offering Bypass would send the pull out the home line instead.
  'proxy-down': { icon: 'plug-circle-xmark', reason: 'The proxy hop died mid-pull. The URL is probably fine.', actions: ['retry', 'copy'] },
  // 64 rows in the live table name a host with no engine configured; naming the
  // engine was the only sentence the panel could not produce for them.
  'engine-missing': { icon: 'sliders', reason: 'No widepipe engine configured for that host.', actions: ['ytdlp', 'copy'] },
  'expired-url': { icon: 'clock', reason: 'Signed URL expired.', actions: ['bypass', 'copy'] },
  'signing-expired': { icon: 'clock', reason: 'Signed URL expired.', actions: ['bypass', 'copy'] },
  'blocked-cors': { icon: 'shield-halved', reason: 'Cross-origin fetch refused by host.', actions: ['ytdlp', 'copy'] },
  'rate-limited': { icon: 'gauge-high', reason: 'Too many requests. Wait a little, then retry.', actions: ['retry'] },
  'hub-offline': { icon: 'plug-circle-xmark', reason: 'Hub could not reach the file.', actions: ['retry'] },
  'disk-full': { icon: 'hard-drive', reason: 'No space left on target drive.', actions: ['retry'], retryLabel: 'Retry after freeing space' },
  'tab-closed': { icon: 'rectangle-xmark', reason: 'Source tab was closed.', actions: ['retry'] }
};

const ticks = new Map();
const rowsById = new Map();

function formatBytes(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

function formatDuration(ms) {
  const total = Math.round(Number(ms) / 1000);
  if (!Number.isFinite(total) || total <= 0) return '';
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function displayName(download) {
  const saved = String(download.savedPath || '').split(/[\\/]/).pop();
  return (download.source === 'widepipe' ? '⛓ ' : '') +
    (saved || download.filename || download.title || download.url || download.id);
}

function folderOf(download) {
  return String(download.savedPath || '').replace(/[\\/][^\\/]*$/, '');
}

function kindIcon(download) {
  const name = String(download.filename || download.url || '').split(/[?#]/)[0];
  if (download.kind === 'audio' || /\.(mp3|m4a|aac|ogg|opus|flac|wav)$/i.test(name)) return 'music';
  if (['image', 'images', 'gif'].includes(download.kind) ||
      /\.(jpe?g|png|webp|gif|avif|bmp)$/i.test(name)) return 'image';
  return 'film';
}

// Every string below reaches the page as textContent: names and errors are
// written by the sites being downloaded from.
function fromTemplate(id) {
  const node = document.getElementById(id).content.firstElementChild.cloneNode(true);
  const parts = {};
  for (const part of node.querySelectorAll('[data-part]')) parts[part.dataset.part] = part;
  return { node, parts };
}

function setIcon(use, name) {
  use.setAttribute('href', `#i-${name}`);
}

function setName(parts, download) {
  parts.name.textContent = displayName(download);
  parts.name.title = download.savedPath || download.url || '';
}

// A click reports what the worker said; a refusal used to vanish without a word.
async function act(button, action, payload, done) {
  button.disabled = true;
  const response = await send(action, payload);
  button.disabled = false;
  const ok = Boolean(response && response.success);
  if (!ok) showToast((response && response.error) || 'No answer from the extension');
  else if (done) showToast(done);
  await render();
}

async function openFolder(download) {
  const response = await send('openFolderNative', { path: folderOf(download) });
  if (!response || !response.success) {
    showToast((response && response.error) || 'Could not open the folder');
  }
}

const isYtDlp = (download) => download.viaYtDlp === true || Boolean(download.jobId);

function percentOf(download, tick) {
  let percent = null;
  if (tick && Number.isFinite(Number(tick.progress))) percent = Number(tick.progress);
  else if (download.totalChunks > 0) percent = (download.downloadedChunks || 0) / download.totalChunks * 100;
  else if (Number.isFinite(Number(download.progress))) percent = Number(download.progress);
  if (percent === null || !Number.isFinite(percent)) return null;
  return Math.max(0, Math.min(100, percent));
}

const WAITING_TEXT = {
  pending: 'Queued',
  'hub-queued': 'Queued on hub',
  // RT-PANELQUEUEDRATE: `queued` — the hub-handoff re-queue (background.js:6858) — had no entry,
  // so paintProgress wrote WAITING_TEXT['queued'] || '' and the row's rate slot rendered EMPTY.
  // A handoff row therefore looked idle whether it was waiting or pulling bytes: nothing in the
  // panel said which lane held it, while the popup has said "Queued on the hub" since RT-HANDOFFROW.
  queued: 'Queued on hub',
  paused: 'Paused',
  'awaiting-session': 'Waiting for you to sign in to the site',
  'awaiting-browser': 'Waiting for the browser'
};

function paintProgress(row) {
  const { download, parts } = row;
  const tick = ticks.get(download.id);
  const percent = percentOf(download, tick);
  const rounded = percent === null ? null : Math.round(percent);
  parts.percent.textContent = rounded === null ? '—' : `${rounded}%`;
  parts.bar.style.width = rounded === null ? '0%' : `${percent.toFixed(1)}%`;
  parts.track.setAttribute('aria-valuenow', rounded === null ? 'unknown' : String(rounded));
  if (parts.track.classList) parts.track.classList.toggle('indeterminate', rounded === null);
  const done = formatBytes(tick && tick.bytesDone);
  const total = formatBytes((tick && tick.totalBytes) || download.totalSize);
  parts.bytes.textContent = done && total ? `${done} / ${total}` : (done || total);
  // RT-PANELQUEUEDRATE: this gate named hub-queued only. A `queued` handoff row with a live tick
  // (which only started arriving once RT-HUBMERGEID resolved its item id) was thrown away into
  // the waiting branch, so its speed and ETA never showed even while the hub streamed segments —
  // and with no WAITING_TEXT entry it showed nothing at all. Both hub lanes now behave alike:
  // bytes moving shows rate + ETA, no tick yet shows the waiting words.
  const parkedOnHub = download.status === 'hub-queued' || download.status === 'queued';
  if (download.status !== 'downloading' && !(parkedOnHub && tick)) {
    parts.rate.textContent = WAITING_TEXT[download.status] || '';
    return;
  }
  const speed = tick && tick.speed;
  const rate = typeof speed === 'number' ? (formatBytes(speed) && `${formatBytes(speed)}/s`) : (speed || '');
  parts.rate.textContent = [rate, tick && tick.eta ? `${tick.eta} left` : ''].filter(Boolean).join(' · ');
}

function activeRow(download) {
  const { node, parts } = fromTemplate('activeTemplate');
  const name = displayName(download);
  setIcon(parts.icon, kindIcon(download));
  setName(parts, download);
  parts.track.setAttribute('aria-label', `Progress of ${name}`);

  const resumable = download.status === 'paused' || download.status === 'awaiting-session';
  const pausable = !isYtDlp(download) && (download.status === 'downloading' || download.status === 'pending');
  parts.pause.hidden = !resumable && !pausable;
  if (resumable) setIcon(parts.pause.querySelector('use'), 'play');
  parts.pause.setAttribute('aria-label', `${resumable ? 'Resume' : 'Pause'} ${name}`);
  parts.pause.addEventListener('click', () =>
    act(parts.pause, resumable ? 'resumeDownload' : 'pauseDownload', { downloadId: download.id }));

  parts.cancel.setAttribute('aria-label', `Cancel ${name}`);
  parts.cancel.addEventListener('click', () => (download.jobId
    ? act(parts.cancel, 'cancelYtDlp', { jobId: download.jobId, downloadId: download.id })
    : act(parts.cancel, 'cancelDownload', { downloadId: download.id })));

  const row = { download, node, parts };
  paintProgress(row);
  rowsById.set(download.id, row);
  return node;
}

function failureAction(kind, download, known) {
  const hasUrl = Boolean(download.url || (download.urls && download.urls.length));
  const pageUrl = download.pageUrl || download.url || '';
  if (kind === 'retry' && hasUrl) {
    return {
      label: (known && known.retryLabel) || 'Retry',
      title: 'Queue this URL again',
      run: (button) => act(button, 'retryDownload', { downloadId: download.id }, 'Retrying that download')
    };
  }
  if (kind === 'bypass' && hasUrl) {
    return {
      label: 'Bypass',
      title: 'Fetch again through the page’s own session (cookies, Referer, history)',
      run: (button) => act(button, 'bypassDownload', { downloadId: download.id },
        'Fetching through the page’s own session')
    };
  }
  if (kind === 'ytdlp' && /^https?:/i.test(pageUrl)) {
    return {
      label: 'Push to yt-dlp',
      title: pageUrl,
      run: (button) => act(button, 'downloadWithYtDlp', { url: pageUrl, playlist: false, force: true },
        'Handed to yt-dlp')
    };
  }
  if (kind === 'copy' && download.url) {
    return {
      label: 'Copy URL',
      title: download.url,
      run: () => navigator.clipboard.writeText(download.url)
        .then(() => showToast('URL copied'), () => showToast('Could not copy the URL'))
    };
  }
  return null;
}

function failedRow(download) {
  const { node, parts } = fromTemplate('failedTemplate');
  const known = download.status === 'failed' ? FAILURE_CLASSES[download.error] : null;
  setIcon(parts.icon, kindIcon(download));
  setName(parts, download);
  setIcon(parts.badgeIcon, known ? known.icon : 'triangle-exclamation');
  parts.badge.textContent = known ? download.error : download.status;
  parts.reason.textContent = known
    ? known.reason
    : (download.errorMessage || download.error || (download.status === 'cancelled' ? 'Cancelled.' : 'No reason given.'));

  const kinds = known ? known.actions : ['retry', 'bypass'];
  kinds.map((kind) => failureAction(kind, download, known)).filter(Boolean).forEach((action, index) => {
    const button = fromTemplate(index === 0 ? 'primaryTemplate' : 'secondaryTemplate').node;
    button.textContent = action.label;
    button.title = action.title;
    button.setAttribute('aria-label', `${action.label}: ${displayName(download)}`);
    button.addEventListener('click', () => action.run(button));
    parts.actions.appendChild(button);
  });
  return node;
}

function doneRow(download) {
  const { node, parts } = fromTemplate('doneTemplate');
  setName(parts, download);
  parts.note.textContent = {
    skipped: 'already in library',
    'complete-no-path': 'path unavailable'
  }[download.status] || formatBytes(download.size || download.totalSize);
  parts.folder.hidden = !download.savedPath;
  parts.folder.setAttribute('aria-label', `Show ${displayName(download)} in folder`);
  parts.folder.addEventListener('click', () => openFolder(download));
  return node;
}

function rowFor(download) {
  if (IN_PROGRESS.includes(download.status)) return activeRow(download);
  if (FAILED.includes(download.status)) return failedRow(download);
  return doneRow(download);
}

function renderSuccess() {
  document.getElementById('success').hidden = !latestDone;
  if (!latestDone) return;
  const size = formatBytes(latestDone.size || latestDone.totalSize);
  document.getElementById('successTime').textContent = formatDuration(latestDone.downloadTime);
  document.getElementById('successFile').textContent = displayName(latestDone);
  document.getElementById('successPath').textContent = folderOf(latestDone);
  document.getElementById('successSize').textContent = size;
  document.getElementById('successSizeRow').hidden = !size;
}

function renderSummary(counts) {
  const sum = (...keys) => keys.reduce((total, key) => total + (counts[key] || 0), 0);
  // RT-SIDEPANELTALLY: the tiles have to count what the row router renders, or the
  // header contradicts the list under it. rowFor sends `cancelled` to failedRow (FAILED,
  // line 45) and `skipped` to doneRow with the note "already in library", yet countFailed
  // summed only `failed` and countDone only the complete pair — so a cancel or a
  // duplicate-content wave drew a red row and a Done row while both tiles stayed at 0.
  document.getElementById('countActive').textContent = sum('downloading');
  document.getElementById('countQueued').textContent =
    sum('pending', 'hub-queued', 'queued', 'paused', 'awaiting-session', 'awaiting-browser');
  document.getElementById('countDone').textContent = sum('complete', 'complete-no-path', 'skipped');
  document.getElementById('countFailed').textContent = sum('failed', 'cancelled');
  retryAllButton.disabled = sum('failed') === 0;
}

// The worker only talks to the hub about rows parked on it, so "online" is
// claimed only when it just answered; otherwise the pill states the setting.
function renderHub(useHub, reconcile) {
  const reason = reconcile && reconcile.reason;
  let text = useHub ? 'Hub on' : 'Hub off';
  let tone = useHub ? 'bg-ac' : 'bg-mu';
  if (useHub && reason === 'hub-unreachable') {
    text = 'Hub unreachable';
    tone = 'bg-er';
  } else if (useHub && reconcile && reconcile.checked > 0 && !reason) {
    text = 'Hub online';
  }
  // RT-PANELSTOP: the pill was the whole hub story, so "Hub unreachable" over 149 parked rows
  // read the same as over one. reconcile.checked is the worker's whole-store parked count (a
  // row the popup list caps at 8 still counts here), and the title states the remedy the new
  // Stop button offers.
  const parked = reconcile && typeof reconcile.checked === 'number' ? reconcile.checked : 0;
  if (useHub && reason && parked > 0) {
    text = `${text} · ${parked} parked`;
  }
  // RT-PULLING: checked said how many rows were parked on the hub; nothing said how many the hub had
  // actually taken. The hub's own vocabulary separates a row waiting for a worker slot (state 'queued')
  // from one a worker holds ('connecting' | 'downloading' | 'resuming'), and the panel's Active tile
  // sums only its local 'downloading' status — so a queue being pulled at width 4 drew "Active 0" while
  // bytes moved. The pill names the lane rather than inventing a fifth tile the tiles test would have
  // to route a status into that is not a status the worker stamps.
  const pulling = reconcile && typeof reconcile.pulling === 'number' ? reconcile.pulling : 0;
  if (useHub && pulling > 0) {
    text = `${text} · ${pulling} pulling`;
  }
  hubPill.title = useHub
    ? (reason
      ? `Hub did not answer (${reason}). ${parked} row(s) are parked on it — Stop all cancels them here.`
      : `Hub answered on the last refresh.${pulling > 0 ? ` ${pulling} row(s) are being pulled now; the rest wait for a worker slot.` : ''}`)
    : 'The hub is off in options; downloads run in the worker instead.';
  document.getElementById('hubText').textContent = text;
  document.getElementById('hubDot').className = `w-1.5 h-1.5 rounded-full ${tone}`;
}

const pausableRows = () => lastDownloads.filter((d) =>
  !isYtDlp(d) && (d.status === 'downloading' || d.status === 'pending'));
const resumableRows = () => lastDownloads.filter((d) =>
  d.status === 'paused' || d.status === 'awaiting-session');

// The footer's width line, decided from the worker's answer with the stored setting only as a
// fallback: a number the engine does not obey is worse than no number, because it sends the
// operator to the wrong setting.
function concurrencyText(response, settings) {
  const live = Number.isFinite(response.engineConcurrency) ? response.engineConcurrency : null;
  const base = Number.isFinite(response.engineConcurrencyBase) ? response.engineConcurrencyBase : null;
  const stored = Number.isFinite(settings.concurrentDownloads) ? settings.concurrentDownloads : null;
  const shown = live !== null ? live : stored;
  if (shown === null) {
    return { text: 'Concurrency unknown', title: 'The worker did not report its width.' };
  }
  if (response.engineConcurrencyHalved && base !== null && base !== shown) {
    return {
      text: `Concurrency ${shown} of ${base}`,
      title: 'The Tor proxy halves concurrency; this is the width the engine actually runs at.'
    };
  }
  return {
    text: `Concurrency ${shown}`,
    title: live === null
      ? 'Read from settings; the worker did not report its width.'
      : 'Downloads the worker runs at the same time.'
  };
}

function renderPauseAll() {
  const resume = pausableRows().length === 0 && resumableRows().length > 0;
  const label = resume ? 'Resume all' : 'Pause all';
  setIcon(pauseAllButton.querySelector('use'), resume ? 'play' : 'pause');
  pauseAllButton.setAttribute('aria-label', label);
  pauseAllButton.title = label;
  pauseAllButton.disabled = pausableRows().length === 0 && resumableRows().length === 0;
}

async function toggleAll() {
  const pausing = pausableRows();
  pauseAllButton.disabled = true;
  for (const download of pausing.length ? pausing : resumableRows()) {
    await send(pausing.length ? 'pauseDownload' : 'resumeDownload', { downloadId: download.id });
  }
  await render();
}

// RT-PANELSTOP: the panel could pause the queue and retry failures, but nothing in it could
// STOP it. pausableRows() names downloading|pending and resumableRows() names
// paused|awaiting-session, so a row parked on the hub — `hub-queued`, or a `queued` handoff row
// — is in neither list: with the hub on and 149 rows parked, Pause all sat disabled over a full
// screen and the only control that could stop those rows lived in the popup. The worker already
// answers `cancelAllDownloads` (background.js:18479 → cancelAll, whose live set is the same
// statuses as IN_PROGRESS — pinned against drift in tests/sidepanel-stop-all.test.js), so the
// panel needed a button, not a new lane.
const stoppableRows = () => lastDownloads.filter((d) => IN_PROGRESS.includes(d.status));
// Two-step arm, same contract as the popup's cancel-all: one stray click over a 149-row queue
// is not recoverable by Retry (a cancelled row retries, but the operator did not mean it).
const STOP_ARM_MS = 4000;
let stopAllArmedUntil = 0;
let stopAllTimer = null;

function renderStopAll() {
  const live = stoppableRows().length;
  const armed = Date.now() < stopAllArmedUntil;
  const label = armed ? `Confirm: stop ${live}` : (live ? `Stop all (${live})` : 'Stop all');
  stopAllButton.setAttribute('aria-label', label);
  stopAllButton.title = armed
    ? 'Click again to stop them; the hub stops pulling too'
    : (live
      ? `Stop all ${live} live row(s), including rows parked on the hub`
      : 'Nothing live to stop');
  stopAllButton.disabled = live === 0;
  stopAllButton.classList.toggle('bg-er', armed);
}

async function stopAll() {
  const live = stoppableRows().length;
  if (live === 0) {
    return;
  }
  if (Date.now() > stopAllArmedUntil) {
    stopAllArmedUntil = Date.now() + STOP_ARM_MS;
    renderStopAll();
    if (stopAllTimer) {
      clearTimeout(stopAllTimer);
    }
    // Unarming is a repaint, not a mystery: the button goes back to its plain label.
    stopAllTimer = setTimeout(() => {
      stopAllArmedUntil = 0;
      renderStopAll();
    }, STOP_ARM_MS + 100);
    return;
  }
  if (stopAllTimer) {
    clearTimeout(stopAllTimer);
    stopAllTimer = null;
  }
  stopAllArmedUntil = 0;
  stopAllButton.disabled = true;
  const result = await send('cancelAllDownloads');
  if (!result || !result.success) {
    showToast((result && result.error) || 'Could not stop the downloads');
  } else {
    const engine = result.ytDlpStopped ? `, ${result.ytDlpStopped} engine job(s)` : '';
    const errors = result.errors && result.errors.length ? `, ${result.errors.length} refused` : '';
    showToast(`Stopped ${result.cancelled}${engine}${errors}`);
  }
  await render();
}

async function retryAll() {
  retryAllButton.disabled = true;
  const result = await send('retryAllFailed');
  if (!result || !result.success) {
    showToast((result && result.error) || 'Could not retry the failed downloads');
  } else {
    const skipped = result.skipped ? `, ${result.skipped} skipped` : '';
    const errors = result.errors && result.errors.length ? `, ${result.errors.length} refused` : '';
    showToast(`Retrying ${result.retried}${skipped}${errors}`);
  }
  await render();
}

async function render() {
  const seq = ++renderSeq;
  const [response, settings] = await Promise.all([
    send('getActiveDownloads'),
    chrome.storage.local.get(['useHub', 'concurrentDownloads']).catch(() => ({}))
  ]);
  // A slow answer must not repaint over a newer one.
  if (seq !== renderSeq) return;
  if (!response || !Array.isArray(response.downloads)) {
    showToast('Could not read the queue');
    return;
  }
  // A task that just settled is in the engine's live map and in the finished
  // list at once; the stored record, listed last, is the one that knows its path.
  lastDownloads = [...new Map(response.downloads.map((d) => [d.id, d])).values()];
  const counts = response.statusCounts || lastDownloads.reduce((tally, d) => {
    tally[d.status] = (tally[d.status] || 0) + 1;
    return tally;
  }, {});
  latestDone = lastDownloads
    .filter((d) => d.status === 'complete' && d.savedPath)
    .sort((a, b) => (b.completedAt || b.startTime || 0) - (a.completedAt || a.startTime || 0))[0] || null;

  // Repainting replaces the buttons; keep a keyboard user where they were.
  const focused = document.activeElement && downloadList.contains(document.activeElement)
    ? document.activeElement.getAttribute('aria-label') : null;
  rowsById.clear();
  downloadList.textContent = '';
  const rank = (d) => (IN_PROGRESS.includes(d.status) ? 0 : FAILED.includes(d.status) ? 1 : 2);
  const rows = lastDownloads.filter((d) => d !== latestDone).sort((a, b) => rank(a) - rank(b));
  if (rows.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'text-mu';
    empty.textContent = 'Nothing queued.';
    downloadList.appendChild(empty);
  }
  for (const download of rows.slice(0, 40)) {
    downloadList.appendChild(rowFor(download));
  }
  if (rows.length > 40) {
    const note = document.createElement('p');
    note.className = 'text-mu row-window-note';
    note.textContent = `Showing 40 of ${rows.length} rows; the rest are outside this window.`;
    downloadList.appendChild(note);
  }
  if (focused) {
    const again = [...downloadList.querySelectorAll('button')]
      .find((button) => button.getAttribute('aria-label') === focused);
    if (again) again.focus();
  }

  renderSummary(counts);
  renderSuccess();
  renderHub(settings.useHub === true, response.hubReconcile);
  renderPauseAll();
  renderStopAll();
  // RT-CONCURRENCYTRUTH: this line read the stored setting, which is what the operator typed,
  // not what runs. loadSettings halves concurrentDownloads in place when the Tor proxy is on
  // (torAwareConcurrency, background.js:1329, applied at :6220), so "Concurrency 3" could be
  // describing an engine that had never run more than one at a time — and the footer is the
  // only place the panel states width at all.
  const width = concurrencyText(response, settings);
  const widthLine = document.getElementById('concurrency');
  widthLine.textContent = width.text;
  widthLine.title = width.title;
}

// A tick repaints its own row. Asking the worker for the whole queue on every
// tick made it re-scan its store while it was busy downloading.
function onTick(message) {
  const previous = ticks.get(message.downloadId) || {};
  const tick = { ...previous };
  for (const key of ['progress', 'bytesDone', 'totalBytes', 'speed', 'eta']) {
    if (message[key] !== undefined && message[key] !== null) tick[key] = message[key];
  }
  // The built-in engine sends bytes but no speed; two samples give one.
  const now = Date.now();
  if (message.speed === undefined && Number.isFinite(message.bytesDone)) {
    if (!previous.sampleAt || message.bytesDone < previous.sampleBytes) {
      tick.sampleAt = now;
      tick.sampleBytes = message.bytesDone;
      tick.speed = undefined;
    } else if (now - previous.sampleAt >= 1000) {
      tick.speed = (message.bytesDone - previous.sampleBytes) / ((now - previous.sampleAt) / 1000);
      tick.sampleAt = now;
      tick.sampleBytes = message.bytesDone;
    }
  }
  ticks.set(message.downloadId, tick);
  const row = rowsById.get(message.downloadId);
  if (row) paintProgress(row);
  if (!row || row.download.status === 'pending') scheduleRender();
}

// Events arrive far faster than a panel needs to repaint; coalesce.
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    // M-77: the staleness check dropped a change that landed inside the window —
    // a render was owed and never owed again. The timer is the debt; when it
    // fires, the panel renders.
    render();
  }, 400);
}

// The affordance: read what the context menu pre-armed, ask the host whether
// the host is allowlisted, and show the card only when a target resolved.
async function refreshWidepipeCard() {
  const stored = await chrome.storage.local.get(['pendingWidepipeUrl', 'pendingWidepipePage']);
  if (!stored.pendingWidepipeUrl) {
    pendingWidepipe = null;
    widepipeCard.hidden = true;
    return;
  }
  const response = await send('widepipeTargets', { url: stored.pendingWidepipeUrl });
  const target = response && response.success ? response.target : null;
  if (!target) {
    pendingWidepipe = null;
    widepipeCard.hidden = true;
    setWidepipeStatus('', true);
    return;
  }
  pendingWidepipe = {
    url: stored.pendingWidepipeUrl,
    pageUrl: stored.pendingWidepipePage || null,
    target
  };
  widepipeTargetLine.textContent = `Target: ${target} — ${stored.pendingWidepipeUrl}`;
  widepipeCard.hidden = false;
  setWidepipeStatus('', true);
  peekHub(stored.pendingWidepipeUrl);
}

// The hub preview names its configured targets for this URL without
// enqueueing; repeating it is free. Commit goes through the ordinary queue,
// which uses the hub when it is enabled.
async function peekHub(url) {
  const result = await send('hubLinkPeek', { url });
  const targets = result && result.ok && Array.isArray(result.targets) ? result.targets : [];
  if (targets.length === 0) {
    widepipePeek.hidden = true;
    widepipeHub.hidden = true;
    return;
  }
  widepipePeek.textContent = `Hub targets: ${targets.map(entry => entry.name).join(', ')}`;
  widepipePeek.hidden = false;
  widepipeHub.hidden = false;
}

// web+amd://acquire?url=... opens this page with ?link=; translate once, then the
// storage change drives the normal card path.
async function consumeLinkParam() {
  const raw = new URLSearchParams(location.search).get('link');
  if (!raw) return;
  let inner = raw.replace(/^\/+/, '');
  if (inner.startsWith('acquire?')) inner = inner.slice('acquire?'.length);
  const url = new URLSearchParams(inner).get('url');
  if (!url) return;
  // M-12: ?link= arrives from whoever opened the sidepanel, so it is parsed
  // here, not trusted: an absolute http(s) URL or nothing. javascript:/data:/
  // file: die at the gate; the host is whatever http host the product is for.
  let parsed;
  try {
    parsed = new URL(url);
  } catch (error) {
    return;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
  await chrome.storage.local.set({ pendingWidepipeUrl: parsed.href, pendingWidepipePage: parsed.href });
  history.replaceState(null, '', location.pathname);
}

async function startAcquire() {
  if (!pendingWidepipe || acquireJobId) return;
  widepipeButton.disabled = true;
  setWidepipeStatus('Starting…', false);
  const response = await send('acquireWithWidepipe', {
    manifestUrl: pendingWidepipe.url,
    pageUrl: pendingWidepipe.pageUrl,
    target: pendingWidepipe.target,
    dryRun: false
  });
  if (!response || !response.success) {
    widepipeButton.disabled = false;
    setWidepipeStatus(`Refused: ${(response && response.error) || 'no answer'}`, false);
    return;
  }
  acquireJobId = response.jobId;
}

function onWidepipeProgress(message) {
  if (!acquireJobId || message.jobId !== acquireJobId) return;
  if (message.state === 'progress') {
    setWidepipeStatus(message.line || 'Working…', false);
    return;
  }
  acquireJobId = null;
  widepipeButton.disabled = false;
  if (message.state === 'done') {
    setWidepipeStatus(
      `Keys acquired (${(message.contentKeys || []).length}) — queued`, false);
    chrome.storage.local.remove(['pendingWidepipeUrl', 'pendingWidepipePage']);
    render();
  } else {
    const label = message.classified === 'seam-miss'
      ? 'seam not configured'
      : message.classified === 'rate-limited'
        ? 'rate limited'
        : 'refused';
    setWidepipeStatus(`Failed (${label}): ${message.error || 'no reason given'}`, false);
  }
}

document.getElementById('refreshButton').addEventListener('click', render);
pauseAllButton.addEventListener('click', toggleAll);
stopAllButton.addEventListener('click', stopAll);
retryAllButton.addEventListener('click', retryAll);
document.getElementById('successFolder').addEventListener('click', () => {
  if (latestDone) openFolder(latestDone);
});
document.getElementById('openPageButton').addEventListener('click', async () => {
  await send('openSidePanelPopup');
});
if (widepipeButton) {
  widepipeButton.addEventListener('click', startAcquire);
}
if (widepipeHub) {
  // M-12: one listener. Two identical registrations queued every click twice.
  widepipeHub.addEventListener('click', async () => {
    if (!pendingWidepipe) return;
    await send('download', {
      downloadOptions: { url: pendingWidepipe.url, pageUrl: pendingWidepipe.pageUrl },
      tabId: null
    });
    showToast('Queued');
  });
}

chrome.runtime.onMessage.addListener((message) => {
  if (!message) return;
  if (message.action === 'widepipeProgress') {
    onWidepipeProgress(message);
    return;
  }
  if (message.action === 'downloadProgress') {
    onTick(message);
    return;
  }
  if (message.action === 'downloadComplete' || message.action === 'downloadFailed' ||
      message.action === 'downloadSkipped' || message.action === 'downloadPending') {
    ticks.delete(message.downloadId);
    scheduleRender();
  }
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes.pendingWidepipeUrl || changes.pendingWidepipePage) {
    refreshWidepipeCard();
  }
  if (changes.useHub || changes.concurrentDownloads) {
    scheduleRender();
  }
});

// The panel is a visible surface too: it suppresses completion notifications
// the same way the popup does.
const beat = () => { send('popupVisible'); };
beat();
const beatTimer = setInterval(beat, 5000);
// M-77: the panel is a visible surface like any other: when it goes away, the
// heartbeat goes with it.
window.addEventListener('pagehide', () => clearInterval(beatTimer), { once: true });

consumeLinkParam()
  .then(() => refreshWidepipeCard())
  .catch(() => {});
render().catch(() => showToast('Could not read the queue'));
