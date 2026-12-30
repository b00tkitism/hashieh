import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { BehaviorSubject } from 'rxjs';

import { app } from './documents-fixture.mjs';
import { setupWorkbench } from './workbench-navigation-fixture.mjs';

const open = 'workspaces.open';
const create = 'workspaces.create';
const denied = { code: 'permission_denied' };
const invalid = { code: 'invalid' };
const stale = { code: 'stale' };
const busy = { code: 'busy' };
const unavailable = { code: 'unavailable' };
const missing = { code: 'not_found' };
const local = 'local';
const cloud = 'affine-cloud';
const alice = { id: 'alice' };
const serverAddress = 'https://workspaces.example.test';
const name = 'خانه · Workspace';
const ready = { type: 'ready' };
const topics = ['workspace.access.changed', 'workspace.members.changed'];

async function setup(t, online = false) {
  const page = await setupWorkbench(t, online, [open, create, 'notes.read']);
  const { ws, workspace, binding, ctx, server } = page;
  const rows = new BehaviorSubject([
    { id: ws.id, flavour: workspace.flavour },
    { id: 'device', flavour: local },
    { id: 'team', flavour: cloud },
  ]);
  const names = new Map([
    [ws.id, 'Current'],
    ['device', name],
    ['team', 'Team'],
  ]);
  const providers = new Map([
    [local, {}],
    [cloud, {}],
  ]);
  const commits = [],
    jumps = [],
    asked = [],
    calls = [];
  const state = {
    choice: 'device',
    name,
    flavour: local,
    local: true,
    trusted: true,
    available: true,
    leave: true,
    mobile: false,
    actor: 'alice',
    quota: 100,
    used: 0,
    ready: true,
    access: { Workspace_Read: true, Workspace_Sync: true },
  };
  const remote = {
    id: cloud,
    baseUrl: serverAddress,
    account$: server.account$,
    async fetch(path, options) {
      assert.equal(path, '/api/auth/session');
      assert.equal(options.cache, 'no-store');
      return { ok: true, json: async () => ({ user: { id: state.actor } }) };
    },
    realtime: {
      subscribe(topic, input, options) {
        assert.equal(input.workspaceId, 'team');
        assert.equal(options.endOnDisconnect, true);
        const source = page.topic(topic);
        if (state.ready) queueMicrotask(() => source.next(ready));
        return source;
      },
      async request(topic, input) {
        calls.push(topic);
        if (topic === 'user.quota-state.get')
          return {
            accountId: state.quotaOwner ?? 'alice',
            state: { storageQuota: state.quota, usedStorageQuota: state.used },
          };
        assert.equal(topic, 'workspace.access.get');
        await state.reply?.();
        return {
          accountId: state.actor,
          workspaceId: state.wrong ?? input.workspaceId,
          access: { permissions: state.access },
        };
      },
    },
  };
  const servers = new BehaviorSubject([remote]);
  const workspaces = {
    list: { workspaces$: rows },
    getWorkspaceFlavourProvider: ({ flavour }) => providers.get(flavour),
    async create(flavour, initial) {
      const id = 'new' + commits.length;
      const meta = new Map();
      const entry = { id, flavour, initialized: false };
      commits.push(entry);
      await state.beforeInit?.();
      await initial({
        meta: {
          initialize() {
            entry.initialized = true;
          },
        },
        doc: {
          getMap(key) {
            assert.equal(key, 'meta');
            return meta;
          },
        },
      });
      entry.name = meta.get('name');
      names.set(id, entry.name);
      rows.next([...rows.value, { id, flavour }]);
      return { id, flavour: state.returned ?? flavour };
    },
  };
  const question = async (request, kind) => {
    asked.push(kind);
    assert(request.owner.id && request.owner.name);
    await state.review?.(kind, request);
    return state.trusted;
  };
  const review = {
    async choose(request, candidates) {
      return (await question(request, 'choose'))
        ? (candidates.find(row => row.id === state.choice) ?? null)
        : null;
    },
    async draft(request, sites) {
      const destination = sites.find(site => site.flavour === state.flavour);
      return destination && (await question(request, 'draft'))
        ? { name: state.name, destination }
        : null;
    },
    async create(request) {
      return question(request, 'create');
    },
    async open(request) {
      return question(request, 'open');
    },
  };
  binding.workspaceLifecycle = () => {
    const native = app.createWorkspaceLifecycleAdapter({
      workspaces,
      profiles: () =>
        rows.value.map(row => ({ ...row, name: names.get(row.id) })),
      servers: { servers$: servers },
      localCreation: () => state.local,
      mobile: state.mobile,
      available: () => state.available,
      canLeave: () => state.leave,
      uncover: () => state.uncover?.(),
      jump: (...args) => jumps.push(args),
    });
    return state.real ? native : { ...native, review };
  };
  const api = ctx.workspaces;
  const choose = input => api.choose(input);
  const switchTo = (id, input) => api.requestOpen(id, input);
  const make = input => api.requestCreate(input);
  const assertReleased = () => {
    assert.equal(rows.observers.length, 0);
    assert.equal(servers.observers.length, 0);
    for (const topic of topics)
      assert.equal(page.topic(topic).observers.length, 0);
    assert.equal(page.ui.listeners.size, 0);
  };
  return {
    ...page,
    rows,
    servers,
    remote,
    state,
    names,
    providers,
    asked,
    calls,
    jumps,
    commits,
    choose,
    switchTo,
    make,
    assertReleased,
  };
}

