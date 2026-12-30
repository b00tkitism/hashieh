import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHost, dependencyId, fixture, memory } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

// Everything between the model and the plugins is the code of the app and of
// its server. Only the model is a script, and the network a function call.
const { Observable } = await import('rxjs');
const dom = {
  window: Object.assign(new EventTarget(), { setTimeout, clearTimeout }),
  document: Object.assign(new EventTarget(), {
    visibilityState: 'visible',
    hasFocus: () => false,
  }),
};
const { DelegatedEditorHost } = await loadModule(
  '../../core/src/blocksuite/ai/runtime/frontend/delegated-editor-host.ts',
  dom,
  {
    '@blocksuite/affine/std': {},
    '@blocksuite/affine/std/gfx': {},
    './live-projection': {
      getLiveEditorMode: () => 'page',
      getLiveSelectionIds: () => [],
    },
  }
);
const copilot = '../../../backend/server/src/plugins/copilot/';
const user = 'user';
const server = {
  '@nestjs/common': { Injectable: () => () => {} },
  '../../../base': { OnEvent: () => () => {}, EventBus: class {} },
  '../../../core/permission': { PermissionAccess: class {} },
  '../../../core/realtime': {
    RealtimePublisher: class {},
    RealtimeRegistry: class {},
    realtimeUserRoom: id => id,
  },
  '../access': { CopilotAccessService: class {} },
  '../session': { ChatSessionService: class {} },
};
const { DelegatedEditorService } = await loadModule(
  `${copilot}delegated/service.ts`,
  {},
  server
);
const { DelegatedEditorRealtimeProvider } = await loadModule(
  `${copilot}delegated/realtime.ts`,
  {},
  server
);
const { createFrontendPluginInvocation, createFrontendPluginTools } =
  await loadModule(`${copilot}tools/frontend-read.ts`);
const { executeToolCall } = await loadModule(
  `${copilot}runtime/tool/bridge.ts`
);
const { getPluginAI, setPluginAIHost } = await loadModule(
  '../src/ai-bridge.ts'
);

const never = { subscribe: () => ({ unsubscribe() {} }) };
/** An open note, in which nothing changes. */
const editor = {
  store: { readonly$: { value: false }, slots: { blockUpdated: never } },
  selection: { find: () => undefined, slots: { changed: never } },
  std: {
    get: () => ({ viewport: { viewportUpdated: never, sizeUpdated: never } }),
  },
};

const wire = value => JSON.parse(JSON.stringify(value));

