import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHost, fixture, id } from './host-fixture.mjs';
import { Y } from './load-module.mjs';
import { until } from './until.mjs';

const workspace = () => ({
  id: crypto.randomUUID(),
  flavour: 'local',
  rootYDoc: new Y.Doc(),
  docCollection: {
    docs: new Map(),
    slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
  },
});
const denied = { status: 'denied', bytes: null };
const zero = { status: 'ready', bytes: 0 };
async function setup(t, { storage = false, options = {} } = {}) {
  const host = createHost(options);
  host.account = crypto.randomUUID();
  const ws = workspace();
  host.binding.set(ws);
  const source = fixture(
    id,
    {
      sdkVersion: '1.1.0',
      platforms: [options.platform ?? 'web'],
      optionalCapabilities: ['storage', 'sync.read'],
    },
    { activate: ctx => ctx }
  );
  await host.load([source]);
  assert(host.entries.has(id), host.errors.join(', '));
  await host.start();
  const ctx = await host.activate(id);
  const entry = host.entries.get(id);
  const allow = (name, value) => host.grants.set(entry, [name], value);
  if (storage) allow('storage', true);
  t.after(() => {
    entry.lifetime.dispose();
    host.binding.set();
  });
  return { host, ctx, ws, entry, allow, read: ctx.diagnostics.runtime };
}

test('no permission prompts or hidden sizes without each grant, typed recovery on unsupported platforms', async t => {
  const { ctx, read } = await setup(t);
  assert(ctx.env.supports('runtime-diagnostics'));
  const sample = await read();
  assert.equal(sample.workspace, 'denied');
  assert.deepEqual(sample.deviceStorage, denied);
  assert.deepEqual(sample.localCollections, denied);
  assert.deepEqual(sample.unsupported, [
    'desktop-backups',
    'system-shortcuts',
    'native-actions',
    'mobile-actions',
  ]);
  assert.deepEqual(sample.recovery, [
    'permissions',
    'desktop',
    'native',
    'mobile',
  ]);
  assert(!('tasks' in sample));
  assert(!('notes' in sample));
  sample.unsupported.length = 0;
  assert.equal((await read()).unsupported.length, 4);
  await assert.rejects(read({ docIds: ['other'] }), { code: 'invalid' });
  await assert.rejects(read({ signal: AbortSignal.abort() }), {
    name: 'AbortError',
  });
});

test('UTF-8 device counts and local bytes include binary data without changing absent databases', async t => {
  const { ctx, read, host, ws } = await setup(t, { storage: true });
  const before = await indexedDB.databases();
  const empty = await read();
  assert.deepEqual(empty.deviceStorage, zero);
  assert.deepEqual(empty.localCollections, zero);
  assert.deepEqual(await indexedDB.databases(), before);
  ctx.storage.device.set('name', 'محرمانه');
  const collection = await ctx.storage.local.open('private');
  await collection.commit([{ key: 'key', value: new ArrayBuffer(8192) }]);
  const full = await read();
  assert.equal(full.deviceStorage.bytes, Buffer.byteLength('nameمحرمانه'));
  assert(full.localCollections.bytes >= 8192);
  assert(!JSON.stringify(full).includes('محرمانه'));
  assert(!JSON.stringify(full).includes('private'));
  host.binding.set(workspace());
  assert.deepEqual((await read()).localCollections, zero);
  host.binding.set(ws);
  assert.deepEqual((await read()).localCollections, full.localCollections);
});

test('local scans bound rows and never reveal an unavailable size as zero', async t => {
  const { ctx, read, allow } = await setup(t, { storage: true });
  const collection = await ctx.storage.local.open('items');
  for (let i = 0; i < 3; i++) {
    await collection.commit(
      Array.from({ length: 90 }, (_, n) => ({
        key: String(i * 90 + n),
        value: n,
      }))
    );
  }
  const result = await read();
  assert.equal(result.localCollections.status, 'partial');
  assert(result.localCollections.bytes > 0);
  assert(result.recovery.includes('storage-help'));
  allow('storage', false);
  assert.deepEqual((await read()).localCollections, denied);
  assert.deepEqual((await read()).deviceStorage, denied);
});

