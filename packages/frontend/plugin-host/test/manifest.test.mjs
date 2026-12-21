import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHost, dependencyId, fixture, id } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

test('only the exact SDK contract is loadable and old entries never import', async () => {
  const { manifest } = await loadModule('../src/manifest.ts');
  const input = fixture(id).manifest;
  assert.equal(manifest.parse(input).sdkVersion, '1.0.0');
  for (const fields of [
    { sdkVersion: undefined, apiVersion: '1.0.0' },
    { sdkVersion: undefined, apiVersion: '^1.4.0' },
    { sdkVersion: '^1.0.0' },
    { apiVersion: '^1' },
    { node: 'dist/node.js' },
    { capabilities: ['node'] },
  ]) {
    assert(!manifest.safeParse({ ...input, ...fields }).success);
  }
  const runtime = createHost();
  let imported = false;
  await runtime.load([
    {
      ...fixture(id, { sdkVersion: '1.4.0' }),
      load: async () => {
        imported = true;
        return {};
      },
    },
  ]);
  assert(!imported);
  assert.match(runtime.entries.get(id).reason, /Requires SDK 1.4.0/);
});

test('invalid manifests, incompatible plugins, cycles and missing versions are isolated before import', async () => {
  const runtime = createHost();
  let loaded = 0;
  const input = [
    fixture('invalid'),
    fixture(id, { dependencies: { [dependencyId]: '^1' } }),
    fixture(dependencyId, { dependencies: { [id]: '*' } }),
    fixture('a.missing', { dependencies: { 'b.c': '^2' } }),
    fixture('b.c', { sdkVersion: '2.0.0' }),
    fixture('a.desktop', { platforms: ['desktop'] }),
    fixture('a.internal', { tier: 'internals' }),
    fixture('a.bad', { main: '../renderer.js' }),
    fixture('org.good'),
  ];
  await runtime.load(
    input.map(f => ({
      ...f,
      load: async () => {
        loaded++;
        return {};
      },
    }))
  );
  assert.equal(loaded, 1);
  assert.equal(runtime.errors.length, 3);
  assert.match(runtime.entries.get(id).reason, /cycle/);
  assert.match(runtime.entries.get('a.missing').reason, /Requires/);
});

test('catalog eligibility tracks enabled dependencies before approval and is checked again on enable', async () => {
  const saved = [];
  const runtime = createHost({
    setEnabled: async (id, enabled) => {
      saved.push([id, enabled]);
    },
  });
  let imports = 0;
  await runtime.load(
    [
      fixture(id, { dependencies: { [dependencyId]: '^1' } }),
      fixture(dependencyId),
      fixture('a.desktop', { platforms: ['desktop'] }),
      fixture('a.child', { dependencies: { 'a.desktop': '^1' } }),
      fixture('a.old', { sdkVersion: '2.0.0' }),
      fixture('a.future', { engines: { affine: '>=1' } }),
      fixture('a.missing', { dependencies: { 'a.absent': '*' } }),
    ].map(source => ({
      ...source,
      enabled: false,
      approval: 'sha256:example',
      load: async () => {
        imports++;
        return {};
      },
    }))
  );
  const issues = runtime.enableIssues();
  assert.equal(issues.has(dependencyId), false);
  assert.match(issues.get(id), /org.example.dependency/);
  assert.match(issues.get('a.desktop'), /Unsupported platform: web/);
  assert.match(issues.get('a.child'), /a.desktop.*Unsupported platform/);
  assert.match(issues.get('a.old'), /Requires SDK 2.0.0/);
  assert.match(issues.get('a.future'), /Requires AFFiNE/);
  assert.match(issues.get('a.missing'), /a.absent/);
  for (const [key, reason] of issues) {
    await assert.rejects(runtime.enable(key, true), { message: reason });
  }
  assert.deepEqual(saved, []);
  assert.equal(imports, 0);
  await runtime.enable(dependencyId, true);
  assert.equal(runtime.enableIssues().has(id), false);
  const disable = runtime.enable(dependencyId, false);
  const enable = runtime.enable(id, true);
  await disable;
  await assert.rejects(enable, /org.example.dependency/);
  assert.deepEqual(saved, [
    [dependencyId, true],
    [dependencyId, false],
  ]);
  assert.equal(imports, 1);
});

test('mobile plugins remain eligible on Android, Android-only plugins stay native', async () => {
  for (const platform of ['web', 'desktop', 'mobile', 'android']) {
    const runtime = createHost({ platform });
    await runtime.load([
      { ...fixture(id, { platforms: ['mobile'] }), enabled: false },
      { ...fixture(dependencyId, { platforms: ['android'] }), enabled: false },
    ]);
    const issues = runtime.enableIssues();
    assert.equal(issues.has(id), !['mobile', 'android'].includes(platform));
    assert.equal(issues.has(dependencyId), platform !== 'android');
  }
});

test('manifest rejects invalid, conflicting or unprivileged action placements', async () => {
  for (const editor of [
    { surfaces: ['toolbar', 'more'] },
    { surfaces: ['slash', 'slash'] },
    { surfaces: ['unknown'] },
    { surfaces: [] },
    { surfaces: ['mobile'], write: true },
  ]) {
    const runtime = createHost();
    await runtime.load([
      fixture(id, {
        contributes: { commands: [{ id: 'test', title: 'Probe', editor }] },
      }),
    ]);
    assert.equal(runtime.actions.has('test'), false);
    assert.ok(runtime.errors.length);
  }
});
