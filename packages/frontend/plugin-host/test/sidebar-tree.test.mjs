import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'notes.read';
const accepted = 'test.accept';
const more = 'test.more';
const denied = { code: 'permission_denied' };
const invalid = { code: 'invalid' };
const stale = { code: 'stale' };
const label = 'پروژه‌ها';

const items = (notes = false) => [
  {
    id: 'group',
    label: 'Today',
    expanded: true,
    icon: 'M3 3h18v18H3z',
    children: [
      {
        id: 'task',
        label: 'بررسی',
        command: accepted,
        count: 0,
        badge: 'باز',
        draggable: true,
      },
      {
        id: 'destination',
        label: 'Done',
        actions: [more],
        drop: accepted,
        ...(notes ? { dropNote: accepted } : {}),
      },
    ],
  },
];

async function setup(t, cloud = false, extra = {}) {
  const page = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    manifest: {
      capabilities: [read, 'workspace.write'],
      contributes: { commands: [{ id: accepted, title: 'Choose' }] },
    },
    ...extra,
  });
  const { ctx, host, ws, workspace, server, topic } = page;
  const { binding } = host;
  const entry = host.entries.get(plugin);
  const registry = app.sidebarRegistry(host);
  const events = [];
  const primary = ctx.commands.register(accepted, input => events.push(input));
  const secondary = ctx.commands.add({
    id: more,
    title: 'باز کردن',
    run: input => events.push(input),
  });
  const register = (rows = items(), id = 'tasks') =>
    ctx.ui.registerSidebarTree(ws, { id, label, items: rows });
  const get = (id = 'tasks') => registry.trees.get(plugin + '/' + id);
  const grant = value => host.grants.set(entry, [read], value);
  server.realtime.subscribe = name => {
    const stream = topic(name);
    queueMicrotask(() => stream.next({ type: 'ready' }));
    return stream;
  };
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.toSorted(),
    hasMore: false,
  });
  const note = async () => {
    const id = await ctx.docs.create(ws, { title: 'Private note' });
    binding.set(workspace, id);
    binding.permission = async () => true;
    return id;
  };
  return {
    ...page,
    entry,
    binding,
    events,
    primary,
    secondary,
    registry,
    register,
    get,
    grant,
    note,
  };
}

test('nested sidebar entries are declarative, bounded and replaced atomically', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('sidebar-tree'));
  const input = items();
  const handle = s.register(input);
  const tree = s.get();
  const [group] = tree.items;
  assert.equal(tree.label, label);
  assert.equal(group.icon, input[0].icon);
  assert.deepEqual(
    group.children.map(row => row.label),
    ['بررسی', 'Done']
  );
  assert.equal(group.children[0].badge, 'باز');
  assert.equal(group.children[0].count, 0);
  input[0].children[0].label = 'changed behind the host';
  assert.equal(group.children[0].label, 'بررسی');
  assert.throws(() => s.register(), { code: 'conflict' });
  const plain = { id: 'a', label: 'A', command: accepted };
  const cyclic = { ...plain };
  cyclic.children = [cyclic];
  for (const rows of [
    null,
    {},
    [{}],
    [null],
    [cyclic],
    [plain, plain],
    [{ ...plain, children: [plain] }],
    ...[
      { id: 'a/b' },
      { label: '\u202eabc' },
      { label: ' ' },
      { label: 'a'.repeat(101) },
      { count: -1 },
      { count: 1.5 },
      { badge: 'a'.repeat(25) },
      { icon: '<script>' },
      { command: 'native.unknown' },
      { drop: 'native.unknown' },
      { actions: [more, more] },
      { command: undefined },
      { run: () => {} },
      { children: {} },
      { draggable: 'true' },
    ].map(fields => [{ ...plain, ...fields }]),
  ]) {
    assert.throws(() => handle.update(rows), invalid);
    assert.equal(s.get(), tree);
  }
  let nested = [plain];
  for (let level = 0; level < 6; level++)
    nested = [{ id: 'p' + level, label: 'Group', children: nested }];
  for (const rows of [
    nested,
    Array.from({ length: 129 }, (_, index) => ({ ...plain, id: 'x' + index })),
  ]) {
    assert.throws(() => handle.update(rows), { code: 'limit' });
  }
  for (const name of ['two', 'three', 'four']) s.register([], name);
  assert.throws(() => s.register([], 'five'), { code: 'limit' });
  handle.update([plain]);
  assert.equal(s.get().items.length, 1);
  assert.equal(s.get().items[0].id, 'a');
  assert.deepEqual(s.events, []);
});

