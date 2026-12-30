import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHost, fixture, id } from './host-fixture.mjs';
import { Y as Yjs } from './load-module.mjs';

async function setup(context) {
  const runtime = createHost();
  const document = new Yjs.Doc();
  const workspace = {
    id: 'workspace',
    rootYDoc: new Yjs.Doc(),
    docCollection: {
      docs: new Map([['doc', { loaded: true, spaceDoc: document }]]),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
  };
  runtime.binding.set(workspace, 'doc');
  await runtime.load([fixture(id, {}, { activate: plugin => plugin })]);
  await runtime.start();
  const plugin = await runtime.activate(id);
  context.after(() => {
    runtime.entries.get(id).lifetime.dispose();
    runtime.binding.set();
    document.destroy();
    workspace.rootYDoc.destroy();
  });
  return { runtime, workspace, plugin };
}

test('document read checks fail closed and requery permissions on every use', async context => {
  const { runtime, workspace, plugin } = await setup(context);
  const current = plugin.workspaces.current;
  assert.equal(await plugin.docs.canRead(current, 'doc'), false);
  let allowed = true;
  let calls = 0;
  runtime.binding.docReadPermission = async (bound, docId) => {
    assert.equal(bound, workspace);
    assert.equal(docId, 'doc');
    calls++;
    return allowed;
  };
  assert.equal(await plugin.docs.canRead(current, 'missing'), false);
  assert.equal(calls, 0);
  assert.equal(await plugin.docs.canRead(current, 'doc'), true);
  allowed = false;
  assert.equal(await plugin.docs.canRead(current, 'doc'), false);
  assert.equal(calls, 2);
  runtime.binding.docReadPermission = async () => {
    throw new Error('Private provider error');
  };
  assert.equal(await plugin.docs.canRead(current, 'doc'), false);
});

for (const change of ['signal', 'workspace', 'disposal', 'document']) {
  test(`pending document read permission cannot outlive ${change}`, async context => {
    const { runtime, workspace, plugin } = await setup(context);
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    const controller = new AbortController();
    runtime.binding.docReadPermission = () => {
      started.resolve();
      return response.promise;
    };
    const pending = plugin.docs.canRead(plugin.workspaces.current, 'doc', {
      signal: controller.signal,
    });
    const rejected = assert.rejects(pending);
    await started.promise;
    if (change === 'signal') controller.abort();
    if (change === 'workspace') runtime.binding.set();
    if (change === 'disposal') runtime.entries.get(id).lifetime.dispose();
    if (change === 'document') workspace.docCollection.docs.delete('doc');
    response.resolve(true);
    await rejected;
  });
}

test('permission timeouts fail closed and ignore late success', async context => {
  const { runtime, plugin } = await setup(context);
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const response = Promise.withResolvers();
  const started = Promise.withResolvers();
  runtime.binding.docReadPermission = () => {
    started.resolve();
    return response.promise;
  };
  const pending = plugin.docs.canRead(plugin.workspaces.current, 'doc');
  await started.promise;
  context.mock.timers.tick(5001);
  assert.equal(await pending, false);
  response.resolve(true);
});

const never = () => new Promise(() => {});

// Every document call that can wait, with the wait it depends on.
const calls = {
  access: {
    stall: ({ runtime }) => (runtime.binding.docReadPermission = never),
    start: (docs, ws, options) => docs.access(ws, 'doc', options),
  },
  canRead: {
    stall: ({ runtime }) => (runtime.binding.docReadPermission = never),
    start: (docs, ws, options) => docs.canRead(ws, 'doc', options),
  },
  'get, waiting for content': {
    stall: ({ workspace }) => (workspace.engine.doc.waitForDocLoaded = until),
    start: (docs, ws, options) => docs.get(ws, 'doc', options),
  },
  'get, waiting for permission': {
    stall: ({ runtime }) => (runtime.binding.docPermission = never),
    start: (docs, ws, options) => docs.get(ws, 'doc', options),
  },
  current: {
    stall: ({ runtime }) => (runtime.binding.docPermission = never),
    start: (docs, _, options) => docs.current(options),
  },
  'readBlocks, waiting for storage': {
    stall({ workspace }) {
      workspace.docCollection.docs.get('doc').loaded = false;
      workspace.engine.doc.storage.getDoc = never;
    },
    start: (docs, ws, options) =>
      docs.readBlocks(ws, 'doc', undefined, options),
  },
  'search.query': {
    stall: ({ state }) => (state.search = never),
    start: (_, ws, options, plugin) => plugin.search.query(ws, 'text', options),
  },
};

// Waits as the sync engine does, until its signal aborts.
const until = (_, signal) =>
  new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason))
  );

