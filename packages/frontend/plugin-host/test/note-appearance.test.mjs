import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app, sync } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'notes.read',
  write = 'workspace.write';
const setup = async (
  t,
  { cloud = false, capabilities = [read, write], ...extra } = {}
) => {
  const space = await collaboration(t, {
    cloud,
    hostClass: app.Host,
    personal: true,
    manifest: { capabilities },
    ...extra,
  });
  const { ctx, ws, scope, server } = space;
  server.catalog = ({ only }, scope) => ({
    ...scope,
    ids: only.toSorted(),
    hasMore: false,
  });
  return {
    ...space,
    db: scope.get(app.WorkspaceDBService).db,
    create: () => ctx.docs.create(ws, { title: 'روشن' }),
    get: (id, options) => ctx.appearance.get(ws, id, options),
    update: (state, patch, options) =>
      ctx.appearance.update(ws, state, patch, options),
  };
};
const emoji = { type: 'emoji', unicode: '👩🏽‍💻' };
const drawn = { type: 'affine-icon', name: 'BagPanel', color: 'blue' };
test('note icons use the native palette and emoji picker and display fields stay native', async t => {
  const { ctx, ws, db, get, update, create } = await setup(t);
  assert(ctx.env.supports('note-appearance'));
  const all = await ctx.appearance.icons();
  assert(all.names.includes(drawn.name));
  assert.deepEqual(all.colors, [
    'red',
    'orange',
    'yellow',
    'green',
    'teal',
    'blue',
    'purple',
    'magenta',
    'grey',
  ]);
  all.names.length = 0;
  assert((await ctx.appearance.icons()).names.length > 100);
  const id = await create();
  const first = await get(id);
  assert.deepEqual(first, {
    id,
    icon: null,
    version: first.version,
    pageWidth: null,
    whiteboardTheme: db.docProperties.get(id).edgelessColorTheme ?? 'system',
  });
  assert(first.version);
  const next = await update(first, {
    icon: emoji,
    pageWidth: 'fullWidth',
    whiteboardTheme: 'dark',
  });
  assert.deepEqual(next, {
    id,
    icon: emoji,
    version: next.version,
    pageWidth: 'fullWidth',
    whiteboardTheme: 'dark',
  });
  assert.notEqual(first.version, next.version);
  assert.deepEqual(await get(id), next);
  assert.deepEqual(db.explorerIcon.get('doc:' + id).icon, emoji);
  assert.equal(db.docProperties.get(id).pageWidth, 'fullWidth');
  assert.equal(db.docProperties.get(id).edgelessColorTheme, 'dark');
  assert.equal(ctx.docs.meta(ws, [id])[0].title, 'روشن');
  await assert.rejects(update(first, { icon: null }), { code: 'stale' });
  const symbol = await update(next, { icon: drawn });
  assert.deepEqual((await get(id)).icon, drawn);
  assert.equal(db.explorerIcon.get('doc:' + id).icon.name, drawn.name);
  assert.equal(db.docProperties.get(id).pageWidth, 'fullWidth');
  assert.deepEqual(await update(symbol, { icon: drawn }), symbol);
  const cleared = await update(symbol, {
    icon: null,
    pageWidth: null,
    whiteboardTheme: 'system',
  });
  assert.deepEqual(cleared, {
    id,
    version: cleared.version,
    icon: null,
    pageWidth: null,
    whiteboardTheme: 'system',
  });
  assert(!db.explorerIcon.get('doc:' + id));
  assert.equal((await get(id)).pageWidth, null);
});

test('reject unknown images, CSS, invalid themes and changes to other system properties without any write', async t => {
  const { create, get, update, db } = await setup(t);
  const id = await create();
  const before = await get(id);
  for (const patch of [
    {},
    { icon: undefined },
    { icon: { ...emoji, unicode: 'hello' } },
    { icon: { ...emoji, unicode: '🟩🟩' } },
    { icon: { ...drawn, name: 'NonexistentPanel' } },
    { icon: { ...drawn, color: 'url(example)' } },
    { icon: { type: 'blob', blob: 'url' } },
    { icon: { ...emoji, id } },
    { pageWidth: 'wider' },
    { whiteboardTheme: 'original' },
    { pageWidth: 'standard', title: 'other' },
  ])
    await assert.rejects(update(before, patch), { code: 'invalid' });
  assert.deepEqual(await get(id), before);
  db.explorerIcon.create({
    id: 'doc:' + id,
    icon: { type: 'future', private: 'redacted' },
  });
  const unsupported = await get(id);
  assert.deepEqual(unsupported.icon, { type: 'unsupported' });
  await update(unsupported, { pageWidth: 'standard' });
  assert.equal(db.explorerIcon.get('doc:' + id).icon.private, 'redacted');
});

