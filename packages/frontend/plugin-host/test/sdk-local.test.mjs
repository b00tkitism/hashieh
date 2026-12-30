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
import { Y } from './load-module.mjs';

async function setup(
  t,
  account,
  workspace = 'notes',
  capabilities = ['storage'],
  storage = memory()
) {
  const runtime = createHost({ storage });
  runtime.account = account;
  const ws = {
    id: workspace,
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs: new Map(),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
  };
  runtime.binding.set(ws);
  t.after(() => {
    runtime.binding.set();
    ws.rootYDoc.destroy();
  });
  await runtime.load(
    [id, dependencyId].map(key =>
      fixture(key, { capabilities }, { activate: ctx => ctx })
    )
  );
  await runtime.start();
  const local = (await runtime.activate(id)).storage.local;
  const other = (await runtime.activate(dependencyId)).storage.local;
  return { runtime, local, other, ws };
}

test('local data is isolated across plugins, workspace sessions and accounts, and removed on uninstall', async t => {
  const { local, other, runtime, ws } = await setup(t, 'alice');
  const collection = await local.open('drawings');
  const size = 6 * 1024 * 1024;
  const input = new Uint8Array(size);
  input[0] = 77;
  const write = collection.commit([
    { key: 'scene', value: input.buffer },
    { key: 'metadata', value: { title: 'Board' } },
  ]);
  input[0] = 0;
  await write;
  const result = await collection.get('scene');
  assert.equal(result.value.byteLength, size);
  assert.equal(new Uint8Array(result.value)[0], 77);
  assert.deepEqual(await collection.keys(), ['metadata', 'scene']);
  const second = await other.open('drawings');
  assert.deepEqual(await second.keys(), []);
  await second.commit([{ key: 'scene', value: 'another' }]);
  const bob = await setup(t, 'bob');
  const archive = await setup(t, 'alice', 'archive');
  for (const context of [bob, archive]) {
    assert.deepEqual(await (await context.local.open('drawings')).keys(), []);
  }
  runtime.binding.set();
  runtime.binding.set(ws);
  await assert.rejects(collection.get('scene'), { name: 'AbortError' });
  assert.equal(
    (await (await local.open('drawings')).get('metadata')).value.title,
    'Board'
  );
  await runtime.removeCatalogPlugin(id);
  await assert.rejects(local.open('drawings'), /disposed/);
  assert.equal((await secondAfterReopen()).value, 'another');
  async function secondAfterReopen() {
    return (await other.open('drawings')).get('scene');
  }
  const next = await setup(t, 'alice');
  assert.deepEqual(await (await next.local.open('drawings')).keys(), []);
});

test('a late conflict rolls back the full write; concurrent writers cannot both win', async t => {
  const { local } = await setup(t, 'contended');
  const first = await local.open('cards', { history: 2 });
  const second = await local.open('cards', { history: 2 });
  const [revision] = await first.commit([
    { key: 'a', value: 1, expected: null },
  ]);
  await assert.rejects(
    second.commit([
      { key: 'b', value: 2 },
      { key: 'a', value: 2, expected: null },
    ]),
    /conflict/
  );
  assert.equal(await first.get('b'), undefined);
  const outcomes = await Promise.allSettled(
    [first, second].map((collection, index) =>
      collection.commit([{ key: 'a', expected: revision, value: index + 10 }])
    )
  );
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
  assert.match(
    String(outcomes.find(item => item.status === 'rejected').reason),
    /conflict/
  );
  await first.commit([{ key: 'a', value: 30 }]);
  await first.commit([{ key: 'a', value: 31 }]);
  const history = await second.history('a');
  assert.equal(history.length, 2);
  assert.equal(history[0].value, 30);
  await first.commit([{ key: 'a', value: history[0].value }]);
  assert.equal((await second.get('a')).value, 30);
  await first.commit([{ key: 'a', delete: true }]);
  assert.deepEqual(await second.history('a'), []);
  await assert.rejects(
    first.commit([
      { key: 'a', delete: true },
      { key: 'a', value: 42 },
    ]),
    /Duplicate/
  );
});

test('schema migrations are atomic, synchronous and invalidate prior writers', async t => {
  const { local } = await setup(t, 'migrations');
  const old = await local.open('cache');
  await old.commit([
    { key: 'a', value: 1 },
    { key: 'b', value: 2 },
  ]);
  await assert.rejects(local.open('cache', { version: 2 }), /migration/);
  await assert.rejects(
    local.open('cache', { version: 2, migrate: async () => 1 }),
    /synchronous/
  );
  await assert.rejects(
    local.open('cache', {
      version: 2,
      migrate(key, value) {
        if (key === 'b') {
          throw new Error('failed');
        }
        return value + 1;
      },
    }),
    /failed/
  );
  assert.equal((await old.get('a')).value, 1);
  const current = await local.open('cache', {
    version: 2,
    migrate: (key, value, previous) => ({ key, value, previous }),
  });
  assert.deepEqual((await current.get('a')).value, {
    key: 'a',
    value: 1,
    previous: 1,
  });
  await assert.rejects(old.commit([{ key: 'b', value: 0 }]), /version/);
  await assert.rejects(
    local.open('cache', { version: 1, migrate: assert.fail }),
    /version/
  );
});

