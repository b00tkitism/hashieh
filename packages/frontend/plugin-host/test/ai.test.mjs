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
  const { changes, permissionQuestion, permissionTexts } = await loadModule(
    '../src/permissions.ts'
  );
  const before = manifest.parse(fixture(id).manifest);
  const after = manifest.parse({
    ...before,
    capabilities: ['ai.generate', 'ai.tools'],
  });
  assert.deepEqual(changes(before, after), ['+ ai.generate', '+ ai.tools']);
  assert.match(
    permissionQuestion(after, 'ai.generate'),
    /^Use AI\n.*text.*files.*quota\.$/
  );
  assert.match(
    permissionQuestion(after, 'ai.tools'),
    /^Work in AI chat\n.*actions.*results.*notes.*\n\n.*provider.*confirmation/
  );
  const { capability } = await loadModule('../src/manifest.ts');
  for (const key of capability.options) {
    const [read, item] = permissionTexts({
      ...after,
      capabilities: key === 'notes.scoped' ? ['notes.read', key] : [key],
    });
    if (key === 'notes.scoped') {
      assert.equal(read.permission, 'notes.read');
      assert.equal(read.name, 'Read approved notes');
      assert.match(
        read.text,
        /plain text.*approved scope.*extensions you trust/i
      );
      assert.equal(item.name, 'Approve access to notes');
      assert.match(item.text, /approved notes.*actions.*15 minutes.*switch/);
    } else {
      assert.equal(read.permission, 'read');
      assert.match(read.text, /sees all notes on this device/);
    }
    // A short name for people, and one sentence that says what it allows.
    assert.match(item.name, /^[A-Z][A-Za-z ]{4,30}$/);
    assert.match(item.text, /^[A-Z][^.]{20,}\.$/);
  }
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

const findTool = () => ({
  id: 'notes.find',
  description: 'Find notes.',
  inputSchema: {
    type: 'object',
    properties: { word: { type: 'string', maxLength: 20 } },
    required: ['word'],
    additionalProperties: false,
  },
});
const call = (id, input, name = 'notes.find') => ({
  type: 'tool-call',
  id,
  name,
  input,
});
const text = value => ({ type: 'text', text: value });
const complete = (reason = 'stop', extra = {}) => ({
  type: 'complete',
  reason,
  ...extra,
});
const ask = () => ({ messages: [{ role: 'user', content: 'Find the plan' }] });

/** Each chat request takes the next round of the script. */
async function chatSetup(context, rounds, overrides = {}) {
  const inputs = [];
  const scopes = [];
  const state = await setup(context, {
    ...overrides,
    adapter: {
      availability: async () => ({
        available: true,
        chat: true,
        maxInputChars: 100_000,
        internal: 'secret',
      }),
      async *chat(input, scope) {
        inputs.push(input);
        scopes.push(scope);
        yield* rounds.shift();
      },
      ...overrides.adapter,
    },
  });
  return { ...state, inputs, scopes };
}

async function collect(events) {
  const list = [];
  for await (const event of events) list.push(event);
  return list;
}

