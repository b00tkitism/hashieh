import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { openAsBlob } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { canvasFixture } from './canvas-fixture.mjs';
import {
  createHost,
  dependencyId,
  fixture,
  id,
  impatient,
  memory,
} from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const failure = (code, message) => error => {
  assert.equal(error.name, 'PluginError');
  assert.equal(error.code, code, error.message);
  assert.match(error.message, message);
  assert(error instanceof Error);
  return true;
};
const fails = (run, code, message) =>
  assert.throws(run, failure(code, message));
const rejects = (promise, code, message) =>
  assert.rejects(promise, failure(code, message));

async function setup(t, capabilities, activate = ctx => ctx) {
  const state = await canvasFixture();
  state.blocks.set(
    'text',
    new Y.Map([
      ['sys:flavour', 'affine:paragraph'],
      ['sys:children', new Y.Array()],
      ['prop:text', new Y.Text('one 👍')],
    ])
  );
  t.after(state.dispose);
  if (capabilities) {
    state.storage = memory();
    const runtime = createHost({ storage: state.storage });
    runtime.binding.set(state.workspace, 'note');
    await runtime.load([fixture(id, { capabilities }, { activate })]);
    await runtime.start();
    state.limited = await runtime.activate(id);
    t.after(() => runtime.binding.set());
  }
  return state;
}

test('document failures carry a code for each reaction a plugin can take', async t => {
  const { ctx, doc, store, blocks, binding, workspace } = await setup(t);
  const ws = ctx.workspaces.current;
  const edit = { id: 'text', start: 0, expected: 'one', replacement: '1' };
  const write = fn => () => doc.transact(fn);

  fails(() => doc.setText('text', 'x'), 'invalid', /Use DocHandle.transact/);
  fails(
    write(() => doc.transact(() => {})),
    'invalid',
    /Nested transaction/
  );
  fails(
    write(async () => {}),
    'invalid',
    /must be synchronous/
  );
  fails(
    write(() => doc.applyTextEdits([{ ...edit, expected: 'two' }])),
    'stale',
    /Text changed/
  );
  fails(
    write(() => doc.replaceText('text', 5, 1, '')),
    'invalid',
    /splits a Unicode character/
  );
  fails(
    write(() => doc.replaceText('text', 90, 1, '')),
    'invalid',
    /Invalid text range/
  );
  fails(
    write(() => doc.formatText('text', 0, 1, { bold: 'yes' })),
    'invalid',
    /boolean/
  );
  fails(
    write(() => doc.records('gone').set('key', 1)),
    'not_found',
    /Unknown block/
  );
  fails(
    write(() => doc.records('text').set('key', () => {})),
    'invalid',
    /Expected JSON/
  );
  fails(() => doc.watchRecords('gone', () => {}), 'not_found', /Unknown block/);
  fails(() => doc.parent('gone'), 'not_found', /Unknown block: gone/);
  fails(() => doc.watchDelivery(() => {}), 'unavailable', /sync barrier/);
  fails(() => doc.presence.peers('gone'), 'not_found', /Unknown block/);
  fails(
    () => ctx.docs.scan(ws, { concurrency: 9 }),
    'invalid',
    /concurrency between/
  );
  fails(() => ctx.docs.open(ws, 'gone'), 'not_found', /no longer available/);
  fails(() => ctx.docs.open(ws, 'note'), 'unavailable', /Navigation/);
  await rejects(ctx.docs.get(ws, 'gone'), 'not_found', /Unknown document/);
  await rejects(
    ctx.docs.get({ id: 'other' }, 'note'),
    'closed',
    /Workspace unavailable/
  );

  store.readonly = true;
  fails(() => doc.transact(() => {}), 'read_only', /Read-only document/);
  store.readonly = false;
  binding.editor = () => undefined;
  fails(
    write(() => doc.moveBlock('text', 'text')),
    'unavailable',
    /Open an editable document/
  );
  blocks.delete('text');
  workspace.docCollection.docs.delete('note');
  fails(() => doc.blocks(), 'closed', /Closed document/);
});

