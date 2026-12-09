// lib/msg-widevine.js -- handleMessage actions for the widevine domain.
//
// Widevine device import/clear/fingerprint and the widepipe target/acquire lane.
//
// Extracted from the handleMessage switch so the router is a table and each
// domain is require()able in tests. Inlined into background.js between its
// sentinels by scripts/build-background.mjs -- edit here, then rebuild.

async function handleMsgWidepipeTargets(request, respond, _sender) {
{
  const targets = await fetchWidepipeTargets();
  respond({ success: true, target: widepipeTargetFor(request.url, targets), targets });
  return;
}
}

async function handleMsgAcquireWithWidepipe(request, respond, _sender) {
{
  try {
    const jobId = await startWidepipeAcquire(request);
    respond({ success: true, jobId });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgWidevineDeviceImport(request, respond, _sender) {
// M-05: the device blob rides a message into worker memory; storage keeps
// the parse fingerprint only, so the status line survives a restart
// without the bytes doing so.
{
  const b64 = String(request.bytes || '').trim();
  if (!b64) {
    respond({ success: false, error: 'no device bytes' });
    return;
  }
  widevineDeviceMemory = b64;
  await chrome.storage.local.set({
    widevineDeviceFingerprint: String(request.fingerprint || '')
  }).catch(() => {});
  respond({ success: true });
  return;
}
}

async function handleMsgWidevineDeviceClear(request, respond, _sender) {
{
  widevineDeviceMemory = null;
  await chrome.storage.local.remove('widevineDeviceB64').catch(() => {});
  await chrome.storage.local.remove('widevineDeviceFingerprint').catch(() => {});
  respond({ success: true });
  return;
}
}

async function handleMsgWidevineDeviceFingerprint(request, respond, _sender) {
{
  // M-05 remainder: a legacy blob sitting in storage must not wait for
  // the next download to leave it. A status read migrates it first, so
  // the bytes are out of storage the moment the operator looks.
  if (!widevineDeviceMemory) {
    await takeWidevineDeviceBlob();
  }
  if (widevineDeviceMemory) {
    const have = await chrome.storage.local
      .get('widevineDeviceFingerprint').catch(() => ({}));
    if (!have.widevineDeviceFingerprint) {
      await chrome.storage.local.set({
        widevineDeviceFingerprint:
          `Device blob migrated from storage (${widevineDeviceMemory.length} chars).`
      }).catch(() => {});
    }
  }
  const stored = await chrome.storage.local
    .get('widevineDeviceFingerprint').catch(() => ({}));
  respond({
    success: true,
    fingerprint: stored.widevineDeviceFingerprint || null,
    inMemory: Boolean(widevineDeviceMemory)
  });
  return;
}
}
