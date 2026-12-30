import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app, openWorkspace, sync } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const code = value => ({ code: value });
const settle = () => new Promise(setImmediate);

test('metadata is read and changed without opening the note', async t => {
  const { ctx, ws, take, workspace } = await openWorkspace(t);
  const id = await ctx.docs.create(ws, { title: 'Plan' });
  const work = await ctx.tags.create(ws, { name: 'Work', color: 'red' });
  const home = await ctx.tags.create(ws, { name: 'Home' });
  const define = (name, type) => ctx.properties.create(ws, { name, type });
  const text = await define('Author', 'text');
  const number = await define('Pages', 'number');
  const checkbox = await define('Read', 'checkbox');
  const date = await define('Due', 'date');
  take();

  await ctx.docs.updateMeta(ws, id, {
    title: 'Plans',
    tags: { add: [work, home] },
    properties: {
      [text]: 'Ada',
      [number]: 1.5,
      [checkbox]: false,
      [date]: '2026-12-31',
    },
    favorite: true,
    mode: 'edgeless',
    journal: '2026-12-24',
    template: true,
  });
  const [meta] = ctx.docs.meta(ws);
  const { createdAt, updatedAt, ...rest } = meta;
  assert.ok(createdAt && updatedAt);
  assert.deepEqual(rest, {
    id,
    title: 'Plans',
    createdBy: undefined,
    updatedBy: undefined,
    mode: 'edgeless',
    tags: [work, home],
    properties: {
      [text]: 'Ada',
      [number]: 1.5,
      [checkbox]: false,
      [date]: '2026-12-31',
    },
    favorite: true,
    journal: '2026-12-24',
    template: true,
    trashed: false,
    trashedAt: undefined,
  });
  const { spaceDoc } = workspace.docCollection.docs.get(id);
  const titles = [...spaceDoc.getMap('blocks').values()].flatMap(
    block => block.get('prop:title')?.toString() ?? []
  );
  assert.deepEqual(titles, ['Plans']);
  const events = take();
  assert.ok(events.some(({ kind }) => kind === 'metadata'));
  assert.ok(
    events.every(
      ({ docId, source, origin, self }) =>
        docId === id && source === 'plugin' && origin === plugin && self
    ),
    JSON.stringify(events)
  );

  await ctx.docs.updateMeta(ws, id, {
    tags: { remove: [work] },
    properties: { [number]: null },
    favorite: false,
    journal: null,
    template: false,
  });
  const [after] = ctx.docs.meta(ws, [id, id, 'nowhere']);
  assert.deepEqual(after.tags, [home]);
  assert.deepEqual(Object.keys(after.properties).length, 3);
  assert.deepEqual(
    [after.favorite, after.journal, after.template],
    [false, undefined, false]
  );
  assert.ok(take().every(({ kind }) => kind === 'metadata'));
});

test('changes by the user are metadata events', async t => {
  const { ctx, ws, take, scope } = await openWorkspace(t);
  const id = await ctx.docs.create(ws, { title: 'Plan' });
  const property = await ctx.properties.create(ws, {
    name: 'Author',
    type: 'text',
  });
  ctx.docs.meta(ws);
  await settle();
  take();
  const record = scope.get(app.DocsService).list.docsMap$.value.get(id);
  const changes = [
    () => record.setCustomProperty(property, 'Ada'),
    () => record.setPrimaryMode('edgeless'),
    () => scope.get(app.FavoriteService).favoriteList.add('doc', id),
    () => scope.get(app.FavoriteService).favoriteList.remove('doc', id),
    () => record.setMeta({ tags: ['a'] }),
  ];
  for (const change of changes) {
    change();
    await settle();
    assert.deepEqual(
      take().map(({ docId, kind, source }) => [docId, kind, source]),
      [[id, 'metadata', 'user']],
      String(change)
    );
  }
  // Who wrote last is not in DocMeta events.
  record.setProperty('updatedBy', 'someone');
  await settle();
  assert.deepEqual(take(), []);
});