test('canvas failures distinguish a closed view, read-only access and missing or locked items', async t => {
  const { ctx, doc, blocks, gfx, root, store } = await setup(t);
  const canvas = await ctx.canvas.open();
  const image = {
    caption: 'Board',
    sourceId: 'a',
    size: 1,
    bounds: [0, 0, 1, 1],
  };
  fails(() => canvas.setViewport([0], 1), 'invalid', /Invalid viewport/);
  fails(() => canvas.select(['gone']), 'not_found', /Unknown canvas element/);
  fails(() => canvas.insertImage({}, image), 'invalid', /from this plugin/);
  let key;
  doc.transact(() => {
    key = canvas.insertImage(doc, image);
  });
  const update = target => () =>
    doc.transact(() => canvas.updateImage(doc, target, image));
  fails(update('gone'), 'not_found', /missing, locked or moved/);
  gfx.getElementById = id => (blocks.has(id) ? { isLocked: () => true } : null);
  fails(update(key), 'read_only', /missing, locked or moved/);
  store.readonly = true;
  await rejects(
    canvas.storeImage(doc, new Blob(['a'], { type: 'image/png' })),
    'read_only',
    /./
  );
  root.isConnected = false;
  fails(() => canvas.selection(), 'closed', /Canvas closed/);
});

test('capability, permission, dependency and lifetime failures are distinct', async t => {
  const { ctx, host, limited, binding } = await setup(t, []);
  fails(
    () => limited.storage.device.get('key'),
    'missing_capability',
    /Missing capability: storage/
  );
  fails(
    () => limited.net.fetch('https://example.test'),
    'missing_capability',
    /Missing capability: net/
  );
  const doc = await limited.docs.current();
  fails(() => doc.transact(() => {}), 'missing_capability', /workspace.write/);
  fails(() => ctx.settings.set('x', 1), 'invalid', /Undeclared setting/);
  fails(() => ctx.plugins.status('org.other'), 'invalid', /Undeclared/);
  fails(() => ctx.plugins.exports('org.other'), 'invalid', /Undeclared/);
  fails(() => ctx.commands.register('x', () => {}), 'invalid', /undeclared/);
  await rejects(ctx.commands.execute('x'), 'not_found', /Unknown command/);
  fails(() => ctx.selection.set({}), 'unavailable', /No active editor/);
  fails(() => ctx.assetUrl('missing.png'), 'not_found', /offline asset/);
  fails(() => ctx.assetUrl('../secret'), 'invalid', /./);
  fails(() => ctx.ui.slots.register('x', () => {}), 'invalid', /Undeclared/);
  await rejects(
    ctx.search.query(ctx.workspaces.current, 'text'),
    'unavailable',
    /Search unavailable/
  );
  await rejects(
    ctx.diagnostics.measure('not valid!', () => {}),
    'invalid',
    /measurement name/
  );
  binding.canWriteWorkspace = false;
  fails(
    () => ctx.storage.workspace.set('key', 1),
    'read_only',
    /Read-only workspace/
  );
  host.entries.get(id).lifetime.dispose();
  fails(() => ctx.docs.list({ id: 'notes' }), 'disposed', /Plugin disposed/);
});

test('service failures distinguish an inactive provider from a missing method', async () => {
  const host = createHost();
  await host.load([
    fixture(dependencyId, {}, { activate: () => ({}) }),
    fixture(
      id,
      { dependencies: { [dependencyId]: '*' } },
      { activate: ctx => ctx }
    ),
  ]);
  await host.start();
  const { plugins } = await host.activate(id);
  await rejects(plugins.call(dependencyId, 'x'), 'not_found', /Missing serv/);
  const provider = host.entries.get(dependencyId);
  provider.status = 'configured';
  await rejects(
    plugins.call(dependencyId, 'x'),
    'unavailable',
    /Unavailable dependency/
  );
});

