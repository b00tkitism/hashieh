import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { startWith } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const stale = { code: 'stale' };
const denied = { code: 'permission_denied' };
const invalid = { code: 'invalid' };
const indicator = { label: 'آماده 🌱', tone: 'positive' };
const controls = [
  { id: 'pin', label: 'Pin', pressed: false },
  { id: 'rename', label: 'Rename', write: true },
  { id: 'other', label: 'Other', disabled: true },
];

async function eventually(check) {
  for (let i = 0; i < 150; i++) {
    const value = check();
    if (value) return value;
    await delay(10);
  }
  assert.fail('Document header did not settle');
}

async function setup(t, cloud = false) {
  const page = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    manifest: {
      sdkVersion: '1.1.0',
      capabilities: ['notes.read', 'workspace.write'],
    },
  });
  const { ctx, ws, workspace, server, host, topic } = page;
  const { binding } = host;
  const opened = [];
  binding.openDoc = id => opened.push(id);
  const docId = await ctx.docs.create(ws, { title: 'Child' });
  const parent = await ctx.docs.create(ws, { title: 'مسیر' });
  const root = await ctx.docs.create(ws, { title: 'Root' });
  const other = await ctx.docs.create(ws, { title: 'Private note' });
  const visible = new Set([docId, parent, root]);
  server.catalog = ({ only }, audience) => ({
    ...audience,
    hasMore: false,
    ids: only.filter(id => visible.has(id)).toSorted(),
  });
  server.realtime.subscribe = name =>
    topic(name).pipe(startWith({ type: 'ready' }));
  binding.set(workspace, docId);
  const api = ctx.documentHeader;
  const grant = (name, value) =>
    host.grants.set(host.entries.get(plugin), [name], value);
  let entries = [];
  const observed = [];
  const mount = (id = docId) => {
    const stop = app.observeDocumentHeader(host, id, items => {
      entries = items;
      observed.push(items);
    });
    t.after(stop);
    return stop;
  };
  const get = () => entries[0];
  const wait = (expected = () => true) =>
    eventually(() => {
      const item = get();
      return item && !item.busy && expected(item) && item;
    });
  const registered = [];
  const invoked = [];
  const register = (options = {}) =>
    api.register({
      id: 'trail',
      provide(target, signal) {
        registered.push({ target, signal });
        return { indicator, breadcrumbs: [root, parent], controls };
      },
      run(target, id, signal) {
        invoked.push({ target, id, signal });
      },
      ...options,
    });
  return {
    ...page,
    api,
    docId,
    parent,
    root,
    other,
    binding,
    visible,
    grant,
    mount,
    get,
    wait,
    opened,
    observed,
    register,
    registered,
    invoked,
  };
}

test('document headers are lazy, ordered and scoped to the mounted active page', async t => {
  const s = await setup(t);
  const registration = s.register();
  const off = s.mount(s.parent);
  await delay(35);
  assert.equal(s.registered.length, 0);
  off();
  const stop = s.mount();
  const item = await s.wait();
  assert.deepEqual(s.registered[0].target, {
    workspaceId: s.ws.id,
    docId: s.docId,
    readOnly: false,
  });
  assert.equal(item.key, plugin + ':trail');
  assert.deepEqual(item.indicator, indicator);
  assert.deepEqual(
    item.breadcrumbs.map(link => [link.docId, link.title]),
    [
      [s.root, 'Root'],
      [s.parent, 'مسیر'],
    ]
  );
  assert.deepEqual(
    item.controls.map(c => [c.id, c.disabled, c.pressed]),
    [
      ['pin', false, false],
      ['rename', false, undefined],
      ['other', true, undefined],
    ]
  );
  await item.breadcrumbs[1].open();
  assert.deepEqual(s.opened, [s.parent]);
  stop();
  assert.ok(s.registered[0].signal.aborted);
  await assert.rejects(item.controls[0].run(), stale);
  registration.dispose();
  assert.throws(registration.refresh, { code: 'closed' });
});

