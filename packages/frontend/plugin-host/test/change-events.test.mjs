import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHost, dependencyId, fixture, id } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const settle = () => new Promise(resolve => setImmediate(resolve));

function block(doc, key, text = '') {
  const value = new Y.Map();
  doc.getMap('blocks').set(key, value);
  value.set('sys:flavour', 'affine:paragraph');
  value.set('sys:children', new Y.Array());
  value.set('prop:text', new Y.Text(text));
  return value;
}

// What the editor and the host do together when the user deletes a block.
function remove(doc, key) {
  for (const name of doc.share.keys()) {
    if (name.startsWith('ext:') && name.endsWith(':' + key)) {
      doc.getMap(name).clear();
    }
  }
  doc.getMap('blocks').delete(key);
}

// A workspace whose list, metadata and local storage behave like the app's.
function workspace(name = 'notes') {
  const docs = new Map();
  const meta = new Map();
  const listeners = new Set();
  const updates = new Set();
  const deletes = new Set();
  const rootYDoc = new Y.Doc();
  const list = rootYDoc.getMap('meta');
  const refresh = () => listeners.forEach(fn => fn());
  list.observeDeep(refresh);
  const on = set => fn => {
    set.add(fn);
    return () => set.delete(fn);
  };
  const state = { loaded: true, synced: true };
  const ws = {
    id: name,
    rootYDoc,
    docCollection: {
      docs,
      meta: { getDocMeta: key => meta.get(key) },
      slots: {
        docListUpdated: {
          subscribe: fn => ({ unsubscribe: on(listeners)(fn) }),
        },
      },
    },
    engine: {
      doc: {
        waitForDocLoaded: async () => {},
        docState$: () => ({
          // The app asks a worker, so the answer never comes at once.
          subscribe(next) {
            let active = true;
            queueMicrotask(() => active && next(state));
            return { unsubscribe: () => (active = false) };
          },
        }),
        storage: {
          getDoc: async key => ({
            bin: Y.encodeStateAsUpdate(docs.get(key).spaceDoc),
          }),
          subscribeDocUpdate: on(updates),
          subscribeDocDelete: on(deletes),
        },
      },
    },
  };
  return {
    ws,
    state,
    updates,
    deletes,
    listeners,
    // Metadata lives in the root document, so its transactions have an origin.
    edit(fn, origin = 'user-client') {
      rootYDoc.transact(() => {
        fn();
        list.set('revision', (list.get('revision') ?? 0) + 1);
      }, origin);
    },
    add(key, loaded = true) {
      const doc = { spaceDoc: new Y.Doc(), loaded, load() {} };
      docs.set(key, doc);
      meta.set(key, { id: key, title: key, tags: [] });
      return doc;
    },
    docs,
    meta,
    stored: (docId, origin) =>
      updates.forEach(fn => fn({ docId, bin: new Uint8Array() }, origin)),
  };
}

async function open(t, options = {}) {
  const space = workspace();
  const live = space.add('live');
  space.add('closed', false);
  block(live.spaceDoc, 'a', 'one');
  block(live.spaceDoc, 'b', 'two');
  const host = createHost();
  host.binding.set(space.ws, 'live');
  await host.load(
    [id, dependencyId].map(key =>
      fixture(
        key,
        { capabilities: ['workspace.write', 'storage'] },
        { activate: ctx => ctx }
      )
    )
  );
  await host.start();
  const ctx = await host.activate(id);
  const other = await host.activate(dependencyId);
  const events = [];
  if (options.listen !== false) {
    ctx.docs.onDidChange(space.ws, event => events.push(event));
  }
  t.after(() => host.binding.set());
  return {
    ...space,
    host,
    ctx,
    other,
    events,
    live: live.spaceDoc,
    doc: await ctx.docs.get(space.ws, 'live'),
    otherDoc: await other.docs.get(space.ws, 'live'),
    take: () => events.splice(0),
  };
}

