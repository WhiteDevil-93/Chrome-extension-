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
  const context = {
    document: { getElementById: id => ({ widevineDeviceFile: input, widevineDeviceStatus: status, clearWidevineDevice: clear })[id] },
    chrome: { storage: { local: storage } },
    atob: bin => Buffer.from(bin, 'base64').toString('binary'),
    btoa: bin => Buffer.from(bin, 'binary').toString('base64')
  };
  vm.createContext(context);
  const start = source.indexOf('function validateDeviceBytes');
  const end = source.indexOf('function updateSliderValue', start);
  vm.runInContext(source.slice(start, end), context);
  context.wireWidevineFile();
  return { handlers, input, status, storage, context };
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

test('removing a stored blob clears imported bytes and selection', async () => {
  const { handlers, input, status, storage } = setup();
  await handlers.clear();
  expect(storage.remove).toHaveBeenCalledWith('widevineDeviceB64');
  expect(input.value).toBe('');
  expect(status.textContent).toContain('Original files, paths, and backups are unchanged');
});

test('removal failure is not presented as successful deletion', async () => {
  const { handlers, status, storage } = setup();
  storage.remove.mockRejectedValue(new Error('storage unavailable'));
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

test('a well-shaped file is stored and reported as structurally sound only', async () => {
  const { handlers, input, status, storage } = setup();
  input.files = [{ arrayBuffer: async () => validBytes().buffer }];
  await handlers.change();
  expect(storage.set).toHaveBeenCalledWith({ widevineDeviceB64: expect.any(String) });
  expect(status.textContent).toContain('stored and parseable');
  expect(status.textContent).toContain('Compatibility and access are not verified');
});

test('a stored blob is re-displayed from stored bytes', async () => {
  const { status } = setup({ getStored: () => ({ widevineDeviceB64: Buffer.from(validBytes()).toString('base64') }) });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(status.textContent).toContain('parseable');
});

test('a stored blob that fails structural validation is reported as such', async () => {
  const { status } = setup({ getStored: () => ({ widevineDeviceB64: Buffer.from([0x57, 0x56, 0x44, 9, 0, 0, 0, 0, 1]).toString('base64') }) });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(status.textContent).toContain('could not be parsed');
});
