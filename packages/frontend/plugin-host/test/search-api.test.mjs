import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createHost, fixture, id, memory } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

function workspace(...ids) {
  return {
    id: 'notes',
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs: new Map(
        ids.map(key => [key, { loaded: true, spaceDoc: new Y.Doc() }])
      ),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
    engine: {},
  };
}

async function setup(t, options, activate = ctx => ctx) {
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  const runtime = createHost(options);
  runtime.binding.set(workspace('a', 'b', 'c'));
  await runtime.load([fixture(id, {}, { activate })]);
  await runtime.start();
  const ctx = await runtime.activate(id);
  t.after(() => runtime.entries.get(id).lifetime.dispose());
  return { runtime, ctx, ws: ctx.workspaces.current };
}

test('a query passes its options on and leaves out what the plugin may not see', async t => {
  const calls = [];
  const { runtime, ctx, ws } = await setup(t, {
    async search(_ws, text, options, signal) {
      assert(signal instanceof AbortSignal);
      calls.push([text, options]);
      const items = ['a', 'b', 'gone'].map(docId => ({ docId }));
      return { items, cursor: 'c3', indexing: true };
    },
    async references(_ws, query) {
      calls.push(query);
      const pairs = ['ab', 'ac', 'ca', 'a?'];
      return {
        items: pairs.map(([docId, targetDocId]) => ({ docId, targetDocId })),
        complete: true,
      };
    },
  });
  runtime.binding.access = {
    known: (_ws, docId) => ({ read: docId === 'b' ? 'denied' : 'unknown' }),
    refresh() {},
  };
  const options = { limit: 3, docIds: ['a'], prefer: 'remote' };
  const page = await ctx.search.query(ws, 'text', options);
  assert.deepEqual(page, {
    items: [{ docId: 'a' }],
    cursor: 'c3',
    indexing: true,
  });
  // The first plugins looped over the result.
  assert.deepEqual([...page], page.items);
  const references = await ctx.docs.references(ws, { from: 'a' });
  assert.deepEqual(references, {
    items: [
      { docId: 'a', targetDocId: 'c' },
      { docId: 'c', targetDocId: 'a' },
    ],
    complete: true,
  });
  await ctx.docs.references(ws);
  assert.deepEqual(calls, [['text', options], { from: 'a' }, {}]);
});

test('queries end with their signal, the workspace or the plugin, and name other failures', async t => {
  let answer = () => new Promise(() => {});
  const signals = [];
  const query = (_ws, _query, ...rest) => {
    signals.push(rest.at(-1));
    return answer();
  };
  const { runtime, ctx, ws } = await setup(t, {
    search: query,
    references: query,
  });
  const controller = new AbortController();
  const { signal } = controller;
  const pending = [
    ctx.search.query(ws, 'text', { signal }),
    ctx.docs.references(ws, { signal }),
  ];
  controller.abort(new Error('next key'));
  for (const result of pending) await assert.rejects(result, /next key/);
  assert(signals.every(({ aborted }) => aborted));
  assert.equal(signals.length, 2);

  answer = () => Promise.reject(new Error('Failed to fetch'));
  await assert.rejects(ctx.docs.references(ws), error => {
    assert.equal(error.code, 'unavailable');
    assert.equal(error.cause.message, 'Failed to fetch');
    return true;
  });
  answer = () => new Promise(() => {});
  const closing = ctx.docs.references(ws);
  runtime.binding.set();
  await assert.rejects(closing, { code: 'closed' });
  await assert.rejects(ctx.docs.references(ws), { code: 'closed' });
});

test('index changes reach a plugin until it stops listening or the workspace closes', async t => {
  const watching = new Set();
  const { runtime, ctx, ws } = await setup(t, {
    watchIndex(_ws, changed) {
      watching.add(changed);
      return () => watching.delete(changed);
    },
  });
  const states = [];
  const first = ctx.search.onDidChangeIndex(ws, state => states.push(state));
  ctx.search.onDidChangeIndex(ws, () => {
    throw new Error('broken listener');
  });
  for (const changed of watching) changed({ indexing: true });
  assert.deepEqual(states, [{ indexing: true }]);
  first.dispose();
  assert.equal(watching.size, 1);
  runtime.binding.set();
  assert.equal(watching.size, 0);
  assert.equal(
    ctx.diagnostics.snapshot().resources['event:search.index'],
    undefined
  );
});

