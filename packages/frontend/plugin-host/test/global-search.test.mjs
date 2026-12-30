import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const grant = 'search.provide';
const notes = 'notes.read';
const write = 'workspace.write';
const filter = { id: 'open', label: 'باز' };
const item = (id = 'first', docs = []) => ({
  id,
  title: 'پرسش ' + id,
  preview: 'A plain <tag> & example',
  version: '1',
  actions: [{ id: 'show', label: 'نمایش' }],
  docIds: docs,
});
const query = 'پرسش';
async function setup(t, opts = {}) {
  const s = await collaboration(t, {
    personal: true,
    cloud: !!opts.cloud,
    hostClass: app.Host,
    manifest: { capabilities: opts.grants ?? [grant, notes, write] },
  });
  const { host, ctx, ws, server } = s;
  server.realtime.subscribe = name => {
    const stream = s.topic(name);
    queueMicrotask(() => stream.next({ type: 'ready' }));
    return stream;
  };
  const allowed = new Set();
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.filter(id => allowed.has(id)).toSorted(),
    hasMore: false,
  });
  const requests = [],
    actions = [];
  const spec = {
    id: 'entries',
    label: 'فهرست',
    filters: [filter],
    provide(request) {
      requests.push(request);
      return opts.provide ? opts.provide(request) : { items: [item()] };
    },
    run(request) {
      actions.push(request);
      return opts.run?.(request);
    },
  };
  const register = (changes = {}) =>
    ctx.search.registerResultProvider({ ...spec, ...changes });
  const available = () => host.globalSearch.sources(ws.id);
  const open = (options = {}) =>
    available()[0].load(ws.id, { query, ...options });
  async function create() {
    const id = await ctx.docs.create(ws, { title: 'دفتر' });
    allowed.add(id);
    return id;
  }
  return {
    ...s,
    open,
    register,
    available,
    requests,
    actions,
    allowed,
    create,
  };
}

test('global queries have their own permission. Note reading and writing do not suffice', async t => {
  const s = await setup(t, { grants: [notes, write] });
  assert(s.ctx.env.supports('global-search'));
  assert.throws(() => s.register(), { code: 'missing_capability' });
  assert.deepEqual(s.available(), []);
});

test('one bounded page per registered source, exact filters and cursors, plain text actions and disposal', async t => {
  const s = await setup(t, {
    grants: [grant],
    provide: ({ cursor }) =>
      cursor
        ? { items: [item('second')] }
        : { items: [item()], nextCursor: 'two' },
  });
  const sub = s.register();
  const [source] = s.available();
  assert.equal(source.label, 'فهرست');
  assert.deepEqual(source.filters, [filter]);
  assert.throws(() => s.register(), { code: 'invalid' });
  for (const bad of [
    { id: '' },
    { label: '\u202e' },
    { filters: [filter, filter] },
    { filters: [{ id: '', label: 'x' }] },
    { provide: null },
    { run: 'js' },
  ])
    assert.throws(() => s.register({ id: 'invalid', ...bad }), {
      code: 'invalid',
    });
  for (const bad of [
    { query: ' ' },
    { query: 'a'.repeat(1025) },
    { filter: 'unknown' },
    { cursor: '' },
  ])
    await assert.rejects(s.open(bad), { code: 'invalid' });
  assert.equal(s.requests.length, 0);
  const page = await s.open({ filter: 'open' });
  t.after(page.dispose);
  assert.equal(page.nextCursor, 'two');
  assert.deepEqual(page.items, [item()]);
  const [req] = s.requests;
  assert.equal(req.workspace, s.ws.id);
  assert.equal(req.query, query);
  assert.equal(req.filter, 'open');
  assert.equal(req.limit, 10);
  assert(req.signal instanceof AbortSignal);
  const second = await s.open({ cursor: 'two', filter: 'open' });
  t.after(second.dispose);
  assert.equal(second.items[0].id, 'second');
  assert.equal(s.requests[1].cursor, 'two');
  assert.equal(s.actions.length, 0);
  await assert.rejects(page.run('missing', 'show'), { code: 'stale' });
  await assert.rejects(page.run('first', 'unknown'), { code: 'stale' });
  await page.run('first', 'show');
  assert.equal(s.requests.length, 3);
  assert.equal(s.actions.length, 1);
  const [{ workspace, resultId, actionId, version }] = s.actions;
  assert.deepEqual(
    { workspace, resultId, actionId, version },
    { workspace: s.ws.id, resultId: 'first', actionId: 'show', version: '1' }
  );
  await assert.rejects(page.run('first', 'show'), { code: 'stale' });
  sub.invalidate();
  assert(second.signal.aborted);
  sub.dispose();
  assert.deepEqual(s.available(), []);
  await assert.rejects(source.load(s.ws.id, { query }), { code: 'closed' });
});

