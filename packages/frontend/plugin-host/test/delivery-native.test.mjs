import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHost, fixture, id } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

// The store retries after seconds. Its clock runs faster here, and its timers
// do not keep the process alive.
const speed = 20;
const app = await loadModule(
  './store-worker.ts',
  {
    BUILD_CONFIG: {},
    setTimeout: (run, ms = 0) => setTimeout(run, ms / speed).unref(),
    setInterval: (run, ms = 0) => setInterval(run, ms / speed).unref(),
  },
  {},
  { target: 'es2022' }
);
const named = (name, message) => Object.assign(new Error(message), { name });

async function until(check, message) {
  for (let i = 0; i < 400; i++) {
    if (await check()) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(message ?? check.toString());
}

let spaces = 0;
/** One device with the real store behind a worker, and a server to fail. */
async function open(t, { inventory = false } = {}) {
  const space = `delivery-${++spaces}`;
  // What the disk and the server answer instead of doing their work.
  const faults = { disk: undefined, server: undefined, access: undefined };
  const ended = Promise.withResolvers();
  const server = { docs: ['note', 'other'], remote: undefined };
  class Disk extends app.IndexedDBDocStorage {
    static identifier = 'Disk';
    async pushDocUpdate(update, origin) {
      const fault = !origin?.startsWith('sync:') && faults.disk?.(update);
      if (fault) {
        throw fault;
      }
      return super.pushDocUpdate(update, origin);
    }
  }
  class Server extends app.IndexedDBDocStorage {
    static identifier = 'Server';
    workspaceStateScope = inventory ? 'account' : undefined;
    constructor(options) {
      super(options);
      server.remote = this;
    }
    async pushDocUpdate(update, origin) {
      const fault = await Promise.race([
        ended.promise,
        faults.server?.(update),
      ]);
      if (fault) {
        throw fault;
      }
      return super.pushDocUpdate(update, origin);
    }
    async getWorkspaceState() {
      if (faults.access) {
        throw faults.access;
      }
      return {
        docs: server.docs.map(docId => ({
          docId,
          timestamp: 1,
          lifecycle: null,
          lifecycleChangedAt: null,
        })),
        clocks: {},
      };
    }
    subscribeWorkspaceStateInvalidation(changed) {
      server.invalidate = changed;
      return () => {};
    }
  }
  const local = { id: space, flavour: 'local', type: 'workspace' };
  const remote = { ...local, flavour: 'cloud' };
  const consumer = new app.StoreConsumer(
    [Disk, Server, app.IndexedDBDocSyncStorage],
    {
      local: {
        doc: { name: 'Disk', opts: local },
        docSync: { name: 'IndexedDBDocSyncStorage', opts: local },
      },
      remotes: { cloud: { doc: { name: 'Server', opts: remote } } },
    }
  );
  const { port1, port2 } = new MessageChannel();
  consumer.bindConsumer(new app.OpConsumer(port1));
  const { docFrontend } = new app.StoreClient(new app.OpClient(port2));
  docFrontend.start();
  const rootYDoc = new Y.Doc({ guid: space });
  rootYDoc.getMap('meta').set('name', 'Test');
  const docs = new Map();
  for (const guid of ['note', 'other']) {
    const spaceDoc = new Y.Doc({ guid });
    spaceDoc.getMap('blocks').set(
      'a',
      new Y.Map([
        ['sys:flavour', 'affine:paragraph'],
        ['prop:text', new Y.Text('one')],
      ])
    );
    docs.set(guid, { loaded: true, spaceDoc });
  }
  const ws = {
    id: space,
    rootYDoc,
    docCollection: {
      docs,
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
    engine: { doc: docFrontend },
  };
  for (const doc of [rootYDoc, ...[...docs.values()].map(d => d.spaceDoc)]) {
    docFrontend.connectDoc(doc);
  }
  const host = createHost();
  await host.load([
    fixture(
      id,
      { capabilities: ['workspace.write', 'storage'] },
      { activate: ctx => ctx }
    ),
  ]);
  await host.start();
  host.binding.set(ws, 'note');
  host.binding.canWriteWorkspace = true;
  const ctx = await host.activate(id);
  t.after(async () => {
    host.binding.set();
    docFrontend.stop();
    ended.resolve(new Error('Test ended'));
    await consumer.destroy();
    port1.close();
    port2.close();
  });
  const doc = await ctx.docs.current();
  await docFrontend.waitForSynced('note');
  await docFrontend.waitForSynced('other');
  await docFrontend.waitForSynced(space);
  const states = [];
  doc.watchDelivery(state => states.push(state));
  return {
    host,
    ctx,
    doc,
    docs,
    ws,
    faults,
    server,
    docFrontend,
    states,
    last: () => states.at(-1),
    write: (value, block = 'a') =>
      doc.transact(() => doc.records(block).set('key', value)),
    saved: async (storage, guid = 'note') => {
      const copy = new Y.Doc();
      const record = await storage.getDoc(guid);
      if (record) {
        Y.applyUpdate(copy, record.bin);
      }
      return copy.getMap(`ext:${id}:a`).get('key');
    },
    disk: consumer.docStorage,
  };
}

test('a write is counted on this device first and on the server afterwards', async t => {
  const app = await open(t);
  assert.deepEqual(app.states, [
    {
      status: 'idle',
      pending: 0,
      savedLocally: 0,
      completed: 0,
      lastLocalMs: null,
      lastBatchMs: null,
      error: null,
    },
  ]);
  const release = Promise.withResolvers();
  app.faults.server = () => release.promise;
  app.write(1);
  assert.equal(app.last().status, 'saving');
  await until(() => app.last().savedLocally === 1);
  assert.equal(app.last().status, 'syncing');
  assert.equal(app.last().pending, 1);
  assert(Number.isFinite(app.last().lastLocalMs));
  assert.equal(await app.saved(app.disk), 1);
  // A later write does not wait for the first one to reach the server.
  app.write(2);
  assert.equal(app.last().status, 'saving');
  await until(() => app.last().savedLocally === 2);
  assert.equal(app.last().completed, 0);
  release.resolve();
  await until(() => app.last().completed === 2);
  assert.equal(app.last().status, 'idle');
  assert.equal(app.last().pending, 0);
  assert.equal(await app.saved(app.server.remote), 2);
});

test('an unreachable server is reported while writes wait, and clears by itself', async t => {
  const app = await open(t);
  app.faults.server = () => new Error('Network down');
  app.write(1);
  await until(() => app.last().status === 'offline');
  assert.equal(app.last().error.code, 'offline');
  assert.equal(app.last().error.message, 'Network down');
  assert.equal(app.last().savedLocally, 1);
  assert.equal(app.last().completed, 0);
  app.faults.server = undefined;
  await until(() => app.last().status === 'idle');
  assert.equal(app.last().error, null);
  assert.equal(app.last().completed, 1);
  assert.equal(await app.saved(app.server.remote), 1);
});

test('a refused write is reported as a lasting failure', async t => {
  const app = await open(t);
  app.faults.server = () => named('DOC_ACTION_DENIED', 'No permission');
  app.write(1);
  await until(() => app.last().status === 'failed');
  assert.equal(app.last().error.code, 'permission_denied');
  assert.equal(app.last().completed, 0);
  assert.equal(app.last().pending, 1);
  await assert.rejects(app.doc.whenSynced(), { code: 'permission_denied' });
  await app.doc.whenSynced({ stage: 'local' });
});

for (const reason of ['access ends', 'the note leaves the list']) {
  test(`with a server list, ${reason} while a write waits is no delivery`, async t => {
    const app = await open(t, { inventory: true });
    const reached = Promise.withResolvers();
    const release = Promise.withResolvers();
    app.faults.server = () => {
      reached.resolve();
      return release.promise;
    };
    app.write(1);
    await reached.promise;
    if (reason === 'access ends') {
      app.faults.access = named('SPACE_ACCESS_DENIED', 'Access ended');
    } else {
      app.server.docs = ['other'];
    }
    app.server.invalidate();
    release.resolve(named('SPACE_ACCESS_DENIED', 'Access ended'));
    await until(() => app.last().status === 'failed');
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(app.last().completed, 0);
    assert.equal(app.last().pending, 1);
    assert.equal(app.last().error.code, 'permission_denied');
    await assert.rejects(app.doc.whenSynced(), { code: 'permission_denied' });
    assert.equal(await app.saved(app.server.remote), undefined);
  });
}

test('a full disk is reported, the edit is kept and saved later, and other notes go on', async t => {
  t.mock.method(console, 'error', () => {});
  const app = await open(t);
  app.faults.disk = ({ docId }) =>
    docId === 'note' && named('QuotaExceededError', 'No space left');
  const sync = [];
  app.doc.watchSync(state => sync.push(state));
  app.write(1);
  await until(() => app.last().status === 'failed');
  assert.equal(app.last().error.code, 'quota');
  assert.equal(app.last().error.message, 'No space left');
  assert.equal(app.last().savedLocally, 0);
  await until(() => sync.at(-1)?.localErrorMessage === 'No space left');
  assert.equal(sync.at(-1).updating, true);
  await assert.rejects(app.doc.whenSynced({ stage: 'local' }), {
    code: 'quota',
  });
  app.docs.get('other').spaceDoc.getMap(`ext:${id}:a`).set('key', 'fine');
  await until(
    async () => (await app.saved(app.server.remote, 'other')) === 'fine'
  );
  // Changes from the server still arrive.
  const peer = new Y.Doc();
  peer.getMap('peer').set('hello', 1);
  await app.disk.pushDocUpdate(
    { docId: 'note', bin: Y.encodeStateAsUpdate(peer) },
    'sync:test'
  );
  const { spaceDoc } = app.docs.get('note');
  await until(() => spaceDoc.getMap('peer').get('hello') === 1);
  app.write(2);
  app.faults.disk = undefined;
  await until(() => app.last().status === 'idle');
  assert.equal(app.last().error, null);
  assert.equal(app.last().completed, 2);
  assert.equal(await app.saved(app.disk), 2);
  assert.equal(await app.saved(app.server.remote), 2);
  await until(() => sync.at(-1).localErrorMessage === null);
});

test('one write can be awaited on this device or on the server', async t => {
  const app = await open(t);
  const release = Promise.withResolvers();
  app.faults.server = () => release.promise;
  app.write(1);
  let delivered = false;
  const server = app.doc.whenSynced().then(() => (delivered = true));
  await app.doc.whenSynced({ stage: 'local' });
  assert.equal(await app.saved(app.disk), 1);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(delivered, false);
  const stop = new AbortController();
  const cancelled = app.doc.whenSynced({ signal: stop.signal });
  stop.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  release.resolve();
  await server;
  assert.equal(await app.saved(app.server.remote), 1);
  await assert.rejects(app.doc.whenSynced({ stage: 'peer' }), {
    code: 'invalid',
  });
  app.faults.server = () => new Promise(() => {});
  app.write(2);
  const closed = app.doc.whenSynced();
  // Let the wait begin before the workspace closes.
  await new Promise(resolve => setTimeout(resolve, 20));
  app.host.binding.set();
  await assert.rejects(closed, { name: 'AbortError' });
});

test('Undo and Redo of plugin edits count, and edits by others do not', async t => {
  const app = await open(t);
  const { spaceDoc } = app.docs.get('note');
  const undo = new Y.UndoManager(spaceDoc.getMap('blocks'));
  t.after(app.host.binding.attach(spaceDoc, undo));
  const settled = async count => {
    await until(() => app.last().completed === count);
    assert.equal(app.last().pending, 0);
  };
  app.write(1);
  await settled(1);
  undo.undo();
  assert.equal(app.last().pending, 1);
  await settled(2);
  undo.redo();
  await settled(3);
  undo.stopCapturing();
  app.doc.transact(() => app.doc.setText('a', 'two'));
  await settled(4);
  undo.undo();
  assert.equal(app.doc.block('a').text, 'one');
  await settled(5);
  // The user types, another plugin writes, and a peer changes our records.
  undo.stopCapturing();
  const others = spaceDoc.getMap('blocks');
  others.set(
    'b',
    new Y.Map([
      ['sys:flavour', 'affine:paragraph'],
      ['prop:text', new Y.Text('mine')],
    ])
  );
  spaceDoc.getMap('ext:org.example.test.more:a').set('key', 1);
  const peer = new Y.Doc();
  peer.getMap(`ext:${id}:a`).set('peer', 1);
  Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(peer));
  assert.equal(app.last().pending, 0);
  // Deleting a block with its records changes this plugin's data.
  app.host.binding.transact(spaceDoc, 'org.example.other', () => {
    others.delete('a');
  });
  await until(() => app.last().completed === 6);
});

test('Undo of an edit from before the watch counts', async t => {
  const app = await open(t);
  const { spaceDoc } = app.docs.get('note');
  const undo = new Y.UndoManager(spaceDoc.getMap('blocks'));
  t.after(app.host.binding.attach(spaceDoc, undo));
  app.doc.transact(() => app.doc.setText('a', 'two'));
  await app.doc.whenSynced();
  // The user opens the status panel only now. It has its own handle.
  const states = [];
  const { current } = app.ctx.workspaces;
  const later = await app.ctx.docs.get(current, 'note');
  later.watchDelivery(state => states.push(state));
  assert.equal(states.at(-1).pending, 0, 'Earlier changes do not count');
  app.faults.server = () => new Error('Server down');
  undo.undo();
  assert.equal(app.doc.block('a').text, 'one');
  assert.equal(states.at(-1).pending, 1);
  app.faults.server = undefined;
  await until(() => states.at(-1).completed === 1);
  undo.redo();
  await until(() => states.at(-1).completed === 2);
  // What only the user wrote still does not count.
  undo.stopCapturing();
  spaceDoc.getMap('blocks').set('b', new Y.Map());
  undo.undo();
  assert.equal(states.at(-1).pending, 0);
});

test('workspace storage reports the delivery of its own writes', async t => {
  const app = await open(t);
  const { workspace } = app.ctx.storage;
  const states = [];
  const changes = [];
  const token = workspace.watchDelivery(state => states.push(state));
  workspace.onDidChange((keys, { local }) => changes.push([keys, local]));
  const release = Promise.withResolvers();
  app.faults.server = () => release.promise;
  app.ws.rootYDoc.getMap('settings').set('theme', 'dark');
  assert.equal(states.length, 1);
  workspace.set('cards', { due: 1 });
  assert.equal(states.at(-1).status, 'saving');
  await workspace.whenSynced({ stage: 'local' });
  await until(() => states.at(-1).status === 'syncing');
  assert.equal(app.last().pending, 0, 'The note has nothing to deliver');
  release.resolve();
  await workspace.whenSynced();
  await until(() => states.at(-1).completed === 1);
  assert.equal(states.at(-1).status, 'idle');
  const peer = new Y.Doc();
  peer.getMap('plugin:' + id).set('cards', { due: 2 });
  Y.applyUpdate(app.ws.rootYDoc, Y.encodeStateAsUpdate(peer));
  assert.deepEqual(
    changes.map(([keys]) => keys),
    changes.map(() => ['cards'])
  );
  assert.equal(changes[0][1], true);
  assert(changes.slice(1).every(([, local]) => !local));
  // Another workspace starts from zero.
  app.host.binding.set({ ...app.ws, id: 'second', rootYDoc: new Y.Doc() });
  assert.equal(states.at(-1).completed, 0);
  assert.equal(states.at(-1).status, 'idle');
  token.dispose();
  const { length } = states;
  app.host.binding.set();
  assert.equal(states.length, length);
});
