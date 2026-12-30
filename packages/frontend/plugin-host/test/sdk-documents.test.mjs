import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import { createHost, fixture, id } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

async function setup(t, capabilities = ['workspace.write']) {
  const runtime = createHost();
  const spaceDoc = new Y.Doc();
  const blocks = spaceDoc.getMap('blocks');
  for (const [key, value] of [
    ['a', 'one two'],
    ['b', '👍 three'],
  ]) {
    blocks.set(
      key,
      new Y.Map([
        ['sys:flavour', 'affine:paragraph'],
        ['prop:text', new Y.Text(value)],
      ])
    );
  }
  const changed = new EventEmitter();
  const ws = {
    id: 'notes',
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs: new Map([['note', { loaded: true, spaceDoc }]]),
      slots: {
        docListUpdated: {
          subscribe(fn) {
            changed.on('list', fn);
            return { unsubscribe: () => changed.off('list', fn) };
          },
        },
      },
    },
    engine: {
      doc: {
        waitForDocLoaded: async () => {},
        docState$: () => ({
          subscribe(fn) {
            changed.on('sync', fn);
            return { unsubscribe: () => changed.off('sync', fn) };
          },
        }),
      },
    },
  };
  const awareness = new EventEmitter();
  const self = {};
  const states = new Map([[1, self]]);
  Object.assign(awareness, {
    clientID: 1,
    getStates: () => states,
    getLocalState: () => self,
    setLocalStateField: (key, value) => {
      self[key] = value;
    },
  });
  const store = { spaceDoc, awarenessStore: { awareness }, readonly: false };
  runtime.binding.editor = () => ({ store });
  runtime.binding.set(ws, 'note');
  await runtime.load([fixture(id, { capabilities }, { activate: ctx => ctx })]);
  await runtime.start();
  const ctx = await runtime.activate(id);
  const doc = await ctx.docs.current();
  t.after(() => {
    runtime.binding.set();
    for (const item of ws.docCollection.docs.values()) {
      item.spaceDoc.destroy();
    }
    ws.rootYDoc.destroy();
  });
  return {
    runtime,
    ws,
    doc,
    ctx,
    store,
    awareness,
    states,
    self,
    changed,
    blocks,
    spaceDoc,
  };
}

test('multi-block edits reject the entire stale, overlapping or split-surrogate batch then undo as one', async t => {
  const { runtime, doc, spaceDoc, blocks } = await setup(t);
  const undo = new Y.UndoManager(blocks);
  const detach = runtime.binding.attach(spaceDoc, undo);
  const a = { id: 'a', start: 0, expected: 'one', replacement: '1' };
  const b = { id: 'b', start: 3, expected: 'three', replacement: '3' };
  assert.throws(() => doc.applyTextEdits([a]), /transact/);
  for (const [invalid, reason] of [
    [{ ...b, expected: 'other' }, /changed/],
    [{ ...b, start: 1, expected: '' }, /Unicode/],
    [{ ...a, start: 1, expected: 'ne' }, /Overlapping/],
  ]) {
    assert.throws(
      () => doc.transact(() => doc.applyTextEdits([a, invalid])),
      reason
    );
    assert.equal(doc.block('a').text, 'one two');
    assert.equal(undo.undoStack.length, 0);
  }
  doc.transact(() =>
    doc.applyTextEdits([
      a,
      b,
      { ...a, start: 4, expected: 'two', replacement: '2' },
    ])
  );
  assert.deepEqual(
    doc.blocks().map(block => block.text),
    ['1 2', '👍 3']
  );
  undo.undo();
  assert.deepEqual(
    doc.blocks().map(block => block.text),
    ['one two', '👍 three']
  );
  detach();
  undo.destroy();
});

test('multi-selection notifications are detached, include intervening blocks and detect drift', async t => {
  const { runtime, ctx } = await setup(t);
  const selection = ['a', 'b', 'c'].map(key => ({
    id: key,
    doc: 'note',
    workspace: 'notes',
    writable: true,
    offset: 0,
    length: 1,
    selected: key,
    flavour: 'affine:paragraph',
  }));
  runtime.actions.read = () => selection;
  const events = [];
  ctx.selection.onDidChangeAll(targets => events.push(targets));
  runtime.actions.selectionChanged.emit();
  assert.deepEqual(events[0], selection);
  assert(ctx.selection.isCurrent(events[0]));
  selection[1].selected = 'edited';
  assert.equal(events[0][1].selected, 'b');
  assert(!ctx.selection.isCurrent(events[0]));
  assert.deepEqual(ctx.commands.available('mobile'), []);
});

