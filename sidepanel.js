'use strict';

// The dockable view of the same queue the popup renders. It survives
// navigation, so it is also the surface the widepipe hand-off pre-arms: a
// context-menu "Send to widepipe" stores pendingWidepipeUrl and opens this
// panel instead of trying to fit a confirmation into a menu click.

const downloadList = document.getElementById('downloadList');
const toast = document.getElementById('toast');
const widepipeHint = document.getElementById('widepipeHint');

let lastRender = 0;
let renderQueued = false;

function showToast(text) {
  if (!toast) return;
  toast.textContent = text;
  toast.hidden = false;
  setTimeout(() => { toast.hidden = true; }, 4000);
}

async function send(action, payload) {
  return chrome.runtime.sendMessage({ action, ...(payload || {}) }).catch(() => null);
}

function rowFor(download) {
  const row = document.createElement('div');
  row.className = 'download-row';

  const title = document.createElement('div');
  title.className = 'download-title';
  title.textContent = download.filename || download.url || download.id;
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
  lastRender = Date.now();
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
    if (Date.now() - lastRender > 400) render();
  }, 400);
}

async function showPendingWidepipe() {
  const { pendingWidepipeUrl } = await chrome.storage.local.get('pendingWidepipeUrl');
  if (pendingWidepipeUrl && widepipeHint) {
    widepipeHint.textContent = `Widepipe target: ${pendingWidepipeUrl}`;
    widepipeHint.hidden = false;
  }
}

document.getElementById('refreshButton').addEventListener('click', render);
document.getElementById('openPageButton').addEventListener('click', async () => {
  await send('openSidePanelPopup');
});

chrome.runtime.onMessage.addListener((message) => {
  if (!message) return;
  if (message.action === 'downloadProgress' || message.action === 'downloadComplete' ||
      message.action === 'downloadFailed' || message.action === 'downloadSkipped') {
    scheduleRender();
  }
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes.pendingWidepipeUrl) showPendingWidepipe();
});

// The panel is a visible surface too: it suppresses completion notifications
// the same way the popup does.
const beat = () => { send('popupVisible'); };
beat();
setInterval(beat, 5000);

render().catch(() => showToast('Could not read the queue'));
showPendingWidepipe().catch(() => {});
