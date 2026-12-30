import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app, sync } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'notes.read';
const write = 'favorites.write';
const capabilities = [read, write, 'workspace.write'];
const target = (kind, targetId) => ({ kind, targetId });
async function open(
  t,
  { cloud = false, grants = capabilities, ...options } = {}
) {
  const space = await collaboration(t, {
    cloud,
    personal: true,
    manifest: { capabilities: grants },
    ...options,
  });
  const { ctx, ws, scope, server } = space;
  const native = scope.get(app.FavoriteService).favoriteList;
  const table = () =>
    scope.get(app.WorkspaceDBService).userdataDB$.value.favorite;
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.toSorted(),
    hasMore: false,
  });
  return {
    ...space,
    native,
    table,
    page: opts => ctx.favorites.page(ws, opts),
    add: (item, opts) => ctx.favorites.add(ws, item, opts),
    move: (entry, opts) => ctx.favorites.move(ws, entry, opts),
    remove: (entry, opts) => ctx.favorites.remove(ws, entry, opts),
  };
}
async function setup(t, cloud = false) {
  const space = await open(t, { cloud });
  const { ctx, ws } = space;
  const tag = target('tag', await ctx.tags.create(ws, { name: 'آماده' }));
  const folder = target(
    'folder',
    await ctx.folders.create(ws, { name: 'پروژه' })
  );
  const doc = target('doc', await ctx.docs.create(ws, { title: 'Note' }));
  const collection = target(
    'collection',
    await ctx.collections.create(ws, { name: 'Mixed', docIds: [doc.targetId] })
  );
  return { ...space, tag, folder, doc, collection };
}
const ids = items => items.map(({ targetId }) => targetId);
const nativeIds = native => native.sortedList$.value.map(row => row.id);

test('personal favorites include all native targets, page in sidebar order and move relative to either side', async t => {
  const {
    ctx,
    ws,
    tag,
    folder,
    doc,
    collection,
    native,
    add,
    move,
    page,
    remove,
  } = await setup(t);
  assert(ctx.env.supports('ordered-favorites'));
  assert.deepEqual(await page(), { items: [] });
  const a = await add(doc);
  const b = await add(tag);
  const c = await add(collection, { after: a });
  const d = await add(folder, { before: c });
  assert.deepEqual(await add(tag, { after: d }), b);
  assert.equal(ctx.docs.meta(ws, [doc.targetId])[0].favorite, true);
  assert.deepEqual(Object.keys(a).sort(), ['kind', 'targetId', 'version']);
  assert.deepEqual(await page({ limit: 2 }), { items: [b, a], nextAfter: a });
  assert.deepEqual(await page({ after: a, limit: 2 }), { items: [d, c] });
  const old = await move(a, { before: b });
  assert.notEqual(old.version, a.version);
  const first = await move(old, { after: d });
  assert.deepEqual(await page(), { items: [b, d, first, c] });
  assert.deepEqual(nativeIds(native), ids([b, d, first, c]));
  assert.equal(await remove(first), 'removed');
  assert.equal(await remove(first), 'absent');
  assert.equal(ctx.docs.meta(ws, [doc.targetId])[0].favorite, false);
  assert.equal(ctx.docs.title(ws, doc.targetId), 'Note');
  assert.equal(await remove(b), 'removed');
  assert((await ctx.tags.list(ws)).some(t => t.id === b.targetId));
  assert.equal(await remove(c), 'removed');
  assert.deepEqual(await ctx.collections.docs(ws, c.targetId), [doc.targetId]);
  assert.equal(await remove(d), 'removed');
  assert.equal((await ctx.folders.tree(ws))[0].id, d.targetId);
  assert.deepEqual(await page(), { items: [] });
});

