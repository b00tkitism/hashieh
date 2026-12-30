import assert from 'node:assert/strict';
import { test } from 'node:test';

import { setupWorkbench } from './workbench-navigation-fixture.mjs';

const profileGrant = 'workspaces.profile',
  limitsGrant = 'storage.limits',
  settingsGrant = 'settings.open';
const denied = { code: 'permission_denied' },
  invalid = { code: 'invalid' },
  stale = { code: 'stale' },
  unavailable = { code: 'unavailable' };
const individual = {
  storageQuota: 100,
  usedStorageQuota: 106,
  blobLimit: 40,
  plan: 'private',
};
const team = {
  storageQuota: 250,
  usedStorageQuota: 200,
  blobLimit: 90,
  usesOwnerQuota: true,
  ownerUserId: 'private',
  readonly: false,
  plan: 'private',
};
async function setup(t, cloud = true) {
  const s = await setupWorkbench(t, cloud, [
    profileGrant,
    limitsGrant,
    settingsGrant,
  ]);
  const { ws, ctx, server, binding, workspace } = s;
  const p = server.access.permissions;
  p.Workspace_Settings_Read = true;
  p.Workspace_Settings_Update = true;
  const account = { accountId: 'alice', state: { ...individual } };
  const org = { accountId: 'alice', workspaceId: ws.id, state: { ...team } };
  const opened = [];
  binding.openSettingsPage = (destination, check) => {
    check();
    opened.push(destination);
  };
  const request = server.realtime.request;
  const calls = [];
  server.realtime.request = async (name, input, options) => {
    if (name !== 'workspace.quota-state.get' && name !== 'user.quota-state.get')
      return request(name, input, options);
    calls.push(name);
    await server.before?.(name, input);
    options.signal.throwIfAborted();
    if (name === 'user.quota-state.get') {
      assert.deepEqual(input, {});
      return structuredClone(account);
    }
    assert.deepEqual(input, { workspaceId: ws.id });
    return structuredClone(org);
  };
  workspace.setName('فضای آزمون');
  const api = ctx.workspaces;
  return {
    ...s,
    account,
    org,
    p,
    opened,
    quotaCalls: calls,
    profile: opts => api.profile(ws, opts),
    limits: opts => api.storageLimits(ws, opts),
    open: opts => api.requestProfileSettings(ws, opts),
  };
}
test('local workspace profile uses the open root, owner settings and no quota estimate', async t => {
  const s = await setup(t, false);
  assert(s.ctx.env.supports('workspace-profile'));
  assert(s.ctx.env.supports('workspace-limits'));
  assert.deepEqual(await s.profile(), {
    id: s.ws.id,
    kind: 'local',
    name: 'فضای آزمون',
    isOwner: true,
    role: 'owner',
    canEdit: true,
    icon: { status: 'absent' },
    settings: null,
  });
  assert.deepEqual(await s.open(), { status: 'opened' });
  assert.deepEqual(s.opened, ['workspace:preference']);
  assert.equal(s.workspace.name$.value, 'فضای آزمون');
  await assert.rejects(s.limits(), unavailable);
  assert.deepEqual(s.quotaCalls, []);
});
test('cloud profile reads fresh settings and ownership while the open request does not accept a replacement name', async t => {
  const s = await setup(t);
  assert.deepEqual(await s.profile({ includeIcon: true }), {
    id: s.ws.id,
    kind: 'cloud',
    name: 'فضای آزمون',
    role: 'owner',
    isOwner: true,
    canEdit: true,
    icon: { status: 'absent' },
    settings: {
      publicSharing: true,
      urlPreview: true,
      ai: false,
      documentEmbedding: true,
    },
  });
  await assert.rejects(s.open({ name: 'Overwrite' }), invalid);
  await assert.rejects(s.profile({ includeIcon: 'yes' }), invalid);
  await assert.rejects(s.ctx.workspaces.profile({ id: 'another' }), {
    code: 'closed',
  });
  s.server.policy.enableAi = true;
  s.workspace.setName('Name 2');
  const next = await s.profile();
  assert.equal(next.name, 'Name 2');
  assert.equal(next.settings.ai, true);
  await s.open();
  assert.deepEqual(s.opened, ['workspace:preference']);
  assert.equal(s.workspace.name$.value, 'Name 2');
});
test('workspace icon is opt-in. Neither corrupt nor missing previews disclose a private blob key', async t => {
  const s = await setup(t);
  s.workspace.setAvatar('private-key-1234');
  assert.deepEqual((await s.profile()).icon, { status: 'omitted' });
  assert.deepEqual((await s.profile({ includeIcon: true })).icon, {
    status: 'unavailable',
  });
  s.workspace.setAvatar('file:///untrusted');
  const next = await s.profile({ includeIcon: true });
  assert.deepEqual(next.icon, { status: 'unavailable' });
  assert.doesNotMatch(JSON.stringify(next), /private-key|untrusted|file:/);
});
test('nonowners can inspect only when allowed and cannot open the owner change panel', async t => {
  const s = await setup(t);
  for (const role of ['Admin', 'Collaborator', 'External']) {
    s.server.access.role = role;
    const result = await s.profile();
    assert.equal(result.isOwner, false);
    assert.equal(result.canEdit, false);
    assert.equal(result.role, role.toLowerCase());
    await assert.rejects(s.open(), denied);
  }
  s.server.access.role = 'Owner';
  s.p.Workspace_Settings_Update = false;
  assert.equal((await s.profile()).canEdit, false);
  await assert.rejects(s.open(), denied);
  s.p.Workspace_Settings_Read = false;
  await assert.rejects(s.profile(), denied);
  assert.equal(s.opened.length, 0);
});
test('workspace profile and native settings use separate grants, and unexpected settings fail closed', async t => {
  const s = await setup(t);
  delete s.server.policy.enableUrlPreview;
  await assert.rejects(s.profile(), unavailable);
  s.server.policy.enableUrlPreview = false;
  s.grant(settingsGrant, false);
  assert.equal((await s.profile()).settings.urlPreview, false);
  await assert.rejects(s.open(), denied);
  s.grant(settingsGrant, true);
  s.grant(profileGrant, false);
  await assert.rejects(s.profile(), denied);
  await assert.rejects(s.open(), denied);
  assert.equal(s.opened.length, 0);
  await s.limits();
});
test('stale names and late policy changes block a pending delivery', async t => {
  const s = await setup(t);
  s.server.before = name => {
    if (name === 'workspace.config.get') s.workspace.setName('Other');
  };
  await assert.rejects(s.profile(), stale);
  s.server.before = name => {
    if (name === 'workspace.config.get')
      s.topic('workspace.config.changed').next({ changed: true });
  };
  await assert.rejects(s.profile(), stale);
  assert.equal(s.topic('workspace.config.changed').observers.length, 0);
});
test('storage responses keep account and workspace budgets separate without plan, owner or AI data', async t => {
  const s = await setup(t);
  const result = await s.limits();
  assert.deepEqual(result, {
    account: {
      capacityBytes: 100,
      usedBytes: 106,
      remainingBytes: 0,
      maxAttachmentBytes: 40,
    },
    workspace: {
      capacityBytes: 250,
      usedBytes: 200,
      remainingBytes: 50,
      maxAttachmentBytes: 90,
      sharesOwnerCapacity: true,
      readOnly: false,
    },
  });
  result.account.capacityBytes = 0;
  s.account.state.usedStorageQuota = 60;
  s.org.state.readonly = true;
  s.org.state.usesOwnerQuota = false;
  const next = await s.limits();
  assert.equal(next.account.remainingBytes, 40);
  assert(next.workspace.readOnly);
  assert(!next.workspace.sharesOwnerCapacity);
  assert.equal(s.topic('workspace.members.changed').observers.length, 0);
  assert.equal(s.topic('workspace.access.changed').observers.length, 0);
});
test('storage limits reject malformed, unbound, wrong-account and cross-workspace responses', async t => {
  const s = await setup(t);
  await assert.rejects(s.limits({ accountId: 'bob' }), invalid);
  for (const n of [
    undefined,
    NaN,
    null,
    1.25,
    -2,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    s.org.state.blobLimit = n;
    await assert.rejects(s.limits(), unavailable);
  }
  s.org.state.blobLimit = 2;
  delete s.account.accountId;
  await assert.rejects(s.limits(), unavailable);
  s.account.accountId = 'bob';
  await assert.rejects(s.limits(), denied);
  s.account.accountId = 'alice';
  s.org.workspaceId = 'another';
  await assert.rejects(s.limits(), denied);
  s.org.workspaceId = s.ws.id;
  delete s.org.accountId;
  await assert.rejects(s.limits(), unavailable);
});
test('quota changes during the read retry a bounded sample. A loss of sync rights stops delivery', async t => {
  const s = await setup(t);
  let changes = 0;
  s.server.before = name => {
    if (name === 'workspace.quota-state.get' && changes++ === 0)
      s.topic('workspace.access.changed').next({
        changed: true,
        reason: 'quota-state-changed',
      });
  };
  await s.limits();
  assert.equal(changes, 2);
  s.server.before = name => {
    if (name === 'workspace.quota-state.get')
      s.topic('workspace.access.changed').next({
        changed: true,
        reason: 'quota-state-changed',
      });
  };
  await assert.rejects(s.limits(), stale);
  s.server.before = name => {
    if (name === 'workspace.quota-state.get') s.p.Workspace_Sync = false;
  };
  await assert.rejects(s.limits(), denied);
  const count = s.quotaCalls.length;
  await assert.rejects(s.limits(), denied);
  assert.equal(s.quotaCalls.length, count);
});
test('a session or installation cannot resume a held read after its account or grant changes', async t => {
  const s = await setup(t);
  const wait = Promise.withResolvers();
  const gate = Promise.withResolvers();
  s.server.before = async name => {
    if (name === 'user.quota-state.get') {
      wait.resolve();
      await gate.promise;
    }
  };
  const call = s.limits();
  await wait.promise;
  s.server.account$.next({ id: 'bob' });
  s.server.account$.next({ id: 'alice' });
  gate.resolve();
  await assert.rejects(call);
  s.server.before = () => {
    s.grant(profileGrant, false);
    s.grant(profileGrant, true);
  };
  await assert.rejects(s.open());
  assert.equal(s.opened.length, 0);
});
test('abort and disconnection withdraw active profile and quota listeners', async t => {
  const s = await setup(t);
  const controller = new AbortController();
  s.server.before = name => {
    if (name === 'workspace.config.get') controller.abort();
  };
  await assert.rejects(s.profile({ signal: controller.signal }), {
    name: 'AbortError',
  });
  s.server.before = name => {
    if (name === 'workspace.quota-state.get')
      s.topic('workspace.members.changed').complete();
  };
  await assert.rejects(s.limits());
  assert.equal(s.topic('workspace.access.changed').observers.length, 0);
});

test('an upload in another workspace invalidates this account sample, and a pooled owner never sees two totals', async t => {
  const s = await setup(t);
  s.org.state.ownerUserId = 'alice';
  await assert.rejects(s.limits(), stale);
  s.org.state.usedStorageQuota = s.account.state.usedStorageQuota;
  let started = 0;
  s.server.before = name => {
    if (name === 'workspace.quota-state.get' && started++ === 0)
      s.topic('user.quota-state.changed').next({ changed: true });
  };
  const result = await s.limits();
  assert.equal(started, 2);
  assert.equal(result.account.usedBytes, result.workspace.usedBytes);
  for (const name of [
    'user.quota-state.changed',
    'workspace.quota-state.changed',
  ])
    assert.equal(s.topic(name).observers.length, 0);
});
