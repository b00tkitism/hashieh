import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { BehaviorSubject } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'workbench.read',
  manage = 'workbench.manage',
  notes = 'notes.read',
  write = 'workspace.write';
const stale = { code: 'stale' },
  denied = { code: 'permission_denied' },
  busy = { code: 'busy' },
  invalid = { code: 'invalid' },
  unavailable = { code: 'unavailable' };
const applied = { status: 'applied' };
const deferred = () => {
  let resolve;
  const promise = new Promise(done => {
    resolve = done;
  });
  return { promise, resolve };
};

function setupWorkbench(wsId, paths) {
  const stops = new Set();
  const calls = [];
  const make = (path, id) => {
    const history = {
      location: { pathname: path, key: 'key-' + id },
      listen(fn) {
        stops.add(fn);
        return () => stops.delete(fn);
      },
    };
    const size$ = new BehaviorSubject(100);
    return { id, history, size$, setSize: size => size$.next(size) };
  };
  const views$ = new BehaviorSubject(
    paths.map((path, i) => make(path, 'real-pane-' + i))
  );
  const activeView$ = new BehaviorSubject(views$.value[0]);
  const basename = '/workspace/' + wsId;
  const bench = {
    basename$: { value: basename },
    activeView$,
    views$,
    routerReady$: { value: true },
    active(v) {
      activeView$.next(typeof v === 'number' ? views$.value[v] : v);
    },
    createView(at, to) {
      const v = make(to.pathname, 'new-' + views$.value.length);
      const next = [...views$.value];
      next.splice(at, 0, v);
      views$.next(next);
      this.active(v);
      return at;
    },
    close(view) {
      const rows = views$.value.filter(v => v !== view);
      views$.next(rows);
      if (view === activeView$.value) this.active(0);
    },
    resize(at, offset) {
      const delta =
        views$.value.reduce((a, b) => a + b.size$.value, 0) * offset;
      const a = views$.value[at],
        b = views$.value[at + 1];
      a.setSize(a.size$.value + delta);
      b.setSize(b.size$.value - delta);
    },
  };
  const tab = (id, path = '/all') => ({
    id,
    basename,
    activeViewIndex: 0,
    views: [
      {
        id: 'secret-' + id,
        path: { pathname: path, search: '?private=42' },
        title: 'hidden title',
      },
    ],
  });
  const meta = {
    activeWorkbenchId: 'foreground',
    workbenches: [
      tab('foreground'),
      tab('other', '/trash'),
      tab('another'),
      { ...tab('pin'), pinned: true },
      { ...tab('foreign'), basename: '/workspace/foreign' },
      tab('unrecognized', '/settings/key'),
    ],
  };
  const events = new Set();
  const api = {
    commentDrafts: { pending: false },
    appInfo: { viewId: 'foreground' },
    events: {
      ui: {
        onActiveTabChanged(fn) {
          events.add(fn);
          return () => events.delete(fn);
        },
      },
    },
    handler: {
      ui: {
        async getTabViewsMeta() {
          return structuredClone(meta);
        },
        async arrangeWorkspaceTab(snapshot, foreground, action) {
          calls.push({ snapshot, foreground, action });
          return 'applied';
        },
        async canCloseWorkspacePane() {
          return true;
        },
      },
    },
  };
  const config = { desktop: true, current: true, uncover: () => {} };
  const bind = () =>
    app.createLayoutAdapter(
      bench,
      config.desktop ? api : undefined,
      wsId,
      () => config.current,
      () => config.uncover()
    );
  const clean = () => {
    assert.equal(stops.size, 0);
    assert.equal(events.size, 0);
    assert.equal(views$.observers.length, 0);
    assert.equal(activeView$.observers.length, 0);
    for (const v of views$.value) assert.equal(v.size$.observers.length, 0);
  };
  return {
    api,
    meta,
    stops,
    events,
    bench,
    views$,
    activeView$,
    calls,
    config,
    bind,
    clean,
  };
}

