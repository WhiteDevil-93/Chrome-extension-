// lib/msg-diagnostics.js -- handleMessage actions for the diagnostics domain.
//
// self-broadcast acknowledgements, run/funnel reporting, the diagnostic log, failure log and native-host probes.
//
// Extracted from the handleMessage switch so the router is a table and each
// domain is require()able in tests. Inlined into background.js between its
// sentinels by scripts/build-background.mjs -- edit here, then rebuild.

async function handleMsgSelfBroadcast(request, respond, _sender) {
  // Self-broadcasts from the download engine; already handled by UI listeners.
  respond({ success: true });
  return;
}

async function handleMsgRunStart(request, respond, _sender) {
{
  // The popup reports how many items it detected on a page before queueing
  // them, so the run summary can say what was found, what landed, and why
  // the rest did not - counts the worker alone could never see.
  reportRunStart(request.pageUrl, request.detected);
  respond({ success: true });
  return;
}
}

async function handleMsgFunnelReport(request, respond, _sender) {
{
  funnelReport(request.pageUrl, request.payload);
  respond({ success: true });
  return;
}
}

async function handleMsgNativeStatus(request, respond, _sender) {
{
  if (await torBuildReady()) {
    respond({
      success: false,
      torBuild: true,
      error: 'native tools disabled in this build (yt-dlp and ffmpeg would leave the Tor circuit)'
    });
    return;
  }
  try {
    const response = await nativeRequest({ action: 'ping' }, 15000);
    // Flat fields for new callers, plus the original nested `response`
    // shape so the existing "Test FFmpeg Host" button keeps working.
    // The library folder rides along on the same probe so the popup can name
    // the destination where the user reads status. hostLibraryTarget() is cached
    // per worker and null when the host cannot answer, which means "stay in
    // the browser folder" rather than an error.
    const library = await hostLibraryTarget();
    respond({ ...response, success: response.success !== false, response, library });
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
}

async function handleMsgLogDiagnostic(request, respond, _sender) {
{
  // The page knows whether it actually clicked something; the worker only sees
  // a number. content.js reports its own click through this edge and the worker
  // forwards it to the host log unchanged.
  logNativeEvent(request.event || 'diagnostic', request.detail || null);
  respond({ success: true });
  return;
}
}

async function handleMsgGetFailureLog(request, respond, _sender) {
{
  respond({ success: true, entries: await getFailureLog() });
  return;
}
}

async function handleMsgClearFailureLog(request, respond, _sender) {
{
  await clearFailureLog();
  respond({ success: true });
  return;
}
}
