import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { archiveFixture, source } from './record-archives-fixture.mjs';

const schema = {
  type: 'tree',
  version: 1,
  hierarchy: { parent: 'parent', order: 'rank' },
  fields: [
    { key: 'name', kind: 'text', required: true },
    { key: 'parent', kind: 'reference', targetType: 'tree' },
    { key: 'rank', kind: 'number', required: true },
  ],
};
const type = schema.type;
const invalid = { code: 'invalid' },
  stale = { code: 'stale' },
  denied = { code: 'permission_denied' };
const cycle = {
  status: 'invalid',
  issues: [{ field: 'parent', code: 'cycle' }],
};

async function setup(t, cloud = false) {
  const s = await archiveFixture(t, { specs: [schema, source], cloud });
  if (cloud) {
    s.server.realtime.subscribe = name =>
      s.topic(name).pipe(startWith({ type: 'ready' }));
  }
  const { ws, api } = s;
  const tree = api.hierarchy;
  const create = async (name, rank, parent = null) => {
    const value = await api.create(ws, {
      type,
      id: crypto.randomUUID(),
      values: { name, rank, ...(parent ? { parent: parent.id } : {}) },
    });
    assert.equal(value.status, 'ok');
    return value.record;
  };
  const children = (entry, opts = {}) =>
    tree.children(ws, type, { parent: entry?.id ?? null, ...opts });
  const move = (entry, parent, order = 0) =>
    tree.move(ws, entry, { parent: parent?.id ?? null, order });
  const ancestors = (entry, options) => tree.ancestors(ws, entry, options);
  return { ...s, tree, create, children, move, ancestors };
}
const ids = page => page.items.map(entry => entry.id);
test('local hierarchy exposes stable tie breaks, linked rank, closest-first ancestors and paging', async t => {
  const { ctx, create, children, ancestors } = await setup(t);
  assert(ctx.env.supports('record-hierarchy'));
  const root = await create('root', 1);
  const a = await create('a', 2, root);
  const b = await create('b', 2, root);
  const first = await create('c', -1, root);
  const other = await create('leaf', 0, a);
  assert.deepEqual(ids(await children(null)), [root.id]);
  const all = await children(root);
  assert.deepEqual(ids(all), [first.id, ...[a.id, b.id].sort()]);
  const range = await children(root, { first: 1 });
  assert.equal(range.total, 3);
  assert.deepEqual(range.items[0], {
    type,
    id: first.id,
    parent: root.id,
    order: -1,
    version: first.version,
  });
  assert.deepEqual(
    ids(await children(root, { after: range.next, snapshot: range.snapshot })),
    [a.id, b.id].sort()
  );
  await assert.rejects(children(a, { after: range.next }), stale);
  const left = await ancestors(other, { first: 1 });
  assert.equal(left.total, 2);
  assert.deepEqual(ids(left), [a.id]);
  assert.deepEqual(ids(await ancestors(other, { after: left.next })), [
    root.id,
  ]);
  assert.deepEqual(ids(await ancestors(root)), []);
});
test('move updates rank and parent together, preserves descendants, detects stale rows and snapshots', async t => {
  const { create, children, ancestors, move, api, ws } = await setup(t);
  const left = await create('Left', 1);
  const right = await create('Right', 2);
  const branch = await create('Branch', 0, left);
  const leaf = await create('Leaf', 0, branch);
  const bottom = await create('Bottom', 3, right);
  const current = await children(left);
  const first = await move(current.items[0], right, 2.5);
  assert.equal(first.status, 'ok');
  assert.deepEqual(first.record.values, {
    rank: 2.5,
    parent: right.id,
    name: 'Branch',
  });
  await assert.rejects(move(branch, null), stale);
  await assert.rejects(children(left, { snapshot: current.snapshot }), stale);
  assert.deepEqual(ids(await ancestors(leaf)), [branch.id, right.id]);
  assert.deepEqual(ids(await children(right)), [branch.id, bottom.id]);
  const reordered = await move(first.record, right, 99);
  assert.deepEqual(ids(await children(right)), [bottom.id, branch.id]);
  await move(reordered.record, null, -1);
  assert.deepEqual(ids(await ancestors(leaf)), [branch.id]);
  assert.equal((await api.get(ws, branch)).values.parent, undefined);
});