async function setup(
  t,
  {
    cloud = false,
    capabilities = [read, manage, notes, write],
    paths = ['/all', '/trash'],
    platform = 'web',
  } = {}
) {
  const prompts = [];
  const approval = { current: async () => false };
  const page = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    manifest: { capabilities, platforms: [platform] },
    ...(platform === 'desktop' && { hostOptions: { platform } }),
    review: async info => {
      prompts.push(info);
      return approval.current(info);
    },
  });
  const { ctx, ws, host, server } = page;
  const ui = setupWorkbench(ws.id, paths);
  host.binding.paneLayout = ui.bind;
  server.realtime.subscribe = name => {
    const stream = page.topic(name);
    queueMicrotask(() => stream.next({ type: 'ready' }));
    return stream;
  };
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.toSorted(),
    hasMore: false,
  });
  const entry = host.entries.get(plugin);
  const grant = (name, value) => host.grants.set(entry, [name], value);
  const list = options => ctx.workbench.layout(ws, options);
  const change = (version, op, options) =>
    ctx.workbench.changeLayout(ws, { version, ...op }, options);
  t.after(ui.clean);
  return { ...page, ...ui, list, change, prompts, approval, grant };
}

test('layout exposes authorized native views in this workspace without paths, private IDs or references', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('workbench-layout'));
  const first = await s.list();
  assert(first.desktop);
  assert.equal(first.tabs.length, 4);
  assert.equal(first.tabs[0].active, true);
  assert.deepEqual(
    first.tabs[0].panes.map(v => v.kind),
    ['all', 'trash']
  );
  assert.equal(first.tabs[0].panes[0].fraction, 0.5);
  assert.equal(first.tabs[1].panes[0].fraction, undefined);
  assert(
    !/foreground|private|hidden title|secret|real-pane|foreign|settings/.test(
      JSON.stringify(first)
    )
  );
  const original = structuredClone(first);
  first.tabs[0].panes.reverse();
  assert.deepEqual(await s.list(), original);
  s.config.desktop = false;
  const single = await s.list();
  assert.equal(single.desktop, false);
  assert.equal(single.tabs.length, 1);
  await assert.rejects(
    s.change(single.version, {
      action: 'split',
      paneId: single.tabs[0].panes[0].id,
    }),
    unavailable
  );
});

test('native split, focus, reorder and resize preserve the pane objects and reject stale retries', async t => {
  const s = await setup(t);
  const [a, b] = s.views$.value;
  const request = async (action, index, extra = {}) => {
    const { version, tabs } = await s.list();
    const op = { action, paneId: tabs[0].panes[index].id, ...extra };
    assert.deepEqual(await s.change(version, op), applied);
    await assert.rejects(s.change(version, op), stale);
  };
  await request('focusPane', 1);
  assert.equal(s.activeView$.value, b);
  await request('movePane', 0, { before: null });
  assert.deepEqual(s.views$.value, [b, a]);
  assert.equal(s.activeView$.value, b);
  await request('resize', 0, { fraction: 0.6 });
  assert.equal(b.size$.value, 120);
  assert.equal(a.size$.value, 80);
  await request('split', 0);
  assert.equal(s.views$.value.length, 3);
  assert.equal(s.views$.value[1].history.location.pathname, '/trash');
  assert.equal(s.activeView$.value, s.views$.value[1]);
  const { version, tabs } = await s.list();
  const op = { action: 'resize', paneId: tabs[0].panes[1].id, fraction: 0.2 };
  await assert.rejects(s.change(version, op), invalid);
  await assert.rejects(s.change(version, { ...op, fraction: 3 }), invalid);
  await assert.rejects(s.change(version, { ...op, path: '/secret' }), invalid);
  assert.equal(a.size$.value, 80);
});

test('close is one-use and dismissing, draft holds, and pending native work leave the pane untouched', async t => {
  const s = await setup(t);
  const { version, tabs } = await s.list();
  const op = { action: 'closePane', paneId: tabs[0].panes[1].id };
  assert.deepEqual(await s.change(version, op), { status: 'cancelled' });
  assert.equal(s.prompts[0].kind, 'layout-close');
  assert.equal(s.prompts[0].views[0].position, 2);
  assert.equal(s.views$.value.length, 2);
  const release = s.host.unsavedWork.hold(
    { id: 'local', name: 'Draft' },
    'Save these notes'
  );
  s.approval.current = async () => true;
  await assert.rejects(s.change(version, op), busy);
  release();
  s.api.handler.ui.canCloseWorkspacePane = async () => false;
  await assert.rejects(s.change(version, op), busy);
  assert.equal(s.views$.value.length, 2);
  s.api.handler.ui.canCloseWorkspacePane = async () => true;
  assert.deepEqual(await s.change(version, op), applied);
  await assert.rejects(s.change(version, op), stale);
  assert.equal(s.views$.value.length, 1);
  assert.equal(s.prompts.length, 3);
  const fresh = await s.list();
  await assert.rejects(
    s.change(fresh.version, {
      action: 'closePane',
      paneId: fresh.tabs[0].panes[0].id,
    }),
    unavailable
  );
});

