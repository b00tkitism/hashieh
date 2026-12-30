import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration, member } from './collaboration-fixture.mjs';
import { id } from './host-fixture.mjs';

test('workspace role comes from a fresh server answer, with only known, allowed actions', async t => {
  const { ctx, ws, server, calls } = await collaboration(t);
  assert.equal(ctx.env.supports('workspace-roles'), true);
  server.access.permissions.Future_Admin = true;
  server.access.permissions.Workspace_Delete = 'true';
  for (const role of ['Owner', 'Admin', 'Collaborator', 'External']) {
    server.access.role = role;
    const current = await ctx.access.workspace(ws);
    assert.deepEqual(current, {
      role: role.toLowerCase(),
      allowed: ['read', 'readMembers', 'manageMembers'],
    });
    current.allowed.push('delete');
  }
  assert.equal(calls.length, 4);
  server.access.role = 'Unknown';
  await assert.rejects(ctx.access.workspace(ws), { code: 'unavailable' });
  server.access.permissions.Workspace_Read = false;
  await assert.rejects(ctx.access.workspace(ws), { code: 'permission_denied' });
});

test('member role pages do not return pending people, addresses, invitation IDs or counts', async t => {
  const { ctx, ws, server, calls } = await collaboration(t);
  server.members = [
    member('alice', 'Owner'),
    member('notJoined', 'Admin', 'Pending'),
    member('bob'),
  ];
  const first = await ctx.access.members(ws, { limit: 1 });
  assert.deepEqual(first, {
    items: [{ id: 'alice', name: 'alice', role: 'owner' }],
    nextOffset: 1,
  });
  assert.deepEqual(
    await ctx.access.members(ws, { offset: first.nextOffset, limit: 2 }),
    { items: [{ id: 'bob', name: 'bob', role: 'collaborator' }] }
  );
  for (const invalid of [
    { limit: 0 },
    { limit: 101 },
    { limit: 1.5 },
    { offset: -1 },
    { offset: Infinity },
  ]) {
    await assert.rejects(ctx.access.members(ws, invalid), { code: 'invalid' });
  }
  assert.equal(
    calls.filter(c => c.name === 'workspace.member-roles.get').length,
    2
  );
  server.actor = 'other';
  await assert.rejects(ctx.access.members(ws), { code: 'permission_denied' });
  server.access.permissions.Workspace_Users_Read = false;
  await assert.rejects(ctx.access.members(ws), { code: 'permission_denied' });
});

test('no local, published, denied or undeclared access, and no server details in errors', async t => {
  for (const [options, code] of [
    [{ cloud: false }, 'unavailable'],
    [{ openOptions: { isSharedMode: true } }, 'permission_denied'],
    [{ manifest: { capabilities: ['members.read'] } }, 'missing_capability'],
  ]) {
    const { ctx, ws, calls } = await collaboration(t, options);
    await assert.rejects(ctx.access.workspace(ws), { code });
    assert.equal(calls.length, 0);
  }
  const { ctx, ws, server } = await collaboration(t, {
    manifest: { capabilities: ['access.read'] },
  });
  await assert.rejects(ctx.access.members(ws), { code: 'missing_capability' });
  for (const [status, code] of [
    [403, 'permission_denied'],
    [429, 'busy'],
  ]) {
    server.before = () => {
      throw Object.assign(new Error('private@example.test'), { status });
    };
    await assert.rejects(
      ctx.access.workspace(ws),
      error =>
        error.code === code && !error.message.includes('@') && !error.cause
    );
  }
  server.before = () => {
    throw new Error('offline');
  };
  await assert.rejects(ctx.access.workspace(ws), { code: 'offline' });
});

test('a late response cannot cross an account change, revocation, abort or workspace switch', async t => {
  for (const action of ['account', 'revoke', 'abort', 'workspace']) {
    const { ctx, ws, server, host, calls } = await collaboration(t);
    const external = new AbortController();
    const waiting = Promise.withResolvers();
    const started = Promise.withResolvers();
    server.before = () => {
      started.resolve();
      return waiting.promise;
    };
    const request = ctx.access.workspace(ws, { signal: external.signal });
    await started.promise;
    if (action === 'account') {
      server.account$.next({ id: 'bob', label: 'Bob' });
      server.account$.next({ id: 'alice', label: 'Alice' });
    }
    if (action === 'abort') external.abort();
    if (action === 'revoke')
      host.grants.set(host.entries.get(id), ['access.read'], false);
    if (action === 'workspace') host.binding.set();
    await assert.rejects(
      request,
      action === 'abort'
        ? { name: 'AbortError' }
        : { code: action === 'revoke' ? 'permission_denied' : 'closed' }
    );
    assert.equal(calls[0].signal.aborted, true);
    waiting.resolve();
  }
});

test('role changes are coalesced, disclose no server payload and stop on revocation', async t => {
  const { ctx, ws, topic, host } = await collaboration(t);
  const changes = [];
  const sub = ctx.access.onDidChangeRoles(ws, (...args) => changes.push(args));
  const members = topic('workspace.members.changed'),
    access = topic('workspace.access.changed');
  members.next({ changed: true, reason: 'secret' });
  access.next({ changed: true, reason: 'secret' });
  await new Promise(setImmediate);
  assert.deepEqual(changes, [[]]);
  host.grants.set(host.entries.get(id), ['members.read'], false);
  assert.equal(members.observers.length, 0);
  assert.equal(access.observers.length, 0);
  members.next({ changed: true });
  await new Promise(setImmediate);
  assert.equal(changes.length, 1);
  sub.dispose();
});

test('role pages can never be accepted for another workspace or account, or an older unbound reply', async t => {
  const { ctx, ws, server } = await collaboration(t);
  for (const [op, run] of [
    ['workspace.access.get', () => ctx.access.workspace(ws)],
    ['workspace.member-roles.get', () => ctx.access.members(ws)],
  ]) {
    for (const [field, code] of [
      [{ accountId: 'other' }, 'permission_denied'],
      [{ workspaceId: 'other' }, 'permission_denied'],
      [{ accountId: undefined }, 'unavailable'],
      [{ workspaceId: undefined }, 'unavailable'],
    ]) {
      server.responseScope = name => (name === op ? field : {});
      await assert.rejects(run(), { code });
    }
  }
});
