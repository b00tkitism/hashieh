import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const ali = { id: 'ali', name: 'علی', avatarUrl: '/avatars/ali' };
const bob = { id: 'bob', name: 'Bob' };
async function setup(t, options = {}) {
  const fixture = await collaboration(t, {
    manifest: { capabilities: ['members.read'] },
    ...options,
  });
  const { server, scope } = fixture;
  server.realtime.subscribe = name => {
    const topic = fixture.topic(name);
    queueMicrotask(() => topic.next({ type: 'ready' }));
    return topic;
  };
  server.members = [
    { ...ali, email: 'private@example.test' },
    { ...bob, name: 'Bob@private.example', avatarUrl: null },
  ];
  server.people = ({ query, after, memberId, take = 1 }, scope) => {
    const rows = server.members.filter(row =>
      memberId
        ? row.id === memberId
        : (!after || row.id > after) && row.name.includes(query)
    );
    return {
      ...scope,
      members: rows.slice(0, take),
      hasMore: rows.length > take,
    };
  };
  return { ...fixture, dialogs: scope.get(app.WorkspaceDialogService) };
}
async function shown(dialogs) {
  for (let i = 0; i < 100 && !dialogs.dialogs$.value.length; i++)
    await setImmediate();
  const dialog = dialogs.dialogs$.value[0];
  assert.equal(dialog?.type, 'member-picker');
  assert.equal(dialog.props.requester.id, plugin);
  return dialog;
}

test('people pages, name filtering and resolving IDs discard private fields', async t => {
  const { ctx, ws, server } = await setup(t);
  assert.equal(ctx.env.supports('people-picker'), true);
  assert.deepEqual(await ctx.people.search(ws, { limit: 1 }), {
    items: [ali],
    nextAfter: ali.id,
  });
  assert.deepEqual(await ctx.people.search(ws, { after: ali.id }), {
    items: [bob],
  });
  assert.deepEqual(await ctx.people.search(ws, { query: '  علی  ' }), {
    items: [ali],
  });
  assert.deepEqual(await ctx.people.resolve(ws, ali.id), {
    ...ali,
    status: 'member',
  });
  server.members.shift();
  assert.deepEqual(await ctx.people.resolve(ws, ali.id), {
    id: ali.id,
    status: 'unavailable',
  });
  for (const id of ['', {}, '..', 'a/b', 'a'.repeat(513)])
    await assert.rejects(ctx.people.resolve(ws, id), { code: 'invalid' });
  for (const opts of [
    { query: 1 },
    { query: 'a'.repeat(129) },
    { after: '' },
    { limit: 0 },
    { limit: 1.5 },
    { limit: 51 },
  ])
    await assert.rejects(ctx.people.search(ws, opts), { code: 'invalid' });
});

test('people require fresh scoped authority, including on the picker', async t => {
  for (const [options, code] of [
    [{ cloud: false }, 'unavailable'],
    [{ openOptions: { isSharedMode: true } }, 'permission_denied'],
    [{ manifest: { capabilities: [] } }, 'missing_capability'],
    [{}, 'permission_denied'],
  ]) {
    const { ctx, ws, server, dialogs } = await setup(t, options);
    server.actor = 'different';
    await assert.rejects(ctx.people.resolve(ws, ali.id), { code });
    await assert.rejects(ctx.people.search(ws), { code });
    await assert.rejects(ctx.people.pick(ws), { code });
    assert.equal(dialogs.dialogs$.value.length, 0);
  }
  const { ctx, ws, server, dialogs } = await setup(t);
  for (const failure of [
    Object.assign(new Error('Private'), { status: 403 }),
    new Error('offline'),
  ]) {
    server.before = () => {
      throw failure;
    };
    await assert.rejects(ctx.people.pick(ws), {
      code: failure.status ? 'permission_denied' : 'offline',
    });
    assert.equal(dialogs.dialogs$.value.length, 0);
  }
});

test('malformed, incomplete and mismatched people replies fail closed', async t => {
  const { ctx, ws, server } = await setup(t);
  for (const members of [
    null,
    [null],
    [{ id: 'ali' }],
    [{ ...ali, avatarUrl: 2 }],
    [{ ...ali, name: '' }],
    [bob],
    [ali, bob],
  ]) {
    server.people = (_, scope) => ({ ...scope, members, hasMore: false });
    await assert.rejects(ctx.people.resolve(ws, ali.id), {
      code: 'unavailable',
    });
  }
  for (const page of [
    { members: [ali] },
    { members: [ali, ali], hasMore: false },
    { members: [ali], hasMore: true },
  ]) {
    server.people = (_, scope) => ({ ...scope, ...page });
    await assert.rejects(ctx.people.search(ws), { code: 'unavailable' });
  }
});

test('only a current selection from the native dialog is returned', async t => {
  for (const action of ['choose', 'cancel', 'remove', 'rename', 'outside']) {
    const { ctx, ws, server, dialogs } = await setup(t);
    const pending = ctx.people.pick(ws);
    const dialog = await shown(dialogs);
    await assert.rejects(ctx.people.pick(ws), { code: 'busy' });
    const { items } = await dialog.props.search(
      'علی',
      undefined,
      new AbortController().signal
    );
    assert.deepEqual(items, [ali]);
    if (action === 'remove') server.members.shift();
    if (action === 'rename') server.members[0].name = 'Changed';
    dialogs.close(
      dialog.id,
      action === 'cancel' ? null : action === 'outside' ? bob : items[0]
    );
    if (action === 'cancel')
      assert.deepEqual(await pending, { status: 'cancelled' });
    else if (action === 'choose')
      assert.deepEqual(await pending, { ...ali, status: 'member' });
    else await assert.rejects(pending, { code: 'stale' });
    assert.equal(dialogs.dialogs$.value.length, 0);
  }
});

test('changes and disconnects close a picker and abort outstanding searches', async t => {
  for (const [cause, code] of [
    ['account', 'closed'],
    ['workspace', 'closed'],
    ['revoke', 'permission_denied'],
    ['members', 'stale'],
    ['role', 'stale'],
    ['disconnect', 'offline'],
    ['cancel', null],
  ]) {
    const { ctx, ws, server, host, dialogs, topic, calls } = await setup(t);
    const controller = new AbortController();
    const pending = ctx.people.pick(ws, { signal: controller.signal });
    const rejected = assert.rejects(
      pending,
      code ? { code } : { name: 'AbortError' }
    );
    const dialog = await shown(dialogs);
    const block = Promise.withResolvers();
    const start = Promise.withResolvers();
    server.before = () => {
      start.resolve();
      return block.promise;
    };
    const search = assert.rejects(
      dialog.props.search('', undefined, new AbortController().signal)
    );
    await start.promise;
    if (cause === 'account') server.account$.next({ id: 'another' });
    if (cause === 'workspace') host.binding.set();
    if (cause === 'revoke')
      host.grants.set(host.entries.get(plugin), ['members.read'], false);
    if (cause === 'members')
      topic('workspace.members.changed').next({
        changed: true,
        reason: 'updated',
      });
    if (cause === 'role')
      topic('workspace.access.changed').next({
        changed: true,
        reason: 'revoked',
      });
    if (cause === 'disconnect') topic('workspace.access.changed').complete();
    if (cause === 'cancel') controller.abort();
    await Promise.all([rejected, search]);
    assert.equal(calls.at(-1).signal.aborted, true);
    assert.equal(dialogs.dialogs$.value.length, 0);
    assert.equal(topic('workspace.access.changed').observers.length, 0);
    assert.equal(topic('workspace.members.changed').observers.length, 0);
    block.resolve();
  }
});