test('background tab operations dispatch only reviewed tab IDs in this workspace and respect pins', async t => {
  const s = await setup(t);
  const latest = async (action, index, before) => {
    const { version, tabs } = await s.list();
    return s.change(version, {
      action,
      tabId: tabs[index].id,
      ...(before !== undefined && {
        before: before === null ? null : tabs[before].id,
      }),
    });
  };
  assert.deepEqual(await latest('focusTab', 1), applied);
  assert.deepEqual(s.calls[0].action, { kind: 'focus', id: 'other' });
  assert.deepEqual(await latest('moveTab', 1, 2), applied);
  assert.deepEqual(s.calls[1].action, {
    kind: 'move',
    id: 'other',
    nextTo: 'another',
    edge: 'left',
  });
  await assert.rejects(latest('closeTab', 0), unavailable);
  await assert.rejects(latest('closeTab', 3), unavailable);
  await assert.rejects(latest('moveTab', 3, 1), unavailable);
  await assert.rejects(latest('moveTab', 1, 3), invalid);
  assert.deepEqual(await latest('closeTab', 1), { status: 'cancelled' });
  assert.equal(s.calls.length, 2);
  s.approval.current = async () => true;
  assert.deepEqual(await latest('closeTab', 1), applied);
  assert.deepEqual(s.calls.at(-1).action, { kind: 'close', id: 'other' });
});

test('navigation and cancellation invalidate pending approval even if the user goes back', async t => {
  const s = await setup(t);
  const { version, tabs } = await s.list();
  const op = { action: 'closePane', paneId: tabs[0].panes[1].id };
  const waiting = deferred();
  s.approval.current = () => waiting.promise;
  const run = s.change(version, op);
  await setImmediate();
  assert.equal(s.prompts.length, 1);
  await assert.rejects(s.change(version, op), busy);
  for (const fire of s.stops) fire();
  await assert.rejects(run, stale);
  waiting.resolve(true);
  assert(s.prompts[0].signal.aborted);
  assert.equal(s.views$.value.length, 2);
  const controller = new AbortController();
  const next = deferred();
  s.approval.current = () => next.promise;
  const fresh = await s.list();
  op.paneId = fresh.tabs[0].panes[1].id;
  const second = s.change(fresh.version, op, { signal: controller.signal });
  await setImmediate();
  controller.abort();
  await assert.rejects(second, { name: 'AbortError' });
  next.resolve(true);
  assert.equal(s.views$.value.length, 2);
});

test('expired view snapshots, foreground switches and cross-account requests cannot apply', async t => {
  const s = await setup(t, { cloud: true });
  const { version, tabs } = await s.list();
  const op = { action: 'closeTab', tabId: tabs[1].id };
  s.approval.current = async () => {
    s.meta.workbenches[1].views[0].path.pathname = '/all';
    return true;
  };
  await assert.rejects(s.change(version, op), stale);
  assert.equal(s.calls.length, 0);
  const fresh = await s.list();
  s.approval.current = async () => {
    for (const fire of s.events) fire('another');
    return true;
  };
  await assert.rejects(
    s.change(fresh.version, { ...op, tabId: fresh.tabs[1].id }),
    stale
  );
  s.server.actor = 'someone-else';
  await assert.rejects(s.list(), denied);
});

test('a cloud layout suppresses restricted and trashed tabs and revokes an earlier consent', async t => {
  const s = await setup(t, { cloud: true });
  const id = await s.ctx.docs.create(s.ws, { title: 'Private document' });
  s.meta.workbenches[1].views[0].path.pathname = '/' + id;
  const initial = await s.list();
  assert.equal(initial.tabs[1].panes[0].docId, id);
  s.approval.current = async () => {
    s.server.catalog = (_, audience) => ({
      ...audience,
      ids: [],
      hasMore: false,
    });
    return true;
  };
  await assert.rejects(
    s.change(initial.version, {
      action: 'closeTab',
      tabId: initial.tabs[1].id,
    }),
    stale
  );
  const next = await s.list();
  assert.equal(next.tabs.length, 3);
  assert(!JSON.stringify(next).includes(id));
  assert.equal(s.calls.length, 0);
});

