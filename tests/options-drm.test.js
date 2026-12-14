'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '../options.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../options.html'), 'utf8');

function setup(options = {}) {
  const handlers = {};
  const input = { value: 'selected.wvd', addEventListener: (event, fn) => { handlers[event] = fn; }, files: undefined };
  const status = { textContent: '' };
  const clear = { addEventListener: (event, fn) => { handlers.clear = fn; } };
  const storage = {
    get: options.getStored ? async () => options.getStored() : async () => ({}),
    set: jest.fn(async () => {}),
    remove: jest.fn(async () => {})
  };
  // M-05: the bytes ride a message into worker memory; the page only ever
  // sees the fingerprint back.
  const sent = [];
  const sendMessage = jest.fn(async (message) => {
    sent.push(message);
    if (options.sendMessageRejects) {
      throw new Error('worker unavailable');
    }
    return {
      success: true,
      fingerprint: options.fingerprint === undefined
        ? 'Device file held in worker memory (Widevine v2, type 0, level 3, 139 bytes).'
        : options.fingerprint,
      inMemory: options.inMemory !== false
    };
  });
  const context = {
    document: { getElementById: id => ({ widevineDeviceFile: input, widevineDeviceStatus: status, clearWidevineDevice: clear })[id] },
    chrome: { storage: { local: storage }, runtime: { sendMessage } },
    atob: bin => Buffer.from(bin, 'base64').toString('binary'),
    btoa: bin => Buffer.from(bin, 'binary').toString('base64')
  };
  vm.createContext(context);
  const start = source.indexOf('function validateDeviceBytes');
  const end = source.indexOf('function updateSliderValue', start);
  vm.runInContext(source.slice(start, end), context);
  context.wireWidevineFile();
  return { handlers, input, status, storage, sent, sendMessage, context };
}

function validBytes(derLen = 96, clientLen = 32) {
  const bytes = new Uint8Array(9 + derLen + 2 + clientLen);
  bytes[0] = 0x57; bytes[1] = 0x56; bytes[2] = 0x44;
  bytes[3] = 2; bytes[4] = 0; bytes[5] = 3; bytes[6] = 0;
  bytes[7] = (derLen >> 8) & 0xff; bytes[8] = derLen & 0xff;
  bytes[9] = 0x30;
  bytes[9 + derLen] = (clientLen >> 8) & 0xff; bytes[9 + derLen + 1] = clientLen & 0xff;
  for (let i = 9 + derLen + 2; i < bytes.length; i++) bytes[i] = 0x04;
  return bytes;
}

test('DRM descriptions do not promise access, compatibility, or absolute privacy', () => {
  expect(html).not.toContain('never leaves the profile');
  expect(html).not.toContain('https://cdn.example.com/licence');
  expect(html).toContain('does not grant a subscription');
  expect(html).toContain('not a secure credential vault');
  expect(source).not.toContain('DASH Widevine streams decrypt in-extension');
});

test('clearing asks the worker to drop the blob and resets the selection', async () => {
  const { handlers, input, status, sent } = setup();
  await handlers.clear();
  expect(sent.some(m => m.action === 'widevineDeviceClear')).toBe(true);
  expect(input.value).toBe('');
  expect(status.textContent).toContain('Original files, paths, and backups are unchanged');
});

test('removal failure is not presented as successful deletion', async () => {
  const { handlers, status } = setup({ sendMessageRejects: true });
  await handlers.clear();
  expect(status.textContent).toContain('Could not remove device file');
});

test('importing a malformed file is rejected and nothing is stored', async () => {
  const { handlers, input, status, storage } = setup();
  input.files = [{ arrayBuffer: async () => (new Uint8Array([0x00, 0x01, 0x02])).buffer }];
  await handlers.change();
  expect(status.textContent).toContain('Not imported');
  expect(storage.set).not.toHaveBeenCalled();
});

test('a well-shaped file rides a message into worker memory', async () => {
  const { handlers, input, status, sent } = setup();
  input.files = [{ arrayBuffer: async () => validBytes().buffer }];
  await handlers.change();
  const import_ = sent.find(m => m.action === 'widevineDeviceImport');
  expect(import_).toBeTruthy();
  expect(Buffer.from(import_.bytes, 'base64')).toEqual(Buffer.from(validBytes()));
  expect(status.textContent).toContain('worker memory');
  expect(status.textContent).toContain('Compatibility and access are not verified');
});

test('the status line re-reads the fingerprint the worker stored', async () => {
  const { status } = setup();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(status.textContent).toContain('held in worker memory');
});

test('a fingerprint that says the worker restarted asks for a re-import', async () => {
  const { status } = setup({
    fingerprint: 'Device file held in worker memory (v2, 139 bytes).',
    inMemory: false
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(status.textContent).toContain('Re-import the file');
});

test('the per-site naming rules VDH writes in smartnaming.toml have a field here', () => {
  // The engine (lib/media-naming.js smartRulesFromConfig) has read
  // chrome.storage.local.smartNamingRules all along; without a field the only
  // way to set it was devtools.
  expect(html).toContain('id="smartNamingRules"');
  expect(source).toMatch(/TEXT_SETTINGS = \[[\s\S]*?'smartNamingRules'/);
  expect(source).toMatch(/DEFAULTS = \{[\s\S]*?smartNamingRules: ''/);
  // The worker reads the same key the page writes.
  const bg = fs.readFileSync(path.join(__dirname, '../background.js'), 'utf8');
  expect(bg).toContain("'namingTemplate', 'smartNamingRules'");
});
