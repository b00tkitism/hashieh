import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { startWith } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const invalid = { code: 'invalid' };
const stale = { code: 'stale' };
const denied = { code: 'permission_denied' };
const closed = { code: 'closed' };
const limit = { code: 'limit' };
const provider = {
  id: 'queue',
  title: 'Work queue',
  columns: [
    { id: 'score', title: 'Score', type: 'number', sortable: true },
    { id: 'name', title: 'Display', type: 'text', sortable: true },
    { id: 'group', title: 'Team', type: 'text' },
  ],
  badges: [
    { id: 'pinned', label: 'سنجاق 🌱', tone: 'positive' },
    { id: 'due', label: 'Review', tone: 'warning' },
  ],
  filters: [
    { id: 'open', title: 'Open' },
    { id: 'later', title: 'Later' },
  ],
  actions: [
    { id: 'inspect', title: 'Inspect' },
    { id: 'mark', title: 'Mark', write: true },
  ],
};
const eventually = async check => {
  for (let n = 0; n < 150; n++) {
    const result = check();
    if (result) return result;
    await delay(10);
  }
  assert.fail('All Docs did not settle');
};

async function setup(t, cloud = false) {
  const fixture = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    manifest: {
      sdkVersion: '1.1.0',
      capabilities: ['notes.read', 'workspace.write'],
    },
  });
  const { ctx, ws, host, workspace, server, topic } = fixture;
  const { binding } = host;
  const doc = title => ctx.docs.create(ws, { title });
  const a = await doc('Alpha');
  const b = await doc('Beta');
  const c = await doc('Gamma');
  const d = await doc('Delta');
  const hidden = await doc('Private');
  const visible = new Set([a, b, c, d]);
  server.catalog = ({ only }, audience) => ({
    ...audience,
    hasMore: false,
    ids: only.filter(id => visible.has(id)).toSorted(),
  });
  const subscriptions = [];
  server.realtime.subscribe = (name, input) => {
    subscriptions.push({ name, input });
    return topic(name).pipe(startWith({ type: 'ready' }));
  };
  binding.set(workspace);
  const api = ctx.allDocs;
  const received = [];
  const register = (options = {}) =>
    api.register(ws, {
      ...provider,
      run(target, id, signal) {
        received.push({ target, id, signal });
      },
      ...options,
    });
  const rows = [
    {
      docId: a,
      values: { score: 10, name: 'Alpha' },
      filterIds: ['open'],
      badgeIds: ['pinned', 'due'],
    },
    { docId: b, values: { score: 2, name: 'Beta' }, filterIds: ['open'] },
    { docId: c, values: { score: 2, name: 'Gamma' }, filterIds: ['later'] },
    {
      docId: hidden,
      values: { score: -1, name: 'Private' },
      filterIds: ['open'],
      badgeIds: ['due'],
    },
  ];
  const groups = [
    { key: 'First', items: [a, c, d, b] },
    { key: 'Second', items: [b, d, a] },
    { key: 'Third', items: [d] },
  ];
  const native = { groups, selectedDocIds: [b, a] };
  const history = [];
  let current;
  const mount = () => {
    const stop = app.observeAllDocs(host, ws.id, state => {
      current = state;
      history.push(state);
    });
    t.after(stop);
    return stop;
  };
  const wait = () => eventually(() => current);
  const get = () => current;
  const project = (options = {}, input = native.groups) =>
    app.projectAllDocs(current, input, options);
  const actions = (
    docId = a,
    projected = native.groups,
    signal = new AbortController().signal
  ) =>
    app.allDocsActions(current, docId, {
      ...native,
      projected,
      signal,
      read: () => native,
    });
  const grant = (name, value) =>
    host.grants.set(host.entries.get(plugin), [name], value);
  return {
    ...fixture,
    a,
    b,
    c,
    d,
    hidden,
    visible,
    subscriptions,
    binding,
    api,
    register,
    received,
    rows,
    groups,
    native,
    history,
    mount,
    wait,
    get,
    project,
    actions,
    grant,
  };
}