test('an absent read grant, lost manage permission and a grant cycle leave no reusable authority', async t => {
  const deniedReader = await setup(t, { capabilities: [notes, manage] });
  await assert.rejects(deniedReader.list(), { code: 'missing_capability' });
  const s = await setup(t);
  const { version, tabs } = await s.list();
  const split = { action: 'split', paneId: tabs[0].panes[0].id };
  s.grant(manage, false);
  await assert.rejects(s.change(version, split), denied);
  s.grant(manage, true);
  await assert.rejects(s.change(version, split), stale);
  s.grant(read, false);
  s.grant(read, true);
  s.grant(manage, true);
  await assert.rejects(s.change(version, split), stale);
  assert.equal(s.views$.value.length, 2);
});

test('split after a narrow resize preserves all native minimum widths', async t => {
  const s = await setup(t);
  const split = async () => {
    const { version, tabs } = await s.list();
    return s.change(version, { action: 'split', paneId: tabs[0].panes[0].id });
  };
  s.views$.value[0].setSize(40);
  s.views$.value[1].setSize(160);
  for (let count = 3; count <= 5; count++) {
    await split();
    const panes = (await s.list()).tabs[0].panes;
    assert.equal(panes.length, count);
    assert(panes.every(p => p.fraction >= 0.2));
  }
  await assert.rejects(split(), { code: 'limit' });
  assert.equal(s.views$.value.length, 5);
});

test('native close rechecks the reviewed name, presence, permission and pending drafts at dispatch', async t => {
  const s = await setup(t);
  const id = await s.ctx.docs.create(s.ws, { title: 'Before' });
  const pane = s.views$.value[1];
  pane.history.location.pathname = '/' + id;
  s.approval.current = async () => true;
  const start = async (change, expected) => {
    const wait = deferred();
    const entered = deferred();
    s.api.handler.ui.canCloseWorkspacePane = () => {
      entered.resolve();
      return wait.promise;
    };
    const { version, tabs } = await s.list();
    const run = s.change(version, {
      action: 'closePane',
      paneId: tabs[0].panes[1].id,
    });
    await entered.promise;
    change();
    wait.resolve(true);
    await assert.rejects(run, expected);
    assert(s.views$.value.includes(pane));
  };
  await start(() => {
    s.api.commentDrafts.pending = true;
  }, busy);
  s.api.commentDrafts.pending = false;
  const meta = s.workspace.docCollection.meta;
  const original = meta.getDocMeta.bind(meta);
  let title = 'Before',
    trash = false;
  meta.getDocMeta = key =>
    key === id ? { ...original(id), title, trash } : original(key);
  await start(() => {
    title = 'After';
  }, stale);
  await start(() => {
    s.grant(manage, false);
  }, denied);
  s.grant(manage, true);
  await start(() => {
    trash = true;
  }, stale);
});

test('a late native close after cancellation cannot dispatch, nor can a pending tab response hold the API', async t => {
  const s = await setup(t);
  const { version, tabs } = await s.list();
  s.approval.current = async () => true;
  const wait = deferred();
  s.api.handler.ui.canCloseWorkspacePane = () => wait.promise;
  const cancel = new AbortController();
  const result = s.change(
    version,
    { action: 'closePane', paneId: tabs[0].panes[0].id },
    { signal: cancel.signal }
  );
  await setImmediate();
  cancel.abort();
  await assert.rejects(result, { name: 'AbortError' });
  wait.resolve(true);
  await setImmediate();
  assert.equal(s.views$.value.length, 2);
  const slow = deferred();
  const dispatched = deferred();
  s.api.handler.ui.arrangeWorkspaceTab = () => {
    dispatched.resolve();
    return slow.promise;
  };
  const command = { action: 'focusTab', tabId: tabs[1].id };
  const abort = new AbortController();
  const pending = s.change(version, command, { signal: abort.signal });
  await dispatched.promise;
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(s.change(version, command), stale);
  slow.resolve('applied');
});