test('scans handle stale results, missing local data, and stop on abort or same-id reopen', async t => {
  const { ctx, runtime, ws, changed } = await setup(t);
  const held = Promise.withResolvers();
  ws.engine.doc.storage = {
    subscribeDocUpdate: () => () => {},
    getDoc: async key => (key === 'slow' ? held.promise : null),
  };
  for (const key of ['second', 'missing', 'slow']) {
    ws.docCollection.docs.set(key, {
      loaded: key === 'second',
      spaceDoc: new Y.Doc(),
      load: assert.fail,
    });
  }
  changed.emit('list');
  assert.throws(() => ctx.docs.scan(ws, { concurrency: 9 }), /concurrency/);
  const iter = ctx.docs.scan(ws, {
    ids: ['note', 'second', 'second', 'missing'],
    textRuns: true,
  });
  const first = (await iter.next()).value;
  assert.equal(first.status, 'ready');
  assert.equal(first.blocks[0].textRuns[0].insert, 'one two');
  ws.docCollection.docs
    .get('second')
    .spaceDoc.getMap('blocks')
    .set('new', new Y.Map());
  assert.equal((await iter.next()).value.status, 'changed');
  assert.equal((await iter.next()).value.status, 'missing');
  assert.equal((await iter.next()).done, true);
  const abort = new AbortController();
  const pending = ctx.docs
    .scan(ws, { ids: ['slow'], signal: abort.signal })
    .next();
  abort.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  const old = ctx.docs.scan(ws, { ids: ['slow'] }).next();
  runtime.binding.set();
  runtime.binding.set(ws, 'note');
  await assert.rejects(old, { name: 'AbortError' });
  held.resolve(null);
});

test('cancelling scans interrupts engine waits and skips decoding a pending storage response', async t => {
  const { ctx, ws, changed } = await setup(t);
  let decoded = false;
  const slow = Promise.withResolvers();
  ws.engine.doc.storage = {
    subscribeDocUpdate: () => () => {},
    getDoc: () => slow.promise,
  };
  ws.docCollection.docs.set('slow', {
    loaded: false,
    spaceDoc: new Y.Doc(),
    load: assert.fail,
  });
  changed.emit('list');
  let waiting;
  ws.engine.doc.waitForDocLoaded = (_, signal) =>
    new Promise((_, reject) => {
      waiting = signal;
      signal.addEventListener('abort', () => reject(signal.reason));
    });
  const controller = new AbortController();
  const scan = ctx.docs.scan(ws, { signal: controller.signal }).next();
  controller.abort();
  await assert.rejects(scan, { name: 'AbortError' });
  assert(waiting.aborted);
  slow.resolve({
    get bin() {
      decoded = true;
      return new Uint8Array();
    },
  });
  await new Promise(setImmediate);
  assert(!decoded);
});

test('record events distinguish remote keys, local writes and snapshot restores; cleanup on removal', async t => {
  const { doc, spaceDoc, blocks, changed, ctx } = await setup(t);
  const events = [];
  const sync = [];
  const start = ctx.diagnostics.snapshot().subscriptions;
  doc.watchRecords('a', event => events.push(event));
  doc.watchSync(state => sync.push(state));
  changed.emit('sync', { synced: true, updating: false });
  const remote = new Y.Doc();
  remote.getMap(`ext:${id}:a`).set('one', 5);
  Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(remote));
  doc.transact(() => {
    doc.records('a').delete('one');
    doc.records('a').set('two', 6);
    doc.records('b').set('ignore', 9);
  });
  const saved = new Y.Map();
  spaceDoc.getMap(`ext:${id}`).set('a', saved);
  saved.set('older', 8);
  const user = { local: true, source: 'user', self: false };
  assert.deepEqual(events, [
    {
      keys: ['one'],
      reset: false,
      local: false,
      source: 'remote',
      self: false,
    },
    {
      keys: ['one', 'two'],
      reset: false,
      local: true,
      source: 'plugin',
      self: true,
    },
    { keys: [], reset: true, ...user },
    { keys: [], reset: true, ...user },
  ]);
  blocks.delete('a');
  // Undo can bring the block back, so the subscription waits for it.
  assert.equal(ctx.diagnostics.snapshot().subscriptions, start + 2);
  spaceDoc.getMap(`ext:${id}:a`).set('no-notification', 1);
  assert.equal(events.length, 4);
  changed.emit('sync', { synced: false, syncRetrying: true });
  assert.equal(sync.length, 2);
  remote.destroy();
});

