import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createDevice } from './device-fixture.mjs';
import { createHost, fixture, memory } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const root = 'https://plugins.example.test/plugins/';
const id = 'org.example.assistant';
const unavailable = () => new Response(null, { status: 503 });
const timeout = () => {
  throw new DOMException('Timed out', 'TimeoutError');
};
const unreachable = () => {
  throw new TypeError('Failed to fetch');
};

async function install(device, ids = [id]) {
  for (const plugin of ids) {
    device.publish(plugin, '1.0.0');
  }
  const { host } = await device.start();
  for (const plugin of ids) {
    await host.enable(plugin, true);
  }
}

/** An assistant whose session check is the real one, over a scripted server. */
async function assistant(t) {
  const network = { onLine: true };
  let answer = () => Response.json({ user: { id: 'alice' } });
  const { accountStorage, discoverSources } = await loadModule(
    '../src/startup.ts',
    {
      navigator: network,
      localStorage: memory(),
      setTimeout: run => queueMicrotask(run),
      fetch: async () => answer(),
    }
  );
  const { server } = await discoverSources('web', accountStorage(), []);
  const runtime = createHost({
    ai: {
      availability: async () => ({ available: true }),
      async *stream() {
        yield { type: 'text', text: 'Answer' };
        yield { type: 'complete' };
      },
    },
  });
  runtime.account = runtime.aiAccount = 'alice';
  const rootYDoc = new Y.Doc();
  runtime.binding.set(
    {
      id: 'workspace',
      rootYDoc,
      docCollection: {
        docs: new Map(),
        slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
      },
    },
    'doc'
  );
  const source = fixture(
    id,
    { capabilities: ['ai.generate', 'ai.tools'] },
    { activate: ctx => ctx }
  );
  source.checkSession = server.checkInstall;
  await runtime.load([source]);
  await runtime.start();
  const { ai } = await runtime.activate(id);
  const schema = {
    type: 'object',
    properties: {},
    required: [],
    additionalProperties: false,
  };
  ai.registerTool({
    id: 'read',
    description: 'Read',
    kind: 'read',
    inputSchema: schema,
    outputSchema: schema,
    run: () => ({}),
  });
  t.after(() => {
    runtime.entries.get(id).lifetime.dispose();
    runtime.binding.set();
    rootYDoc.destroy();
  });
  const identity = {
    account: 'alice',
    workspaceId: 'workspace',
    docId: 'doc',
    sessionId: 'session',
    clientId: 'client',
    editorStateId: 'editor',
  };
  return {
    ai,
    network,
    answer: next => {
      answer = next;
    },
    invoke() {
      const [tool] = runtime.ai.list(identity);
      return runtime.ai.invoke(
        {
          ...identity,
          signal: new AbortController().signal,
          requestId: crypto.randomUUID(),
          current: () => true,
        },
        tool.id,
        tool.revision,
        {}
      );
    },
  };
}

const signedIn = account => () => Response.json({ user: account });
for (const [name, code, onLine, answer] of [
  ['a device without a network', 'offline', false, unreachable],
  ['a timeout without a network', 'offline', false, timeout],
  ['a slow server', 'timeout', true, timeout],
  ['a failed connection', 'transport', true, unreachable],
  ['a server error', 'transport', true, unavailable],
  [
    'a gateway that gave up',
    'timeout',
    true,
    () => new Response(null, { status: 504 }),
  ],
  ['a login page', 'transport', true, () => new Response('<html>')],
  ['another account', 'permission_denied', true, signedIn({ id: 'bob' })],
  ['a signed-out session', 'permission_denied', true, signedIn(null)],
]) {
  test(`AI reports ${name} as ${code}`, async t => {
    const state = await assistant(t);
    state.network.onLine = onLine;
    state.answer(answer);
    const request = { prompt: 'Draft', context: [] };
    assert.deepEqual(await state.ai.availability(), {
      available: false,
      reason: code,
    });
    await assert.rejects(state.ai.generate(request), { name: 'AIError', code });
    await assert.rejects(state.invoke(), { name: 'AIError', code });
    state.network.onLine = true;
    state.answer(() => Response.json({ user: { id: 'alice' } }));
    assert.equal(await state.ai.generate(request), 'Answer');
    assert.deepEqual(await state.invoke(), {});
  });
}

