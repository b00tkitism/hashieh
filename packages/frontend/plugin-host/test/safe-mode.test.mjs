import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Window } from 'happy-dom';

import { createDevice } from './device-fixture.mjs';
import { createHost, dependencyId, fixture, id } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const root = 'https://safe.test/plugins/';

/** Start the device's app with plugins off, as runtime.tsx does. */
async function startSafely(device) {
  const api = await loadModule('../src/startup.ts', device.globals);
  const { Host } = await loadModule('../src/host.ts', device.globals);
  const storage = api.accountStorage();
  const host = new Host({
    managementOnly: true,
    version: '0.27.5',
    platform: 'web',
    modules: {},
    storage,
    setEnabled: async (...args) => api.setSourceEnabled(storage, ...args),
  });
  const found = await api.discoverSources('web', storage, host.errors, {
    saved: true,
  });
  host.account = found.account;
  host.server = found.server;
  await host.load(found.sources);
  await host.start();
  return { host, storage };
}

async function installed(...ids) {
  const device = createDevice(root);
  for (const key of ids) {
    device.publish(key, '1.0.0');
    device.approve(key, '1.0.0');
  }
  await device.start();
  device.requests.length = 0;
  return device;
}

test('safe mode lists the installed plugins without loading any of their code', async () => {
  const device = await installed(id, dependencyId);
  // Not even the catalog is needed, which may be what is broken.
  device.respond = () => new Response(null, { status: 503 });
  const { host } = await startSafely(device);
  assert.deepEqual(device.requests, []);
  assert.deepEqual([...host.entries.keys()].sort(), [dependencyId, id].sort());
  for (const entry of host.entries.values()) {
    assert.equal(entry.status, 'discovered');
    assert.equal(entry.plugin, undefined);
    assert.equal(host.isOn(entry), true);
  }
  await host.fire('onStartup');
  await assert.rejects(host.activate(id), { code: 'unavailable' });
});

test('a plugin disabled in safe mode is the only one that stays off afterwards', async () => {
  const device = await installed(id, dependencyId);
  const { host } = await startSafely(device);
  await host.enable(id, false);
  assert.equal(host.isOn(host.entries.get(id)), false);
  const { host: normal } = await device.start();
  assert.equal(normal.entries.get(id).status, 'disabled');
  assert.equal(normal.entries.get(dependencyId).status, 'configured');
  const again = await startSafely(device);
  await again.host.enable(id, true);
  assert.equal(again.host.entries.get(id).plugin, undefined);
  const { host: restored } = await device.start();
  assert.equal(restored.entries.get(id).status, 'configured');
});

test('safe mode resets the record of a plugin that the host switched off', async () => {
  const device = await installed(id);
  const key = `extensions:alice:plugin:${id}:failures`;
  device.globals.localStorage.setItem(key, '3');
  const { host } = await startSafely(device);
  const entry = host.entries.get(id);
  assert.equal(entry.status, 'disabled');
  assert.match(entry.reason, /failed starts/);
  await host.enable(id, true);
  const { host: normal } = await device.start();
  assert.equal(normal.entries.get(id).status, 'configured');
});

test('safe mode can leave the catalog', async () => {
  const device = await installed(id);
  const { host } = await startSafely(device);
  await host.server.save('');
  const { getItem } = device.globals.localStorage;
  assert.equal(getItem('extensions:alice:affine:trusted-plugin-server'), null);
});

test('disabling a provider in safe mode takes its dependents along', async () => {
  const saved = [];
  const load = () => assert.fail('Code was loaded');
  const host = createHost({
    managementOnly: true,
    setEnabled: async (key, enabled) => saved.push([key, enabled]),
  });
  await host.load([
    { ...fixture(id, { dependencies: { [dependencyId]: '^1' } }), load },
    { ...fixture(dependencyId), load },
  ]);
  assert.deepEqual(
    host.dependents(dependencyId).map(({ manifest }) => manifest.id),
    [id]
  );
  await host.enable(dependencyId, false);
  assert.deepEqual(saved, [
    [id, false],
    [dependencyId, false],
  ]);
  await assert.rejects(host.enable(id, true), /Enable/);
  await host.enable(dependencyId, true);
  await host.enable(id, true);
  assert.equal(host.isOn(host.entries.get(id)), true);
});