test('two devices change different fields of a closed note', async t => {
  const one = await openWorkspace(t);
  const id = await one.ctx.docs.create(one.ws, { title: 'Plan' });
  const add = (device, name) => device.ctx.tags.create(device.ws, { name });
  const define = name =>
    one.ctx.properties.create(one.ws, { name, type: 'text' });
  const [a, b] = [await add(one, 'a'), await add(one, 'b')];
  const [author, place] = [await define('Author'), await define('Place')];

  const two = await openWorkspace(t, { from: one });
  await two.ctx.tags.list(two.ws);
  sync(one, two);
  const update = (device, patch) =>
    device.ctx.docs.updateMeta(device.ws, id, patch);
  await update(one, { tags: { add: [a] }, properties: { [author]: 'Ada' } });
  await update(two, { tags: { add: [b] }, properties: { [place]: 'Rome' } });
  const c = await add(one, 'c');
  const d = await add(two, 'd');
  two.take();
  sync(one, two);
  await settle();
  for (const device of [one, two]) {
    const [meta] = device.ctx.docs.meta(device.ws, [id]);
    assert.deepEqual([...meta.tags].sort(), [a, b].sort());
    assert.deepEqual(meta.properties, { [author]: 'Ada', [place]: 'Rome' });
    const tags = await device.ctx.tags.list(device.ws);
    assert.deepEqual(tags.map(tag => tag.id).sort(), [a, b, c, d].sort());
  }
  assert.ok(
    two
      .take()
      .some(
        ({ docId, kind, source }) =>
          docId === id && kind === 'metadata' && source === 'remote'
      )
  );
});

test('wrong values and missing rights change nothing', async t => {
  const { ctx, ws, host } = await openWorkspace(t);
  const id = await ctx.docs.create(ws, { title: 'Plan' });
  const define = type => ctx.properties.create(ws, { name: type, type });
  const wrong = {
    [await define('text')]: 1,
    [await define('number')]: '1',
    [await define('checkbox')]: 'true',
    [await define('date')]: '31.12.2026',
  };
  const update = (patch, expected, key = id) =>
    ctx.docs.updateMeta(ws, key, { favorite: true, ...patch }, expected);
  for (const [property, value] of Object.entries(wrong)) {
    await assert.rejects(
      update({ properties: { [property]: value } }),
      code('invalid')
    );
  }
  await assert.rejects(update({ trashed: true }), code('invalid'));
  await assert.rejects(update({ tags: ['nowhere'] }), code('not_found'));
  await assert.rejects(
    update({ properties: { nowhere: null } }),
    code('not_found')
  );
  await assert.rejects(update({}, undefined, 'nowhere'), code('not_found'));
  await assert.rejects(update({}, { title: 'Other' }), code('stale'));
  await assert.rejects(update({}, { tags: ['a'] }), code('stale'));
  host.binding.permission = async () => false;
  await assert.rejects(update({}), code('permission_denied'));
  await assert.rejects(
    ctx.tags.create(ws, { name: 'a' }),
    code('permission_denied')
  );
  host.binding.permission = async () => true;
  const [meta] = ctx.docs.meta(ws);
  assert.equal(meta.favorite, false);
  await update({}, { ...meta, updatedAt: meta.updatedAt });
  assert.equal(ctx.docs.meta(ws)[0].favorite, true);
});

test('only the title needs the content of a note', async t => {
  const { ctx, ws, workspace } = await openWorkspace(t);
  workspace.docCollection.meta.addDocMeta({
    id: 'remote',
    title: 'Remote',
    tags: [],
    createDate: 1,
  });
  const tag = await ctx.tags.create(ws, { name: 'Work' });
  await assert.rejects(
    ctx.docs.updateMeta(ws, 'remote', { title: 'Mine', tags: [tag] }),
    code('not_downloaded')
  );
  assert.deepEqual(ctx.docs.meta(ws)[0].tags, []);
  await ctx.docs.updateMeta(ws, 'remote', { tags: [tag] });
  assert.deepEqual(ctx.docs.meta(ws)[0].tags, [tag]);
  assert.equal(ctx.docs.title(ws, 'remote'), 'Remote');
});

