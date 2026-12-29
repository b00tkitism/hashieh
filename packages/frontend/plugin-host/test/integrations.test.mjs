import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app } from './documents-fixture.mjs';
import { setupWorkbench } from './workbench-navigation-fixture.mjs';

const read = 'integrations.read',
  sync = 'integrations.sync',
  settings = 'settings.open',
  write = 'workspace.write';
const denied = { code: 'permission_denied' },
  invalid = { code: 'invalid' },
  stale = { code: 'stale' },
  unavailable = { code: 'unavailable' };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await pause(10);
  }
  assert.fail('Readwise review missing');
}
async function setup(t, cloud = true) {
  const prompts = [];
  const controls = { review: () => false, mobile: false, ready: true };
  const s = await setupWorkbench(
    t,
    cloud,
    [read, sync, settings, write, 'notes.read'],
    {
      review: async change => {
        prompts.push(change);
        return controls.review(change);
      },
    }
  );
  const { binding, scope, server, ctx, ws } = s;
  server.access.permissions.Workspace_Settings_Read = true;
  const store = scope.get(app.ReadwiseStore);
  const dialogs = scope.get(app.WorkspaceDialogService);
  const pages = [];
  binding.readwise = () =>
    app.createReadwiseAdapter(
      store,
      dialogs,
      controls.mobile,
      () => controls.ready,
      () => controls.uncover?.()
    );
  binding.openSettingsPage = (key, check) => {
    check();
    if (controls.mobile)
      throw Object.assign(new Error('no panel'), unavailable);
    pages.push(key);
  };
  const id = '00000000-0000-4000-8000-000000000001';
  const subscription = {
    id,
    enabled: true,
    accountId: 'mine',
    displayName: 'Hidden name',
    timezone: 'UTC',
  };
  const calendar = {
    id: 'group',
    workspaceId: ws.id,
    enabled: true,
    items: [{ enabled: true, subscriptionId: id }],
  };
  const calls = [];
  server.gql = async ({ query }) => {
    calls.push(query.op);
    return {
      currentUser: {
        id: 'alice',
        calendarAccounts: [
          { id: 'mine', status: 'active', calendars: [subscription] },
        ],
      },
      workspace: { id: ws.id, calendars: [calendar] },
    };
  };
  const connect = (patch = {}) =>
    store.setSettings({
      token: 'synthetic-account',
      syncNewHighlights: true,
      updateStrategy: 'append',
      ...patch,
    });
  const api = ctx.integrations;
  const status = (service = 'readwise', options) =>
    api.status(ws, service, options);
  const open = (service = 'readwise', options) =>
    api.openSettings(ws, service, options);
  const request = options => api.requestSync(ws, 'readwise', options);
  async function review() {
    controls.review = () => true;
    const pending = request();
    await until(() => dialogs.dialogs$.value.length);
    const dialog = dialogs.dialogs$.value[0];
    assert.equal(dialog.type, 'readwise-import');
    const guard = dialog.props.review;
    guard.mounted();
    return {
      guard,
      pending,
      close: result => dialogs.close(dialog.id, result),
    };
  }
  return {
    ...s,
    store,
    dialogs,
    prompts,
    controls,
    pages,
    subscription,
    calls,
    connect,
    api,
    status,
    open,
    request,
    review,
  };
}

test('device and cloud Readwise status disclose only connection and supported native paths', async t => {
  for (const cloud of [false, true]) {
    const s = await setup(t, cloud);
    assert(s.ctx.env.supports('integrations'));
    assert.deepEqual(await s.status(), {
      service: 'readwise',
      connection: 'disconnected',
      settings: true,
      sync: 'unavailable',
    });
    await assert.rejects(s.request(), unavailable);
    s.connect();
    assert.deepEqual(await s.status(), {
      service: 'readwise',
      connection: 'configured',
      settings: true,
      sync: 'review',
    });
    assert.deepEqual(await s.open(), { status: 'opened' });
    assert.deepEqual(s.pages, ['integration:readwise']);
    s.controls.mobile = true;
    assert.deepEqual(await s.status(), {
      service: 'readwise',
      connection: 'configured',
      settings: false,
      sync: 'unavailable',
    });
    await assert.rejects(s.request(), unavailable);
    assert.deepEqual(s.prompts, []);
    assert.deepEqual(s.calls, []);
  }
});

test('calendar connection is scoped to enabled subscriptions, with setup and automatic sync only', async t => {
  const s = await setup(t);
  assert.deepEqual(await s.status('calendar'), {
    service: 'calendar',
    connection: 'configured',
    settings: true,
    sync: 'automatic',
  });
  assert(
    s.calls.every(operation => operation === 'workspaceCalendarSubscriptions')
  );
  s.subscription.enabled = false;
  assert.deepEqual(await s.status('calendar'), {
    service: 'calendar',
    connection: 'disconnected',
    settings: true,
    sync: 'unavailable',
  });
  assert.deepEqual(await s.open('calendar'), { status: 'opened' });
  assert.deepEqual(s.pages, ['integration:calendar']);
  await assert.rejects(s.api.requestSync(s.ws, 'calendar'), unavailable);
  assert.deepEqual(s.prompts, []);
  const local = await setup(t, false);
  await assert.rejects(local.status('calendar'), unavailable);
  await assert.rejects(local.open('calendar'), unavailable);
});