test('resetting width clears a legacy override in both the note and its observers', async t => {
  const { create, get, update, workspace, scope } = await setup(t);
  const id = await create();
  const Y = app.modules.yjs;
  const legacy = workspace.rootYDoc.getMap('affine:workspace-properties');
  const pages = new Y.Map();
  legacy.set('pageProperties', pages);
  pages.set(id, new Y.Map([['system', { pageWidth: { value: 'fullWidth' } }]]));
  const initial = await get(id);
  assert.equal(initial.pageWidth, 'fullWidth');
  const entry = scope.get(app.DocsService).list.doc$(id).value;
  const seen = [];
  const sub = entry.properties$.subscribe(props => seen.push(props.pageWidth));
  t.after(() => sub.unsubscribe());
  const reset = await update(initial, { pageWidth: null });
  assert.equal(reset.pageWidth, null);
  assert.equal((await get(id)).pageWidth, null);
  assert(!seen.at(-1));
});

test('a failed native icon save does not keep a partial change to page width or theme', async t => {
  const { create, get, update, scope } = await setup(t);
  const id = await create();
  const before = await get(id);
  const service = scope.get(app.ExplorerIconService);
  const setIcon = service.setIcon.bind(service);
  service.setIcon = () => {
    throw new Error('injected failure');
  };
  await assert.rejects(
    update(before, {
      icon: emoji,
      pageWidth: 'fullWidth',
      whiteboardTheme: 'dark',
    }),
    { code: 'unavailable' }
  );
  service.setIcon = setIcon;
  const after = await get(id);
  assert.equal(after.pageWidth, before.pageWidth);
  assert.equal(after.whiteboardTheme, before.whiteboardTheme);
  assert.deepEqual(after.icon, before.icon);
});

test('a different native icon revision is stale even when it has the same value', async t => {
  const { create, get, update, db } = await setup(t);
  const id = await create();
  const state = await update(await get(id), { icon: emoji });
  db.explorerIcon.create({ id: 'doc:' + id, icon: emoji });
  await assert.rejects(update(state, { icon: null }), { code: 'stale' });
  const revised = await get(id);
  db.docProperties.create({ id, pageWidth: 'fullWidth' });
  await assert.rejects(update(revised, { whiteboardTheme: 'light' }), {
    code: 'stale',
  });
});

test('clearing just the icon in the native app invalidates the previous revision', async t => {
  const { create, get, update, scope } = await setup(t);
  const id = await create();
  const prior = await update(await get(id), { icon: emoji });
  scope
    .get(app.ExplorerIconService)
    .setIcon({ where: 'doc', id, icon: undefined });
  const cleared = await get(id);
  assert.equal(cleared.icon, null);
  assert.notEqual(cleared.version, prior.version);
  await assert.rejects(update(prior, { icon: drawn }), { code: 'stale' });
  assert.deepEqual(await get(id), cleared);
});

test('a different account cannot reuse another reader’s revision even with edit rights', async t => {
  const { create, get, update, server } = await setup(t, { cloud: true });
  const id = await create();
  const alice = await get(id);
  server.account$.next({ id: 'bob', label: 'Bob' });
  server.actor = 'bob';
  await assert.rejects(update(alice, { icon: drawn }), { code: 'stale' });
  const bob = await get(id);
  assert.notEqual(alice.version, bob.version);
  assert.equal(bob.icon, null);
  assert.deepEqual((await update(bob, { icon: drawn })).icon, drawn);
});

test('switching back without an intervening plugin read also expires existing revisions', async t => {
  const { create, get, update, server, host } = await setup(t, { cloud: true });
  const id = await create();
  const prior = await get(id);
  let open = 0;
  const subscribe = server.account$.subscribe.bind(server.account$);
  server.account$.subscribe = (...args) => {
    const sub = subscribe(...args);
    open++;
    sub.add(() => open--);
    return sub;
  };
  for (let i = 0; i < 5; i++) assert.deepEqual(await get(id), prior);
  assert.equal(open, 0);
  server.account$.next({ id: 'bob', label: 'Bob' });
  server.account$.next({ id: 'alice', label: 'Alice' });
  await assert.rejects(update(prior, { icon: drawn }), { code: 'stale' });
  const current = await get(id);
  assert.equal(current.icon, null);
  assert(open > 0);
  host.grants.set(host.entries.get(plugin), [read], false);
  assert.equal(open, 0);
});

