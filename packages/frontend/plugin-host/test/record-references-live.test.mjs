import assert from 'node:assert/strict';
import { test } from 'node:test';

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { BehaviorSubject, startWith } from 'rxjs';

import { app } from './documents-fixture.mjs';
import { loadModule } from './load-module.mjs';
import { setupWorkbench } from './workbench-navigation-fixture.mjs';

const read = 'records.read';
const search = 'search.provide';
const navigate = 'workbench.navigate';
const policy = 'workspace.records.policy.changed';
const access = 'workspace.access.changed';
const uuid = () => crypto.randomUUID();
const title = 'کنترل';
const body = 'Selected <text>';
const types = ['parcel', 'sensor'];
const action = { id: 'open', label: 'Open' };
const wsChange = { changed: true, reason: 'record-policy-updated' };

async function setup(t, capabilities = [read, search, navigate], cloud = true) {
  const s = await setupWorkbench(t, cloud, capabilities, {
    review: async () => true,
    plugin: {
      configure(host) {
        for (const type of types)
          host.registerRecordType({
            type,
            version: 1,
            ...(type === 'parcel' && {
              relationships: [
                {
                  key: 'reads',
                  from: 'record',
                  fromType: type,
                  to: 'record',
                  toType: 'sensor',
                  cardinality: 'many-to-many',
                },
                {
                  key: 'cites',
                  from: 'record',
                  fromType: type,
                  to: 'note',
                  cardinality: 'many-to-many',
                },
              ],
            }),
            fields: [
              { key: 'name', kind: 'text', required: true },
              { key: 'summary', kind: 'text' },
              { key: 'amount', kind: 'number' },
            ],
          });
      },
      activate: ctx => ctx,
    },
  });
  const { entry, server, binding, ctx, ws } = s;
  const approval = 'sha256:' + '1'.repeat(64);
  Object.assign(entry.source, {
    approval,
    savedApproval: approval,
    hashes: new Set([approval]),
  });
  const rows = types.map(type => ({
    type,
    id: uuid(),
    version: uuid(),
    schemaVersion: 1,
    values: { name: title, summary: body, amount: 72 },
  }));
  const target = ({ type, id }) => ({
    kind: 'structured',
    type,
    id,
    titleField: 'name',
    previewField: 'summary',
  });
  const reference = target(rows[0]);
  const state = {
    hidden: new Set(),
    validFor: 60000,
    calls: [],
    actions: [],
  };
  const enrollmentId = uuid(),
    policyVersion = uuid();
  const native = server.realtime.request;
  server.realtime.subscribe = name => {
    // Readers may lack Workspace.Users.Read.
    assert.notEqual(name, 'workspace.members.changed');
    return s.topic(name).pipe(startWith({ type: 'ready' }));
  };
  server.realtime.request = async (name, input, opts) => {
    if (!name.startsWith('workspace.records')) return native(name, input, opts);
    const { task, ...scope } = input;
    state.calls.push(task.action);
    const reply = result => structuredClone({ ...scope, result });
    if (task.action === 'connect')
      return reply({
        status: 'connected',
        authority: { leaseId: uuid(), enrollmentId, policyVersion },
      });
    assert.equal(task.action, 'get');
    if (task.reviewTarget) state.calls.push('review');
    const row = rows.find(r => r.type === scope.type && r.id === task.id);
    const response =
      !row || state.hidden.has(row.id)
        ? reply({ status: 'error', code: 'permission_denied' })
        : reply({ status: 'ok', record: row });
    if (
      task.reviewTarget &&
      response.result.status === 'ok' &&
      state.validFor !== undefined
    )
      response.reviewMs = state.validFor;
    await state.before?.(opts.signal);
    return response;
  };

  if (!cloud) {
    for (const row of rows) await ctx.records.prepare(ws, row.type);
    for (const { type, id, values } of rows) {
      const result = await ctx.records.create(ws, { type, id, values });
      assert.equal(result.status, 'ok');
    }
  }

  const modal = document.createElement('div');
  document.body.append(modal);
  t.after(() => modal.remove());
  const peek = {
    active$: new BehaviorSubject(null),
    show$: new BehaviorSubject(null),
    async open(info) {
      assert.equal(info.type, 'template');
      peek.active$.next({ info });
      peek.show$.next({ value: true });
      const parent = document.createElement('div');
      modal.replaceChildren(parent);
      app.modules.lit.render(info.template, parent);
      const article = parent.querySelector('article');
      article.getBoundingClientRect = () => ({ height: 320 });
      state.mount?.();
    },
    close() {
      modal.replaceChildren();
      peek.show$.next({ value: false });
      peek.active$.next(null);
    },
  };
  binding.preview = () =>
    app.createPreviewAdapter(
      peek,
      binding,
      () => true,
      () => {}
    );
  const preview = (ref = reference, options) =>
    ctx.previews.open(ws, ref, options);
  const item = async (row = rows[0]) => ({
    id: row.type,
    version: (await ctx.records.get(ws, row)).version,
    reference: target(row),
    actions: [action],
  });
  const register = provide =>
    ctx.search.registerResultProvider({
      id: 'list',
      label: 'Measurements',
      provide,
      run: choice => state.actions.push(choice),
    });
  const load = () =>
    s.host.globalSearch.sources(ws.id)[0].load(ws.id, { query: title });
  t.after(() => entry.lifetime.dispose());
  return { ...s, preview, item, register, load, reference, rows, modal, state };
}

