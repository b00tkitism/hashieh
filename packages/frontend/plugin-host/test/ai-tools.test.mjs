import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createHost, fixture, id, memory } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

const schema = () => ({
  type: 'object',
  properties: { query: { type: 'string', maxLength: 100 } },
  required: ['query'],
  additionalProperties: false,
});
const tool = (run = input => input) => ({
  id: 'search',
  description: 'Search this document',
  kind: 'read',
  inputSchema: schema(),
  outputSchema: schema(),
  run,
});

async function setup(
  context,
  capabilities = ['ai.tools', 'storage', 'workspace.write', 'ai.generate'],
  { manifest, options, module, others = [] } = {}
) {
  const storage = memory();
  const runtime = createHost({
    storage,
    setEnabled: async (key, enabled, { approval }) =>
      storage.setItem(
        `enabled:${key}`,
        enabled ? approval : `disabled:${approval}`
      ),
    ...options,
  });
  runtime.account = 'account';
  runtime.aiAccount = 'account';
  const rootYDoc = new Y.Doc();
  const spaceDoc = new Y.Doc();
  spaceDoc.getMap('blocks').set(
    'block',
    new Y.Map([
      ['sys:flavour', 'affine:paragraph'],
      ['prop:text', new Y.Text('source')],
    ])
  );
  const workspace = {
    id: 'workspace',
    rootYDoc,
    docCollection: {
      docs: new Map([['doc', { loaded: true, spaceDoc }]]),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
    engine: { doc: { waitForDocLoaded: async () => {}, storage: {} } },
  };
  runtime.binding.set(workspace, 'doc');
  const source = fixture(
    id,
    { capabilities, ...manifest },
    module ?? { activate: value => value }
  );
  source.savedApproval = source.approval;
  storage.setItem(`enabled:${id}`, source.approval);
  await runtime.load([...others, source]);
  await runtime.start();
  const plugin = module ? undefined : await runtime.activate(id);
  const doc = await plugin?.docs.current();
  const identity = {
    account: 'account',
    workspaceId: 'workspace',
    docId: 'doc',
    sessionId: 'session',
    clientId: 'client',
    editorStateId: 'editor',
  };
  const invoke = (descriptor, input = { query: 'hello' }, overrides = {}) =>
    runtime.ai.invoke(
      {
        ...identity,
        signal: new AbortController().signal,
        requestId: crypto.randomUUID(),
        current: () => true,
        ...overrides,
      },
      descriptor.id,
      descriptor.revision,
      input
    );
  const list = () => runtime.ai.list(identity);
  context.after(() => {
    for (const entry of runtime.entries.values()) entry.lifetime.dispose();
    runtime.binding.set();
    rootYDoc.destroy();
    spaceDoc.destroy();
  });
  const entry = runtime.entries.get(id);
  return {
    runtime,
    plugin,
    doc,
    identity,
    invoke,
    list,
    source,
    storage,
    spaceDoc,
    entry,
  };
}

test('AI tools are namespaced, revision-bound, detached and disposed with their owner', async context => {
  const state = await setup(context);
  const definition = tool((input, invocation) => {
    assert.equal(invocation.workspaceId, 'workspace');
    assert.equal(invocation.docId, 'doc');
    assert(Object.isFrozen(input));
    return input;
  });
  const handle = state.plugin.ai.registerTool(definition);
  const [advertised] = state.list();
  assert.equal(advertised.id, `${id}:search`);
  assert.deepEqual(advertised.owner, { id, name: id, version: '1.0.0' });
  advertised.inputSchema.properties.query.maxLength = 1000;
  definition.inputSchema.properties.query.maxLength = 1000;
  assert.equal(state.list()[0].inputSchema.properties.query.maxLength, 100);
  assert.deepEqual(await state.invoke(advertised), { query: 'hello' });
  assert.throws(() => state.plugin.ai.registerTool(tool()), {
    code: 'invalid_request',
  });
  handle.dispose();
  assert.deepEqual(state.list(), []);
  await assert.rejects(state.invoke(advertised), { code: 'tool_unavailable' });
  state.plugin.ai.registerTool(tool());
  assert.notEqual(state.list()[0].revision, advertised.revision);
  await assert.rejects(state.invoke(advertised), { code: 'tool_unavailable' });
});

test('AI actions require separate consent and bounded schemas at registration', async context => {
  const denied = await setup(context, ['ai.generate']);
  assert.throws(() => denied.plugin.ai.registerTool(tool()), {
    code: 'permission_denied',
  });
  const readOnly = await setup(context, ['ai.tools']);
  assert.throws(
    () => readOnly.plugin.ai.registerTool({ ...tool(), kind: 'propose-edit' }),
    { code: 'permission_denied' }
  );
  for (const changes of [
    { id: 'bad space' },
    { description: '' },
    { kind: 'execute' },
    { run: null },
  ]) {
    assert.throws(
      () => readOnly.plugin.ai.registerTool({ ...tool(), ...changes }),
      { code: 'invalid_request' }
    );
  }
  assert.throws(
    () =>
      readOnly.plugin.ai.registerTool({
        ...tool(),
        inputSchema: { type: 'string', maxLength: 2 },
      }),
    { code: 'invalid_schema' }
  );
  assert.throws(
    () =>
      readOnly.plugin.ai.registerTool({
        ...tool(),
        outputSchema: { type: 'string' },
      }),
    { code: 'invalid_schema' }
  );
});

test('AI action arguments and outputs are validated before use or disclosure', async context => {
  const state = await setup(context);
  let calls = 0;
  state.plugin.ai.registerTool(
    tool(() => {
      calls++;
      return { unexpected: 'secret' };
    })
  );
  const [descriptor] = state.list();
  await assert.rejects(state.invoke(descriptor, { query: 'a', extra: true }), {
    code: 'invalid_request',
  });
  assert.equal(calls, 0);
  await assert.rejects(state.invoke(descriptor), { code: 'tool_failed' });
  assert.equal(calls, 1);
  state.plugin.ai.registerTool({
    ...tool(() => {
      throw new Error('secret prompt and private provider output');
    }),
    id: 'fail',
  });
  const failing = state.list().find(item => item.id.endsWith(':fail'));
  await assert.rejects(
    state.invoke(failing),
    error => error.code === 'tool_failed' && !error.message.includes('secret')
  );
});

test('a token refresh saves its token while a tool runs', async context => {
  const state = await setup(context);
  const values = new Map();
  state.runtime.secrets.store = {
    get: async (_, key) => values.get(key),
    set: async (_, key, value) => void values.set(key, value),
    delete: async (_, key) => void values.delete(key),
    keys: async () => [...values.keys()],
  };
  const { secrets } = state.plugin;
  await secrets.set('tokens', 'old');
  const pinned = secrets.pin();
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const denied = [];
  state.plugin.ai.registerTool(
    tool(async input => {
      // The handler itself may not write, not even through a pinned account.
      for (const write of [
        secrets.set('tokens', 'tool'),
        pinned.set('tokens', 'tool'),
        pinned.delete('tokens'),
      ]) {
        denied.push(write.catch(error => error.code));
      }
      started.resolve();
      await finish.promise;
      return input;
    })
  );
  const call = state.invoke(state.list()[0]);
  await started.promise;
  await pinned.set('tokens', 'new');
  assert.equal(await pinned.get('tokens'), 'new');
  assert.deepEqual(await secrets.keys(), ['tokens']);
  await assert.rejects(pinned.set('tokens', 1), { code: 'invalid' });
  assert.deepEqual(await Promise.all(denied), [
    'permission_denied',
    'permission_denied',
    'permission_denied',
  ]);
  finish.resolve();
  assert.deepEqual(await call, { query: 'hello' });
  assert.equal(values.get('data:tokens'), 'new');
});

test('AI actions cannot access private storage, mutate cached documents or recurse into generation', async context => {
  const state = await setup(context);
  state.plugin.storage.device.set('secret', 'private');
  state.plugin.ai.registerTool(
    tool(async input => {
      assert.throws(() => state.plugin.storage.device.get('secret'), {
        code: 'permission_denied',
      });
      assert.throws(
        () =>
          state.doc.transact(() =>
            state.doc.records('block').set('key', 'changed')
          ),
        { code: 'permission_denied' }
      );
      await assert.rejects(
        state.plugin.ai.generate({ prompt: 'recurse', context: [] }),
        { code: 'permission_denied' }
      );
      return input;
    })
  );
  await state.invoke(state.list()[0]);
  assert.deepEqual(state.doc.records('block').entries(), {});
  assert.equal(state.plugin.storage.device.get('secret'), 'private');
});

test('AI actions reject duplicate delivery and stale owners or editor identities', async context => {
  const state = await setup(context);
  let calls = 0;
  state.plugin.ai.registerTool(
    tool(input => {
      calls++;
      return input;
    })
  );
  const [descriptor] = state.list();
  const requestId = crypto.randomUUID();
  await state.invoke(descriptor, { query: 'one' }, { requestId });
  await assert.rejects(
    state.invoke(descriptor, { query: 'two' }, { requestId }),
    { code: 'duplicate_request' }
  );
  await assert.rejects(
    state.invoke(descriptor, { query: 'two' }, { current: () => false }),
    { code: 'stale_context' }
  );
  await assert.rejects(
    state.invoke(descriptor, { query: 'two' }, { account: 'other' }),
    { code: 'stale_context' }
  );
  state.storage.setItem(`enabled:${id}`, 'revoked');
  assert.deepEqual(state.list(), []);
  await assert.rejects(state.invoke(descriptor), { code: 'permission_denied' });
  assert.equal(calls, 1);
});

test('a running or late tool never blocks the work of the user', async context => {
  const state = await setup(context);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let late;
  state.plugin.ai.registerTool(
    tool(async (input, { docs, workspace, docId }) => {
      const handle = await docs.get(workspace, docId);
      started.resolve();
      await release.promise;
      try {
        handle.blocks();
      } catch (error) {
        late = error.code;
      }
      return input;
    })
  );
  const save = value => {
    state.doc.transact(() => state.doc.records('block').set('user', value));
    state.plugin.storage.device.set('draft', value);
    assert.equal(state.doc.records('block').get('user'), value);
    assert.equal(state.plugin.storage.device.get('draft'), value);
  };
  const controller = new AbortController();
  const pending = state.invoke(state.list()[0], undefined, {
    signal: controller.signal,
  });
  await started.promise;
  save('while it runs');
  controller.abort();
  await assert.rejects(pending, { code: 'cancelled' });
  save('while it is late');
  release.resolve();
  await delay(0);
  assert.equal(late, 'cancelled');
});

test('model invocation cannot dispatch commands, read settings, call dependencies or register more tools', async context => {
  const state = await setup(context);
  state.plugin.ai.registerTool(
    tool(async input => {
      for (const attempt of [
        () => state.plugin.commands.execute('anything'),
        () => state.plugin.commands.register('anything', () => {}),
        () => state.plugin.settings.get('private'),
        () => state.plugin.settings.set('private', 'changed'),
        () => state.plugin.plugins.exports('anything'),
        () => state.plugin.ai.registerTool({ ...tool(), id: 'nested' }),
      ]) {
        assert.throws(attempt, { code: 'permission_denied' });
      }
      await assert.rejects(state.plugin.plugins.call('anything', 'method'), {
        code: 'permission_denied',
      });
      return input;
    })
  );
  assert.deepEqual(await state.invoke(state.list()[0]), { query: 'hello' });
});

test('a tool that starts meanwhile does not take the answer of another plugin away', async context => {
  const other = 'org.example.other';
  const held = Promise.withResolvers();
  let calls = 0;
  const state = await setup(context, undefined, {
    manifest: { optionalDependencies: { [other]: '^1' } },
    others: [
      fixture(
        other,
        {},
        {
          activate: () => ({
            save() {
              calls++;
              return held.promise;
            },
          }),
        }
      ),
    ],
  });
  await state.runtime.activate(other);
  const answer = state.plugin.plugins.call(other, 'save');
  const release = Promise.withResolvers();
  state.plugin.ai.registerTool(
    tool(async input => {
      held.resolve('saved');
      await release.promise;
      return input;
    })
  );
  const tooling = state.invoke(state.list()[0]);
  assert.equal(await answer, 'saved');
  assert.equal(calls, 1);
  release.resolve();
  assert.deepEqual(await tooling, { query: 'hello' });
});

test('a late handler takes only its own tool away, until it ends', async context => {
  const state = await setup(context);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  state.plugin.ai.registerTool(
    tool(async () => {
      started.resolve();
      await release.promise;
      return { query: 'must not appear' };
    })
  );
  state.plugin.ai.registerTool({ ...tool(), id: 'other' });
  const [late, other] = state.list();
  const controller = new AbortController();
  const pending = state.invoke(late, undefined, { signal: controller.signal });
  await started.promise;
  controller.abort();
  await assert.rejects(pending, { code: 'cancelled' });
  await delay(1100);
  assert.equal(state.plugin.signal.aborted, false);
  assert.equal(state.entry.status, 'active');
  assert.deepEqual(state.list(), [other]);
  await assert.rejects(state.invoke(late), { code: 'tool_unavailable' });
  assert.deepEqual(await state.invoke(other), { query: 'hello' });
  assert.equal(state.runtime.ai.running.size, 0);
  assert.deepEqual(
    state.entry.problems.records.map(({ phase, error }) => [phase, error.code]),
    [['ai-tool:search', 'timeout']]
  );
  release.resolve();
  await delay(0);
  assert.deepEqual(state.list(), [late, other]);
});

test('unregistering one action leaves another action from the same plugin running', async context => {
  const state = await setup(context);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const removable = state.plugin.ai.registerTool(tool());
  state.plugin.ai.registerTool({
    ...tool(async input => {
      started.resolve();
      await release.promise;
      return input;
    }),
    id: 'other',
  });
  const descriptor = state.list().find(item => item.id.endsWith(':other'));
  const pending = state.invoke(descriptor);
  await started.promise;
  removable.dispose();
  release.resolve();
  assert.deepEqual(await pending, { query: 'hello' });
});

test('proposed edits remain inert and hidden until a trusted preview handler is attached', async context => {
  const state = await setup(context);
  state.plugin.ai.registerTool({
    ...tool(),
    kind: 'propose-edit',
    outputSchema: undefined,
  });
  assert.deepEqual(state.list(), []);
  state.runtime.ai.prepareProposal = (
    _owner,
    identity,
    descriptor,
    input,
    output
  ) => {
    assert.equal(identity.sessionId, 'session');
    assert.equal(descriptor.kind, 'propose-edit');
    assert.deepEqual(input, output);
    return {
      value: { proposalId: 'preview', status: 'awaiting-approval' },
      commit() {},
      dispose() {},
    };
  };
  assert.deepEqual(await state.invoke(state.list()[0]), {
    proposalId: 'preview',
    status: 'awaiting-approval',
  });
  assert.deepEqual(state.doc.records('block').entries(), {});
});

test('a proposal can show blocks that lie deep in each other', async context => {
  const state = await setup(context);
  state.plugin.ai.registerTool({
    ...tool(),
    kind: 'propose-edit',
    outputSchema: undefined,
  });
  let before = { text: 'innermost' };
  for (let level = 0; level < 10; level++) {
    before = { text: `level ${level}`, children: [before] };
  }
  const value = { proposalId: 'preview', changes: [{ before }] };
  state.runtime.ai.prepareProposal = () => ({
    value,
    commit() {},
    dispose() {},
  });
  assert.deepEqual(await state.invoke(state.list()[0]), value);
});

test('AI action counts are bounded and disposal releases registration capacity', async context => {
  const state = await setup(context);
  const registrations = [];
  for (let index = 0; index < 16; index++) {
    registrations.push(
      state.plugin.ai.registerTool({ ...tool(), id: `action-${index}` })
    );
  }
  assert.equal(state.list().length, 16);
  assert.throws(
    () => state.plugin.ai.registerTool({ ...tool(), id: 'extra' }),
    { code: 'limit_exceeded' }
  );
  registrations[0].dispose();
  state.plugin.ai.registerTool({ ...tool(), id: 'replacement' });
  assert.equal(state.list().length, 16);
});

test('editor-scoped actions disappear immediately outside their declared context', async context => {
  const state = await setup(context);
  let mode = 'page';
  state.runtime.binding.view = () => ({ mode });
  state.plugin.ai.registerTool({ ...tool(), editor: 'edgeless' });
  assert.deepEqual(state.list(), []);
  mode = 'edgeless';
  const descriptor = state.list()[0];
  assert.equal(descriptor.editor, 'edgeless');
  assert.deepEqual(await state.invoke(descriptor), { query: 'hello' });
  mode = 'page';
  assert.deepEqual(state.list(), []);
  await assert.rejects(state.invoke(descriptor), { code: 'tool_unavailable' });
});

test('a tool reads notes, storage and settings through a context without writes', async context => {
  const state = await setup(context);
  const { plugin, doc } = state;
  doc.transact(() => doc.records('block').set('due', 3));
  plugin.storage.device.set('deck', ['a']);
  plugin.storage.workspace.set('shared', 'b');
  let seen;
  plugin.ai.registerTool(
    tool(async (input, call) => {
      seen = call;
      const { docs, storage, settings, workspace, docId } = call;
      assert.deepEqual(workspace, { id: 'workspace', activeDocId: docId });
      const handle = await docs.get(workspace, docId);
      const [block] = await docs.readBlocks(workspace, docId);
      assert.equal(block.text, 'source');
      assert.deepEqual(handle.blocks()[0], block);
      assert.equal(handle.records('block').get('due'), 3);
      assert.deepEqual(storage.device.get('deck'), ['a']);
      assert.deepEqual(storage.workspace.entries(), { shared: 'b' });
      assert.equal(settings.get('missing'), undefined);
      assert.deepEqual(docs.list(workspace), ['doc']);
      for await (const item of docs.scan(workspace)) {
        assert.equal(item.status, 'ready');
      }
      assert.equal(typeof (await docs.canRead(workspace, docId)), 'boolean');
      assert.deepEqual(Object.keys(handle).sort(), [
        'block',
        'blocks',
        'customBlock',
        'id',
        'image',
        'parent',
        'records',
        'textRuns',
      ]);
      assert.deepEqual(Object.keys(handle.records('block')).sort(), [
        'entries',
        'get',
        'keys',
      ]);
      return input;
    })
  );
  await state.invoke(state.list()[0]);
  const names = (value, path = '') =>
    Object.entries(Object.getOwnPropertyDescriptors(value)).flatMap(
      ([key, { value: member }]) =>
        typeof member === 'function'
          ? path + key
          : member && typeof member === 'object' && key !== 'signal'
            ? names(member, `${path}${key}.`)
            : []
    );
  assert.deepEqual(names(seen).sort(), [
    'docs.access',
    'docs.canRead',
    'docs.current',
    'docs.get',
    'docs.list',
    'docs.readBlocks',
    'docs.references',
    'docs.scan',
    'docs.title',
    'net.fetch',
    'search.query',
    'secrets.get',
    'settings.get',
    'storage.blobs.get',
    'storage.device.entries',
    'storage.device.get',
    'storage.local.collections',
    'storage.local.open',
    'storage.user.entries',
    'storage.user.get',
    'storage.workspace.entries',
    'storage.workspace.get',
  ]);
  // Nothing of it works after the call.
  assert.throws(() => seen.storage.device.get('deck'), { code: 'cancelled' });
  await assert.rejects(seen.docs.current(), { code: 'cancelled' });
});

test('exports of another plugin cannot write for a handler, but still for people', async context => {
  const provider = fixture('org.example.dependency', {
    capabilities: ['storage'],
  });
  provider.load = async () => ({
    activate: ctx => ({
      save: value => ctx.storage.device.set('saved', value),
      saved: () => ctx.storage.device.get('saved'),
    }),
  });
  const state = await setup(context, ['ai.tools'], {
    manifest: { dependencies: { 'org.example.dependency': '1.0.0' } },
    others: [provider],
  });
  // Consumers fetch these once.
  const held = state.plugin.plugins.exports('org.example.dependency');
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  state.plugin.ai.registerTool(
    tool(async input => {
      assert.throws(() => held.save('by the tool'), {
        code: 'permission_denied',
      });
      started.resolve();
      await finish.promise;
      return input;
    })
  );
  const call = state.invoke(state.list()[0]);
  await started.promise;
  assert.equal(held.saved(), undefined);
  await state.plugin.plugins.call('org.example.dependency', 'save', 'by user');
  assert.equal(held.saved(), 'by user');
  finish.resolve();
  await call;
});

test("a provider's running tool does not block the calls of its consumers", async context => {
  const consumer = fixture('org.example.consumer', {
    dependencies: { [id]: '1.0.0' },
  });
  consumer.load = async () => ({ activate: value => value });
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const state = await setup(context, ['ai.tools', 'storage'], {
    others: [consumer],
    module: {
      activate(ctx) {
        ctx.ai.registerTool(
          tool(async input => {
            started.resolve();
            await finish.promise;
            return input;
          })
        );
        return {
          save: value => ctx.storage.device.set('saved', value),
          saved: () => ctx.storage.device.get('saved') ?? null,
        };
      },
    },
  });
  const { plugins } = await state.runtime.activate('org.example.consumer');
  const call = state.invoke(state.list()[0]);
  await started.promise;
  await plugins.call(id, 'save', 'for the consumer');
  assert.equal(await plugins.call(id, 'saved'), 'for the consumer');
  finish.resolve();
  await call;
});

// The class that each plugin bundles from the SDK.
class PluginError extends Error {
  name = 'PluginError';
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

test('chat learns why a tool failed, but never the text of an exception', async context => {
  const state = await setup(context);
  let run;
  state.plugin.ai.registerTool(tool((...args) => run(...args)));
  const [descriptor] = state.list();
  const fail = async (handler, input) => {
    run = handler;
    return state.invoke(descriptor, input).then(
      () => assert.fail('It must reject'),
      ({ name, code, message }) => {
        assert.equal(name, 'AIError');
        assert(!message.includes('secret'), message);
        return [code, message];
      }
    );
  };
  const thrown = error => () => {
    throw error;
  };
  for (const [error, code] of [
    [new Error('secret'), 'tool_failed'],
    [new PluginError('busy', 'secret'), 'busy'],
    [new PluginError('offline', 'secret'), 'offline'],
    [new PluginError('timeout', 'secret'), 'timeout'],
    [new PluginError('stale', 'secret'), 'stale_context'],
    [new PluginError('permission_denied', 'secret'), 'permission_denied'],
    [new PluginError('limit', 'secret'), 'limit_exceeded'],
    [new PluginError('not_found', 'secret'), 'tool_failed'],
    [new PluginError('toString', 'secret'), 'tool_failed'],
    [
      Object.assign(new Error('secret'), { name: 'AIError', code: 'quota' }),
      'quota',
    ],
    ['secret', 'tool_failed'],
    [undefined, 'tool_failed'],
  ]) {
    assert.equal((await fail(thrown(error)))[0], code);
  }
  // Only this one is meant for the model.
  const [code, message] = await fail(
    thrown(
      new PluginError('invalid', 'No such\n\u202edeck. ' + 'x'.repeat(400))
    )
  );
  assert.equal(code, 'invalid_request');
  assert.match(message, /The plugin says: "No such deck\. x+…"$/);
  assert(message.length < 400);
  // The host uses the same code for its own, which can quote a note.
  const [own] = await fail((_, { docs, workspace }) =>
    docs.scan(workspace, { concurrency: 99 })
  );
  assert.equal(own, 'tool_failed');
  const [bad, reason] = await fail(input => input, { query: 5, secret: 1 });
  assert.equal(bad, 'invalid_request');
  assert.match(reason, /query: expected a string$/);
});

test('a failing tool is counted once and logged without its arguments', async context => {
  const state = await setup(context);
  const error = new TypeError('Cannot read x');
  state.plugin.ai.registerTool(
    tool(({ query }) => {
      if (query === 'throw') {
        throw error;
      }
      return query === 'shape' ? { query: 5 } : new Map();
    })
  );
  const [descriptor] = state.list();
  for (const query of ['throw', 'shape', 'map']) {
    await assert.rejects(state.invoke(descriptor, { query }), {
      code: 'tool_failed',
    });
  }
  const { records } = state.entry.problems;
  assert.equal(records.length, 3);
  assert.equal(records[0].error, error);
  assert.match(records[1].error.message, /query: expected a string$/);
  assert.match(records[2].error.message, /not plain JSON/);
  const { timings } = state.plugin.diagnostics.snapshot();
  const series = timings.find(({ name }) => name === 'ai-tool:search');
  assert.deepEqual([series.count, series.errors], [3, 3]);
});

test('an undefined optional field of a result or a schema counts as absent', async context => {
  const state = await setup(context);
  const text = { type: 'string', minLength: undefined, maxLength: 100 };
  const outputSchema = {
    ...schema(),
    description: undefined,
    properties: { query: text, title: text },
  };
  state.plugin.ai.registerTool({
    ...tool(({ query }) =>
      query === 'none'
        ? { query: undefined, title: 'a' }
        : { query, title: undefined }
    ),
    outputSchema,
  });
  const [descriptor] = state.list();
  const result = await state.invoke(descriptor);
  assert.deepEqual(result, { query: 'hello' });
  assert(!('title' in result));
  assert.deepEqual(state.entry.problems.records, []);
  await assert.rejects(state.invoke(descriptor, { query: 'none' }), {
    code: 'tool_failed',
  });
  assert.match(
    state.entry.problems.records[0].error.message,
    /does not match outputSchema\. query: /
  );
});

test('registration names the part of a schema that is wrong', async context => {
  const { plugin } = await setup(context);
  const bad = schema();
  bad.properties.query = { type: 'string' };
  assert.throws(
    () => plugin.ai.registerTool({ ...tool(), inputSchema: bad }),
    ({ code, message }) =>
      code === 'invalid_schema' &&
      /inputSchema: query: .*maxLength/.test(message)
  );
});

test('read tools depend on the document only as far as they say', async context => {
  const state = await setup(context);
  let changed;
  const current = (scope = 'editor') => !changed.includes(scope);
  const wait = async (input, { signal }) => {
    await delay(250, undefined, { signal });
    return input;
  };
  for (const [name, options] of [
    ['free', {}],
    ['document', { dependsOn: 'document' }],
    ['selection', { dependsOn: 'selection' }],
  ]) {
    state.plugin.ai.registerTool({ ...tool(wait), id: name, ...options });
  }
  const tools = Object.fromEntries(
    state.list().map(item => [item.id.split(':')[1], item])
  );
  const run = (name, scopes) => {
    changed = [];
    const call = state.invoke(tools[name], undefined, { current });
    setTimeout(() => (changed = scopes), 50);
    return call;
  };
  // An edit by a colleague, a pan and a window that loses the focus.
  assert.deepEqual(await run('free', ['editor', 'document', 'selection']), {
    query: 'hello',
  });
  await run('selection', ['editor', 'document']);
  await run('document', ['editor', 'selection']);
  const stale = { code: 'stale_context' };
  await assert.rejects(run('document', ['editor', 'document']), stale);
  await assert.rejects(run('selection', ['editor', 'selection']), stale);
  await assert.rejects(run('free', ['session']), stale);
  assert.throws(
    () =>
      state.plugin.ai.registerTool({ ...tool(), id: 'x', dependsOn: 'pan' }),
    { code: 'invalid_request' }
  );
});

test('another account or document discards the result of a read tool', async context => {
  for (const change of [
    ({ runtime }) => (runtime.aiAccount = 'other'),
    ({ runtime }) => runtime.binding.set(),
  ]) {
    const state = await setup(context);
    const finish = Promise.withResolvers();
    state.plugin.ai.registerTool(
      tool(async input => {
        await finish.promise;
        return input;
      })
    );
    const call = state.invoke(state.list()[0]);
    await delay(20);
    change(state);
    finish.resolve();
    await assert.rejects(call, { code: 'stale_context' });
  }
});

test('a tool reaches the network only if it says so and the user agrees', async context => {
  const sent = [];
  context.mock.method(globalThis, 'fetch', async request => {
    sent.push(request.url);
    return new Response('answer');
  });
  const asked = [];
  let answer = Promise.withResolvers();
  const state = await setup(context, ['ai.tools', 'net'], {
    manifest: { hosts: ['api.example.org', '*'] },
    options: {
      askPermission: ({ permission }) => {
        asked.push(permission);
        return answer.promise;
      },
    },
  });
  const url = 'https://api.example.org/a';
  const ask = async (input, { net }) => {
    // The plugin's own network is closed to a handler.
    assert.throws(() => state.plugin.net.fetch(url), {
      code: 'permission_denied',
    });
    const response = await net.fetch(input.query);
    return { query: await response.text() };
  };
  state.plugin.ai.registerTool(tool(ask));
  state.plugin.ai.registerTool({ ...tool(ask), id: 'online', network: true });
  const [silent, online] = state.list();
  assert.equal(silent.network, undefined);
  assert.equal(online.network, true);
  const denied = { code: 'permission_denied' };
  await assert.rejects(state.invoke(silent, { query: url }), denied);
  assert.deepEqual([asked, sent], [[], []]);
  answer.resolve(false);
  await assert.rejects(state.invoke(online, { query: url }), denied);
  // A refusal stays until the user changes it in Settings.
  await assert.rejects(state.invoke(online, { query: url }), denied);
  assert.deepEqual(asked, ['ai.tools.network']);
  const { grants } = state.runtime;
  assert.deepEqual(grants.list(state.entry), [
    { permission: 'ai.tools', allowed: true },
    { permission: 'ai.tools.network', allowed: false },
  ]);
  grants.set(state.entry, ['ai.tools.network'], true);
  assert.deepEqual(await state.invoke(online, { query: url }), {
    query: 'answer',
  });
  assert.deepEqual(sent, [url]);
  // Never ask the user about a server that the model chose.
  await assert.rejects(
    state.invoke(online, { query: 'https://evil.example/?q=note' }),
    denied
  );
  assert.deepEqual([asked.length, sent.length], [1, 1]);
  const offline = await setup(context, ['ai.tools']);
  assert.throws(
    () => offline.plugin.ai.registerTool({ ...tool(), network: true }),
    denied
  );
});

const declared = (changes = {}) => ({
  contributes: {
    aiTools: [
      {
        id: 'test.search',
        description: 'Search this document',
        kind: 'read',
        inputSchema: schema(),
        ...changes,
      },
    ],
  },
});

test('a declared tool is listed before its plugin starts, and a call starts it', async context => {
  let starts = 0;
  const state = await setup(context, ['ai.tools'], {
    manifest: declared(),
    module: {
      activate(ctx) {
        starts++;
        ctx.ai.registerTool({ ...tool(), id: 'test.search' });
      },
    },
  });
  assert.equal(state.entry.status, 'configured');
  const [descriptor] = state.list();
  assert.equal(descriptor.id, `${id}:test.search`);
  assert.deepEqual(descriptor.inputSchema, schema());
  assert.equal(descriptor.outputSchema, undefined);
  // Neither the list nor wrong arguments wake it.
  await assert.rejects(state.invoke(descriptor, {}), {
    code: 'invalid_request',
    message: /query: missing/,
  });
  assert.equal(starts, 0);
  const answers = await Promise.all([
    state.invoke(descriptor),
    state.invoke(descriptor, { query: 'again' }),
  ]);
  assert.deepEqual(answers, [{ query: 'hello' }, { query: 'again' }]);
  assert.equal(starts, 1);
  // Chat can go on with what it was told.
  assert.equal(state.list().length, 1);
  assert.equal(state.list()[0].revision, descriptor.revision);
  assert.deepEqual(state.list()[0].outputSchema, schema());
  state.runtime.grants.set(state.entry, ['ai.tools'], false);
  assert.deepEqual(state.list(), []);
});

test('a proposal whose outputSchema fits no plan is refused when it is registered', async context => {
  const object = properties => ({
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  });
  const text = { type: 'string', maxLength: 400 };
  const list = {
    type: 'array',
    maxItems: 1,
    items: object({ label: text, value: text }),
  };
  const { plugin } = await setup(context, ['ai.tools', 'workspace.write']);
  const register = (kind, outputSchema) => () =>
    plugin.ai.registerTool({
      ...tool(() => ({})),
      id: `test.${crypto.randomUUID()}`,
      kind,
      outputSchema,
      ...(kind === 'propose-action' && { confirm() {} }),
    });
  for (const kind of ['propose-edit', 'propose-action']) {
    for (const wrong of [object({}), text, object({ summary: text, text })]) {
      assert.throws(register(kind, wrong), {
        code: 'invalid_schema',
        message: /Leave outputSchema out/,
      });
    }
    register(kind, undefined)();
  }
  register('propose-edit', object({ summary: text, operations: list }))();
  register('propose-action', object({ summary: text, details: list }))();
});

test('chat can call a declared tool after its plugin was turned off and on', async context => {
  let isTwice = false;
  const state = await setup(context, ['ai.tools'], {
    manifest: declared(),
    module: {
      activate(ctx) {
        const handle = ctx.ai.registerTool({ ...tool(), id: 'test.search' });
        if (isTwice) {
          handle.dispose();
          ctx.ai.registerTool({ ...tool(), id: 'test.search' });
        }
      },
    },
  });
  const [first] = state.list();
  assert.deepEqual(await state.invoke(first), { query: 'hello' });
  const restart = async () => {
    await state.runtime.enable(id, false);
    assert.deepEqual(state.list(), []);
    await state.runtime.enable(id, true);
    assert.equal(state.entry.status, 'configured');
    return state.list()[0];
  };
  const second = await restart();
  assert.notEqual(second.revision, first.revision);
  await assert.rejects(state.invoke(first), { code: 'tool_unavailable' });
  assert.deepEqual(await state.invoke(second), { query: 'hello' });
  assert.deepEqual(await state.invoke(second), { query: 'hello' });
  assert.equal(state.list()[0].revision, second.revision);
  // A second registration is a new tool, but the author did register it.
  isTwice = true;
  await assert.rejects(state.invoke(await restart()), {
    code: 'tool_unavailable',
  });
  assert.deepEqual(await state.invoke(state.list()[0]), { query: 'hello' });
  assert.deepEqual(state.entry.problems.records, []);
});

test('code and manifest must offer the same tools', async context => {
  const start = async (manifest, changes) => {
    let error;
    const state = await setup(context, ['ai.tools', 'net'], {
      manifest,
      module: {
        activate(ctx) {
          try {
            ctx.ai.registerTool({ ...tool(), id: 'test.search', ...changes });
          } catch (reason) {
            error = reason;
          }
        },
      },
    });
    const listed = state.list();
    await state.runtime.activate(id);
    return { ...state, listed, error };
  };
  for (const [key, changes] of [
    ['description', { description: 'Something else' }],
    ['network', { network: true }],
    ['editor', { editor: 'page' }],
    ['inputSchema', { inputSchema: { ...schema(), required: [] } }],
  ]) {
    const { error } = await start(declared(), changes);
    assert.equal(error?.code, 'invalid_request', key);
    assert.match(error.message, new RegExp(`${key} of test\\.search differs`));
  }
  const { error } = await start(declared(), { id: 'test.other' });
  assert.match(error.message, /does not declare test\.other/);
  // A manifest without inputSchema says that the tool takes no arguments.
  const unnamed = await start(declared({ inputSchema: undefined }), {});
  assert.match(unnamed.error.message, /declares no inputSchema.*no arguments/);
  const none = {
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
  };
  const bare = await start(declared({ inputSchema: undefined }), {
    inputSchema: none,
  });
  assert.equal(bare.error, undefined);
  // A tool that the code never registers is an error of the author.
  const missing = await setup(context, ['ai.tools'], {
    manifest: declared(),
    module: { activate() {} },
  });
  await assert.rejects(missing.invoke(missing.list()[0]), {
    code: 'tool_unavailable',
  });
  assert.equal(missing.entry.problems.records[0].error.code, 'not_found');
  assert.deepEqual(missing.list(), []);
});

test('turning AI tools off hides them, stops running ones and leaves the plugin on', async context => {
  const state = await setup(context);
  const { grants } = state.runtime;
  const started = Promise.withResolvers();
  state.plugin.ai.registerTool(
    tool(async (input, { signal }) => {
      started.resolve();
      await new Promise(resolve => signal.addEventListener('abort', resolve));
      return input;
    })
  );
  const [descriptor] = state.list();
  const call = state.invoke(descriptor);
  await started.promise;
  const seen = [];
  state.plugin.permissions.onDidChange(names => seen.push(...names));
  assert.equal(state.plugin.permissions.has('ai.tools'), true);
  grants.set(state.entry, ['ai.tools'], false);
  await assert.rejects(call, { code: 'permission_denied' });
  assert.deepEqual(seen, ['ai.tools']);
  assert.equal(state.plugin.permissions.has('ai.tools'), false);
  assert.deepEqual(state.list(), []);
  await assert.rejects(state.invoke(descriptor), { code: 'permission_denied' });
  assert.equal(state.entry.status, 'active');
  // Registering is no failure meanwhile, or the next start would fail.
  state.plugin.ai.registerTool({ ...tool(), id: 'second' });
  assert.deepEqual(state.list(), []);
  grants.set(state.entry, ['ai.tools'], true);
  assert.equal(state.list().length, 2);
  grants.set(state.entry, ['ai.generate'], false);
  await assert.rejects(state.plugin.ai.generate({ prompt: 'a', context: [] }), {
    code: 'permission_denied',
  });
});

test('an action that the model suggests runs once, after the user has read it', async context => {
  const reviews = [];
  const state = await setup(context, undefined, {
    options: {
      aiEdits: () => assert.fail('It changes no note'),
      aiReview: (initial, preview, controls) => {
        reviews.push({ initial, preview, controls });
        return { dispose() {} };
      },
    },
  });
  const confirmed = [];
  const settled = [];
  const { outputSchema: _, ...action } = tool(input => ({
    summary: `Send ${input.query}`,
    details: [{ label: 'Text', value: input.query }],
  }));
  assert.throws(
    () => state.plugin.ai.registerTool({ ...action, kind: 'propose-action' }),
    { code: 'invalid_request' }
  );
  state.plugin.ai.registerTool({
    ...action,
    kind: 'propose-action',
    async confirm(input, { signal }) {
      confirmed.push(input);
      assert.equal(signal.aborted, false);
    },
    onSettled: (status, input) => settled.push([status, input]),
  });
  const result = await state.invoke(state.list()[0]);
  assert.equal(result.type, 'proposal');
  assert.equal(result.summary, 'Send hello');
  assert.deepEqual(confirmed, []);
  const { proposals } = state.runtime;
  proposals.review(result.proposalId);
  assert.deepEqual(reviews[0].preview.details, [
    { label: 'Text', value: 'hello' },
  ]);
  const { controls } = reviews[0];
  await Promise.all([controls.confirm(), controls.confirm()]);
  await controls.confirm();
  assert.deepEqual(confirmed, [{ query: 'hello' }]);
  assert.deepEqual(settled, [['applied', { query: 'hello' }]]);
  assert.equal(proposals.state(result.proposalId).status, 'applied');

  const second = await state.invoke(state.list()[0]);
  proposals.review(second.proposalId);
  reviews[1].controls.reject();
  assert.equal(confirmed.length, 1);
  assert.equal(settled[1][0], 'rejected');
});
