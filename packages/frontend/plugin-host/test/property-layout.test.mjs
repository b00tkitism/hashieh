import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app, sync } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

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
  const { ctx, ws } = space;
  return {
    ...space,
    layout: options => ctx.properties.layout(ws, options),
    arrange: (field, patch) => ctx.properties.arrange(ws, field, patch),
    create: (type = 'text') =>
      ctx.properties.create(ws, { name: 'بررسی ' + type, type, key: type }),
  };
};
const byId = (page, id) => page.items.find(f => f.id === id);

test('the property layout follows native order, labels, display policies and filter operators', async t => {
  const { ctx, ws, layout, create, arrange, scope } = await setup(t);
  assert(ctx.env.supports('property-layout'));
  const all = await layout();
  assert.deepEqual(
    all.items.map(f => f.id),
    [
      'tags',
      'docPrimaryMode',
      'journal',
      'template',
      'createdAt',
      'updatedAt',
      'createdBy',
      'edgelessTheme',
      'pageWidth',
    ]
  );
  for (const field of all.items) {
    assert(field.name);
    assert(field.builtIn);
    assert(field.version);
    assert(field.operators.length);
    assert(!Object.hasOwn(field, 'index'));
    assert.equal(
      field.readOnly,
      ['createdAt', 'updatedAt', 'createdBy', 'updatedBy'].includes(field.id)
    );
  }
  assert.equal(byId(all, 'tags').show, 'always-show');
  assert.equal(byId(all, 'pageWidth').show, 'always-hide');
  const ids = [];
  for (const type of ['text', 'number', 'date', 'checkbox'])
    ids.push(await create(type));
  const created = await layout();
  assert.equal(created.items.length, 13);
  assert.equal(byId(created, ids[0]).name, 'بررسی text');
  assert.equal(byId(created, ids[0]).builtIn, false);
  assert.deepEqual(byId(created, ids[3]).operators, ['is', 'is-not']);
  assert(byId(created, ids[1]).operators.includes('≥'));
  assert(byId(created, ids[2]).operators.includes('this-month'));
  const first = await layout({ limit: 4 });
  assert.deepEqual(first.items, created.items.slice(0, 4));
  assert.deepEqual(
    (await layout({ after: first.nextAfter })).items,
    created.items.slice(4)
  );
  const rating = byId(created, ids[1]);
  const top = await arrange(rating, {
    before: first.items[0],
    show: 'hide-when-empty',
  });
  assert.equal(top.show, 'hide-when-empty');
  assert.notEqual(top.version, rating.version);
  const admin = await arrange(byId(created, 'createdAt'), {
    after: top,
    show: 'always-hide',
  });
  assert(admin.readOnly);
  assert.deepEqual((await layout({ limit: 2 })).items, [top, admin]);
  const table = scope.get(app.WorkspaceDBService).db.docCustomPropertyInfo;
  assert.equal(table.get('createdAt').type, 'createdAt');
  assert.equal(table.get('createdAt').show, 'always-hide');
  assert(table.get(ids[1]).index < table.get('createdAt').index);
  assert.deepEqual(
    (await ctx.properties.list(ws)).map(f => f.id),
    [ids[1], ids[0], ids[2], ids[3]]
  );
});

test('the identity and values of system fields stay read-only and old revisions cannot edit or page', async t => {
  const { ctx, ws, layout, arrange, create } = await setup(t);
  const id = await create('date');
  const doc = await ctx.docs.create(ws, { title: 'Safe' });
  const data = await layout();
  const date = byId(data, id);
  const system = byId(data, 'updatedAt');
  for (const opts of [
    { limit: 0 },
    { limit: 101 },
    { limit: '1' },
    { after: system.id },
    null,
  ])
    await assert.rejects(layout(opts), { code: 'invalid' });
  for (const patch of [
    null,
    {},
    { show: 'enabled' },
    { name: 'changed' },
    { show: 'always-hide', type: 'text' },
    { before: date, after: date },
    { before: system },
    { after: date.id },
  ]) {
    await assert.rejects(arrange(system, patch), { code: 'invalid' });
  }
  await assert.rejects(
    ctx.properties.update(ws, 'updatedAt', { name: 'changed' }),
    { code: 'not_found' }
  );
  await assert.rejects(ctx.properties.remove(ws, 'updatedAt'), {
    code: 'not_found',
  });
  await assert.rejects(
    ctx.docs.updateMeta(ws, doc, { properties: { updatedAt: 0 } })
  );
  await ctx.properties.update(ws, id, { name: 'Another title' });
  for (const call of [
    () => arrange(system, { after: date }),
    () => arrange(date, { before: system }),
    () => layout({ after: date }),
  ]) {
    await assert.rejects(call(), { code: 'stale' });
  }
  assert.deepEqual(byId(await layout(), 'updatedAt'), system);
  assert.equal(byId(await layout(), id).name, 'Another title');
});

