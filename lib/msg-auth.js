// lib/msg-auth.js -- handleMessage actions for the auth domain.
//
// site tokens, hub link peek, remote storage credentials and the Google auth flow.
//
// Extracted from the handleMessage switch so the router is a table and each
// domain is require()able in tests. Inlined into background.js between its
// sentinels by scripts/build-background.mjs -- edit here, then rebuild.

async function handleMsgSaveSiteTokens(request, respond, sender) {
{
  const origin = sender.tab && sender.tab.url
    ? new URL(sender.tab.url).origin
    : null;
  if (origin && request.tokens && typeof request.tokens === 'object') {
    await saveSiteAuth(origin, { tokens: request.tokens }).catch(() => {});
  }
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
    googleDriveEmail: email
  });
  await chrome.storage.local.remove([
    'googleDriveRefreshToken',
    'googleDriveTokenExpiry'
  ]);

  respond({ success: true, email });
  return;
}
}
