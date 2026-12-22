import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fixture, id, memory } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const newer = 'org.example.newer';

// Pretend that a later release also supports an additive contract.
async function host(supportedSdkVersions, features = []) {
  const { Host } = await loadModule(
    '../src/host.ts',
    {},
    {
      './sdk-version': {
        sdkVersion: supportedSdkVersions.at(-1),
        supportedSdkVersions,
        features: new Set(features),
      },
    }
  );
  return new Host({
    version: '0.27.5',
    platform: 'web',
    modules: {},
    storage: memory(),
  });
}

test('a host keeps loading plugins built for each SDK version it lists', async () => {
  const runtime = await host(['1.0.0', '1.1.0'], ['docs.example']);
  await runtime.load([
    fixture(id, {}, { activate: ctx => ctx }),
    fixture(newer, { sdkVersion: '1.1.0' }, { activate: ctx => ctx }),
  ]);
  await runtime.start();
  const old = await runtime.activate(id);
  const next = await runtime.activate(newer);
  // Each plugin sees the contract it was built and typed against.
  assert.equal(old.env.sdkVersion, '1.0.0');
  assert.equal(next.env.sdkVersion, '1.1.0');
  // Features describe the running host, not the declared version.
  for (const { env } of [old, next]) {
    assert.equal(env.supports('docs.example'), true);
    assert.equal(env.supports('docs.unknown'), false);
    assert(Object.isFrozen(env));
  }
});

test('versions remain exact: ranges and unlisted versions never load', async () => {
  for (const sdkVersion of ['^1.0.0', '1.x', '1', '1.0', 'v1.0.0', '*']) {
    const runtime = await host(['1.0.0', '1.1.0']);
    await runtime.load([fixture(id, { sdkVersion })]);
    assert.equal(runtime.entries.size, 0, sdkVersion);
    assert.equal(runtime.errors.length, 1, sdkVersion);
  }
  for (const sdkVersion of ['0.9.0', '1.0.1', '1.2.0', '2.0.0', '1.1.0-beta']) {
    const runtime = await host(['1.0.0', '1.1.0']);
    await runtime.load([fixture(id, { sdkVersion })]);
    const entry = runtime.entries.get(id);
    assert.notEqual(entry.status, 'configured', sdkVersion);
    await runtime.start();
    await assert.rejects(runtime.activate(id), /unavailable/);
    assert.equal(
      entry.reason,
      `Requires SDK ${sdkVersion}; host provides 1.0.0, 1.1.0`
    );
  }
});

test('this release lists only the first contract', async () => {
  const contract = await loadModule('../src/sdk-version.ts');
  assert.deepEqual(contract.supportedSdkVersions, ['1.0.0']);
  assert.equal(contract.sdkVersion, '1.0.0');
  assert.equal(contract.features.has('errors'), true);
});