test('local storage failures separate conflicts, versions, a full disk and closed writers', async t => {
  const state = await setup(t, ['storage']);
  const ctx = state.limited;
  const { local } = ctx.storage;
  const items = await local.open('errors', { version: 2 });
  await items.commit([{ key: 'a', value: 1 }]);
  await rejects(
    items.commit([{ key: 'a', expected: null, value: 2 }]),
    'conflict',
    /Revision conflict: a/
  );
  assert.equal((await items.get('a')).value, 1);
  await rejects(local.open('errors'), 'version', /migration required/);
  await rejects(local.open(''), 'invalid', /collection options/);
  await rejects(
    items.commit([
      { key: 'a', value: 1 },
      { key: 'a', value: 2 },
    ]),
    'invalid',
    /Duplicate local key/
  );
  const writer = local.writer('journal', () => undefined);
  writer.dispose();
  await rejects(writer.commit([]), 'closed', /Local writer closed/);

  const { put } = IDBObjectStore.prototype;
  t.after(() => {
    IDBObjectStore.prototype.put = put;
  });
  const full = new DOMException('Disk full', 'QuotaExceededError');
  IDBObjectStore.prototype.put = () => {
    throw full;
  };
  await assert.rejects(items.commit([{ key: 'b', value: 1 }]), error => {
    failure('quota', /^Storage is full$/)(error);
    assert.equal(error.cause, full);
    return true;
  });
  t.mock.method(state.storage, 'setItem', () => {
    throw full;
  });
  fails(() => ctx.storage.device.set('b', 1), 'quota', /^Storage is full$/);
});

test('a failed local transaction reports its cause, not the abort that followed', async t => {
  const { limited } = await setup(t, ['storage']);
  const items = await limited.storage.local.open('aborted');
  const kept = await limited.storage.local.open('kept', { history: 2 });
  await kept.commit([{ key: 'a', value: 1 }]);
  const { put } = IDBObjectStore.prototype;
  t.after(() => {
    IDBObjectStore.prototype.put = put;
  });
  // Browsers fail the request later and then abort everything queued after it.
  const failLater = error => {
    IDBObjectStore.prototype.put = function () {
      return this.transaction._execRequestAsync({
        source: this,
        operation() {
          throw error;
        },
      });
    };
  };
  const batch = [
    { key: 'a', expected: null, value: 1 },
    { key: 'b', expected: null, value: 2 },
  ];
  const full = new DOMException('Disk full', 'QuotaExceededError');
  failLater(full);
  await rejects(items.commit(batch.slice(0, 1)), 'quota', /^/);
  await rejects(items.commit(batch), 'quota', /^/);
  await rejects(
    kept.commit([
      { key: 'a', value: 2 },
      { key: 'b', value: 2 },
    ]),
    'quota',
    /^/
  );
  // Clearing site data ends a transaction with an AbortError. Nobody
  // cancelled this save, so it must not look like cancelled work.
  failLater(new DOMException('Connection closed', 'AbortError'));
  await rejects(items.commit(batch.slice(0, 1)), 'unavailable', /aborted/);
  await rejects(items.commit(batch), 'unavailable', /aborted/);

  IDBObjectStore.prototype.put = put;
  assert.deepEqual(await items.keys(), []);
  assert.equal((await kept.get('a')).value, 1);
  await items.commit(batch);
  assert.deepEqual(await items.keys(), ['a', 'b']);
});

test('a browser error without text still gives people a message', async t => {
  const { limited } = await setup(t, ['storage']);
  const items = await limited.storage.local.open('silent');
  const { put } = IDBObjectStore.prototype;
  t.after(() => {
    IDBObjectStore.prototype.put = put;
  });
  // Chromium ends a transaction on a full disk with exactly this.
  const full = new DOMException('', 'QuotaExceededError');
  IDBObjectStore.prototype.put = () => {
    throw full;
  };
  await assert.rejects(items.commit([{ key: 'a', value: 1 }]), error => {
    failure('quota', /^Storage is full$/)(error);
    assert.equal(error.cause, full);
    return true;
  });
  const { PluginError } = await loadModule('../src/errors.ts');
  const { message } = new PluginError('permission_denied', '');
  assert.equal(message, 'Failed: permission denied');
});

test('host notices show the message of a failure without its class', async () => {
  const { errorText, PluginError } = await loadModule('../src/errors.ts');
  for (const [reason, text] of [
    [new PluginError('read_only', 'Read-only document'), 'Read-only document'],
    [new PluginError('quota', ''), 'Storage is full'],
    [new TypeError('No such method'), 'No such method'],
    [new DOMException('', 'AbortError'), 'AbortError'],
    ['Plain text', 'Plain text'],
    [undefined, 'undefined'],
    ['', 'Unknown error'],
  ]) {
    assert.equal(errorText(reason), text);
  }
});

