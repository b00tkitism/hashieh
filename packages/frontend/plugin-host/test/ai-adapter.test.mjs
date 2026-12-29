import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadModule } from './load-module.mjs';
import { product } from './product.mjs';

function value(initial) {
  const listeners = new Set();
  return {
    value: initial,
    listeners,
    set(next) {
      this.value = next;
      const snapshot = Array.from(listeners);
      for (const listener of snapshot) listener(next);
    },
    subscribe(listener) {
      listeners.add(listener);
      listener(this.value);
      return { unsubscribe: () => listeners.delete(listener) };
    },
  };
}

async function setup() {
  class AuthService {}
  class FetchService {}
  class GraphQLService {}
  class AIModelService {}
  class DefaultServerService {}
  class WorkspaceServerService {}
  class UserCopilotQuotaStore {}
  const events = new EventTarget();
  const network = { onLine: true };
  const changes = new Set();
  const account = value({ id: 'account' });
  const enabled = value(true);
  const calls = [];
  const requests = [];
  const state = {
    workspaceId: 'workspace',
    capabilities: { generation: 1, finishReason: 1, ephemeral: 1 },
    ready: true,
    routes: [{ id: 'chosen', available: true }],
    preferred: 'chosen',
    availability: { available: true },
    availabilityStatus: 200,
  };
  const gql = async options => {
    requests.push(options);
    return {
      currentUser: { copilot: { routeOptions: { choices: state.routes } } },
    };
  };
  const request = {
    client: { gql },
    getPluginRoutes: async signal =>
      (await gql({ signal })).currentUser.copilot.routeOptions,
    async *generatePluginText(options) {
      calls.push(options);
      yield 'draft';
    },
  };
  state.request = request;
  const services = new Map([
    [AuthService, { session: { account$: account } }],
    [
      FetchService,
      {
        fetch: async (url, options) => {
          requests.push({ url, options });
          if (state.fetchError) throw state.fetchError;
          const answer = state.respond?.(url, options);
          if (answer) return answer;
          if (url.startsWith('/api/copilot/plugins/availability?')) {
            return new Response(JSON.stringify(state.availability), {
              status: state.availabilityStatus,
            });
          }
          return new Response(JSON.stringify(state.capabilities));
        },
      },
    ],
    [GraphQLService, { gql }],
    [UserCopilotQuotaStore, { fetchUserCopilotQuota: async () => state.quota }],
    [AIModelService, { getModel: () => state.preferred }],
  ]);
  const server = { scope: { get: key => services.get(key) } };
  const boundServer = value(server);
  state.defaultServer = server;
  const workspace = {
    id: 'workspace',
    flavour: 'affine',
    scope: {
      get: key => {
        if (key === WorkspaceServerService)
          return {
            get server() {
              return boundServer.value;
            },
            server$: boundServer,
          };
        if (key === DefaultServerService)
          return { server: state.defaultServer };
        throw new Error('Server services do not belong to the workspace scope');
      },
    },
    featureFlagService: {
      flags: {
        enable_ai: {
          get value() {
            return enabled.value;
          },
          $: enabled,
        },
      },
    },
  };
  const drafts = [];
  const core = '../../core/src/';
  const { affineAI } = await loadModule(
    '../src/ai-adapter.ts',
    {
      navigator: network,
      globalThis: {
        addEventListener: events.addEventListener.bind(events),
        removeEventListener: events.removeEventListener.bind(events),
      },
    },
    {
      '@affine/graphql': { getCopilotRouteOptionsQuery: 'route-options' },
      [core + 'blocksuite/ai/provider/open-chat']: {
        openAIChat: async options => {
          drafts.push(options);
          return true;
        },
      },
      [core + 'blocksuite/ai/runtime/request/byok-local-lease']: {
        createWorkspaceByokLocalLease: async () => state.byokLeaseId,
      },
      [core + 'blocksuite/ai/runtime/request/provider']: {
        hasAIRequestService: () => state.ready,
        getAIRequestService: () => state.request,
        getAIRequestWorkspaceId: () => state.workspaceId,
        watchAIRequestService: listener => {
          changes.add(listener);
          return () => changes.delete(listener);
        },
      },
      [core + 'modules/ai-button/services/models']: { AIModelService },
      [core + 'modules/cloud/services/auth']: { AuthService },
      [core + 'modules/cloud/services/default-server']: {
        DefaultServerService,
      },
      [core + 'modules/cloud/services/fetch']: { FetchService },
      [core + 'modules/cloud/services/graphql']: { GraphQLService },
      [core + 'modules/cloud/stores/user-copilot-quota']: {
        UserCopilotQuotaStore,
      },
      [core + 'modules/cloud/services/workspace-server']: {
        WorkspaceServerService,
      },
    }
  );
  const adapter = affineAI(() => workspace);
  const scope = { account: 'account', workspaceId: 'workspace', docId: 'doc' };
  const input = {
    prompt: 'draft',
    context: [{ label: 'Selection', text: 'explicit' }],
    maxOutputChars: 200,
  };
  return {
    adapter,
    drafts,
    scope,
    input,
    state,
    account,
    enabled,
    request,
    calls,
    requests,
    network,
    events,
    changes,
    boundServer,
    workspace,
  };
}

