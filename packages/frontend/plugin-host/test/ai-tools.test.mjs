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
  capabilities = ['ai.tools', 'storage', 'workspace.write', 'ai.generate']
) {
  const storage = memory();
  const runtime = createHost({ storage });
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
    engine: { doc: { waitForDocLoaded: async () => {} } },
  };
  runtime.binding.set(workspace, 'doc');
  const source = fixture(id, { capabilities }, { activate: value => value });
  source.savedApproval = source.approval;
  storage.setItem(`enabled:${id}`, source.approval);
  await runtime.load([source]);
  await runtime.start();
  const plugin = await runtime.activate(id);
  const doc = await plugin.docs.current();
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
  return { runtime, plugin, doc, identity, invoke, list, source, storage };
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

test('a token refresh that began before a tool saves its token after it', async context => {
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
  state.plugin.ai.registerTool(
    tool(async input => {
      started.resolve();
      await finish.promise;
      return input;
    })
  );
  const [descriptor] = state.list();
  const call = state.invoke(descriptor);
  await started.promise;
  const saved = Promise.all([
    pinned.set('tokens', 'lost'),
    pinned.delete('tokens'),
    pinned.set('tokens', 'new'),
  ]);
  const denied = { code: 'permission_denied' };
  await assert.rejects(pinned.get('tokens'), denied);
  await assert.rejects(pinned.keys(), denied);
  await assert.rejects(secrets.get('tokens'), denied);
  await assert.rejects(secrets.set('tokens', 'other'), denied);
  await assert.rejects(secrets.delete('tokens'), denied);
  await assert.rejects(pinned.set('tokens', 1), { code: 'invalid' });
  await delay(20);
  assert.equal(values.get('data:tokens'), 'old');
  finish.resolve();
  assert.deepEqual(await call, { query: 'hello' });
  // Later calls still come after the ones that waited.
  assert.equal(await secrets.get('tokens'), 'new');
  await saved;
});

test('a tool that waits for its own pinned write ends without stopping the plugin', async context => {
  const state = await setup(context);
  const values = new Map();
  state.runtime.secrets.store = {
    set: async (_, key, value) => void values.set(key, value),
  };
  const pinned = state.plugin.secrets.pin();
  const started = Promise.withResolvers();
  state.plugin.ai.registerTool(
    tool(async input => {
      started.resolve();
      await pinned.set('tokens', 'new');
      return input;
    })
  );
  const controller = new AbortController();
  const call = state.invoke(state.list()[0], undefined, {
    signal: controller.signal,
  });
  await started.promise;
  await delay(20);
  assert.equal(values.size, 0);
  controller.abort();
  await assert.rejects(call, { code: 'cancelled' });
  await delay(1100);
  assert.equal(values.get('data:tokens'), 'new');
  assert.equal(state.runtime.entries.get(id).lifetime.disposed, false);
  assert.equal(state.runtime.ai.running.size, 0);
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

test('cancellation keeps writes blocked until a late handler settles', async context => {
  const state = await setup(context);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let denied = false;
  state.plugin.ai.registerTool(
    tool(async input => {
      started.resolve();
      await release.promise;
      try {
        state.doc.transact(() => state.doc.records('block').set('late', true));
      } catch (error) {
        denied = error.code === 'permission_denied';
      }
      return input;
    })
  );
  const controller = new AbortController();
  const pending = state.invoke(
    state.list()[0],
    { query: 'hello' },
    { signal: controller.signal }
  );
  await started.promise;
  controller.abort();
  await assert.rejects(pending, { code: 'cancelled' });
  assert.throws(() => state.doc.transact(() => {}), {
    code: 'permission_denied',
  });
  release.resolve();
  await delay(0);
  assert(denied);
  assert.deepEqual(state.doc.records('block').entries(), {});
  state.doc.transact(() => state.doc.records('block').set('user', true));
  assert.equal(state.doc.records('block').get('user'), true);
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

test('a handler that ignores cancellation is retired before it can regain write permission', async context => {
  const state = await setup(context);
  const started = Promise.withResolvers();
  state.plugin.ai.registerTool(
    tool(() => {
      started.resolve();
      return new Promise(() => {});
    })
  );
  const controller = new AbortController();
  const pending = state.invoke(
    state.list()[0],
    { query: 'hello' },
    { signal: controller.signal }
  );
  await started.promise;
  controller.abort();
  await assert.rejects(pending, { code: 'cancelled' });
  await delay(1100);
  assert(state.plugin.signal.aborted);
  assert.equal(state.runtime.entries.get(id).status, 'failed');
  assert.throws(
    () =>
      state.doc.transact(() => state.doc.records('block').set('late', true)),
    /disposed/
  );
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
  state.plugin.ai.registerTool({ ...tool(), kind: 'propose-edit' });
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
    assert.throws(() => state.doc.transact(() => {}), {
      code: 'permission_denied',
    });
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
