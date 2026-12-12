// Canonical host normalization for every JavaScript matcher. Keep the corpus in
// fixtures/host-normalizer-corpus.json synchronized with native-host/bypass.py.
function normalizeHost(raw) {
  let host = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!host) {
    return '';
  }
  host = host.split('/')[0].split('?')[0].split('#')[0];
  if (host.includes('@')) {
    host = host.split('@').pop();
  }
  if (host.startsWith('[')) {
    host = host.split(']')[0].replace(/^\[/, '');
  } else {
    host = host.split(':')[0];
  }
  host = host.replace(/\.+$/, '');
  if (host.startsWith('www.')) {
    host = host.slice(4);
  }
  try {
    const parsed = new URL('http://' + host);
    if (parsed.hostname) {
      host = parsed.hostname;
    }
  } catch (error) {
    // Match bypass.py: retain an unparseable literal after the basic cleanup.
  }
  return host;
}

function hostFromUrl(url) {
  try {
    return normalizeHost(new URL(String(url || '')).host);
  } catch (error) {
    return '';
  }
}

function hostIs(rawHost, domain) {
  const host = normalizeHost(rawHost);
  const expected = normalizeHost(domain);
  return Boolean(host && expected && (host === expected || host.endsWith('.' + expected)));
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { normalizeHost, hostFromUrl, hostIs };
}