test('Z07 and Z10 revoke a visible structured result and mounted card without changing the note or workspace', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('record-references-live'));
  assert.deepEqual(s.state.calls, []);
  const item = await s.item();
  s.register(() => ({ items: [item], nextCursor: 'another' }));
  const page = await s.load();
  t.after(page.dispose);
  assert.equal(page.items[0].title, title);
  assert.equal(page.items[0].preview, body);
  const card = await s.preview();
  t.after(card.close);
  assert.equal(s.modal.querySelector('h2').textContent.trim(), title);
  assert.equal(s.modal.querySelector('p').textContent.trim(), body);
  s.state.hidden.add(s.reference.id);
  s.topic(policy).next(wsChange);
  assert(page.signal.aborted);
  assert.deepEqual(page.items, []);
  assert.equal(page.nextCursor, undefined);
  assert.equal(s.modal.textContent, '');
  assert.equal((await card.closed).reason, 'expired');
  await assert.rejects(page.run(item.id, 'open'));
  assert.deepEqual(s.state.actions, []);
  const fresh = await s.load();
  t.after(fresh.dispose);
  assert.deepEqual(fresh.items, []);
  assert.equal(fresh.nextCursor, undefined);
  await assert.rejects(s.preview(), { code: 'permission_denied' });
});

test('Z10 checks every linked note when a delayed record read completes', async t => {
  const s = await setup(t, [read, search, 'notes.read', 'workspace.write']);
  const docId = await s.ctx.docs.create(s.ws, { title: 'Linked note' });
  let allowed = true;
  s.server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: allowed ? only : [],
    hasMore: false,
  });
  const item = { ...(await s.item()), docIds: [docId] };
  s.register(() => ({ items: [item], nextCursor: 'another' }));
  const current = await s.load();
  assert.equal(current.items.length, 1);
  current.dispose();
  // The access change precedes the live notification. Only the server knows.
  s.state.before = () => {
    allowed = false;
  };
  const page = await s.load();
  t.after(page.dispose);
  assert.deepEqual(page.items, []);
  assert.equal(page.nextCursor, undefined);
});

test('Z07 opens an authorized structured card with no note, closes on revocation and releases observers', async t => {
  const s = await setup(t, [read, navigate]);
  const card = await s.preview();
  t.after(card.close);
  assert(s.modal.textContent.includes(title));
  assert.equal(s.modal.querySelector('text'), null);
  s.topic(policy).next(wsChange);
  assert.equal(s.modal.textContent, '');
  assert.equal((await card.closed).reason, 'expired');
  for (const name of [access, policy]) assert(!s.topic(name).observed, name);
});

test('Z07 and Z10 use bounded plain text without splitting a code point', async t => {
  const s = await setup(t);
  const value = s.rows[0].values;
  value.name = 'x'.repeat(139) + '😀';
  value.summary = 'Line\nbreak\u202ehere' + 'x'.repeat(2048);
  const current = await s.item();
  s.register(() => ({ items: [current] }));
  const page = await s.load();
  t.after(page.dispose);
  const [row] = page.items;
  assert.equal(row.title, 'x'.repeat(139));
  assert.equal(row.preview.length, 2048);
  assert(row.preview.startsWith('Line break here'));
  const card = await s.preview();
  t.after(card.close);
  assert.equal(s.modal.querySelector('h2').textContent.trim(), row.title);
  assert.equal(s.modal.querySelector('p').textContent.trim(), row.preview);
});