test('direct updates, preview, move and concurrent opposing writes cannot create a cycle', async t => {
  const { create, ancestors, move, ws, api } = await setup(t);
  const a = await create('A', 1);
  const b = await create('B', 1, a);
  const c = await create('C', 1, b);
  assert.deepEqual(await move(a, a), cycle);
  assert.deepEqual(await move(a, c), cycle);
  assert.deepEqual(await api.update(ws, b, { parent: c.id }), cycle);
  const preview = await api.previewBulk(ws, [
    {
      action: 'update',
      type,
      id: a.id,
      version: a.version,
      values: { parent: c.id },
    },
  ]);
  assert.equal(preview.items[0].status, 'invalid');
  preview.dispose();
  assert.deepEqual(ids(await ancestors(c)), [b.id, a.id]);
  const second = await create('second', 20);
  const results = await Promise.all([move(second, a), move(a, second)]);
  assert.deepEqual(results.map(r => r.status).sort(), ['invalid', 'ok']);
  assert.deepEqual(
    results.find(r => r.status === 'invalid'),
    cycle
  );
});
test('deep branch moves respect the depth limit for every descendant', async t => {
  const { create, move, ancestors } = await setup(t);
  const target = await create('Target', 1);
  const subtree = await create('Subtree', 2);
  const leaf = await create('Leaf', 0, subtree);
  let parent = target;
  for (let i = 1; i <= 127; i++) parent = await create('Level ' + i, 1, parent);
  await assert.rejects(move(subtree, parent), { code: 'limit' });
  assert.deepEqual(ids(await ancestors(leaf)), [subtree.id]);
  const last = await create('Last', 0, parent);
  await assert.rejects(create('Over limit', 0, last), { code: 'limit' });
  assert.equal((await ancestors(last)).total, 128);
});
test('missing targets, malformed order keys, wrong schemas, cancellation and revoked rights fail closed', async t => {
  const { create, move, ws, tree, host, entry, children } = await setup(t);
  const root = await create('Root', 0);
  const absent = { id: crypto.randomUUID() };
  assert.deepEqual(await move(root, absent), {
    status: 'invalid',
    issues: [{ field: 'parent', code: 'reference' }],
  });
  await assert.rejects(children(absent), { code: 'not_found' });
  await assert.rejects(tree.children(ws, 'entry', { parent: null }), invalid);
  await assert.rejects(move(root, null, Infinity), invalid);
  await assert.rejects(children(root, { first: 0 }), invalid);
  const cancel = new AbortController();
  cancel.abort();
  await assert.rejects(children(null, { signal: cancel.signal }), {
    name: 'AbortError',
  });
  host.grants.set(entry, ['records.write'], false);
  await assert.rejects(move(root, null), denied);
  assert.deepEqual(ids(await children(null)), [root.id]);
  host.grants.set(entry, ['records.read'], false);
  await assert.rejects(children(null), denied);
});
test('a remote traversal verifies exact scope, lease, parent, sort, shape and current permissions', async t => {
  const { server, children, ancestors } = await setup(t, true);
  const authority = {
    enrollmentId: crypto.randomUUID(),
    policyVersion: crypto.randomUUID(),
  };
  const first = {
    id: crypto.randomUUID(),
    version: crypto.randomUUID(),
    parent: null,
    order: 1,
  };
  const second = { ...first, id: crypto.randomUUID(), order: 2 };
  const stamp = '1'.repeat(64);
  const page = {
    status: 'page',
    items: [first, second],
    total: 2,
    snapshot: stamp,
  };
  let result = page,
    override = {};
  server.realtime.request = async (name, input) => {
    const { task, ...scope } = input;
    if (name === 'workspace.records.access') {
      assert.equal(task.action, 'connect');
      return {
        ...scope,
        result: {
          status: 'connected',
          authority: { ...authority, leaseId: crypto.randomUUID() },
        },
      };
    }
    assert.equal(name, 'workspace.records.hierarchy');
    return { ...scope, ...override, result };
  };
  const original = await children(null);
  assert.deepEqual(ids(original), [first.id, second.id]);
  assert.notEqual(original.items[0].version, first.version);
  for (const changed of [
    { workspaceId: 'other' },
    { type: 'entry' },
    { authority: { ...authority, leaseId: crypto.randomUUID() } },
  ]) {
    override = changed;
    await assert.rejects(children(null));
  }
  override = {};
  for (const items of [
    [second, first],
    [first, first],
    [first, { ...second, parent: first.id }],
  ]) {
    result = { ...page, items };
    await assert.rejects(children(null));
  }
  result = page;
  await assert.rejects(ancestors({ type, id: first.id }));
  result = { status: 'error', code: 'permission_denied' };
  await assert.rejects(children(null), denied);
});