test('All Docs preserves native occurrences, grouping, tie order and unregistered notes', async t => {
  const s = await setup(t);
  const native = structuredClone(s.groups);
  const registration = s.register();
  registration.update(s.rows.slice(0, 2));
  registration.update(s.rows.slice(2));
  s.mount();
  await s.wait();
  const raw = s.project();
  assert.strictEqual(raw.groups, s.groups);
  assert.equal(raw.fields.length, 3);
  assert.equal(raw.orders.length, 4);
  assert.equal(raw.values(s.a).cell, 10);
  assert.deepEqual(
    raw.values(s.a).badges.map(item => [item.label, item.tone]),
    [
      ['سنجاق 🌱', 'positive'],
      ['Review', 'warning'],
    ]
  );
  assert.equal(raw.values(s.d), undefined);
  const sort = index =>
    s.project({ sort: raw.orders[index].key }).groups.map(group => group.items);
  assert.deepEqual(sort(0), [[s.c, s.b, s.a, s.d], [s.b, s.a, s.d], [s.d]]);
  assert.deepEqual(sort(1), [[s.a, s.c, s.b, s.d], [s.a, s.b, s.d], [s.d]]);
  assert.deepEqual(sort(2)[0], [s.a, s.b, s.c, s.d]);
  assert.deepEqual(sort(3)[0], [s.c, s.b, s.a, s.d]);
  const options = {
    field: raw.fields[1].key,
    filter: raw.filters[0].key,
    sort: raw.orders[0].key,
  };
  const filtered = s.project(options);
  assert.equal(filtered.values(s.a).cell, 'Alpha');
  assert.deepEqual(filtered.groups, [
    { key: 'First', items: [s.b, s.a] },
    { key: 'Second', items: [s.b, s.a] },
  ]);
  assert.deepEqual(s.project({ filter: raw.filters[1].key }).groups, [
    { key: 'First', items: [s.c] },
  ]);
  assert.deepEqual(
    s.project(options, [{ key: 'Pinned', items: [s.b] }]).groups,
    [{ key: 'Pinned', items: [s.b] }]
  );
  assert.deepEqual(s.groups, native);
  assert.equal(s.project({ field: '' }).values(s.a).cell, undefined);
});

test('definitions are bounded, typed and namespaced per extension', async t => {
  const s = await setup(t);
  for (const changes of [
    { id: 'a b' },
    { color: 'red' },
    { title: '\n' },
    { title: 'unsafe\u202e' },
    { title: 'x'.repeat(129) },
    { run: undefined },
    { columns: [provider.columns[0], provider.columns[0]] },
    { badges: [{ id: 'badge', label: 'x', tone: 'red' }] },
    {
      filters: Array.from({ length: 9 }, (_, i) => ({
        id: 'f' + i,
        title: 'Filter',
      })),
    },
  ])
    assert.throws(() => s.register(changes), invalid);
  assert.throws(
    () => s.api.register(s.ws, { id: 'empty', title: 'Nothing' }),
    invalid
  );
  const first = s.register();
  assert.throws(() => s.register(), invalid);
  const other = s.register({ id: 'bar' });
  assert.throws(() => s.register({ id: 'baz' }), limit);
  s.mount();
  await s.wait();
  const fields = s.project().fields;
  assert.equal(fields.length, 6);
  assert.notEqual(fields[0].key, fields[3].key);
  first.dispose();
  other.dispose();
  assert.equal(s.get(), undefined);
});

test('batched replacements and removals are detached and reject invalid updates atomically', async t => {
  const s = await setup(t);
  const data = s.register();
  const rows = structuredClone(s.rows);
  data.update(rows);
  rows[0].values.score = 999;
  rows[0].badgeIds.length = 0;
  s.mount();
  await s.wait();
  const before = s.project();
  assert.equal(before.values(s.a).cell, 10);
  assert.equal(before.values(s.a).badges.length, 2);
  const change = { docId: s.a, values: { score: 77 } };
  for (const bad of [
    { docId: s.b, values: { score: '77' } },
    { docId: s.b, values: { score: Infinity } },
    { docId: s.b, values: { other: 'x' } },
    { docId: s.b, values: { name: '\u202e' } },
    { docId: s.b, filterIds: ['missing'] },
    { docId: s.b, badgeIds: ['pinned', 'pinned'] },
    { docId: '..' },
    { docId: s.ws.id },
    { docId: s.a },
  ])
    assert.throws(() => data.update([change, bad]), invalid);
  assert.throws(() => data.update([change], [s.a]), invalid);
  assert.throws(() => data.update([], ['invalid/id']), invalid);
  assert.throws(
    () =>
      data.update(
        Array.from({ length: 101 }, (_, i) => ({ docId: 'item' + i }))
      ),
    limit
  );
  assert.equal(s.project().values(s.a).cell, 10);
  data.update([change], [s.b]);
  assert.equal(before.values(s.a), undefined);
  assert.equal(s.get(), undefined);
  await s.wait();
  assert.equal(s.project().values(s.a).cell, 77);
  assert.deepEqual(s.project().values(s.a).badges, []);
  assert.equal(s.project().values(s.b), undefined);
  data.dispose();
  assert.throws(() => data.update([]), closed);
});