test('Z10 checks the declared row and fields, hides the cursor and never delegates its reads to the consumer', async t => {
  const s = await setup(t);
  const a = await s.item();
  const b = await s.item(s.rows[1]);
  const all = [a, b];
  s.register(() => ({ items: all, nextCursor: 'another' }));
  s.ctx.records.get = () => assert.fail('public getter intercepted host data');
  assert(!('referenceData' in s.ctx));
  s.state.calls.length = 0;
  let page = await s.load();
  assert.equal(page.items.length, 2);
  assert.equal(page.nextCursor, 'another');
  assert.deepEqual(s.state.calls.toSorted(), [
    'connect',
    'connect',
    'get',
    'get',
    'review',
    'review',
  ]);
  await page.run(b.id, 'open');
  assert.equal(s.state.actions[0].version, b.version);
  s.rows[0].version = uuid();
  await assert.rejects(page.run(a.id, 'open'), { code: 'stale' });
  assert(page.signal.aborted);
  assert.equal(s.state.actions.length, 1);
  page = await s.load();
  assert.deepEqual(
    page.items.map(row => row.id),
    [b.id]
  );
  assert.equal(page.nextCursor, undefined);
  page.dispose();
  for (const hidden of ['summary', 'name']) {
    delete s.rows[1].values[hidden];
    const current = await s.load();
    assert.deepEqual(current.items, []);
    assert.equal(current.nextCursor, undefined);
    await assert.rejects(s.preview(b.reference), { code: 'permission_denied' });
    s.rows[1].values[hidden] = 'Visible';
    current.dispose();
  }
  for (const key of ['amount', 'unknown']) {
    all[1] = { ...b, reference: { ...b.reference, titleField: key } };
    const filtered = await s.load();
    assert.deepEqual(filtered.items, []);
    filtered.dispose();
  }
  const override = { ...b.reference, extensionId: 'other' };
  await assert.rejects(s.preview(override), { code: 'invalid' });
  for (const extra of [
    { title: 'Untrusted' },
    { preview: 'Untrusted' },
    { reference: override },
    { reference: { ...b.reference, workspaceId: 'other' } },
    { reference: { ...b.reference, id: 'bad' } },
  ]) {
    all[1] = { ...b, ...extra };
    await assert.rejects(s.load(), { code: 'invalid' });
  }
});

test('Z07 and Z10 require current records.read, including after a quick regrant', async t => {
  const s = await setup(t);
  const item = await s.item();
  s.register(() => ({ items: [item] }));
  const page = await s.load();
  const card = await s.preview();
  s.grant(read, false);
  assert(page.signal.aborted);
  assert.equal(s.modal.textContent, '');
  assert.equal((await card.closed).reason, 'expired');
  const before = s.state.calls.length;
  const denied = await s.load();
  assert.deepEqual(denied.items, []);
  denied.dispose();
  await assert.rejects(s.preview(), { code: 'permission_denied' });
  assert.equal(s.state.calls.length, before);
  s.grant(read, true);
  const stale = await s.load();
  assert.deepEqual(stale.items, []);
  stale.dispose();
  await assert.rejects(page.run(item.id, 'open'));
  assert.equal(s.state.actions.length, 0);
});

test('Z07 and Z10 close on expiration, membership change, disconnect or account replacement', async t => {
  for (const event of ['deadline', 'membership', 'offline', 'account']) {
    const s = await setup(t);
    if (event === 'deadline') s.state.validFor = 500;
    const item = await s.item();
    s.register(() => ({ items: [item] }));
    const page = await s.load();
    t.after(page.dispose);
    const card = await s.preview();
    t.after(card.close);
    if (event === 'membership') s.topic(access).next(wsChange);
    if (event === 'offline') s.topic(policy).complete();
    if (event === 'account') s.server.account$.next({ id: 'bob' });
    assert.equal((await card.closed).reason, 'expired', event);
    assert(page.signal.aborted, event);
    assert.equal(s.modal.textContent, '', event);
    assert(!s.topic(policy).observed, event);
    assert(!s.topic(access).observed, event);
  }
});

