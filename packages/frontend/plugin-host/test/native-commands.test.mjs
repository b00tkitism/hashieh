import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app } from './documents-fixture.mjs';
import { setupWorkbench } from './workbench-navigation-fixture.mjs';

const read = 'workbench.read',
  navigate = 'workbench.navigate';
const search = { id: 'workbench.search.v1' },
  open = { id: 'workbench.open.v1', destination: { kind: 'all' } },
  sidebar = {
    id: 'workbench.sidebar.v1',
    sidebar: 'navigation',
    visible: false,
  },
  state = { id: 'workbench.sidebarState.v1' };
const yes = { available: true };
const opened = request => ({ id: request.id, status: 'opened' });

async function setup(t, ...options) {
  const s = await setupWorkbench(t, ...options);
  const { binding, ui, ctx, ws } = s;
  const status = { palette: 'closed', covered: false, uncovered: 0, opened: 0 };
  ui.state.uncover = () => status.uncovered++;
  binding.nativeCommand = () =>
    app.createNativeCommandAdapter({
      workbench: ui.bench,
      sidebar: ui.state.mobile ? undefined : ui.sidebar,
      palette: ui.state.mobile
        ? undefined
        : {
            state: () => status.palette,
            open() {
              status.opened++;
              if (!ui.state.blocked) status.palette = 'search';
            },
          },
      canUncover: () => !status.covered,
      uncover: () => ui.state.uncover(),
    });
  const api = ctx.commands.native;
  const run = (request, input) => api.run(ws, request, input);
  const probe = (request, input) => api.availability(ws, request, input);
  const disabled = async (request, reason) => {
    const result = await probe(request);
    assert.equal(result.available, false);
    assert.equal(result.reason, reason);
    assert(result.message);
    await assert.rejects(run(request), { code: reason });
    return result;
  };
  return { ...s, status, run, probe, disabled, list: () => api.list() };
}

test('IDs are stable and detached from the palette, with strict arguments and no exposed dispatcher', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('native-commands'));
  assert(!('workbenchRequests' in s.ctx));
  const ids = [open, sidebar, state, search].map(request => request.id);
  const catalog = s.list();
  assert(catalog.every(item => item.title));
  assert.deepEqual(
    catalog.map(item => item.id),
    ids
  );
  catalog[0].id = 'foreign.action';
  catalog.pop();
  assert.deepEqual(
    s.list().map(item => item.id),
    ids
  );
  for (const id of [
    'workbench.search.v2',
    'affine:goto-trash',
    'foreign.action',
  ]) {
    await s.disabled({ id }, 'not_found');
  }
  for (const request of [
    null,
    {},
    { id: 2 },
    { ...search, query: 'private' },
    { ...open, destination: '/trash' },
    { ...open, destination: { kind: 'trash', empty: true } },
    { ...sidebar, sidebar: 'left' },
    { ...sidebar, visible: 1 },
    { ...state, navigation: true },
  ]) {
    await assert.rejects(s.probe(request), { code: 'invalid' });
    await assert.rejects(s.run(request), { code: 'invalid' });
  }
  await assert.rejects(s.run(open, { replace: true }), { code: 'invalid' });
  await assert.rejects(s.probe(state, { signal: {} }), { code: 'invalid' });
  const stop = new Error('Cancel before opening');
  const input = { signal: AbortSignal.abort(stop) };
  await assert.rejects(s.run(search, input), error => error === stop);
  await assert.rejects(s.probe(search, input), error => error === stop);
  s.binding.nativeCommand = undefined;
  await s.disabled(search, 'unavailable');
  assert.deepEqual(s.ui.calls, []);
  assert.equal(s.status.opened, 0);
});