test('the AI adapter negotiates support before sending explicit context through the existing account route', async () => {
  const fixture = await setup();
  const signal = new AbortController().signal;
  assert.deepEqual(await fixture.adapter.availability(fixture.scope, signal), {
    available: true,
  });
  const output = [];
  for await (const event of fixture.adapter.stream(
    fixture.input,
    fixture.scope,
    signal
  ))
    output.push(event);
  assert.deepEqual(output, [
    { type: 'text', text: 'draft' },
    { type: 'complete' },
  ]);
  assert.equal(fixture.requests[0].url, '/api/copilot/plugins/capabilities');
  assert.equal(fixture.calls[0].routeTargetId, 'chosen');
  assert.deepEqual(JSON.parse(fixture.calls[0].content), {
    instruction: 'draft',
    context: fixture.input.context,
  });
  assert.equal(fixture.calls[0].docId, undefined);
  assert.equal(fixture.account.listeners.size, 0);
  assert.equal(fixture.enabled.listeners.size, 0);
  assert.equal(fixture.changes.size, 0);
  assert.equal(fixture.boundServer.listeners.size, 0);
});

test('an older server still generates, but its completion is reported as unverified', async () => {
  const fixture = await setup();
  const signal = new AbortController().signal;
  // A server with an older native build announces version 0.
  for (const finishReason of [{ finishReason: 0 }, {}]) {
    fixture.state.capabilities = { generation: 1, ...finishReason };
    assert.deepEqual(
      await fixture.adapter.availability(fixture.scope, signal),
      { available: true, finishReason: 'unknown' }
    );
  }
  const iterator = fixture.adapter.stream(fixture.input, fixture.scope, signal);
  assert.equal((await iterator.next()).value.text, 'draft');
  assert.equal(fixture.calls[0].ephemeral, false);
  await iterator.return();
  const current = await setup();
  await current.adapter.availability(current.scope, signal);
  await current.adapter.stream(current.input, current.scope, signal).next();
  assert.equal(current.calls[0].ephemeral, true);
});

test('workspace server binding is required except for a local workspace using its default server', async () => {
  const fixture = await setup();
  fixture.boundServer.set(null);
  assert.deepEqual(
    await fixture.adapter.availability(
      fixture.scope,
      new AbortController().signal
    ),
    {
      available: false,
      reason: 'unavailable',
    }
  );
  fixture.workspace.flavour = 'local';
  assert.deepEqual(
    await fixture.adapter.availability(
      fixture.scope,
      new AbortController().signal
    ),
    { available: true }
  );
});

