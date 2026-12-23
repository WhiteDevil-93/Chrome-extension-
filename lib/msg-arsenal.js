// lib/msg-arsenal.js -- BLACK ARSENAL bridge actions.
//
// The worker authorizes the target through the native host, then submits the
// vulnerability job. Keep this handler in a msg-* module so the dispatch-table
// integrity test can prove that every routed action has an implementation.

async function handleMsgArsenalRun(request, respond, _sender) {
  try {
    const target = String(request.target || 'http://127.0.0.1:8378/');
    let targetHost = '127.0.0.1';
    try { targetHost = new URL(target).hostname || targetHost; } catch (ignored) { /* local fallback */ }
    const scopeResponse = await nativeRequest({
      action: 'arsenalRequest',
      method: 'POST',
      path: '/api/scopes',
      body: { target: targetHost, authorized: true },
    }, 10000);
    if (!scopeResponse || scopeResponse.success === false) {
      respond(scopeResponse || { success: false, error: 'could not authorize BLACK ARSENAL target' });
      return;
    }
    const response = await nativeRequest({
      action: 'arsenalRequest',
      method: 'POST',
      path: '/api/jobs',
      body: { module: 'vulns', target, authorize: true, egress_allow: [targetHost] },
    }, 20000);
    respond(response);
  } catch (error) {
    respond({ success: false, error: error.message });
  }
  return;
}
