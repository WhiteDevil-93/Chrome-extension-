// Load background.js the way a worker would, with a chrome stub that enforces
// Chrome's webRequest extraInfoSpec rules, and report the first top-level throw.
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const ALLOWED = {
  onBeforeRequest: ['requestBody', 'extraHeaders'],
  onBeforeSendHeaders: ['requestHeaders', 'extraHeaders'],
  onSendHeaders: ['requestHeaders', 'extraHeaders'],
  onHeadersReceived: ['responseHeaders', 'extraHeaders'],
  onResponseStarted: ['responseHeaders', 'extraHeaders'],
  onCompleted: ['responseHeaders', 'extraHeaders']
};

const makeEvent = (name) => ({
  addListener: (fn, filter, spec) => {
    for (const value of spec || []) {
      if (!(ALLOWED[name] || []).includes(value)) {
        throw new TypeError(
          `Error at parameter 'extraInfoSpec': Error at index ${(spec || []).indexOf(value)}: Value must be one of ` +
          `${(ALLOWED[name] || []).join(', ')}. (on ${name})`);
      }
    }
  },
  removeListener: () => {}
});

const webRequest = {};
for (const name of Object.keys(ALLOWED)) webRequest[name] = makeEvent(name);

const event = () => ({ addListener: () => {}, removeListener: () => {}, hasListener: () => false });
const asyncNoop = async () => ({});
const deeper = () => new Proxy({}, {
  get: (t, k) => (k in t ? t[k] : (t[k] = () => new Proxy({}, { get: () => asyncNoop })))
});

const chrome = {
  runtime: {
    id: 'probe', lastError: null,
    onMessage: event(), onInstalled: event(), onStartup: event(), onConnect: event(),
    onSuspend: event(), onSuspendCanceled: event(),
    getManifest: () => ({ version: '0' }),
    getURL: (p) => p,
    connectNative: () => { throw new Error('Native host disconnected'); },
    sendMessage: asyncNoop
  },
  storage: { local: { get: async () => ({}), set: asyncNoop }, onChanged: event(), session: { get: async () => ({}), set: asyncNoop } },
  downloads: { search: async () => [], erase: asyncNoop, download: asyncNoop, open: () => {}, onCreated: event(), onChanged: event(), onDeterminingFilename: event() },
  tabs: { query: async () => [], sendMessage: asyncNoop, onRemoved: event(), onUpdated: event(), onActivated: event() },
  alarms: { create: () => {}, onAlarm: event(), clearAll: asyncNoop },
  cookies: { getAll: async () => [], set: asyncNoop },
  declarativeNetRequest: { updateDynamicRules: asyncNoop, getDynamicRules: async () => [], updateEnabledRulesets: asyncNoop, getEnabledRulesets: async () => [] },
  identity: { getAuthToken: asyncNoop, removeCachedAuthToken: asyncNoop, launchWebAuthFlow: asyncNoop },
  webRequest,
  action: { setBadgeText: asyncNoop, setBadgeBackgroundColor: asyncNoop },
  notifications: { create: asyncNoop },
  scripting: { executeScript: asyncNoop }
};

const sandbox = {
  chrome, console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
  setTimeout, setInterval, clearTimeout, clearInterval,
  crypto: webcrypto, atob, btoa, URL, Blob, TextDecoder, TextEncoder, fetch: async () => ({ ok: false }),
  indexedDB: deeper(), navigator: { storage: { estimate: async () => ({}) } },
  DOMParser: class { parseFromString() { return { querySelectorAll: () => [], querySelector: () => null, title: '' }; } },
  AbortController, Headers: class {}, Request: class {}, Response: class {}
};
sandbox.self = sandbox;
sandbox.globalThis = sandbox;

const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
try {
  new vm.Script(source).runInContext(vm.createContext(sandbox));
  console.log('TOP LEVEL OK');
} catch (error) {
  console.log('TOP LEVEL THREW:', error.message);
  process.exitCode = 1;
}