test('a session closed between migration reads cannot deliver another value to the plugin', async t => {
  const { local, runtime, ws } = await setup(t, 'migration-exit');
  const store = await local.open('notes');
  await store.commit([
    { key: 'a', value: 1 },
    { key: 'b', value: 2 },
  ]);
  const seen = [];
  await assert.rejects(
    local.open('notes', {
      version: 2,
      migrate(key, value) {
        seen.push(key);
        queueMicrotask(() => runtime.binding.set());
        return value + 1;
      },
    }),
    { name: 'AbortError' }
  );
  assert.deepEqual(seen, ['a']);
  runtime.binding.set(ws);
  const reopened = await local.open('notes');
  assert.equal((await reopened.get('a')).value, 1);
});

test('local collections enforce capability and lifetime at open and commit', async t => {
  const { local } = await setup(t, 'restricted', 'notes', []);
  await assert.rejects(local.open('cache'), /capability/);
  assert.throws(() => local.writer('cache', assert.fail), /capability/);
  const allowed = await setup(t, 'close');
  const store = await allowed.local.open('cache');
  const pending = store.commit([{ key: 'a', value: 'discard' }]);
  allowed.runtime.binding.set();
  await assert.rejects(pending, { name: 'AbortError' });
  allowed.runtime.binding.set(allowed.ws);
  assert.deepEqual(await (await allowed.local.open('cache')).keys(), []);
});

test('a write-only journal captures the final snapshot once, before teardown, in its original workspace', async t => {
  for (const reason of ['workspace', 'disable', 'explicit', 'uninstall']) {
    const account = 'writer-' + reason;
    const { runtime, local } = await setup(t, account);
    let snapshots = 0;
    const data = { value: 'last' };
    const writer = local.writer('draft', () => {
      snapshots++;
      return [
        { key: 'name', value: data },
        { key: 'scene', value: 'last edit' },
      ];
    });
    const first = writer.commit([{ key: 'scene', value: 'previous' }]);
    if (reason === 'workspace') {
      runtime.binding.set();
    } else if (reason === 'disable') {
      await runtime.enable(id, false);
    } else if (reason === 'uninstall') {
      await runtime.removeCatalogPlugin(id);
    } else {
      writer.dispose();
    }
    data.value = 'mutated';
    writer.dispose();
    await first;
    assert.equal(snapshots, 1);
    await assert.rejects(
      writer.commit([{ key: 'scene', value: 'stale' }]),
      /closed/
    );
    const next = await setup(t, account);
    const db = await next.local.open('draft');
    if (reason === 'uninstall') {
      assert.deepEqual(await db.keys(), []);
    } else {
      assert.equal((await db.get('scene')).value, 'last edit');
      assert.deepEqual((await db.get('name')).value, { value: 'last' });
    }
  }
});

test('journal commits are ordered and reject stale batches, incompatible versions and malformed values', async t => {
  const { local } = await setup(t, 'journal');
  const writer = local.writer('draft', () => undefined);
  const db = await local.open('draft');
  await Promise.all(
    ['a', 'b', 'c'].map(value => writer.commit([{ key: 'scene', value }]))
  );
  assert.equal((await db.get('scene')).value, 'c');
  await assert.rejects(
    writer.commit([
      { key: 'name', value: 'oops' },
      { key: 'scene', delete: true, expected: null },
    ]),
    /conflict/
  );
  assert.equal(await db.get('name'), undefined);
  await assert.rejects(
    writer.commit([{ key: 'scene', value: 'ambiguous', delete: true }]),
    /Specify/
  );
  await assert.rejects(
    writer.commit([{ key: 'scene', value: Infinity }]),
    /JSON/
  );
  await local.open('draft', { version: 2, migrate: (_, value) => value });
  await assert.rejects(
    writer.commit([{ key: 'scene', value: 'old' }]),
    /version/
  );
  writer.dispose();
});

test('another window cannot resurrect device data after uninstall and reinstall with the same checksum', async t => {
  const storage = memory();
  const session = () =>
    setup(t, 'two-windows', 'workspace', ['storage'], storage);
  const first = await session();
  const stale = await session();
  const {
    storage: { device },
    settings,
  } = await stale.runtime.activate(id);
  const collection = await stale.local.open('drafts');
  const writer = stale.local.writer('drafts', () => undefined);
  const changes = [{ key: 'old', value: 'previous window' }];
  await writer.commit(changes);
  await first.runtime.removeCatalogPlugin(id);
  await first.runtime.enable(id, true);
  await assert.rejects(writer.commit(changes), /installation changed/);
  await assert.rejects(collection.commit(changes), /installation changed/);
  assert.throws(() => device.set('old', 1), /installation changed/);
  assert.throws(() => settings.get('old'), /installation changed/);
  assert.throws(() => settings.set('old', 1), /installation changed/);
  assert.throws(
    () => stale.runtime.save(id, { old: 1 }),
    /installation changed/
  );
  assert.throws(
    () => stale.runtime.clearDeviceData(id),
    /installation changed/
  );
  await assert.rejects(
    stale.runtime.removeCatalogPlugin(id),
    /installation changed/
  );
  const current = await session();
  assert.deepEqual(await (await current.local.open('drafts')).keys(), []);
});
