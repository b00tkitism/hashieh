import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

import { BehaviorSubject } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

const read = ['notes.read'];
const setup = (t, cloud = false, capabilities = [...read, 'workspace.write']) =>
  collaboration(t, { cloud, personal: true, manifest: { capabilities } });
const partial = reason => ({ status: 'partial', reason });
const local = items => ({ status: 'ready', source: 'local', items });

test('the catalog separates a loaded empty workspace from a partial list without loading note bodies', async t => {
  const { ctx, ws, engine, host } = await setup(t);
  assert(ctx.env.supports('document-catalog'));
  assert.deepEqual(await ctx.docs.catalog(ws), local([]));
  const pending = new BehaviorSubject(null);
  const original = engine.docState$.bind(engine);
  const ids = new Set();
  engine.docState$ = id => {
    ids.add(id);
    return pending;
  };
  assert.deepEqual(
    await ctx.docs.catalog(ws, { waitMs: 5 }),
    partial('loading')
  );
  assert.equal(pending.observers.length, 0);
  assert(ids.size >= 4, 'root, properties, definitions and personal favorites');
  const stop = new AbortController();
  const waiting = ctx.docs.catalog(ws, { signal: stop.signal });
  await wait(1);
  assert(pending.observers.length > 0);
  stop.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(pending.observers.length, 0);
  engine.docState$ = original;
  const a = await ctx.docs.create(ws, { title: 'الف' });
  const b = await ctx.docs.create(ws, { title: 'Beta' });
  const out = await ctx.docs.create(ws, { title: 'Hidden' });
  const gone = await ctx.docs.create(ws, { title: 'Trash' });
  await ctx.docs.trash(ws, gone);
  host.binding.access = {
    known: (_, id) => ({
      read: id === out ? 'denied' : 'allowed',
      write: 'unknown',
    }),
    refresh() {},
    watch() {
      return () => {};
    },
  };
  ids.clear();
  engine.docState$ = id => {
    ids.add(id);
    return original(id);
  };
  const [first, second] = [a, b].sort();
  const one = await ctx.docs.catalog(ws, { limit: 1 });
  assert.deepEqual(one, {
    ...local(ctx.docs.meta(ws, [first])),
    nextAfter: first,
  });
  one.items[0].tags.push('untrusted');
  assert.deepEqual(ctx.docs.meta(ws, [first])[0].tags, []);
  const last = await ctx.docs.catalog(ws, { limit: 1, after: one.nextAfter });
  assert.deepEqual(last, local(ctx.docs.meta(ws, [second])));
  for (const id of [a, b, gone, out])
    assert(!ids.has(id), 'must not subscribe to a note body');
});

test('zero wait samples an asynchronous worker once and never requires a second state', async t => {
  for (const cloud of [false, true]) {
    const { ctx, ws, engine, server } = await setup(t, cloud);
    server.catalog = (_, scope) => ({ ...scope, ids: [], hasMore: false });
    const initial = await ctx.docs.catalog(ws);
    assert.equal(initial.status, 'ready');
    let watching = 0;
    engine.docState$ = () => ({
      subscribe(next) {
        watching++;
        const timer = setTimeout(
          () =>
            next({
              loaded: true,
              synced: true,
              updating: false,
              syncing: false,
              syncRetrying: false,
              syncErrorMessage: null,
            }),
          8
        );
        return {
          unsubscribe() {
            watching--;
            clearTimeout(timer);
          },
        };
      },
    });
    assert.deepEqual(await ctx.docs.catalog(ws, { waitMs: 0 }), initial);
    assert.equal(watching, 0);
    if (cloud) {
      engine.docState$ = () =>
        new BehaviorSubject({ loaded: true, synced: false, syncing: true });
      assert.deepEqual(
        await ctx.docs.catalog(ws, { waitMs: 0 }),
        partial('syncing')
      );
    }
  }
});