test('Settings gives the reason of a failed download or setup without its class', async () => {
  const host = createHost();
  const source = fixture(id);
  let failure;
  await host.load([
    {
      ...source,
      installed: false,
      enabled: false,
      verifyFiles: () => Promise.reject(failure),
    },
    source,
  ]);
  assert.deepEqual([...host.errors], [`Duplicate plugin ${id}`]);
  await host.start();
  for (const [error, reason] of [
    [new TypeError('Failed to fetch'), 'Failed to fetch'],
    [new Error('Plugin assets too large'), 'Plugin assets too large'],
    [new DOMException('', 'NetworkError'), 'NetworkError'],
  ]) {
    failure = error;
    await host.enable(id, true);
    const entry = host.entries.get(id);
    assert.equal(entry.status, 'disabled');
    assert.equal(entry.reason, reason);
  }
});

test('failures that arrive as text do not start with their class', async t => {
  const { ctx, doc, workspace } = await setup(t);
  const { docs, slots } = workspace.docCollection;
  docs.set('broken', { loaded: false, spaceDoc: new Y.Doc() });
  slots.docListUpdated.emit();
  workspace.engine.doc.storage = {
    subscribeDocUpdate: () => () => {},
    getDoc: async () => {
      throw new TypeError('Damaged document');
    },
  };
  const results = [];
  const scan = ctx.docs.scan(ctx.workspaces.current, { ids: ['broken'] });
  for await (const result of scan) {
    results.push(result);
  }
  assert.deepEqual(results, [
    { id: 'broken', status: 'error', message: 'Damaged document' },
  ]);

  // An empty message would say that nothing is wrong.
  workspace.engine.doc.waitForSynced = async () => {
    throw new DOMException('', 'NetworkError');
  };
  const events = [];
  const { dispose } = doc.watchDelivery(event => events.push(event));
  doc.transact(() => doc.setText('text', 'changed'));
  await new Promise(setImmediate);
  dispose();
  const { error } = events.at(-1);
  assert.deepEqual([error.code, error.message], ['unavailable', 'Sync failed']);
});

test('a picked file that changed on disk is stale, not a raw browser error', async t => {
  const { ctx, doc, store, workspace } = await setup(t);
  const canvas = await ctx.canvas.open();
  const root = await mkdtemp(join(tmpdir(), 'picked-'));
  t.after(() => rm(root, { recursive: true }));
  const path = join(root, 'image.png');
  await writeFile(path, 'picked');
  const file = await openAsBlob(path, { type: 'image/png' });
  let saved = 0;
  const set = async () => {
    saved++;
    return 'key';
  };
  workspace.engine.blob = { set };
  store.blobSync.set = set;
  const saves = [
    () => ctx.storage.blobs.put(file),
    () => canvas.storeImage(doc, file),
  ];
  for (const save of saves) {
    await save();
  }
  assert.equal(saved, 2);
  await writeFile(path, 'changed since');
  for (const save of saves) {
    await assert.rejects(save(), error => {
      failure('stale', /./)(error);
      assert.equal(error.cause.name, 'NotReadableError');
      return true;
    });
  }
  assert.equal(saved, 2, 'nothing is stored');
});

