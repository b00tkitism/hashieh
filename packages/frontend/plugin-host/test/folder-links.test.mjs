import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app, sync } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { until } from './until.mjs';

const capabilities = ['workspace.write'];
const open = (t, options = {}) =>
  collaboration(t, { cloud: false, manifest: { capabilities }, ...options });
async function setup(t, cloud = false) {
  const space = await open(t, { cloud });
  const { ctx, ws } = space;
  const folder = await ctx.folders.create(ws, { name: 'پروژه' });
  const doc = await ctx.docs.create(ws, { title: 'Note' });
  const tag = await ctx.tags.create(ws, { name: 'آماده' });
  const collection = await ctx.collections.create(ws, {
    name: 'Collection',
    docIds: [doc],
  });
  const entries = async () =>
    (await ctx.folders.tree(ws)).find(f => f.id === folder).entries;
  const link = (kind, targetId, position) =>
    ctx.folders.addLink(ws, folder, { kind, targetId }, position);
  return { ...space, folder, doc, tag, collection, entries, link };
}

test('mixed folder links keep native order and identifiers and detach without removing their targets', async t => {
  const { ctx, ws, folder, doc, tag, collection, entries, link, scope } =
    await setup(t);
  assert(ctx.env.supports('folder-links'));
  let changes = 0;
  const sub = ctx.folders.onDidChange(ws, () => changes++);
  const note = await ctx.folders.addDoc(ws, folder, doc);
  const end = await link('collection', collection);
  const middle = await link('tag', tag, { before: end });
  assert.equal(await link('tag', tag, { before: note }), middle);
  assert.equal(await link('doc', doc), note);
  await until(() => changes > 0, 'folder change');
  const links = [
    { kind: 'doc', targetId: doc, id: note },
    { kind: 'tag', targetId: tag, id: middle },
    { kind: 'collection', targetId: collection, id: end },
  ];
  assert.deepEqual(await entries(), links);
  const store = scope.get(app.WorkspaceDBService).db.folders;
  assert.deepEqual(
    store
      .find({ parentId: folder })
      .sort((a, b) => (a.index < b.index ? -1 : 1))
      .map(row => [row.id, row.type, row.data]),
    links.map(l => [l.id, l.kind, l.targetId])
  );
  await ctx.folders.move(ws, end, { before: note });
  assert.deepEqual(
    (await entries()).map(v => v.id),
    [end, note, middle]
  );
  for (const entry of links) {
    assert.equal(await ctx.folders.removeLink(ws, folder, entry), 'removed');
    assert.equal(await ctx.folders.removeLink(ws, folder, entry), 'absent');
  }
  assert.deepEqual(await entries(), []);
  assert((await ctx.tags.list(ws)).some(t => t.id === tag));
  assert.deepEqual(await ctx.collections.docs(ws, collection), [doc]);
  assert.equal(ctx.docs.title(ws, doc), 'Note');
  sub.dispose();
});

test('reject invalid, unrecognized, moved or changed link targets, and ambiguous positions', async t => {
  const { ctx, ws, folder, tag, collection, entries, link } = await setup(t);
  const other = await ctx.folders.create(ws, { name: 'Somewhere else' });
  for (const kind of ['folder', 'unsupported', null])
    await assert.rejects(link(kind, tag), { code: 'invalid' });
  for (const [kind, target] of [
    ['collection', tag],
    ['tag', collection],
    ['doc', 'removed'],
  ])
    await assert.rejects(link(kind, target), { code: 'not_found' });
  await assert.rejects(link('tag', tag, { before: other }), {
    code: 'not_found',
  });
  await assert.rejects(link('tag', tag, { before: other, after: other }), {
    code: 'invalid',
  });
  assert.deepEqual(await entries(), []);
  const id = await link('tag', tag);
  const ref = { id, kind: 'tag', targetId: tag };
  const remove = (f, l) => ctx.folders.removeLink(ws, f, l);
  await assert.rejects(remove(folder, { ...ref, id: other }), {
    code: 'stale',
  });
  await assert.rejects(remove(folder, { ...ref, targetId: collection }), {
    code: 'stale',
  });
  await assert.rejects(remove(folder, { ...ref, kind: 'collection' }), {
    code: 'stale',
  });
  await ctx.folders.move(ws, id, { parentId: other });
  await assert.rejects(remove(folder, ref), { code: 'stale' });
  assert.equal(await remove(other, ref), 'removed');
  assert.equal((await ctx.folders.tree(ws)).length, 2);
});