test('an event says who made the change', async t => {
  const { live, doc, otherDoc, take, host } = await open(t);
  const history = new Y.UndoManager(live.getMap('blocks'), {
    trackedOrigins: new Set([live.clientID]),
  });
  t.after(host.binding.attach(live, history));
  const text = live.getMap('blocks').get('a').get('prop:text');
  const last = () => {
    const events = take();
    assert.equal(events.length, 1);
    const [{ kind, source, self, origin, changed }] = events;
    assert.equal(kind, 'content');
    assert.deepEqual(changed, ['a']);
    return [source, self, origin];
  };
  live.transact(() => text.insert(0, 'x'), live.clientID);
  assert.deepEqual(last(), ['user', false, undefined]);
  history.undo();
  assert.deepEqual(last(), ['undo', false, undefined]);
  history.redo();
  assert.deepEqual(last(), ['redo', false, undefined]);
  doc.transact(() => doc.setText('a', 'mine'));
  assert.deepEqual(last(), ['plugin', true, id]);
  otherDoc.transact(() => otherDoc.records('a').set('x', 1));
  assert.deepEqual(last(), ['plugin', false, dependencyId]);
  // The user confirmed this edit in the app. No plugin made it.
  live.transact(() => text.insert(0, 'x'), 'affine-ext:ai');
  assert.deepEqual(last(), ['user', false, undefined]);
  for (const origin of ['nbstore-frontend', id, undefined]) {
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(live));
    peer.getMap('blocks').get('a').get('prop:text').insert(0, 'r');
    Y.applyUpdate(live, Y.encodeStateAsUpdate(peer), origin);
    assert.deepEqual(last(), ['remote', false, undefined]);
  }
});

test('an input rule can leave Undo and collaborators alone', async t => {
  const { live, ctx, ws, doc, host } = await open(t);
  const history = new Y.UndoManager(live.getMap('blocks'), {
    trackedOrigins: new Set([live.clientID]),
  });
  t.after(host.binding.attach(live, history));
  const text = live.getMap('blocks').get('a').get('prop:text');
  let runs = 0;
  ctx.docs.onDidChange(ws, ({ source }) => {
    const at = doc.block('a').text.indexOf('->');
    if (source === 'user' && at >= 0) {
      runs++;
      doc.transact(() => doc.replaceText('a', at, 2, '→'));
    }
  });
  live.transact(() => text.insert(3, '->'), live.clientID);
  assert.equal(text.toString(), 'one→');
  history.undo();
  assert.equal(text.toString(), 'one->');
  assert.equal(runs, 1);
});

test('the note list reports every lifecycle and metadata change once', async t => {
  const { docs, meta, edit, add, take, live } = await open(t);
  const only = expected => {
    const events = take();
    assert.deepEqual(
      events.map(({ docId, kind, source }) => [docId, kind, source]),
      expected
    );
    events.forEach(({ added, changed, removed }) =>
      assert.deepEqual([added, changed, removed], [[], [], []])
    );
  };
  edit(() => add('new', false));
  only([['new', 'created', 'user']]);
  edit(() => (meta.get('closed').title = 'Renamed'));
  only([['closed', 'metadata', 'user']]);
  edit(() => (meta.get('closed').tags = ['t']), 'user-client');
  only([['closed', 'metadata', 'user']]);
  edit(() => (meta.get('closed').updatedDate = 5));
  only([]);
  edit(() => (meta.get('closed').trash = true));
  only([['closed', 'trashed', 'user']]);
  edit(() => (meta.get('closed').title = 'Hidden'));
  only([]);
  edit(() => (meta.get('closed').trash = false));
  only([['closed', 'restored', 'user']]);
  edit(() => {
    docs.set('new', { spaceDoc: new Y.Doc(), loaded: true });
  });
  only([['new', 'replaced', 'user']]);
  edit(() => (meta.get('closed').trash = true));
  take();
  edit(() => {
    docs.delete('closed');
    meta.delete('closed');
    docs.delete('new');
  });
  only([
    ['closed', 'deleted', 'user'],
    ['new', 'deleted', 'user'],
  ]);
  live.getMap('blocks').delete('b');
  assert.equal(take()[0].kind, 'content');
});

