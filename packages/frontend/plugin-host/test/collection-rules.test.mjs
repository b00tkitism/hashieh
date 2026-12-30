import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app, sync } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { until } from './until.mjs';

const read = 'notes.read',
  write = 'workspace.write';
const setup = async (
  t,
  { cloud = false, capabilities = [read, write], ...rest } = {}
) => {
  const space = await collaboration(t, {
    cloud,
    personal: true,
    manifest: { capabilities },
    ...rest,
  });
  const { ctx, ws, server } = space;
  server.catalog = ({ only }, scope) => ({
    ...scope,
    ids: only.toSorted(),
    hasMore: false,
  });
  return {
    ...space,
    fields: ctx.properties,
    read: (id, opts) => ctx.collections.rules(ws, id, opts),
    update: (state, filters, opts) =>
      ctx.collections.updateRules(ws, state, filters, opts),
    preview: (id, filters, opts) =>
      ctx.collections.preview(ws, id, filters, opts),
    create: title => ctx.docs.create(ws, { title }),
  };
};
const system = (key, method, value) => ({
  type: 'system',
  key,
  method,
  ...(value !== undefined ? { value } : {}),
});
const property = (key, method, value) => ({
  ...system(key, method, value),
  type: 'property',
});
const sorted = items => items.toSorted();
async function populated(t, cloud = false) {
  const space = await setup(t, { cloud });
  const { ctx, ws, create } = space;
  const manual = await create('Picked'),
    a = await create('Tagged'),
    b = await create('بررسی'),
    other = await create('Other');
  const id = await ctx.collections.create(ws, {
    name: 'Read',
    docIds: [manual],
  });
  const tag = await ctx.tags.create(ws, { name: 'منتخب' });
  const score = await ctx.properties.create(ws, {
    name: 'Points',
    type: 'number',
    key: 'score',
  });
  await ctx.docs.updateMeta(ws, a, {
    tags: [tag],
    properties: { [score]: 50 },
  });
  await ctx.docs.updateMeta(ws, b, { tags: [tag], properties: { [score]: 5 } });
  const filters = [system('tags', 'include-all', tag)];
  return { ...space, id, a, b, other, manual, score, tag, filters };
}

test('read and preview native filters, preserve hand-picked notes, page results and apply without rewriting manual members', async t => {
  const { ctx, ws, read, preview, update, id, a, b, manual, score, filters } =
    await populated(t);
  assert(ctx.env.supports('collection-rules'));
  const current = await read(id);
  assert.equal(current.id, id);
  assert.deepEqual(current.filters, []);
  assert.deepEqual(Object.keys(current).sort(), ['filters', 'id', 'version']);
  const expected = sorted([a, b, manual]);
  const first = await preview(id, filters, { limit: 2 });
  assert.deepEqual(first, {
    items: expected.slice(0, 2),
    nextAfter: expected[1],
  });
  assert.deepEqual(await preview(id, filters, { after: first.nextAfter }), {
    items: [expected[2]],
  });
  assert.deepEqual(await read(id), current);
  assert.deepEqual(await ctx.collections.docs(ws, id), [manual]);
  const narrow = [...filters, property(score, '≥', '10')];
  const result = { items: sorted([manual, a]) };
  assert.deepEqual(await preview(id, narrow), result);
  const updated = await update(current, narrow);
  assert.notEqual(updated.version, current.version);
  assert.deepEqual(updated.filters, narrow);
  assert.deepEqual((await ctx.collections.list(ws))[0], {
    id,
    name: 'Read',
    docIds: [manual],
    filtered: true,
  });
  assert.deepEqual(sorted(await ctx.collections.docs(ws, id)), result.items);
  updated.filters.length = 0;
  narrow[1].value = '1000';
  assert.equal((await read(id)).filters[1].value, '10');
  await assert.rejects(update(current, []), { code: 'stale' });
  const again = await update(await read(id), []);
  assert.deepEqual(again.filters, []);
  assert.deepEqual(await ctx.collections.docs(ws, id), [manual]);
});