test('safe mode ends for this page when the user restarts with plugins', async () => {
  const values = new Map();
  const replaced = [];
  const location = {
    href: 'https://app.test/workspace/a?plugins=off&x=1',
    search: '?plugins=off&x=1',
    replace: url => replaced.push(String(url)),
    reload: () => replaced.push('reload'),
  };
  const { isSafeMode, restartWithPlugins } = await loadModule(
    '../src/startup.ts',
    {
      location,
      window: new EventTarget(),
      sessionStorage: {
        getItem: key => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, value),
      },
    }
  );
  assert.equal(await isSafeMode(), true);
  restartWithPlugins();
  assert.deepEqual(replaced, ['https://app.test/workspace/a?x=1']);
  // The address wins, because the user asks for it each time.
  assert.equal(await isSafeMode(), true);
  location.search = '';
  location.href = 'https://app.test/';
  // Desktop keeps the launch flag until the app is closed.
  assert.equal(await isSafeMode({ safeMode: async () => true }), false);
  values.clear();
  assert.equal(await isSafeMode({ safeMode: async () => true }), true);
  restartWithPlugins();
  assert.equal(replaced.at(-1), 'reload');
});

/**
 * The real start and settings of the app. Everything else that they import is
 * a stand-in, because safe mode must not need it.
 */
async function openSettings(device, globals) {
  const used =
    /^\.\/(cross-window|errors|host|plugin|plugin-settings|runtime|safe-mode|settings-style|startup)$/;
  const plugin = {
    name: 'stand-ins',
    setup(build) {
      build.onResolve({ filter: /./ }, ({ path, importer }) => {
        const entry = /\/(runtime|plugin-settings|safe-mode)\.tsx$/;
        return entry.test(importer) &&
          !used.test(path) &&
          !path.startsWith('react')
          ? { path, namespace: 'stand-in' }
          : undefined;
      });
      build.onLoad({ filter: /./, namespace: 'stand-in' }, ({ path }) => ({
        contents: path.endsWith('package.json')
          ? `exports.version = '0.27.5'`
          : `const any = new Proxy(function () {}, {
              get: (target, key) =>
                key === 'then' || typeof key === 'symbol' ? undefined
                : key === 'useI18n' ? () => t
                : any,
              apply: () => any,
              construct: () => any,
            });
            const t = new Proxy({}, { get: (_, key) => () => key });
            // Imports are read from a copy with the same prototype.
            module.exports = Object.create(any);`,
      }));
    },
  };
  const React = await import('react');
  const { bootPluginHost, PluginSettings } = await loadModule(
    '../src/runtime.tsx',
    { ...device.globals, ...globals, React },
    { react: React },
    {
      entryPoints: undefined,
      stdin: {
        contents: `export { bootPluginHost } from './runtime';
          export { PluginSettings } from './plugin-settings';`,
        resolveDir: fileURLToPath(new URL('../src', import.meta.url)),
        loader: 'ts',
      },
      plugins: [plugin],
    }
  );
  await bootPluginHost('web');
  return { React, PluginSettings };
}

test('the settings of a start with ?plugins=off can switch one plugin off', async t => {
  const device = await installed(id, dependencyId);
  const window = new Window({ url: 'https://app.test/?plugins=off' });
  const { document } = window;
  // An open channel would keep this process running after the last test.
  const channels = new Set();
  const globals = {
    window,
    document,
    BroadcastChannel: class extends BroadcastChannel {
      constructor(name) {
        super(name);
        channels.add(this);
      }
    },
    BUILD_CONFIG: { enablePlugins: true },
    location: window.location,
    sessionStorage: window.sessionStorage,
    confirm: () => true,
  };
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, {
    window,
    document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const restore = () => Object.assign(globalThis, previous);
  t.after(() => {
    restore();
    channels.forEach(channel => channel.close());
    window.close();
  });
  const { createRoot } = await import('react-dom/client');
  const { React, PluginSettings } = await openSettings(device, globals);
  const element = document.createElement('div');
  const root = createRoot(element);
  const { act, createElement } = React;
  await act(async () => root.render(createElement(PluginSettings)));
  const settle = () =>
    act(() => new Promise(resolve => setTimeout(resolve, 100)));
  await settle();
  const row = key => element.querySelector(`[data-plugin="${key}"]`);
  assert.equal(row(id).dataset.enabled, 'true');
  assert.equal(row(dependencyId).dataset.enabled, 'true');
  assert.deepEqual(device.requests, []);
  await act(async () => row(id).querySelector('.ext-switch').click());
  await settle();
  assert.equal(row(id).dataset.enabled, 'false');
  await act(async () => root.unmount());
  restore();
  const { host } = await device.start();
  assert.equal(host.entries.get(id).status, 'disabled');
  assert.equal(host.entries.get(dependencyId).status, 'configured');
});
