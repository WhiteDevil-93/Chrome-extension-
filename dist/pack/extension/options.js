'use strict';

const CHECKBOX_SETTING_MAP = {
  autoDownloadToggle: 'autoDownloadEnabled',
  scrollFeeds: 'autoScrollFeeds',
  embedMetadata: 'embedMetadata',
  autoMergeChunks: 'autoMergeChunks',
  sendReferer: 'sendReferer',
  adBlockingToggle: 'adBlockingEnabled',
  trackersToggle: 'trackersEnabled',
  memoryOptimization: 'memoryOptimization',
  saveToGoogleDrive: 'saveToGoogleDrive',
  useYtDlp: 'useYtDlp',
  useHub: 'useHub',
  autoLibraryToggle: 'autoLibraryTarget',
  ablDebugToggle: 'ablDebug'
};

const TEXT_SETTINGS = [
  'ytDlpOutputDir',
  'filenameTemplate',
  'torSocks',
  'torProxy',
  'customLocationPath',
  'namingTemplate',
  // VDH's smartnaming.toml [[rule]] table, in our store as a JSON array. The
  // engine (lib/media-naming.js smartRulesFromConfig) already consumed it from
  // chrome.storage; this is the surface that lets the operator write it.
  'smartNamingRules',
  'widevineDevice',
  'widevineLicenseUrl',
  'hubNonce',
  // M-84's gated door validates hubUrl at the worker; the options surface is
  // where the operator reaches it, so the field lives here and the refusal
  // comes back as a notification below.
  'hubUrl'
];

const SLIDER_SETTINGS = [
  'concurrentDownloads',
  'chunkSize',
  'retryAttempts',
  'maxStorageQuota',
  'maxRelatedPages',
  'chaseCapPerTab',
  'chasePoolSize'
];

const DEFAULTS = {
  autoDownloadEnabled: true,
  autoScrollFeeds: true,
  embedMetadata: true,
  autoMergeChunks: true,
  sendReferer: true,
  adBlockingEnabled: false,
  trackersEnabled: false,
  memoryOptimization: true,
  saveToGoogleDrive: false,
  concurrentDownloads: 3,
  chunkSize: 1,
  retryAttempts: 3,
  maxStorageQuota: 5120,
  maxRelatedPages: 10,
  chaseCapPerTab: 50,
  chasePoolSize: 2,
  storageLocation: 'browser',
  customLocationPath: '',
  // The native host decides where the library is on this machine; on by default so
  // a fresh install reaches the share without the user editing two fields per machine.
  autoLibraryTarget: true,
  namingTemplate: '',
  smartNamingRules: '',
  useYtDlp: true,
  useHub: true,
  ytDlpOutputDir: '',
  filenameTemplate: '%(title)s [%(id)s].%(ext)s',
  theme: 'dark',
  torSocks: 'socks5h://127.0.0.1:9150',
  torProxy: '',
  widevineDevice: '',
  widevineLicenseUrl: '',
  // M-09: the pairing nonce the operator read from the hub tray. The hub no
  // longer echoes it to a caller; the client spends what is stored here.
  hubNonce: '',
  // Empty means the built-in default; the field exists so a non-default hub
  // is reachable without devtools.
  hubUrl: '',
  // M-11: the self.__abl inspection mirror is off in shipped builds.
  ablDebug: false
};

// The blob is stored as bytes, not a path: Gecko has no host to read one, and
// the browser cannot read an arbitrary disk path from an extension page either.
// Structural validation mirrors lib/widevine-web.js parseDevice but checks only
// file shape: no signature check, no decryption. 'Parseable' means the bytes
// look like a WVD device file, not that the file will work.
function validateDeviceBytes(raw) {
  if (!raw || raw.length < 9) {
    return { ok: false, reason: 'file too short (' + (raw ? raw.length : 0) + ' bytes; need at least 9)' };
  }
  if (raw[0] !== 0x57 || raw[1] !== 0x56 || raw[2] !== 0x44) {
    return { ok: false, reason: 'not a WVD device file (magic mismatch)' };
  }
  const version = raw[3];
  if (version !== 1 && version !== 2) {
    return { ok: false, reason: 'unsupported WVD version ' + version };
  }
  const keyLen = (raw[7] << 8) | raw[8];
  const derEnd = 9 + keyLen;
  if (derEnd + 2 > raw.length) {
    return { ok: false, reason: 'DER key length (' + keyLen + ' bytes) exceeds file size (' + raw.length + ' bytes)' };
  }
  const clientLen = (raw[derEnd] << 8) | raw[derEnd + 1];
  if (derEnd + 2 + clientLen > raw.length) {
    return { ok: false, reason: 'client ID length (' + clientLen + ' bytes) exceeds file size (' + raw.length + ' bytes)' };
  }
  return { ok: true, version, type: raw[4], level: raw[5], derLen: keyLen, clientLen };
}

