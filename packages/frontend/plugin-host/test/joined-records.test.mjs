import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHost, fixture, id } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const { removeBlockData, replaceBlockData } =
  await loadModule('../src/snapshot.ts');
const own = `ext:${id}`;

async function open(t) {
  const runtime = createHost();
  const spaceDoc = new Y.Doc();
  const blocks = spaceDoc.getMap('blocks');
  for (const key of ['upper', 'lower']) {
    blocks.set(key, new Y.Map([['sys:flavour', 'affine:paragraph']]));
  }
  runtime.binding.editor = () => ({ store: { spaceDoc, readonly: false } });
  runtime.binding.set(
    {
      id: 'notes',
      rootYDoc: new Y.Doc(),
      docCollection: {
        docs: new Map([['note', { loaded: true, spaceDoc }]]),
        slots: {
          docListUpdated: { subscribe: () => ({ unsubscribe() {} }) },
        },
      },
      engine: { doc: { waitForDocLoaded: async () => {} } },
    },
    'note'
  );
  await runtime.load([
    fixture(
      id,
      { capabilities: ['workspace.write'] },
      { activate: ctx => ctx }
    ),
  ]);
  await runtime.start();
  const ctx = await runtime.activate(id);
  const doc = await ctx.docs.current();
  t.after(() => {
    runtime.binding.set();
    spaceDoc.destroy();
  });
  const events = [];
  doc.watchRecords('upper', ({ keys, reset, local }) =>
    events.push({ keys, reset, local })
  );
  return {
    doc,
    events,
    history() {
      const history = new Y.UndoManager(blocks);
      t.after(runtime.binding.attach(spaceDoc, history));
      return history;
    },
    records: doc.records('upper'),
    set(block, values) {
      doc.transact(() => {
        for (const [key, value] of Object.entries(values)) {
          doc.records(block).set(key, value);
        }
      });
    },
    // The editor joins the lower line to the upper one.
    join() {
      spaceDoc.transact(() => {
        replaceBlockData(spaceDoc, 'lower', 'upper', true);
        removeBlockData(spaceDoc, 'lower');
        blocks.delete('lower');
      });
    },
    // Another device writes without having seen the join.
    fork() {
      const peer = new Y.Doc();
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(spaceDoc));
      return {
        set: (key, value) => peer.getMap(`${own}:upper`).set(key, value),
        setJoined: (key, value) =>
          peer.getMap(`${own}$joined:upper`).get('lower').set(key, value),
        merge: () => Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(peer)),
      };
    },
  };
}

test('a plugin reads, writes and watches the records of joined text', async t => {
  const { doc, events, records, set, join } = await open(t);
  const card = { question: 'Q', answer: 'A' };
  set('lower', card);
  join();
  assert.deepEqual(records.entries(), card);
  assert.deepEqual(records.keys().sort(), ['answer', 'question']);
  assert.equal(records.get('answer'), 'A');
  assert.deepEqual(events.splice(0), [{ keys: [], reset: true, local: true }]);

  set('upper', { answer: 'New' });
  assert.deepEqual(records.entries(), { ...card, answer: 'New' });
  doc.transact(() =>
    ['answer', 'question'].forEach(key => records.delete(key))
  );
  assert.deepEqual(records.entries(), {});
  set('upper', { question: 'Again' });
  assert.deepEqual(records.entries(), { question: 'Again' });
  assert.deepEqual(
    events.map(({ keys, reset }) => [keys.sort(), reset]),
    [
      [['answer'], false],
      [['answer', 'question'], false],
      [['question'], false],
    ]
  );
});