test('off-screen authoring stays lazy and limits resident cloud rows across providers', async t => {
  const s = await setup(t, true);
  const count = s.calls.length;
  const first = s.register();
  const second = s.register({ id: 'other' });
  const batch = (start, n) =>
    Array.from({ length: n }, (_, i) => ({ docId: 'doc' + (start + i) }));
  first.update(batch(0, 100));
  first.update(batch(100, 100));
  second.update(batch(200, 56));
  assert.throws(() => second.update(batch(256, 1)), limit);
  first.update([], ['doc0']);
  second.update(batch(256, 1));
  assert.equal(s.calls.length, count);
  assert.equal(s.subscriptions.length, 0);
  first.dispose();
  second.dispose();
});

test('cloud decorations require confirmed workspace and note access without probing hidden IDs', async t => {
  const s = await setup(t, true);
  const data = s.register();
  data.update(s.rows);
  const stop = s.mount();
  await s.wait();
  const initial = s.project();
  assert.equal(initial.values(s.hidden), undefined);
  const shown = s.project({ filter: initial.filters[0].key }, [
    { key: 'A', items: [s.a, s.hidden] },
  ]);
  assert.deepEqual(shown.groups[0].items, [s.a]);
  const watches = s.subscriptions
    .filter(item => item.name === 'doc.grants.changed')
    .map(item => item.input.docId);
  assert.deepEqual(watches.toSorted(), [s.a, s.b, s.c].toSorted());
  s.visible.delete(s.a);
  s.topic('doc.grants.changed').next({ docId: s.a });
  assert.equal(s.get(), undefined);
  assert.equal(initial.values(s.a), undefined);
  await s.wait();
  assert.equal(s.project().values(s.a), undefined);
  stop();
  for (const name of [
    'doc.grants.changed',
    'doc.share-state.changed',
    'workspace.members.changed',
    'workspace.access.changed',
  ])
    assert.equal(s.topic(name).observed, false);
});

test('in-flight authorizations cannot publish stale rows after grant or account change', async t => {
  const s = await setup(t, true);
  const subscription = s.register();
  subscription.update(s.rows);
  const old = s.server.catalog;
  let changed = false;
  s.server.catalog = (input, audience) => {
    const response = old(input, audience);
    if (!changed && s.topic('doc.grants.changed').observed) {
      changed = true;
      s.visible.delete(s.a);
      s.topic('doc.grants.changed').next({ docId: s.a });
    }
    return response;
  };
  s.mount();
  await s.wait();
  assert.ok(changed);
  assert.ok(s.history.every(value => !value?.visible.has(s.a)));
  s.server.account$.next({ id: 'bob' });
  s.server.account$.next({ id: 'alice' });
  assert.equal(s.get(), undefined);
  assert.throws(() => subscription.update([]), closed);
  assert.equal(s.topic('doc.grants.changed').observed, false);
});

test('row commands receive the clicked row and an independent fresh copy of the native selection', async t => {
  const s = await setup(t, true);
  s.register();
  s.mount();
  await s.wait();
  const calls = [];
  s.binding.permission = async (ws, action, id, mode) => {
    calls.push({ ws: ws.id, action, id, mode });
    return true;
  };
  await s.actions(s.c)[0].run();
  assert.equal(calls.length, 0);
  assert.deepEqual(s.received[0].target, {
    workspaceId: s.ws.id,
    docId: s.c,
    selectedDocIds: [s.b, s.a],
  });
  s.received[0].target.selectedDocIds.length = 0;
  assert.deepEqual(s.native.selectedDocIds, [s.b, s.a]);
  await s.actions(s.a)[1].run();
  assert.equal(s.received[1].id, 'mark');
  assert.ok(s.received[1].signal.aborted);
  // The catalog returns IDs in server order. Authorization must cover
  // both targets exactly once, independent of their random IDs.
  assert.deepEqual(
    calls.toSorted((a, b) => a.id.localeCompare(b.id)),
    [s.a, s.b]
      .toSorted((a, b) => a.localeCompare(b))
      .map(id => ({
        ws: s.ws.id,
        action: 'Doc_Update',
        id,
        mode: 'fresh',
      }))
  );
  s.binding.permission = async (_ws, _name, id) => id !== s.b;
  await assert.rejects(s.actions(s.c)[1].run(), denied);
  assert.equal(s.received.length, 2);
});