async function writer(context) {
  const state = { search: async () => ({ items: [] }) };
  const runtime = createHost({ search: (...args) => state.search(...args) });
  const document = new Yjs.Doc();
  const workspace = {
    id: 'workspace',
    rootYDoc: new Yjs.Doc(),
    docCollection: {
      docs: new Map([['doc', { loaded: true, spaceDoc: document, load() {} }]]),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
    engine: {
      doc: {
        waitForDocLoaded: async () => {},
        storage: { subscribeDocUpdate: () => () => {} },
      },
    },
  };
  runtime.binding.set(workspace, 'doc');
  await runtime.load([
    fixture(
      id,
      { capabilities: ['workspace.write'] },
      { activate: plugin => plugin }
    ),
  ]);
  await runtime.start();
  const plugin = await runtime.activate(id);
  context.after(() => {
    runtime.entries.get(id).lifetime.dispose();
    runtime.binding.set();
    document.destroy();
    workspace.rootYDoc.destroy();
  });
  return { runtime, workspace, plugin, state };
}

for (const [name, { stall, start }] of Object.entries(calls)) {
  test(`${name}: stops for a signal and for disposal, whatever it waits for`, async context => {
    const lab = await writer(context);
    const { plugin, runtime } = lab;
    const ws = plugin.workspaces.current;
    stall(lab);
    const reason = new Error('Panel closed');
    await assert.rejects(
      start(plugin.docs, ws, { signal: AbortSignal.abort(reason) }, plugin),
      reason
    );
    const controller = new AbortController();
    const cancelled = assert.rejects(
      start(plugin.docs, ws, { signal: controller.signal }, plugin),
      reason
    );
    await new Promise(setImmediate);
    controller.abort(reason);
    await cancelled;
    const stopped = assert.rejects(start(plugin.docs, ws, {}, plugin));
    await new Promise(setImmediate);
    runtime.entries.get(id).lifetime.dispose();
    await stopped;
  });
}

test('a late permission answer updates the handle that did not wait for it', async context => {
  const { runtime, plugin } = await writer(context);
  const response = Promise.withResolvers();
  const asked = Promise.withResolvers();
  runtime.binding.docPermission = () => {
    asked.resolve();
    return response.promise;
  };
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = plugin.docs.get(plugin.workspaces.current, 'doc');
  await asked.promise;
  context.mock.timers.tick(5001);
  const doc = await pending;
  assert.equal(doc.canWrite, false);
  const events = [];
  doc.onDidChangeWritable(value => events.push(value));
  response.resolve(() => true);
  await new Promise(setImmediate);
  assert.deepEqual(events, [true]);
  doc.transact(() => {});
  // Going through a read-only state within one update is not a change.
  runtime.binding.readOnly = true;
  runtime.binding.readOnly = false;
  await new Promise(setImmediate);
  assert.deepEqual(events, [true]);
  runtime.binding.readOnly = true;
  await new Promise(setImmediate);
  assert.deepEqual(events, [true, false]);
});

test('a failed permission lookup gives a read-only handle', async context => {
  const { runtime, plugin } = await writer(context);
  runtime.binding.docPermission = async () => {
    throw new Error('Private provider error');
  };
  const doc = await plugin.docs.get(plugin.workspaces.current, 'doc');
  assert.equal(doc.canWrite, false);
  assert.throws(() => doc.transact(() => {}), { code: 'read_only' });
});

test('access rejects for a note that does not exist', async context => {
  const { plugin } = await writer(context);
  await assert.rejects(plugin.docs.access(plugin.workspaces.current, 'none'), {
    code: 'not_found',
  });
});
