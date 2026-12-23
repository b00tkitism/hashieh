import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createHost, fixture, id, memory } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const request = () => ({
  prompt: 'Draft a question',
  context: [{ label: 'Selection', text: 'Synthetic source' }],
});
const failure = code => error => {
  assert.equal(error.name, 'AIError');
  assert.equal(error.code, code);
  assert.doesNotMatch(
    error.message,
    /secret|Synthetic source|Draft a question/
  );
  return true;
};

async function setup(context, overrides = {}) {
  const calls = [];
  const signals = [];
  const storage = memory();
  const adapter = {
    availability: async () => ({ available: true }),
    async *stream(input, scope, signal) {
      calls.push({ input, scope });
      signals.push(signal);
      yield { type: 'text', text: 'Question ' };
      yield { type: 'text', text: 'answer' };
      yield { type: 'complete' };
    },
    ...overrides.adapter,
  };
  const runtime = createHost({
    storage,
    ai: overrides.noAdapter ? undefined : adapter,
  });
  runtime.account = Object.hasOwn(overrides, 'account')
    ? overrides.account
    : 'account';
  // Nobody signed in: the host reports no AI account.
  runtime.aiAccount = runtime.account === 'local' ? undefined : runtime.account;
  const rootYDoc = new Y.Doc();
  const workspace = {
    id: 'workspace',
    rootYDoc,
    docCollection: {
      docs: new Map(),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
  };
  runtime.binding.set(workspace, 'doc');
  const source = fixture(
    id,
    { capabilities: overrides.capabilities ?? ['ai.generate'] },
    { activate: value => value }
  );
  source.savedApproval = source.approval;
  source.checkSession = overrides.checkSession;
  storage.setItem(`enabled:${id}`, source.approval);
  await runtime.load([source]);
  await runtime.start();
  const plugin = await runtime.activate(id);
  context.after(() => {
    for (const entry of runtime.entries.values()) entry.lifetime.dispose();
    runtime.binding.set();
    rootYDoc.destroy();
  });
  return {
    runtime,
    plugin,
    source,
    storage,
    calls,
    signals,
    adapter,
    workspace,
  };
}

test('AI generation collects the same stream and sends only detached explicit context', async context => {
  const { plugin, calls, signals } = await setup(context);
  assert.deepEqual(await plugin.ai.availability(), { available: true });
  const input = request();
  const stream = plugin.ai.stream(input);
  input.prompt = 'Changed later';
  input.context[0].text = 'Changed later';
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  assert.deepEqual(chunks, ['Question ', 'answer']);
  assert.equal(await plugin.ai.generate(request()), chunks.join(''));
  assert.deepEqual(
    calls.map(call => call.scope),
    Array.from({ length: 2 }).fill({
      account: 'account',
      workspaceId: 'workspace',
      docId: 'doc',
    })
  );
  assert.deepEqual(calls[0].input, { ...request(), maxOutputChars: 8192 });
  assert(Object.isFrozen(calls[0].input));
  assert(Object.isFrozen(calls[0].input.context[0]));
  assert(signals.every(signal => signal.aborted));
});

test('AI consent is separate from network, workspace-write and tool permissions', async context => {
  const { plugin, calls } = await setup(context, {
    capabilities: ['net', 'workspace.write', 'ai.tools'],
  });
  assert.deepEqual(await plugin.ai.availability(), {
    available: false,
    reason: 'permission_denied',
  });
  await assert.rejects(
    plugin.ai.generate(request()),
    failure('permission_denied')
  );
  assert.equal(calls.length, 0);
});

test('AI install/update permission descriptions expose data transfer, quota and action consent', async () => {
  const { manifest } = await loadModule('../src/manifest.ts');
  const { changes, permissionDescription, readAccess } = await loadModule(
    '../src/permissions.ts'
  );
  const before = manifest.parse(fixture(id).manifest);
  const after = manifest.parse({
    ...before,
    capabilities: ['ai.generate', 'ai.tools'],
  });
  assert.deepEqual(changes(before, after), ['+ ai.generate', '+ ai.tools']);
  assert.match(permissionDescription('ai.generate'), /text.*AFFiNE AI.*quota/);
  assert.match(
    permissionDescription('ai.tools'),
    /actions.*results.*confirmation/
  );
  const { capability } = await loadModule('../src/manifest.ts');
  for (const key of capability.options) {
    // The name alone says nothing to the person approving it.
    assert.match(permissionDescription(key), /^[\w.]+: [A-Z].{20,}\.$/);
  }
  assert.match(readAccess(), /read the notes stored on this device/);
});

test('AI is unavailable without an adapter, account or workspace and non-AI APIs remain usable', async context => {
  const { plugin } = await setup(context, { noAdapter: true });
  assert.deepEqual(await plugin.ai.availability(), {
    available: false,
    reason: 'unavailable',
  });
  await assert.rejects(plugin.ai.generate(request()), failure('unavailable'));
  assert.deepEqual(plugin.commands.list(), []);
  for (const account of [undefined, 'local']) {
    const state = await setup(context, { account });
    assert.deepEqual(await state.plugin.ai.availability(), {
      available: false,
      reason: 'unavailable',
    });
  }
  const local = await setup(context);
  local.runtime.binding.set();
  assert.deepEqual(await local.plugin.ai.availability(), {
    available: false,
    reason: 'unavailable',
  });
});

test('AI input is bounded and validated before the adapter starts', async context => {
  const { plugin, calls } = await setup(context);
  for (const change of [
    { prompt: '' },
    { context: undefined },
    { context: [null] },
    { context: [{ label: '', text: 'a' }] },
    { context: Array.from({ length: 17 }).fill({ label: 'a', text: 'b' }) },
    { maxOutputChars: 0 },
    { maxOutputChars: 32769 },
    { timeoutMs: Infinity },
    { timeoutMs: 60001 },
    { timeoutMs: 1.5 },
    { signal: {} },
    { signal: null },
  ]) {
    await assert.rejects(
      plugin.ai.generate({ ...request(), ...change }),
      failure('invalid_request')
    );
  }
  await assert.rejects(
    plugin.ai.generate({ ...request(), prompt: 'a'.repeat(32769) }),
    failure('limit_exceeded')
  );
  await assert.rejects(
    plugin.ai.generate({
      ...request(),
      context: [{ label: 'context', text: 'a'.repeat(32768) }],
    }),
    failure('limit_exceeded')
  );
  assert.equal(calls.length, 0);
});

test('AI never returns partial generation as success after an unexplained EOF', async context => {
  const { plugin } = await setup(context, {
    adapter: {
      async *stream() {
        yield { type: 'text', text: 'Partial' };
      },
    },
  });
  await assert.rejects(plugin.ai.generate(request()), failure('transport'));
  const iterator = plugin.ai.stream(request());
  assert.deepEqual(await iterator.next(), { value: 'Partial', done: false });
  await assert.rejects(iterator.next(), failure('transport'));
});

test('AI rejects malformed output, output overflow and sanitizes provider exceptions', async context => {
  for (const [event, code] of [
    [{ type: 'reasoning', text: 'secret' }, 'provider'],
    [{ type: 'text', text: null }, 'provider'],
    [{ type: 'text', text: 'a'.repeat(8193) }, 'limit_exceeded'],
  ]) {
    const { plugin } = await setup(context, {
      adapter: {
        async *stream() {
          yield event;
          yield { type: 'complete' };
        },
      },
    });
    await assert.rejects(plugin.ai.generate(request()), failure(code));
  }
  const { plugin } = await setup(context, {
    adapter: {
      availability: async () => {
        throw new Error('secret provider credential');
      },
    },
  });
  assert.deepEqual(await plugin.ai.availability(), {
    available: false,
    reason: 'provider',
  });
  await assert.rejects(plugin.ai.generate(request()), failure('provider'));
});

test('AI rejects a completed answer without text and keeps the refusal code', async context => {
  let events = [{ type: 'complete' }];
  let refusal;
  const { plugin } = await setup(context, {
    adapter: {
      async *stream() {
        yield* events;
        if (refusal) throw refusal;
      },
    },
  });
  await assert.rejects(plugin.ai.generate(request()), failure('provider'));
  events = [{ type: 'text', text: '' }, { type: 'complete' }];
  await assert.rejects(plugin.ai.generate(request()), failure('provider'));
  events = [{ type: 'text', text: 'Half' }];
  refusal = Object.assign(new Error('secret'), {
    name: 'AIError',
    code: 'filtered',
  });
  await assert.rejects(plugin.ai.generate(request()), failure('filtered'));
});

test('AI tells a plugin when the server cannot verify completion', async context => {
  const { plugin } = await setup(context, {
    adapter: {
      availability: async () => ({
        available: true,
        finishReason: 'unknown',
        internal: 'secret',
      }),
    },
  });
  assert.deepEqual(await plugin.ai.availability(), {
    available: true,
    finishReason: 'unknown',
  });
  assert.equal(await plugin.ai.generate(request()), 'Question answer');
});

test('AI propagates unavailable reasons without starting generation', async context => {
  for (const reason of [
    'offline',
    'unavailable',
    'permission_denied',
    'quota',
  ]) {
    const { plugin, calls } = await setup(context, {
      adapter: {
        availability: async () => ({ available: false, reason }),
      },
    });
    assert.deepEqual(await plugin.ai.availability(), {
      available: false,
      reason,
    });
    await assert.rejects(plugin.ai.generate(request()), failure(reason));
    assert.equal(calls.length, 0);
  }
});

function stalled() {
  let started;
  const ready = new Promise(resolve => {
    started = resolve;
  });
  const state = { signal: undefined, returns: 0 };
  return {
    ready,
    state,
    adapter: {
      stream(_input, _scope, signal) {
        state.signal = signal;
        return {
          [Symbol.asyncIterator]() {
            return this;
          },
          next() {
            started();
            return new Promise(() => {});
          },
          return() {
            state.returns++;
            return Promise.resolve({ done: true });
          },
        };
      },
    },
  };
}

test('AI user cancellation settles a pending non-cooperative iterator and closes it', async context => {
  const pending = stalled();
  const { plugin } = await setup(context, pending);
  const controller = new AbortController();
  const result = plugin.ai.generate({
    ...request(),
    signal: controller.signal,
  });
  const rejected = assert.rejects(result, failure('cancelled'));
  await pending.ready;
  controller.abort(new Error('secret reason'));
  await rejected;
  assert.equal(pending.state.signal.aborted, true);
  assert.equal(pending.state.returns, 1);
  await assert.rejects(
    plugin.ai.generate({ ...request(), signal: controller.signal }),
    failure('cancelled')
  );
});

test('AI iterator return cancels even while next is pending', async context => {
  const pending = stalled();
  const { plugin } = await setup(context, pending);
  const iterator = plugin.ai.stream(request());
  const next = iterator.next();
  const rejected = assert.rejects(next, failure('cancelled'));
  await pending.ready;
  assert.deepEqual(await iterator.return(), { value: undefined, done: true });
  await rejected;
  assert.equal(pending.state.returns, 1);
  assert.equal(pending.state.signal.aborted, true);
});

test('AI timeout bounds session checks, availability and pending provider streams', async context => {
  for (const overrides of [
    { checkSession: () => new Promise(() => {}) },
    { adapter: { availability: () => new Promise(() => {}) } },
    stalled(),
  ]) {
    const { plugin } = await setup(context, overrides);
    await assert.rejects(
      plugin.ai.generate({ ...request(), timeoutMs: 20 }),
      failure('timeout')
    );
  }
});

test('AI invalidates active calls on document/workspace/account, disposal and exact approval changes', async context => {
  const cases = [
    [
      'stale_context',
      state => state.runtime.binding.set(state.workspace, 'other'),
    ],
    ['stale_context', state => state.runtime.binding.set()],
    [
      'stale_context',
      state => {
        state.runtime.account = 'another';
        state.runtime.update();
      },
    ],
    ...['another', undefined].map(account => [
      'stale_context',
      state => {
        state.runtime.aiAccount = account;
        state.runtime.update();
      },
    ]),
    ['cancelled', state => state.runtime.entries.get(id).lifetime.dispose()],
    [
      'permission_denied',
      state =>
        state.storage.setItem(`enabled:${id}`, 'disabled:sha256:fixture'),
    ],
    [
      'permission_denied',
      state => state.storage.setItem(`installation:${id}`, 'replacement'),
    ],
    [
      'permission_denied',
      state => {
        state.source.approval = 'replacement';
        state.runtime.update();
      },
    ],
  ];
  for (const [code, invalidate] of cases) {
    const pending = stalled();
    const state = await setup(context, pending);
    const result = state.plugin.ai.generate(request());
    const rejected = assert.rejects(result, failure(code));
    await pending.ready;
    invalidate(state);
    await rejected;
    assert.equal(pending.state.signal.aborted, true);
    assert.equal(pending.state.returns, 1);
  }
});

test('AI revalidates approval after a delayed session check before sending content', async context => {
  let release;
  let checked;
  const started = new Promise(resolve => {
    checked = resolve;
  });
  const state = await setup(context, {
    checkSession: () => {
      checked();
      return new Promise(resolve => {
        release = resolve;
      });
    },
  });
  const result = state.plugin.ai.generate(request());
  const rejected = assert.rejects(result, failure('permission_denied'));
  await started;
  state.storage.setItem(`enabled:${id}`, 'revoked');
  release();
  await rejected;
  assert.equal(state.calls.length, 0);
});

test('AI per-plugin concurrency slots recover after cancellation and paused-consumer timeout', async context => {
  const pending = stalled();
  const { plugin, adapter } = await setup(context, pending);
  const controller = new AbortController();
  const first = plugin.ai.generate({ ...request(), signal: controller.signal });
  const second = plugin.ai.generate({
    ...request(),
    signal: controller.signal,
  });
  const rejected = [first, second].map(result =>
    assert.rejects(result, failure('cancelled'))
  );
  await pending.ready;
  await assert.rejects(plugin.ai.generate(request()), failure('busy'));
  controller.abort();
  await Promise.all(rejected);
  adapter.stream = async function* () {
    yield { type: 'text', text: 'ok' };
    yield { type: 'complete' };
  };
  const paused = plugin.ai.stream({ ...request(), timeoutMs: 10 });
  assert.equal((await paused.next()).value, 'ok');
  await delay(30);
  assert.equal(await plugin.ai.generate(request()), 'ok');
  await assert.rejects(paused.next(), failure('timeout'));
});

test('AI repeatedly completes and removes request subscriptions', async context => {
  const { runtime, plugin } = await setup(context);
  let subscriptions = 0;
  for (const event of [
    runtime.updates,
    runtime.binding.opened,
    runtime.binding.closed,
    runtime.binding.activeChanged,
  ]) {
    const subscribe = event.subscribe;
    event.subscribe = callback => {
      subscriptions++;
      const unsubscribe = subscribe(callback);
      return () => {
        subscriptions--;
        unsubscribe();
      };
    };
  }
  for (let round = 0; round < 40; round++) {
    assert.equal(await plugin.ai.generate(request()), 'Question answer');
  }
  assert.equal(subscriptions, 0);
  assert.deepEqual(await plugin.ai.availability(), { available: true });
  assert.equal(subscriptions, 0);
});

test('AI shares the total concurrency bound across plugin owners', async context => {
  const pending = stalled();
  const { runtime, plugin, adapter } = await setup(context, pending);
  const owners = ['org.example.second', 'org.example.third'];
  await runtime.load(
    owners.map(owner =>
      fixture(
        owner,
        { capabilities: ['ai.generate'] },
        { activate: value => value }
      )
    )
  );
  await runtime.start();
  const [second, third] = await Promise.all(
    owners.map(owner => runtime.activate(owner))
  );
  const controller = new AbortController();
  const results = [plugin, plugin, second, second].map(owner =>
    owner.ai.generate({ ...request(), signal: controller.signal })
  );
  const rejected = results.map(result =>
    assert.rejects(result, failure('cancelled'))
  );
  await pending.ready;
  await assert.rejects(third.ai.generate(request()), failure('busy'));
  controller.abort();
  await Promise.all(rejected);
  adapter.stream = async function* () {
    yield { type: 'text', text: 'released' };
    yield { type: 'complete' };
  };
  assert.equal(await third.ai.generate(request()), 'released');
});

test('AI errors remain sanitized across adapter module boundaries', async context => {
  const { plugin } = await setup(context, {
    adapter: {
      async *stream() {
        yield { type: 'text', text: 'partial' };
        throw Object.assign(new Error('secret prompt and provider response'), {
          name: 'AIError',
          code: 'quota',
        });
      },
    },
  });
  await assert.rejects(plugin.ai.generate(request()), failure('quota'));
});