test('list changes from another device, or with no known cause, say so', async t => {
  const { ws, meta, take, listeners } = await open(t);
  const peer = new Y.Doc();
  peer.getMap('meta').set('revision', 9);
  meta.get('live').title = 'Remote title';
  Y.applyUpdate(ws.rootYDoc, Y.encodeStateAsUpdate(peer), 'nbstore-frontend');
  assert.deepEqual(
    take().map(({ kind, source }) => [kind, source]),
    [['metadata', 'remote']]
  );
  meta.get('live').title = 'Loaded from the server';
  listeners.forEach(fn => fn());
  assert.deepEqual(
    take().map(({ kind, source }) => [kind, source]),
    [['metadata', 'unknown']]
  );
});

test('closed notes report changes without an earlier read, in every workspace', async t => {
  const { ws, ctx, other, host, events, take, stored, updates } = await open(t);
  const second = [];
  other.docs.onDidChange(ws, event => second.push(event));
  assert.equal(updates.size, 1);
  stored('closed', 'sync:cloud:x');
  stored('closed', 'frontend:tab');
  stored('closed');
  stored('live', 'sync:cloud:x');
  stored('unknown', 'sync:cloud:x');
  assert.deepEqual(
    events.map(({ docId, kind, source, self }) => [docId, kind, source, self]),
    [
      ['closed', 'content', 'remote', false],
      ['closed', 'content', 'unknown', false],
      ['closed', 'content', 'unknown', false],
    ]
  );
  assert.deepEqual(second, take());
  const next = workspace('other');
  next.add('closed', false);
  // The storage of a workspace can become ready after the workspace opens.
  const { storage } = next.ws.engine.doc;
  const engine = Object.getOwnPropertyDescriptor(next.ws.engine, 'doc');
  Object.defineProperty(next.ws.engine, 'doc', {
    configurable: true,
    get() {
      throw new Error('not started');
    },
  });
  host.binding.set(next.ws);
  assert.equal(updates.size, 0);
  ctx.docs.onDidChange(next.ws, event => events.push(event));
  Object.defineProperty(next.ws.engine, 'doc', engine);
  assert.equal(next.ws.engine.doc.storage, storage);
  next.edit(() => next.add('more', false));
  next.stored('closed', 'sync:cloud:x');
  assert.deepEqual(
    take().map(({ docId, kind }) => [docId, kind]),
    [
      ['more', 'created'],
      ['closed', 'content'],
    ]
  );
});

test('fifty listeners add no serialization, and none can change what another gets', async t => {
  const { ctx, ws, doc, live } = await open(t);
  const seen = [];
  for (let i = 0; i < 25; i++) {
    ctx.docs.onDidChange(ws, event => {
      seen.push(event.changed.length);
      event.changed.push('mine');
      event.docId = 'mine';
    });
    doc.onDidChange(event => {
      seen.push(event.changed.length);
      event.changed.length = 0;
    });
  }
  const stringify = t.mock.method(JSON, 'stringify');
  live.getMap('blocks').get('a').set('prop:type', 'h1');
  const calls = stringify.mock.callCount();
  stringify.mock.restore();
  assert.deepEqual(
    seen,
    Array.from({ length: 50 }, () => 1)
  );
  assert.ok(calls <= 1, String(calls));
});

test('a record watcher survives Undo of the deletion of its block', async t => {
  const { live, doc, host, ctx } = await open(t);
  const history = new Y.UndoManager(live.getMap('blocks'), {
    trackedOrigins: new Set([live.clientID]),
  });
  t.after(host.binding.attach(live, history));
  const user = fn => {
    history.stopCapturing();
    live.transact(fn, live.clientID);
  };
  doc.transact(() => doc.records('a').set('question', 'Q'));
  const seen = [];
  const token = doc.watchRecords('a', event =>
    seen.push([event.keys, event.reset, event.local, event.source, event.self])
  );
  user(() => remove(live, 'a'));
  assert.deepEqual(seen, []);
  history.undo();
  assert.deepEqual(seen.splice(0), [[[], true, true, 'undo', false]]);
  assert.equal(doc.records('a').get('question'), 'Q');
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(live));
  peer.getMap(`ext:${id}:a`).set('answer', 'A');
  Y.applyUpdate(live, Y.encodeStateAsUpdate(peer));
  doc.transact(() => doc.records('a').set('answer', 'B'));
  assert.deepEqual(seen.splice(0), [
    [['answer'], false, false, 'remote', false],
    [['answer'], false, true, 'plugin', true],
  ]);
  token.dispose();
  doc.transact(() => doc.records('a').set('answer', 'C'));
  assert.deepEqual(seen, []);
  doc.watchRecords('a', () => {});
  host.binding.set();
  assert.equal(ctx.diagnostics.snapshot().subscriptions, 0);
});