test('AI chat runs a loop of two tool steps', async context => {
  const usage = { inputTokens: 5, outputTokens: 2 };
  const { plugin, inputs } = await chatSetup(context, [
    [
      text('Let me look. '),
      { type: 'activity' },
      call('c1', { word: 'plan' }),
      complete('tool-calls', { usage }),
    ],
    [
      call('c1', { word: 'goal' }),
      call('c1', { word: 'date' }),
      complete('tool-calls'),
    ],
    [text('It is '), text('Friday.'), complete()],
  ]);
  assert.deepEqual(await plugin.ai.availability(), {
    available: true,
    chat: true,
    maxInputChars: 100_000,
  });
  const messages = [...ask().messages];
  const answers = [];
  const usages = [];
  let reason;
  while (reason !== 'stop') {
    const toolCalls = [];
    let content = '';
    for await (const event of plugin.ai.chat({
      messages,
      tools: [findTool()],
      instructions: 'Be brief.',
    })) {
      if (event.type === 'text') content += event.text;
      if (event.type === 'tool-call') {
        const { id, name, input } = event;
        toolCalls.push({ id, name, input });
      }
      if (event.type === 'finish') {
        reason = event.reason;
        usages.push(event.usage);
      }
    }
    answers.push(content);
    messages.push({ role: 'assistant', content, toolCalls });
    for (const { id, input } of toolCalls) {
      messages.push({
        role: 'tool',
        toolCallId: id,
        content: `Nothing about ${input.word}`,
        isError: input.word === 'date',
      });
    }
  }
  assert.deepEqual(answers, ['Let me look. ', '', 'It is Friday.']);
  assert.deepEqual(usages, [usage, undefined, undefined]);
  assert.equal(inputs.length, 3);
  assert.equal(inputs[0].instructions, 'Be brief.');
  assert.deepEqual(inputs[0].tools, [findTool()]);
  // Models may repeat an ID, but every result needs its own.
  assert.deepEqual(inputs[2].messages.slice(3), [
    {
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'c1', name: 'notes.find', input: { word: 'goal' } },
        { id: 'c1-2', name: 'notes.find', input: { word: 'date' } },
      ],
    },
    { role: 'tool', toolCallId: 'c1', content: 'Nothing about goal' },
    {
      role: 'tool',
      toolCallId: 'c1-2',
      content: 'Nothing about date',
      isError: true,
    },
  ]);
});

test('AI chat gives no call of a step that has a wrong one', async context => {
  for (const [bad, detail] of [
    [call('c2', undefined), /notes\.find: not valid JSON/],
    [call('c2', { word: 5 }), /notes\.find: .*word/],
    [call('c2', { word: 'a', other: 'secret' }), /notes\.find/],
    [call('c2', {}, 'other.tool'), /not offered/],
  ]) {
    const { plugin } = await chatSetup(context, [
      [call('c1', { word: 'plan' }), bad, complete('tool-calls')],
    ]);
    const seen = [];
    await assert.rejects(
      async () => {
        for await (const event of plugin.ai.chat({
          ...ask(),
          tools: [findTool()],
        }))
          seen.push(event);
      },
      error => {
        failure('invalid_output')(error);
        assert.match(error.detail, detail);
        return true;
      }
    );
    assert.deepEqual(seen, []);
  }
});

test('AI chat gives one checked value for a schema and no talk around it', async context => {
  const responseSchema = {
    type: 'array',
    maxItems: 2,
    items: {
      type: 'object',
      properties: { title: { type: 'string', maxLength: 5 } },
      required: ['title'],
      additionalProperties: false,
    },
  };
  const run = async value => {
    const { plugin, inputs } = await chatSetup(context, [
      [text('[{"ti'), { type: 'object', value }, complete()],
    ]);
    const events = await collect(plugin.ai.chat({ ...ask(), responseSchema }));
    assert.deepEqual(inputs[0].responseSchema, responseSchema);
    return events;
  };
  const value = [{ title: 'Plan' }];
  assert.deepEqual(await run(value), [
    { type: 'object', value },
    { type: 'finish', reason: 'stop' },
  ]);
  for (const wrong of [
    undefined,
    {},
    [{}],
    [{ title: 'secret title' }],
    [{ title: 'a' }, { title: 'b' }, { title: 'c' }],
  ]) {
    await assert.rejects(run(wrong), failure('invalid_output'));
  }
});

test('AI chat ends between two steps when it is cancelled', async context => {
  const rounds = () => [
    [
      call('c1', { word: 'a' }),
      call('c2', { word: 'b' }),
      complete('tool-calls'),
    ],
  ];
  const changes = [
    [
      'cancelled',
      (_, controller) => {
        controller.abort();
      },
    ],
    [
      'stale_context',
      ({ runtime, workspace }) => runtime.binding.set(workspace, 'other'),
    ],
    [
      'permission_denied',
      ({ storage }) => storage.setItem(`enabled:${id}`, 'revoked'),
    ],
  ];
  for (const [code, change] of changes) {
    const state = await chatSetup(context, rounds());
    const controller = new AbortController();
    const events = state.plugin.ai.chat({
      ...ask(),
      tools: [findTool()],
      signal: controller.signal,
    });
    assert.equal((await events.next()).value.id, 'c1');
    change(state, controller);
    await assert.rejects(events.next(), failure(code));
    assert.deepEqual(await events.next(), { value: undefined, done: true });
  }
});

