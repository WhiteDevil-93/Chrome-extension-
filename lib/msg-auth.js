// lib/msg-auth.js -- handleMessage actions for the auth domain.
//
// site tokens, hub link peek, remote storage credentials and the Google auth flow.
//
// Extracted from the handleMessage switch so the router is a table and each
// domain is require()able in tests. Inlined into background.js between its
// sentinels by scripts/build-background.mjs -- edit here, then rebuild.

async function handleMsgSaveSiteTokens(_request, respond, _sender) {
{
  // F9: localStorage tokens are page-controlled and had no consumer; dropped.
  respond({ success: true });
  return;
}
}

async function handleMsgHubLinkPeek(request, respond, _sender) {
{
  respond(await hubLinkPeek(String(request.url || '')).catch((error) => (
    { ok: false, reason: error.message })));
  return;
}
}

async function handleMsgGetRemoteStorageCredentials(request, respond, _sender) {
{
  const credentials = await videoScraper.getRemoteStorageSettings();
  respond({ success: true, credentials });
  return;
}
}

async function handleMsgInitiateGoogleAuth(request, respond, _sender) {
{
  if (await torBuildReady()) {
    respond({ success: false, error: 'Cloud uploads are disabled in the Tor build' });
    return;
  }

  const tokenResult = await chrome.identity.getAuthToken({
    interactive: true,
    scopes: [GOOGLE_OAUTH.scope]
  });
  const accessToken = typeof tokenResult === 'string' ? tokenResult : tokenResult && tokenResult.token;
  if (!accessToken) {
    throw new Error('Google did not return an access token');
  }

  let email = null;
  try {
    const userInfo = await fetchWithTimeout('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { 'Authorization': `Bearer ${accessToken}` }
    });
    if (userInfo.ok) {
      email = (await userInfo.json()).email || null;
    }
  } catch (error) {
    console.warn('Could not fetch Google account email:', error);
  }

  await chrome.storage.local.set({
    googleDriveAccessToken: accessToken,
    googleDriveEmail: email,
    googleDriveRefreshToken: (tokenResult && tokenResult.refreshToken) || null,
    googleDriveTokenExpiry: googleDriveExpiryFromResult(tokenResult)
  });

  respond({ success: true, email });
  return;
}
}

function googleDriveExpiryFromResult(result) {
  if (!result || typeof result === 'string') return null;
  if (result.expirationTime) {
    const value = Number(result.expirationTime);
    return value < 1000000000000 ? value * 1000 : value;
  }
  if (result.expiresIn) return Date.now() + Number(result.expiresIn) * 1000;
  return null;
}

async function googleDriveAccessToken(forceRefresh = false) {
  const settings = await chrome.storage.local.get([
    'googleDriveAccessToken', 'googleDriveRefreshToken', 'googleDriveTokenExpiry'
  ]);
  const expiry = Number(settings.googleDriveTokenExpiry || 0);
  if (!forceRefresh && settings.googleDriveAccessToken && (!expiry || expiry > Date.now())) {
    return settings.googleDriveAccessToken;
  }
  if (!chrome.identity || typeof chrome.identity.getAuthToken !== 'function') {
    throw new Error('Google Drive grant expired; reconnect');
  }
  const result = await chrome.identity.getAuthToken({
    interactive: false,
    scopes: [GOOGLE_OAUTH.scope]
  });
  const token = typeof result === 'string' ? result : result && result.token;
  if (!token) throw new Error('Google Drive grant expired; reconnect');
  await chrome.storage.local.set({
    googleDriveAccessToken: token,
    googleDriveRefreshToken: (result && result.refreshToken) || settings.googleDriveRefreshToken || null,
    googleDriveTokenExpiry: googleDriveExpiryFromResult(result)
  });
  return token;
}

async function handleMsgRevokeGoogleDrive(_request, respond, _sender) {
  const settings = await chrome.storage.local.get([
    'googleDriveAccessToken', 'googleDriveRefreshToken'
  ]);
  const token = settings.googleDriveRefreshToken || settings.googleDriveAccessToken;
  try {
    if (token) {
      const response = await fetchWithTimeout(
        `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`,
        { method: 'POST', timeoutMs: FETCH_TIMEOUT_MS }
      );
      if (!response.ok) throw new Error(`Google revocation failed: ${response.status}`);
    }
    await chrome.storage.local.remove([
      'googleDriveAccessToken', 'googleDriveRefreshToken',
      'googleDriveTokenExpiry', 'googleDriveEmail'
    ]);
    respond({ success: true, revoked: Boolean(token) });
  } catch (error) {
    // Keep the local grant when revocation is unproven; the next disconnect
    // can retry instead of claiming a logged-out state that the provider denies.
    respond({ success: false, error: error.message });
  }
  return;
}