test('reject invalid requests, stale moves, stale cursors and replaced items including the same position', async t => {
  const { tag, folder, collection, add, move, page, remove, native } =
    await setup(t);
  for (const opts of [
    { limit: 0 },
    { limit: 1.2 },
    { limit: 101 },
    { after: tag },
    { signal: 1 },
    null,
  ]) {
    await assert.rejects(page(opts), { code: 'invalid' });
  }
  for (const item of [
    { ...tag, index: 'a0' },
    target('bogus', 'id'),
    target('tag', ''),
    null,
  ]) {
    await assert.rejects(add(item), { code: 'invalid' });
  }
  await assert.rejects(add(target('collection', tag.targetId)), {
    code: 'not_found',
  });
  const first = await add(tag);
  const other = await add(folder);
  assert.deepEqual(await add(first), first);
  for (const opts of [
    { before: first, after: other },
    {},
    { after: tag },
    { before: other },
  ]) {
    await assert.rejects(move(other, opts), { code: 'invalid' });
  }
  const position = native.sortedList$.value[1].index;
  native.remove('tag', tag.targetId);
  native.add('tag', tag.targetId, position);
  for (const request of [
    () => add(first),
    () => move(first, { after: other }),
    () => page({ after: first }),
    () => add(collection, { before: first }),
    () => remove(first),
    () => move(other, { after: first }),
  ])
    await assert.rejects(request(), { code: 'stale' });
  const [a, b] = (await page()).items;
  assert.notEqual(b.version, first.version);
  await assert.rejects(remove({ ...a, version: b.version }), { code: 'stale' });
  assert.deepEqual(nativeIds(native), ids([other, first]));
});

test('two devices merge independent writes with tied keys, refuse ambiguous insertion and discard an outdated move', async t => {
  const a = await setup(t);
  const b = await open(t, { from: a });
  await b.page();
  sync(a, b);
  a.native.add('tag', a.tag.targetId, 'a0');
  const [first] = (await a.page()).items;
  b.native.add('folder', a.folder.targetId, 'a0');
  sync(a, b);
  const [one, two] = (await a.page()).items;
  assert.deepEqual(ids([one, two]), ids([a.folder, a.tag]));
  assert.deepEqual(ids((await b.page()).items), ids([one, two]));
  assert.deepEqual(nativeIds(a.native), nativeIds(b.native));
  await assert.rejects(a.add(a.collection, { after: one }), {
    code: 'conflict',
  });
  const [left, right] = (await b.page()).items;
  await b.move(right, { before: left });
  await a.add(a.collection);
  sync(a, b);
  await assert.rejects(a.remove(first), { code: 'stale' });
  assert.deepEqual(nativeIds(a.native), nativeIds(b.native));
  assert.equal((await a.page()).items.length, 3);
});

test('ignore malformed, dangling, detached and trashed targets without deleting stored preferences', async t => {
  const {
    ctx,
    ws,
    tag,
    folder,
    doc,
    collection,
    native,
    table,
    add,
    page,
    scope,
  } = await setup(t);
  await add(tag);
  await add(folder);
  await add(doc);
  await add(collection);
  await ctx.docs.trash(ws, doc.targetId);
  await ctx.collections.remove(ws, collection.targetId);
  scope
    .get(app.WorkspaceDBService)
    .db.folders.update(folder.targetId, { parentId: folder.targetId });
  table().create({ key: 'tag:' + tag.targetId + ':suffix', index: 'a8' });
  assert.deepEqual(ids((await page()).items), [tag.targetId]);
  assert.equal(native.sortedList$.value.length, 5);
  await ctx.docs.restore(ws, doc.targetId);
  assert.deepEqual(ids((await page()).items), ids([doc, tag]));
});

