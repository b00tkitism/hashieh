import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createHost,
  dependencyId,
  fixture,
  id,
  memory,
} from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const { describePlugins, pluginsLimits } = await loadModule(
  '../src/ai-plugins.ts'
);
const { getPluginAI, setPluginAIHost } = await loadModule(
  '../src/ai-bridge.ts'
);

const empty = {
  type: 'object',
  properties: {},
  required: [],
  additionalProperties: false,
};
const counted = {
  ...empty,
  properties: { count: { type: 'integer' } },
  required: ['count'],
};
const tool = (changes = {}) => ({
  id: 'due',
  description: 'Count the cards that are due in all notes',
  kind: 'read',
  scope: 'workspace',
  inputSchema: empty,
  outputSchema: counted,
  run: () => ({ count: 3 }),
  ...changes,
});

async function setup(t, { manifest, options, sources = [], doc = 'doc' } = {}) {
  const storage = memory();
  const host = createHost({
    storage,
    aiEdits: () => {},
    aiReview: () => ({ dispose() {} }),
    ...options,
  });
  host.account = 'account';
  host.aiAccount = 'account';
  const rootYDoc = new Y.Doc();
  const spaceDoc = new Y.Doc();
  const workspace = {
    id: 'workspace',
    rootYDoc,
    docCollection: {
      docs: new Map([['doc', { loaded: true, spaceDoc }]]),
      meta: { getDocMeta: key => (key === 'doc' ? { id: key } : undefined) },
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
    engine: { doc: { waitForDocLoaded: async () => {}, storage: {} } },
  };
  host.binding.set(workspace, doc);
  const own = fixture(
    id,
    { capabilities: ['ai.tools', 'workspace.write'], ...manifest },
    { activate: ctx => ctx }
  );
  const all = [own, ...sources];
  for (const source of all) {
    source.savedApproval = source.approval;
    if (source.enabled) {
      storage.setItem(`enabled:${source.manifest.id}`, source.approval);
    }
  }
  await host.load(all);
  await host.start();
  const ctx = await host.activate(id);
  t.after(() => {
    setPluginAIHost(undefined);
    for (const entry of host.entries.values()) entry.lifetime.dispose();
    host.binding.set();
    rootYDoc.destroy();
    spaceDoc.destroy();
  });
  const page = {
    account: 'account',
    workspaceId: 'workspace',
    sessionId: 'session',
    clientId: 'client',
    editorStateId: 'editor',
  };
  const call = (changes = {}) => ({
    ...page,
    signal: new AbortController().signal,
    requestId: crypto.randomUUID(),
    current: () => true,
    ...changes,
  });
  return {
    host,
    ctx,
    page,
    beside: { ...page, docId: 'doc' },
    call,
    workspace,
  };
}

test('a chat without a note has the tools for the workspace, and only those', async t => {
  const { host, ctx, page, beside, call } = await setup(t);
  let seen;
  ctx.ai.registerTool(
    tool({
      run(_, context) {
        seen = { ...context, own: 'docId' in context };
        return { count: 3 };
      },
    })
  );
  ctx.ai.registerTool(tool({ id: 'note', scope: undefined }));
  ctx.ai.registerTool(tool({ id: 'same', scope: 'document' }));
  const ids = identity =>
    host.ai.list(identity).map(({ id: key }) => key.split(':')[1]);
  assert.deepEqual(ids(page), ['due']);
  assert.deepEqual(ids(beside), ['due', 'note', 'same']);
  const [due, note] = host.ai.list(beside);
  assert.equal(due.scope, 'workspace');
  assert.equal('scope' in note, false);

  // Another note than the one of the chat, or none, changes nothing here.
  host.binding.activeDocId = undefined;
  assert.deepEqual(await host.ai.invoke(call(), due.id, due.revision, {}), {
    count: 3,
  });
  assert.equal(seen.docId, undefined);
  assert.equal(seen.workspaceId, 'workspace');
  await assert.rejects(host.ai.invoke(call(), note.id, note.revision, {}), {
    code: 'tool_unavailable',
  });
  await assert.rejects(
    host.ai.invoke(call({ workspaceId: 'other' }), due.id, due.revision, {}),
    { code: 'stale_context' }
  );
});

test('a tool for the workspace can only read', async t => {
  const { ctx } = await setup(t);
  for (const changes of [
    { kind: 'propose-edit' },
    { kind: 'propose-action', confirm() {} },
    { editor: 'page' },
    { dependsOn: 'document' },
    { scope: 'everything' },
  ]) {
    assert.throws(() => ctx.ai.registerTool(tool(changes)), {
      code: 'invalid_request',
    });
  }
});

test('the manifest and the code agree on the scope', async t => {
  const declared = { ...tool(), run: undefined, outputSchema: undefined };
  const { id: key, description, kind, scope, inputSchema } = declared;
  const prefixed = `${id}.${key}`;
  const { ctx } = await setup(t, {
    manifest: {
      contributes: {
        aiTools: [{ id: prefixed, description, kind, scope, inputSchema }],
      },
    },
  });
  assert.throws(
    () => ctx.ai.registerTool(tool({ id: prefixed, scope: undefined })),
    /scope of/
  );
  ctx.ai.registerTool(tool({ id: prefixed }));
});

test('what a tool shows is checked, separate from its result, and harmless', async t => {
  const { host, ctx, page, call } = await setup(t);
  let display;
  ctx.ai.registerTool(tool({ run: () => ({ count: 3, display }) }));
  const [{ id: key, revision }] = host.ai.list(page);
  const run = async () => {
    let shown;
    const show = value => {
      shown = value;
    };
    const result = await host.ai.invoke(call({ show }), key, revision, {});
    assert.deepEqual(result, { count: 3 });
    return shown;
  };
  display = {
    title: ' Due\n\u202ecards ',
    markdown: '**3** <b>cards</b>',
    links: [
      { docId: 'doc', blockId: 'block', label: 'Today' },
      { docId: 'missing', label: 'Gone' },
    ],
  };
  assert.deepEqual(await run(), {
    title: 'Due cards',
    markdown: '**3** <b>cards</b>',
    links: [{ docId: 'doc', blockId: 'block', label: 'Today' }],
  });
  for (const wrong of [
    'text',
    { html: '<b>' },
    { title: 7 },
    { markdown: 'x'.repeat(8001) },
    { links: [{ url: 'javascript:alert(1)', label: 'x' }] },
    { links: [{ docId: 'doc', label: '' }] },
    { links: Array.from({ length: 21 }, () => ({ docId: 'doc', label: 'x' })) },
  ]) {
    display = wrong;
    await assert.rejects(run(), { code: 'tool_failed' });
  }
});

test('a tool for the workspace gets no note that the user may not read', async t => {
  const { host, ctx, page, call } = await setup(t);
  host.binding.access = {
    known: (_, note) => ({ read: note === 'doc' ? 'denied' : 'allowed' }),
    refresh() {},
    watch: () => () => {},
  };
  const refused = [];
  ctx.ai.registerTool(
    tool({
      async run(_, { docs, workspace }) {
        for (const read of [docs.get, docs.readBlocks]) {
          await read(workspace, 'doc').then(
            () => refused.push(false),
            ({ code }) => refused.push(code)
          );
        }
        const display = { links: [{ docId: 'doc', label: 'Secret' }] };
        return { count: 0, display };
      },
    })
  );
  const [{ id: key, revision }] = host.ai.list(page);
  let shown;
  const show = value => {
    shown = value;
  };
  await host.ai.invoke(call({ show }), key, revision, {});
  assert.deepEqual(refused, ['permission_denied', 'permission_denied']);
  assert.deepEqual(shown?.links ?? [], []);
});

test('a schema with its own display keeps it as a part of the result', async t => {
  const { host, ctx, page, call } = await setup(t);
  ctx.ai.registerTool(
    tool({
      outputSchema: {
        ...empty,
        properties: { display: { type: 'string', maxLength: 9 } },
        required: ['display'],
      },
      run: () => ({ display: 'mine' }),
    })
  );
  const [{ id: key, revision }] = host.ai.list(page);
  const show = () => assert.fail('It is not for the user');
  assert.deepEqual(await host.ai.invoke(call({ show }), key, revision, {}), {
    display: 'mine',
  });
});

const cards = changes => ({
  ...fixture(dependencyId, {
    name: 'Cards',
    description: 'Learn with cards',
    capabilities: ['ai.tools'],
    contributes: {
      commands: [
        {
          id: `${dependencyId}.make`,
          title: 'Make a flashcard',
          keybinding: '$mod+Shift+KeyF',
          editor: { surfaces: ['slash', 'toolbar'], selection: 'text' },
        },
      ],
      views: [{ id: `${dependencyId}.deck`, title: 'Deck' }],
      aiTools: [
        {
          id: `${dependencyId}.due`,
          description: 'Count due cards',
          kind: 'read',
        },
      ],
    },
  }),
  ...changes,
});

test('chat can always ask which plugins there are and what they do', async t => {
  const { host, page, beside, call } = await setup(t, { sources: [cards()] });
  setPluginAIHost(host);
  const bridge = getPluginAI();
  for (const identity of [page, beside]) {
    const own = bridge.list(identity).at(-1);
    assert.equal(own.id, 'affine:plugins');
    assert.match(own.description, /how to do something/);
    // Before chat asks, the model learns nothing about them from this tool.
    assert.doesNotMatch(JSON.stringify(own), /Cards|example/);
  }
  const { id: key, revision } = bridge.list(page).at(-1);
  const answer = await bridge.invoke(call(), key, revision, {});
  assert.deepEqual(
    answer.plugins.map(({ id: plugin, state }) => [plugin, state]),
    [
      [id, 'on'],
      [dependencyId, 'on'],
    ]
  );
  const { commands, views, chat_tools: tools } = answer.plugins[1];
  assert.equal(answer.plugins[1].description, 'Learn with cards');
  assert.deepEqual(commands, [
    {
      title: 'Make a flashcard',
      shortcut: 'Ctrl+Shift+F',
      where: [
        'the command palette',
        'the / menu of a note',
        'the toolbar of selected text',
      ],
      needs_selection: 'text',
    },
  ]);
  assert.deepEqual(views, ['Deck']);
  assert.equal(tools[0].description, 'Count due cards');
  assert.match(answer.note, /Settings > Plugins/);

  await assert.rejects(bridge.invoke(call(), key, 'other', {}), {
    code: 'tool_unavailable',
  });
  await assert.rejects(
    bridge.invoke(call({ account: 'other' }), key, revision, {}),
    { code: 'stale_context' }
  );
  await assert.rejects(
    bridge.invoke(call({ current: () => false }), key, revision, {}),
    { code: 'stale_context' }
  );
});

test('it says why a plugin does not run, without what its code threw', async t => {
  const secret = 'The note says: my secret';
  const { host } = await setup(t, {
    sources: [
      cards({ enabled: false }),
      fixture(
        'org.example.broken',
        { capabilities: [], activation: ['onStartup'] },
        {
          activate() {
            throw new Error(secret);
          },
        }
      ),
    ],
  });
  await host.activate('org.example.broken').catch(() => {});
  const answer = describePlugins(host, {});
  const states = new Map(answer.plugins.map(item => [item.id, item]));
  const off = states.get(dependencyId);
  assert.equal(off.state, 'off');
  assert.match(off.why, /not turned it on/);
  // It has no shortcut while it is off.
  assert.equal('shortcut' in off.commands[0], false);
  assert.equal(states.get('org.example.broken').state, 'failed');
  assert.doesNotMatch(JSON.stringify(answer), /secret/);
  assert.match(describePlugins(host, {}, true).note, /safe mode/);
});

test('many plugins and commands stay within the limits', async t => {
  const many = Array.from({ length: 120 }, (_, index) => {
    const key = `org.example.many${index}`;
    return fixture(key, {
      name: `Many ${index}`,
      description: 'd'.repeat(400),
      contributes: {
        commands: Array.from({ length: 30 }, (_, item) => ({
          id: `${key}.c${item}`,
          title: `Command ${item} ${'t'.repeat(150)}`,
        })),
      },
    });
  });
  const { host } = await setup(t, { sources: many });
  const answer = describePlugins(host, {});
  assert(JSON.stringify(answer).length < pluginsLimits.characters + 20_000);
  assert.equal(answer.plugins.length, pluginsLimits.plugins);
  assert.equal(answer.plugins_omitted, 21);
  assert.equal(answer.plugins[1].commands_omitted, 18);
  assert.equal(answer.plugins.at(-1).commands_omitted, 30);
  const [one] = describePlugins(host, { plugin: 'org.example.many99' }).plugins;
  assert.equal(one.commands.length, 30);
  assert.deepEqual(describePlugins(host, { plugin: 'none' }).plugins, []);
});

test('without plugins, chat learns that there are none', async () => {
  setPluginAIHost(undefined);
  const bridge = getPluginAI();
  const identity = {
    account: bridge.accountId(),
    workspaceId: 'workspace',
    sessionId: 'session',
    clientId: 'client',
    editorStateId: 'editor',
    signal: new AbortController().signal,
    requestId: 'one',
    current: () => true,
  };
  const [own, ...others] = bridge.list(identity);
  assert.deepEqual(others, []);
  const answer = await bridge.invoke(identity, own.id, own.revision, {});
  assert.deepEqual(answer.plugins, []);
  assert.match(answer.note, /not available/);
  await assert.rejects(bridge.invoke(identity, 'a.b:c', own.revision, {}), {
    code: 'tool_unavailable',
  });
  bridge.subscribe(() => {})();

  const host = createHost();
  setPluginAIHost(host);
  assert.equal(bridge.accountId(), identity.account);
  const none = await bridge.invoke(identity, own.id, own.revision, {});
  assert.match(none.note, /no plugins yet/);
  setPluginAIHost(undefined);
});

test('openChat hands over text, sends nothing and never throws for a missing chat', async t => {
  const calls = [];
  let answer = true;
  const { ctx, host, workspace } = await setup(t, {
    options: {
      ai: {
        async openChat(input, signal) {
          calls.push(input);
          assert(signal instanceof AbortSignal);
          return answer;
        },
      },
    },
  });
  const context = [
    { label: 'Selected\ntext', text: ' One ' },
    { label: 'Tags', text: 'two' },
  ];
  assert.equal(await ctx.ai.openChat({ prompt: ' Why? ', context }), true);
  assert.deepEqual(calls, [
    { prompt: 'Why?', markdown: 'Selected text:\n\nOne\n\nTags:\n\ntwo' },
  ]);
  assert.equal(await ctx.ai.openChat(), true);
  assert.deepEqual(calls[1], { prompt: '', markdown: '' });
  answer = false;
  assert.equal(await ctx.ai.openChat(), false);

  const before = calls.length;
  for (const wrong of [
    { prompt: 7 },
    { context: 'text' },
    { context: [{ label: '', text: 'x' }] },
    { context: [null] },
  ]) {
    await assert.rejects(ctx.ai.openChat(wrong), { code: 'invalid_request' });
  }
  for (const large of [
    { prompt: 'x'.repeat(8001) },
    { context: Array.from({ length: 9 }, () => context[1]) },
    { context: [{ label: 'x', text: 'x'.repeat(32_768) }] },
  ]) {
    await assert.rejects(ctx.ai.openChat(large), { code: 'limit_exceeded' });
  }
  await assert.rejects(ctx.ai.openChat({}, { signal: AbortSignal.abort() }), {
    code: 'cancelled',
  });
  // A model must not open it by calling a tool.
  await assert.rejects(
    host.ai.handle(() => ctx.ai.openChat()),
    { code: 'permission_denied' }
  );
  workspace.openOptions = { isSharedMode: true };
  assert.equal(await ctx.ai.openChat(), false);
  assert.equal(calls.length, before);
});
