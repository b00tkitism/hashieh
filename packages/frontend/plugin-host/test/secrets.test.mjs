import assert from 'node:assert/strict';
import { test } from 'node:test';

import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

import { fixture, id, memory } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const other = 'org.example.other';
const secret = 'not-a-real-token';

const profile = () => ({ indexedDB: new IDBFactory(), IDBKeyRange });

/** A native app with a key store that can disappear, as a Linux keyring can. */
function keyStore() {
  const values = new Map();
  const name = ({ plugin, account, key }) =>
    JSON.stringify([plugin, account, key]);
  return {
    values,
    failure: undefined,
    async send(request) {
      assert.equal(typeof request, 'object');
      if (this.failure) {
        return { ok: false, code: this.failure };
      }
      switch (request.type) {
        case 'get':
          return { ok: true, value: values.get(name(request)) };
        case 'set':
          values.set(name(request), request.value);
          return { ok: true };
        case 'delete':
          values.delete(name(request));
          return { ok: true };
      }
      const keys = [...values.keys()].filter(key => {
        const [plugin, account] = JSON.parse(key);
        return (
          plugin === request.plugin &&
          (request.account === undefined || account === request.account)
        );
      });
      if (request.type === 'clear') {
        keys.forEach(key => values.delete(key));
        return { ok: true };
      }
      return { ok: true, keys: keys.map(key => JSON.parse(key)[2]) };
    },
  };
}

/** One page of the app. Pages with the same globals share a browser profile. */
async function page(
  globals,
  { storage = memory(), account = 'alice', native, encrypted = true } = {}
) {
  const { Host } = await loadModule('../src/host.ts', globals);
  const { nativeSecrets } = await loadModule('../src/secrets.ts', globals);
  const host = new Host({
    version: '0.27.5',
    platform: native ? 'desktop' : 'web',
    modules: {},
    storage,
    dataStorage: native && {
      ...storage,
      setAccount() {},
      forget: key => storage.removeItem(key),
    },
  });
  if (native) {
    host.secrets.connect(
      nativeSecrets(request => native.send(request)),
      encrypted
    );
    host.setDataAccount(account);
  } else {
    host.account = account;
  }
  const source = plugin =>
    fixture(
      plugin,
      { capabilities: ['storage'], platforms: ['web', 'desktop'] },
      { activate: context => context }
    );
  await host.load([source(id), source(other)]);
  await host.start();
  return {
    host,
    storage,
    context: await host.activate(id),
    other: await host.activate(other),
  };
}

test('secrets belong to one plugin and one account', async () => {
  const globals = profile();
  const alice = await page(globals);
  await alice.context.secrets.set('token', secret);
  assert.equal(await alice.context.secrets.get('token'), secret);
  assert.deepEqual(await alice.context.secrets.keys(), ['token']);
  assert.equal(await alice.other.secrets.get('token'), undefined);
  assert.deepEqual(await alice.other.secrets.keys(), []);

  const bob = await page(globals, { account: 'bob' });
  assert.equal(await bob.context.secrets.get('token'), undefined);
  await bob.context.secrets.set('token', 'bob');
  assert.equal(await alice.context.secrets.get('token'), secret);
  await bob.context.secrets.delete('token');
  assert.equal(await bob.context.secrets.get('token'), undefined);
  assert.equal(await alice.context.secrets.get('token'), secret);
});

test('pinned secrets stay with their account', async () => {
  const native = keyStore();
  const { host, context } = await page(profile(), { native });
  await context.secrets.set('token', 'old');
  // As documented for a refresh: read, ask the provider, save.
  const mine = context.secrets.pin();
  const changes = [];
  context.secrets.onDidChange(keys => changes.push(...keys));
  assert.equal(await mine.get('token'), 'old');
  host.setDataAccount('bob');
  await mine.set('token', secret);
  assert.equal(await context.secrets.get('token'), undefined);
  assert.deepEqual(await context.secrets.keys(), []);
  assert.deepEqual(await mine.keys(), ['token']);
  await context.secrets.set('token', 'of bob');
  await mine.delete('token');
  assert.equal(await mine.get('token'), undefined);
  assert.equal(await context.secrets.get('token'), 'of bob');
  await mine.set('token', secret);
  host.setDataAccount('alice');
  assert.equal(await context.secrets.get('token'), secret);
  await host.enable(id, false);
  await assert.rejects(mine.set('token', 'late'), { code: 'disposed' });
});

test('secrets survive a restart but not removal of the plugin', async () => {
  const globals = profile();
  const storage = memory();
  const first = await page(globals, { storage });
  await first.context.secrets.set('token', secret);
  await first.other.secrets.set('token', 'kept');
  const bob = await page(globals, { account: 'bob' });
  await bob.context.secrets.set('token', 'bob');

  const second = await page(globals, { storage });
  assert.equal(await second.context.secrets.get('token'), secret);
  await second.host.removeCatalogPlugin(id);
  await assert.rejects(first.context.secrets.get('token'), {
    code: 'disposed',
  });
  // A write that another tab started before the removal must leave nothing.
  await assert.rejects(first.context.secrets.set('late', secret), {
    code: 'disposed',
  });
  const third = await page(globals);
  assert.deepEqual(await third.context.secrets.keys(), []);
  assert.equal(await third.other.secrets.get('token'), 'kept');
  // On the web an installation, and so its removal, belongs to one account.
  assert.equal(await bob.context.secrets.get('token'), 'bob');
});

test('a write that ends after the removal deletes itself', async () => {
  const native = keyStore();
  const { context, host } = await page(profile(), { native });
  const send = native.send.bind(native);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  native.send = async request => {
    if (request.type === 'set') {
      started.resolve();
      await finish.promise;
    }
    return send(request);
  };
  const write = context.secrets.set('token', secret);
  await started.promise;
  await host.removeCatalogPlugin(id);
  finish.resolve();
  await assert.rejects(write, { code: 'disposed' });
  assert.equal(native.values.size, 0);
});

