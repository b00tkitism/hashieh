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
  sdkVersion: '1.0.0',
  platforms: ['web', 'mobile', 'android', 'desktop'],
  main: renderer,
};
const sha = value => createHash('sha256').update(value).digest('hex');
const files = {
  [metadata]: sha(JSON.stringify(manifest)),
  [renderer]: sha('export {}'),
};
const asset = file => `${root}${id}/${file}?sha256=${files[file]}`;

async function setup(platform, onRenderer) {
  let account = 'alice';
  let changeAccount = false;
  const requests = [];
  const localStorage = memory();
  const api = await loadModule('../src/startup.ts', {
    BUILD_CONFIG: { debug: true },
    location: { href: 'http://localhost/?plugins=dev' },
    localStorage,
    indexedDB: new IDBFactory(),
    fetch: async (url, options) => {
      if (url === '/api/auth/session') {
        return Response.json({ user: { id: account } });
      }
      requests.push(url);
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      if (changeAccount) {
        account = 'bob';
      }
      if (url === root + 'index.json') {
        return Response.json([{ id, files, enabled: true, bundled: true }]);
      }
      if (url === asset(renderer) && onRenderer) {
        onRenderer();
        return new Response('export {}');
      }
      assert.equal(url, asset(metadata));
      return new Response(JSON.stringify(manifest));
    },
  });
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

for (const platform of ['web', 'mobile', 'android', 'ios', 'desktop']) {
  test(`${platform}: no catalog requests or installations without a selected server`, async () => {
    const api = await setup(platform);
    for (const address of [
      '',
      'file:///plugins/',
      'http://localhost/plugins/',
      'affine-plugin://org.example.local/',
    ]) {
      for (const prefix of ['', 'extensions:alice:']) {
        api.localStorage.setItem(prefix + api.trustedServerKey, address);
        api.localStorage.setItem(prefix + 'enabled:' + id, 'true');
      }
      const { sources } = await api.load();
      assert.deepEqual(sources, []);
      assert.deepEqual(api.requests, []);
    }
  });
  test(`${platform}: same catalog selection, approval, removal and reinstall`, async () => {
    const api = await setup(platform);
    const { server: setting } = await api.load();
    await setting.save(root);
    const discover = async () => {
      const { sources, server } = await api.load();
      assert.deepEqual(api.errors, []);
      assert.equal(sources.length, server.value ? 1 : 0);
      return sources.find(source => source.manifest.id === id);
    };
    const source = await discover();
    assert.equal(source.enabled, false);
    assert.equal(source.installed, false);
    assert.equal(source.base, root + id + '/');
    assert.match(source.approval, /^sha256:/);
    assert.deepEqual(api.requests, [root + 'index.json', asset(metadata)]);
    api.setSourceEnabled(api.storage, id, true, source);
    const approved = await discover();
    assert.equal(approved.enabled, true);
    assert.equal(approved.installed, true);
    api.setSourceEnabled(api.storage, id, false, approved);
    const disabled = await discover();
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.installed, true);
    api.setSourceEnabled(api.storage, id, true, disabled);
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
    assert.equal(removed.installed, false);
    assert.equal(removed.removed, true);
    api.setSourceEnabled(api.storage, id, true, removed);
    assert.equal((await discover()).enabled, true);
    await setting.save('');
    assert.equal(await discover(), undefined);
  });
}

test('a disabled installation does not carry over to another HTTPS server', async () => {
  const api = await setup('web');
  const { server } = await api.load();
  await server.save(root);
  api.storage.setItem(`enabled:${id}`, `disabled:${app}/plugins/${id}/`);
  const {
    sources: [source],
  } = await api.load();
  assert.equal(source.enabled, false);
  assert.equal(source.installed, false);
});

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

test('another settings window cannot overwrite a more recent server choice', async () => {
  const api = await setup('web');
  const first = await api.load();
  const stale = await api.load();
  await first.server.save(root);
  await assert.rejects(stale.server.save(''), /Catalog changed/);
  assert.equal((await api.load()).server.value, root);
});

test('disconnecting while a catalog is loading invalidates its pending results', async () => {
  const api = await setup('desktop');
  const { server } = await api.load();
  await server.save(root);
  const pending = api.load();
  await server.save('');
  assert.deepEqual((await pending).sources, []);
  assert.match(api.errors.join(' '), /catalog changed/);
});

for (const platform of ['desktop', 'web']) {
  test(`${platform}: a stale settings tab cannot approve code after a catalog or session change`, async () => {
    const api = await setup(platform);
    await (await api.load()).server.save(root);
    const { sources, server } = await api.load();
    const host = createHost({
      platform,
      storage: api.storage,
      setEnabled: async (key, enabled, entry) =>
        api.setSourceEnabled(api.storage, key, enabled, entry),
    });
    host.server = server;
    await host.load(sources);
    if (platform === 'desktop') {
      await server.save('');
    } else {
      api.switchAccount();
    }
    await assert.rejects(host.enable(id, true), /changed/i);
    assert.equal(api.storage.getItem(`enabled:${id}`), null);
    assert.equal(sources[0].installed, false);
    assert.equal(api.requests.length, 2);
  });
}

test('revoking approval during download stops import of the verified renderer', async () => {
  const api = await setup('android', () =>
    api.storage.removeItem(`enabled:${id}`)
  );
  await (await api.load()).server.save(root);
  const {
    sources: [source],
  } = await api.load();
  api.setSourceEnabled(api.storage, id, true, source);
  const { signal } = new AbortController();
  await source.prepare(signal);
  await assert.rejects(source.load(signal), /approval changed/i);
  assert.equal(api.requests.at(-1), asset(renderer));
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
  await host.load([
    { ...fixture('org.example.available'), installed: false, enabled: false },
  ]);
  await assert.rejects(
    host.removeCatalogPlugin('org.example.available'),
    /not installed/
  );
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