test('a denied background tab is filtered before attempting restricted cloud subscriptions', async t => {
  const s = await setup(t, { cloud: true });
  const id = await s.ctx.docs.create(s.ws, { title: 'Hidden' });
  s.meta.workbenches[1].views[0].path.pathname = '/' + id;
  s.server.catalog = (_, audience) => ({
    ...audience,
    ids: [],
    hasMore: false,
  });
  const subscribe = s.server.realtime.subscribe;
  const watches = [];
  s.server.realtime.subscribe = (name, input, ...opts) => {
    if (input?.docId === id) {
      watches.push(name);
      throw new Error('Forbidden');
    }
    return subscribe(name, input, ...opts);
  };
  const page = await s.list();
  assert.equal(page.tabs.length, 3);
  assert(!JSON.stringify(page).includes(id));
  assert.deepEqual(watches, []);
});

test('native verification and acknowledgement both time out without permitting a delayed close or retry', async t => {
  const s = await setup(t);
  const { version, tabs } = await s.list();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  s.approval.current = async () => true;
  const wait = deferred();
  const requested = deferred();
  s.api.handler.ui.canCloseWorkspacePane = () => {
    requested.resolve();
    return wait.promise;
  };
  const pending = s.change(version, {
    action: 'closePane',
    paneId: tabs[0].panes[1].id,
  });
  await requested.promise;
  t.mock.timers.tick(20001);
  await assert.rejects(pending, { code: 'timeout' });
  wait.resolve(true);
  await setImmediate();
  assert.equal(s.views$.value.length, 2);
  const ack = deferred();
  const sent = deferred();
  s.api.handler.ui.arrangeWorkspaceTab = () => {
    sent.resolve();
    return ack.promise;
  };
  const tab = { action: 'moveTab', tabId: tabs[1].id, before: null };
  const action = s.change(version, tab);
  await sent.promise;
  t.mock.timers.tick(10001);
  await assert.rejects(action, { code: 'timeout' });
  await assert.rejects(s.change(version, tab), stale);
  ack.resolve('applied');
});

function tabItems(s, values = {}) {
  return app.contextMenuItems(s.host, {
    menu: 'tab',
    tabId: 'other',
    paneId: 'secret-other',
    path: '/trash',
    basename: '/workspace/' + s.ws.id,
    ...values,
  });
}
function registerTab(s, run) {
  return s.ctx.ui.registerMenuAction(s.ws, {
    menu: 'tab',
    title: 'بررسی',
    id: 'move',
    run,
  });
}
test('a tab menu provides the same opaque IDs and version as layout and can change its own layout without self-cancellation', async t => {
  const s = await setup(t, { platform: 'desktop' });
  const initial = await s.list();
  let called = false;
  registerTab(s, async (target, signal) => {
    assert.deepEqual(target, {
      workspaceId: s.ws.id,
      menu: 'tab',
      tab: initial.tabs[1],
      paneId: initial.tabs[1].panes[0].id,
      version: initial.version,
    });
    called = true;
    for (const ev of s.events) ev();
    s.bench.active(1);
    await setImmediate();
    signal.throwIfAborted();
  });
  assert.equal(tabItems(s, { basename: '/workspace/other' }).length, 0);
  for (const changed of [
    { path: '/all' },
    { paneId: 'other' },
    { tabId: 'another' },
  ])
    await assert.rejects(tabItems(s, changed)[0].run(), stale);
  assert(!called);
  await tabItems(s)[0].run();
  assert(called);
  s.clean();
});
test('tab menu refuses hidden targets and tracks document and grant changes after dispatch', async t => {
  const s = await setup(t, { platform: 'desktop', cloud: true });
  const id = await s.ctx.docs.create(s.ws, { title: 'Private' });
  s.meta.workbenches[1].views[0].path.pathname = '/' + id;
  let signal;
  const started = deferred();
  registerTab(s, (_target, live) => {
    signal = live;
    started.resolve();
    return new Promise(() => {});
  });
  const target = { path: '/' + id };
  s.server.catalog = (_, audience) => ({
    ...audience,
    ids: [],
    hasMore: false,
  });
  await assert.rejects(tabItems(s, target)[0].run(), stale);
  s.server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.toSorted(),
    hasMore: false,
  });
  const running = tabItems(s, target)[0].run();
  await started.promise;
  await setImmediate();
  assert.equal(signal.aborted, false);
  s.topic('doc.grants.changed').next({ docId: id });
  await assert.rejects(running, denied);
  assert(signal.aborted);
  assert.equal(s.topic('doc.grants.changed').observers.length, 0);
  s.grant(read, false);
  assert.equal(tabItems(s, target).length, 0);
});