test('read-only members can manage personal items, with no shared write grant and no other account data', async t => {
  const a = await setup(t, true);
  const b = await open(t, { cloud: true, grants: [read, write], from: a });
  const { server, table, add, remove, page, host } = b;
  host.binding.canWriteWorkspace = false;
  server.access.role = 'Reader';
  assert.equal(table().props.storageDocId, 'userdata$alice$favorite');
  const first = await add(a.tag);
  server.account$.next({ id: 'bob' });
  server.actor = 'bob';
  assert.equal(table().props.storageDocId, 'userdata$bob$favorite');
  assert.deepEqual(await page(), { items: [] });
  const second = await add(a.tag);
  assert.notEqual(first.version, second.version);
  await assert.rejects(remove(first), { code: 'stale' });
  assert.equal(await remove(second), 'removed');
  server.account$.next({ id: 'alice' });
  server.actor = 'alice';
  assert.deepEqual(await page(), { items: [first] });
  assert.equal(await remove(first), 'removed');
  assert.equal(a.table().find().length, 0);
});

test('cloud checks each candidate with the server, hides missing grants and never returns a hidden cursor', async t => {
  const { doc, tag, folder, server, calls, add, page, remove, native, host } =
    await setup(t, true);
  const bottom = await add(folder);
  const secret = await add(doc);
  const top = await add(tag);
  server.catalog = (_, audience) => ({ ...audience, ids: [], hasMore: false });
  assert.deepEqual(await page({ limit: 1 }), { items: [top], nextAfter: top });
  assert.deepEqual(await page({ after: top }), { items: [bottom] });
  await assert.rejects(remove(secret), { code: 'not_found' });
  await assert.rejects(add(doc), { code: 'not_found' });
  assert.deepEqual(nativeIds(native), ids([top, secret, bottom]));
  assert(
    calls.some(
      c =>
        c.name === 'workspace.documents.page' &&
        c.input.only.includes(doc.targetId)
    )
  );
  server.catalog = (_, audience) => ({
    ...audience,
    ids: ['outside'],
    hasMore: false,
  });
  await assert.rejects(page(), { code: 'unavailable' });
  server.catalog = (_, audience) => ({
    ...audience,
    ids: [doc.targetId],
    hasMore: false,
  });
  host.binding.access = {
    known: () => ({ read: 'denied' }),
    refresh() {},
    watch() {
      return () => {};
    },
  };
  assert.deepEqual(await page(), { items: [top, bottom] });
  server.access.permissions.Workspace_Sync = false;
  await assert.rejects(remove(top), { code: 'permission_denied' });
  await assert.rejects(page(), { code: 'permission_denied' });
  server.access.permissions.Workspace_Sync = true;
  server.access.permissions.Workspace_Read = false;
  await assert.rejects(page(), { code: 'permission_denied' });
  await assert.rejects(remove(top), { code: 'permission_denied' });
});

test('favorite writes end on abort, grant loss, account switch or local change during permission check', async t => {
  for (const reason of ['abort', 'account', 'revoke', 'change']) {
    const { host, server, add, tag, folder, native } = await setup(t, true);
    const start = Promise.withResolvers(),
      pending = Promise.withResolvers();
    const controller = new AbortController();
    server.before = async () => {
      start.resolve();
      await pending.promise;
    };
    const request = add(tag, { signal: controller.signal });
    await start.promise;
    if (reason === 'abort') controller.abort();
    if (reason === 'account') {
      server.account$.next({ id: 'bob' });
      server.account$.next({ id: 'alice' });
    }
    if (reason === 'revoke')
      host.grants.set(host.entries.get(plugin), [write], false);
    if (reason === 'change') native.add('folder', folder.targetId);
    pending.resolve();
    await assert.rejects(
      request,
      reason === 'abort'
        ? { name: 'AbortError' }
        : {
            code:
              reason === 'account'
                ? 'closed'
                : reason === 'change'
                  ? 'stale'
                  : 'permission_denied',
          }
    );
    assert.deepEqual(
      nativeIds(native),
      reason === 'change' ? [folder.targetId] : []
    );
  }
});

