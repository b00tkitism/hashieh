import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { loadModule } from './load-module.mjs';

const calls = [
  'safeMode',
  'watchPage',
  'saveStorage',
  'secrets',
  'net',
  'waitForCallback',
  'dropCallback',
];

test('desktop exposes only its own calls, even with legacy plugin flags and paths', async () => {
  const { pluginHandlers, checkPluginSafeMode } = await loadModule(
    '../src/desktop.ts',
    {
      process: { platform: 'linux', argv: [], resourcesPath: '/app' },
      BUILD_CONFIG: { enablePlugins: true, enablePluginNode: true },
    },
    {
      electron: { app: { isPackaged: true } },
      'node:child_process': {
        spawnSync(path) {
          assert.equal(path, '/app/plugin-shift');
          return { status: 0, stdout: 'shift' };
        },
      },
    }
  );
  assert.deepEqual(Object.keys(pluginHandlers), calls);
  const { pluginPreload } = await loadModule('../src/preload.ts');
  const claim = pluginPreload(
    {
      ...pluginHandlers,
      install() {
        assert.fail();
      },
      list() {
        assert.fail();
      },
    },
    'affine-test'
  );
  const api = claim();
  assert.deepEqual(Object.keys(api), ['scheme', ...calls]);
  assert.equal(api.scheme, 'affine-test');
  assert.equal(claim(), undefined);
  assert.equal(await api.safeMode(), false);
  checkPluginSafeMode();
  assert.equal(await api.safeMode(), true);
});

async function profile(t, platform = 'linux') {
  const userData = await mkdtemp(join(tmpdir(), 'plugin-secrets-'));
  t.after(() => rm(userData, { recursive: true }));
  const keyring = { available: true, backend: 'gnome_libsecret', id: 'one' };
  const safeStorage = {
    isEncryptionAvailable: () => keyring.available,
    getSelectedStorageBackend: () => keyring.backend,
    encryptString: value =>
      Buffer.from([keyring.id, value].join('|')).map(byte => byte ^ 1),
    decryptString(data) {
      const [owner, value] = String(data.map(byte => byte ^ 1)).split('|');
      if (owner !== keyring.id) {
        throw new Error('Wrong key');
      }
      return value;
    },
  };
  return {
    keyring,
    file: join(userData, 'plugin-secrets.json'),
    async start() {
      const { pluginHandlers } = await loadModule(
        '../src/desktop.ts',
        { process: { platform, argv: [] } },
        { electron: { app: { getPath: () => userData }, safeStorage } }
      );
      return request => pluginHandlers.secrets({}, request);
    },
  };
}

const owner = { plugin: 'org.example.test', account: 'alice' };
const secret = 'not-a-real-token';

test('desktop encrypts secrets on disk and keeps them after a restart', async t => {
  const device = await profile(t);
  const send = await device.start();
  // Writes at the same time must not lose one another.
  const results = await Promise.all(
    ['a', 'b', 'c'].map(key =>
      send({ type: 'set', ...owner, key, value: secret + key })
    )
  );
  assert(results.every(({ ok }) => ok));
  assert(!(await readFile(device.file, 'utf8')).includes(secret));
  if (process.platform !== 'win32') {
    assert.equal((await stat(device.file)).mode & 0o777, 0o600);
  }
  const again = await device.start();
  assert.deepEqual(await again({ type: 'get', ...owner, key: 'b' }), {
    ok: true,
    value: secret + 'b',
  });
  const bob = { ...owner, account: 'bob' };
  assert.deepEqual(await again({ type: 'keys', ...bob }), {
    ok: true,
    keys: [],
  });
  await again({ type: 'set', ...bob, key: 'a', value: secret });
  await again({ type: 'clear', plugin: owner.plugin, account: 'alice' });
  assert.deepEqual((await again({ type: 'keys', ...owner })).keys, []);
  assert.deepEqual((await again({ type: 'keys', ...bob })).keys, ['a']);
  await again({ type: 'clear', plugin: owner.plugin });
  assert.equal(await readFile(device.file, 'utf8'), '{}');
});

