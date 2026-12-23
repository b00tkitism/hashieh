import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createHost,
  dependencyId,
  fixture,
  id,
  memory,
} from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const { connectWindows } = await loadModule('../src/cross-window.ts');
const approval = 'sha256:fixture';
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

function workspace() {
  return {
    id: 'notes',
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs: new Map(),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
  };
}

/** Two windows of one profile, each with its own copy of the plugins. */
async function open(t, plugins, server) {
  const storage = memory();
  for (const { manifest } of plugins()) {
    storage.setItem(`enabled:${manifest.id}`, approval);
  }
  return Promise.all(
    ['first', 'second'].map(async () => {
      const runtime = createHost({
        storage,
        setEnabled: async (key, enabled, source) =>
          storage.setItem(
            `enabled:${key}`,
            (enabled ? '' : 'disabled:') + source.approval
          ),
      });
      runtime.server = server;
      runtime.binding.set(workspace());
      await runtime.load(
        plugins().map(source => ({ ...source, savedApproval: approval }))
      );
      await runtime.start();
      t.after(connectWindows(runtime));
      t.after(() => runtime.binding.set());
      return Object.assign(runtime, { testStorage: storage });
    })
  );
}

const plugin = (key = id, changes = {}) =>
  fixture(
    key,
    { capabilities: ['storage', 'workspace.write'], ...changes },
    { activate: ctx => ctx }
  );

test('disabling a plugin stops it in every open window', async t => {
  const [first, second] = await open(t, () => [plugin()]);
  const ctx = await second.activate(id);
  const { workspace: shared } = ctx.storage;
  shared.set('before', 1);
  await first.enable(id, false);
  await settle();
  assert.equal(ctx.signal.aborted, true);
  assert.throws(() => shared.set('after', 2), /disposed/);
  const entry = second.entries.get(id);
  assert.equal(entry.status, 'disabled');
  assert.equal(entry.source.enabled, false);
  // Both windows know the same decision, so either can change it again.
  await second.enable(id, true);
  assert.equal(second.entries.get(id).status, 'configured');
  await settle();
  assert.equal(first.entries.get(id).status, 'pending reload');
});

test('removing, updating or replacing a plugin elsewhere stops the old one', async t => {
  for (const change of [
    first => first.removeCatalogPlugin(id),
    (first, storage) => storage.setItem(`enabled:${id}`, 'sha256:newer'),
    (first, storage) => storage.setItem(`installation:${id}`, 'again'),
    (first, storage) => storage.removeItem(`enabled:${id}`),
  ]) {
    const [first, second] = await open(t, () => [plugin()]);
    const ctx = await second.activate(id);
    await change(first, second.testStorage);
    second.reconcile();
    assert.equal(ctx.signal.aborted, true);
    assert.equal(second.entries.get(id).status, 'pending reload');
    await assert.rejects(second.enable(id, false), /changed/);
  }
});

test('dependents stop before the plugin that they use', async t => {
  const events = [];
  const [, second] = await open(t, () => [
    fixture(
      id,
      { dependencies: { [dependencyId]: '^1' } },
      { activate: ctx => ctx.onDispose(() => events.push('dependent')) }
    ),
    fixture(
      dependencyId,
      {},
      { activate: ctx => ctx.onDispose(() => events.push('provider')) }
    ),
  ]);
  await second.activate(id);
  second.testStorage.setItem(`enabled:${dependencyId}`, 'sha256:newer');
  second.reconcile();
  assert.deepEqual(events, ['dependent', 'provider']);
  assert.equal(second.entries.get(id).status, 'blocked');
});

test('leaving the catalog stops every plugin in the other windows', async t => {
  let moved = false;
  const server = {
    pruneFiles: async () => {},
    checkServer() {
      if (moved) {
        throw new Error('Catalog changed');
      }
    },
  };
  const [, second] = await open(
    t,
    () => [plugin(), plugin(dependencyId)],
    server
  );
  const contexts = [
    await second.activate(id),
    await second.activate(dependencyId),
  ];
  second.reconcile();
  assert(contexts.every(({ signal }) => !signal.aborted));
  moved = true;
  second.reconcile();
  assert(contexts.every(({ signal }) => signal.aborted));
});

test('nothing stops while the approvals are the same', async t => {
  const [first, second] = await open(t, () => [plugin(), plugin(dependencyId)]);
  const ctx = await second.activate(id);
  const { revision } = second;
  second.reconcile();
  assert.equal(second.revision, revision);
  await first.enable(dependencyId, false);
  await settle();
  assert.equal(ctx.signal.aborted, false);
  assert.equal(second.entries.get(id).status, 'active');
  assert.equal(second.entries.get(dependencyId).status, 'disabled');
});

test('storage events count only for plugin decisions of this app', async () => {
  const target = new EventTarget();
  const { connectWindows } = await loadModule('../src/cross-window.ts', {
    globalThis: {
      addEventListener: target.addEventListener.bind(target),
    },
    BroadcastChannel: undefined,
  });
  let checks = 0;
  const disconnect = connectWindows({
    reconcile: () => checks++,
    decided: { subscribe: () => () => {} },
  });
  const change = key =>
    target.dispatchEvent(Object.assign(new Event('storage'), { key }));
  for (const key of [
    `extensions:alice:enabled:${id}`,
    `extensions:alice:installation:${id}`,
    'extensions:alice:affine:trusted-plugin-server',
    'affine:trusted-plugin-server',
    null,
  ]) {
    change(key);
  }
  assert.equal(checks, 5);
  change(`extensions:alice:plugin:${id}:device`);
  change('theme');
  assert.equal(checks, 5);
  const restored = new Event('pageshow');
  target.dispatchEvent(Object.assign(restored, { persisted: true }));
  assert.equal(checks, 6);
  disconnect();
  change(null);
  assert.equal(checks, 6);
});
