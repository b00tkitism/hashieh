import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadModule } from './load-module.mjs';

const origin = 'https://login.fixture.invalid';

async function fixture(enablePlugins = true, pair) {
  const calls = [];
  const storage = {
    readFile: async () =>
      pair ? JSON.stringify({ [origin]: 'fixture' }) : '{}',
    writeFile: async () => {
      calls.push('write');
    },
    rename: async () => {},
  };
  class AuthTokenBroker {
    constructor(store) {
      this.store = store;
    }
    async set() {
      calls.push('login');
    }
  }
  const api = await loadModule(
    '../../apps/electron/src/main/auth/auth-session.ts',
    { BUILD_CONFIG: { enablePlugins } },
    {
      electron: {
        app: { getPath: () => '/synthetic' },
        safeStorage: {
          isEncryptionAvailable: () => !!pair,
          getSelectedStorageBackend: () => 'gnome_libsecret',
          decryptString: () => JSON.stringify(pair),
        },
      },
      'node:fs/promises': storage,
      '@affine/auth': { AuthTokenBroker },
      '@affine-ext/host/desktop': {
        forgetDesktopRecordPush: async endpoint => {
          assert.equal(new URL(endpoint).origin, origin);
          calls.push('remove');
        },
      },
      '../logger': { logger: {} },
      './transport': {},
    }
  );
  return { api, calls, storage };
}

test('Y12 replacing a desktop login removes the old registration before installing a new account', async () => {
  const { api, calls } = await fixture();
  await api.setAuthSession(origin, {});
  assert.deepEqual(calls, ['remove', 'login']);
  const broker = api.getAuthSessionBroker(origin);
  await broker.store.save({});
  assert.deepEqual(calls, ['remove', 'login', 'write']);
  await broker.store.clear();
  assert.deepEqual(calls, ['remove', 'login', 'write', 'write', 'remove']);
});

test('Y12 a desktop storage failure still revokes native delivery', async () => {
  const { api, calls, storage } = await fixture();
  storage.writeFile = async () => {
    throw new Error('test storage unavailable');
  };
  await assert.rejects(
    api.getAuthSessionBroker(origin).store.clear(),
    /storage unavailable/
  );
  assert.deepEqual(calls, ['remove']);
});

test('Y12 plugin-disabled Electron builds do not run the optional activation helper', async () => {
  const { api, calls } = await fixture(false);
  await api.setAuthSession(origin, {});
  await api.getAuthSessionBroker(origin).store.clear();
  assert.deepEqual(calls, ['login', 'write']);
});

test('Y07 desktop can check an encrypted session offline without disclosing or refreshing credentials', async () => {
  const end = Date.now() + 60_000;
  const pair = {
    version: 1,
    tokenType: 'Bearer',
    accessToken: 'fixture-a',
    refreshToken: 'fixture-b',
    refreshExpiresAt: new Date(end).toISOString(),
    session: {
      id: 'login-one',
      absoluteExpiresAt: new Date(end + 1).toISOString(),
    },
  };
  const { api, calls } = await fixture(true, pair);
  const first = await api.recordSession(origin);
  assert.match(first.binding, /^[a-f0-9]{64}$/);
  assert.deepEqual(first, { binding: first.binding, until: end });
  pair.accessToken = 'rotated';
  assert.deepEqual(await api.recordSession(origin), first);
  pair.session.id = 'login-two';
  pair.session.absoluteExpiresAt = new Date(end - 1).toISOString();
  const second = await api.recordSession(origin);
  assert.notEqual(second.binding, first.binding);
  assert.equal(second.until, end - 1);
  pair.session.absoluteExpiresAt = new Date(Date.now() - 1).toISOString();
  assert.equal(await api.recordSession(origin), null);
  assert.equal(await api.recordSession(origin + '/elsewhere'), null);
  assert.equal(await (await fixture()).api.recordSession(origin), null);
  assert.deepEqual(calls, []);
});