test('probes leave the UI untouched and cannot replace fresh navigation, sidebar or named target grants', async t => {
  const s = await setup(t);
  const id = await s.ctx.tags.create(s.ws, { name: 'خصوصی' });
  const tag = { ...open, destination: { kind: 'tag', id } };
  s.binding.set(s.workspace, undefined, true);
  for (const request of [open, tag, sidebar, state, search]) {
    assert.deepEqual(await s.probe(request), yes);
  }
  assert.deepEqual(s.ui.calls, []);
  assert.equal(s.status.uncovered, 0);
  assert.equal(s.status.opened, 0);
  s.grant(navigate, false);
  for (const request of [search, open, sidebar]) {
    await s.disabled(request, 'permission_denied');
  }
  assert.deepEqual(await s.run(state), {
    ...state,
    navigation: true,
    tools: false,
  });
  s.grant(navigate, true);
  s.grant(read, false);
  await s.disabled(state, 'permission_denied');
  assert.deepEqual(await s.run(sidebar), sidebar);
  assert.deepEqual(await s.run(sidebar), sidebar);
  assert.deepEqual(await s.run(tag), opened(tag));
  s.grant('notes.read', false);
  const result = await s.disabled(tag, 'permission_denied');
  assert(!JSON.stringify(result).includes(id));
  assert(!JSON.stringify(result).includes('خصوصی'));
  assert.deepEqual(await s.run(open), opened(open));
  assert.deepEqual(s.ui.calls, [
    { sidebar: 'navigation', visible: false },
    { method: 'tag', id },
    { method: 'all', id: undefined },
  ]);
});

test('blocked dialogs, other pickers, resizing and unsupported mobile controls disable only affected commands', async t => {
  const s = await setup(t);
  s.status.covered = true;
  for (const request of [open, sidebar, search]) {
    await s.disabled(request, 'unavailable');
  }
  assert.deepEqual(await s.probe(state), yes);
  s.status.covered = false;
  s.status.palette = 'other';
  await s.disabled(search, 'busy');
  s.ui.sidebar.resizing$.value = true;
  await s.disabled(sidebar, 'busy');
  s.ui.state.mobile = true;
  for (const request of [sidebar, state])
    await s.disabled(request, 'unavailable');
  assert.deepEqual(await s.probe(search), yes);
  assert.equal(s.status.opened, 0);
  assert.equal(s.status.uncovered, 0);
  assert.deepEqual(s.ui.calls, []);
});

test('search preserves an existing query and mobile history, and fails if the native surface does not open', async t => {
  const s = await setup(t);
  for (const mobile of [false, true]) {
    s.ui.state.mobile = mobile;
    assert.deepEqual(await s.run(search), opened(search));
    let sheet = mobile;
    s.ui.state.uncover = () => {
      sheet = false;
      s.status.uncovered++;
    };
    assert.deepEqual(await s.run(search), opened(search));
    assert.equal(sheet, false);
    assert.equal(s.status.opened, 1);
    assert.equal(s.status.uncovered, mobile ? 3 : 1);
  }
  assert.deepEqual(s.ui.calls, [{ method: 'direct', id: undefined }]);
  assert.equal(s.ui.pane.history.location.pathname, '/search');
  s.ui.change({ pathname: '/back' });
  s.ui.state.blocked = true;
  await assert.rejects(s.run(search), { code: 'unavailable' });
  s.ui.state.mobile = false;
  s.status.palette = 'closed';
  await assert.rejects(s.run(search), { code: 'unavailable' });
  assert.equal(s.status.opened, 2);
  assert.equal(s.ui.listeners.size, 0);
});