test('a changing workspace, grant or installation invalidates a held report even across re-grant', async t => {
  const { host, read, allow, entry } = await setup(t, { storage: true });
  let pending = read();
  await assert.rejects(read(), { code: 'busy' });
  allow('storage', false);
  allow('storage', true);
  await assert.rejects(pending, { code: 'closed' });
  pending = read();
  const original = host.binding.workspace;
  host.binding.set(workspace());
  host.binding.set(original);
  await assert.rejects(pending, { code: 'closed' });
  pending = read();
  const controller = new AbortController();
  await pending;
  pending = read({ signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  entry.lifetime.dispose();
  await assert.rejects(read(), { code: 'disposed' });
});

test('queue depths track real tasks without exposing their names', async t => {
  const { ctx, read } = await setup(t);
  const release = Promise.withResolvers();
  const jobs = Array.from({ length: 4 }, (_, i) =>
    ctx.tasks.run('private-task-' + i, () => release.promise)
  );
  try {
    await until(() => ctx.diagnostics.snapshot().running === 2);
    const result = await read();
    assert.equal(result.running, 2);
    assert.equal(result.queued, 2);
    assert.equal(result.stalled, 0);
    assert(result.recovery.includes('tasks'));
    assert(!JSON.stringify(result).includes('private-task'));
  } finally {
    release.resolve();
    await Promise.all(jobs);
  }
  assert.equal((await read()).running, 0);
});

test('undelivered callbacks count once and a previous session rejection cannot charge the next workspace', async t => {
  const { ctx, host, read } = await setup(t, { storage: true });
  const error = 'Private event detail';
  const first = ctx.storage.device.onDidChange(() => {
    throw new Error(error);
  });
  ctx.storage.device.set('key', 1);
  first.dispose();
  const sample = await read();
  assert.equal(sample.droppedEvents, 1);
  assert(sample.recovery.includes('event-help'));
  assert(!JSON.stringify(sample).includes(error));
  const later = Promise.withResolvers();
  const another = ctx.storage.device.onDidChange(() => later.promise);
  ctx.storage.device.set('key', 2);
  another.dispose();
  host.binding.set(workspace());
  later.reject(new Error(error));
  await Promise.resolve();
  assert.equal((await read()).droppedEvents, 0);
});

test('real schedules count retry waits, actual attempts and release of cancelled timers', async t => {
  const { ctx, host, ws, read } = await setup(t);
  const storage = host.preferences.scheduleStorage(id, host.dataAccount);
  const seed = (name, waitMs) =>
    storage.set(ws.id + ':' + name, {
      at: Date.now() - 50,
      waitMs,
      failures: 1,
    });
  seed('delayed', 60000);
  seed('due', 1);
  let called = 0;
  const delayed = ctx.tasks.every(
    'delayed',
    { minutes: 1, runOnStart: true },
    () => {
      assert.fail('ran before retry deadline');
    }
  );
  const due = ctx.tasks.every('due', { minutes: 1, runOnStart: true }, () => {
    called++;
  });
  try {
    await until(() => called === 1);
    const sample = await read();
    assert.equal(sample.scheduledRetries, 1);
    assert.equal(sample.retriesWaiting, 1);
    assert(sample.recovery.includes('tasks'));
  } finally {
    delayed.dispose();
    due.dispose();
  }
  await until(async () => (await read()).retriesWaiting === 0);
});

test('support checks distinguish missing client integrations from refused permissions', async t => {
  const { host, read } = await setup(t, { options: { platform: 'mobile' } });
  const sample = await read();
  assert(!sample.unsupported.includes('mobile-actions'));
  assert(sample.unsupported.includes('desktop-backups'));
  assert.equal(sample.workspace, 'denied');
  host.binding.desktopBackups = () => {
    throw new Error('do not open');
  };
  assert((await read()).unsupported.includes('desktop-backups'));
  const limited = await setup(t, {
    options: {
      platform: 'mobile',
      unsupportedFeatures: new Set(['mobile-actions']),
    },
  });
  assert.equal(limited.ctx.env.supports('mobile-actions'), false);
  assert((await limited.read()).unsupported.includes('mobile-actions'));
});

test('shared pages cannot recover private device sizes or workspace state with existing grants', async t => {
  const { ctx, ws, read, allow } = await setup(t, { storage: true });
  allow('sync.read', true);
  ctx.storage.device.set('secret', 'not shared');
  ws.openOptions = { isSharedMode: true };
  const report = await read();
  assert.equal(report.workspace, 'denied');
  assert.deepEqual(report.deviceStorage, denied);
  assert.deepEqual(report.localCollections, denied);
});

test('synchronous or delayed account changes invalidate pending samples and release their observers', async t => {
  const { host, read } = await setup(t, { storage: true });
  let immediate = false;
  const watchers = new Set();
  host.binding.organisation = () => ({
    local: false,
    people: { me: () => ({ id: 'person' }) },
    access: {
      watchAccount(stop) {
        watchers.add(stop);
        if (immediate) stop();
        return () => watchers.delete(stop);
      },
    },
  });
  const held = read();
  assert.equal(watchers.size, 1);
  watchers.forEach(stop => stop());
  await assert.rejects(held, { code: 'closed' });
  assert.equal(watchers.size, 0);
  immediate = true;
  await assert.rejects(read(), { code: 'closed' });
  assert.equal(watchers.size, 0);
  immediate = false;
  await read();
  assert.equal(watchers.size, 0);
});
