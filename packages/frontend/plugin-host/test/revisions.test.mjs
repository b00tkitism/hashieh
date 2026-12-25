import assert from 'node:assert/strict';
import { test } from 'node:test';

import { IDBFactory } from 'fake-indexeddb';

import { catalogEntry } from './catalog-fixture.mjs';
import { createDevice } from './device-fixture.mjs';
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
  const before = Date.now();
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
  const { approvedAt } = updated.alternate;
  assert(approvedAt >= before && approvedAt <= Date.now());
  user = 'bob';
  await assert.rejects(updated.alternate.apply(), /Session changed/);
  user = 'alice';
  await updated.alternate.apply();
  const pinned = await load();
  assert.equal(pinned.approval, old.approval);
  assert.equal(pinned.enabled, true);
  assert.equal(pinned.alternate.action, 'Update');
  // To go back does not change when it was installed, and only two are kept.
  const times = () => JSON.parse(storage.getItem(`approved-at:${id}`));
  assert.equal(times()[old.approval], approvedAt);
  assert.equal(Object.keys(times()).length, 2);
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

test('going back to a version from an unknown time does not make it a new one', async () => {
  const device = createDevice(root);
  device.publish(id, '1.0.0');
  await (await device.start()).host.enable(id, true);
  const { localStorage } = device.globals;
  const key = Array.from({ length: localStorage.length }, (_, index) =>
    localStorage.key(index)
  ).find(key => key.endsWith(`approved-at:${id}`));
  // As on a device where it was installed before the host noted the time.
  localStorage.removeItem(key);
  device.publish(id, '1.1.0');
  const entry = async () => (await device.start()).host.entries.get(id);
  await (await device.start()).host.enable(id, true);
  const updated = await entry();
  assert.equal(updated.source.alternate.action, 'Roll back');
  const old = updated.source.alternate.approval;
  await updated.source.alternate.apply();
  const pinned = await entry();
  assert.equal(pinned.manifest.version, '1.0.0');
  assert.equal(pinned.source.approval, old);
  assert.equal(old in JSON.parse(localStorage.getItem(key)), false);
});

test('an installed revision keeps running while the new manifest cannot be read', async () => {
  const device = createDevice(root);
  device.publish(id, '1.0.0');
  await device.start();
  device.approve(id, '1.0.0');
  assert.equal(
    (await device.start()).host.entries.get(id).status,
    'configured'
  );
  device.publish(id, '1.1.0');
  const approved = device.approved(id);
  for (const respond of [
    () => new Response(null, { status: 503 }),
    () => {
      throw new TypeError('Failed to fetch');
    },
    // The new index is out, but a CDN still has the old files.
    () => new Response('{}'),
  ]) {
    device.respond = url =>
      url.includes('affine-plugin.json') ? respond() : null;
    const { host, errors } = await device.start();
    const entry = host.entries.get(id);
    assert.equal(entry.manifest.version, '1.0.0');
    assert.equal(entry.status, 'configured');
    assert.equal(entry.source.installed, true);
    assert.equal(errors.length, 1);
    assert.equal(device.approved(id), approved);
  }
  // The user can still turn that revision off.
  const { host } = await device.start();
  await host.enable(id, false);
  const disabled = await device.start();
  assert.equal(disabled.host.entries.get(id).status, 'disabled');
  assert.equal(disabled.host.entries.get(id).source.installed, true);
  await disabled.host.enable(id, true);
  // The next start that can read it offers the update again.
  device.respond = null;
  const { source, manifest } = (await device.start()).host.entries.get(id);
  assert.equal(manifest.version, '1.1.0');
  assert.equal(source.updateFrom, '1.0.0');
  assert.equal(source.enabled, false);
});

test('an unreadable revision brings back neither withdrawn nor unapproved plugins', async () => {
  const device = createDevice(root);
  device.publish(id, '1.0.0');
  await device.start();
  device.respond = url =>
    url.includes('affine-plugin.json') && url.includes('sha256')
      ? new Response(null, { status: 503 })
      : null;
  await device.forget(key => key.includes('affine-plugin.json'));
  // Listed, but the user never approved any revision.
  assert.equal((await device.start()).host.entries.size, 0);
  device.respond = null;
  device.approve(id, '1.0.0');
  await device.start();
  device.respond = url =>
    url.endsWith('index.json') ? Response.json([]) : null;
  assert.equal((await device.start()).host.entries.size, 0);
});
