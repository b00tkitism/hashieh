import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id } from './host-fixture.mjs';

async function setup(t, options) {
  const space = await collaboration(t, options);
  const permissions = space.server.access.permissions;
  permissions.Workspace_Settings_Read = true;
  permissions.Workspace_Settings_Update = true;
  return {
    ...space,
    permissions,
    dialogs: space.scope.get(app.WorkspaceDialogService),
  };
}

test('policy reads use native workspace settings and reject incomplete or stale information', async t => {
  const { ctx, ws, permissions, server, calls } = await setup(t, {
    manifest: { capabilities: ['access.read'] },
  });
  assert.equal(ctx.env.supports('workspace-policy'), true);
  assert.deepEqual(await ctx.access.policy(ws), {
    publicSharing: true,
    ai: false,
    urlPreview: true,
  });
  server.policy.enableAi = true;
  server.policy.enableUrlPreview = false;
  server.policy.enableSharing = false;
  assert.deepEqual(await ctx.access.policy(ws), {
    publicSharing: false,
    ai: true,
    urlPreview: false,
  });
  assert.deepEqual(
    calls.map(c => c.name),
    [
      'workspace.access.get',
      'workspace.config.get',
      'workspace.access.get',
      'workspace.config.get',
    ]
  );
  server.policy.enableAi = 1;
  await assert.rejects(ctx.access.policy(ws), { code: 'unavailable' });
  server.policy = null;
  await assert.rejects(ctx.access.policy(ws), { code: 'unavailable' });
  delete permissions.Workspace_Settings_Read;
  await assert.rejects(ctx.access.policy(ws), { code: 'permission_denied' });
  assert.equal(calls.at(-1).name, 'workspace.access.get');
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(ctx.access.policy(ws, { signal: stop.signal }), {
    name: 'AbortError',
  });
});

test('policy changes, reconnection and loss of workspace access deliver invalidations without native data', async t => {
  for (const action of [
    'revoke',
    'account',
    'terminal',
    'switch',
    'stop',
    'dispose',
  ]) {
    const { ctx, ws, server, host, topic } = await setup(t);
    const events = [];
    const handle = ctx.access.onDidChangePolicy(ws, (...args) =>
      events.push(args)
    );
    const policy = topic('workspace.config.changed'),
      rights = topic('workspace.access.changed');
    policy.next({ type: 'ready' });
    await new Promise(setImmediate);
    policy.next({ reason: 'private' });
    rights.next({ reason: 'permission' });
    await new Promise(setImmediate);
    assert.deepEqual(events, [[], []]);
    if (action === 'account') server.account$.next(null);
    if (action === 'revoke')
      host.grants.set(host.entries.get(id), ['access.read'], false);
    if (action === 'terminal') policy.error(new Error('private'));
    if (action === 'switch') host.binding.set();
    if (action === 'stop') host.entries.get(id).lifetime.dispose();
    if (action === 'dispose') handle.dispose();
    await new Promise(setImmediate);
    assert.equal(rights.observers.length, 0);
    assert.equal(policy.observers.length, 0);
    assert.equal(events.length, action === 'terminal' ? 3 : 2);
    handle.dispose();
  }
});

test('only an authorized owner may open the native policy page and this path never switches a setting', async t => {
  const { ctx, ws, permissions, server, dialogs, calls } = await setup(t);
  const policy = { ...server.policy };
  for (const role of ['Admin', 'Collaborator', 'External']) {
    server.access.role = role;
    await assert.rejects(ctx.access.openPolicySettings(ws), {
      code: 'permission_denied',
    });
  }
  server.access.role = 'Owner';
  permissions.Workspace_Settings_Update = false;
  await assert.rejects(ctx.access.openPolicySettings(ws), {
    code: 'permission_denied',
  });
  permissions.Workspace_Settings_Update = true;
  assert.equal(dialogs.dialogs$.value.length, 0);
  const unrelated = dialogs.open('setting', { activeTab: 'workspace:members' });
  await assert.rejects(ctx.access.openPolicySettings(ws), { code: 'busy' });
  assert.equal(dialogs.dialogs$.value[0].id, unrelated);
  dialogs.close(unrelated);
  await ctx.access.openPolicySettings(ws);
  await assert.rejects(ctx.access.openPolicySettings(ws), { code: 'busy' });
  assert.equal(dialogs.dialogs$.value.length, 1);
  assert.equal(
    dialogs.dialogs$.value[0].props.activeTab,
    'workspace:preference'
  );
  assert.deepEqual(server.policy, policy);
  assert(calls.every(c => c.name === 'workspace.access.get'));
  dialogs.closeAll();
});

test('a late permission check cannot open settings after switching accounts', async t => {
  const { ctx, ws, server, dialogs } = await setup(t);
  server.before = () => {
    server.account$.next({ id: 'bob', label: 'Bob' });
  };
  await assert.rejects(ctx.access.openPolicySettings(ws), { code: 'closed' });
  assert.deepEqual(dialogs.dialogs$.value, []);
});

test('no local, public, ungranted or offline policy fallback', async t => {
  for (const [options, code] of [
    [{ cloud: false }, 'unavailable'],
    [{ openOptions: { isSharedMode: true } }, 'permission_denied'],
    [{ manifest: { capabilities: ['workspace.write'] } }, 'missing_capability'],
    [{}, 'offline'],
  ]) {
    const { ctx, ws, server, dialogs } = await setup(t, options);
    server.before = () => {
      throw new Error('offline');
    };
    await assert.rejects(ctx.access.policy(ws), { code });
    await assert.rejects(ctx.access.openPolicySettings(ws), { code });
    assert.deepEqual(dialogs.dialogs$.value, []);
  }
});

test('workspace switches and settings cannot use a response from a different account or space', async t => {
  const { ctx, ws, server, dialogs } = await setup(t);
  server.responseScope = name =>
    name === 'workspace.config.get' ? { accountId: 'other' } : {};
  await assert.rejects(ctx.access.policy(ws), { code: 'permission_denied' });
  server.responseScope = name =>
    name === 'workspace.config.get' ? { workspaceId: 'other' } : {};
  await assert.rejects(ctx.access.policy(ws), { code: 'permission_denied' });
  server.responseScope = () => ({ accountId: 'other' });
  await assert.rejects(ctx.access.openPolicySettings(ws), {
    code: 'permission_denied',
  });
  assert.equal(dialogs.dialogs$.value.length, 0);
});