test('records of a block that others deleted and restored at once are reset', async t => {
  const { doc, spaceDoc } = await setup(t);
  doc.transact(() => doc.records('a').set('one', 1));
  const peer = new Y.Doc();
  t.after(() => peer.destroy());
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(spaceDoc));
  const events = [];
  doc.watchRecords('a', event => events.push(event));
  const theirs = peer.getMap('blocks');
  const records = peer.getMap(`ext:${id}:a`);
  const history = new Y.UndoManager([theirs, records]);
  peer.transact(() => {
    theirs.delete('a');
    records.clear();
  });
  history.undo();
  records.set('one', 2);
  Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(peer));
  assert.equal(doc.records('a').get('one'), 2);
  const remote = { local: false, source: 'remote', self: false };
  assert.deepEqual(events.splice(0), [{ keys: [], reset: true, ...remote }]);
  records.set('one', 3);
  Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(peer));
  assert.deepEqual(events, [{ keys: ['one'], reset: false, ...remote }]);
});

test('register each new record root only once while retaining Undo and Redo', async t => {
  const { runtime, blocks, spaceDoc } = await setup(t);
  const undo = new Y.UndoManager(blocks);
  const add = t.mock.method(undo, 'addToScope');
  const detach = runtime.binding.attach(spaceDoc, undo);
  try {
    for (let i = 0; i < 128; i++) {
      runtime.binding.transact(spaceDoc, id, () => {
        spaceDoc.getMap(`ext:${id}:${i}`).set('value', i);
      });
    }
    assert.equal(add.mock.callCount(), 128);
    const last = spaceDoc.getMap(`ext:${id}:127`);
    undo.undo();
    assert.equal(last.size, 0);
    undo.redo();
    assert.equal(last.get('value'), 127);
  } finally {
    detach();
    undo.destroy();
  }
});

test('block and workspace enumeration preserves every first-level JSON field', async t => {
  const { doc, ctx } = await setup(t, ['workspace.write', 'storage']);
  const records = doc.records('a');
  const storage = ctx.storage.workspace;
  for (const key of ['__proto__', 'constructor', 'hasOwnProperty']) {
    doc.transact(() => records.set(key, { key }));
    storage.set(key, { key });
    for (const collection of [records, storage]) {
      const entries = collection.entries();
      assert(Object.hasOwn(entries, key));
      entries[key].key = 'detached';
      assert.deepEqual(collection.get(key), { key });
    }
  }
});

test('block records preserve snapshot data, null overrides, and independent first edits in either order', async t => {
  const { doc, spaceDoc } = await setup(t);
  assert(!('ext' in doc));
  const saved = new Y.Map([
    ['label', 'from snapshot'],
    ['hidden', 3],
  ]);
  spaceDoc.getMap(`ext:${id}`).set('a', saved);
  const records = doc.records('a');
  const before = Y.encodeStateVector(spaceDoc);
  assert.equal(records.get('label'), 'from snapshot');
  assert.deepEqual(Y.encodeStateVector(spaceDoc), before);
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(spaceDoc));
  peer.getMap(`ext:${id}:a`).set('peer', 'remote');
  doc.transact(() => {
    records.set('hidden', null);
    records.set('mine', 'local');
  });
  const local = Y.encodeStateAsUpdate(spaceDoc);
  Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(peer));
  Y.applyUpdate(peer, local);
  assert.deepEqual(records.entries(), {
    label: 'from snapshot',
    hidden: null,
    mine: 'local',
    peer: 'remote',
  });
  assert.equal(records.get('hidden'), null);
  assert.equal(records.keys().length, 4);
  assert.deepEqual(peer.getMap(`ext:${id}:a`).toJSON(), {
    hidden: null,
    mine: 'local',
    peer: 'remote',
  });
  doc.transact(() => records.delete('hidden'));
  assert.equal(records.get('hidden'), undefined);
  assert(!records.keys().includes('hidden'));
  peer.destroy();
});

test('presence distinguishes connectivity loss from explicit departure without storing cursor history', async t => {
  const { doc, runtime, awareness, states, self, spaceDoc } = await setup(t);
  const events = [];
  const before = Y.encodeStateVector(spaceDoc);
  assert.deepEqual(doc.presence.peers('a'), []);
  assert.equal(self[id], undefined);
  const first = doc.presence.join('a', event => events.push(event));
  first.update({ blockId: 'wrong', pointer: { x: 25, y: 7 } });
  assert.equal(self[id].blockId, 'a');
  assert.throws(() => first.update({ data: 'x'.repeat(8192) }), /8 KiB/);
  const notify = () =>
    awareness.emit('change', { added: [], updated: [2], removed: [] });
  states.set(2, {
    user: { name: 'Alice' },
    [id]: { blockId: 'a', pointer: { x: 33 } },
  });
  notify();
  assert.equal(events.at(-1).peers[0].name, 'Alice');
  events.at(-1).peers[0].data.pointer.x = -1;
  assert.equal(states.get(2)[id].pointer.x, 33);
  states.delete(2);
  notify();
  const [{ since, ...lost }] = events.at(-1).disconnected;
  assert.deepEqual(events.at(-1).peers, []);
  assert.deepEqual(lost, { id: '2', name: 'Alice' });
  assert(Math.abs(Date.now() - since) < 10_000);
  states.set(2, { [id]: null });
  notify();
  assert.deepEqual(events.at(-1).disconnected, []);
  const second = doc.presence.join('b', () => {});
  first.dispose();
  assert.equal(self[id].blockId, 'b');
  assert.throws(() => first.update({}), /closed/);
  runtime.binding.set(runtime.binding.workspace);
  assert.equal(self[id], null);
  assert.equal(awareness.listenerCount('change'), 0);
  assert.throws(() => second.update({}), /closed/);
  assert.deepEqual(Y.encodeStateVector(spaceDoc), before);
});