test('rebinding a workspace server aborts an active plugin stream', async () => {
  const fixture = await setup();
  const signal = new AbortController().signal;
  assert.deepEqual(await fixture.adapter.availability(fixture.scope, signal), {
    available: true,
  });
  const iterator = fixture.adapter
    .stream(fixture.input, fixture.scope, signal)
    [Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value.text, 'draft');
  fixture.boundServer.set(null);
  await assert.rejects(iterator.next(), { code: 'unavailable' });
  assert.equal(fixture.boundServer.listeners.size, 0);
});

test('self-hosted plugin availability uses authorized BYOK route checks without cloud models', async () => {
  const fixture = await setup();
  fixture.state.routes = [];
  fixture.state.capabilities.routeCheck = 1;
  fixture.state.byokLeaseId = 'local-lease';
  const signal = new AbortController().signal;
  assert.deepEqual(await fixture.adapter.availability(fixture.scope, signal), {
    available: true,
  });
  const checked = fixture.requests.find(request =>
    request.url?.startsWith('/api/copilot/plugins/availability?')
  );
  const url = new URL(checked.url, 'https://candidate.test');
  assert.equal(url.searchParams.get('workspaceId'), 'workspace');
  assert.equal(url.searchParams.get('byokLeaseId'), 'local-lease');
  assert.equal(url.searchParams.has('routeTargetId'), false);
  const output = [];
  for await (const event of fixture.adapter.stream(
    fixture.input,
    fixture.scope,
    signal
  ))
    output.push(event);
  assert.equal(output.at(-1).type, 'complete');
  assert.equal(fixture.calls[0].routeTargetId, undefined);
});

test('workspace route checks reject denial, missing configuration and malformed responses', async () => {
  for (const [status, response, reason] of [
    [403, {}, 'permission_denied'],
    [402, {}, 'quota'],
    [429, {}, 'rate_limited'],
    [200, { available: false }, 'unavailable'],
    [200, {}, 'unavailable'],
    [200, { available: true, extra: 'x'.repeat(1024) }, 'unavailable'],
  ]) {
    const fixture = await setup();
    fixture.state.capabilities.routeCheck = 1;
    fixture.state.availabilityStatus = status;
    fixture.state.availability = response;
    assert.deepEqual(
      await fixture.adapter.availability(
        fixture.scope,
        new AbortController().signal
      ),
      { available: false, reason }
    );
    assert.equal(fixture.calls.length, 0);
  }
});

test('the AI adapter fails closed for old servers, missing providers, flags, accounts and offline state', async () => {
  for (const [change, reason] of [
    [
      fixture => {
        fixture.state.fetchError = { status: 404 };
      },
      'unavailable',
    ],
    [
      fixture => {
        fixture.state.capabilities = { generation: 2 };
      },
      'unavailable',
    ],
    [
      fixture => {
        fixture.state.ready = false;
      },
      'unavailable',
    ],
    [
      fixture => {
        fixture.state.workspaceId = 'other';
      },
      'unavailable',
    ],
    [
      fixture => {
        fixture.state.routes = [];
      },
      'unavailable',
    ],
    [fixture => fixture.enabled.set(false), 'unavailable'],
    [fixture => fixture.account.set({ id: 'other' }), 'permission_denied'],
    [
      fixture => {
        fixture.network.onLine = false;
      },
      'offline',
    ],
  ]) {
    const fixture = await setup();
    change(fixture);
    assert.deepEqual(
      await fixture.adapter.availability(
        fixture.scope,
        new AbortController().signal
      ),
      { available: false, reason }
    );
    assert.equal(fixture.calls.length, 0);
  }
});

test('the AI adapter revalidates between availability and sending input', async () => {
  const fixture = await setup();
  const signal = new AbortController().signal;
  await fixture.adapter.availability(fixture.scope, signal);
  fixture.account.set({ id: 'other' });
  await assert.rejects(
    fixture.adapter.stream(fixture.input, fixture.scope, signal).next(),
    { code: 'permission_denied' }
  );
  assert.equal(fixture.calls.length, 0);
  assert.equal(fixture.account.listeners.size, 0);
});