test('refused notes are left out', async t => {
  const { ctx, ws, host } = await openWorkspace(t);
  const id = await ctx.docs.create(ws, { title: 'Plan' });
  assert.equal(ctx.docs.meta(ws).length, 1);
  const access = { read: 'denied' };
  host.binding.access = { known: () => access, dispose() {}, close() {} };
  assert.deepEqual(ctx.docs.meta(ws), []);
  assert.deepEqual(ctx.docs.meta(ws, [id]), []);
});

test('tags can be renamed and removed everywhere', async t => {
  const { ctx, ws, take } = await openWorkspace(t);
  let changes = 0;
  const listener = ctx.tags.onDidChange(ws, () => changes++);
  const tag = await ctx.tags.create(ws, { name: ' Work ', color: 'red' });
  assert.deepEqual(await ctx.tags.list(ws), [
    { id: tag, name: 'Work', color: 'var(--affine-palette-line-red)' },
  ]);
  assert.equal(changes, 1);
  const id = await ctx.docs.create(ws, { tags: [tag] });
  assert.equal(changes, 1);
  await ctx.tags.update(ws, tag, { name: 'Office' });
  assert.equal((await ctx.tags.list(ws))[0].name, 'Office');
  assert.equal(changes, 2);
  take();
  await ctx.tags.remove(ws, tag);
  assert.deepEqual(await ctx.tags.list(ws), []);
  assert.deepEqual(ctx.docs.meta(ws)[0].tags, []);
  assert.deepEqual(
    take().map(({ docId, kind, source }) => [docId, kind, source]),
    [[id, 'metadata', 'plugin']]
  );
  assert.equal(changes, 3);
  listener.dispose();
  await ctx.tags.create(ws, { name: 'More' });
  assert.equal(changes, 3);
  await assert.rejects(
    ctx.tags.update(ws, tag, { name: 'Gone' }),
    code('not_found')
  );
  await assert.rejects(ctx.tags.create(ws, { name: ' ' }), code('invalid'));
});

test('a property with a key is the same on every device', async t => {
  const one = await openWorkspace(t);
  const two = await openWorkspace(t, { from: one });
  const rating = { name: 'Rating', type: 'number', key: 'rating' };
  let changes = 0;
  one.ctx.properties.onDidChange(one.ws, () => changes++);
  const id = await one.ctx.properties.create(one.ws, rating);
  assert.equal(await two.ctx.properties.create(two.ws, rating), id);
  assert.equal(await one.ctx.properties.create(one.ws, rating), id);
  assert.equal(changes, 1);
  sync(one, two);
  for (const { ctx, ws } of [one, two]) {
    const list = await ctx.properties.list(ws);
    assert.deepEqual(list, [{ id, name: 'Rating', type: 'number' }]);
  }
  await assert.rejects(
    one.ctx.properties.create(one.ws, { ...rating, type: 'text' }),
    code('conflict')
  );
  const note = await one.ctx.docs.create(one.ws, { properties: { [id]: 3 } });
  await one.ctx.properties.update(one.ws, id, {
    name: 'Stars',
    show: 'always-hide',
  });
  assert.deepEqual(await one.ctx.properties.list(one.ws), [
    { id, name: 'Stars', type: 'number', show: 'always-hide' },
  ]);
  await one.ctx.properties.remove(one.ws, id);
  assert.deepEqual(await one.ctx.properties.list(one.ws), []);
  assert.deepEqual(one.ctx.docs.meta(one.ws, [note])[0].properties, {});
  await one.ctx.properties.create(one.ws, rating);
  assert.deepEqual(one.ctx.docs.meta(one.ws, [note])[0].properties, {
    [id]: 3,
  });
});

test('a removed property keeps its type with its values', async t => {
  const { ctx, ws } = await openWorkspace(t);
  const text = { name: 'When', type: 'text', key: 'p' };
  const id = await ctx.properties.create(ws, text);
  const note = await ctx.docs.create(ws, { properties: { [id]: 'hello' } });
  await ctx.properties.remove(ws, id);
  await assert.rejects(
    ctx.properties.create(ws, { ...text, type: 'date' }),
    code('conflict')
  );
  assert.deepEqual(await ctx.properties.list(ws), []);
  assert.equal(await ctx.properties.create(ws, text), id);
  assert.deepEqual(ctx.docs.meta(ws, [note])[0].properties, { [id]: 'hello' });
});