test('two devices add independent tag and collection links, then remove only one', async t => {
  const a = await setup(t);
  const b = await open(t, { from: a });
  sync(a, b);
  const one = await a.link('tag', a.tag);
  const two = await b.ctx.folders.addLink(b.ws, a.folder, {
    kind: 'collection',
    targetId: a.collection,
  });
  sync(a, b);
  const keys = () => a.entries().then(rows => rows.map(v => v.id));
  assert.deepEqual((await keys()).sort(), [one, two].sort());
  assert.deepEqual(
    await a.ctx.folders.tree(a.ws),
    await b.ctx.folders.tree(b.ws)
  );
  await b.ctx.folders.removeLink(b.ws, a.folder, {
    id: one,
    kind: 'tag',
    targetId: a.tag,
  });
  await a.ctx.collections.rename(a.ws, a.collection, 'Kept');
  sync(a, b);
  assert.deepEqual(await keys(), [two]);
  assert.equal((await b.ctx.collections.list(b.ws))[0].name, 'Kept');
});

test('links refuse denied, unknown and changed access, cancellation and closed accounts', async t => {
  const { host, folder, link, tag, entries, server } = await setup(t, true);
  const no = await open(t, { manifest: { capabilities: [] } });
  await assert.rejects(
    no.ctx.folders.addLink(no.ws, folder, { kind: 'tag', targetId: tag }),
    { code: 'missing_capability' }
  );
  for (const [allowed, code] of [
    [false, 'permission_denied'],
    [undefined, 'offline'],
  ]) {
    host.binding.permission = async () => allowed;
    await assert.rejects(link('tag', tag), { code });
  }
  for (const reason of ['abort', 'account', 'revoke']) {
    const start = Promise.withResolvers(),
      pending = Promise.withResolvers();
    const controller = new AbortController();
    host.binding.permission = async (workspace, action, id, mode) => {
      assert.equal(mode, 'fresh');
      start.resolve();
      return pending.promise;
    };
    const request = link('tag', tag, { signal: controller.signal });
    await start.promise;
    if (reason === 'abort') controller.abort();
    if (reason === 'account') {
      server.account$.next({ id: 'bob' });
      server.account$.next({ id: 'alice' });
    }
    if (reason === 'revoke')
      host.grants.set(host.entries.get(plugin), capabilities, false);
    pending.resolve(true);
    await assert.rejects(
      request,
      reason === 'abort'
        ? { name: 'AbortError' }
        : { code: reason === 'account' ? 'closed' : 'permission_denied' }
    );
    assert.deepEqual(await entries(), []);
  }
});

test('native order and folder tree agree on ties and a requested position never falls through to the end', async t => {
  const { ctx, ws, entries, folder, link, tag, doc, collection, scope } =
    await setup(t);
  const store = scope.get(app.WorkspaceDBService).db.folders;
  const native = scope
    .get(app.OrganizeService)
    .folderTree.folderNode$(folder).value;
  store.create({
    id: 'aa',
    parentId: folder,
    type: 'doc',
    data: doc,
    index: 'a0',
  });
  store.create({
    id: 'zz',
    parentId: folder,
    type: 'tag',
    data: tag,
    index: 'a0',
  });
  assert.deepEqual(
    (await entries()).map(item => item.id),
    ['aa', 'zz']
  );
  assert.deepEqual(
    native.sortedChildren$.value.map(node => node.id),
    ['aa', 'zz']
  );
  await assert.rejects(link('collection', collection, { before: 'zz' }), {
    code: 'conflict',
  });
  assert.equal((await ctx.folders.tree(ws))[0].entries.length, 2);
});

test('a late read permission cannot outlive a workspace write refusal', async t => {
  const { host, link, doc, entries } = await setup(t, true);
  const start = Promise.withResolvers(),
    pending = Promise.withResolvers();
  host.binding.docReadPermission = () => {
    start.resolve();
    return pending.promise;
  };
  host.binding.permission = async () => true;
  const attempt = link('doc', doc);
  await start.promise;
  host.binding.canWriteWorkspace = false;
  host.binding.accessChanged.emit();
  pending.resolve(true);
  await assert.rejects(attempt, { code: 'permission_denied' });
  assert.deepEqual(await entries(), []);
});

test('timed out local and cloud folder link requests release pending database reads', async t => {
  const spaces = await Promise.all([setup(t), setup(t, true)]);
  const signals = [];
  const jobs = spaces.map(({ host, workspace, link, tag }) => {
    const core = host.binding.organisation(workspace);
    core.ready = signal =>
      new Promise((_, reject) => {
        signals.push(signal);
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      });
    return assert.rejects(link('tag', tag), { code: 'timeout' });
  });
  await Promise.all(jobs);
  assert.deepEqual(
    signals.map(signal => signal.aborted),
    [true, true]
  );
});