test('disabled plugins create no observers, and enabling one starts them', async t => {
  const {
    ws,
    live,
    host: unused,
    updates,
    listeners,
  } = await open(t, {
    listen: false,
  });
  unused.binding.set();
  const count = doc =>
    [...doc._observers.values()].reduce((sum, { size }) => sum + size, 0);
  const idle = [count(live), count(ws.rootYDoc), listeners.size];
  const host = createHost();
  let context;
  await host.load([
    {
      ...fixture(
        id,
        { capabilities: ['workspace.write'] },
        { activate: ctx => (context = ctx) }
      ),
      enabled: false,
    },
  ]);
  await host.start();
  host.binding.set(ws, 'live');
  const history = new Y.UndoManager(live.getMap('blocks'));
  const withHistory = count(live);
  const detach = host.binding.attach(live, history);
  assert.deepEqual(
    [count(live), count(ws.rootYDoc), listeners.size, updates.size],
    [withHistory, idle[1], idle[2], 0]
  );
  // The app itself still asks whether a note is there.
  assert.equal(host.binding.hasDocument('live'), true);
  assert.equal(host.binding.hasDocument('missing'), false);
  await host.enable(id, true);
  await host.activate(id);
  const events = [];
  context.docs.onDidChange(ws, event => events.push(event));
  live.getMap('blocks').get('a').set('prop:type', 'h1');
  assert.equal(events.length, 1);
  assert.equal(updates.size, 1);
  assert.ok(count(live) > withHistory);
  await host.enable(id, false);
  assert.deepEqual(
    [count(live), count(ws.rootYDoc), listeners.size, updates.size],
    [withHistory, idle[1], idle[2], 0]
  );
  detach();
  history.destroy();
  host.binding.set();
});

test('a concurrent record edit does not outlive the deleted block', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { live, doc, state } = await open(t);
  doc.transact(() => {
    doc.records('a').set('one', 1);
    doc.records('b').set('one', 1);
  });
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(live));
  peer.getMap(`ext:${id}:a`).set('late', 2);
  // Another build may keep data of its own under this prefix.
  peer.getMap(`ext:${id}:index`).set('kept', 3);
  live.transact(() => remove(live, 'a'), live.clientID);
  Y.applyUpdate(live, Y.encodeStateAsUpdate(peer));
  const records = live.getMap(`ext:${id}:a`);
  assert.deepEqual(records.toJSON(), { late: 2 });
  const wait = async minutes => {
    t.mock.timers.tick(minutes * 60_000);
    await settle();
  };
  await wait(5);
  assert.equal(records.size, 1);
  // An unfinished sync can still bring the block back.
  state.synced = false;
  await wait(60);
  assert.equal(records.size, 1);
  state.synced = true;
  await wait(60);
  assert.equal(records.size, 0);
  assert.equal(live.getMap(`ext:${id}:index`).get('kept'), 3);
  assert.equal(live.getMap(`ext:${id}:b`).get('one'), 1);
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(live));
  Y.applyUpdate(live, Y.encodeStateAsUpdate(peer));
  assert.deepEqual(peer.getMap(`ext:${id}:a`).toJSON(), {});
});

test('records stay while Undo or Redo on this device can bring the block back', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { live, doc, host } = await open(t);
  const history = new Y.UndoManager(live.getMap('blocks'), {
    trackedOrigins: new Set([live.clientID]),
  });
  t.after(host.binding.attach(live, history));
  const wait = async () => {
    t.mock.timers.tick(120 * 60_000);
    await settle();
  };
  live.transact(() => block(live, 'c', 'new'), live.clientID);
  doc.transact(() => doc.records('c').set('status', 'done'), { undo: 'none' });
  history.undo();
  assert.equal(live.getMap('blocks').has('c'), false);
  await wait();
  history.redo();
  assert.equal(doc.records('c').get('status'), 'done');
  history.undo();
  history.clear();
  Y.applyUpdate(live, new Uint8Array([0, 0]));
  live.getMap(`ext:${id}:c`).set('late', 1);
  await wait();
  assert.equal(live.getMap(`ext:${id}:c`).size, 0);
});