test('open, action and drag use only owned commands and exact visible IDs from this tree', async t => {
  const s = await setup(t);
  const handle = s.register();
  const tree = s.get(),
    group = tree.items[0];
  const [task, destination] = group.children;
  const target = {
    workspaceId: s.ws.id,
    treeId: 'tasks',
    itemId: 'destination',
  };
  await tree.send(task, { kind: 'open' });
  await tree.send(destination, { kind: 'action', command: more });
  await tree.send(destination, { kind: 'drop', source: task });
  assert.deepEqual(s.events, [
    { ...target, itemId: 'task', kind: 'open' },
    { ...target, kind: 'action' },
    { ...target, kind: 'drop', sourceId: 'task' },
  ]);
  assert.equal(s.calls.length, 0);
  await assert.rejects(
    tree.send(destination, { kind: 'action', command: accepted }),
    stale
  );
  await assert.rejects(
    tree.send(destination, { kind: 'drop', source: destination }),
    stale
  );
  s.register(items(), 'other');
  const foreign = s.get('other').items[0].children[0];
  await assert.rejects(
    tree.send(destination, { kind: 'drop', source: foreign }),
    stale
  );
  tree.toggle(group);
  await assert.rejects(tree.send(task, { kind: 'open' }), stale);
  tree.toggle(group);
  handle.update([{ ...items()[0], draggable: true }]);
  await assert.rejects(tree.send(task, { kind: 'open' }), stale);
  const updated = s.get(),
    parent = updated.items[0];
  await assert.rejects(
    updated.send(parent.children[1], { kind: 'drop', source: parent }),
    stale
  );
  assert.equal(s.events.length, 3);
});

test('expansion survives updates and remounts, separate from other trees and extension data', async t => {
  const s = await setup(t);
  let handle = s.register();
  const open = () => s.get().open(s.get().items[0]);
  assert(open());
  s.get().toggle(s.get().items[0]);
  assert(!open());
  handle.update([]);
  handle.update(items());
  assert(!open());
  handle.dispose();
  handle = s.register();
  assert(!open());
  s.register(items(), 'another');
  const other = s.get('another');
  assert(other.open(other.items[0]));
  const raw = s.host.storage.getItem('plugin:' + plugin + ':device');
  if (raw) assert.doesNotMatch(raw, /بررسی|پروژه|Done|باز کردن/);
  handle.dispose();
  assert.throws(() => handle.update(items()), { code: 'closed' });
  assert.equal(s.registry.trees.size, 1);
  s.binding.set();
  assert.equal(s.registry.trees.size, 0);
});

test('a tree is retired on command replacement, session change or owner disposal', async t => {
  for (const reason of [
    'command',
    'secondary',
    'workspace',
    'account',
    'stop',
  ]) {
    const s = await setup(t, true);
    const handle = s.register();
    const tree = s.get(),
      item = tree.items[0].children[0];
    const pending = tree.send(item, { kind: 'open' });
    if (reason === 'command') {
      s.primary.dispose();
      s.ctx.commands.register(accepted, () => s.events.push('replacement'));
    }
    if (reason === 'secondary') s.secondary.dispose();
    if (reason === 'workspace') s.binding.set();
    if (reason === 'account') s.server.account$.next({ id: 'another' });
    if (reason === 'stop') s.entry.lifetime.dispose();
    await assert.rejects(pending);
    assert.equal(s.registry.trees.size, 0, reason);
    assert.deepEqual(s.events, []);
    assert.throws(() => handle.update(items()), { code: 'closed' });
    handle.dispose();
  }
});

test('ordinary entries need no note access, note targets require a continuous read grant', async t => {
  const s = await setup(t);
  const docId = await s.note();
  s.grant(false);
  assert.throws(() => s.register(items(true)), denied);
  const handle = s.register();
  assert.throws(() => handle.update(items(true)), denied);
  assert.equal(s.get().currentNote(s.get().items[0].children[1]), undefined);
  await s.get().send(s.get().items[0].children[0], { kind: 'open' });
  s.grant(true);
  handle.update(items(true));
  const tree = s.get(),
    item = tree.items[0].children[1];
  assert.equal(tree.currentNote(item), docId);
  await tree.send(item, { kind: 'note', docId, current: true });
  assert.deepEqual(s.events.at(-1), {
    kind: 'note',
    workspaceId: s.ws.id,
    treeId: 'tasks',
    itemId: 'destination',
    docId,
  });
  s.grant(false);
  assert(!s.get());
  s.grant(true);
  await assert.rejects(tree.send(item, { kind: 'note', docId, current: true }));
  assert.equal(s.events.length, 2);
});

