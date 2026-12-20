import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { IDBFactory } from 'fake-indexeddb';

import { createHost, fixture, memory } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const server = 'https://market.example.test';
const root = server + '/web/plugins/';
const app = 'https://app.example.test';
const renderer = 'dist/renderer.js';
const metadata = 'affine-plugin.json';
const id = 'org.example.shared';
const local = 'org.example.local';
const manifest = {
  id,
  name: 'Shared plugin',
  tier: 'stable',
  version: '1.0.0',
  apiVersion: '^1',
  platforms: ['web', 'mobile', 'android', 'desktop'],
  main: renderer,
};
const sha = value => createHash('sha256').update(value).digest('hex');
const files = {
  [metadata]: sha(JSON.stringify(manifest)),
  [renderer]: sha('export {}'),
};

async function setup(platform) {
  let account = 'alice';
  let changeAccount = false;
  const requests = [];
  const localStorage = memory();
  const desktop = {
    list: async () => [
      { id: local, manifest: { ...manifest, id: local }, enabled: false },
    ],
  };
  const api = await loadModule(
    '../src/startup.ts',
    {
      BUILD_CONFIG: { debug: false },
      location: { href: app + '/' },
      localStorage,
      indexedDB: new IDBFactory(),
      fetch: async (url, options) => {
        if (url === '/api/auth/session') {
          return Response.json({ user: { id: account } });
        }
        if (url.startsWith(app)) {
          return Response.json([]);
        }
        assert.equal(options.credentials, 'omit');
        assert.equal(options.redirect, 'error');
        requests.push(url);
        if (changeAccount) {
          account = 'bob';
        }
        if (url === root + 'index.json') {
          return Response.json([
            ...(platform === 'desktop' ? [{ id: local, files }] : []),
            { id, files },
          ]);
        }
        assert.equal(url, root + id + '/' + metadata);
        return new Response(JSON.stringify(manifest));
      },
    },
    {
      './desktop-bridge': { desktop: () => desktop, nodePorts: new WeakMap() },
    }
  );
  const storage = api.accountStorage();
  const errors = [];
  return {
    ...api,
    storage,
    requests,
    errors,
    localStorage,
    load: () => api.discoverSources(platform, storage, errors),
    switchAccount: () => {
      account = 'bob';
    },
    switchDuringFetch: () => {
      changeAccount = true;
    },
  };
}

test('one HTTPS catalog address identifies the same directory on every platform', async () => {
  const { catalogRoot } = await setup('web');
  assert.equal(catalogRoot(server), server + '/plugins/');
  assert.equal(catalogRoot(server + '/'), server + '/plugins/');
  for (const url of [root, root + 'index.json', root.slice(0, -1)]) {
    assert.equal(catalogRoot(url), root);
  }
  for (const url of [
    'http://example.test',
    'https://a:b@example.test',
    'file:///tmp',
    root + '?token=private',
    root + '#fragment',
    'https:host',
    'https://',
    'https://example.test\\other',
  ]) {
    assert.equal(catalogRoot(url), undefined, url);
  }
});

for (const platform of ['web', 'mobile', 'android', 'desktop']) {
  test(`${platform}: same catalog selection, approval, removal and reinstall`, async () => {
    const api = await setup(platform);
    const { server: setting } = await api.load();
    await setting.save(root);
    const discover = async () => {
      const { sources, server } = await api.load();
      assert.deepEqual(api.errors, []);
      if (platform === 'desktop') {
        assert.equal(sources[0].base, `affine-plugin://${local}/`);
        assert.equal(sources[0].enabled, false);
        assert.equal(sources.length, server.value ? 2 : 1);
      }
      return sources.find(source => source.manifest.id === id);
    };
    const source = await discover();
    assert.equal(source.enabled, false);
    assert.equal(source.base, root + id + '/');
    assert.match(source.approval, /^sha256:/);
    assert.deepEqual(api.requests, [
      root + 'index.json',
      source.base + metadata,
    ]);
    api.setSourceEnabled(api.storage, id, true, source);
    const approved = await discover();
    assert.equal(approved.enabled, true);
    const host = createHost({
      platform,
      storage: api.storage,
      setEnabled: async (key, enabled, entry) =>
        api.setSourceEnabled(api.storage, key, enabled, entry),
    });
    await host.load([{ ...approved, load: async () => ({}) }]);
    api.storage.setItem(`plugin:${id}:device`, '{}');
    await host.removeCatalogPlugin(id);
    assert.equal(api.storage.getItem(`plugin:${id}:device`), null);
    const removed = await discover();
    assert.equal(removed.enabled, false);
    assert.equal(removed.removed, true);
    api.setSourceEnabled(api.storage, id, true, removed);
    assert.equal((await discover()).enabled, true);
    await setting.save('');
    assert.equal(await discover(), undefined);
  });
}

test('a web account cannot select another account’s server or save through stale settings', async () => {
  const fixture = await setup('web');
  const { server } = await fixture.load();
  await server.save(root);
  fixture.switchAccount();
  assert.equal((await fixture.load()).server.value, '');
  assert.deepEqual(fixture.requests, []);
  await assert.rejects(server.save(''), /session/i);
});

test('a session change during a remote catalog read defers all execution', async () => {
  const fixture = await setup('mobile');
  const { server } = await fixture.load();
  await server.save(root);
  fixture.switchDuringFetch();
  const result = await fixture.load();
  assert.deepEqual(result.sources, []);
  assert.equal(result.server, undefined);
  assert.match(fixture.errors.join(' '), /session/i);
});

test('removing a catalog dependency stops dependents first and preserves unrelated installations', async () => {
  const storage = memory();
  const stopped = [];
  const host = createHost({
    storage,
    setEnabled: async key => {
      stopped.push(key);
    },
  });
  const dependent = 'org.example.dependent';
  const source = { ...fixture(id), approval: 'sha256:example' };
  await host.load([
    source,
    fixture(dependent, { dependencies: { [id]: '^1' } }),
    fixture(local),
  ]);
  await assert.rejects(host.removeCatalogPlugin(local), /Only catalog/);
  assert.deepEqual(stopped, []);
  await host.removeCatalogPlugin(id);
  assert.deepEqual(stopped, [dependent, id]);
  assert.equal(host.entries.get(dependent).status, 'disabled');
  assert.equal(host.entries.get(local).status, 'configured');
  assert.equal(source.removed, true);
  await host.enable(id, true);
  assert.equal(source.removed, false);
  assert.equal(host.entries.get(dependent).status, 'disabled');
});