test('Z07 and Z10 suppress a delayed read after a policy notice, including mid-mount', async t => {
  for (const surface of ['card', 'page', 'mount']) {
    const s = await setup(t);
    const item = await s.item();
    s.register(() => ({ items: [item] }));
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    if (surface === 'mount')
      s.state.mount = () => {
        s.topic(policy).next(wsChange);
        entered.resolve();
      };
    else
      s.state.before = async signal => {
        entered.resolve(signal);
        await release.promise;
      };
    const failure = assert.rejects(surface === 'page' ? s.load() : s.preview());
    const signal = await entered.promise;
    if (signal) {
      s.topic(policy).next(wsChange);
      assert(signal.aborted);
      release.resolve();
    }
    await failure;
    assert.equal(s.modal.textContent, '');
    assert(!s.topic(policy).observed);
    assert(!s.topic(access).observed);
  }
});

test('Z07 and Z10 resolve local inverse links on two record types and a native note across renames and deletion', async t => {
  const s = await setup(
    t,
    [
      read,
      search,
      navigate,
      'workspace.write',
      'notes.read',
      'records.manage',
      'records.write',
      'records.share',
      'records.delete',
    ],
    false
  );
  const { ws, ctx, rows } = s;
  const { relationships } = ctx.records;
  const docId = await ctx.docs.create(ws, { title: 'Recording' });
  const a = await s.item();
  const b = await s.item(rows[1]);
  const from = { kind: 'record', type: a.id, id: a.reference.id };
  const endpoints = [
    { key: 'reads', to: { kind: 'record', type: b.id, id: b.reference.id } },
    { key: 'cites', to: { kind: 'note', docId } },
  ];
  const back = ({ key, to }) =>
    relationships.list(ws, { type: from.type, key, side: 'to', endpoint: to });
  for (const endpoint of endpoints) {
    const link = await relationships.link(ws, {
      type: from.type,
      from,
      ...endpoint,
    });
    assert.deepEqual(await back(endpoint), [link]);
    assert.deepEqual(link.from, from);
  }
  const source = s.register(() => ({ items: [{ ...a, docIds: [docId] }] }));
  const withNote = await s.load();
  assert.equal(withNote.items.length, 1);
  const card = await s.preview(a.reference);
  assert(s.modal.textContent.includes(title));
  card.close();
  const saved = await ctx.records.update(
    ws,
    { ...from, version: a.version },
    { name: 'Renamed' }
  );
  assert.equal(saved.status, 'ok');
  const renamed = await s.preview(a.reference);
  assert(s.modal.textContent.includes('Renamed'));
  renamed.close();
  await ctx.docs.trash(ws, docId);
  assert(withNote.signal.aborted);
  source.dispose();
  assert.deepEqual(await back(endpoints[1]), []);
  await ctx.docs.restore(ws, docId);
  const items = [await s.item(), b];
  s.register(() => ({ items }));
  const page = await s.load();
  assert.deepEqual(
    page.items.map(row => row.title),
    ['Renamed', title]
  );
  for (const endpoint of endpoints) {
    const [link] = await back(endpoint);
    assert.deepEqual(link.from, from);
    await relationships.unlink(ws, link);
  }
  const current = await ctx.records.get(ws, from);
  assert.equal(await ctx.records.remove(ws, current), 'removed');
  await assert.rejects(page.run(a.id, 'open'));
  assert(page.signal.aborted);
  const refreshed = await s.load();
  assert.deepEqual(
    refreshed.items.map(row => row.id),
    [b.id]
  );
  refreshed.dispose();
  await assert.rejects(s.preview(a.reference));
  assert.equal(s.state.calls.length, 0);
});