test('native edits and plugin edits are visible to each other, even when filtered stays true', async t => {
  const { ctx, ws, scope, read, update, id, a, b, manual, score, filters } =
    await populated(t);
  const store = scope.get(app.CollectionStore);
  const initial = await read(id);
  store.updateCollectionInfo(id, { rules: { filters } });
  await assert.rejects(update(initial, []), { code: 'stale' });
  const first = await read(id);
  assert.deepEqual(first.filters, filters);
  const changes = [],
    groups = [];
  const sub = ctx.collections.onDidChange(ws, () => changes.push(true));
  const watching = ctx.collections.watch(ws, id, ids =>
    groups.push(sorted(ids))
  );
  await until(() => groups.length > 0, 'watching native filters');
  assert.deepEqual(groups.at(-1), sorted([manual, a, b]));
  const next = await update(first, [property(score, '<', '20')]);
  await until(
    () => changes.length === 1 && groups.length === 2,
    'second filter event'
  );
  assert.deepEqual(groups.at(-1), sorted([manual, b]));
  assert.deepEqual(await update(next, next.filters), next);
  assert.equal(changes.length, 1);
  store.updateCollectionInfo(id, { rules: { filters: [] } });
  await until(() => groups.length === 3, 'reset by app');
  assert.deepEqual(groups.at(-1), [manual]);
  assert.deepEqual((await read(id)).filters, []);
  watching.dispose();
  sub.dispose();
});

test('a concurrent rule edit preserves changes to the collection name and manually included notes from another device', async t => {
  const one = await populated(t);
  const two = await setup(t, { from: one });
  await two.ctx.collections.list(two.ws);
  sync(one, two);
  const first = await one.read(one.id);
  const second = await two.read(one.id);
  await one.update(first, one.filters);
  await two.ctx.collections.rename(two.ws, one.id, 'Later');
  await two.ctx.collections.addDoc(two.ws, one.id, one.other);
  sync(one, two);
  for (const client of [one, two]) {
    const { ctx, ws } = client;
    assert.deepEqual((await client.read(one.id)).filters, one.filters);
    const rows = client.workspace.rootYDoc.getMap('setting').get('collections');
    assert.equal(rows.length, 1);
    assert.deepEqual((await ctx.collections.list(ws))[0], {
      id: one.id,
      name: 'Later',
      docIds: [one.manual, one.other],
      filtered: true,
    });
    assert.deepEqual(
      sorted(await ctx.collections.docs(ws, one.id)),
      sorted([one.manual, one.other, one.a, one.b])
    );
  }
  await assert.rejects(two.update(second, []), { code: 'stale' });
  await two.ctx.collections.remove(two.ws, one.id);
  await assert.rejects(two.read(one.id), { code: 'not_found' });
  await assert.rejects(two.update(second, []), { code: 'not_found' });
});

test('bad expressions, references and options cannot change a collection or silently broaden the preview', async t => {
  const { read, update, preview, id, score, tag, filters } = await populated(t);
  const prior = await read(id);
  for (const values of [
    null,
    {},
    [{ ...filters[0], unexpected: 1 }],
    [system('tags', 'include-all')],
    [property(score, '>', 'NaN')],
    [system('tags', 'include-all', tag + ',')],
    [system('tags', 'include-all', 'no-tag')],
    [system('favorite', 'is', 'maybe')],
    [system('journal', 'bogus')],
    [system('title', 'match', '')],
    [system('updatedAt', 'between', '2025-02-29,2026-02-28')],
    [system('createdAt', 'after', '2026-13-40')],
    [system('createdAt', 'between', '2026-12-31,2026-01-01')],
    [system('trash', 'is', 'true')],
    [property('missing', 'is', 'true')],
    [property(score, 'include-all', tag)],
    [property(score, 'is-empty', '3')],
    [system('docPrimaryMode', 'is', 'unsupported')],
    [system('pageWidth', 'is', 'bogus')],
    Array.from({ length: 51 }, () => filters[0]),
  ]) {
    await assert.rejects(preview(id, values), { code: 'invalid' });
    await assert.rejects(update(prior, values), { code: 'invalid' });
  }
  for (const opts of [
    { limit: 0 },
    { limit: 101 },
    { after: '..' },
    { signal: 'bad' },
    null,
  ])
    await assert.rejects(preview(id, filters, opts), { code: 'invalid' });
  await assert.rejects(preview(id, [system('shared', 'is', 'true')]), {
    code: 'missing_capability',
  });
  assert.deepEqual(await read(id), prior);
});