test('native layout keeps independent edits from two devices, and detects an invalidated neighbor', async t => {
  const a = await setup(t);
  const one = await a.create(),
    two = await a.create('number');
  const b = await setup(t, { from: a });
  await b.layout();
  sync(a, b);
  const before = await a.layout(),
    other = await b.layout();
  await a.arrange(byId(before, one), { before: before.items[0] });
  await b.arrange(byId(other, two), { show: 'always-hide' });
  sync(a, b);
  const shape = page => page.items.map(({ id, show }) => [id, show]);
  const result = await a.layout();
  assert.deepEqual(shape(result), shape(await b.layout()));
  assert.equal(result.items[0].id, one);
  assert.equal(byId(result, two).show, 'always-hide');
  await assert.rejects(
    a.arrange(result.items[0], { after: byId(before, two) }),
    { code: 'stale' }
  );
});

test('layout requires read permission, fresh property administration and a stable workspace session', async t => {
  const a = await setup(t, { cloud: true });
  const { layout, server, host, arrange } = a;
  const [field] = (await layout()).items;
  const patch = { show: 'always-hide' };
  const reader = await setup(t, { capabilities: [read] });
  assert((await reader.layout()).items.length);
  await assert.rejects(reader.arrange(field, patch), {
    code: 'missing_capability',
  });
  const writer = await setup(t, { capabilities: [write] });
  await assert.rejects(writer.layout(), { code: 'missing_capability' });
  server.access.permissions.Workspace_Properties_Read = false;
  await assert.rejects(layout(), { code: 'permission_denied' });
  server.access.permissions.Workspace_Properties_Read = true;
  for (const allowed of [false, undefined]) {
    server.access.permissions.Workspace_Properties_Update = allowed;
    await assert.rejects(arrange(field, patch), { code: 'permission_denied' });
  }
  server.access.permissions.Workspace_Properties_Update = true;
  assert.deepEqual((await layout()).items[0], field);
  const controller = new AbortController();
  server.before = async () => controller.abort();
  await assert.rejects(
    arrange(field, { ...patch, signal: controller.signal }),
    { name: 'AbortError' }
  );
  server.before = async () => {
    server.account$.next({ id: 'bob' });
    server.account$.next({ id: 'alice' });
  };
  await assert.rejects(arrange(field, patch), { code: 'closed' });
  server.before = async () =>
    host.grants.set(host.entries.get(plugin), [write], false);
  await assert.rejects(arrange(field, patch), { code: 'permission_denied' });
  server.before = undefined;
  assert.deepEqual((await layout()).items[0], field);
});
test('a concurrent first move and first visibility change of the same built-in field both survive', async t => {
  const a = await setup(t);
  const b = await setup(t, { from: a });
  const first = await a.layout();
  const second = await b.layout();
  sync(a, b);
  await a.arrange(byId(first, 'pageWidth'), { before: first.items[0] });
  await b.arrange(byId(second, 'pageWidth'), { show: 'always-show' });
  sync(a, b);
  for (const client of [a, b]) {
    const latest = await client.layout();
    const field = byId(latest, 'pageWidth');
    assert.equal(field.show, 'always-show');
    assert.equal(latest.items[0].id, 'pageWidth');
  }
});
test('arranging legacy properties keeps their type, icon and label including a built-in ID collision', async t => {
  const { workspace, scope, layout, arrange } = await setup(t);
  const fields = new Y.Map();
  workspace.rootYDoc
    .getMap('affine:workspace-properties')
    .set(
      'schema',
      new Y.Map([['pageProperties', new Y.Map([['custom', fields]])]])
    );
  for (const id of ['custom', 'tags']) {
    const field = { type: 'text', name: 'Legacy title', icon: '📌' };
    fields.set(id, new Y.Map(Object.entries(field)));
    const before = byId(await layout(), id);
    assert.equal(before.type, 'text');
    const after = await arrange(before, { show: 'always-hide' });
    assert.equal(after.type, 'text');
    assert.equal(after.name, field.name);
    const stored = scope
      .get(app.WorkspaceDBService)
      .db.docCustomPropertyInfo.get(id);
    assert.equal(stored.icon, field.icon);
  }
});
test('a legacy row whose type also matches the built-in keeps its current visibility when moved', async t => {
  const { workspace, layout, arrange } = await setup(t);
  const fields = new Y.Map([
    [
      'pageWidth',
      new Y.Map([
        ['type', 'pageWidth'],
        ['name', 'Legacy'],
      ]),
    ],
  ]);
  workspace.rootYDoc
    .getMap('affine:workspace-properties')
    .set(
      'schema',
      new Y.Map([['pageProperties', new Y.Map([['custom', fields]])]])
    );
  const original = await layout();
  const field = byId(original, 'pageWidth');
  assert.equal(field.show, 'always-show');
  assert.equal(original.items[0].id, field.id);
  const updated = await arrange(field, { after: byId(original, 'tags') });
  assert.equal(updated.show, field.show);
  assert.equal((await layout()).items[1].id, field.id);
});
