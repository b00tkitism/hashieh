import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { BehaviorSubject } from 'rxjs';

import { setupWorkbench as setup } from './workbench-navigation-fixture.mjs';

const read = 'workbench.read',
  navigate = 'workbench.navigate',
  notes = 'notes.read';
const denied = { code: 'permission_denied' },
  invalid = { code: 'invalid' },
  stale = { code: 'stale' },
  unavailable = { code: 'unavailable' };
const all = { kind: 'all' },
  trash = { kind: 'trash' };

test('the adapter uses only known native route builders and preserves page history when already there', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('workbench-navigation'));
  const tag = await s.ctx.tags.create(s.ws, { name: 'خصوصی' });
  const collection = await s.ctx.collections.create(s.ws, {
    name: 'Personal',
    docIds: [],
  });
  const routes = [
    all,
    trash,
    { kind: 'tags' },
    { kind: 'tag', id: tag },
    { kind: 'collections' },
    { kind: 'collection', id: collection },
  ];
  s.binding.set(s.workspace, undefined, true);
  for (const route of routes) {
    await s.open(route);
    await s.open(route);
  }
  assert.deepEqual(
    s.ui.calls,
    routes.map(({ kind, id }) => ({ method: kind, id }))
  );
  assert.doesNotMatch(JSON.stringify(s.ui.calls), /خصوصی|Personal/);
  s.ui.state.blocked = true;
  await assert.rejects(s.open(all), unavailable);
  assert.equal(
    s.ui.pane.history.location.pathname,
    '/collection/' + collection
  );
});

test('rejects arbitrary paths, unsafe IDs, extra fields, invalid layout names and unknown targets', async t => {
  const s = await setup(t);
  for (const value of [
    null,
    {},
    '/all',
    { kind: 'doc' },
    { kind: 'all', id: 'other' },
    { kind: 'trash', action: 'empty' },
    { kind: 'tag' },
    { kind: 'collection', name: 'name' },
    ...['', '.', '..', 'a/b', 'a?b', 'a#b', '%2f', 'a\\b', 'x'.repeat(513)].map(
      id => ({ kind: 'tag', id })
    ),
  ])
    await assert.rejects(s.open(value), invalid);
  await assert.rejects(s.open(all, { replace: true }), invalid);
  await assert.rejects(s.sidebars({ signal: {} }), invalid);
  await assert.rejects(s.set('left', true), invalid);
  await assert.rejects(s.set('tools', 1), invalid);
  for (const kind of ['tag', 'collection'])
    await assert.rejects(s.open({ kind, id: 'missing' }), {
      code: 'not_found',
    });
  assert.deepEqual(s.ui.calls, []);
});

test('read and navigate are independent, sidebars are explicit and repeatable, and mobile cannot modify desktop state', async t => {
  const s = await setup(t);
  const baseline = { navigation: true, tools: false };
  const initial = await s.sidebars();
  assert.deepEqual(initial, baseline);
  initial.navigation = false;
  assert.deepEqual(await s.sidebars(), baseline);
  s.grant(navigate, false);
  await assert.rejects(s.set('tools', true), denied);
  await assert.rejects(s.open(all), denied);
  assert.deepEqual(await s.sidebars(), baseline);
  s.grant(navigate, true);
  s.grant(read, false);
  await assert.rejects(s.sidebars(), denied);
  for (const name of ['tools', 'navigation']) {
    await s.set(name, !baseline[name]);
    await s.set(name, !baseline[name]);
  }
  assert.deepEqual(s.ui.calls, [
    { sidebar: 'tools', visible: true },
    { sidebar: 'navigation', visible: false },
  ]);
  s.grant(read, true);
  assert.deepEqual(await s.sidebars(), { navigation: false, tools: true });
  s.grant(notes, false);
  await assert.rejects(s.open({ kind: 'tag', id: 'private' }), denied);
  await assert.rejects(s.open({ kind: 'collection', id: 'private' }), denied);
  s.ui.state.mobile = true;
  await assert.rejects(s.sidebars(), unavailable);
  await assert.rejects(s.set('navigation', true), unavailable);
  await s.open(trash);
  assert.equal(s.ui.pane.history.location.pathname, '/trash');
});