test('native filters, changed selection and visibility losses reject the whole action target', async t => {
  const s = await setup(t, true);
  s.register();
  s.mount();
  await s.wait();
  const before = s.actions()[0];
  s.native.selectedDocIds = [s.c];
  await assert.rejects(before.run(), stale);
  await assert.rejects(
    s.actions(s.a, [{ key: 'Only', items: [s.a] }])[0].run(),
    stale
  );
  s.visible.delete(s.c);
  await assert.rejects(s.actions()[0].run(), denied);
  s.visible.add(s.c);
  const old = s.actions()[0];
  s.native.groups = structuredClone(s.groups);
  await assert.rejects(old.run(), stale);
  s.native.selectedDocIds = Array.from({ length: 34 }, (_, i) => 'n' + i);
  assert.ok(s.actions()[0].disabled);
  assert.equal(s.received.length, 0);
});

test('late edit permission does not dispatch against another selection, overlapping commands or an unmounted pane', async t => {
  const s = await setup(t, true);
  s.register();
  s.mount();
  await s.wait();
  for (const reason of ['selection', 'unmount']) {
    const permit = Promise.withResolvers();
    const requested = Promise.withResolvers();
    const pane = new AbortController();
    s.binding.permission = () => {
      requested.resolve();
      return permit.promise;
    };
    const commands = s.actions(s.a, s.groups, pane.signal);
    const pending = commands[1].run();
    await requested.promise;
    await assert.rejects(commands[0].run(), { code: 'busy' });
    if (reason === 'selection') s.native.selectedDocIds = [s.c];
    else pane.abort();
    permit.resolve(true);
    await assert.rejects(pending);
    assert.equal(s.received.length, 0);
  }
});

test('unreadable selected rows and denied workspace roles cannot leak through a row command', async t => {
  const s = await setup(t, true);
  s.register();
  s.mount();
  await s.wait();
  const original = s.server.catalog;
  s.server.catalog = (input, audience) => {
    const response = original(input, audience);
    if (s.topic('doc.grants.changed').observed)
      s.topic('doc.grants.changed').next({ docId: s.b });
    return response;
  };
  await assert.rejects(s.actions()[0].run());
  assert.equal(s.received.length, 0);
  s.server.catalog = original;
  s.server.access.role = 'Unknown';
  await assert.rejects(s.actions()[0].run(), denied);
  s.server.access.role = 'Owner';
  s.server.access.permissions.Workspace_Sync = false;
  s.topic('workspace.access.changed').next({ changed: true });
  assert.equal(s.get(), undefined);
  await delay(80);
  assert.equal(s.get(), undefined);
});

test('grant revocation stops a running action, closes the data handle and removes all watches', async t => {
  const s = await setup(t, true);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const data = s.register({
    run: (_, id, signal) => {
      started.resolve({ id, signal });
      return finish.promise;
    },
  });
  data.update(s.rows);
  s.mount();
  await s.wait();
  s.grant('workspace.write', false);
  await s.wait();
  assert.ok(s.actions()[1].disabled);
  const pending = s.actions()[0].run();
  const action = await started.promise;
  assert.equal(action.id, 'inspect');
  s.grant('notes.read', false);
  assert.ok(action.signal.aborted);
  assert.equal(s.get(), undefined);
  await assert.rejects(pending);
  finish.resolve();
  assert.equal(s.topic('doc.grants.changed').observed, false);
  assert.throws(() => data.update([]), closed);
});