test('AI chat holds no slot and no time while the plugin runs its tools', async context => {
  const round = () => [
    call('c1', { word: 'plan' }),
    call('c2', { word: 'goal' }),
    complete('tool-calls'),
  ];
  const { plugin } = await chatSetup(context, [round(), round(), round()]);
  const start = () =>
    plugin.ai.chat({ ...ask(), tools: [findTool()], timeoutMs: 20 });
  const steps = [start(), start(), start()];
  for (const step of steps) assert.equal((await step.next()).value.id, 'c1');
  await delay(40);
  for (const step of steps) {
    assert.equal((await step.next()).value.id, 'c2');
    assert.equal((await step.next()).value.type, 'finish');
  }
});

test('AI chat checks the conversation before it uses anything', async context => {
  const { plugin, inputs, calls } = await chatSetup(context, []);
  const user = { role: 'user', content: 'secret' };
  const asks = {
    role: 'assistant',
    content: '',
    toolCalls: [{ id: 'c1', name: 'notes.find', input: {} }],
  };
  const result = { role: 'tool', toolCallId: 'c1', content: '' };
  const file = type => new Blob(['secret'], { type });
  for (const [request, code = 'invalid_request'] of [
    [undefined],
    [{}],
    [{ messages: [] }],
    [{ messages: [{ role: 'system', content: 'secret' }] }],
    [{ messages: [{ role: 'user', content: ' ' }] }],
    [{ messages: [user, { role: 'assistant', content: 'secret' }] }],
    [{ messages: [user, asks] }],
    [{ messages: [user, asks, user] }],
    [{ messages: [user, result] }],
    [{ messages: [user, asks, result, result] }],
    [{ messages: [user], attachments: [file('text/html')] }],
    [{ messages: [user], attachments: ['secret'] }],
    [
      {
        messages: [user],
        attachments: Array.from({ length: 17 }, () => file('image/png')),
      },
      'limit_exceeded',
    ],
    [
      {
        messages: [user],
        attachments: [
          new Blob([new Uint8Array(10_485_761)], { type: 'image/png' }),
        ],
      },
      'limit_exceeded',
    ],
    [{ messages: Array.from({ length: 257 }).fill(user) }, 'limit_exceeded'],
    [
      { messages: [{ ...user, content: 'a'.repeat(262_145) }] },
      'limit_exceeded',
    ],
    [{ messages: [user], tools: [{ ...findTool(), id: 'a b' }] }],
    [{ messages: [user], tools: [findTool(), findTool()] }],
    [
      {
        messages: [user],
        tools: [
          { ...findTool(), inputSchema: { type: 'string', maxLength: 5 } },
        ],
      },
      'invalid_schema',
    ],
    [{ messages: [user], responseSchema: { $ref: '#' } }, 'invalid_schema'],
    [{ messages: [user], scope: 'everything' }],
    [{ messages: [user], maxDurationMs: 300_001 }],
  ]) {
    assert.throws(() => plugin.ai.chat(request), failure(code));
  }
  assert.equal(inputs.length + calls.length, 0);
  // What the server announces counts, not what this version would send.
  await assert.rejects(
    plugin.ai
      .chat({ messages: [{ ...user, content: 'a'.repeat(100_001) }] })
      .next(),
    failure('limit_exceeded')
  );
  assert.equal(inputs.length, 0);
});