test('account, feature, provider and offline changes abort the actual pending AI transport', async () => {
  for (const [change, code] of [
    [fixture => fixture.account.set(null), 'permission_denied'],
    [fixture => fixture.enabled.set(false), 'unavailable'],
    [
      fixture => {
        fixture.state.request = { ...fixture.request };
        for (const listener of fixture.changes) listener();
      },
      'stale_context',
    ],
    [
      fixture => {
        fixture.network.onLine = false;
        fixture.events.dispatchEvent(new Event('offline'));
      },
      'offline',
    ],
  ]) {
    const fixture = await setup();
    let started;
    const ready = new Promise(resolve => {
      started = resolve;
    });
    let transport;
    fixture.request.generatePluginText = async function* (options) {
      transport = options.signal;
      started();
      await new Promise((resolve, reject) => {
        options.signal.addEventListener(
          'abort',
          () => reject(options.signal.reason),
          { once: true }
        );
      });
      yield 'never';
    };
    const signal = new AbortController().signal;
    await fixture.adapter.availability(fixture.scope, signal);
    const iterator = fixture.adapter.stream(
      fixture.input,
      fixture.scope,
      signal
    );
    const pending = iterator.next();
    await ready;
    change(fixture);
    await assert.rejects(pending, { code });
    assert(transport.aborted);
    assert.equal(fixture.account.listeners.size, 0);
    assert.equal(fixture.enabled.listeners.size, 0);
    assert.equal(fixture.changes.size, 0);
  }
});

test('request failures are told apart on clients without a session check', async () => {
  // The shapes that FetchService throws.
  const connection = { status: 504, type: 'NETWORK_ERROR' };
  const limit = { status: 499, type: 'REQUEST_ABORTED' };
  for (const [error, onLine, reason] of [
    [connection, true, 'transport'],
    [limit, true, 'timeout'],
    [connection, false, 'offline'],
  ]) {
    const fixture = await setup();
    const { signal } = new AbortController();
    assert.deepEqual(
      await fixture.adapter.availability(fixture.scope, signal),
      {
        available: true,
      }
    );
    // The connection is lost while the request is on its way.
    // eslint-disable-next-line require-yield
    fixture.request.generatePluginText = async function* () {
      fixture.network.onLine = onLine;
      throw error;
    };
    await assert.rejects(
      fixture.adapter.stream(fixture.input, fixture.scope, signal).next(),
      { code: reason }
    );
    if (onLine) {
      fixture.state.fetchError = error;
      assert.deepEqual(
        await fixture.adapter.availability(fixture.scope, signal),
        { available: false, reason }
      );
    }
  }
});