test('values that cannot be stored or passed on are invalid arguments', async t => {
  const { ctx, doc, limited, blocks } = await setup(t, ['storage']);
  const { device, local } = limited.storage;
  const circular = { list: [] };
  circular.list.push(circular);
  let deep = [];
  for (let i = 0; i < 100_000; i++) {
    deep = [deep];
  }
  const items = await local.open('values');
  const throwing = {
    get key() {
      throw new RangeError('own');
    },
  };
  for (const value of [
    circular,
    deep,
    throwing,
    { toJSON() {} },
    { count: 1n },
  ]) {
    fails(() => device.set('key', value), 'invalid', /^Expected JSON$/);
    fails(
      () => doc.transact(() => doc.records('text').set('key', value)),
      'invalid',
      /^Expected JSON$/
    );
    fails(
      () => ctx.storage.workspace.set('key', value),
      'invalid',
      /^Expected JSON$/
    );
    await rejects(
      items.commit([{ key: 'key', value }]),
      'invalid',
      /^Expected JSON$/
    );
  }
  assert.throws(
    () => device.set('key', circular),
    error => error.cause instanceof TypeError
  );
  const buffer = new ArrayBuffer(8);
  structuredClone(buffer, { transfer: [buffer] });
  await assert.rejects(items.commit([{ key: 'key', value: buffer }]), error => {
    failure('invalid', /ArrayBuffer/)(error);
    assert.equal(error.cause?.name, 'TypeError', 'the original error');
    return true;
  });
  assert.deepEqual(await items.keys(), []);
  assert.equal(device.get('key'), undefined);
  assert(blocks.has('text'));
});

test('storing a file or drawing on a full device reports quota', async t => {
  const { ctx, doc, store, blocks, workspace } = await setup(t);
  const canvas = await ctx.canvas.open();
  const png = new Blob(['png'], { type: 'image/png' });
  // The storage worker's client rebuilds a DOMException as a named Error.
  for (const full of [
    new DOMException('Disk full', 'QuotaExceededError'),
    Object.assign(new Error('Disk full'), {
      name: 'QuotaExceededError',
      code: 22,
    }),
  ]) {
    const set = async () => {
      throw full;
    };
    workspace.engine.blob = { set };
    store.blobSync.set = set;
    for (const save of [
      () => ctx.storage.blobs.put(png),
      () => canvas.storeImage(doc, png),
    ]) {
      await assert.rejects(save(), error => {
        failure('quota', /^Storage is full$/)(error);
        assert.equal(error.cause, full);
        return true;
      });
    }
  }
  const offline = new Error('Worker stopped');
  workspace.engine.blob.set = store.blobSync.set = async () => {
    throw offline;
  };
  await assert.rejects(ctx.storage.blobs.put(png), error => error === offline);
  await assert.rejects(canvas.storeImage(doc, png), error => error === offline);
  assert.deepEqual([...blocks.keys()], ['text']);
});

test('a full task queue asks the plugin to retry, and activation timeouts are typed', async t => {
  const { ctx } = await setup(t);
  const stop = new AbortController();
  const jobs = Array.from({ length: 64 }, () =>
    ctx.tasks.run('wait', () => {}, { signal: stop.signal }).catch(() => {})
  );
  await rejects(
    ctx.tasks.run('extra', () => {}),
    'busy',
    /queue is full/
  );
  stop.abort();
  await Promise.all(jobs);

  const host = createHost();
  const hangs = { activate: () => new Promise(() => {}) };
  await host.load([impatient(host, fixture(id, {}, hangs))]);
  await host.start();
  await rejects(host.activate(id), 'timeout', /timed out after 10ms/);
});

test('AI errors are plugin errors with their own name and codes', async t => {
  const { ctx } = await setup(t);
  await assert.rejects(ctx.ai.generate({ prompt: 'x', context: [] }), error => {
    assert.equal(error.name, 'AIError');
    assert.equal(error.code, 'permission_denied');
    assert.equal(
      Object.getPrototypeOf(Object.getPrototypeOf(error)).constructor.name,
      'PluginError'
    );
    return true;
  });
});

test('ctx.log names the plugin and keeps console formatting', async t => {
  const { ctx } = await setup(t);
  const seen = [];
  for (const level of ['debug', 'error', 'info', 'log', 'trace', 'warn']) {
    t.mock.method(console, level, (...args) => seen.push([level, ...args]));
  }
  const error = new Error('details');
  ctx.log.warn('Saved %d notes', 3, error);
  ctx.log.error(error);
  const { info } = ctx.log;
  info();
  assert.deepEqual(seen, [
    ['warn', `[${id}] Saved %d notes`, 3, error],
    ['error', `[${id}]`, error],
    ['info', `[${id}]`],
  ]);
  assert.equal(typeof ctx.log.table, 'function');
  assert.equal(typeof ctx.log.time, 'function');
});
