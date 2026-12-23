import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Window } from 'happy-dom';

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
/** A message to another window takes longer on a busy machine. */
async function until(done) {
  for (let i = 0; i < 250 && !done(); i++) {
    await settle();
  }
}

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
  await until(() => ctx.signal.aborted);
  assert.equal(ctx.signal.aborted, true);
  assert.throws(() => shared.set('after', 2), /disposed/);
  const entry = second.entries.get(id);
  assert.equal(entry.status, 'disabled');
  assert.equal(entry.source.enabled, false);
  // Both windows know the same decision, so either can change it again.
  await second.enable(id, true);
  assert.equal(second.entries.get(id).status, 'configured');
  await until(() => first.entries.get(id).status === 'pending reload');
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
  await until(() => second.entries.get(dependencyId).status === 'disabled');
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

test('a decision counts while this window is still starting', async t => {
  for (const [saved, status] of [
    [`disabled:${approval}`, 'disabled'],
    [`removed:https://example.test/`, 'pending reload'],
  ]) {
    const storage = memory();
    const plugins = [
      plugin(id, { activation: ['onStartup'] }),
      plugin(dependencyId),
    ];
    for (const { manifest } of plugins) {
      storage.setItem(`enabled:${manifest.id}`, approval);
    }
    const slow = Promise.withResolvers();
    const activated = [];
    const [first, second] = plugins;
    first.load = async () => ({ activate: () => activated.push(id) });
    second.load = async () => {
      await slow.promise;
      return {};
    };
    const runtime = createHost({ storage });
    const loading = runtime.load(
      plugins.map(source => ({ ...source, savedApproval: approval }))
    );
    await settle();
    assert.equal(runtime.entries.get(id).status, 'configured');
    storage.setItem(`enabled:${id}`, saved);
    slow.resolve();
    await loading;
    await runtime.start();
    t.after(connectWindows(runtime));
    assert.deepEqual(activated, []);
    assert.equal(runtime.entries.get(id).status, status);
    assert.equal(runtime.entries.get(dependencyId).status, 'configured');
  }
});

test('a plugin that was disabled before the others were read is not loaded', async () => {
  const storage = memory();
  storage.setItem(`enabled:${id}`, `disabled:${approval}`);
  const runtime = createHost({ storage });
  await runtime.load([
    {
      ...plugin(),
      savedApproval: approval,
      load: () => assert.fail('must not load'),
    },
  ]);
  assert.equal(runtime.entries.get(id).status, 'disabled');
});

test('a window that kept its old revision still follows and makes decisions', async t => {
  const update = async runtime => {
    const { source, manifest } = runtime.entries.get(id);
    source.alternate = {
      action: 'Update',
      manifest: { ...manifest, version: '1.1.0' },
      approval: 'sha256:new',
      apply: async () =>
        runtime.testStorage.setItem(`enabled:${id}`, 'sha256:new'),
    };
    const ctx = await runtime.activate(id);
    await runtime.changeRevision(id);
    await settle();
    // The user wanted to keep unsaved work, so the page was not loaded again.
    assert.equal(ctx.signal.aborted, false);
    // It must not convert data back that the new revision has upgraded.
    assert.equal(source.savedApproval, approval);
    return ctx;
  };
  for (const change of [
    'disabled:sha256:new',
    'removed:https://example.test/',
    'sha256:newer',
  ]) {
    const [, second] = await open(t, () => [plugin()]);
    const ctx = await update(second);
    second.testStorage.setItem(`enabled:${id}`, change);
    second.reconcile();
    assert.equal(ctx.signal.aborted, true, change);
    const entry = second.entries.get(id);
    assert.equal(entry.status, 'pending reload');
    assert.equal(second.isOn(entry), false);
  }
  const [first, second] = await open(t, () => [plugin()]);
  const ctx = await update(second);
  await second.enable(id, false);
  assert.equal(ctx.signal.aborted, true);
  assert.equal(second.entries.get(id).status, 'pending reload');
  await until(() => first.entries.get(id).status === 'pending reload');
  assert.equal(
    second.testStorage.getItem(`enabled:${id}`),
    'disabled:sha256:new'
  );
  assert.equal(first.entries.get(id).status, 'pending reload');
  // Only a new page can run the new revision.
  await assert.rejects(second.enable(id, true), /Reload/);
  const [, third] = await open(t, () => [plugin()]);
  await update(third);
  await third.removeCatalogPlugin(id);
  assert.match(third.testStorage.getItem(`enabled:${id}`), /^removed:/);
  assert.equal(third.entries.get(id).source.installed, false);
});

test('one message about other windows names every plugin that stopped', async t => {
  const window = new Window();
  t.after(() => window.close());
  const { document } = window;
  const { Host } = await loadModule('../src/host.ts', {
    BUILD_CONFIG: {},
    window,
    document,
    HTMLElement: window.HTMLElement,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
  });
  const storage = memory();
  const runtime = createHost({ storage }, Host);
  const keys = [id, dependencyId, 'org.example.third'];
  await runtime.load(
    keys.map(key => {
      storage.setItem(`enabled:${key}`, approval);
      return { ...plugin(key), savedApproval: approval };
    })
  );
  const texts = () =>
    [...document.querySelectorAll('.ext-toast-text')].map(
      element => element.textContent
    );
  const change = key => {
    storage.setItem(`enabled:${key}`, 'sha256:newer');
    runtime.reconcile();
  };
  change(id);
  change(dependencyId);
  assert.equal(texts().length, 1);
  assert(texts()[0].endsWith(`${id}, ${dependencyId}`), texts()[0]);
  // After the user has closed it, only what is new counts.
  document.querySelector('.ext-toast button:last-child').click();
  assert.deepEqual(texts(), []);
  change(keys[2]);
  assert.equal(texts().length, 1);
  assert(texts()[0].endsWith(`: ${keys[2]}`), texts()[0]);
});

test('open editors lose the views of a dependent as soon as its provider fails', async () => {
  const start = async () => {
    const runtime = createHost();
    let rebuilt = 0;
    runtime.editorUpdates.subscribe(() => rebuilt++);
    await runtime.load([
      fixture(dependencyId),
      fixture(
        id,
        {
          tier: 'internals',
          engines: { affine: '~0.27.5' },
          dependencies: { [dependencyId]: '^1' },
        },
        { activate: ctx => ctx.editor.registerView(['page'], () => []) }
      ),
    ]);
    await runtime.start();
    await runtime.activate(id);
    await settle();
    runtime.mountedEditors = 1;
    rebuilt = 0;
    return { runtime, count: () => rebuilt };
  };
  const { runtime, count } = await start();
  runtime.fail(runtime.entries.get(dependencyId), new Error('broken'));
  await settle();
  assert.equal(runtime.entries.get(id).status, 'blocked');
  assert.equal(count(), 1);
  assert.equal(runtime.needsReload, false);
  // Switched off by the user, the open editors stay until a reload.
  const other = await start();
  await other.runtime.enable(dependencyId, false);
  assert.equal(other.count(), 0);
  assert.equal(other.runtime.needsReload, true);
});