test('registration rejects unknown fields, duplicates, unsafe IDs and excess contributions', async t => {
  const s = await setup(t);
  for (const options of [
    { id: '' },
    { id: 'a b' },
    { id: 'x'.repeat(65) },
    { provide: 1 },
    { run: 'exec' },
    { color: 'red' },
  ])
    assert.throws(() => s.register(options), invalid);
  const first = s.register();
  assert.throws(() => s.register(), invalid);
  for (const id of ['one', 'two', 'three']) s.register({ id });
  assert.throws(() => s.register({ id: 'extra' }), { code: 'limit' });
  first.dispose();
  assert.doesNotThrow(() => s.register());
});

test('invalid content is isolated and cannot render raw CSS, markup fields or ambiguous buttons', async t => {
  const s = await setup(t);
  const errors = [];
  const entry = s.host.entries.get(plugin);
  entry.lifetime.report = (_, err) => errors.push(err.code);
  const bad = [
    { indicator: { label: 'unsafe', color: 'red' } },
    { indicator: { label: 'line\nbreak' } },
    { indicator: { label: 'spoof\u202e' } },
    { indicator: { label: 'x'.repeat(101) } },
    { breadcrumbs: [s.docId] },
    { breadcrumbs: [s.parent, s.parent] },
    { controls: [controls[0], controls[0]] },
    {
      controls: Array.from({ length: 5 }, (_, i) => ({
        id: 'a' + i,
        label: 'Button',
      })),
    },
    { controls },
  ];
  s.mount();
  s.register({ id: 'valid' });
  await s.wait();
  for (const [index, value] of bad.entries()) {
    const registration = s.register({ provide: () => value, run: undefined });
    await eventually(() => errors.length > index);
    assert.equal(errors[index], 'invalid');
    assert.equal(s.get().key, plugin + ':valid');
    registration.dispose();
  }
  assert.ok(s.observed.every(rows => rows.length <= 1));
});

test('live refresh coalesces content changes and re-resolves native breadcrumb titles', async t => {
  const s = await setup(t);
  s.mount();
  const registration = s.register();
  const first = await s.wait();
  s.binding.invalidate(s.other, 'content');
  s.binding.invalidate(s.parent, 'content');
  assert.equal(s.get().busy, false);
  for (let i = 0; i < 12; i++) s.binding.invalidate(s.docId, 'content');
  assert.equal(s.get().busy, true);
  await assert.rejects(first.controls[0].run(), stale);
  await s.wait();
  assert.equal(s.registered.length, 2);
  assert.ok(s.registered[0].signal.aborted);
  s.workspace.docCollection.meta.setDocMeta(s.parent, { title: 'New heading' });
  await s.wait(item => item.breadcrumbs[1]?.title === 'New heading');
  const current = s.get();
  registration.refresh();
  await assert.rejects(current.breadcrumbs[0].open(), stale);
  await s.wait();
  registration.dispose();
  assert.equal(s.get(), undefined);
});

test('late provider results are aborted on refresh, unmount and page changes', async t => {
  const s = await setup(t);
  const deferred = Promise.withResolvers();
  let first;
  const registration = s.register({
    provide: (_, signal) => {
      if (!first) {
        first = signal;
        return deferred.promise;
      }
      return { indicator };
    },
  });
  s.mount();
  await eventually(() => first);
  registration.refresh();
  assert.ok(first.aborted);
  deferred.resolve({ indicator: { label: 'Stale' } });
  await s.wait();
  assert.ok(
    s.observed.every(rows =>
      rows.every(item => item.indicator.label === indicator.label)
    )
  );
  s.binding.set(s.workspace, s.other);
  assert.equal(s.get(), undefined);
  s.binding.set(s.workspace, s.docId);
  await s.wait();
});