test('a read-only note keeps its orphaned records', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { live, host } = await open(t);
  host.binding.docPermission = async () => () => false;
  live.getMap(`ext:${id}:b`).set('x', 1);
  live.transact(() => live.getMap('blocks').delete('b'), 'nbstore', false);
  const peer = new Y.Doc();
  peer.getMap(`ext:${id}:b`).set('y', 1);
  Y.applyUpdate(live, Y.encodeStateAsUpdate(peer));
  const { size } = live.getMap(`ext:${id}:b`);
  t.mock.timers.tick(120 * 60_000);
  await settle();
  assert.equal(live.getMap(`ext:${id}:b`).size, size);
});

// These notes are neither shown nor indexed, so no editor has to be bundled.
const noEditor = {
  name: 'no-editor',
  setup(build) {
    build.onResolve(
      { filter: /blocksuite\/manager\/store$|^@affine\/reader$/ },
      ({ path }) => ({ path, namespace: 'no-editor' })
    );
    build.onLoad({ filter: /./, namespace: 'no-editor' }, () => ({
      contents: 'module.exports = {};',
    }));
  },
};
const app = await loadModule(
  './app-workspace.ts',
  {
    BUILD_CONFIG: { enablePlugins: true },
    // Timers of the store would keep the process alive.
    setTimeout: (...args) => setTimeout(...args).unref(),
    setInterval: (...args) => setInterval(...args).unref(),
  },
  {},
  { plugins: [noEditor], target: 'es2022' }
);

/** Browsers can take a while to open a database. */
class SlowStorage extends app.IndexedDBDocStorage {
  constructor(options) {
    super(options);
    const { connection } = this;
    const connect = connection.doConnect;
    connection.doConnect = async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 100));
      return connect.apply(connection, args);
    };
  }
}

/** The store that the app keeps in a worker. */
function openStore(t, name) {
  const { port1, port2 } = new MessageChannel();
  const options = { id: name, flavour: 'local', type: 'workspace' };
  const consumer = new app.StoreConsumer(
    [SlowStorage, app.IndexedDBDocSyncStorage],
    {
      local: {
        doc: { name: 'IndexedDBDocStorage', opts: options },
        docSync: { name: 'IndexedDBDocSyncStorage', opts: options },
      },
      remotes: {},
    }
  );
  consumer.bindConsumer(new app.OpConsumer(port1));
  const { docFrontend } = new app.StoreClient(new app.OpClient(port2));
  docFrontend.start();
  let ended;
  const close = () =>
    (ended ??= (async () => {
      docFrontend.stop();
      await consumer.destroy();
      port1.close();
      port2.close();
    })());
  t.after(close);
  return { docFrontend, close };
}

/** A plugin that listens from its start in this workspace. */
async function listening(t, space) {
  const host = createHost();
  const events = [];
  host.binding.set(space.ws);
  t.after(() => host.binding.set());
  const activate = ctx => {
    ctx.docs.onDidChange(space.ws, event => events.push(event));
    return ctx;
  };
  await host.load([fixture(id, {}, { activate })]);
  await host.start();
  return { host, ctx: await host.activate(id), events };
}