test('chosen metadata is detached and grants no unopened document access', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('workspace-lifecycle'));
  const picked = await s.choose();
  assert.deepEqual(picked, { id: 'device', name, kind: 'local' });
  assert.equal(s.ctx.workspaces.current.id, s.ws.id);
  assert.throws(() => s.binding.require(picked));
  picked.id = 'other';
  s.state.choice = 'team';
  assert.deepEqual(await s.choose(), {
    id: 'team',
    name: 'Team',
    kind: 'cloud',
  });
  assert.deepEqual(s.calls, ['workspace.access.get']);
  assert.deepEqual(s.jumps, []);
  assert.deepEqual(s.commits, []);
  s.assertReleased();
});

test('one trusted decision dispatches a native desktop or mobile route and leaves current workspace alone', async t => {
  const s = await setup(t);
  assert.deepEqual(await s.switchTo(s.ws.id), { status: 'current' });
  assert.deepEqual(s.asked, []);
  assert.deepEqual(await s.switchTo('device'), { status: 'opening' });
  assert.deepEqual(s.jumps, [['device', 'all']]);
  s.state.mobile = true;
  await s.switchTo('team');
  await s.switchTo('device');
  const search = index => Object.fromEntries(s.jumps[index][3].search);
  assert.deepEqual(s.jumps[1].slice(0, 3), ['team', 'home', undefined]);
  assert.deepEqual(search(1), { flavour: cloud, server: serverAddress });
  assert.deepEqual(search(2), { flavour: local });
  assert.deepEqual(s.asked, ['open', 'open', 'open']);
  s.assertReleased();
});

test('creation names a blank native workspace only after approval and never switches automatically', async t => {
  const s = await setup(t, true);
  assert.deepEqual(await s.make(), { id: 'new0', name, kind: 'local' });
  s.state.flavour = cloud;
  assert.deepEqual(await s.make(), { id: 'new1', name, kind: 'cloud' });
  assert.deepEqual(s.commits, [
    { id: 'new0', name, flavour: local, initialized: true },
    { id: 'new1', name, flavour: cloud, initialized: true },
  ]);
  assert.deepEqual(s.asked, ['draft', 'create', 'draft', 'create']);
  assert.deepEqual(s.calls, ['user.quota-state.get']);
  assert.deepEqual(s.jumps, []);
  s.assertReleased();
});

test('no cancelled choice, declined review or unsupported creation has a side effect', async t => {
  const s = await setup(t);
  s.state.trusted = false;
  assert.equal(await s.choose(), null);
  assert.equal(await s.make(), null);
  assert.deepEqual(await s.switchTo('team'), { status: 'cancelled' });
  s.state.trusted = true;
  s.state.review = stage => {
    if (stage === 'create') s.state.trusted = false;
  };
  assert.equal(await s.make(), null);
  s.state.local = false;
  s.remote.account$.next(null);
  await assert.rejects(s.make(), unavailable);
  await assert.rejects(s.switchTo('team'), missing);
  assert.deepEqual(s.calls, []);
  assert.deepEqual(s.commits, []);
  assert.deepEqual(s.jumps, []);
  s.assertReleased();
});