test('AI chat sends the bytes of files with their message', async context => {
  const { plugin, inputs } = await chatSetup(context, [
    [text('ok'), complete()],
  ]);
  const bytes = new Uint8Array(20_000).map((_, index) => index);
  const first = new Blob([bytes], { type: 'image/png' });
  const second = new Blob(['pdf'], { type: 'application/pdf' });
  await collect(
    plugin.ai.chat({
      messages: [
        { role: 'user', content: '', attachments: [first] },
        { role: 'assistant', content: 'A picture.' },
        { role: 'user', content: 'And this?' },
      ],
      attachments: [second],
    })
  );
  const [message, , last] = inputs[0].messages;
  assert.equal(message.files[0].mimeType, 'image/png');
  assert.deepEqual(
    new Uint8Array(Buffer.from(message.files[0].data, 'base64')),
    bytes
  );
  assert.deepEqual(last.files, [
    { mimeType: 'application/pdf', data: btoa('pdf') },
  ]);
});

test('AI chat needs a server that offers it, and text goes on without', async context => {
  for (const adapter of [
    { availability: async () => ({ available: true }) },
    { chat: undefined },
  ]) {
    const { plugin, inputs } = await chatSetup(context, [], { adapter });
    assert.equal((await plugin.ai.availability()).chat, undefined);
    await assert.rejects(plugin.ai.chat(ask()).next(), failure('unavailable'));
    assert.equal(inputs.length, 0);
    assert.equal(await plugin.ai.generate(request()), 'Question answer');
  }
});

test('AI refuses an answer that ends in the wrong way', async context => {
  for (const events of [
    [text('a')],
    [text('a'), complete('tool-calls')],
    [text('a'), call('c1', { word: 'a' }), complete()],
    [text('a'), complete('other')],
    [{ type: 'other' }],
  ]) {
    const { plugin } = await chatSetup(context, [events]);
    await assert.rejects(
      collect(plugin.ai.chat({ ...ask(), tools: [findTool()] })),
      error => ['provider', 'transport'].includes(error.code)
    );
  }
});

/** The result or error code of a request, and after how many mocked seconds. */
async function clocked(mock, start) {
  let result;
  const settle = value => {
    result = value;
  };
  start().then(settle, error => settle(error.code));
  let seconds = 0;
  while (result === undefined && seconds < 400) {
    for (let turn = 0; turn < 200; turn++) await Promise.resolve();
    if (result !== undefined) break;
    mock.timers.tick(1000);
    seconds++;
  }
  return [result, seconds];
}

test('a long answer goes on while it makes progress and ends when it stalls', async context => {
  const { mock } = context;
  let beats = 30;
  const adapter = {
    async *stream(_input, _scope, signal) {
      for (let beat = 0; beat < beats; beat++) {
        await new Promise(resolve => {
          setTimeout(resolve, 3000);
        });
        signal.throwIfAborted();
        // Thinking counts as progress too.
        yield beat % 2 ? { type: 'activity' } : text('x');
      }
      if (beats === 30) yield { type: 'complete' };
      else await new Promise(() => {});
    },
  };
  const { plugin } = await setup(context, { adapter });
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const run = overrides =>
    clocked(mock, () =>
      plugin.ai.generate({ ...request(), timeoutMs: 10_000, ...overrides })
    );
  assert.deepEqual(await run(), ['x'.repeat(15), 90]);
  assert.deepEqual(await run({ maxDurationMs: 60_000 }), ['timeout', 60]);
  beats = 2;
  assert.deepEqual(await run(), ['timeout', 16]);
});

