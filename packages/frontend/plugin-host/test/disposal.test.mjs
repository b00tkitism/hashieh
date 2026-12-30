import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHost, fixture, id } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

async function activate(runtime, capabilities = [], hosts) {
  const source = fixture(
    id,
    { capabilities, hosts },
    { activate: context => context }
  );
  await runtime.load([source]);
  await runtime.start();
  return runtime.activate(id);
}

function workspace(name, blob) {
  return {
    id: name,
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs: new Map(),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
    engine: { blob },
  };
}

test('stale UI calls and workspace subscriptions fail after re-enabling a plugin', async () => {
  const runtime = createHost();
  const previous = await activate(runtime);
  await runtime.enable(id, false);
  await runtime.enable(id, true);
  const current = await runtime.activate(id);

  assert.equal(current.signal.aborted, false);
  assert.equal(previous.signal.aborted, true);
  assert.throws(() => previous.workspaces.onDidOpen(assert.fail), /disposed/);
  assert.throws(() => previous.docs.onDidChangeActive(assert.fail), /disposed/);
  assert.throws(() => previous.ui.notify('stale'), /disposed/);
  assert.throws(() => previous.ui.createSandbox(), /disposed/);
  assert.throws(() => previous.ui.injectStyle('body {}'), /disposed/);
  await assert.rejects(previous.ui.confirm('stale'), /disposed/);
});

test('workspace switches discard pending blob and search results, even for the same workspace ID', async () => {
  const search = Promise.withResolvers();
  const blob = Promise.withResolvers();
  const runtime = createHost({ search: () => search.promise });
  const context = await activate(runtime, ['storage']);
  const original = workspace('notes', { get: () => blob.promise });
  runtime.binding.set(original);

  const results = context.search.query(original, 'private');
  const attachment = context.storage.blobs.get('attachment');
  runtime.binding.set(workspace('notes'));
  search.resolve({ items: [{ docId: 'original' }] });
  blob.resolve({ data: new Uint8Array([42]), mime: 'text/plain' });
  await Promise.all([
    assert.rejects(results, /Closed workspace/),
    assert.rejects(attachment, /Closed workspace/),
  ]);
});

test('plugin blobs use the same padded URL-safe keys as synced AFFiNE images', async () => {
  const runtime = createHost();
  const context = await activate(runtime, ['storage', 'workspace.write']);
  const records = new Map();
  runtime.binding.set(
    workspace('notes', {
      set: record => records.set(record.key, record),
      get: key => records.get(key),
    })
  );
  const data = new Uint8Array([0, 255, 254, 1, 0]);
  const key = await context.storage.blobs.put(
    new Blob([data], { type: 'image/png' })
  );
  assert.equal(key, 'Ir_4sJJtcl11xlVz9RpOOZYGW-M-oogoZfdR5MEX4tk=');
  assert.deepEqual(records.get(key), { key, data, mime: 'image/png' });
  const stored = await context.storage.blobs.get(key);
  assert.deepEqual(new Uint8Array(await stored.arrayBuffer()), data);
});

test('blob receipts, local inventory and retry respect workspace and plugin lifetimes', async () => {
  const runtime = createHost();
  const { storage } = await activate(runtime, ['storage', 'workspace.write']);
  const attachment = { key: 'id', mime: 'image/png', size: 12 };
  let publish;
  let disposed = false;
  const retry = Promise.withResolvers();
  const ws = workspace('original', {
    blobState$: () => ({
      subscribe(fn) {
        publish = fn;
        return {
          unsubscribe() {
            disposed = true;
          },
        };
      },
    }),
    storage: { list: async () => [attachment] },
    upload: () => retry.promise,
  });
  runtime.binding.set(ws);
  const events = [];
  storage.blobs.watch('id', state => events.push(state));
  publish({ confirmed: true });
  assert.deepEqual(await storage.blobs.listLocal(), [attachment]);
  runtime.binding.canWriteWorkspace = false;
  await assert.rejects(storage.blobs.retry('id'), /Read-only/);
  await assert.rejects(storage.blobs.listLocal(), /Read-only/);
  runtime.binding.canWriteWorkspace = true;
  const pending = storage.blobs.retry('id');
  runtime.binding.set(workspace('original', {}));
  retry.resolve(true);
  await assert.rejects(pending, /Closed/);
  publish({ confirmed: false });
  assert.deepEqual(events, [{ confirmed: true }]);
  assert.equal(disposed, true);
});

test('pending blob writes reject after a workspace switch or disposal', async () => {
  for (const dispose of [false, true]) {
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const runtime = createHost();
    const context = await activate(runtime, ['storage', 'workspace.write']);
    runtime.binding.set(
      workspace('notes', {
        set() {
          started.resolve();
          return finish.promise;
        },
      })
    );
    const result = context.storage.blobs.put(new Blob(['hello']));
    await started.promise;
    if (dispose) {
      await runtime.enable(id, false);
    } else {
      runtime.binding.set(workspace('notes'));
    }
    finish.resolve();
    await assert.rejects(result, dispose ? /disposed/ : /Closed workspace/);
  }
});

test('network requests respect both the caller signal and plugin disposal', async t => {
  t.mock.method(globalThis, 'fetch', (_url, { signal }) => {
    return new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      });
    });
  });
  const runtime = createHost();
  const context = await activate(runtime, ['net'], ['example.test']);
  const caller = new AbortController();
  const url = 'https://example.test/fixture';
  const first = context.net.fetch(url, { signal: caller.signal });
  const second = context.net.fetch(url);
  caller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(context.signal.aborted, false);
  await runtime.enable(id, false);
  await assert.rejects(second, { name: 'AbortError' });
});

test('disposal removes listeners still waiting for the current event', async () => {
  const runtime = createHost();
  const context = await activate(runtime);
  const events = [];
  context.workspaces.onDidOpen(() => {
    events.push('first');
    second.dispose();
    context.workspaces.onDidOpen(() => events.push('late'));
  });
  const second = context.workspaces.onDidOpen(() => events.push('second'));
  runtime.binding.set(workspace('first'));
  assert.deepEqual(events, ['first']);
  runtime.binding.set(workspace('second'));
  assert.deepEqual(events, ['first', 'first', 'late']);
});