test('secrets stay out of settings, saved data, exports, diagnostics and logs', async t => {
  const lines = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    t.mock.method(console, level, (...args) => lines.push(...args));
  }
  const saved = [];
  const base = memory();
  const storage = {
    ...base,
    setItem(key, value) {
      saved.push(key, value);
      base.setItem(key, value);
    },
  };
  const { context, host } = await page(profile(), { storage });
  const rootYDoc = new Y.Doc();
  host.binding.set({
    id: 'notes',
    rootYDoc,
    docCollection: {
      docs: new Map(),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
  });
  await context.secrets.set('token', secret);
  await context.secrets.get('token');
  for (const place of [
    saved,
    lines.map(String),
    host.settings(id),
    host.settings(id, true),
    context.storage.device.entries(),
    context.diagnostics.snapshot(),
    context.secrets,
    Buffer.from(Y.encodeStateAsUpdate(rootYDoc)).toString('latin1'),
  ]) {
    assert(!JSON.stringify(place).includes(secret));
  }
});

test('each client says how it protects secrets', async () => {
  const web = await page(profile());
  assert.equal(web.context.secrets.protection, 'browser');
  const native = keyStore();
  const desktop = await page(profile(), { native });
  assert.equal(desktop.context.secrets.protection, 'os');
  await desktop.context.secrets.set('token', secret);
  assert.equal(native.values.size, 1);
  assert.equal(web.context.env.supports('secrets'), true);
});

test('a keyring that comes and goes never brings back an old value', async () => {
  const globals = profile();
  const native = keyStore();
  const start = encrypted => page(globals, { native, encrypted });
  await (await start(true)).context.secrets.set('token', 'first');

  const without = (await start(false)).context.secrets;
  assert.equal(without.protection, 'browser');
  assert.equal(await without.get('token'), undefined);
  await without.set('token', 'second');
  await without.set('extra', 'more');

  const again = (await start(true)).context.secrets;
  assert.equal(await again.get('token'), 'second');
  assert.deepEqual((await again.keys()).sort(), ['extra', 'token']);
  // Nothing readable stays behind in the browser.
  const { browserSecrets } = await loadModule('../src/secrets.ts', globals);
  assert.deepEqual(
    await browserSecrets.keys({ plugin: id, account: 'alice' }),
    []
  );
  await (await start(false)).context.secrets.delete('token');
  assert.equal(
    await (await start(true)).context.secrets.get('token'),
    undefined
  );
});

test('removing a plugin on a native client deletes the secrets of every account', async () => {
  const native = keyStore();
  const globals = profile();
  const alice = await page(globals, { native });
  await alice.context.secrets.set('token', secret);
  await alice.other.secrets.set('token', 'kept');
  const bob = await page(globals, { native, account: 'bob' });
  await bob.context.secrets.set('token', secret);
  await bob.host.removeCatalogPlugin(id);
  assert.deepEqual([...native.values.values()], ['kept']);
});

test('changes are announced to other tabs, and on a change of account', async t => {
  const globals = profile();
  const native = keyStore();
  const first = await page(globals, { native });
  const second = await page(globals, { native });
  t.after(() => {
    first.context.signal.aborted || first.host.enable(id, false);
    second.context.signal.aborted || second.host.enable(id, false);
  });
  const seen = [];
  const heard = Promise.withResolvers();
  first.context.secrets.onDidChange(keys => seen.push(['own', ...keys]));
  second.context.secrets.onDidChange(keys => {
    seen.push(['other', ...keys]);
    heard.resolve();
  });
  await first.other.secrets.set('token', 'another plugin');
  await first.context.secrets.set('token', secret);
  await heard.promise;
  assert.deepEqual(seen.sort(), [
    ['other', 'token'],
    ['own', 'token'],
  ]);

  const switched = Promise.withResolvers();
  first.context.secrets.onDidChange(switched.resolve);
  first.host.setDataAccount('bob');
  assert.deepEqual(await switched.promise, ['token']);
  assert.equal(await first.context.secrets.get('token'), undefined);
});

test('calls take effect in order, and wrong input or a full disk is reported', async () => {
  const native = keyStore();
  const { context } = await page(profile(), { native });
  const { secrets } = context;
  const writes = ['one', 'two'].map(value => secrets.set('token', value));
  assert.equal(await secrets.get('token'), 'two');
  await Promise.all(writes);

  await assert.rejects(secrets.set('', secret), { code: 'invalid' });
  await assert.rejects(secrets.set('token', 5), { code: 'invalid' });
  await assert.rejects(secrets.set('token', 'x'.repeat(65_537)), {
    code: 'limit',
  });
  for (const code of ['quota', 'unavailable']) {
    native.failure = code;
    await assert.rejects(secrets.set('token', secret), error => {
      assert.equal(error.code, code);
      assert(!String(error).includes(secret));
      return true;
    });
  }
  native.failure = undefined;
  assert.equal(await secrets.get('token'), 'two');
});

test('secrets need the storage capability', async () => {
  const { Host } = await loadModule('../src/host.ts', profile());
  const host = new Host({
    version: '0.27.5',
    platform: 'web',
    modules: {},
    storage: memory(),
  });
  await host.load([fixture(id, {}, { activate: context => context })]);
  await host.start();
  const { secrets } = await host.activate(id);
  await assert.rejects(secrets.get('token'), { code: 'missing_capability' });
  await assert.rejects(secrets.set('token', secret), {
    code: 'missing_capability',
  });
});