test('cloud checks enforce workspace membership, account and organization rights, even after a positive probe', async t => {
  const s = await setup(t, true, [navigate]);
  s.binding.set(s.workspace, undefined, true);
  assert.deepEqual(await s.probe(search), yes);
  const rights = s.server.access.permissions;
  rights.Workspace_Sync = false;
  await s.disabled(search, 'permission_denied');
  rights.Workspace_Sync = true;
  rights.Workspace_Organize_Read = false;
  await s.disabled(
    { ...open, destination: { kind: 'collections' } },
    'permission_denied'
  );
  assert.deepEqual(await s.run(search), opened(search));
  s.server.actor = 'other';
  await s.disabled(open, 'permission_denied');
  assert.equal(s.status.opened, 1);
  assert.deepEqual(s.ui.calls, []);
  const shared = await setup(t, false, [navigate], {
    openOptions: { isSharedMode: true },
  });
  await shared.disabled(search, 'permission_denied');
  assert.equal(shared.status.opened, 0);
});

function hold(s) {
  const arrived = Promise.withResolvers();
  const held = Promise.withResolvers();
  s.server.before = async name => {
    if (name !== 'workspace.access.get') return;
    s.server.before = undefined;
    arrived.resolve();
    await held.promise;
  };
  return {
    until: pending =>
      Promise.race([
        arrived.promise,
        pending.then(() => assert.fail('Skipped permission query')),
      ]),
    release: held.resolve,
  };
}

test('a probe never cancels a real action while newer routes supersede pending actions across APIs', async t => {
  const s = await setup(t, true);
  const first = hold(s);
  const search1 = s.run(search);
  await first.until(search1);
  assert.deepEqual(await s.probe(open), yes);
  first.release();
  assert.deepEqual(await search1, opened(search));
  s.status.palette = 'closed';
  const second = hold(s);
  const search2 = s.run(search);
  await second.until(search2);
  const direct = s.open({ kind: 'trash' });
  await assert.rejects(search2, { code: 'stale' });
  second.release();
  await direct;
  const third = hold(s);
  const previous = s.open({ kind: 'tags' });
  await third.until(previous);
  const latest = s.run(open);
  await assert.rejects(previous, { code: 'stale' });
  third.release();
  assert.deepEqual(await latest, opened(open));
  assert.equal(s.status.opened, 1);
  assert.deepEqual(s.ui.calls, [
    { method: 'trash', id: undefined },
    { method: 'all', id: undefined },
  ]);
});

test('late authorization cannot override a new binding, history, account, permission, lifetime or cancellation', async t => {
  for (const reason of [
    'binding',
    'history',
    'account',
    'role',
    'grant',
    'stop',
    'offline',
    'abort',
  ]) {
    const s = await setup(t, true);
    const held = hold(s);
    const controller = new AbortController();
    const pending = s.run(search, { signal: controller.signal });
    await held.until(pending);
    if (reason === 'binding')
      s.binding.nativeCommand = () => assert.fail('Used replacement');
    if (reason === 'history') {
      const current = s.ui.pane.history.location;
      s.ui.change({ pathname: '/other' });
      s.ui.change(current);
    }
    if (reason === 'account') s.server.account$.next({ id: 'other' });
    if (reason === 'role') s.server.access.permissions.Workspace_Read = false;
    if (reason === 'grant') s.grant(navigate, false);
    if (reason === 'stop') s.entry.lifetime.dispose();
    if (reason === 'offline') s.topic('workspace.access.changed').complete();
    if (reason === 'abort') controller.abort();
    held.release();
    await assert.rejects(pending);
    assert.equal(s.status.opened, 0, reason);
    assert.equal(s.status.uncovered, 0, reason);
    assert.equal(s.ui.listeners.size, 0);
    assert(!s.ui.bench.activeView$.observed);
    assert(!s.topic('workspace.access.changed').observed);
    assert(!s.topic('workspace.members.changed').observed);
  }
});

test('a synchronous listener can invalidate a pending search but cannot redirect it', async t => {
  for (const mobile of [false, true]) {
    const s = await setup(t);
    s.ui.state.mobile = mobile;
    s.ui.state.uncover = () => s.grant(navigate, false);
    await assert.rejects(s.run(search));
    assert.equal(s.status.opened, 0);
    assert.deepEqual(s.ui.calls, []);
    assert.equal(s.ui.listeners.size, 0);
  }
});
