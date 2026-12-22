import assert from 'node:assert/strict';
import { test } from 'node:test';

import { IDBFactory } from 'fake-indexeddb';

import { catalogEntry } from './catalog-fixture.mjs';
import {
  createHost,
  dependencyId,
  fixture,
  id,
  memory,
} from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const root = 'https://updates.test/web/plugins/';

test('a rollback cannot break enabled dependents or require an unapproved dependency', async () => {
  const runtime = createHost();
  await runtime.load([
    fixture(id, { dependencies: { [dependencyId]: '^1' } }),
    fixture(dependencyId),
  ]);
  await runtime.start();
  const { source, manifest } = runtime.entries.get(dependencyId);
  source.alternate = {
    manifest: { ...manifest, version: '0.8.0' },
    apply: () => assert.fail('must not change approval'),
  };
  await assert.rejects(runtime.changeRevision(dependencyId), /org.example/);
  source.alternate.manifest = {
    ...manifest,
    dependencies: { 'org.example.missing': '*' },
  };
  await assert.rejects(runtime.changeRevision(dependencyId), /org.example/);
});
const build = version => ({
  'affine-plugin.json': JSON.stringify({
    id,
    version,
    name: 'Test',
    sdkVersion: '1.0.0',
    tier: 'stable',
    platforms: ['web'],
    main: 'dist/renderer.js',
    changelog: `Changes in ${version}`,
  }),
  'dist/renderer.js': `export const version = '${version}'`,
});

test('updates require approval; rollback verifies old bytes and respects withdrawal, sessions and removal', async () => {
  let version = '1.0.0';
  let user = 'alice';
  const indexedDB = new IDBFactory();
  const localStorage = memory();
  const requests = [];
  const api = await loadModule('../src/startup.ts', {
    indexedDB,
    localStorage,
    fetch: async url => {
      if (url === '/api/auth/session') {
        return Response.json({ user: { id: user } });
      }
      requests.push(url);
      if (url === root + 'index.json') {
        return Response.json(version ? [catalogEntry(id, build(version))] : []);
      }
      const file = new URL(url).pathname.split(`${id}/`)[1];
      return new Response(build(version)[file]);
    },
  });
  const storage = api.accountStorage();
  const load = async () =>
    (await api.discoverSources('web', storage, [])).sources[0];
  storage.setAccount(user);
  storage.setItem(api.trustedServerKey, root);
  const old = await load();
  api.setSourceEnabled(storage, id, true, old);
  await old.verifyFiles();
  version = '1.1.0';
  const next = await load();
  assert.equal(next.updateFrom, '1.0.0');
  assert.equal(next.enabled, false);
  assert.equal(next.manifest.changelog, 'Changes in 1.1.0');
  assert.equal(requests.filter(url => url.includes('renderer.js')).length, 1);
  await next.verifyFiles();
  api.setSourceEnabled(storage, id, true, next);
  const updated = await load();
  assert.equal(updated.enabled, true);
  assert.equal(updated.alternate.action, 'Roll back');
  user = 'bob';
  await assert.rejects(updated.alternate.apply(), /Session changed/);
  user = 'alice';
  await updated.alternate.apply();
  const pinned = await load();
  assert.equal(pinned.approval, old.approval);
  assert.equal(pinned.enabled, true);
  assert.equal(pinned.alternate.action, 'Update');
  assert.equal(requests.filter(url => url.includes('renderer.js')).length, 2);
  version = '';
  assert.equal(await load(), undefined);
  version = '1.2.0';
  const changed = await load();
  assert.equal(changed.enabled, false);
  assert.equal(changed.manifest.version, version);
  storage.setItem(`enabled:${id}`, `removed:${old.base}`);
  assert.equal((await load()).alternate, undefined);
  await assert.rejects(pinned.alternate.apply(), /approval changed/);
});
