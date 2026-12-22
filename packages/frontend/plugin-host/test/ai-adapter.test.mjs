import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadModule } from './load-module.mjs';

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
  const events = new EventTarget();
  const network = { onLine: true };
  const changes = new Set();
  const account = value({ id: 'account' });
  const enabled = value(true);
  const calls = [];
  const requests = [];
  const state = {
    workspaceId: 'workspace',
    capabilities: { generation: 1 },
    ready: true,
    routes: [{ id: 'chosen', available: true }],
    preferred: 'chosen',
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
          return new Response(JSON.stringify(state.capabilities));
        },
      },
    ],
    [GraphQLService, { gql }],
    [AIModelService, { getModel: () => state.preferred }],
  ]);
  const workspace = {
    id: 'workspace',
    scope: { get: key => services.get(key) },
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
      [core + 'modules/cloud/services/fetch']: { FetchService },
      [core + 'modules/cloud/services/graphql']: { GraphQLService },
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