test('sending a large request is not silence, and only its full time limits it', async context => {
  const { mock } = context;
  /** Seconds until the server has the request and answers. */
  let answersAfter = 0;
  const wait = seconds =>
    new Promise(resolve => {
      setTimeout(resolve, seconds * 1000);
    });
  const adapter = {
    async *chat() {
      await wait(answersAfter);
      yield { type: 'activity' };
      yield text('ok');
      yield complete();
    },
    async *stream() {
      await wait(answersAfter);
      yield text('ok');
      yield { type: 'complete' };
    },
  };
  const { plugin } = await chatSetup(context, [], { adapter });
  const kilobytes = count => [
    // Its bytes are there at once, so that only the sending takes time.
    Object.assign(
      new Blob([new Uint8Array(count * 1024)], { type: 'application/pdf' }),
      {
        arrayBuffer: async () => new ArrayBuffer(count * 1024),
      }
    ),
  ];
  const chat = async (attachments, overrides) => {
    const [first] = await collect(
      plugin.ai.chat({ ...ask(), attachments, ...overrides })
    );
    return first.text;
  };
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const run = (seconds, start) => {
    answersAfter = seconds;
    return clocked(mock, start);
  };
  const pdf = kilobytes(10 * 1024);
  // About 0.4 Mbit/s for a file of 10 MB.
  assert.deepEqual(
    await run(290, () => chat(pdf, { maxDurationMs: 300_000 })),
    ['ok', 290]
  );
  assert.deepEqual(await run(290, () => chat(pdf)), ['timeout', 120]);
  // A photo of 500 KB, also with a short time for the model.
  const photo = kilobytes(500);
  assert.deepEqual(await run(80, () => chat(photo, { timeoutMs: 10_000 })), [
    'ok',
    80,
  ]);
  // Little is sent at once, so a dead server is still noticed early.
  assert.deepEqual(await run(100, () => chat()), ['timeout', 31]);
  // Long text takes time as well, in both kinds of requests.
  const long = 'x'.repeat(32_000);
  assert.deepEqual(
    await run(40, () =>
      chat([], { messages: [{ role: 'user', content: long }] })
    ),
    ['ok', 40]
  );
  assert.deepEqual(
    await run(40, () => plugin.ai.generate({ prompt: long, context: [] })),
    ['ok', 40]
  );
});

test('after a large request the model has no more time than usual', async context => {
  const { mock } = context;
  const adapter = {
    async *chat() {
      yield { type: 'activity' };
      await new Promise(() => {});
    },
  };
  const { plugin } = await chatSetup(context, [], { adapter });
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const content = 'x'.repeat(90_000);
  const messages = [{ role: 'user', content }];
  assert.deepEqual(
    await clocked(mock, () => collect(plugin.ai.chat({ messages }))),
    ['timeout', 30]
  );
});

test('navigation ends only work on a document, closing the workspace ends both', async context => {
  for (const kind of ['stream', 'chat']) {
    let release;
    const answer = async function* () {
      yield text('a');
      await new Promise(resolve => {
        release = resolve;
      });
      yield text('b');
      yield complete();
    };
    const state = await chatSetup(context, [], {
      adapter: { stream: answer, chat: answer },
    });
    const { plugin, runtime, workspace } = state;
    const start = scope => plugin.ai[kind]({ ...request(), ...ask(), scope });
    const bound = start();
    const free = start('workspace');
    for (const events of [bound, free]) await events.next();
    const done = free.next();
    runtime.binding.set(workspace, 'other');
    await assert.rejects(bound.next(), failure('stale_context'));
    release();
    assert.equal((await done).done, false);
    await free.return();

    const closing = start('workspace');
    await closing.next();
    runtime.binding.set();
    await assert.rejects(closing.next(), failure('stale_context'));
  }
});

test('AI errors keep how long to wait', async context => {
  let retryAfterMs = 7000;
  const { plugin } = await setup(context, {
    adapter: {
      // eslint-disable-next-line require-yield
      async *stream() {
        throw Object.assign(new Error('secret'), {
          name: 'AIError',
          code: 'rate_limited',
          retryAfterMs,
        });
      },
    },
  });
  await assert.rejects(plugin.ai.generate(request()), error => {
    failure('rate_limited')(error);
    assert.equal(error.retryAfterMs, 7000);
    return true;
  });
  retryAfterMs = 'secret';
  await assert.rejects(plugin.ai.generate(request()), error => {
    assert.equal(error.retryAfterMs, undefined);
    return true;
  });
});