test('read-only pages and revoked write grants disable only writing controls', async t => {
  const s = await setup(t);
  s.binding.set(s.workspace, s.docId, true);
  s.register();
  s.mount();
  const item = await s.wait();
  assert.ok(s.registered[0].target.readOnly);
  assert.ok(item.controls[1].disabled);
  await item.controls[0].run();
  assert.equal(s.invoked[0].id, 'pin');
  assert.ok(s.invoked[0].target.readOnly);
  const disabled = await s.wait();
  await assert.rejects(disabled.controls[2].run(), denied);
  s.binding.set(s.workspace, s.docId);
  s.grant('workspace.write', false);
  const readOnly = await s.wait();
  assert.ok(readOnly.controls[1].disabled);
  await assert.rejects(readOnly.controls[1].run(), denied);
  assert.equal(s.invoked.length, 1);
});

test('fresh update permission is mandatory on each invocation, even after a successful action', async t => {
  const s = await setup(t, true);
  const seen = [];
  let permit = true;
  s.binding.permission = async (workspace, action, id, mode) => {
    seen.push([workspace.id, action, id, mode]);
    return permit;
  };
  s.register();
  s.mount();
  const item = await s.wait();
  await item.controls[1].run();
  assert.deepEqual(seen, [[s.ws.id, 'Doc_Update', s.docId, 'fresh']]);
  assert.ok(s.invoked[0].signal.aborted);
  permit = false;
  await assert.rejects((await s.wait()).controls[1].run(), denied);
  assert.equal(s.invoked.length, 1);
  assert.equal(seen.length, 2);
});

test('a change during authorization invalidates the target and blocks a second click', async t => {
  const s = await setup(t, true);
  const permit = Promise.withResolvers();
  let waiting = false;
  s.binding.permission = () => {
    waiting = true;
    return permit.promise;
  };
  s.register();
  s.mount();
  const item = await s.wait();
  const pending = item.controls[1].run();
  await eventually(() => waiting);
  assert.ok(s.get().busy);
  await assert.rejects(item.controls[0].run(), { code: 'busy' });
  s.binding.invalidate(s.docId, 'content');
  permit.resolve(true);
  await assert.rejects(pending, stale);
  assert.equal(s.invoked.length, 0);
});

test('unreadable breadcrumbs never show and every navigation checks access again', async t => {
  const s = await setup(t, true);
  s.register({
    provide: () => ({ indicator, breadcrumbs: [s.root, s.other, s.parent] }),
  });
  s.mount();
  const item = await s.wait();
  assert.deepEqual(
    item.breadcrumbs.map(link => link.title),
    ['Root', 'مسیر']
  );
  s.visible.delete(s.parent);
  await assert.rejects(item.breadcrumbs[1].open(), denied);
  await s.wait(next => next.breadcrumbs.length === 1);
  assert.deepEqual(s.opened, []);
  s.visible.delete(s.root);
  s.topic('doc.grants.changed').next({ docId: s.root });
  assert.equal(s.get(), undefined);
  await s.wait(next => next.breadcrumbs.length === 0);
});

test('subscriptions are confirmed before any provider sees a cloud doc ID', async t => {
  const s = await setup(t, true);
  s.server.realtime.subscribe = name => s.topic(name);
  s.register({
    provide: (target, signal) => {
      s.registered.push({ target, signal });
      return { indicator };
    },
  });
  s.mount();
  const needed = [
    'doc.grants.changed',
    'doc.share-state.changed',
    'workspace.access.changed',
    'workspace.members.changed',
  ];
  await eventually(() => needed.every(name => s.topic(name).observed));
  for (const name of needed.slice(0, 3)) s.topic(name).next({ type: 'ready' });
  await delay(15);
  assert.equal(s.registered.length, 0);
  s.topic(needed.at(-1)).next({ type: 'ready' });
  await s.wait();
  assert.equal(s.registered.length, 1);
  s.grant('notes.read', false);
  assert.equal(s.get(), undefined);
  assert.ok(s.registered[0].signal.aborted);
  assert.ok(needed.every(name => !s.topic(name).observed));
  assert.throws(() => s.register(), denied);
});

