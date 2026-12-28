// lib/browser-shim.js -- one namespace for both engines.
//
// Chrome defines `chrome`; Firefox defines `browser` (and, on most pages,
// also `chrome`, but not everywhere and not forever). This code is written
// against `chrome`, so on a Gecko build the missing namespace is aliased at
// the top of every entry point before the first reference. On Chromium the
// guard is false and nothing changes.
//
// Loaded three ways: inlined first into background.js, and as a plain script
// before popup.js / options.js.
if (typeof globalThis.chrome === 'undefined' && typeof globalThis.browser !== 'undefined') {
  globalThis.chrome = globalThis.browser;
}