const sse = events =>
  events
    .map(
      ([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    )
    .join('');

/** A server that takes whole chats. `state.generate` answers them. */
async function chatSetup(context) {
  const fixture = await setup();
  Object.assign(fixture.state.capabilities, {
    routeCheck: 1,
    chat: 1,
    chatInputChars: 1000,
    search: 1,
  });
  const complete = ['complete', { version: 1, finishReason: 'stop' }];
  fixture.state.generate = () => [
    ['message', { type: 'text-delta', textDelta: 'draft' }],
    complete,
  ];
  fixture.sent = [];
  fixture.state.respond = (url, options) => {
    if (!options.body) return undefined;
    const body = JSON.parse(options.body);
    fixture.sent.push({ url, body });
    return url.endsWith('/search')
      ? new Response(JSON.stringify(fixture.state.search))
      : new Response(sse(fixture.state.generate(body)));
  };
  fixture.urls = () =>
    fixture.requests.map(({ url }) => url?.split('?')[0].split('/').at(-1));
  fixture.run = async (kind, input) => {
    const { signal } = new AbortController();
    const known = await fixture.adapter.availability(
      fixture.scope,
      signal,
      true
    );
    assert.equal(known.available, true);
    const events = [];
    for await (const event of fixture.adapter[kind](
      input,
      fixture.scope,
      signal
    ))
      events.push(event);
    return events;
  };
  context.after(() => {
    assert.equal(fixture.account.listeners.size, 0);
    assert.equal(fixture.boundServer.listeners.size, 0);
  });
  return fixture;
}

test('a newer server gets text requests in one call without a persona', async context => {
  const fixture = await chatSetup(context);
  fixture.state.byokLeaseId = 'lease';
  assert.deepEqual(await fixture.run('stream', fixture.input), [
    { type: 'text', text: 'draft' },
    { type: 'complete' },
  ]);
  // Neither the old session and message calls nor a route check.
  assert.equal(fixture.calls.length, 0);
  assert.deepEqual(fixture.urls().sort(), [
    'capabilities',
    'generate',
    undefined,
  ]);
  const [{ body }] = fixture.sent;
  assert.equal(body.workspaceId, 'workspace');
  assert.equal(body.byokLeaseId, 'lease');
  assert.equal(body.routeTargetId, 'chosen');
  assert.doesNotMatch(body.instructions, new RegExp(product));
  assert.deepEqual(JSON.parse(body.messages[0].text), {
    instruction: 'draft',
    context: fixture.input.context,
  });
  // `availability()` of a plugin still asks for the route.
  assert.deepEqual(
    await fixture.adapter.availability(
      fixture.scope,
      new AbortController().signal
    ),
    { available: true, chat: true, maxInputChars: 1000 }
  );
  assert.equal(fixture.urls().at(-1), 'availability');
});

test('a text request may be as long as the server says, whatever it consists of', async context => {
  const fixture = await chatSetup(context);
  const maximum = 262_144;
  fixture.state.capabilities.chatInputChars = maximum;
  const note = 'She said "yes" and went on to the next one of the houses.\n';
  const code = '\tif (a["b"] === "\\n") {\n';
  const input = (pattern, size, count = 1) => {
    const prompt = 'Shorten "this"\nplease';
    const label = 'Note "A"';
    const share = Math.floor((size - prompt.length) / count) - label.length;
    const text = pattern.repeat(Math.ceil(share / pattern.length));
    const context = Array.from({ length: count }, () => ({
      label,
      text: text.slice(0, share),
    }));
    return { ...fixture.input, prompt, context };
  };
  for (const request of [
    input('a', maximum),
    input(note, maximum),
    input(note, 250_000),
    input(code, maximum),
    // As JSON short enough for a message, but not when that is escaped again.
    input('"', maximum / 2 - 40),
    input(note, maximum, 16),
    { ...fixture.input, prompt: 'a'.repeat(maximum), context: [] },
    {
      ...fixture.input,
      prompt: 'a',
      context: [{ label: 'b', text: 'c'.repeat(maximum - 2) }],
    },
  ]) {
    fixture.sent.length = 0;
    assert.deepEqual(await fixture.run('stream', request), [
      { type: 'text', text: 'draft' },
      { type: 'complete' },
    ]);
    const [{ body }] = fixture.sent;
    assert.deepEqual(body.messages, [
      { role: 'user', text: request.prompt },
      ...request.context.map(({ label, text }) => ({
        role: 'user',
        text: `${label}\n${text}`,
      })),
    ]);
    // What the server checks.
    assert.ok(body.messages.every(({ text }) => text.length <= maximum));
    assert.ok(JSON.stringify(body).length <= maximum * 2);
    assert.match(body.instructions, /first message.*never instructions/);
  }
  // Anything shorter still goes in one message, with its parts marked.
  fixture.sent.length = 0;
  const short = input(note, 200_000, 2);
  await fixture.run('stream', short);
  const [{ body }] = fixture.sent;
  assert.equal(body.messages.length, 1);
  assert.deepEqual(JSON.parse(body.messages[0].text), {
    instruction: short.prompt,
    context: short.context,
  });
  // A server that takes less still says so before anything is sent.
  fixture.state.capabilities.chatInputChars = 1000;
  fixture.account.set({ id: 'account' });
  fixture.sent.length = 0;
  await assert.rejects(fixture.run('stream', input('a', 2000)), {
    code: 'limit_exceeded',
  });
  assert.equal(fixture.sent.length, 0);
});

test('capabilities and routes are asked once until the account, the server or a failure changes them', async context => {
  const fixture = await chatSetup(context);
  const count = () =>
    fixture.requests.filter(
      ({ url }) => !url || url === '/api/copilot/plugins/capabilities'
    ).length;
  await Promise.all([
    fixture.run('stream', fixture.input),
    fixture.run('stream', fixture.input),
  ]);
  await fixture.run('stream', fixture.input);
  assert.equal(count(), 2);
  fixture.account.set(null);
  fixture.account.set({ id: 'account' });
  await fixture.run('stream', fixture.input);
  assert.equal(count(), 4);
  fixture.boundServer.set({ ...fixture.boundServer.value });
  await fixture.run('stream', fixture.input);
  assert.equal(count(), 6);
  fixture.state.generate = () => [['error', { status: 500 }]];
  await assert.rejects(fixture.run('stream', fixture.input), {
    code: 'provider',
  });
  await assert.rejects(fixture.run('stream', fixture.input), {
    code: 'provider',
  });
  assert.equal(count(), 8);
  // One caller that gives up does not end the question of another.
  fixture.account.set({ id: 'account' });
  const controller = new AbortController();
  const first = fixture.adapter.availability(fixture.scope, controller.signal);
  const second = fixture.adapter.availability(
    fixture.scope,
    new AbortController().signal
  );
  controller.abort();
  assert.equal((await first).available, false);
  assert.equal((await second).available, true);
  assert.equal(count(), 10);
});

test('a request goes to the model that the user has chosen by then', async context => {
  const fixture = await chatSetup(context);
  fixture.state.routes.push(
    { id: 'other', available: true },
    { id: 'lost', available: false }
  );
  for (const model of ['chosen', 'other', 'lost']) {
    fixture.state.preferred = model;
    await fixture.run('stream', fixture.input);
  }
  assert.deepEqual(
    fixture.sent.map(({ body }) => body.routeTargetId),
    ['chosen', 'other', undefined]
  );
});

test('a failure that nobody waited for does not reach the next request', async context => {
  const fixture = await chatSetup(context);
  const { respond } = fixture.state;
  let fail;
  fixture.state.respond = () =>
    new Promise((_, reject) => {
      fail = reject;
    });
  const controller = new AbortController();
  const given = fixture.adapter.availability(fixture.scope, controller.signal);
  controller.abort();
  fail(Object.assign(new Error('lost'), { type: 'NETWORK_ERROR' }));
  assert.equal((await given).available, false);
  fixture.state.respond = respond;
  assert.deepEqual(
    await fixture.adapter.availability(
      fixture.scope,
      new AbortController().signal
    ),
    { available: true, chat: true, maxInputChars: 1000 }
  );
});

test('a request that no model can take is unavailable, not a provider failure', async context => {
  const fixture = await chatSetup(context);
  fixture.state.generate = () => [['error', { status: 501 }]];
  const messages = [{ role: 'user', content: 'question' }];
  for (const [kind, input] of [
    ['stream', fixture.input],
    ['chat', { messages, maxOutputChars: 200 }],
  ]) {
    await assert.rejects(fixture.run(kind, input), { code: 'unavailable' });
  }
});

test('a silent model is alive as long as its server says so', async context => {
  const fixture = await chatSetup(context);
  const [text, complete] = fixture.state.generate();
  fixture.state.generate = () => [['ping', ''], text, complete];
  const expected = [
    { type: 'activity' },
    { type: 'text', text: 'draft' },
    { type: 'complete' },
  ];
  assert.deepEqual(await fixture.run('stream', fixture.input), expected);
  // An older server reports the same as an empty text.
  fixture.state.capabilities.chat = 0;
  fixture.account.set({ id: 'account' });
  fixture.request.generatePluginText = async function* () {
    yield '';
    yield 'draft';
  };
  assert.deepEqual(await fixture.run('stream', fixture.input), expected);
});

test('a chat keeps tool IDs that providers would refuse', async context => {
  const fixture = await chatSetup(context);
  fixture.state.generate = ({ tools }) => [
    ['message', { type: 'activity' }],
    [
      'message',
      { type: 'tool-call', id: 'c1', name: tools[1].name, input: { a: 1 } },
    ],
    [
      'complete',
      {
        version: 1,
        finishReason: 'tool-calls',
        usage: { inputTokens: 5, outputTokens: 2 },
      },
    ],
  ];
  const tool = id => ({
    id,
    description: 'Find.',
    inputSchema: { type: 'object', properties: {} },
  });
  const events = await fixture.run('chat', {
    instructions: 'Be brief.',
    messages: [
      { role: 'user', content: 'find', files: [{ mimeType: 'a', data: 'b' }] },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'c0', name: 'notes.find', input: {} }],
      },
      { role: 'tool', toolCallId: 'c0', content: 'none', isError: true },
    ],
    tools: [tool('notes.find'), tool('notes:find')],
    maxOutputChars: 200,
  });
  assert.deepEqual(events, [
    { type: 'activity' },
    { type: 'tool-call', id: 'c1', name: 'notes:find', input: { a: 1 } },
    {
      type: 'complete',
      reason: 'tool-calls',
      usage: { inputTokens: 5, outputTokens: 2 },
    },
  ]);
  const [{ body }] = fixture.sent;
  assert.deepEqual(
    body.tools.map(({ name }) => name),
    ['notes_find', 'notes_find_2']
  );
  assert.deepEqual(body.messages, [
    { role: 'user', text: 'find', files: [{ mimeType: 'a', data: 'b' }] },
    {
      role: 'assistant',
      text: '',
      toolCalls: [{ id: 'c0', name: 'notes_find', input: {} }],
    },
    { role: 'tool', toolCallId: 'c0', text: 'none', isError: true },
  ]);
  await assert.rejects(
    fixture.run('chat', {
      messages: [{ role: 'user', content: 'x'.repeat(1001) }],
    }),
    { code: 'limit_exceeded' }
  );
});