test('AI reports a change of availability once', async context => {
  let problem;
  const listeners = new Set();
  const { plugin, runtime, workspace } = await setup(context, {
    adapter: {
      problem: () => problem,
      watch(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      availability: () => assert.fail('This costs a request'),
    },
  });
  let events = 0;
  const subscription = plugin.ai.onDidChangeAvailability(() => {
    events++;
    if (events === 1) throw new Error('A plugin can fail');
  });
  const after = async change => {
    const before = events;
    change();
    await delay(5);
    return events - before;
  };
  const notify = () => {
    for (const listener of listeners) listener();
  };
  assert.equal(await after(notify), 0);
  // Signing out reaches the host from two sides.
  assert.equal(
    await after(() => {
      problem = 'unavailable';
      notify();
      runtime.aiAccount = undefined;
      runtime.update();
      notify();
    }),
    1
  );
  assert.equal(
    await after(() => {
      problem = undefined;
      runtime.aiAccount = 'account';
      runtime.update();
    }),
    1
  );
  assert.equal(
    await after(() => {
      problem = 'offline';
      notify();
      notify();
    }),
    1
  );
  assert.equal(await after(() => runtime.binding.set(workspace, 'other')), 0);
  assert.equal(await after(() => runtime.binding.set()), 1);
  assert.equal(listeners.size, 1);
  subscription.dispose();
  assert.equal(listeners.size, 0);
  assert.equal(await after(() => runtime.binding.set(workspace, 'doc')), 0);
  assert.throws(
    () => plugin.ai.onDidChangeAvailability(),
    failure('invalid_request')
  );
});

test('AI quota is only what the account has used', async context => {
  let quota = { used: 3, limit: null, secret: 'x' };
  const { plugin, runtime, workspace } = await setup(context, {
    adapter: { quota: async () => quota },
  });
  runtime.binding.set(workspace);
  assert.deepEqual(await plugin.ai.quota(), { used: 3, limit: null });
  quota = undefined;
  assert.equal(await plugin.ai.quota(), undefined);
  const refused = await setup(context, { capabilities: [] });
  await assert.rejects(refused.plugin.ai.quota(), failure('permission_denied'));
});

test('search by meaning returns only notes that can be read', async context => {
  const hit = (docId, extra) => ({
    docId,
    title: docId,
    excerpt: 'text',
    score: 1,
    ...extra,
  });
  const asked = [];
  const { plugin, runtime, workspace } = await setup(context, {
    adapter: {
      search: async (query, limit, scope) => {
        asked.push([query, limit, scope.workspaceId]);
        return [
          hit('open', { blockId: 'b', secret: 'x' }),
          hit('denied'),
          hit('deleted'),
        ];
      },
    },
  });
  for (const docId of ['open', 'denied']) {
    workspace.docCollection.docs.set(docId, {});
  }
  runtime.binding.hasDocument = docId => docId !== 'deleted';
  runtime.binding.access = {
    known: (_, docId) => ({ read: docId === 'denied' ? 'denied' : 'granted' }),
  };
  const ws = runtime.binding.current;
  assert.deepEqual(await plugin.search.semantic(ws, ' plan ', { limit: 5 }), [
    { docId: 'open', blockId: 'b', title: 'open', excerpt: 'text', score: 1 },
  ]);
  assert.deepEqual(asked, [['plan', 5, 'workspace']]);
  await assert.rejects(
    plugin.search.semantic(ws, ' '),
    failure('invalid_request')
  );
  await assert.rejects(
    plugin.search.semantic(ws, 'a', { limit: 21 }),
    failure('invalid_request')
  );
  await assert.rejects(
    plugin.search.semantic(ws, 'a', { signal: AbortSignal.abort() }),
    failure('cancelled')
  );
  const older = await setup(context);
  await assert.rejects(
    older.plugin.search.semantic(older.runtime.binding.current, 'plan'),
    failure('unavailable')
  );
  const refused = await setup(context, { capabilities: ['net'] });
  await assert.rejects(
    refused.plugin.search.semantic(refused.runtime.binding.current, 'plan'),
    failure('permission_denied')
  );
  assert.equal(asked.length, 1);
});