// Retention and logging of this material — what the note means to the facts:
// the device bytes live only in worker memory for the worker's life (M-05);
// chrome.storage.local keeps a parse fingerprint and nothing else; they are
// never written to a log or console, are never included in statistics or
// devtools checks beyond a loaded/not-loaded boolean, and are transmitted
// nowhere except to the licence endpoint the stream or operator selected.
// The structural validator below only proves the shape of the bytes, not a
// signature, a decryption, or that the device is trusted.
function wireWidevineFile() {
  const input = document.getElementById('widevineDeviceFile');
  const status = document.getElementById('widevineDeviceStatus');
  if (!input) {
    return;
  }
  // M-05: the status line reads the parse fingerprint the worker stored; the
  // bytes themselves live in worker memory and never come back to the page.
  chrome.runtime.sendMessage({ action: 'widevineDeviceFingerprint' }).then((answer) => {
    if (!status) {
      return;
    }
    if (answer && answer.fingerprint) {
      status.textContent = answer.fingerprint +
        ' Compatibility and access are not verified. Licence requests may transmit device identity.' +
        (answer.inMemory ? '' : ' Re-import the file: the worker restarted.');
    }
  }).catch(() => {});
  const clear = document.getElementById('clearWidevineDevice');
  if (clear) {
    clear.addEventListener('click', async () => {
      try {
        await chrome.runtime.sendMessage({ action: 'widevineDeviceClear' });
        input.value = '';
        if (status) status.textContent = 'No imported device file held. Original files, paths, and backups are unchanged.';
      } catch (error) {
        if (status) status.textContent = 'Could not remove device file: ' + error.message;
      }
    });
  }
  input.addEventListener('change', async () => {
    const file = input.files && input.files[0];
    if (!file) {
      return;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    // M-135: a real .wvd is kilobytes. A multi-MB file that passed the shape
    // check would otherwise fill storage.local through the base64 hop.
    const MAX_WVD_BYTES = 1024 * 1024;
    if (bytes.length > MAX_WVD_BYTES) {
      if (status) {
        status.textContent = 'Not imported: device file is ' + bytes.length +
          ' bytes; the cap is ' + MAX_WVD_BYTES + '. Nothing was stored.';
      }
      return;
    }
    const check = validateDeviceBytes(bytes);
    if (!check.ok) {
      if (status) {
        status.textContent = 'Not imported: ' + check.reason + '. Nothing was stored. Original files, paths, and backups are unchanged.';
      }
      return;
    }
    let bin = '';
    for (const byte of bytes) bin += String.fromCharCode(byte);
    const b64 = btoa(bin);
    // M-05: the bytes ride a message into worker memory; what storage keeps is
    // the fingerprint, so the status line survives a worker restart without the
    // device identity doing so.
    const fingerprint = 'Device file held in worker memory (Widevine v' + check.version +
      ', type ' + check.type + ', level ' + check.level + ', ' + bytes.length + ' bytes).';
    await chrome.runtime.sendMessage({
      action: 'widevineDeviceImport',
      bytes: b64,
      fingerprint
    });
    if (status) {
      status.textContent = fingerprint +
        ' Compatibility and access are not verified. Licence requests may transmit device identity.';
    }
  });
}

function updateSliderValue(slider) {
  if (!slider) {
    return;
  }
  const valueSpan = document.getElementById(`${slider.id}Value`);
  if (!valueSpan) {
    return;
  }

  switch (slider.id) {
    case 'chunkSize':
      valueSpan.textContent = `${slider.value} MiB`;
      break;
    case 'maxStorageQuota':
      valueSpan.textContent = `${(slider.value / 1024).toFixed(1)} GiB`;
      break;
    default:
      valueSpan.textContent = slider.value;
  }
  // Screen readers announce the raw number on its own; the span beside the slider
  // carries the effective value with its unit, so announce that instead.
  slider.setAttribute('aria-valuetext', valueSpan.textContent);
}

async function loadSettings() {
  try {
    const storageKeys = Object.values(CHECKBOX_SETTING_MAP)
      .concat(SLIDER_SETTINGS)
      .concat(TEXT_SETTINGS)
      .concat(['storageLocation', 'theme', 'ytDlpCookiesBrowser']);

    const saved = await chrome.storage.local.get(storageKeys);

    applyTheme(saved.theme || DEFAULTS.theme);

    Object.entries(CHECKBOX_SETTING_MAP).forEach(([elementId, storageKey]) => {
      const element = document.getElementById(elementId);
      if (element) {
        element.checked = saved[storageKey] !== undefined
          ? saved[storageKey]
          : DEFAULTS[storageKey];
      }
    });

    SLIDER_SETTINGS.forEach(setting => {
      const element = document.getElementById(setting);
      if (element) {
        element.value = saved[setting] !== undefined ? saved[setting] : DEFAULTS[setting];
        updateSliderValue(element);
      }
    });

    TEXT_SETTINGS.forEach(setting => {
      const element = document.getElementById(setting);
      if (element) {
        element.value = saved[setting] !== undefined ? saved[setting] : DEFAULTS[setting];
      }
    });

    const storageLocation = document.getElementById('storageLocation');
    if (storageLocation) {
      storageLocation.value = saved.storageLocation || DEFAULTS.storageLocation;
    }

    const themeSelect = document.getElementById('themeSelect');
    if (themeSelect) {
      themeSelect.value = saved.theme || DEFAULTS.theme;
    }

    const cookiesBrowser = document.getElementById('ytDlpCookiesBrowser');
    if (cookiesBrowser) {
      cookiesBrowser.value = saved.ytDlpCookiesBrowser || '';
    }
  } catch (error) {
    console.error('Failed to load settings:', error);
  }
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
}

async function loadStatistics() {
  try {
    const response = await chrome.runtime.sendMessage({ action: 'getStats' });
    if (response && response.success) {
      const stats = response.stats;
      const totalEl = document.getElementById('totalDownloads');
      const successEl = document.getElementById('successfulDownloads');
      const failedEl = document.getElementById('failedDownloads');
      const storageEl = document.getElementById('totalStorageUsed');
      if (totalEl) totalEl.textContent = stats.totalDownloads;
      if (successEl) successEl.textContent = stats.successfulDownloads;
      if (failedEl) failedEl.textContent = stats.failedDownloads;
      if (storageEl) storageEl.textContent = `${stats.storageUsedMB} MB`;
    }
  } catch (error) {
    console.error('Failed to load statistics:', error);
  }

  testGoogleDriveConnection();
}

async function saveSettings() {
  try {
    const settings = {};

    Object.entries(CHECKBOX_SETTING_MAP).forEach(([elementId, storageKey]) => {
      const element = document.getElementById(elementId);
      if (element) {
        settings[storageKey] = element.checked;
      }
    });

    SLIDER_SETTINGS.forEach(setting => {
      const element = document.getElementById(setting);
      if (element) {
        settings[setting] = parseInt(element.value, 10);
      }
    });

    TEXT_SETTINGS.forEach(setting => {
      const element = document.getElementById(setting);
      if (element) {
        settings[setting] = element.value.trim();
      }
    });

    const themeSelect = document.getElementById('themeSelect');
    if (themeSelect) {
      settings.theme = themeSelect.value;
    }

    const cookiesBrowser = document.getElementById('ytDlpCookiesBrowser');
    if (cookiesBrowser) {
      settings.ytDlpCookiesBrowser = cookiesBrowser.value;
    }

    // M-84: hubUrl/torProxy are the two keys the worker's door shape-gates and
    // may refuse. A direct pre-write here would persist a refused value even
    // after the answer names it, so the door-owned keys ride only through the
    // message: the worker persists the subset it accepted.
    const DOOR_OWNED = ['hubUrl', 'torProxy'];
    const directWrite = Object.fromEntries(
      Object.entries(settings).filter(([key]) => !DOOR_OWNED.includes(key)));
    await chrome.storage.local.set(directWrite);

    try {
      const answer = await chrome.runtime.sendMessage({
        action: 'updateSettings',
        settings
      });
      // M-84's door answers with the keys it refused; a hubUrl that never
      // made it into storage should be named, not swallowed. Every other
      // key was persisted by the direct write above (the worker refusing a
      // key it does not own is not a refusal the operator can act on), so
      // only the door-owned keys are named.
      if (answer && Array.isArray(answer.rejected) && answer.rejected.length > 0) {
        const refused = answer.rejected.filter((key) => DOOR_OWNED.includes(key));
        if (refused.length > 0) {
          showNotification(`Refused by the worker: ${refused.join(', ')}`, 'error');
        }
      }
    } catch (e) {
      console.warn('Background message failed:', e);
    }

    showNotification('Settings saved successfully!', 'success');
  } catch (error) {
    showNotification(`Failed to save settings: ${error.message}`, 'error');
    console.error('Failed to save settings:', error);
  }
}

async function resetSettings() {
  try {
    await chrome.storage.local.set(DEFAULTS);

    Object.entries(CHECKBOX_SETTING_MAP).forEach(([elementId, storageKey]) => {
      const element = document.getElementById(elementId);
      if (element) {
        element.checked = DEFAULTS[storageKey];
      }
    });

    SLIDER_SETTINGS.forEach(setting => {
      const element = document.getElementById(setting);
      if (element) {
        element.value = DEFAULTS[setting];
        updateSliderValue(element);
      }
    });

    TEXT_SETTINGS.forEach(setting => {
      const element = document.getElementById(setting);
      if (element) {
        element.value = DEFAULTS[setting];
      }
    });

    const storageLocation = document.getElementById('storageLocation');
    if (storageLocation) {
      storageLocation.value = DEFAULTS.storageLocation;
    }

    // The reset writes the default theme to storage; without this the page you are
    // looking at keeps the old theme until you reload it.
    const themeSelect = document.getElementById('themeSelect');
    if (themeSelect) {
      themeSelect.value = DEFAULTS.theme;
    }
    applyTheme(DEFAULTS.theme);

    try {
      await chrome.runtime.sendMessage({
        action: 'updateSettings',
        settings: DEFAULTS
      });
    } catch (e) {
      console.warn('Background message failed:', e);
    }

    showNotification('Settings reset to defaults!', 'success');
  } catch (error) {
    showNotification(`Failed to reset settings: ${error.message}`, 'error');
    console.error('Failed to reset settings:', error);
  }
}

async function clearStatistics() {
  try {
    try {
      await chrome.runtime.sendMessage({ action: 'clearStatistics' });
    } catch (e) {
      console.warn('Background message failed:', e);
    }
    document.getElementById('totalDownloads').textContent = '0';
    document.getElementById('successfulDownloads').textContent = '0';
    document.getElementById('failedDownloads').textContent = '0';
    document.getElementById('totalStorageUsed').textContent = '0 MB';

    showNotification('Statistics cleared!', 'success');
  } catch (error) {
    showNotification(`Failed to clear statistics: ${error.message}`, 'error');
    console.error('Failed to clear statistics:', error);
  }
}

// Sweep every failed/cancelled record from the whole history, unlike the
// popup's Clear Failed which only sees the rows it renders. The background
// forgets the dedup hints for these pages so they can be retried afterwards.
async function clearFailedDownloadsFromLibrary() {
  try {
    const response = await chrome.runtime.sendMessage({ action: 'clearFailedDownloads' });
    if (!response || !response.success) {
      throw new Error((response && response.error) || 'Background message failed');
    }
    showNotification(`Cleared ${response.count || 0} failed download(s)!`, 'success');
    await loadLibrary();
  } catch (error) {
    showNotification(`Failed to clear failed downloads: ${error.message}`, 'error');
    console.error('Failed to clear failed downloads:', error);
  }
}

function showNotification(message, type) {
  let stack = document.getElementById('notificationStack');
  if (!stack) {
    stack = document.createElement('div');
    stack.id = 'notificationStack';
    stack.className = 'notification-stack';
    document.body.appendChild(stack);
  }
  const notification = document.createElement('div');
  notification.className = `notification ${type}`;
  notification.textContent = message;

  if (typeof stack.appendChild === 'function') {
    stack.appendChild(notification);
  }

  setTimeout(() => {
    if (typeof notification.remove === 'function') {
      notification.remove();
    }
  }, 3000);
}

async function testGoogleDriveConnection() {
  try {
    const response = await chrome.runtime.sendMessage({ action: 'getRemoteStorageCredentials' });
    if (response && response.success) {
      const credentials = response.credentials || {};

      const statusEl = document.getElementById('googleDriveStatus');
      const connectBtn = document.getElementById('connectGoogleDriveBtn');
      const disconnectBtn = document.getElementById('disconnectGoogleDriveBtn');
      const cloudStorageOptions = document.getElementById('cloudStorageOptions');
      const statusLabel = statusEl ? statusEl.querySelector('.status-label') : null;

      const expiry = Number(credentials.googleDriveTokenExpiry || 0);
      const expired = expiry > 0 && expiry <= Date.now();
      if (credentials.googleDriveAccessToken && !expired) {
        if (statusEl) statusEl.className = 'status-indicator connected';
        if (statusLabel) statusLabel.textContent = credentials.googleDriveEmail
          ? `Connected as ${credentials.googleDriveEmail}`
          : 'Google Drive connected';
        if (connectBtn) connectBtn.style.display = 'none';
        if (disconnectBtn) disconnectBtn.style.display = 'inline-block';
        if (cloudStorageOptions) cloudStorageOptions.style.display = 'block';
      } else {
        if (statusEl) statusEl.className = 'status-indicator disconnected';
        if (statusLabel) statusLabel.textContent = expired
          ? 'Google Drive grant expired — reconnect'
          : 'Click below to connect your Google Drive';
        if (connectBtn) connectBtn.style.display = 'inline-block';
        if (disconnectBtn) disconnectBtn.style.display = 'none';
        if (cloudStorageOptions) cloudStorageOptions.style.display = 'none';
      }
    }
  } catch (error) {
    console.error('Connection check failed:', error);
  }
}

async function initiateGoogleAuth() {
  const connectBtn = document.getElementById('connectGoogleDriveBtn');
  if (connectBtn && connectBtn.disabled) {
    return;
  }
  if (connectBtn) {
    connectBtn.disabled = true;
    connectBtn.textContent = 'Connecting...';
  }

  try {
    const response = await chrome.runtime.sendMessage({ action: 'initiateGoogleAuth' });
    if (!response || !response.success) {
      throw new Error((response && response.error) || 'Failed to start authentication');
    }
    await testGoogleDriveConnection();
    showNotification('Google Drive connected', 'success');
  } catch (error) {
    const statusLabel = document.querySelector('#googleDriveStatus .status-label');
    if (statusLabel) {
      statusLabel.textContent = error.message;
    }
    showNotification(error.message, 'error');
    console.error('Auth initiation failed:', error);
  } finally {
    if (connectBtn) {
      connectBtn.disabled = false;
      connectBtn.textContent = 'Connect Google Drive';
    }
  }
}

async function disconnectGoogleDrive() {
  try {
    const response = await chrome.runtime.sendMessage({ action: 'revokeGoogleDrive' });
    if (!response || !response.success) {
      throw new Error((response && response.error) || 'Google revocation failed');
    }

    const statusEl = document.getElementById('googleDriveStatus');
    const connectBtn = document.getElementById('connectGoogleDriveBtn');
    const disconnectBtn = document.getElementById('disconnectGoogleDriveBtn');
    const cloudStorageOptions = document.getElementById('cloudStorageOptions');

    if (statusEl) {
      statusEl.className = 'status-indicator disconnected';
      statusEl.querySelector('.status-label').textContent = 'Click below to connect your Google Drive';
    }
    if (connectBtn) connectBtn.style.display = 'inline-block';
    if (disconnectBtn) disconnectBtn.style.display = 'none';
    if (cloudStorageOptions) cloudStorageOptions.style.display = 'none';

    showNotification('✅ Google Drive disconnected', 'success');
  } catch (error) {
    showNotification('Failed to disconnect', 'error');
    console.error('Disconnect failed:', error);
  }
}

// The Gecko/Tor build ships tor-build.json with torBuild: true. It removes the identity
// permission, so the cloud section can never work there and should not be offered; the Tor
// SOCKS field only makes sense in that build, so it is the mirror image.
async function applyTorBuildVisibility() {
  let torBuild = false;
  try {
    const response = await fetch(chrome.runtime.getURL('tor-build.json'));
    if (response.ok) {
      const marker = await response.json();
      torBuild = Boolean(marker && marker.torBuild === true);
    }
  } catch (error) {
    // No marker means this is the Chrome build.
  }

  document.querySelectorAll('.tor-unsupported').forEach((element) => {
    element.style.display = torBuild ? 'none' : '';
  });
  document.querySelectorAll('.tor-only').forEach((element) => {
    element.style.display = torBuild ? '' : 'none';
  });
}

// The Subfolder field is only meaningful when that option is selected. Previously the
// dropdown offered "Custom Location" with nowhere to type one.
function syncCustomLocationRow() {
  const select = document.getElementById('storageLocation');
  const row = document.getElementById('customLocationRow');
  if (!select || !row) {
    return;
  }
  row.style.display = select.value === 'custom' ? '' : 'none';
}

// Collapsible sections use a button plus the hidden attribute rather than <details>: a
// styled <details> can lose its native collapse and render its contents anyway, which is
// what happened to the popup's Settings & tools section.
//
// Guarded with a data flag: wiring twice would stack two listeners, and a click would then
// toggle twice and appear to do nothing at all.
function wireSectionToggles() {
  for (const toggle of document.querySelectorAll('.section-toggle')) {
    if (toggle.dataset.wired === 'true') {
      continue;
    }
    const body = document.getElementById(toggle.getAttribute('aria-controls'));
    if (!body) {
      continue;
    }
    toggle.dataset.wired = 'true';
    toggle.addEventListener('click', () => {
      const nextOpen = toggle.getAttribute('aria-expanded') !== 'true';
      toggle.setAttribute('aria-expanded', String(nextOpen));
      body.hidden = !nextOpen;
    });
  }
}

const libraryState = { downloads: [], shown: 25, error: null, renderedSignature: '' };
const LIBRARY_PAGE_SIZE = 25;

// Sort comparators keyed by the toolbar select. Newest is the default because
// the library leads with what you just grabbed.
const LIBRARY_SORTS = {
  newest: (a, b) => (b.startTime || 0) - (a.startTime || 0),
  oldest: (a, b) => (a.startTime || 0) - (b.startTime || 0),
  site: (a, b) => (a.site || '').localeCompare(b.site || '') || (b.startTime || 0) - (a.startTime || 0),
  status: (a, b) => (a.status || '').localeCompare(b.status || '') || (b.startTime || 0) - (a.startTime || 0)
};

function formatLibraryDate(timestamp) {
  if (!timestamp) {
    return '';
  }
  const seconds = Math.floor((Date.now() - timestamp) / 1000);
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 604800) return `${Math.floor(seconds / 86400)}d ago`;
  return new Date(timestamp).toLocaleDateString(undefined, {
    month: 'short', day: 'numeric', year: 'numeric'
  });
}

function formatLibraryBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) {
    return '';
  }
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

const LIBRARY_ACTIVE_STATUSES = new Set([
  'pending', 'downloading', 'queued', 'hub-queued', 'awaiting-session',
  'awaiting-browser', 'resuming', 'connecting'
]);
const LIBRARY_RETRYABLE_STATUSES = new Set(['failed', 'expired', 'skipped']);
const LIBRARY_FAILED_STATUSES = new Set(['failed', 'expired']);

function libraryMatchesFilters(download, query, filter) {
  if (filter === 'active' && !LIBRARY_ACTIVE_STATUSES.has(download.status)) {
    return false;
  }
  if (filter === 'done' && download.status !== 'complete') {
    return false;
  }
  if (filter === 'failed' && !LIBRARY_FAILED_STATUSES.has(download.status)) {
    return false;
  }
  if (!query) {
    return true;
  }
  const haystack = [
    download.title,
    download.filename,
    download.site,
    download.url,
    (download.tags || []).join(' ')
  ].filter(Boolean).join(' ').toLowerCase();
  return haystack.includes(query);
}

function renderLibrary() {
  const list = document.getElementById('libraryList');
  const count = document.getElementById('libraryCount');
  if (!list) {
    return;
  }

  const search = document.getElementById('librarySearch');
  const filterSelect = document.getElementById('libraryFilter');
  const sortSelect = document.getElementById('librarySort');
  const query = (search && search.value ? search.value : '').trim().toLowerCase();
  const filter = filterSelect ? filterSelect.value : 'all';

  const visible = libraryState.downloads
    .filter(download => libraryMatchesFilters(download, query, filter))
    .sort(LIBRARY_SORTS[sortSelect && sortSelect.value] || LIBRARY_SORTS.newest);

  if (count) {
    const activeCount = libraryState.downloads.filter(
      d => LIBRARY_ACTIVE_STATUSES.has(d.status)
    ).length;
    const suffix = activeCount > 0 ? ` · ${activeCount} active` : '';
    const problem = libraryState.error ? ' · worker not answering' : '';
    count.textContent = `${visible.length} of ${libraryState.downloads.length}${suffix}${problem}`;
  }

  // The list re-reads on a timer. Rebuilding every card each time dropped a click
  // whose mouseup landed after a rebuild, so an unchanged list is left alone.
  const signature = `${visible.length}|${libraryState.shown};` + visible.slice(0, libraryState.shown).map(download =>
    `${download.id}|${download.status}|${download.title || download.filename || ''}|` +
    `${download.savedPath || ''}|${download.totalSize || 0}`
  ).join(';');
  if (signature === libraryState.renderedSignature && list.childElementCount > 0) {
    return;
  }
  libraryState.renderedSignature = signature;

  list.textContent = '';
  if (visible.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'library-empty';
    empty.textContent = libraryState.downloads.length === 0
      ? 'Nothing downloaded yet.'
      : 'No downloads match this search.';
    list.appendChild(empty);
    return;
  }

  for (const download of visible.slice(0, libraryState.shown)) {
    const card = document.createElement('div');
    card.className = `library-card ${download.status}`;
    card.dataset.id = download.id;

    if (download.thumbnail) {
      const thumb = document.createElement('img');
      thumb.className = 'library-card-thumb';
      thumb.src = download.thumbnail;
      thumb.loading = 'lazy';
      // The card carries the filename in its text; the thumb repeats it for
      // anyone who cannot see it.
      thumb.alt = download.title || download.filename || 'downloaded media';
      card.appendChild(thumb);
    }

    const main = document.createElement('div');
    main.className = 'library-card-main';

    const title = document.createElement('div');
    title.className = 'library-card-title';
    title.textContent = download.title || download.filename || 'Unknown file';
    main.appendChild(title);

    const metaParts = [];
    if (download.site) metaParts.push(download.site);
    if (Array.isArray(download.tags) && download.tags.length > 0) {
      metaParts.push(download.tags.slice(0, 4).join(', '));
    }
    const size = formatLibraryBytes(download.totalSize);
    if (download.status === 'complete' && size) metaParts.push(size);
    metaParts.push(download.status);
    const date = formatLibraryDate(download.startTime);
    if (date) metaParts.push(date);

    const meta = document.createElement('div');
    meta.className = 'library-card-meta';
    meta.textContent = metaParts.join(' · ');
    main.appendChild(meta);

    if (download.savedPath) {
      const path = document.createElement('div');
      path.className = 'library-card-path';
      path.textContent = download.savedPath;
      main.appendChild(path);
    }

    const actions = document.createElement('div');
    actions.className = 'library-card-actions';

    if (download.status === 'complete') {
      const open = document.createElement('button');
      open.className = 'secondary-button';
      open.textContent = 'Open';
      open.dataset.action = 'open';
      actions.appendChild(open);
    }

    if (LIBRARY_RETRYABLE_STATUSES.has(download.status)) {
      const retry = document.createElement('button');
      retry.className = 'secondary-button';
      retry.textContent = 'Retry';
      retry.dataset.action = 'retry';
      actions.appendChild(retry);
    }

    const remove = document.createElement('button');
    remove.className = 'secondary-button';
    remove.textContent = 'Remove';
    remove.dataset.action = 'remove';
    actions.appendChild(remove);

    card.appendChild(main);
    card.appendChild(actions);
    list.appendChild(card);
  }

  if (visible.length > libraryState.shown) {
    const more = document.createElement('button');
    more.className = 'secondary-button library-show-more';
    more.textContent = `Show more (${visible.length - libraryState.shown} more)`;
    more.addEventListener('click', () => {
      libraryState.shown += LIBRARY_PAGE_SIZE;
      renderLibrary();
    });
    list.appendChild(more);
  }
}