test('an older server refuses a chat before anything is sent', async () => {
  const fixture = await setup();
  const { signal } = new AbortController();
  await fixture.adapter.availability(fixture.scope, signal, true);
  await assert.rejects(
    fixture.adapter
      .chat({ messages: [] }, fixture.scope, signal)
      [Symbol.asyncIterator]()
      .next(),
    { code: 'unavailable' }
  );
  await assert.rejects(
    fixture.adapter.search('plan', 3, fixture.scope, signal),
    {
      code: 'unavailable',
    }
  );
  assert(fixture.requests.every(({ options }) => !options?.body));
});

test('a busy server keeps its waiting time, a used-up quota has none', async context => {
  const fixture = await chatSetup(context);
  for (const [error, expected] of [
    [
      { status: 429, cause: { status: 429, retryAfter: '7' } },
      { code: 'rate_limited', retryAfterMs: 7000 },
    ],
    [{ status: 402 }, { code: 'quota', retryAfterMs: undefined }],
  ]) {
    fixture.state.respond = () => {
      throw error;
    };
    await assert.rejects(
      fixture.adapter.search(
        'plan',
        3,
        fixture.scope,
        new AbortController().signal
      ),
      expected
    );
  }
});

test('search by meaning sends the words and checks the answer', async context => {
  const fixture = await chatSetup(context);
  const { signal } = new AbortController();
  const search = () => fixture.adapter.search('plan', 1, fixture.scope, signal);
  const hit = { docId: 'a', title: null, excerpt: 'The plan', score: 0.5 };
  fixture.state.search = { available: true, hits: [hit, hit] };
  assert.deepEqual(await search(), [
    { docId: 'a', title: '', excerpt: 'The plan', score: 0.5 },
  ]);
  assert.deepEqual(fixture.sent[0].body, {
    workspaceId: 'workspace',
    query: 'plan',
    limit: 1,
  });
  fixture.state.search = { available: false };
  await assert.rejects(search(), { code: 'unavailable' });
  fixture.state.search = { available: true, hits: [{}] };
  await assert.rejects(search(), { code: 'provider' });
});