test('cloud results remove denied and trashed notes without leaking the next hidden ID', async t => {
  const {
    ctx,
    ws,
    read,
    preview,
    id,
    manual,
    server,
    a,
    b,
    filters,
    host,
    update,
  } = await populated(t, true);
  server.catalog = ({ only }, scope) => ({
    ...scope,
    ids: only.filter(id => id !== a && id !== manual).toSorted(),
    hasMore: false,
  });
  assert.deepEqual(await preview(id, filters, { limit: 1 }), { items: [b] });
  await ctx.docs.trash(ws, b);
  assert.deepEqual(await preview(id, filters), { items: [] });
  const prior = await read(id);
  server.access.permissions.Workspace_Organize_Read = false;
  await assert.rejects(read(id), { code: 'permission_denied' });
  await assert.rejects(preview(id, filters), { code: 'permission_denied' });
  server.access.permissions.Workspace_Organize_Read = true;
  for (const [allowed, code] of [
    [false, 'permission_denied'],
    [undefined, 'offline'],
  ]) {
    host.binding.permission = async (_, action, docId, mode) => {
      assert.equal(mode, 'fresh');
      assert.equal(action, 'Doc_Update');
      assert.equal(docId, ws.id);
      return allowed;
    };
    await assert.rejects(update(prior, filters), { code });
  }
  assert.deepEqual(await read(id), prior);
});

test('preview and update stop promptly on cancellation, grant loss and account changes', async t => {
  const space = await populated(t, true);
  const { read, id, server, preview, update, filters, host } = space;
  const initial = await read(id);
  for (const reason of ['abort', 'account', 'revoke']) {
    const start = Promise.withResolvers(),
      pending = Promise.withResolvers(),
      controller = new AbortController();
    server.before = async () => {
      start.resolve();
      await pending.promise;
    };
    const request =
      reason === 'abort'
        ? preview(id, filters, { signal: controller.signal })
        : update(initial, filters);
    await start.promise;
    if (reason === 'abort') controller.abort();
    if (reason === 'account') {
      server.account$.next({ id: 'bob' });
      server.account$.next({ id: 'alice' });
    }
    if (reason === 'revoke')
      host.grants.set(host.entries.get(plugin), [write], false);
    pending.resolve();
    await assert.rejects(
      request,
      reason === 'abort'
        ? { name: 'AbortError' }
        : { code: reason === 'account' ? 'closed' : 'permission_denied' }
    );
    server.before = undefined;
    assert.deepEqual(await read(id), initial);
  }
  const guest = await setup(t, { capabilities: [] });
  await assert.rejects(guest.read(id), { code: 'missing_capability' });
  await assert.rejects(guest.preview(id, []), { code: 'missing_capability' });
});
test('a failed legacy conversion cannot masquerade as an empty collection or lose a permission', async t => {
  const { workspace, read, id, update, scope } = await populated(t);
  const rows = workspace.rootYDoc.getMap('setting').get('collections');
  const replace = value =>
    workspace.rootYDoc.transact(() => {
      rows.delete(0, 1);
      rows.insert(0, [{ id, name: 'Old', allowList: [], ...value }]);
    });
  const published = {
    left: { name: 'Is Public' },
    funcName: 'is',
    args: [{ value: true }],
  };
  replace({ filterList: [published] });
  await assert.rejects(read(id), { code: 'missing_capability' });
  replace({
    filterList: [
      {
        left: { name: 'Is Favourited' },
        funcName: 'is',
        args: [{ value: true }],
      },
    ],
  });
  const state = await read(id);
  assert.deepEqual(state.filters, [system('favorite', 'is', 'true')]);
  assert.deepEqual(await read(id), state);
  const broken = [published, { left: { name: 'Tags' }, funcName: 'is empty' }];
  replace({ filterList: broken });
  await assert.rejects(read(id), { code: 'unavailable' });
  await assert.rejects(update(state, []), { code: 'unavailable' });
  scope.get(app.CollectionStore).updateCollectionInfo(id, { name: 'Rename' });
  assert.deepEqual(rows.get(0).filterList, broken);
  replace({ rules: 'oops' });
  await assert.rejects(read(id), { code: 'unavailable' });
  replace({ filterList: broken });
  scope
    .get(app.CollectionStore)
    .updateCollectionInfo(id, { rules: { filters: [] } });
  const cleared = await read(id);
  assert.deepEqual(cleared.filters, []);
  assert.notEqual(cleared.version, state.version);
});

test('a late native filter load cannot preview a deleted collection or a stale manual list', async t => {
  const { ctx, ws, host, workspace, preview, id, manual, other } =
    await populated(t);
  const documents = host.binding.documents(workspace);
  const load = documents.propertyLayout;
  documents.propertyLayout = async () => {
    await ctx.collections.addDoc(ws, id, other);
    return load();
  };
  const page = await preview(id, []);
  assert.deepEqual(page.items, sorted([manual, other]));
  documents.propertyLayout = async () => {
    await ctx.collections.remove(ws, id);
    return load();
  };
  await assert.rejects(preview(id, []), { code: 'not_found' });
});