test('router changes, a blocked dialog, resizing and synchronous access changes cannot redirect an action', async t => {
  const s = await setup(t);
  s.binding.waitForNavigation = async () => {
    s.ui.pane.history.location = { pathname: '/changed' };
  };
  await assert.rejects(s.open(all), stale);
  s.binding.waitForNavigation = undefined;
  s.ui.state.uncover = () => {
    throw new Error('Pending confirmation');
  };
  await assert.rejects(s.open(trash), unavailable);
  s.ui.state.uncover = () => {
    s.ui.state.current = false;
  };
  await assert.rejects(s.open(all), stale);
  s.ui.state.current = true;
  s.ui.sidebar.resizing$.value = true;
  await assert.rejects(s.set('navigation', false), { code: 'busy' });
  s.ui.sidebar.resizing$.value = false;
  s.ui.state.uncover = () => s.grant(navigate, false);
  await assert.rejects(s.set('tools', true));
  assert.deepEqual(s.ui.calls, []);
});

test('a guest, mismatched account, or lost organization and property rights never receive a target lookup', async t => {
  const s = await setup(t, true);
  const rights = s.server.access.permissions;
  rights.Workspace_Sync = false;
  await assert.rejects(s.open(all), denied);
  await assert.rejects(s.sidebars(), denied);
  rights.Workspace_Sync = true;
  rights.Workspace_Organize_Read = false;
  await assert.rejects(s.open({ kind: 'collections' }), denied);
  await assert.rejects(s.open({ kind: 'collection', id: 'private' }), denied);
  rights.Workspace_Properties_Read = false;
  await assert.rejects(s.open({ kind: 'tag', id: 'private' }), denied);
  await assert.rejects(s.open({ kind: 'tags' }), denied);
  s.server.actor = 'other';
  await assert.rejects(s.open(trash), denied);
  assert.deepEqual(s.ui.calls, []);
  assert.equal(s.topic('workspace.access.changed').observed, false);
});

test('a newer navigation cancels a late predecessor, and unrelated access notices retry only within bounds', async t => {
  const s = await setup(t, true);
  const arrived = Promise.withResolvers(),
    release = Promise.withResolvers();
  let requests = 0;
  s.server.before = async name => {
    if (name !== 'workspace.access.get') return;
    if (++requests === 1) {
      arrived.resolve();
      await release.promise;
    } else if (requests === 2) s.topic('workspace.access.changed').next({});
  };
  const pending = s.open(all);
  await Promise.race([
    arrived.promise,
    pending.then(() => assert.fail('Permission skipped')),
  ]);
  const second = s.open(trash);
  await assert.rejects(pending, stale);
  release.resolve();
  await second;
  assert.equal(requests, 3);
  assert.deepEqual(s.ui.calls, [{ method: 'trash', id: undefined }]);
  s.server.before = async () => s.topic('workspace.members.changed').next({});
  await assert.rejects(s.open(all), { code: 'busy' });
  assert.equal(s.ui.calls.length, 1);
  assert(!s.topic('workspace.members.changed').observed);
});

test('late replies cannot survive page, layout, workspace, role, account, grant or installation changes', async t => {
  for (const reason of [
    'page',
    'sidebar',
    'workspace',
    'account',
    'role',
    'grant',
    'abort',
    'stop',
  ]) {
    const s = await setup(t, true);
    const arrived = Promise.withResolvers(),
      release = Promise.withResolvers();
    const controller = new AbortController();
    s.server.before = async name => {
      if (name !== 'workspace.access.get') return;
      arrived.resolve();
      await release.promise;
    };
    const pending =
      reason === 'sidebar'
        ? s.set('tools', true)
        : s.open(all, { signal: controller.signal });
    await Promise.race([
      arrived.promise,
      pending.then(() => assert.fail('Skipped role check')),
    ]);
    if (reason === 'page') s.ui.pane.history.location = { pathname: '/other' };
    if (reason === 'sidebar') s.ui.bench.sidebarOpen$.value = true;
    if (reason === 'workspace') s.binding.set();
    if (reason === 'account') s.server.account$.next({ id: 'other' });
    if (reason === 'role') s.server.access.permissions.Workspace_Read = false;
    if (reason === 'grant') s.grant(navigate, false);
    if (reason === 'abort') controller.abort();
    if (reason === 'stop') s.entry.lifetime.dispose();
    release.resolve();
    await assert.rejects(pending);
    assert.deepEqual(s.ui.calls, [], reason);
    assert(!s.topic('workspace.access.changed').observed);
  }
});

