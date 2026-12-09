// lib/msg-settings.js -- handleMessage actions for the settings domain.
//
// settings writes and the toggle family: ad blocking, trackers, auto-download, auto-scroll, dialog suppression, storage location.
//
// Extracted from the handleMessage switch so the router is a table and each
// domain is require()able in tests. Inlined into background.js between its
// sentinels by scripts/build-background.mjs -- edit here, then rebuild.

async function handleMsgToggleAdBlocking(request, respond, _sender) {
{
  const key = request.action === 'toggleAdBlocking' ? 'adBlockingEnabled' : 'trackersEnabled';
  await chrome.storage.local.set({ [key]: request.enabled });
  await adFilterEngine.syncWithSettings();
  respond({ success: true });
  return;
}
}

async function handleMsgToggleAutoDownload(request, respond, _sender) {
{
  await chrome.storage.local.set({ autoDownloadEnabled: request.enabled });
  respond({ success: true });
  return;
}
}

async function handleMsgToggleAutoScrollFeeds(request, respond, _sender) {
{
  await chrome.storage.local.set({ autoScrollFeeds: request.enabled });
  respond({ success: true });
  return;
}
}

async function handleMsgUpdateSettings(request, respond, _sender) {
{
  // Coerce before persisting: a bad value that survives here would be loaded
  // verbatim by loadSettings on the next worker start.
  // M-84: the settings surface is the key set of DEFAULT_SETTINGS — the same
  // set loadSettings reads back. Anything else is a storage write wearing a
  // setting's clothes: a sender that reaches the worker must not re-point
  // hubUrl/torProxy (or plant arbitrary keys) through this door.
  const stored = {};
  const rejected = [];
  for (const [key, value] of Object.entries(request.settings || {})) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) {
      rejected.push(key);
      continue;
    }
    // M-84: the two keys that re-point network destinations are shape-
    // gated here, because a verbatim write lets a sender that reaches the
    // worker aim the hub or the byte path anywhere.
    if (key === 'hubUrl' && typeof value === 'string' && value) {
      let parsed = null;
      try { parsed = new URL(value); } catch { parsed = null; }
      if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
        rejected.push(key);
        continue;
      }
    }
    if (key === 'torProxy' && typeof value === 'string' && value &&
        // socks4a/socks4/socks5/socks5h — the h variant is what Tor
        // Browser hands out, and a character-class typo once rejected it.
        !/^socks(?:4a?|5h?):\/\/[^\s/]+:\d+$/.test(value)) {
      rejected.push(key);
      continue;
    }
    stored[key] = NUMERIC_SETTING_RANGES[key] ? coerceNumericSetting(value, key) : value;
  }
  if (Object.keys(stored).length > 0) {
    await chrome.storage.local.set(stored);
  }
  await downloadEngine.loadSettings();
  // The resolved Tor address is cached per worker; a settings change has to drop it
  // or the new value would not take effect until the worker restarted.
  if (request.settings.torSocks !== undefined) {
    torSocksCache = null;
  }
  if (request.settings.adBlockingEnabled !== undefined ||
      request.settings.trackersEnabled !== undefined) {
    await adFilterEngine.syncWithSettings();
  }
  respond({ success: true, rejected });
  return;
}
}

async function handleMsgStorageLocation(request, respond, _sender) {
{
  await chrome.storage.local.set({ storageLocation: request.location });
  respond({ success: true });
  return;
}
}

async function handleMsgSuppressDialogs(request, respond, _sender) {
{
  // The popup asks the worker to install the page-world alert stub in a
  // tab before it wakes the player, so the pmvhaven cast dialog cannot
  // park the page. The manifest entry covers tabs that loaded after the
  // extension updated; this covers tabs that are still open.
  if (request.tabId == null) {
    respond({ success: false, error: 'suppressDialogs requires tabId' });
    return;
  }
  respond({ success: await suppressPageDialogs(request.tabId) });
  return;
}
}