test('content providers are checked, named and counted', async t => {
  const { runtime, ctx } = await setup(t);
  const provide = () => 'text';
  const register = provider => ctx.search.registerContentProvider(provider);
  for (const wrong of [
    { version: 1, provide },
    { id: 'a b', version: 1, provide },
    { id: 'a', provide },
    { id: 'a', version: 1.5, provide },
    { id: 'a', version: 1 },
    { id: 'a', version: 1, flavours: 'affine:image', provide },
  ]) {
    assert.throws(() => register(wrong), { code: 'invalid' });
  }
  const flavours = ['affine:image'];
  const named = register({ id: 'a', version: 2, flavours, provide });
  assert.throws(() => register({ id: 'a', version: 2, provide }), {
    code: 'invalid',
  });
  register(provide);
  register(provide);
  const all = () =>
    [...runtime.providers].map(({ id, version, flavours }) => [
      id,
      version,
      flavours,
    ]);
  assert.deepEqual(all(), [
    ['a', 2, flavours],
    ['default-0', '1.0.0', undefined],
    ['default-1', '1.0.0', undefined],
  ]);

  const stale = [];
  runtime.staleText.subscribe(ids => stale.push(ids));
  named.invalidate(['a']);
  named.invalidate();
  named.dispose();
  named.invalidate(['b']);
  assert.deepEqual(stale, [['a'], undefined]);
  register({ id: 'a', version: 3, provide });

  const [{ report }] = runtime.providers;
  const snapshot = () => ctx.diagnostics.snapshot().searchProviders;
  assert.deepEqual(snapshot(), { failed: 0, truncated: 0 });
  const failure = new Error('offline');
  for (let i = 0; i < 3; i++) report('failed', failure);
  report('truncated', { docId: 'a', blockId: 'p' });
  assert.deepEqual(snapshot(), { failed: 3, truncated: 1 });
  const { calls } = console.error.mock;
  assert.equal(calls.length, 1);
  assert(calls[0].arguments.includes(failure));
  assert.equal(console.warn.mock.calls.length, 1);
});

test('text of a plugin that starts later stays, and goes once the plugin is disabled', async t => {
  const { connectIndex } = await loadModule('../src/search-api.ts');
  const channel = new BroadcastChannel('affine-ext:index:4');
  const announced = [];
  channel.onmessage = ({ data }) => announced.push(data.providers);
  t.after(() => channel.close());
  const names = () =>
    announced.at(-1)?.map(({ key, live }) => [key, live !== undefined]);
  const storage = memory();
  const provider = { id: 'scan', version: 1, provide: () => 'text' };
  const source = () =>
    fixture(
      id,
      { activation: ['onDoc'] },
      { activate: ctx => ctx.search.registerContentProvider(provider) }
    );
  const window = async () => {
    const runtime = createHost({ storage });
    runtime.binding.set(workspace('a'));
    await runtime.load([source()]);
    await runtime.start();
    const disconnect = connectIndex(runtime);
    t.after(disconnect);
    await delay(20);
    return { runtime, disconnect };
  };
  const first = await window();
  // This account never had a provider, but another one on this device may have.
  assert.deepEqual(names(), []);
  await first.runtime.activate(id);
  await delay(20);
  assert.deepEqual(names(), [[`${id}:scan`, true]]);
  first.disconnect();
  await delay(20);

  const { runtime } = await window();
  assert.deepEqual(names(), [[`${id}:scan`, false]]);
  await runtime.activate(id);
  await delay(20);
  assert.deepEqual(names(), [[`${id}:scan`, true]]);
  await runtime.enable(id, false);
  await delay(20);
  assert.deepEqual(names(), []);
});