test('a fresh worker sample after the access request rejects a throttled pending edit', async t => {
  const { ctx, ws, engine, server, workspace } = await setup(t, true);
  const loaded = {
    loaded: true,
    synced: true,
    updating: false,
    syncing: false,
    syncRetrying: false,
    syncErrorMessage: null,
  };
  await ctx.tags.list(ws);
  let sample = loaded;
  // A new subscription gets the latest state. The old one updates a second later.
  engine.docState$ = () => new BehaviorSubject(sample);
  server.catalog = (_, scope) => ({ ...scope, ids: [], hasMore: false });
  server.before = () => {
    sample = { ...loaded, synced: false, syncing: true };
  };
  assert.deepEqual(await ctx.docs.catalog(ws), partial('syncing'));
  sample = loaded;
  server.before = async () => {
    workspace.rootYDoc.getMap('meta').set('name', 'Renamed during request');
    await engine.waitForUpdated(workspace.rootYDoc.guid);
  };
  assert.deepEqual(await ctx.docs.catalog(ws), partial('syncing'));
  server.before = undefined;
  assert.deepEqual(await ctx.docs.catalog(ws), {
    status: 'ready',
    source: 'synced',
    items: [],
  });
});

test('an inventory refresh and all metadata tables must settle before returning a cloud page', async t => {
  const { ctx, ws, engine, server, workspace, calls } = await setup(t, true);
  const one = await ctx.docs.create(ws, { title: 'Visible' });
  await ctx.docs.create(ws, { title: 'Hidden' });
  server.catalog = (input, scope) => ({ ...scope, ids: [one], hasMore: false });
  const inventory = new BehaviorSubject(null);
  Object.defineProperty(workspace.docCollection, 'usesWorkspaceState', {
    value: true,
  });
  Object.defineProperty(engine, 'workspaceState$', { value: inventory });
  const loaded = {
    loaded: true,
    synced: true,
    updating: false,
    syncing: false,
    syncRetrying: false,
    syncErrorMessage: null,
  };
  const source = new BehaviorSubject(loaded);
  engine.docState$ = () => source;
  assert.deepEqual(
    await ctx.docs.catalog(ws, { waitMs: 5 }),
    partial('syncing')
  );
  assert.deepEqual(calls, []);
  inventory.next({ ready: true });
  source.next({ ...loaded, synced: false, syncing: true });
  const page = ctx.docs.catalog(ws);
  await wait(1);
  assert.deepEqual(calls, []);
  source.next(loaded);
  assert.deepEqual(await page, {
    status: 'ready',
    source: 'synced',
    items: ctx.docs.meta(ws, [one]),
  });
  assert.deepEqual(calls[0].input, {
    accountId: 'alice',
    workspaceId: ws.id,
    limit: 50,
  });
  source.next({ ...loaded, localError: { message: 'do not disclose' } });
  assert.deepEqual(await ctx.docs.catalog(ws, { waitMs: 5 }), partial('error'));
  source.next({ ...loaded, syncRemoved: true });
  assert.deepEqual(
    await ctx.docs.catalog(ws, { waitMs: 5 }),
    partial('syncing')
  );
  assert.equal(source.observers.length, 0);
  assert.equal(inventory.observers.length, 0);
});