test('late catalog answers cannot resurrect a breadcrumb after a grant change', async t => {
  const s = await setup(t, true);
  const old = s.server.catalog;
  let triggered = false;
  s.server.catalog = (input, audience) => {
    const response = old(input, audience);
    if (!triggered && input.only.includes(s.parent)) {
      triggered = true;
      s.visible.delete(s.parent);
      s.topic('doc.grants.changed').next({ docId: s.parent });
    }
    return response;
  };
  s.register();
  s.mount();
  await s.wait();
  assert.ok(triggered);
  assert.ok(
    s.observed.every(rows =>
      rows.every(item =>
        item.breadcrumbs.every(link => link.docId !== s.parent)
      )
    )
  );
});

test('workspace, account and server scope changes promptly withdraw private content', async t => {
  const s = await setup(t, true);
  const registration = s.register();
  s.mount();
  const item = await s.wait();
  s.server.access.permissions.Workspace_Sync = false;
  s.topic('workspace.access.changed').next({ changed: true });
  assert.equal(s.get(), undefined);
  await assert.rejects(item.breadcrumbs[0].open(), stale);
  await delay(45);
  assert.equal(s.get(), undefined);
  s.server.access.permissions.Workspace_Sync = true;
  s.server.actor = 'other';
  registration.refresh();
  await delay(250);
  assert.equal(s.get(), undefined);
  assert.equal(s.registered.length, 1);
  s.server.actor = 'alice';
  registration.refresh();
  await s.wait();
  s.server.account$.next({ id: 'bob' });
  assert.equal(s.get(), undefined);
  assert.ok(s.registered.at(-1).signal.aborted);
});

test('a running control is cancelled on grant revocation and cannot be replayed', async t => {
  const s = await setup(t, true);
  let live;
  const released = Promise.withResolvers();
  s.register({
    run: (_, id, signal) => {
      live = { signal, id };
      return released.promise;
    },
  });
  s.mount();
  const item = await s.wait();
  const running = item.controls[1].run();
  await eventually(() => live);
  assert.equal(live.id, 'rename');
  s.grant('workspace.write', false);
  assert.ok(live.signal.aborted);
  await assert.rejects(running);
  released.resolve();
  await assert.rejects(item.controls[1].run(), stale);
  assert.ok((await s.wait()).controls[1].disabled);
});
test('an active header waits for a valid inventory entry and recovers on restore', async t => {
  const s = await setup(t);
  const meta = s.workspace.docCollection.meta;
  meta.setDocMeta(s.docId, { trash: true });
  s.register();
  s.mount();
  await delay(50);
  assert.equal(s.registered.length, 0);
  meta.setDocMeta(s.docId, { trash: false });
  const item = await s.wait();
  meta.setDocMeta(s.docId, { trash: true });
  assert.equal(s.get(), undefined);
  await assert.rejects(item.breadcrumbs[0].open(), stale);
  assert.ok(s.registered.at(-1).signal.aborted);
});
test('a quota notice preserves a header and running action until access actually changes', async t => {
  const s = await setup(t, true);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  s.register({
    run: (_, id, signal) => {
      started.resolve({ id, signal });
      return finish.promise;
    },
  });
  s.mount();
  const item = await s.wait();
  const pending = item.controls[1].run();
  const live = await started.promise;
  const pages = () =>
    s.calls.filter(call => call.name === 'workspace.documents.page').length;
  const previous = pages();
  const quota = () =>
    s
      .topic('workspace.access.changed')
      .next({ changed: true, reason: 'quota-state-changed' });
  quota();
  await eventually(() => pages() > previous);
  assert.equal(s.get().busy, true);
  assert.equal(live.signal.aborted, false);
  assert.equal(s.registered.length, 1);
  s.visible.delete(s.parent);
  quota();
  await assert.rejects(pending);
  assert.ok(live.signal.aborted);
  finish.resolve();
  await s.wait(next => next.breadcrumbs.length === 1);
});