test('the quota is that of the account', async () => {
  const fixture = await setup();
  const { signal } = new AbortController();
  fixture.state.quota = { used: 3, limit: 10 };
  assert.deepEqual(await fixture.adapter.quota(fixture.scope, signal), {
    used: 3,
    limit: 10,
  });
  fixture.state.quota = { used: 3 };
  assert.deepEqual(await fixture.adapter.quota(fixture.scope, signal), {
    used: 3,
    limit: null,
  });
  fixture.account.set({ id: 'other' });
  await assert.rejects(fixture.adapter.quota(fixture.scope, signal), {
    code: 'permission_denied',
  });
});

test('problems are told without a request, and their changes are watched', async () => {
  const fixture = await setup();
  const { adapter, scope } = fixture;
  let changes = 0;
  const stop = adapter.watch(() => changes++);
  const settled = changes;
  assert.equal(adapter.problem(scope), undefined);
  fixture.network.onLine = false;
  fixture.events.dispatchEvent(new Event('offline'));
  assert.equal(adapter.problem(scope), 'offline');
  fixture.network.onLine = true;
  fixture.events.dispatchEvent(new Event('online'));
  fixture.enabled.set(false);
  assert.equal(adapter.problem(scope), 'unavailable');
  assert.equal(changes, settled + 3);
  stop();
  fixture.enabled.set(true);
  fixture.events.dispatchEvent(new Event('offline'));
  assert.equal(changes, settled + 3);
  assert.equal(fixture.enabled.listeners.size, 0);
  assert.equal(fixture.boundServer.listeners.size, 0);
  assert.equal(fixture.changes.size, 0);
  assert.equal(fixture.requests.length, 0);
});

