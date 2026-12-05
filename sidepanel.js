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

function rowFor(download) {
  const row = document.createElement('div');
  row.className = 'download-row';

  const title = document.createElement('div');
  title.className = 'download-title';
  title.textContent = (download.source === 'widepipe' ? '⛓ ' : '') +
    (download.filename || download.url || download.id);
  row.appendChild(title);

  const status = document.createElement('div');
  status.className = 'download-status';
  const total = download.total || 0;
  const received = download.received || download.downloaded || 0;
  const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : null;
  status.textContent = download.status === 'downloading' && percent !== null
    ? `${percent}% · ${download.status}`
    : (download.status || 'unknown');
  row.appendChild(status);

  const actions = document.createElement('div');
  actions.className = 'download-actions';
  const add = (label, action) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.addEventListener('click', async () => {
      await send(action, { downloadId: download.id });
      await render();
    });
    actions.appendChild(button);
  };
  if (download.status === 'downloading' || download.status === 'pending') add('Pause', 'pauseDownload');
  if (download.status === 'paused') add('Resume', 'resumeDownload');
  if (download.status !== 'completed' && download.status !== 'failed') add('Cancel', 'cancelDownload');
  row.appendChild(actions);
  return row;
}

async function render() {
  const response = await send('getActiveDownloads');
  const downloads = (response && Array.isArray(response.downloads)) ? response.downloads : [];
  downloadList.textContent = '';
  if (downloads.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = 'Nothing queued.';
    downloadList.appendChild(empty);
  } else {
    for (const download of downloads.slice(0, 40)) {
      downloadList.appendChild(rowFor(download));
    }
  }
}

// Progress events arrive far faster than a panel needs to repaint; coalesce.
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
  if (message.action === 'downloadProgress' || message.action === 'downloadComplete' ||
      message.action === 'downloadFailed' || message.action === 'downloadSkipped') {
    scheduleRender();
  }
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes.pendingWidepipeUrl || changes.pendingWidepipePage) {
    refreshWidepipeCard();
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