async function loadLibrary() {
  try {
    const response = await chrome.runtime.sendMessage({ action: 'getLibraryDownloads' });
    libraryState.downloads = (response && response.downloads) || [];
    libraryState.error = null;
  } catch (error) {
    // A worker that is reloading rejects the message. Emptying the list for that
    // made the library announce "Nothing downloaded yet." over a one-second blip.
    libraryState.error = error.message;
  }
  renderLibrary();
}

function wireLibrary() {
  const list = document.getElementById('libraryList');
  const search = document.getElementById('librarySearch');
  const filterSelect = document.getElementById('libraryFilter');
  if (!list) {
    return;
  }

  if (search) search.addEventListener('input', () => { libraryState.shown = LIBRARY_PAGE_SIZE; renderLibrary(); });
  if (filterSelect) filterSelect.addEventListener('change', () => { libraryState.shown = LIBRARY_PAGE_SIZE; renderLibrary(); });
  const sortSelect = document.getElementById('librarySort');
  if (sortSelect) sortSelect.addEventListener('change', renderLibrary);

  const themeSelect = document.getElementById('themeSelect');
  if (themeSelect) {
    // Apply immediately so the picker previews the theme; saving persists it.
    themeSelect.addEventListener('change', async () => {
      applyTheme(themeSelect.value);
      await chrome.storage.local.set({ theme: themeSelect.value });
    });
  }

  list.addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-action]');
    const card = event.target.closest('.library-card');
    if (!button || !card) {
      return;
    }
    const downloadId = card.dataset.id;
    if (button.dataset.action === 'open') {
      const response = await chrome.runtime.sendMessage({ action: 'openDownload', downloadId });
      if (response && !response.success) {
        showNotification(response.error || 'Could not open file', 'error');
      }
    } else if (button.dataset.action === 'retry') {
      const download = libraryState.downloads.find(d => d.id === downloadId);
      if (download && download.url) {
        await chrome.runtime.sendMessage({
          action: 'download',
          downloadOptions: {
            url: download.url,
            filename: null,
            title: download.title || null,
            site: download.site || null,
            tags: download.tags || null,
            pageUrl: download.pageUrl || null
          }
        });
        loadLibrary();
      }
    } else if (button.dataset.action === 'remove') {
      await chrome.runtime.sendMessage({ action: 'removeDownload', downloadId });
      libraryState.downloads = libraryState.downloads.filter(d => d.id !== downloadId);
      renderLibrary();
    }
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  wireWidevineFile();
  await applyTorBuildVisibility();
  await loadSettings();
  syncCustomLocationRow();
  wireSectionToggles();
  await loadStatistics();
  wireLibrary();
  await loadLibrary();
  // Keep the library live while the page is open, so progress bars move.
  setInterval(loadLibrary, 5000);

  SLIDER_SETTINGS.forEach(setting => {
    const element = document.getElementById(setting);
    if (element) {
      element.addEventListener('input', () => updateSliderValue(element));
    }
  });

  // Seed each slider's aria-valuetext from its formatted span so the unit is
  // announced on page load too, and refresh on commit as well as during input,
  // including sliders that loadSettings cannot reach if storage errors out.
  document.querySelectorAll('input[type="range"]').forEach(element => {
    const valueSpan = document.getElementById(`${element.id}Value`);
    if (!valueSpan) {
      return;
    }
    element.setAttribute('aria-valuetext', valueSpan.textContent);
    element.addEventListener('change', () => updateSliderValue(element));
  });

  const storageLocationSelect = document.getElementById('storageLocation');
  if (storageLocationSelect) {
    storageLocationSelect.addEventListener('change', function () {
      chrome.storage.local.set({ storageLocation: this.value });
      syncCustomLocationRow();
    });
  }

  const saveButton = document.getElementById('saveButton');
  const resetButton = document.getElementById('resetButton');
  const clearStatsButton = document.getElementById('clearStatsButton');
  const clearFailedRecordsButton = document.getElementById('clearFailedRecordsButton');
  const connectGoogleDriveBtn = document.getElementById('connectGoogleDriveBtn');
  const disconnectGoogleDriveBtn = document.getElementById('disconnectGoogleDriveBtn');

  if (saveButton) {
    saveButton.addEventListener('click', saveSettings);
  }
  if (resetButton) {
    resetButton.addEventListener('click', resetSettings);
  }
  if (clearStatsButton) {
    clearStatsButton.addEventListener('click', clearStatistics);
  }
  if (clearFailedRecordsButton) {
    clearFailedRecordsButton.addEventListener('click', () => clearFailedDownloadsFromLibrary());
  }
  if (connectGoogleDriveBtn) {
    connectGoogleDriveBtn.addEventListener('click', initiateGoogleAuth);
  }
  if (disconnectGoogleDriveBtn) {
    disconnectGoogleDriveBtn.addEventListener('click', disconnectGoogleDrive);
  }
});