test('offline changes, same-object workspace rebind and local grant losses expire old rows', async t => {
  const s = await setup(t);
  const data = s.register();
  data.update(s.rows);
  s.mount();
  await s.wait();
  const model = s.project();
  const action = s.actions()[0];
  s.binding.access = {
    known: (_ws, id) => ({
      read: id === s.a ? 'denied' : 'allowed',
      write: 'allowed',
    }),
    refresh() {},
    watch() {
      return () => {};
    },
  };
  s.binding.accessChanged.emit();
  assert.equal(model.values(s.a), undefined);
  await assert.rejects(action.run(), stale);
  await s.wait();
  assert.equal(s.project().values(s.a), undefined);
  assert.deepEqual(s.actions(s.a), []);
  s.binding.set(undefined);
  s.binding.set(s.workspace);
  assert.throws(() => data.update([]), closed);
  assert.equal(s.get(), undefined);
});
test('a command survives its own asynchronous row updates and unrelated providers, preserving the busy guard', async t => {
  const s = await setup(t, true);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const registration = s.register({
    run: (_, id, signal) => {
      registration.update([{ docId: s.a, values: { score: 41 } }]);
      started.resolve({ id, signal });
      return finish.promise;
    },
  });
  const other = s.register({ id: 'extra', actions: [] });
  registration.update(s.rows);
  const stop = s.mount();
  await s.wait();
  const pending = s.actions()[0].run();
  const live = await started.promise;
  assert.equal(live.id, 'inspect');
  await s.wait();
  assert.equal(s.project().values(s.a).cell, 41);
  assert.equal(live.signal.aborted, false);
  await assert.rejects(s.actions()[0].run(), { code: 'busy' });
  other.update([{ docId: s.b, badgeIds: ['pinned'] }]);
  await s.wait();
  assert.equal(s.project().values(s.b).badges[0].id, 'pinned');
  assert.equal(live.signal.aborted, false);
  await assert.rejects(s.actions()[0].run(), { code: 'busy' });
  finish.resolve();
  await pending;
  assert.ok(live.signal.aborted);
  stop();
});

test('busy commands continue through an unrelated upload, then end on a genuine permission loss', async t => {
  const s = await setup(t, true);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const data = s.register({
    run: (_, id, signal) => {
      started.resolve({ id, signal });
      return finish.promise;
    },
  });
  data.update(s.rows);
  s.mount();
  const before = await s.wait();
  const pending = s.actions()[1].run();
  const live = await started.promise;
  assert.equal(live.id, 'mark');
  const pages = () =>
    s.calls.filter(call => call.name === 'workspace.documents.page').length;
  const count = pages();
  const notice = () =>
    s
      .topic('workspace.access.changed')
      .next({ changed: true, reason: 'quota-state-changed' });
  notice();
  await eventually(() => pages() >= count + 2);
  assert.strictEqual(s.get(), before);
  assert.equal(live.signal.aborted, false);
  await assert.rejects(s.actions()[1].run(), { code: 'busy' });
  s.visible.delete(s.a);
  notice();
  await assert.rejects(pending);
  assert.ok(live.signal.aborted);
  finish.resolve();
  await eventually(() => before.signal.aborted);
  await s.wait();
  assert.equal(s.project().values(s.a), undefined);
});

test('an active row action ends on pane unmount, even after its original projection was replaced', async t => {
  const s = await setup(t, true);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const data = s.register({
    run: (_, id, signal) => {
      started.resolve({ id, signal });
      return finish.promise;
    },
  });
  const stop = s.mount();
  await s.wait();
  const pending = s.actions()[0].run();
  const live = await started.promise;
  data.update(s.rows);
  await s.wait();
  assert.equal(live.signal.aborted, false);
  stop();
  await assert.rejects(pending);
  assert.ok(live.signal.aborted);
  finish.resolve();
});

test('quota refresh is opt-in and does not change ordinary access subscriptions', async t => {
  const s = await setup(t, true);
  const seen = [];
  const access = s.binding.organisation(s.workspace).access;
  const stop = access.watchAccess(
    'workspace.members.changed',
    () => seen.push('changed'),
    () => seen.push('end'),
    { ready: () => seen.push('ready'), offline: () => seen.push('offline') }
  );
  s.topic('workspace.access.changed').next({
    changed: true,
    reason: 'quota-state-changed',
  });
  s.topic('workspace.members.changed').next({
    changed: true,
    reason: 'quota-state-changed',
  });
  stop();
  assert.deepEqual(seen, ['ready', 'changed', 'changed']);
});