test('values of another type are left out', async t => {
  // Each device gives the property its own type while they are apart.
  for (const type of ['date', 'number', 'checkbox']) {
    const one = await openWorkspace(t);
    const two = await openWorkspace(t, { from: one });
    const property = { name: 'P', key: 'p' };
    const id = await one.ctx.properties.create(one.ws, {
      ...property,
      type: 'text',
    });
    const note = await one.ctx.docs.create(one.ws, {
      properties: { [id]: 'hello' },
    });
    await two.ctx.properties.create(two.ws, { ...property, type });
    sync(one, two);
    const [{ type: winner }] = await one.ctx.properties.list(one.ws);
    const [{ properties }] = one.ctx.docs.meta(one.ws, [note]);
    assert.deepEqual(properties, winner === 'text' ? { [id]: 'hello' } : {});
    // What was read can be written back.
    await one.ctx.docs.updateMeta(one.ws, note, { properties });

    // Yjs decides by client ID, so also make sure of the case that matters.
    const { db } = one.scope.get(app.WorkspaceDBService);
    db.docCustomPropertyInfo.update(id, { type });
    assert.deepEqual(one.ctx.docs.meta(one.ws, [note])[0].properties, {});
  }
});

test('whoever may read a note can make it a favorite', async t => {
  const { ctx, ws, host } = await openWorkspace(t);
  const id = await ctx.docs.create(ws, { title: 'Plan' });
  host.binding.permission = async (_, action) => action === 'Doc_Read';
  await ctx.docs.updateMeta(ws, id, { favorite: true });
  assert.equal(ctx.docs.meta(ws)[0].favorite, true);
  await ctx.docs.updateMeta(ws, id, { favorite: false }, { favorite: true });
  assert.equal(ctx.docs.meta(ws)[0].favorite, false);
  // Everything else belongs to all.
  await assert.rejects(
    ctx.docs.updateMeta(ws, id, { favorite: true, title: 'Other' }),
    code('permission_denied')
  );
  assert.equal(ctx.docs.meta(ws)[0].favorite, false);
  host.binding.permission = async () => false;
  await assert.rejects(
    ctx.docs.updateMeta(ws, id, { favorite: true }),
    code('permission_denied')
  );
});

test('a member may tag notes, but not say which properties there are', async t => {
  const { ctx, ws, host } = await openWorkspace(t);
  const status = { name: 'Status', type: 'text', key: 'status' };
  const known = await ctx.properties.create(ws, status);
  const id = await ctx.docs.create(ws, { title: 'Plan' });
  const asked = [];
  // What the server and the app say to an ordinary member.
  host.binding.permission = async (_, action, target) => {
    asked.push([action, target]);
    return action !== 'Workspace_Properties_Update';
  };
  const tag = await ctx.tags.create(ws, { name: 'Work' });
  assert.deepEqual(asked, [['Doc_Update', ws.id]]);
  await ctx.docs.updateMeta(ws, id, {
    tags: { add: [tag] },
    properties: { [known]: 'Done' },
  });
  // Using a property that an admin has made changes nothing.
  assert.equal(await ctx.properties.create(ws, status), known);
  const refused = { code: 'permission_denied', message: /owner or admin/ };
  for (const change of [
    () => ctx.properties.create(ws, { name: 'New', type: 'text' }),
    () => ctx.properties.update(ws, known, { name: 'Other' }),
    () => ctx.properties.remove(ws, known),
  ]) {
    await assert.rejects(change(), refused);
  }

  // Someone who may only read what notes share keeps the note as it is.
  host.binding.permission = async (_, action, target) =>
    action === 'Doc_Update' && target === id;
  await assert.rejects(
    ctx.docs.updateMeta(ws, id, { title: 'Lost' }),
    code('permission_denied')
  );
  assert.equal(ctx.docs.meta(ws)[0].title, 'Plan');
});