test('open and create grants are independent and cannot authorize caller-supplied names, routes or servers', async t => {
  const s = await setup(t);
  s.grant(open, false);
  await assert.rejects(s.choose(), denied);
  await assert.rejects(s.switchTo('team'), denied);
  await assert.rejects(s.make({ name: 'Unreviewed' }), invalid);
  s.grant(open, true);
  s.grant(create, false);
  await assert.rejects(s.make(), denied);
  for (const target of [
    '',
    '.',
    '..',
    'a/b',
    'team?tab=x',
    '%2f',
    { id: 'team' },
  ])
    await assert.rejects(s.switchTo(target), invalid);
  await assert.rejects(s.switchTo('team', { server: 'other' }), invalid);
  await assert.rejects(s.choose({ signal: true }), invalid);
  s.rows.next([...s.rows.value, { id: 'team', flavour: local }]);
  await assert.rejects(s.switchTo('team'), missing);
  assert.deepEqual(s.asked, []);
  s.grant(create, true);
  for (const bad of [
    '',
    ' ',
    'a'.repeat(65),
    'abc\nxyz',
    'a\u202eb',
    '\u200c',
  ]) {
    s.state.name = bad;
    await assert.rejects(s.make(), invalid);
  }
  assert.deepEqual(s.commits, []);
  assert.deepEqual(s.jumps, []);
  s.assertReleased();
});

test('expiry, abort, loss of grant, and overlapping reviews protect the same navigation', async t => {
  const s = await setup(t);
  const caller = new AbortController();
  const gate = Promise.withResolvers();
  s.state.review = () => gate.promise;
  const request = s.switchTo('device', { signal: caller.signal });
  await setImmediate();
  await assert.rejects(s.make(), busy);
  caller.abort();
  gate.resolve();
  await assert.rejects(request, { name: 'AbortError' });
  s.state.review = () => {
    s.grant(open, false);
    s.grant(open, true);
  };
  await assert.rejects(s.switchTo('device'));
  s.state.review = () => {
    const before = s.ui.pane.history.location;
    s.ui.change({ pathname: '/different' });
    s.ui.change(before);
  };
  await assert.rejects(s.switchTo('device'), stale);
  assert.deepEqual(s.jumps, []);
  s.assertReleased();
});

test('a replaced, renamed, detached or ambiguously rebound workspace cannot reuse a review', async t => {
  const s = await setup(t);
  const before = s.rows.value;
  s.state.review = () => {
    s.rows.next(before.filter(row => row.id !== 'team'));
    s.rows.next(before);
  };
  await assert.rejects(s.switchTo('team'), stale);
  s.state.review = () => s.names.set('team', 'Renamed');
  await assert.rejects(s.switchTo('team'), stale);
  s.state.review = () => s.providers.set(cloud, {});
  await assert.rejects(s.switchTo('team'), stale);
  s.state.review = () => {
    s.remote.account$.next({ id: 'different' });
    s.remote.account$.next(alice);
  };
  await assert.rejects(s.switchTo('team'), stale);
  s.state.review = () => {
    s.servers.next([]);
    s.servers.next([s.remote]);
  };
  await assert.rejects(s.switchTo('team'), stale);
  assert.deepEqual(s.jumps, []);
  s.assertReleased();
});

test('cloud checks wait for both subscriptions, reject guests and mismatched account or workspace, and expire on revocation', async t => {
  const s = await setup(t);
  s.state.ready = false;
  const gate = Promise.withResolvers();
  s.state.reply = () => gate.promise;
  const attempt = s.switchTo('team');
  await setImmediate();
  s.topic(topics[0]).next(ready);
  s.topic(topics[0]).next(ready);
  await setImmediate();
  assert.deepEqual(s.calls, []);
  s.topic(topics[1]).next(ready);
  await setImmediate();
  assert.deepEqual(s.calls, ['workspace.access.get']);
  s.topic(topics[1]).next({ changed: true });
  gate.resolve();
  await assert.rejects(attempt, stale);
  s.state.ready = true;
  s.state.access.Workspace_Sync = false;
  await assert.rejects(s.switchTo('team'), denied);
  s.state.access.Workspace_Sync = true;
  s.state.actor = 'other';
  await assert.rejects(s.switchTo('team'), denied);
  s.state.actor = 'alice';
  s.state.wrong = 'other';
  await assert.rejects(s.switchTo('team'), denied);
  assert.deepEqual(s.jumps, []);
  s.assertReleased();
});

test('cloud create checks server identity and quota, fails closed, and never retries on a local provider', async t => {
  const s = await setup(t);
  s.state.flavour = cloud;
  s.state.actor = 'other';
  await assert.rejects(s.make(), denied);
  s.state.actor = 'alice';
  s.state.quotaOwner = 'earlier-user';
  await assert.rejects(s.make(), denied);
  s.state.quotaOwner = 'alice';
  s.state.used = s.state.quota;
  await assert.rejects(s.make(), { code: 'quota' });
  s.state.used = 0;
  s.remote.baseUrl = 'https://secret:token@private.example.test';
  await assert.rejects(s.switchTo('team'), missing);
  assert.equal(await s.make(), null);
  s.remote.baseUrl = serverAddress;
  s.remote.fetch = async () => {
    throw new Error('Private error details');
  };
  await assert.rejects(
    s.make(),
    error =>
      error.code === 'unavailable' &&
      !error.message.includes('Private') &&
      !error.cause
  );
  assert.deepEqual(s.commits, []);
  s.assertReleased();
});