test('read-only clients can inspect peers but cannot publish', async t => {
  const { doc, self } = await setup(t, []);
  assert.deepEqual(doc.presence.peers('a'), []);
  assert.throws(() => doc.presence.join('a', assert.fail), /Read-only/);
  assert.equal(self[id], undefined);
});

test('host renews idle presence, retains pointer and stops on replacement or permission loss', async t => {
  const { doc, self, store, awareness, spaceDoc } = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const before = Y.encodeStateVector(spaceDoc);
  const first = doc.presence.join('a', () => {});
  const cursor = { x: 10 };
  first.update({ cursor });
  cursor.x = 0;
  for (const ms of [1000, 10000, 10000, 10000, 10000]) {
    const previous = self[id];
    t.mock.timers.tick(ms);
    assert.notDeepEqual(self[id], previous);
    assert.equal(self[id].session, previous.session);
    assert.equal(self[id].cursor.x, 10);
  }
  const second = doc.presence.join('a', () => {});
  assert.equal(awareness.listenerCount('change'), 1);
  assert.throws(() => first.update({}), /closed/);
  store.readonly = true;
  t.mock.timers.tick(1000);
  assert.equal(self[id], null);
  assert.equal(awareness.listenerCount('change'), 0);
  assert.throws(() => second.update({}), /closed/);
  assert.deepEqual(Y.encodeStateVector(spaceDoc), before);
});

test('delivery separates overlapping writes and aborts a pending barrier on close', async t => {
  const { doc, ws, runtime, spaceDoc } = await setup(t);
  const waits = [];
  ws.engine.doc.waitForSynced = (key, signal) => {
    assert.equal(key, 'note');
    const promise = Promise.withResolvers();
    waits.push({ ...promise, signal });
    return promise.promise;
  };
  const events = [];
  doc.watchDelivery(event => events.push(event));
  events[0].pending = 100;
  doc.transact(() => {});
  spaceDoc.getMap('other').set('a', 1);
  assert.equal(events.length, 1);
  const records = doc.records('a');
  doc.transact(() => records.set('a', 1));
  await new Promise(setImmediate);
  doc.transact(() => records.set('a', 2));
  doc.transact(() => records.set('a', 3));
  assert.equal(waits.length, 1);
  assert.equal(events.at(-1).pending, 3);
  waits[0].resolve();
  await new Promise(setImmediate);
  assert.equal(waits.length, 2);
  assert.equal(events.at(-1).pending, 2);
  assert.equal(events.at(-1).completed, 1);
  assert(Number.isFinite(events.at(-1).lastBatchMs));
  runtime.binding.set();
  assert(waits[1].signal.aborted);
  waits[1].resolve();
  await new Promise(setImmediate);
  assert.equal(events.at(-1).completed, 1);
});

test('failed delivery retains counts through retry and disposal stops all callbacks', async t => {
  const { ws, doc } = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.throws(() => doc.watchDelivery(assert.fail), /unavailable/);
  let attempts = 0;
  ws.engine.doc.waitForSynced = async () => {
    if (++attempts === 1) {
      throw new Error('offline');
    }
  };
  const events = [];
  const token = doc.watchDelivery(event => events.push(event));
  const edit = value => doc.transact(() => doc.setText('a', value));
  edit('first');
  await new Promise(setImmediate);
  assert.equal(events.at(-1).error.message, 'offline');
  assert.equal(events.at(-1).status, 'failed');
  edit('second');
  assert.equal(events.at(-1).pending, 2);
  t.mock.timers.tick(1000);
  await new Promise(setImmediate);
  assert.equal(events.at(-1).pending, 0);
  assert.equal(events.at(-1).completed, 2);
  assert.equal(events.at(-1).error, null);
  token.dispose();
  edit('third');
  await new Promise(setImmediate);
  assert.equal(attempts, 2);
  assert.equal(events.at(-1).pending, 0);
});