test('Z07 and Z10 plain edits and deletions close stale views even without a policy event', async t => {
  const s = await setup(t);
  const item = await s.item();
  s.register(() => ({ items: [item] }));
  // Only trigger the long refresh callbacks. Native mounting and authorization
  // timers keep using their real clock.
  const scheduled = new Set();
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (ms === 15000) scheduled.add(callback);
    return schedule(callback, ms, ...args);
  });
  const page = await s.load();
  const card = await s.preview();
  t.after(page.dispose);
  t.after(card.close);
  assert.equal(scheduled.size, 3);
  s.rows[0].version = uuid();
  s.rows[0].values.name = 'After update';
  const aborted = Promise.withResolvers();
  page.signal.addEventListener('abort', aborted.resolve, { once: true });
  for (const refresh of scheduled) refresh();
  await Promise.all([card.closed, aborted.promise]);
  assert.deepEqual(page.items, []);
  assert.equal(s.modal.textContent, '');
  assert(!s.topic(policy).observed);
  scheduled.clear();
  const next = await s.preview();
  t.after(next.close);
  assert(s.modal.textContent.includes('After update'));
  s.rows.splice(0, 1);
  for (const refresh of scheduled) refresh();
  assert.equal((await next.closed).reason, 'expired');
  assert.equal(s.modal.textContent, '');
});

test('Z10 a provider may order two projections of a record and cannot change the chosen target during dispatch', async t => {
  const s = await setup(t);
  const item = await s.item();
  const next = { ...item, id: 'alternate' };
  const pageData = { items: [item, next] };
  s.register(() => pageData);
  const page = await s.load();
  t.after(page.dispose);
  assert.deepEqual(
    page.items.map(row => row.id),
    [item.id, next.id]
  );
  assert.equal(s.state.calls.filter(key => key === 'review').length, 1);
  // Identical displayed values do not make a new target interchangeable.
  const replacement = await s.item(s.rows[1]);
  pageData.items[1] = { ...replacement, id: next.id };
  await assert.rejects(page.run(next.id, 'open'), { code: 'stale' });
  assert.equal(s.state.actions.length, 0);
  assert(page.signal.aborted);
});

test('Z10 a policy change cancels a held action and leaves text-only sources usable', async t => {
  const s = await setup(t);
  const item = await s.item();
  const hold = Promise.withResolvers();
  const started = Promise.withResolvers();
  s.ctx.search.registerResultProvider({
    id: 'records',
    label: 'Results',
    provide: () => ({ items: [item] }),
    async run({ signal }) {
      started.resolve(signal);
      await hold.promise;
      signal.throwIfAborted();
      s.state.actions.push('completed');
    },
  });
  s.register(() => ({ items: [{ id: 'plain', title: 'Help', version: '1' }] }));
  const page = await s.load();
  t.after(page.dispose);
  const other = await s.host.globalSearch
    .sources(s.ws.id)[1]
    .load(s.ws.id, { query: title });
  t.after(other.dispose);
  const rejected = assert.rejects(page.run(item.id, 'open'));
  const signal = await started.promise;
  s.topic(policy).next(wsChange);
  assert(signal.aborted);
  hold.resolve();
  await rejected;
  assert(page.signal.aborted);
  assert.deepEqual(s.state.actions, []);
  assert(!other.signal.aborted);
  assert.equal(other.items[0].title, 'Help');
});

test('Z10 a failed action tears down its hidden projection before retry or unmount', async t => {
  const s = await setup(t);
  const item = await s.item();
  s.ctx.search.registerResultProvider({
    id: 'samples',
    label: 'Samples',
    provide: () => ({ items: [item] }),
    run() {
      throw new Error('Rejected');
    },
  });
  let start;
  const { PluginSearchResults } = await loadModule(
    '../src/global-search-view.tsx',
    {
      React,
      setTimeout: callback => {
        start = callback;
      },
    },
    {
      react: React,
      '@affine/i18n': {
        useI18n: () => new Proxy({}, { get: (_, key) => () => key }),
      },
      './runtime': { host: s.host, usePluginRevision: () => 1 },
    }
  );
  const root = createRoot(s.modal);
  const previous = globalThis.IS_REACT_ACT_ENVIRONMENT;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () =>
      root.render(
        React.createElement(PluginSearchResults, {
          workspace: s.ws.id,
          query: title,
        })
      )
    );
    await act(async () => start());
    assert(s.topic(policy).observed);
    await act(async () => s.modal.querySelector('article button').click());
    assert.equal(s.modal.querySelector('article'), null);
    assert.match(
      s.modal.querySelector('[role=status]').textContent,
      /\.error$/
    );
    assert(!s.topic(policy).observed);
    assert(!s.topic(access).observed);
  } finally {
    await act(async () => root.unmount());
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous;
  }
});