test('a plugin that starts before the database is open misses nothing', async t => {
  const written = new Y.Doc();
  const push = async ({ storage }) => {
    await storage.connection.waitForConnected();
    await storage.pushDocUpdate({
      docId: 'closed',
      bin: Y.encodeStateAsUpdate(written),
    });
  };
  block(written, 'a', 'one');
  const before = openStore(t, 'early');
  await push(before.docFrontend);
  // Stores of one page share their connection while it is open.
  await before.close();

  const space = workspace('early');
  space.add('closed', false);
  const { ctx, host, events } = await listening(t, space);
  host.binding.set();
  // From here on the database is still opening.
  const { docFrontend } = openStore(t, 'early');
  space.ws.engine.doc = docFrontend;
  host.binding.set(space.ws);
  ctx.docs.onDidChange(space.ws, event => events.push(event));
  const [blocks, versions] = await Promise.all([
    ctx.docs.readBlocks(space.ws, 'closed'),
    ctx.docs.versions(space.ws),
  ]);
  assert.deepEqual(
    blocks.map(({ id }) => id),
    ['a']
  );
  assert.deepEqual(Object.keys(versions), ['closed']);
  assert.deepEqual(events, []);

  block(written, 'b', 'two');
  await push(docFrontend);
  for (let i = 0; i < 200 && !events.length; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(
    events.map(({ docId, kind }) => [docId, kind]),
    [['closed', 'content']]
  );
});

test('waiting for the database ends with the workspace, and listens once', async t => {
  const space = workspace();
  space.add('closed', false);
  let open;
  space.ws.engine.doc.storage.connection = {
    waitForConnected: () => new Promise(resolve => (open = resolve)),
  };
  const { ctx, host, events } = await listening(t, space);
  ctx.docs.onDidChange(space.ws, () => {});
  space.edit(() => space.add('more', false));
  assert.equal(space.updates.size, 0);
  open();
  await settle();
  assert.equal(space.updates.size, 1);
  events.length = 0;
  space.stored('closed');
  assert.equal(events.length, 1);

  host.binding.set();
  host.binding.set(space.ws);
  ctx.docs.onDidChange(space.ws, () => {});
  host.binding.set();
  open();
  await settle();
  assert.equal(space.updates.size, 0);
  assert.equal(space.deletes.size, 0);
});

test('a database that did not open is asked again', async t => {
  const space = workspace();
  space.add('closed', false);
  let failed = false;
  space.ws.engine.doc.storage.connection = {
    async waitForConnected() {
      if (!failed) {
        failed = true;
        throw new Error('No answer');
      }
    },
  };
  t.mock.method(console, 'error', () => {});
  await listening(t, space);
  await settle();
  assert.equal(space.updates.size, 0);
  space.edit(() => space.add('more', false));
  await settle();
  assert.equal(space.updates.size, 1);
});

test('orphaned records are removed with the real store behind a worker', async t => {
  const { docFrontend } = openStore(t, 'orphans');
  const space = workspace();
  const spaceDoc = new Y.Doc({ guid: 'live' });
  space.add('live').spaceDoc = spaceDoc;
  space.ws.engine.doc = docFrontend;
  block(spaceDoc, 'a', 'one');
  block(spaceDoc, 'b', 'two');
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(spaceDoc));
  peer.getMap(`ext:${id}:a`).set('late', 1);
  docFrontend.connectDoc(spaceDoc);
  await docFrontend.waitForDocLoaded('live');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = createHost();
  host.binding.docPermission = async () => () => true;
  host.binding.set(space.ws, 'live');
  t.after(() => host.binding.set());
  spaceDoc.transact(() => remove(spaceDoc, 'a'), spaceDoc.clientID);
  Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(peer));
  const records = spaceDoc.getMap(`ext:${id}:a`);
  assert.equal(records.size, 1);
  await docFrontend.waitForUpdated('live');
  t.mock.timers.tick(31 * 60_000);
  for (let i = 0; i < 500 && records.size; i++) {
    await settle();
  }
  assert.equal(records.size, 0);
});

// The app opens a workspace first and reads its note list afterwards.
async function openApp(t, options = {}, engine = {}) {
  const rootDoc = new Y.Doc();
  const docCollection = new app.WorkspaceImpl({
    id: 'notes',
    rootDoc,
    ...options,
  });
  const host = createHost();
  await host.load([
    fixture(
      id,
      { capabilities: ['workspace.write'] },
      { activate: ctx => ctx }
    ),
  ]);
  await host.start();
  const ctx = await host.activate(id);
  const ws = {
    id: 'notes',
    rootYDoc: rootDoc,
    docCollection,
    engine: { doc: { waitForDocLoaded: async () => {}, ...engine } },
  };
  host.binding.set(ws);
  const events = [];
  ctx.docs.onDidChange(ws, event => events.push(event));
  t.after(() => {
    host.binding.set();
    docCollection.dispose();
  });
  return {
    rootDoc,
    docCollection,
    take: () =>
      events.splice(0).map(({ docId, kind, source }) => [docId, kind, source]),
  };
}

