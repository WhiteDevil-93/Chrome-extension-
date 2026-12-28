'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

function loadOptions(sendMessage) {
  const statusLabel = { textContent: '' };
  const status = { className: '', querySelector: () => statusLabel };
  const connect = { disabled: false, textContent: 'Connect Google Drive', style: {} };
  const disconnect = { style: {} };
  const cloudOptions = { style: {} };
  const elements = {
    googleDriveStatus: status,
    connectGoogleDriveBtn: connect,
    disconnectGoogleDriveBtn: disconnect,
    cloudStorageOptions: cloudOptions
  };
  const document = {
    body: { appendChild: () => {} },
    getElementById: (id) => elements[id] || null,
    querySelector: (selector) => selector === '#googleDriveStatus .status-label' ? statusLabel : null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    createElement: () => ({ remove: () => {} })
  };
  const sandbox = {
    chrome: { runtime: { sendMessage } },
    document,
    console: { error: () => {} },
    setTimeout: (callback) => {
      callback();
      return 1;
    }
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'options.js'), 'utf8');
  const script = new vm.Script(`${source}\n;({ initiateGoogleAuth, testGoogleDriveConnection, disconnectGoogleDrive });`);
  return { ...script.runInContext(vm.createContext(sandbox)), elements, statusLabel, connect, cloudOptions };
}

test('Connect ignores duplicate clicks and renders the stored token state', async () => {
  let finishAuth;
  const actions = [];
  const sendMessage = (message) => {
    actions.push(message.action);
    if (message.action === 'initiateGoogleAuth') {
      return new Promise((resolve) => { finishAuth = resolve; });
    }
    if (message.action === 'getRemoteStorageCredentials') {
      return Promise.resolve({
        success: true,
        credentials: { googleDriveAccessToken: 'stored-token' }
      });
    }
    throw new Error(`Unexpected action: ${message.action}`);
  };
  const page = loadOptions(sendMessage);

  const first = page.initiateGoogleAuth();
  expect(page.connect.disabled).toBe(true);
  await page.initiateGoogleAuth();
  expect(actions).toEqual(['initiateGoogleAuth']);

  finishAuth({ success: true });
  await first;

  expect(actions).toEqual(['initiateGoogleAuth', 'getRemoteStorageCredentials']);
  expect(page.connect.disabled).toBe(false);
  expect(page.connect.style.display).toBe('none');
  expect(page.cloudOptions.style.display).toBe('block');
  expect(page.statusLabel.textContent).toBe('Google Drive connected');
});

test('a known-expired grant asks for reconnection instead of showing connected', async () => {
  const page = loadOptions((message) => {
    if (message.action === 'getRemoteStorageCredentials') {
      return Promise.resolve({
        success: true,
        credentials: { googleDriveAccessToken: 'expired', googleDriveTokenExpiry: Date.now() - 1000 }
      });
    }
    return Promise.resolve({ success: false, error: 'unexpected action' });
  });
  await page.testGoogleDriveConnection();
  expect(page.statusLabel.textContent).toBe('Google Drive grant expired — reconnect');
  expect(page.connect.style.display).toBe('inline-block');
  expect(page.cloudOptions.style.display).toBe('none');
});

test('failed revocation does not render a logged-out state', async () => {
  const page = loadOptions((message) => {
    if (message.action === 'revokeGoogleDrive') {
      return Promise.resolve({ success: false, error: 'provider unavailable' });
    }
    return Promise.resolve({ success: false, error: 'unexpected action' });
  });
  page.statusLabel.textContent = 'Google Drive connected';
  await page.disconnectGoogleDrive();
  expect(page.statusLabel.textContent).toBe('Google Drive connected');
});
