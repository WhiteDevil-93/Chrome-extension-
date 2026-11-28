// dialog-stub.js — installs an alert stub in the page's own world so the
// pmvhaven cast dialog ("Unable to cast. Make sure you have a Chromecast on
// your network.") never blocks the page. Runs at document_start in the page's
// MAIN world (declared in the manifest with world: 'MAIN'), before any player
// init can raise it.
// Only alert: confirm/prompt carry return values the page depends on, and
// silently answering them would change site behaviour further than simply not
// blocking does.
globalThis.__ablieratedAlertSuppressed = true;
globalThis.alert = () => {};