test('session failures carry a code that tells a retry from a changed account', async () => {
  const { assertSession, readSession } = await loadModule('../src/session.ts');
  const session = reason => ({ kind: 'unreachable', reason });
  for (const reason of ['offline', 'timeout', 'unavailable']) {
    assert.throws(() => assertSession(session(reason), 'alice'), {
      name: 'PluginError',
      code: reason,
    });
  }
  assert.throws(() => assertSession({ kind: 'anonymous' }, 'alice'), {
    code: 'stale',
  });
  assertSession({ kind: 'anonymous' }, 'local');
  assert.equal(typeof readSession, 'function');
});

for (const [name, failure] of Object.entries({
  unavailable,
  timeout,
  unreachable,
})) {
  test(`one failed session lookup keeps every plugin (${name})`, async () => {
    const device = createDevice(root);
    await install(device);
    // Fail each lookup of a normal start in turn, but never two in a row.
    for (let failing = 1; failing <= 4; failing++) {
      const first = device.sessions;
      device.session = () =>
        device.sessions - first === failing ? failure() : undefined;
      const { host, errors } = await device.start();
      assert.deepEqual(errors, []);
      assert.equal(host.entries.get(id).status, 'configured');
    }
  });
}

test('a server that fails after discovery neither drops plugins nor adds strikes', async () => {
  const device = createDevice(root);
  await install(device);
  for (let start = 0; start < 4; start++) {
    const first = device.sessions;
    device.session = () =>
      device.sessions - first > 1 ? unavailable() : undefined;
    const { host } = await device.start();
    assert.equal(host.entries.get(id).status, 'configured');
    assert.equal(host.entries.get(id).failures, 0);
  }
});

test('an unreachable server defers loading, says why and adds no strikes', async () => {
  const device = createDevice(root);
  await install(device);
  device.session = unavailable;
  for (let start = 0; start < 3; start++) {
    const { host, errors } = await device.start();
    assert.equal(host.entries.size, 0);
    assert.match(errors[0], /session unavailable .*could not be reached/);
  }
  device.session = null;
  const { host } = await device.start();
  assert.equal(host.entries.get(id).status, 'configured');
  assert.equal(host.entries.get(id).failures, 0);
});

test('a real account change still blocks imports, without blaming the plugins', async () => {
  const dependent = 'org.example.dependent';
  const device = createDevice(root);
  await install(device, [id, dependent]);
  const stored = plugin =>
    device.globals.localStorage.getItem(
      `extensions:alice:plugin:${plugin}:failures`
    );
  for (let start = 0; start < 3; start++) {
    const first = device.sessions;
    device.session = () =>
      device.sessions - first > 2
        ? Response.json({ user: { id: 'bob' } })
        : undefined;
    const { host } = await device.start();
    for (const plugin of [id, dependent]) {
      const entry = host.entries.get(plugin);
      assert.equal(entry.status, 'failed');
      assert.match(entry.reason, /Session changed/);
      assert.equal(entry.plugin, undefined);
      assert.equal(Number(stored(plugin)), 0);
    }
  }
  device.session = null;
  const { host } = await device.start();
  assert.equal(host.entries.get(id).status, 'configured');
});

test('the number of session lookups does not grow with the number of plugins', async () => {
  const count = async size => {
    const device = createDevice(root);
    const ids = Array.from({ length: size }, (_, i) => `org.example.p${i}`);
    await install(device, ids);
    const before = device.sessions;
    const { host } = await device.start();
    assert(
      ids.every(plugin => host.entries.get(plugin).status === 'configured')
    );
    return device.sessions - before;
  };
  assert.equal(await count(7), await count(1));
  assert.equal(await count(7), 3);
});