function stored(...ids) {
  const collection = new app.WorkspaceImpl({
    id: 'notes',
    rootDoc: new Y.Doc(),
  });
  collection.meta.initialize();
  ids.forEach(key => collection.createDoc(key));
  return collection;
}

test('the notes of a workspace that is still loading are not new', async t => {
  const saved = stored('one', 'two');
  const { rootDoc, docCollection, take } = await openApp(t);
  const load = () =>
    Y.applyUpdate(
      rootDoc,
      Y.encodeStateAsUpdate(saved.doc),
      'nbstore-frontend'
    );
  // The app may already have written something of its own.
  rootDoc.getMap('settings').set('opened', true);
  load();
  assert.deepEqual(take(), [
    ['one', 'metadata', 'remote'],
    ['two', 'metadata', 'remote'],
  ]);
  saved.createDoc('three');
  load();
  assert.deepEqual(take(), [['three', 'created', 'remote']]);
  docCollection.createDoc('four');
  assert.deepEqual(take(), [['four', 'created', 'user']]);
});

test('a note list from the server is only news once it was there', async t => {
  const state = (ready, ...ids) => ({
    ready,
    docs: ids.map(docId => ({ docId, timestamp: 1, lifecycle: null })),
  });
  const inventory$ = new app.BehaviorSubject(null);
  const { rootDoc, take } = await openApp(
    t,
    { inventory$ },
    { workspaceState$: inventory$ }
  );
  inventory$.next(state(false));
  inventory$.next(state(true, 'one', 'two'));
  assert.deepEqual(take(), [
    ['one', 'metadata', 'unknown'],
    ['two', 'metadata', 'unknown'],
  ]);
  const saved = stored('one', 'two');
  saved.meta.setDocMeta('one', { title: 'First' });
  Y.applyUpdate(rootDoc, Y.encodeStateAsUpdate(saved.doc), 'nbstore-frontend');
  assert.deepEqual(take(), [['one', 'metadata', 'remote']]);
  inventory$.next(state(true, 'one', 'two', 'three'));
  assert.deepEqual(take(), [['three', 'created', 'unknown']]);
});

test('a note that the user creates is theirs, also in a list from the server', async t => {
  // As the store reports them: the state of the server, or none so far.
  const workspaceState$ = new app.BehaviorSubject(null);
  const saving = [];
  const frontend = new app.DocFrontend(
    {},
    {
      workspaceState$,
      createDoc: () => new Promise(resolve => saving.push(resolve)),
    }
  );
  const server = (ready, ...docs) =>
    workspaceState$.next({
      ready,
      cacheToken: 1,
      clocks: {},
      docs: docs.map(([docId, pendingCreate = false]) => ({
        docId,
        timestamp: 1,
        lifecycle: null,
        lifecycleChangedAt: null,
        pendingCreate,
      })),
    });
  const { take } = await openApp(
    t,
    { inventory$: frontend.workspaceState$ },
    {
      workspaceState$: frontend.workspaceState$,
      isCreatingDoc: key => frontend.isCreatingDoc(key),
    }
  );
  const saved = async () => {
    saving.shift()();
    await settle();
  };
  // Offline, on a device that never had the list.
  const first = frontend.createDoc('first');
  assert.deepEqual(take(), [['first', 'created', 'user']]);
  server(false, ['first', true]);
  await saved();
  await first;
  // Another session created "offline" and has not reached the server either.
  server(true, ['first', true], ['old'], ['offline', true]);
  assert.deepEqual(take(), [
    ['old', 'metadata', 'unknown'],
    ['offline', 'metadata', 'unknown'],
  ]);
  const second = frontend.createDoc('second');
  assert.deepEqual(take(), [['second', 'created', 'user']]);
  server(true, ['first'], ['old'], ['offline'], ['second', true]);
  await saved();
  await second;
  server(true, ['first'], ['old'], ['offline'], ['second']);
  assert.deepEqual(take(), []);
  // By a colleague, or in another tab of this browser.
  server(true, ['first'], ['old'], ['offline'], ['second'], ['theirs']);
  assert.deepEqual(take(), [['theirs', 'created', 'unknown']]);
});
