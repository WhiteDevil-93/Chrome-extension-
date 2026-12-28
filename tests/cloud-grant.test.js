'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadAuth(store, identity, fetchImpl) {
  const source = fs.readFileSync(path.resolve(__dirname, '../lib/msg-auth.js'), 'utf8');
  const sandbox = {
    chrome: {
      storage: {
        local: {
          get: async (keys) => {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter(key => key in store).map(key => [key, store[key]]));
          },
          set: async (values) => Object.assign(store, values),
          remove: async (keys) => {
            for (const key of Array.isArray(keys) ? keys : [keys]) delete store[key];
          }
        }
      },
      identity
    },
    GOOGLE_OAUTH: { scope: 'drive.file' },
    FETCH_TIMEOUT_MS: 1000,
    fetchWithTimeout: fetchImpl,
    console: { warn: () => {}, error: () => {} },
    Date,
    Promise
  };
  vm.createContext(sandbox);
  return vm.runInContext(`${source}\n;({ googleDriveAccessToken, handleMsgRevokeGoogleDrive, googleDriveExpiryFromResult });`, sandbox);
}

test('an expired grant refreshes once and stores the new expiry', async () => {
  const store = { googleDriveAccessToken: 'old', googleDriveTokenExpiry: Date.now() - 1000 };
  let refreshes = 0;
  const auth = loadAuth(store, {
    getAuthToken: async () => {
      refreshes += 1;
      return { token: 'new', expiresIn: 3600, refreshToken: 'refresh' };
    }
  }, async () => { throw new Error('unexpected fetch'); });
  await expect(auth.googleDriveAccessToken()).resolves.toBe('new');
  await expect(auth.googleDriveAccessToken()).resolves.toBe('new');
  expect(refreshes).toBe(1);
  expect(store.googleDriveAccessToken).toBe('new');
  expect(store.googleDriveTokenExpiry).toBeGreaterThan(Date.now());
});

test('failed revocation keeps the local grant; success removes it', async () => {
  const store = { googleDriveAccessToken: 'token', googleDriveRefreshToken: 'refresh' };
  let respond;
  const auth = loadAuth(store, {}, async () => ({ ok: false, status: 500 }));
  await auth.handleMsgRevokeGoogleDrive({}, (value) => { respond = value; });
  expect(respond.success).toBe(false);
  expect(store.googleDriveAccessToken).toBe('token');

  const successful = loadAuth(store, {}, async () => ({ ok: true, status: 200 }));
  await successful.handleMsgRevokeGoogleDrive({}, (value) => { respond = value; });
  expect(respond).toEqual({ success: true, revoked: true });
  expect(store.googleDriveAccessToken).toBeUndefined();
  expect(store.googleDriveRefreshToken).toBeUndefined();
});