test('a return to the same history entry or active pane cannot revive a pending action', async t => {
  for (const reason of ['history', 'pane']) {
    const s = await setup(t, true);
    const { pane, change, bench, listeners } = s.ui;
    const arrived = Promise.withResolvers();
    const held = Promise.withResolvers();
    s.server.before = async () => {
      arrived.resolve();
      await held.promise;
    };
    const pending = s.open(trash);
    await Promise.race([
      arrived.promise,
      pending.then(() => assert.fail('Permission skipped')),
    ]);
    assert.equal(listeners.size, 1);
    assert(bench.activeView$.observed);
    if (reason === 'history') {
      const original = pane.history.location;
      change({ pathname: '/other' });
      change(original);
    } else {
      bench.activeView$.next({});
      bench.activeView$.next(pane);
    }
    held.resolve();
    await assert.rejects(pending, stale);
    assert.deepEqual(s.ui.calls, []);
    assert.equal(listeners.size, 0);
    assert(!bench.activeView$.observed);
    assert(!s.topic('workspace.access.changed').observed);
  }
});

test('both workspace subscriptions must be ready and stay live through the last server response', async t => {
  const s = await setup(t, true);
  s.server.realtime.subscribe = name => s.topic(name);
  const permissions = s.topic('workspace.access.changed');
  const members = s.topic('workspace.members.changed');
  const arrived = Promise.withResolvers(),
    held = Promise.withResolvers();
  s.server.before = async () => {
    arrived.resolve();
    await held.promise;
  };
  const pending = s.set('navigation', false);
  await setImmediate();
  assert(permissions.observed && members.observed);
  assert.equal(s.calls.length, 0);
  permissions.next({ type: 'ready' });
  permissions.next({ type: 'ready' });
  await setImmediate();
  assert.equal(s.calls.length, 0);
  members.next({ type: 'ready' });
  await Promise.race([
    arrived.promise,
    pending.then(() => assert.fail('No access query')),
  ]);
  assert.equal(s.calls.length, 1);
  members.complete();
  held.resolve();
  await assert.rejects(pending, { code: 'offline' });
  assert.deepEqual(s.ui.calls, []);
  assert(!permissions.observed && !members.observed);
  assert.equal(s.ui.listeners.size, 0);
  assert(!s.ui.bench.activeView$.observed);
});

test('a named route requires current metadata after workspace permissions settle', async t => {
  const s = await setup(t, true);
  const tag = await s.ctx.tags.create(s.ws, { name: 'Valid when requested' });
  const inventory = new BehaviorSubject({ ready: true });
  Object.defineProperty(s.workspace.docCollection, 'usesWorkspaceState', {
    value: true,
  });
  Object.defineProperty(s.engine, 'workspaceState$', { value: inventory });
  s.server.before = async name => {
    if (name === 'workspace.access.get') inventory.next({ ready: false });
  };
  await assert.rejects(s.open({ kind: 'tag', id: tag }), { code: 'busy' });
  assert.deepEqual(s.ui.calls, []);
  assert(!inventory.observed);
  assert.equal(s.ui.listeners.size, 0);
  s.server.before = undefined;
  inventory.next({ ready: true });
  await s.open({ kind: 'tag', id: tag });
  assert.deepEqual(s.ui.calls, [{ method: 'tag', id: tag }]);
  assert(!inventory.observed);
});
