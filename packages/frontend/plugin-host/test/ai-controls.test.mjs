import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHost, fixture, id, memory } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const app = await loadModule('./ai-controls-runtime.ts');
const prompt = {
  prompt: 'private prompt',
  context: [{ label: 'explicit', text: 'private note' }],
};
const complete = { type: 'complete', reason: 'stop' };
const text = { type: 'text', text: 'private response' };

async function setup(t, options = {}) {
  const storage = memory();
  const account = options.account ?? crypto.randomUUID();
  const calls = [];
  const adapter = {
    availability: async () => ({ available: true, chat: true }),
    selectedModel: () => 'managed-one',
    async *stream() {
      calls.push('text');
      yield text;
      yield { type: 'complete' };
    },
    async *chat() {
      calls.push('chat');
      yield text;
      yield complete;
    },
    quota: async () => ({ limit: 300, used: 5 }),
    search: async () => {
      calls.push('search');
      return [];
    },
    ...options.adapter,
  };
  const panel = Promise.withResolvers();
  const runtime = createHost(
    {
      storage,
      ai: adapter,
      aiEdits: () => assert.fail('unexpected tool'),
      aiReview: (state, preview, controls) => {
        panel.resolve({ state, preview, controls });
        return { dispose() {} };
      },
    },
    (options.app ?? app).Host
  );
  runtime.account = account;
  runtime.aiAccount = account;
  const rootYDoc = new Y.Doc();
  const workspace = {
    id: options.workspace ?? 'space',
    rootYDoc,
    docCollection: {
      docs: new Map(),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
  };
  runtime.binding.set(workspace, 'doc');
  const source = fixture(
    options.id ?? id,
    {
      sdkVersion: '1.1.0',
      capabilities: options.capabilities ?? ['ai.generate'],
    },
    { activate: ctx => ctx }
  );
  source.savedApproval = source.approval;
  storage.setItem(`enabled:${source.manifest.id}`, source.approval);
  await runtime.load([source]);
  await runtime.start();
  const plugin = await runtime.activate(source.manifest.id);
  const entry = runtime.entries.get(source.manifest.id);
  const place = app.aiPlace(runtime, entry.manifest);
  const read = () => app.readAIControls(place);
  const save = async (
    dailyLimit,
    approvedModels = null,
    old,
    signal = new AbortController().signal
  ) =>
    app.saveAIControls(
      place,
      (old ?? (await read())).revision,
      { dailyLimit, approvedModels },
      () => {},
      signal
    );
  t.after(() => {
    for (const entry of runtime.entries.values()) entry.lifetime.dispose();
    runtime.binding.set();
    rootYDoc.destroy();
  });
  return {
    runtime,
    account,
    adapter,
    plugin,
    entry,
    place,
    read,
    save,
    calls,
    panel: panel.promise,
  };
}

test('a UTC request budget covers generation, chat and semantic search once each and preserves server quota', async t => {
  const state = await setup(t);
  const { ai, search } = state.plugin;
  await state.save(3);
  assert.equal(await ai.generate(prompt), text.text);
  const events = await Array.fromAsync(
    ai.chat({ messages: [{ role: 'user', content: 'private message' }] })
  );
  assert.equal(events.at(-1).type, 'finish');
  assert.deepEqual(
    await search.semantic(state.runtime.binding.current, 'private query'),
    []
  );
  assert.deepEqual(state.calls, ['text', 'chat', 'search']);
  assert.deepEqual(await ai.quota(), { used: 5, limit: 300 });
  const controls = await ai.controls();
  assert.equal(controls.dailyLimit, 3);
  assert.equal(controls.requestsToday, 3);
  assert.equal(controls.approvedModels, null);
  assert.equal(controls.resetsAt % 86_400_000, 0);
  assert.deepEqual(
    controls.usage.map(item => item.kind),
    ['search', 'chat', 'text']
  );
  assert.deepEqual(
    controls.usage.map(item => item.model),
    [null, 'managed-one', 'managed-one']
  );
  for (const item of controls.usage) {
    assert.equal(item.version, '1.0.0');
    assert.equal(item.extensionId, id);
    assert.equal(item.status, 'complete');
    assert(item.at <= Date.now());
  }
  assert.doesNotMatch(
    JSON.stringify(controls),
    /private|account|session|docId|workspace/i
  );
  controls.usage[0].status = 'failed';
  assert.equal((await ai.controls()).usage[0].status, 'complete');
  assert.deepEqual(await ai.availability(), {
    available: false,
    reason: 'quota',
  });
  await assert.rejects(ai.generate(prompt), { code: 'quota' });
  await assert.rejects(
    search.semantic(state.runtime.binding.current, 'query'),
    { code: 'quota' }
  );
  assert.equal(state.calls.length, 3);
});

test('two host instances and different workspaces share one last request atomically', async t => {
  const a = await setup(t);
  const b = await setup(t, {
    app: await loadModule('./ai-controls-runtime.ts'),
    account: a.account,
    workspace: 'other',
  });
  await a.save(1);
  const results = await Promise.allSettled([
    a.plugin.ai.generate(prompt),
    b.plugin.ai.generate(prompt),
  ]);
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(results.find(x => x.status === 'rejected').reason.code, 'quota');
  assert.equal(a.calls.length + b.calls.length, 1);
  assert.equal((await b.plugin.ai.controls()).requestsToday, 1);
  const otherAccount = await setup(t);
  const otherExtension = await setup(t, {
    account: a.account,
    id: 'org.example.other',
  });
  for (const s of [otherAccount, otherExtension]) {
    assert.equal((await s.plugin.ai.controls()).requestsToday, 0);
    assert.equal((await s.plugin.ai.controls()).usage.length, 0);
  }
});

test('model restrictions require a confirmed target, reject automatic routing and never pass search queries to an opaque model', async t => {
  const state = await setup(t);
  const { ai } = state.plugin;
  await state.save(5, ['managed-one']);
  assert.deepEqual((await ai.controls()).approvedModels, ['managed-one']);
  assert.equal(await ai.generate(prompt), text.text);
  state.adapter.selectedModel = () => 'other';
  await assert.rejects(ai.generate(prompt), { code: 'permission_denied' });
  state.adapter.selectedModel = undefined;
  await assert.rejects(ai.generate(prompt), { code: 'permission_denied' });
  await assert.rejects(
    state.plugin.search.semantic(
      state.runtime.binding.current,
      'private query'
    ),
    { code: 'permission_denied' }
  );
  assert.deepEqual(state.calls, ['text']);
  assert.equal((await ai.controls()).requestsToday, 1);
});

test('changes during a held capability lookup abort it before dispatch and dispose subscriptions', async t => {
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const state = await setup(t, {
    adapter: {
      availability: async (scope, signal) => {
        started.resolve(signal);
        return pending.promise;
      },
    },
  });
  const answer = state.plugin.ai.generate(prompt);
  const signal = await started.promise;
  const failed = assert.rejects(answer, { code: 'stale_context' });
  await state.save(0);
  await failed;
  assert(signal.aborted);
  pending.resolve({ available: true });
  assert.equal(state.calls.length, 0);
  assert.equal((await state.read()).requestsToday, 0);
});

test('budget is committed before the first chunk and interrupted or failed attempts are never refunded', async t => {
  const state = await setup(t);
  const { ai } = state.plugin;
  await state.save(3);
  const iterator = ai.stream(prompt);
  assert.equal((await iterator.next()).value, text.text);
  assert.equal((await ai.controls()).usage[0].status, 'started');
  await iterator.return();
  assert.equal((await ai.controls()).usage[0].status, 'cancelled');
  state.adapter.stream = async function* () {
    yield { type: 'complete' };
  };
  await assert.rejects(ai.generate(prompt), { code: 'provider' });
  assert.equal((await ai.controls()).usage[0].status, 'failed');
  const started = Promise.withResolvers();
  state.adapter.stream = async function* (_input, _scope, signal) {
    started.resolve(signal);
    await new Promise(resolve =>
      signal.addEventListener('abort', resolve, { once: true })
    );
    yield text;
  };
  const next = ai.generate(prompt);
  const signal = await started.promise;
  const refused = assert.rejects(next, { code: 'stale_context' });
  await state.save(0);
  await refused;
  assert(signal.aborted);
  const controls = await ai.controls();
  assert.equal(controls.requestsToday, 3);
  assert.deepEqual(
    controls.usage.map(item => item.status),
    ['failed', 'failed', 'cancelled']
  );
});

test('settings use compare and swap, retain counters, and validate bounded choices', async t => {
  const s = await setup(t);
  const old = await s.read();
  await s.plugin.ai.generate(prompt);
  const row = await s.save(2, ['permitted'], old);
  assert.equal(row.requestsToday, 1);
  await assert.rejects(s.save(999, null, old), { code: 'conflict' });
  await assert.rejects(s.save(7, null, row, AbortSignal.abort()), {
    code: 'cancelled',
  });
  for (const bad of [NaN, -1, 1.1, 10001])
    await assert.rejects(s.save(bad), { code: 'invalid_request' });
  for (const bad of [
    [],
    [''],
    ['a', 'a'],
    ['\u202e'],
    ['a'.repeat(257)],
    Array.from({ length: 65 }, (_, i) => 'id-' + i),
  ]) {
    await assert.rejects(s.save(1, bad), { code: 'invalid_request' });
  }
  assert.deepEqual(await s.read(), row);
});

test('a review is attributed to the extension for the user only, leaves its case text private and costs no request', async t => {
  const s = await setup(t);
  await s.save(0);
  const answer = s.plugin.ai.review({
    summary: 'private summary',
    action: {
      details: [{ label: 'private action', value: 'private value' }],
      confirm: () => assert.fail('Rejected action ran'),
    },
  });
  const { state, controls } = await s.panel;
  assert.equal(state.owner.id, id);
  controls.reject();
  assert.equal((await answer).status, 'rejected');
  const native = await s.read();
  assert.equal(native.reviews.length, 1);
  assert.equal(native.reviews[0].kind, 'action');
  assert.equal(native.reviews[0].status, 'rejected');
  assert.doesNotMatch(JSON.stringify(native), /private/);
  const visible = await s.plugin.ai.controls();
  assert.equal(visible.requestsToday, 0);
  assert.deepEqual(visible.usage, []);
  assert.equal('reviews' in visible, false);
});

test('denial, cancelled reads, changed accounts and removed installations cannot retrieve control history', async t => {
  const s = await setup(t);
  const { ai } = s.plugin;
  await assert.rejects(ai.controls({ signal: AbortSignal.abort() }), {
    code: 'cancelled',
  });
  const held = Promise.withResolvers();
  const queued = app.enqueue(s.place.db, () => held.promise);
  const pending = ai.controls();
  s.runtime.aiAccount = 'changed';
  held.resolve();
  await queued;
  await assert.rejects(pending, { code: 'stale_context' });
  s.runtime.aiAccount = s.account;
  s.runtime.grants.set(s.entry, ['ai.generate'], false);
  await assert.rejects(ai.controls(), { code: 'permission_denied' });
  const other = await setup(t, { capabilities: [] });
  await assert.rejects(other.plugin.ai.controls(), {
    code: 'permission_denied',
  });
  s.entry.lifetime.dispose();
  await assert.rejects(ai.controls(), { code: 'cancelled' });
});

test('reopening keeps the counter and advancing across UTC midnight renews it without deleting history', async t => {
  const s = await setup(t);
  await s.save(1);
  await s.plugin.ai.generate(prompt);
  const other = await setup(t, { account: s.account });
  const old = await other.plugin.ai.controls();
  assert.equal(old.requestsToday, 1);
  t.mock.method(Date, 'now', () => old.resetsAt + 1);
  const next = await other.plugin.ai.controls();
  assert.equal(next.requestsToday, 0);
  assert.equal(next.usage.length, 1);
  await other.plugin.ai.generate(prompt);
  t.mock.restoreAll();
  await assert.rejects(s.plugin.ai.generate(prompt), { code: 'quota' });
});

test('a malformed durable record blocks dispatch and never resets an explicit restriction', async t => {
  const s = await setup(t);
  await s.save(0);
  await app.transact(s.place.db, 'readwrite', store =>
    app.read(store.put({ broken: true }, 'host:ai-controls:v1'))
  );
  await assert.rejects(s.plugin.ai.generate(prompt), { code: 'unavailable' });
  await assert.rejects(s.plugin.ai.controls(), { code: 'unavailable' });
  assert.deepEqual(s.calls, []);
});

test('availability follows policy changes, exhaustion, the UTC reset and the current account', async t => {
  const s = await setup(t);
  await s.save(0);
  const { ai } = s.plugin;
  assert.deepEqual(await ai.availability(), {
    available: false,
    reason: 'quota',
  });
  let events = 0;
  const sub = ai.onDidChangeAvailability(() => events++);
  await s.save(1);
  assert.equal(events, 1);
  assert.deepEqual(await ai.availability(), { available: true, chat: true });
  await ai.generate(prompt);
  await s.read();
  assert.equal(events, 2);
  const other = await setup(t);
  s.runtime.aiAccount = other.account;
  s.runtime.update();
  await Promise.resolve();
  const before = events;
  await s.save(2);
  assert.equal(events, before);
  await other.save(0);
  assert.equal(events, before + 1);
  sub.dispose();
  await other.save(1);
  assert.equal(events, before + 1);
});

test('exhaustion schedules the next UTC reset and disposing the observer cancels it', async t => {
  const s = await setup(t);
  await s.save(1);
  await s.plugin.ai.generate(prompt);
  const { resetsAt } = await s.plugin.ai.controls();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: resetsAt - 30 });
  let events = 0;
  const sub = s.plugin.ai.onDidChangeAvailability(() => events++);
  await s.read();
  t.mock.timers.tick(29);
  await Promise.resolve();
  assert.equal(events, 0);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(events, 1);
  assert.equal((await s.plugin.ai.controls()).requestsToday, 0);
  sub.dispose();
});