/** One chat of a signed-in user, open in an app that is connected. */
async function openChat(t, { host, docId }) {
  setPluginAIHost(host);
  const listeners = new Set();
  const publisher = {
    publish: (_topic, _input, event) => {
      for (const listener of listeners) listener(wire(event));
    },
  };
  const requests = new Map();
  const registry = {
    registerRequest: request => requests.set(request.name, request),
    registerTopic() {},
  };
  const delegated = new DelegatedEditorService(
    publisher,
    { sessionResource: async () => 'workspace' },
    { user: () => ({ doc: () => ({ assert: async () => {} }) }) }
  );
  const provider = new DelegatedEditorRealtimeProvider(
    registry,
    { broadcast() {} },
    {
      getOwnedScope: async () => ({ workspaceId: 'workspace', docId }),
      getInScope: async () => ({ config: { docId } }),
    },
    delegated,
    { sessionResource: async () => 'workspace' },
    { user: () => ({ doc: () => ({ assert: async () => {} }) }) }
  );
  provider.onModuleInit();
  const realtime = {
    async request(op, input) {
      const { handle, input: schema } = requests.get(op);
      return wire(
        await handle({ id: user }, schema.parse(wire(input)), {
          connectionId: 'connection',
        })
      );
    },
    subscribe: () =>
      new Observable(subscriber => {
        const listener = event => subscriber.next(event);
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
  };
  const app = new DelegatedEditorHost({
    realtime,
    workspaceId: 'workspace',
    ...(docId && { docId, host: editor }),
    sessionId: 'session',
    plugins: getPluginAI(),
  });
  await app.start();
  t.after(() => {
    app.dispose();
    setPluginAIHost(undefined);
  });
  const options = { user, session: 'session', workspace: 'workspace' };
  assert(delegated.getLease(options, 'frontend_list_plugin_tools'));
  return {
    frontend_list_plugin_tools: createFrontendPluginTools(delegated, options),
    frontend_invoke_plugin_tool: createFrontendPluginInvocation(
      delegated,
      options
    ),
  };
}

/** Does what the descriptions say, and knows nothing but what it is told. */
async function ask(tools, question) {
  let calls = 0;
  const call = async (name, args) => {
    const { output, isError } = await executeToolCall(
      tools,
      { callId: `call-${++calls}`, name, args },
      { runId: crypto.randomUUID(), toolCallId: `call-${calls}` }
    );
    assert(!isError, JSON.stringify(output));
    assert.equal(output.error, undefined, JSON.stringify(output));
    return output;
  };
  const aboutPlugins = Object.entries(tools).find(([, { description }]) =>
    /asks which plugins they have, or how to do something/.test(description)
  );
  const { tools: actions } = await call(aboutPlugins[0], {});
  const action = actions.find(({ description }) =>
    /asks about plugins, or how to do something/.test(description)
  );
  const { result } = await call('frontend_invoke_plugin_tool', {
    tool_id: action.id,
    revision: action.revision,
    arguments: {},
  });
  if (/what plugins/i.test(question)) {
    return result.plugins.length
      ? result.plugins.map(({ name, state }) => `${name} (${state})`).join(', ')
      : result.note;
  }
  const word = question.match(/(\w+)\?$/)[1];
  const found = result.plugins
    .flatMap(({ name, commands = [] }) =>
      commands.map(command => ({ ...command, name }))
    )
    .find(({ title }) => title.includes(word));
  return `Press ${found.shortcut} or choose "${found.title}" in ${found.where[1]} (${found.name}).`;
}

async function withPlugins(docId) {
  const storage = memory();
  const cards = fixture(dependencyId, {
    name: 'Cards',
    description: 'Learn with cards',
    contributes: {
      commands: [
        {
          id: `${dependencyId}.make`,
          title: 'Make a flashcard',
          keybinding: '$mod+Shift+KeyF',
          editor: { surfaces: ['slash'] },
        },
      ],
    },
  });
  const graph = fixture('org.example.graph', {
    name: 'Graph',
    capabilities: [],
  });
  graph.enabled = false;
  cards.savedApproval = cards.approval;
  storage.setItem(`enabled:${dependencyId}`, cards.approval);
  const host = createHost({ storage });
  host.account = 'account';
  host.aiAccount = 'account';
  host.binding.set(
    {
      id: 'workspace',
      rootYDoc: new Y.Doc(),
      docCollection: {
        docs: new Map(
          docId ? [[docId, { loaded: true, spaceDoc: new Y.Doc() }]] : []
        ),
        slots: { docListUpdated: never },
      },
    },
    docId
  );
  await host.load([cards, graph]);
  await host.start();
  return host;
}

for (const [place, docId] of [
  ['beside a note', 'doc'],
  ['on the page of the chat', undefined],
]) {
  test(`chat ${place} knows the plugins of the user`, async t => {
    const tools = await openChat(t, { host: await withPlugins(docId), docId });
    assert.equal(
      await ask(tools, 'What plugins do I have?'),
      'Cards (on), Graph (off)'
    );
    assert.equal(
      await ask(tools, 'How do I make a flashcard?'),
      'Press Ctrl+Shift+F or choose "Make a flashcard" in the / menu of a note (Cards).'
    );
  });
}

test('one plugin is found by its name, as a person says it', async () => {
  const host = await withPlugins('doc');
  const { describePlugins } = await loadModule('../src/ai-plugins.ts');
  const names = plugin =>
    describePlugins(host, { plugin }).plugins.map(({ name }) => name);
  for (const asked of [
    dependencyId,
    'Cards',
    'cards',
    ' CARDS ',
    'the Cards plugin',
  ]) {
    assert.deepEqual(names(asked), ['Cards'], asked);
  }
  assert.deepEqual(names('Graph'), ['Graph']);
  for (const asked of ['Calendar', 'a', '...', 7]) {
    assert.deepEqual(names(asked), [], asked);
  }
  assert.match(
    describePlugins(host, { plugin: 'Calendar' }).note,
    /no plugin with this name or ID.*names of all/
  );
});

test('chat says it if there are no plugins', async t => {
  const tools = await openChat(t, {});
  assert.match(await ask(tools, 'What plugins do I have?'), /has none here/);
});
