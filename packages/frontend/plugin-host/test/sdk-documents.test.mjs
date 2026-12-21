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

test('record events distinguish remote keys, local writes and legacy updates; cleanup on removal', async t => {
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
    doc.ext('b').set('ignore', 9);
  });
  doc.transact(() => doc.ext('a').set('older', 7));
  doc.transact(() => doc.ext('a').set('older', 8));
  assert.deepEqual(events, [
    { keys: ['one'], legacy: false, local: false },
    { keys: ['one', 'two'], legacy: false, local: true },
    { keys: [], legacy: true, local: true },
    { keys: [], legacy: true, local: true },
  ]);
  blocks.delete('a');
  assert.equal(ctx.diagnostics.snapshot().subscriptions, start + 1);
  spaceDoc.getMap(`ext:${id}:a`).set('no-notification', 1);
  assert.equal(events.length, 4);
  changed.emit('sync', { synced: false, syncRetrying: true });
  assert.equal(sync.length, 2);
  remote.destroy();
});

test('presence distinguishes connectivity loss from explicit departure without storing cursor history', async t => {
  const { doc, runtime, awareness, states, self, spaceDoc } = await setup(t);
  const options = { scopeKey: 'board' };
  const events = [];
  const before = Y.encodeStateVector(spaceDoc);
  assert.deepEqual(doc.presence.peers('a', options), []);
  assert.equal(self[id], undefined);
  const first = doc.presence.join('a', event => events.push(event), options);
  first.update({ board: 'wrong', pointer: { x: 25, y: 7 } });
  assert.equal(self[id].board, 'a');
  assert.throws(() => first.update({ data: 'x'.repeat(8192) }), /8 KiB/);
  const notify = () =>
    awareness.emit('change', { added: [], updated: [2], removed: [] });
  states.set(2, {
    user: { name: 'Alice' },
    [id]: { board: 'a', pointer: { x: 33 } },
  });
  notify();
  assert.equal(events.at(-1).peers[0].name, 'Alice');
  events.at(-1).peers[0].data.pointer.x = -1;
  assert.equal(states.get(2)[id].pointer.x, 33);
  states.delete(2);
  notify();
  assert.deepEqual(events.at(-1), { peers: [], disconnected: ['2'] });
  states.set(2, { [id]: null });
  notify();
  assert.deepEqual(events.at(-1).disconnected, []);
  const second = doc.presence.join('b', () => {}, options);
  first.dispose();
  assert.equal(self[id].board, 'b');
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