test('desktop never stores a secret without a real key store', async t => {
  const device = await profile(t);
  const send = await device.start();
  const encrypted = async () => (await send({ type: 'encrypted' })).encrypted;
  assert.equal(await encrypted(), true);
  await send({ type: 'set', ...owner, key: 'a', value: secret });
  device.keyring.backend = 'basic_text';
  assert.equal(await encrypted(), false);
  device.keyring.available = false;
  assert.equal(await encrypted(), false);
  const set = { type: 'set', ...owner, key: 'b', value: secret };
  assert.deepEqual(await send(set), { ok: false, code: 'unavailable' });
  // Removal must work without the key.
  assert.deepEqual(await send({ type: 'delete', ...owner, key: 'a' }), {
    ok: true,
  });
  assert.equal(await readFile(device.file, 'utf8'), '{}');
});

test('desktop treats values of another key or a damaged file as missing', async t => {
  const device = await profile(t, 'darwin');
  const send = await device.start();
  await send({ type: 'set', ...owner, key: 'a', value: secret });
  device.keyring.id = 'two';
  const { ok, value } = await send({ type: 'get', ...owner, key: 'a' });
  assert.deepEqual([ok, value], [true, undefined]);
  await writeFile(device.file, '{"a": ');
  const again = await device.start();
  assert.deepEqual((await again({ type: 'keys', ...owner })).keys, []);
  await again({ type: 'set', ...owner, key: 'a', value: secret });
  assert.equal(
    (await again({ type: 'get', ...owner, key: 'a' })).value,
    secret
  );
});

test('the main process tells the next start which pages crashed', async t => {
  const userData = await mkdtemp(join(tmpdir(), 'plugin-crashes-'));
  t.after(() => rm(userData, { recursive: true }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Each start of the app loads the module again and reads what is saved.
  const start = async () => {
    const app = Object.assign(new EventEmitter(), { getPath: () => userData });
    const { saveStorage, watchPageCrashes } = await loadModule(
      '../src/desktop-crashes.ts',
      { setTimeout },
      { electron: { app } }
    );
    return { app, watch: watchPageCrashes, saveStorage };
  };
  const { app, watch } = await start();
  const tab = new EventEmitter();
  const gone = (contents, reason) =>
    contents.emit('render-process-gone', {}, { reason });
  assert.deepEqual(watch(tab, 'one'), {});
  gone(tab, 'crashed');
  assert.deepEqual(watch(tab, 'two'), { one: 'crashed' });
  gone(tab, 'oom');
  assert.deepEqual(watch(tab, 'three'), { one: 'crashed', two: 'crashed' });
  // The tab was closed.
  gone(tab, 'clean-exit');
  const other = new EventEmitter();
  watch(other, 'four');
  // Something ended the page. It says so only if the app lives on.
  gone(other, 'killed');
  assert.equal((await start()).watch(new EventEmitter(), 'x').four, undefined);
  t.mock.timers.tick(2000);
  assert.equal((await start()).watch(new EventEmitter(), 'x').four, 'killed');
  watch(tab, 'five');
  gone(tab, 'killed');
  app.emit('before-quit');
  t.mock.timers.tick(2000);
  const saved = (await start()).watch(new EventEmitter(), 'x');
  assert.deepEqual(Object.keys(saved), ['one', 'two', 'four']);
  // It does not grow without end.
  for (let index = 0; index < 30; index++) {
    watch(tab, `many${index}`);
    gone(tab, 'crashed');
  }
  const last = Object.keys((await start()).watch(new EventEmitter(), 'x'));
  assert.equal(last.length, 20);
  assert.equal(last.at(-1), 'many29');
  // What the page knows about its start is on the disk soon after a change.
  const { saveStorage } = await start();
  let writes = 0;
  const session = { flushStorageData: () => writes++ };
  for (let round = 1; round <= 2; round++) {
    saveStorage({ session });
    saveStorage({ session });
    t.mock.timers.tick(100);
    assert.equal(writes, round);
  }
});