test('cloud note drops require live membership, fresh Doc_Read, an active note for the fallback and an exact catalog reply', async t => {
  const s = await setup(t, true);
  const docId = await s.note();
  s.register(items(true));
  const tree = s.get(),
    item = tree.items[0].children[1];
  const send = (current = false, id = docId) =>
    tree.send(item, { kind: 'note', docId: id, current });
  s.binding.set(s.workspace, undefined, true);
  await assert.rejects(send(true), denied);
  await assert.rejects(send(false, 'other'), denied);
  await assert.rejects(send(false, 'bad/id'), denied);
  assert.equal(s.events.length, 0);
  const checks = [];
  s.binding.permission = async (workspace, action, id, mode) => {
    assert.equal(workspace, s.workspace);
    checks.push({ action, id, mode });
    return true;
  };
  s.server.access.role = 'Collaborator';
  await send();
  assert.deepEqual(checks, [{ action: 'Doc_Read', id: docId, mode: 'fresh' }]);
  assert.deepEqual(s.events, [
    {
      kind: 'note',
      workspaceId: s.ws.id,
      treeId: 'tasks',
      itemId: 'destination',
      docId,
    },
  ]);
  s.binding.permission = async () => undefined;
  await assert.rejects(send(), denied);
  s.server.access.permissions.Workspace_Sync = false;
  await assert.rejects(send(), denied);
  s.server.access.permissions.Workspace_Sync = true;
  s.server.actor = 'other';
  await assert.rejects(send(), denied);
  s.server.actor = 'alice';
  s.server.catalog = (_, audience) => ({
    ...audience,
    ids: [],
    hasMore: false,
  });
  await assert.rejects(send(), denied);
  assert.equal(s.events.length, 1);
});

test('a late note authorization cannot survive revocation, navigation or a tree update', async t => {
  for (const reason of [
    'permission',
    'disconnect',
    'membership',
    'document',
    'workspace',
    'account',
    'handler',
    'closed',
    'update',
    'current',
    'grant',
  ]) {
    const s = await setup(t, true);
    const docId = await s.note();
    const handle = s.register(items(true));
    const tree = s.get(),
      item = tree.items[0].children[1];
    const held = Promise.withResolvers(),
      arrived = Promise.withResolvers();
    s.binding.permission = async () => {
      arrived.resolve();
      await held.promise;
      return true;
    };
    const pending = tree.send(item, { kind: 'note', docId, current: true });
    await Promise.race([
      arrived.promise,
      pending.then(() => assert.fail('Permission skipped')),
    ]);
    await assert.rejects(
      tree.send(item, { kind: 'note', docId, current: true }),
      { code: 'busy' }
    );
    if (reason === 'permission') s.topic('doc.grants.changed').next({});
    if (reason === 'disconnect') s.topic('doc.share-state.changed').complete();
    if (reason === 'membership') {
      s.server.access.permissions.Workspace_Read = false;
      s.topic('workspace.access.changed').next({});
    }
    if (reason === 'document')
      s.binding.changes.emit({ kind: 'access', docId });
    if (reason === 'workspace') s.binding.set();
    if (reason === 'account') s.server.account$.next({ id: 'another' });
    if (reason === 'handler') {
      s.primary.dispose();
      s.ctx.commands.register(accepted, () => s.events.push('fresh'));
    }
    if (reason === 'closed') handle.dispose();
    if (reason === 'update') handle.update(items(true));
    if (reason === 'current') s.binding.set(s.workspace);
    if (reason === 'grant') s.grant(false);
    held.resolve();
    await assert.rejects(pending, undefined, reason);
    assert.deepEqual(s.events, [], reason);
    for (const name of [
      'doc.grants.changed',
      'doc.share-state.changed',
      'workspace.access.changed',
      'workspace.members.changed',
    ]) {
      assert(!s.topic(name).observed, reason + ' ' + name);
    }
  }
});
test('replacing all branch IDs bounds the live expansion history, including before remount', async t => {
  const s = await setup(t);
  const handle = s.register([]);
  function branch(index) {
    handle.update([{ ...items()[0], id: 'group' + index }]);
    return s.get().items[0];
  }
  for (let index = 0; index < 129; index++) {
    const row = branch(index);
    assert(s.get().open(row));
    s.get().toggle(row);
    assert(!s.get().open(row));
  }
  const first = branch(0);
  assert(s.get().open(first));
  const recent = branch(1);
  assert(!s.get().open(recent));
});
test('even extension-only entries check installation continuity on register, update and dispatch', async t => {
  const s = await setup(t);
  const handle = s.register();
  const tree = s.get(),
    item = tree.items[0].children[0];
  s.host.storage.setItem('installation:' + plugin, 'replaced');
  assert.throws(() => s.register(items(), 'other'), { code: 'disposed' });
  assert.throws(() => handle.update(items()), { code: 'disposed' });
  await assert.rejects(tree.send(item, { kind: 'open' }), { code: 'disposed' });
  assert.deepEqual(s.events, []);
});