test('read and write consent are separate and local favorites work offline', async t => {
  const a = await setup(t);
  const reader = await open(t, { grants: [read], from: a });
  const writer = await open(t, { grants: [write], from: a });
  assert.deepEqual(await reader.page(), { items: [] });
  await assert.rejects(reader.add(a.tag), { code: 'missing_capability' });
  await assert.rejects(writer.page(), { code: 'missing_capability' });
  await assert.rejects(writer.add(a.tag), { code: 'missing_capability' });
  const remote = await setup(t, true);
  const original = Object.getOwnPropertyDescriptor(navigator, 'onLine');
  Object.defineProperty(navigator, 'onLine', {
    value: false,
    configurable: true,
  });
  try {
    await assert.rejects(remote.add(remote.tag), { code: 'offline' });
    await assert.rejects(remote.page(), { code: 'offline' });
    assert.equal(await a.remove(await a.add(a.tag)), 'removed');
  } finally {
    if (original) Object.defineProperty(navigator, 'onLine', original);
    else delete navigator.onLine;
  }
});
test('a change in editor mode during startup does not revoke a personal read, but a real refusal does', async t => {
  const { doc, add, page, host, server } = await setup(t, true);
  const item = await add(doc);
  server.before = async name => {
    if (name === 'workspace.access.get') host.binding.readOnly = true;
  };
  assert.deepEqual(await page(), { items: [item] });
  let allowed = true;
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: allowed ? only : [],
    hasMore: false,
  });
  server.before = async name => {
    if (name === 'workspace.access.get') allowed = false;
  };
  await assert.rejects(page(), { code: 'stale' });
  assert.deepEqual(await page(), { items: [] });
});

test('bulk checks skip more than one batch of inaccessible notes and never return their identifiers', async t => {
  const { native, doc, page, server, calls, host } = await setup(t, true);
  const has = host.binding.hasDocument.bind(host.binding);
  host.binding.hasDocument = id => id.startsWith('no-') || has(id);
  for (let i = 0; i < 135; i++) native.add('doc', 'no-' + i, 'a0');
  native.add('doc', doc.targetId, 'a1');
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.filter(id => !id.startsWith('no-')),
    hasMore: false,
  });
  const result = await page({ limit: 1 });
  assert.deepEqual(ids(result.items), [doc.targetId]);
  assert.equal(result.nextAfter, undefined);
  const batches = calls
    .filter(c => c.name === 'workspace.documents.page')
    .map(c => c.input.only.length);
  assert.deepEqual(batches.slice(0, 2), [100, 36]);
  assert(batches.length <= 3);
});
test('a failed local write cannot pass as a saved retry and a pending folder cannot be favorited', async t => {
  const { engine, table, scope, tag, add, remove, folder, native } =
    await setup(t);
  const local = engine.localState.bind(engine);
  const first = await add(tag);
  const personal = table().props.storageDocId;
  const folders = scope.get(app.WorkspaceDBService).db.folders.props
    .storageDocId;
  engine.localState = id =>
    id === personal
      ? { ...local(id), updating: true, localError: 'failed' }
      : local(id);
  await assert.rejects(add(tag), { code: 'unavailable' });
  engine.localState = local;
  await remove(first);
  engine.localState = id =>
    id === personal
      ? { ...local(id), updating: true, localError: 'failed' }
      : local(id);
  await assert.rejects(remove(first), { code: 'unavailable' });
  engine.localState = id =>
    id === folders ? { ...local(id), updating: true } : local(id);
  await assert.rejects(add(folder), { code: 'busy' });
  assert.deepEqual(nativeIds(native), []);
});

test('if sync stops during the last access check, a fresh reply cannot authorize a favorite edit', async t => {
  const { doc, add, native, server, engine, scope } = await setup(t, true);
  const folders = scope.get(app.WorkspaceDBService).db.folders.props
    .storageDocId;
  const local = engine.localState.bind(engine);
  server.catalog = ({ only }, audience) => {
    engine.localState = id =>
      id === folders ? { ...local(id), updating: true } : local(id);
    return { ...audience, ids: only, hasMore: false };
  };
  await assert.rejects(add(doc), { code: 'busy' });
  assert.deepEqual(nativeIds(native), []);
});
