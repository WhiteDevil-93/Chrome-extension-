// Reserved blob-bridge: offscreen document mapping a 'createBlobUrl' message to an object URL; activated only when a future extractor calls chrome.offscreen.createDocument() with this page (no caller yet).
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!message || message.action !== 'createBlobUrl') return;
  try {
    const url = URL.createObjectURL(message.blob);
    respond({ success: true, url });
  } catch (error) {
    respond({ success: false, error: String(error && error.message || error) });
  }
  return true;
});