test('a caller that stops waiting on the native commit cannot submit another workspace until it settles', async t => {
  const s = await setup(t);
  const gate = Promise.withResolvers();
  const cancel = new AbortController();
  s.state.beforeInit = () => gate.promise;
  const attempt = s.make({ signal: cancel.signal });
  await setImmediate();
  assert.equal(s.commits.length, 1);
  cancel.abort();
  await assert.rejects(attempt, { name: 'AbortError' });
  await assert.rejects(s.make(), busy);
  gate.resolve();
  await setImmediate();
  assert.equal(s.commits[0].name, name);
  assert.deepEqual(s.jumps, []);
  s.assertReleased();
});

test('navigation protects pending writes, the current user dialog and the final dispatch after uncovering', async t => {
  const s = await setup(t);
  s.state.available = false;
  await assert.rejects(s.choose(), unavailable);
  s.state.available = true;
  s.state.leave = false;
  await assert.rejects(s.switchTo('device'), busy);
  s.state.leave = true;
  s.state.review = () => {
    s.state.leave = false;
  };
  await assert.rejects(s.switchTo('device'), busy);
  s.state.leave = true;
  s.state.review = undefined;
  s.state.uncover = () => s.names.set('device', 'Changed');
  await assert.rejects(s.switchTo('device'), stale);
  assert.deepEqual(s.jumps, []);
  s.assertReleased();
});

test('the real picker pages and filters plain metadata and refuses scripted selection', async t => {
  const s = await setup(t);
  s.state.real = true;
  s.rows.next([
    ...Array.from({ length: 20 }, (_, i) => ({
      id: 'check' + i,
      flavour: local,
    })),
    ...s.rows.value,
  ]);
  s.names.set('check19', '<b>نمونه</b>');
  const controller = new AbortController();
  const result = s.choose({ signal: controller.signal });
  try {
    await setImmediate();
    const modal = document.querySelector('dialog.affine-ext-panel[open]');
    assert(modal);
    assert.equal(modal.querySelector('[role="status"]').textContent, '1 / 2');
    assert(!modal.textContent.includes('check19'));
    assert(
      modal.querySelector('button bdi[dir="ltr"]').textContent === s.ws.id
    );
    const search = modal.querySelector('[type="search"]');
    search.value = 'نمونه';
    search.dispatchEvent(new document.defaultView.Event('input'));
    const option = [...modal.querySelectorAll('button')].find(item =>
      item.textContent.includes('check19')
    );
    assert(option);
    assert(option.textContent.includes('<b>نمونه</b>'));
    assert.equal(option.querySelector('b'), null);
    option.click();
    await setImmediate();
    assert(modal.open);
  } finally {
    controller.abort();
    await assert.rejects(result, { name: 'AbortError' });
  }
  assert.equal(document.querySelector('dialog.affine-ext-panel[open]'), null);
  s.assertReleased();
});

test('native creation remains bound to its approved account throughout the provider commit', async t => {
  const s = await setup(t);
  s.state.flavour = cloud;
  s.state.beforeInit = () => {
    s.remote.account$.next({ id: 'other' });
    s.remote.account$.next(alice);
  };
  await assert.rejects(s.make(), stale);
  assert.equal(s.commits.length, 1);
  assert.equal(s.commits[0].initialized, false);
  assert.equal(s.commits[0].name, undefined);
  assert.deepEqual(s.jumps, []);
  s.assertReleased();
});

test('a newly opened workspace installs its initial route before review starts', async t => {
  const s = await setup(t);
  s.ui.bench.routerReady$.value = false;
  s.binding.waitForNavigation = async () => {
    s.ui.change({ pathname: '/all' });
    s.ui.bench.routerReady$.value = true;
  };
  assert.deepEqual(await s.switchTo('device'), { status: 'opening' });
  assert.deepEqual(s.asked, ['open']);
  s.binding.waitForNavigation = async () => s.binding.set();
  await assert.rejects(s.switchTo('device'), { code: 'closed' });
  assert.equal(s.jumps.length, 1);
  s.assertReleased();
});