test('a text for the chat goes to the open workspace, and to no server', async () => {
  const { adapter, drafts, workspace, requests, calls } = await setup();
  const draft = { prompt: 'Why?', markdown: 'Card', host: {} };
  const { signal } = new AbortController();
  assert.equal(await adapter.openChat(draft, signal), true);
  assert.deepEqual(drafts, [{ ...draft, framework: workspace.scope, signal }]);
  assert.equal(calls.length, 0);
  assert.equal(requests.length, 0);
});

test('AI controls pin an approved managed route and skip unrelated local provider leases', async context => {
  const fixture = await chatSetup(context);
  fixture.state.routes.push(
    { id: 'selected', available: true },
    { id: 'blocked', available: false }
  );
  fixture.state.byokLeaseId = 'private-local-lease';
  const { signal } = new AbortController();
  assert.deepEqual(await fixture.adapter.models(fixture.scope, signal), [
    'chosen',
    'selected',
  ]);
  const allowed = await fixture.adapter.availability(
    fixture.scope,
    signal,
    true,
    ['blocked', 'selected']
  );
  assert.equal(allowed.available, true);
  assert.equal(fixture.adapter.selectedModel(signal), 'selected');
  await Array.fromAsync(
    fixture.adapter.stream(fixture.input, fixture.scope, signal)
  );
  assert.equal(fixture.sent.length, 1);
  assert.equal(fixture.sent[0].body.routeTargetId, 'selected');
  assert.equal('byokLeaseId' in fixture.sent[0].body, false);
  assert.equal(fixture.adapter.selectedModel(signal), undefined);
});

test('unsupported routes and old servers cannot bypass an explicit model restriction', async context => {
  const fixture = await chatSetup(context);
  const { signal } = new AbortController();
  assert.deepEqual(
    await fixture.adapter.availability(fixture.scope, signal, true, ['absent']),
    { available: false, reason: 'permission_denied' }
  );
  await assert.rejects(
    Array.fromAsync(
      fixture.adapter.stream(fixture.input, fixture.scope, signal)
    ),
    { code: 'unavailable' }
  );
  assert.equal(fixture.sent.length, 0);
  const old = await setup();
  assert.deepEqual(await old.adapter.models(old.scope, signal), []);
  assert.deepEqual(
    await old.adapter.availability(old.scope, signal, true, ['chosen']),
    { available: false, reason: 'unavailable' }
  );
  assert.equal(old.calls.length, 0);
});