test('cancellation interrupts control reads queued behind another local write', async t => {
  const s = await setup(t);
  const hold = Promise.withResolvers();
  const pending = app.enqueue(s.place.db, () => hold.promise);
  const controller = new AbortController();
  try {
    const blocked = s.plugin.ai.controls({ signal: controller.signal });
    controller.abort();
    await assert.rejects(blocked, { code: 'cancelled' });
  } finally {
    hold.resolve();
    await pending;
  }
});

test('a removed managed model stays visible in the draft until explicitly unchecked', () => {
  assert.deepEqual(app.modelChoices(['A', 'B'], ['A']), [
    { id: 'A', unavailable: false },
    { id: 'B', unavailable: false },
  ]);
  assert.deepEqual(app.modelChoices(['B'], ['A', 'B'], ['C']), [
    { id: 'B', unavailable: false },
    { id: 'A', unavailable: true },
    { id: 'C', unavailable: true },
  ]);
  assert.deepEqual(app.modelChoices(['B'], ['B']), [
    { id: 'B', unavailable: false },
  ]);
});

for (const rotateEntry of [true, false]) {
  test(`pending control loads and saves cannot resurrect an installation after removal (local = ${rotateEntry})`, async t => {
    const s = await setup(t);
    const saved = await s.save(2);
    const held = Promise.withResolvers();
    const queued = app.enqueue(s.place.db, () => held.promise);
    const load = assert.rejects(s.read(), { code: 'permission_denied' });
    const save = assert.rejects(s.save(7, null, saved), {
      code: 'permission_denied',
    });
    const rotated = crypto.randomUUID();
    s.runtime.storage.setItem(`installation:${id}`, rotated);
    if (rotateEntry) s.entry.installation = rotated;
    held.resolve();
    await queued;
    await Promise.all([load, save]);
    const actual = await app.transact(s.place.db, 'readonly', store =>
      app.read(store.get('host:ai-controls:v1'))
    );
    assert.equal(actual.value.dailyLimit, 2);
  });
}

test('only the last 100 requests remain visible and an undone review replaces its original outcome', async t => {
  const s = await setup(t);
  const row = await s.save(110);
  const controller = new AbortController();
  for (let index = 0; index < 101; index++) {
    await app.startAIUsage(
      s.place,
      row.revision,
      'text',
      'managed-' + index,
      () => {},
      controller.signal
    );
  }
  const reviewId = crypto.randomUUID();
  await app.recordAIReview(s.place, reviewId, 'edit', 'applied');
  await app.recordAIReview(s.place, reviewId, 'edit', 'undone');
  const settings = await s.read();
  assert.equal(settings.usage.length, 100);
  assert.equal(settings.usage[0].model, 'managed-100');
  assert.equal(settings.usage.at(-1).model, 'managed-1');
  assert.equal(settings.requestsToday, 101);
  assert.equal(settings.reviews.length, 1);
  assert.equal(settings.reviews[0].status, 'undone');
  assert.equal((await s.plugin.ai.controls()).usage.length, 100);
});