test('invalid or ambiguous results do not contribute even when a provider throws', async t => {
  let answer;
  const s = await setup(t, {
    provide: () => {
      if (!answer) throw new Error('restricted title');
      return answer;
    },
  });
  s.register();
  for (const bad of [
    { items: [item(), item()] },
    { items: [{ ...item(), id: '' }] },
    { items: [{ ...item(), actions: [...item().actions, ...item().actions] }] },
    { items: [{ ...item(), title: '\u202etext' }] },
    { items: [{ ...item(), preview: 'x'.repeat(2049) }] },
    { items: [{ ...item(), url: 'https://example.test/' }] },
    { items: Array.from({ length: 11 }, (_, i) => item(String(i))) },
    { items: [], nextCursor: 'here' },
  ]) {
    answer = bad;
    await assert.rejects(s.open({ cursor: 'here' }), { code: 'invalid' });
  }
  answer = null;
  await assert.rejects(
    s.open(),
    e => e.code === 'unavailable' && !e.message.includes('restricted')
  );
});

test('revocation removes current results. Stale actions never run on changed or missing records', async t => {
  let value = item();
  const s = await setup(t, {
    provide: () => ({ items: value ? [value] : [] }),
  });
  s.register();
  for (const update of [
    null,
    { ...item(), version: '2' },
    { ...item(), title: 'renamed' },
    { ...item(), preview: 'updated' },
    { ...item(), actions: [] },
  ]) {
    value = item();
    const page = await s.open();
    value = update;
    await assert.rejects(page.run('first', 'show'), { code: 'stale' });
    page.dispose();
  }
  value = item();
  const last = await s.open();
  s.host.grants.set(s.host.entries.get(plugin), [grant], false);
  assert(last.signal.aborted);
  assert.deepEqual(s.available(), []);
  await assert.rejects(last.run('first', 'show'));
  assert.deepEqual(s.actions, []);
});

test('cloud results require current membership and every associated note, including during action refresh', async t => {
  let rows = [];
  const s = await setup(t, { cloud: true, provide: () => ({ items: rows }) });
  const a = await s.create(),
    b = await s.create();
  s.allowed.delete(b);
  s.register();
  rows = [item(), item('yes', [a]), item('no', [b]), item('mixed', [a, b])];
  const result = await s.open();
  t.after(result.dispose);
  assert.deepEqual(
    result.items.map(x => x.id),
    ['first', 'yes']
  );
  s.allowed.delete(a);
  await assert.rejects(result.run('yes', 'show'), { code: 'stale' });
  assert.equal(s.actions.length, 0);
  const permitted = await s.open();
  t.after(permitted.dispose);
  assert.deepEqual(permitted.items, [item()]);
  s.server.access.permissions.Workspace_Sync = false;
  const before = s.requests.length;
  await assert.rejects(s.open(), { code: 'permission_denied' });
  await assert.rejects(permitted.run('first', 'show'));
  assert.equal(s.requests.length, before);
  assert.equal(s.actions.length, 0);
});

test('a provider without note access can show its own rows only, and the callback cannot see hidden note IDs', async t => {
  const s = await setup(t, {
    grants: [grant],
    provide: () => ({ items: [item(), item('no', ['other'])] }),
  });
  s.register();
  const page = await s.open();
  t.after(page.dispose);
  assert.deepEqual(page.items, [item()]);
  assert.deepEqual(Object.keys(s.requests[0]).sort(), [
    'limit',
    'query',
    'signal',
    'workspace',
  ]);
});

test('abort before delivery, workspace closure, account changes, document trash and provider disposal invalidate output', async t => {
  for (const op of [
    'user',
    'account',
    'dispose',
    'workspace',
    'invalidate',
    'grants',
  ]) {
    const started = Promise.withResolvers();
    const s = await setup(t, {
      cloud: true,
      provide: ({ signal }) => {
        started.resolve(signal);
        return new Promise(() => {});
      },
    });
    const controller = new AbortController();
    const sub = s.register();
    const pending = s.open({ signal: controller.signal });
    const rejects = assert.rejects(pending);
    const request = await started.promise;
    if (op === 'user') controller.abort();
    if (op === 'account') s.server.account$.next({ id: 'other' });
    if (op === 'workspace') s.host.binding.set();
    if (op === 'dispose') sub.dispose();
    if (op === 'invalidate') sub.invalidate();
    if (op === 'grants')
      s.host.grants.set(s.host.entries.get(plugin), [grant], false);
    await rejects;
    assert(request.aborted, op);
  }
  let note;
  const s = await setup(t, {
    provide: () => ({ items: [item('first', [note])] }),
  });
  note = await s.create();
  s.register();
  const first = await s.open();
  await s.ctx.docs.trash(s.ws, note);
  assert(first.signal.aborted);
  const last = await s.open();
  assert.deepEqual(last.items, []);
  last.dispose();
});

test('a disabled provider, disposed view and stale simultaneous clicks cannot dispatch an action', async t => {
  let block,
    attempts = 0;
  const stop = Promise.withResolvers();
  const s = await setup(t, {
    provide: async () => {
      if (block) await stop.promise;
      attempts++;
      return { items: [item()] };
    },
  });
  const sub = s.register();
  const p = await s.open();
  block = true;
  const clicked = p.run('first', 'show');
  const rejected = assert.rejects(clicked);
  await assert.rejects(p.run('first', 'show'), { code: 'busy' });
  p.dispose();
  stop.resolve();
  await rejected;
  assert.equal(s.actions.length, 0);
  block = false;
  const last = await s.open();
  sub.dispose();
  assert(last.signal.aborted);
  await assert.rejects(last.run('first', 'show'));
  assert.equal(s.actions.length, 0);
  assert(attempts >= 2);
});
