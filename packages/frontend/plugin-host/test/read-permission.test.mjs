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