test('the catalog requires fresh scoped grants, validates cursors and distinguishes missing local rows from emptiness', async t => {
  const { ctx, ws, server, host } = await setup(t, true);
  const id = await ctx.docs.create(ws, { title: 'Visible' });
  const page = options => ctx.docs.catalog(ws, options);
  for (const input of [
    { limit: 0 },
    { limit: 101 },
    { limit: 1.5 },
    { after: '..' },
    { after: 1 },
    { waitMs: -1 },
    { waitMs: 30001 },
    null,
  ]) {
    await assert.rejects(page(input), { code: 'invalid' });
  }
  server.catalog = (_, scope) => ({
    ...scope,
    ids: ['absent'],
    hasMore: false,
  });
  assert.deepEqual(await page(), partial('syncing'));
  server.catalog = (_, scope) => ({ ...scope, ids: [], hasMore: false });
  assert.deepEqual(await page(), {
    status: 'ready',
    source: 'synced',
    items: [],
  });
  for (const bad of [
    { ids: [id, id] },
    { ids: ['z', 'a'] },
    { ids: ['..'] },
    { ids: [ws.id] },
    { ids: [], hasMore: true },
    { ids: [id], hasMore: true },
    { ids: null },
    { ids: [0] },
  ]) {
    server.catalog = (_, scope) => ({ ...scope, hasMore: false, ...bad });
    await assert.rejects(page(), { code: 'unavailable' });
  }
  server.catalog = (_, scope) => ({ ...scope, ids: [id], hasMore: false });
  await assert.rejects(page({ after: id }), { code: 'unavailable' });
  server.actor = 'other';
  await assert.rejects(page(), { code: 'permission_denied' });
  delete server.actor;
  server.before = () => {
    throw new Error('offline');
  };
  assert.deepEqual(await page(), partial('offline'));
  server.before = undefined;
  host.binding.access = {
    known: () => ({ read: 'denied', write: 'unknown' }),
    refresh() {},
    watch() {
      return () => {};
    },
  };
  await assert.rejects(page(), { code: 'permission_denied' });
  const no = await setup(t, true, ['workspace.write']);
  await assert.rejects(no.ctx.docs.catalog(no.ws), {
    code: 'missing_capability',
  });
});

test('late catalog answers cannot cross an account change, revocation, cancellation or workspace switch', async t => {
  for (const action of ['account', 'revoke', 'abort', 'workspace']) {
    const { ctx, ws, server, host, calls } = await setup(t, true);
    const external = new AbortController(),
      started = Promise.withResolvers(),
      pending = Promise.withResolvers();
    server.before = () => {
      started.resolve();
      return pending.promise;
    };
    server.catalog = (_, scope) => ({ ...scope, ids: [], hasMore: false });
    const readPage = ctx.docs.catalog(ws, { signal: external.signal });
    await started.promise;
    if (action === 'account') {
      server.account$.next({ id: 'bob' });
      server.account$.next({ id: 'alice' });
    }
    if (action === 'revoke')
      host.grants.set(host.entries.get(plugin), read, false);
    if (action === 'workspace') host.binding.set();
    if (action === 'abort') external.abort();
    await assert.rejects(
      readPage,
      action === 'abort'
        ? { name: 'AbortError' }
        : { code: action === 'revoke' ? 'permission_denied' : 'closed' }
    );
    assert(calls[0].signal.aborted);
    pending.resolve();
  }
});

function deliverList(workspace) {
  const remote = new Y.Doc();
  Y.applyUpdate(remote, Y.encodeStateAsUpdate(workspace.rootYDoc));
  remote.getMap('meta').set('pages', new Y.Array());
  Y.applyUpdate(
    workspace.rootYDoc,
    Y.encodeStateAsUpdate(remote),
    'nbstore-frontend'
  );
  remote.destroy();
}

test('a cold cloud workspace waits for the real list before creating its first note', async t => {
  const { ctx, ws, engine, workspace, host, server } = await setup(t, true);
  const meta = workspace.rootYDoc.getMap('meta');
  workspace.rootYDoc.transact(() => meta.delete('pages'), { force: true });
  await engine.waitForUpdated(workspace.rootYDoc.guid);
  let asked = 0;
  host.binding.permission = async (_, action, id, mode) => {
    asked++;
    assert.equal(action, 'Workspace_CreateDoc');
    assert.equal(id, undefined);
    assert.equal(mode, 'fresh');
    return true;
  };
  server.catalog = (_, scope) => ({ ...scope, ids: [], hasMore: false });
  assert.deepEqual(
    await ctx.docs.catalog(ws, { waitMs: 0 }),
    partial('loading')
  );
  const updates = workspace.docCollection.slots.docListUpdated;
  const before = updates.observers.length;
  const saving = ctx.docs.create(ws, { title: 'First note' });
  saving.catch(() => {});
  await t.waitFor(() => assert(updates.observers.length > before));
  assert.equal(asked, 0);
  assert.equal(meta.has('pages'), false);
  deliverList(workspace);
  const id = await saving;
  assert.equal(asked, 1);
  assert.deepEqual([...workspace.docCollection.docs.keys()], [id]);
  assert.equal(workspace.docCollection.meta.getDocMeta(id).title, 'First note');
});