test('the card of an offline device replaces a joined card as a whole', async t => {
  const { doc, events, records, set, join, fork } = await open(t);
  set('lower', { question: 'Q', answer: 'A' });
  const peer = fork();
  join();
  // Edits after the join belong to the joined card, not to the other one.
  set('upper', { answer: 'Reviewed' });
  peer.set('question', 'Peer');
  events.length = 0;
  peer.merge();
  assert.deepEqual(records.entries(), { question: 'Peer' });
  assert.equal(records.get('answer'), undefined);
  assert.deepEqual(events.splice(0), [{ keys: [], reset: true, local: false }]);

  // The hidden card does not come back.
  doc.transact(() => records.delete('question'));
  assert.deepEqual(records.entries(), {});
  set('upper', { question: 'Last' });
  assert.deepEqual(records.entries(), { question: 'Last' });
});

test('a leftover of a removed card neither hides nor deletes a joined card', async t => {
  const { doc, events, records, set, join, fork } = await open(t);
  const card = { question: 'Q', answer: 'A' };
  set('upper', { question: 'old', answer: 'old', due: 1 });
  set('lower', card);
  const peer = fork();
  peer.set('due', 2);
  doc.transact(() => records.keys().forEach(key => records.delete(key)));
  join();
  peer.merge();
  assert.deepEqual(records.entries(), card);

  events.length = 0;
  set('upper', { answer: 'New' });
  assert.deepEqual(records.entries(), { ...card, answer: 'New' });
  assert(events.length > 0);
  doc.transact(() => records.keys().forEach(key => records.delete(key)));
  assert.deepEqual(records.entries(), {});
});

test('Undo of a plugin edit does not swap the card for a hidden one', async t => {
  const { events, records, set, join, fork, history } = await open(t);
  set('lower', { question: 'L', answer: 'L' });
  const peer = fork();
  const card = { question: 'U', answer: 'U' };
  Object.entries(card).forEach(([key, value]) => peer.set(key, value));
  join();
  peer.merge();
  const undo = history();
  assert.deepEqual(records.entries(), card);
  set('upper', { due: 1 });
  assert.deepEqual(records.entries(), { ...card, due: 1 });
  events.length = 0;
  undo.undo();
  assert.deepEqual(records.entries(), card);
  assert(events.length > 0);
  undo.redo();
  assert.deepEqual(records.entries(), { ...card, due: 1 });
  undo.undo();
  set('upper', { due: 2 });
  assert.deepEqual(records.entries(), { ...card, due: 2 });
});

test('Undo and Redo of a removal and a join keep the joined card', async t => {
  const { doc, records, set, join, fork, history } = await open(t);
  const card = { question: 'L', answer: 'L' };
  set('lower', card);
  set('upper', { question: 'U', answer: 'U', due: 0 });
  const peer = fork();
  const undo = history();
  doc.transact(() => records.keys().forEach(key => records.delete(key)));
  undo.stopCapturing();
  join();
  undo.undo();
  undo.undo();
  assert.deepEqual(records.entries(), { question: 'U', answer: 'U', due: 0 });
  undo.redo();
  undo.redo();
  peer.set('note', 'x');
  peer.merge();
  assert.deepEqual(records.entries(), card);
  set('upper', { due: 9 });
  assert.deepEqual(records.entries(), { ...card, due: 9 });
});

test('a new card is not replaced by a leftover of a joined one', async t => {
  const { doc, events, records, set, join, fork } = await open(t);
  const clear = () =>
    doc.transact(() => records.keys().forEach(key => records.delete(key)));
  set('upper', { question: 'U', answer: 'U', due: 0 });
  set('lower', { question: 'L', answer: 'L' });
  clear();
  join();
  const peer = fork();
  peer.setJoined('due', 5);
  clear();
  const card = { question: 'N', answer: 'N' };
  events.length = 0;
  set('upper', card);
  assert.deepEqual(events.splice(0), [
    { keys: ['question', 'answer'], reset: false, local: true },
  ]);
  peer.merge();
  assert.deepEqual(records.entries(), card);
  set('upper', { seen: 1 });
  assert.deepEqual(records.entries(), { ...card, seen: 1 });
});