test('member filters require consent by actual type even under another property ID and when replaced', async t => {
  const { scope, read, update, id } = await populated(t);
  const table = scope.get(app.WorkspaceDBService).db.docCustomPropertyInfo;
  table.create({ id: 'person', type: 'createdBy', name: 'Author' });
  const filters = [property('person', 'include', 'alice')];
  scope
    .get(app.CollectionStore)
    .updateCollectionInfo(id, { rules: { filters } });
  await assert.rejects(read(id), { code: 'missing_capability' });
  await assert.rejects(update({ id, version: 'old' }, []), {
    code: 'missing_capability',
  });
  table.update('person', { isDeleted: true });
  await assert.rejects(read(id), { code: 'missing_capability' });
});

test('an open native collection editor retains changed rules on a manual-only save and refuses conflicting drafts', async t => {
  const { scope, id, read, update, filters, manual, other, ctx, ws } =
    await populated(t);
  const store = scope.get(app.CollectionStore);
  const initial = {
    id,
    name: 'Read',
    rules: { filters: [] },
    allowList: [manual],
  };
  const changed = await update(await read(id), filters);
  assert.equal(
    store.saveDraft(initial, { ...initial, allowList: [manual, other] }),
    true
  );
  assert.deepEqual(await read(id), changed);
  const conflicting = {
    ...initial,
    rules: { filters: [system('favorite', 'is', 'true')] },
  };
  assert.equal(store.saveDraft(initial, conflicting), false);
  assert.deepEqual(await read(id), changed);
  const fresh = { ...initial, rules: { filters } };
  assert.equal(
    store.saveDraft(fresh, { ...fresh, name: 'Later', allowList: [] }),
    true
  );
  assert.deepEqual((await ctx.collections.list(ws))[0], {
    id,
    name: 'Later',
    filtered: true,
    docIds: [other],
  });
  await ctx.collections.remove(ws, id);
  assert.equal(store.saveDraft(initial, conflicting), false);
});

test('preview waits for the title index and releases subscription and indexing work on stop', async t => {
  const { preview, host, workspace, id, manual } = await populated(t);
  const core = host.binding.organisation(workspace);
  let stopCount = 0,
    waited = 0;
  core.collections.preview = (_filters, manual, next) => {
    next(manual);
    return () => stopCount++;
  };
  core.collections.waitForTitles = async () => {
    waited++;
  };
  const title = [system('title', 'match', 'Doc')];
  assert.deepEqual(await preview(id, title), { items: [manual] });
  assert.equal(waited, 1);
  assert.equal(stopCount, 1);
  const controller = new AbortController();
  const index = Promise.withResolvers();
  core.collections.waitForTitles = signal => {
    index.resolve(signal);
    return new Promise(() => {});
  };
  const pending = preview(id, title, { signal: controller.signal });
  const signal = await index.promise;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(signal.aborted, true);
  assert.equal(stopCount, 1);
  core.collections.preview = () => {
    throw new Error('private details');
  };
  await assert.rejects(preview(id, []), { code: 'unavailable' });
});

test('the first shared-status preview reads the server and never relies on a stale device cache', async t => {
  const { server, preview, create, ctx, ws } = await setup(t, {
    cloud: true,
    capabilities: [read, write, 'links.read'],
  });
  const picked = await create('picked'),
    linked = await create('public'),
    other = await create('private');
  const id = await ctx.collections.create(ws, {
    name: 'Shared',
    docIds: [picked],
  });
  let shared = [{ id: linked, mode: 'Page' }];
  server.gql = async ({ variables, context }) => {
    assert.equal(variables.workspaceId, ws.id);
    assert(context.signal);
    return { workspace: { publicDocs: shared } };
  };
  const published = [system('shared', 'is', 'true')];
  assert.deepEqual(
    (await preview(id, published)).items,
    sorted([picked, linked])
  );
  assert.deepEqual(
    (await preview(id, [system('shared', 'is', 'false')])).items,
    sorted([picked, other])
  );
  shared = [];
  assert.deepEqual((await preview(id, published)).items, [picked]);
  server.gql = () => Promise.reject(new Error('offline'));
  await assert.rejects(preview(id, published));
});