test('a later known note denial wins while awaiting the workspace permission', async t => {
  const { create, get, update, host, ws, db } = await setup(t, { cloud: true });
  const id = await create();
  const before = await get(id);
  const resume = Promise.withResolvers();
  const answered = Promise.withResolvers();
  let write = 'allowed';
  host.binding.access = {
    ...host.binding.access,
    known: (_workspace, key) => ({
      read: 'allowed',
      write: key === id ? write : 'allowed',
    }),
    refresh() {},
  };
  host.binding.permission = async (_workspace, _action, key) => {
    if (key === ws.id) return resume.promise;
    answered.resolve();
    return true;
  };
  assert.notEqual(host.binding.activeDocId, id);
  const pending = update(before, { icon: drawn });
  await Promise.race([answered.promise, pending]);
  write = 'denied';
  resume.resolve(true);
  await assert.rejects(pending, { code: 'permission_denied' });
  assert(!db.explorerIcon.get('doc:' + id));
});

test('different devices merge independent display fields and leave other properties alone', async t => {
  const a = await setup(t);
  const id = await a.create();
  const initial = await a.update(await a.get(id), {
    icon: emoji,
    whiteboardTheme: 'dark',
  });
  const b = await setup(t, { from: a });
  sync(a, b);
  const other = await b.get(id);
  assert.deepEqual(other.icon, emoji);
  await a.update(initial, { icon: drawn });
  await b.update(other, {
    icon: emoji,
    pageWidth: 'fullWidth',
    whiteboardTheme: 'light',
  });
  sync(a, b);
  for (const { get } of [a, b]) {
    const state = await get(id);
    assert.deepEqual(state.icon, drawn);
    assert.equal(state.pageWidth, 'fullWidth');
    assert.equal(state.whiteboardTheme, 'light');
  }
});

test('cloud updates require current note and workspace rights and stop after revocation', async t => {
  const { create, get, update, host, ws, server } = await setup(t, {
    cloud: true,
  });
  const id = await create();
  const initial = await get(id);
  const checks = [];
  for (const rejected of [id, ws.id]) {
    host.binding.permission = async (_, action, key, mode) => {
      checks.push(key);
      assert.equal(action, 'Doc_Update');
      assert.equal(mode, 'fresh');
      return key !== rejected;
    };
    await assert.rejects(update(initial, { icon: drawn }), {
      code: 'permission_denied',
    });
  }
  assert(checks.includes(id) && checks.includes(ws.id));
  host.binding.permission = async () => undefined;
  await assert.rejects(update(initial, { pageWidth: null }), {
    code: 'offline',
  });
  host.binding.permission = async () => true;
  const normal = server.catalog;
  server.catalog = (_, scope) => ({ ...scope, ids: [], hasMore: false });
  await assert.rejects(get(id), { code: 'permission_denied' });
  await assert.rejects(update(initial, { icon: drawn }), {
    code: 'permission_denied',
  });
  server.catalog = normal;
  assert.deepEqual(await get(id), initial);
  const started = Promise.withResolvers();
  host.binding.permission = async () => {
    started.resolve();
    return new Promise(() => {});
  };
  const pending = update(initial, { icon: drawn });
  await Promise.race([
    started.promise,
    pending.then(() => assert.fail('write occurred')),
  ]);
  host.grants.set(host.entries.get(plugin), [write], false);
  await assert.rejects(pending, { code: 'permission_denied' });
  assert.deepEqual(await get(id), initial);
});

test('a removed note, a cancelled request and a missing capability cannot change native appearance', async t => {
  const { ctx, ws, create, get, update } = await setup(t);
  const id = await create();
  const state = await get(id);
  await assert.rejects(get(id, { signal: AbortSignal.abort() }), {
    name: 'AbortError',
  });
  await assert.rejects(
    update(state, { icon: emoji }, { signal: AbortSignal.abort() }),
    { name: 'AbortError' }
  );
  await ctx.docs.trash(ws, id);
  await assert.rejects(get(id), { code: 'not_found' });
  await assert.rejects(update(state, { icon: emoji }), { code: 'not_found' });
  const reader = await setup(t, { capabilities: [read] });
  await assert.rejects(reader.update(state, { icon: emoji }), {
    code: 'missing_capability',
  });
  const guest = await setup(t, { capabilities: [] });
  await assert.rejects(guest.get(id), { code: 'missing_capability' });
});