test('strict methods and independent read, setup, sync and workspace write grants', async t => {
  const s = await setup(t);
  s.connect();
  await assert.rejects(s.status('other'), invalid);
  await assert.rejects(s.request({ token: 'other' }), invalid);
  await assert.rejects(s.open('readwise', { url: 'other' }), invalid);
  s.grant(settings, false);
  await assert.rejects(s.open(), denied);
  assert.equal((await s.status()).connection, 'configured');
  s.grant(settings, true);
  s.grant(read, false);
  assert.deepEqual(await s.open(), { status: 'opened' });
  await assert.rejects(s.status(), denied);
  await assert.rejects(s.request(), denied);
  s.grant(read, true);
  for (const grant of [sync, write]) {
    s.grant(grant, false);
    await assert.rejects(s.request(), denied);
    s.grant(grant, true);
  }
  s.server.access.permissions.Workspace_Settings_Read = false;
  await assert.rejects(s.status(), denied);
  await assert.rejects(s.request(), denied);
  assert.deepEqual(s.prompts, []);
});

test('a declined confirmation never opens the provider review, and destructive settings are unsupported', async t => {
  const s = await setup(t);
  s.connect({ updateStrategy: 'override' });
  assert.equal((await s.status()).sync, 'unavailable');
  await assert.rejects(s.request(), unavailable);
  assert.equal(s.prompts.length, 0);
  s.connect();
  assert.equal(await s.request(), 'cancelled');
  assert.equal(s.prompts.length, 1);
  assert.equal(s.prompts[0].kind, 'readwise-import');
  assert.equal(s.prompts[0].workspace.id, s.ws.id);
  assert.equal(s.prompts[0].account.id, 'alice');
  assert.doesNotMatch(
    JSON.stringify(s.prompts),
    /synthetic-account|token|Hidden name/
  );
  assert.equal(s.dialogs.dialogs$.value.length, 0);
});

test('declining or completing native selection returns only the outcome, and each request requires new consent', async t => {
  const s = await setup(t);
  s.connect();
  const checks = [];
  s.binding.permission = async (_, action, id, mode) => {
    checks.push([action, id, mode]);
    return true;
  };
  for (const result of ['cancelled', 'completed']) {
    const { pending, guard, close } = await s.review();
    assert(guard.active());
    assert(await guard.authorize());
    await assert.rejects(s.request(), { code: 'busy' });
    close(result);
    assert.equal(await pending, result);
    assert.equal(guard.active(), false);
    assert.equal(await guard.authorize(), false);
    assert.equal(s.dialogs.dialogs$.value.length, 0);
  }
  assert.equal(s.prompts.length, 2);
  assert(checks.length >= 6);
  assert(
    checks.every(
      ([action, id, mode]) =>
        action === 'Workspace_CreateDoc' && id === undefined && mode === 'fresh'
    )
  );
});

test('existing links require fresh note update rights at selection with no silent fallback to creation', async t => {
  const s = await setup(t);
  s.connect();
  const id = await s.ctx.docs.create(s.ws, { title: 'Keep this note' });
  const { pending, guard } = await s.review();
  const calls = [];
  s.binding.permission = async (_, action, target, mode) => {
    calls.push([action, target, mode]);
    return action !== 'Doc_Update';
  };
  const ended = assert.rejects(pending, denied);
  assert.equal(await guard.authorize(id), false);
  await ended;
  assert.deepEqual(calls, [['Doc_Update', id, 'fresh']]);
  assert.equal(s.dialogs.dialogs$.value.length, 0);
  assert.equal(
    s.workspace.docCollection.meta.getDocMeta(id).title,
    'Keep this note'
  );
});

test('changing a connection or replacing its settings before approval invalidates the signed-in account review', async t => {
  const s = await setup(t);
  s.connect();
  for (const change of [
    { token: 'replacement' },
    { tags: ['different'] },
    { lastImportedAt: '2026-03-08T05:00:00Z' },
    { updateStrategy: 'override' },
  ]) {
    s.controls.review = () => {
      s.connect(change);
      s.connect({ tags: undefined, lastImportedAt: undefined });
      return true;
    };
    await assert.rejects(s.request(), stale);
    assert.equal(s.dialogs.dialogs$.value.length, 0);
  }
  s.controls.review = () => {
    s.binding.permission = async () => false;
    return true;
  };
  await assert.rejects(s.request(), denied);
  assert.equal(s.dialogs.dialogs$.value.length, 0);
});

test('loss of account, membership, connection or extension access cancels a held review and closes native UI', async t => {
  for (const reason of ['account', 'membership', 'disconnect', 'grant']) {
    const s = await setup(t);
    s.connect();
    const { pending, guard } = await s.review();
    const ended = assert.rejects(pending);
    if (reason === 'account') s.server.account$.next({ id: 'other' });
    if (reason === 'membership')
      s.topic('workspace.members.changed').next({ changed: true });
    if (reason === 'disconnect') s.store.setSetting('token', undefined);
    if (reason === 'grant') s.grant(sync, false);
    await ended;
    assert(guard.signal.aborted);
    assert.equal(guard.active(), false);
    assert.equal(s.dialogs.dialogs$.value.length, 0);
    assert.equal(s.topic('workspace.members.changed').observed, false);
  }
});

test('host checks for a busy surface before consent and again immediately before opening native review', async t => {
  const s = await setup(t);
  s.connect();
  s.controls.ready = false;
  await assert.rejects(s.request(), { code: 'busy' });
  assert.deepEqual(s.prompts, []);
  s.controls.ready = true;
  s.controls.review = () => true;
  s.controls.uncover = () => {
    s.controls.ready = false;
  };
  await assert.rejects(s.request(), { code: 'busy' });
  assert.equal(s.dialogs.dialogs$.value.length, 0);
});