test('a cancelled or denied cold creation never writes later or leaves a listener', async t => {
  for (const action of ['cancel', 'deny', 'switch']) {
    const { ctx, ws, engine, workspace, host } = await setup(t, true, [
      'workspace.write',
    ]);
    const meta = workspace.rootYDoc.getMap('meta');
    const changed = workspace.docCollection.slots.docListUpdated;
    workspace.rootYDoc.transact(() => meta.delete('pages'), { force: true });
    await engine.waitForUpdated(workspace.rootYDoc.guid);
    const before = changed.observers.length;
    const controller = new AbortController();
    const saving = ctx.docs.create(ws, { signal: controller.signal });
    saving.catch(() => {});
    await t.waitFor(() => assert(changed.observers.length > before));
    if (action === 'cancel') controller.abort();
    if (action === 'deny') host.binding.permission = async () => false;
    if (action === 'switch') host.binding.set();
    if (action !== 'deny') await assert.rejects(saving);
    assert.equal(meta.has('pages'), false);
    deliverList(workspace);
    if (action === 'deny')
      await assert.rejects(saving, { code: 'permission_denied' });
    assert.equal(workspace.docCollection.docs.size, 0);
    assert(changed.observers.length <= before);
  }
});

test('restoring an optional grant cannot revive a pending create', async t => {
  for (const stage of ['start', 'list', 'permission']) {
    const { workspace, ctx, ws, host, engine } = await collaboration(t, {
      cloud: true,
      personal: true,
      manifest: { capabilities: [], optionalCapabilities: ['workspace.write'] },
    });
    const capability = ['workspace.write'];
    const entry = host.entries.get(plugin);
    host.grants.set(entry, capability, true);
    const meta = workspace.rootYDoc.getMap('meta');
    workspace.rootYDoc.transact(() => meta.delete('pages'), { force: true });
    await engine.waitForUpdated(workspace.rootYDoc.guid);
    const updates = workspace.docCollection.slots.docListUpdated;
    const before = updates.observers.length;
    const reviewing = Promise.withResolvers();
    const reviewed = Promise.withResolvers();
    host.binding.permission = () => {
      reviewing.resolve();
      return reviewed.promise;
    };
    const saving = ctx.docs.create(ws);
    const check = assert.rejects(saving, { code: 'permission_denied' });
    check.catch(() => {});
    if (stage !== 'start') {
      await t.waitFor(() => assert(updates.observers.length > before));
    }
    if (stage === 'permission') {
      deliverList(workspace);
      await reviewing.promise;
    }
    host.grants.set(entry, capability, false);
    host.grants.set(entry, capability, true);
    reviewed.resolve(true);
    await check;
    assert.equal(updates.observers.length, before);
    if (stage !== 'permission') deliverList(workspace);
    assert.equal(workspace.docCollection.docs.size, 0);
  }
});

test('a list arriving during local loading still requires fresh create rights', async t => {
  for (const decision of [false, undefined]) {
    const { workspace, ctx, ws, engine, host } = await setup(t, true);
    const meta = workspace.rootYDoc.getMap('meta');
    workspace.rootYDoc.transact(() => meta.delete('pages'), { force: true });
    await engine.waitForUpdated(workspace.rootYDoc.guid);
    const local = Promise.withResolvers();
    const started = Promise.withResolvers();
    const original = engine.waitForDocLoaded.bind(engine);
    engine.waitForDocLoaded = async (...args) => {
      started.resolve();
      await local.promise;
      return original(...args);
    };
    host.binding.permission = async (_, action, id, mode) =>
      mode === 'fresh' ? decision : true;
    const saving = ctx.docs.create(ws);
    await started.promise;
    deliverList(workspace);
    local.resolve();
    await assert.rejects(saving, {
      code: decision === false ? 'permission_denied' : 'offline',
    });
    assert.equal(workspace.docCollection.docs.size, 0);
  }
});
