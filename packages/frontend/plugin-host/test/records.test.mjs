import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadModule, Y } from './load-module.mjs';

const { recordMaps, removeBlockData, replaceBlockData, restoreBlockData } =
  await loadModule('../src/snapshot.ts');
const { WorkspaceBinding } = await loadModule('../src/workspace.ts');
const cards = 'ext:org.example.cards';
const marks = 'ext:org.example.marks';

function records(doc) {
  const result = {};
  for (const key of doc.share.keys()) {
    if (key.startsWith('ext:') && doc.getMap(key).size) {
      result[key] = doc.getMap(key).toJSON();
    }
  }
  return result;
}

function fixture() {
  const doc = new Y.Doc();
  doc.getMap(`${cards}:old`).set('question', { text: 'Q' });
  doc.getMap(`${cards}:old`).set('empty', null);
  doc.getMap(`${cards}:other`).set('question', 'other');
  doc.getMap(marks).set('old', new Y.Map([['color', 'red']]));
  return doc;
}

test('a replacement block receives named and nested records of every plugin', () => {
  const doc = fixture();
  const before = records(doc);
  replaceBlockData(doc, 'old', 'new');
  assert.deepEqual(records(doc), {
    ...before,
    [`${cards}:new`]: before[`${cards}:old`],
    [marks]: { old: { color: 'red' }, new: { color: 'red' } },
  });
  removeBlockData(doc, 'old');
  assert.deepEqual(records(doc), {
    [`${cards}:other`]: { question: 'other' },
    [`${cards}:new`]: { question: { text: 'Q' }, empty: null },
    [marks]: { new: { color: 'red' } },
  });
});

test('replacing a block without records creates no document roots', () => {
  const doc = fixture();
  const roots = [...doc.share.keys()];
  replaceBlockData(doc, 'missing', 'new');
  assert.deepEqual([...doc.share.keys()], roots);
});

test('merged blocks never mix records of one plugin', () => {
  const doc = new Y.Doc();
  doc.getMap(`${cards}:b`).set('question', 'B');
  doc.getMap(`${cards}:c`).set('answer', 'C');
  doc.getMap(marks).set('c', new Y.Map([['color', 'red']]));
  for (const id of ['a', 'b', 'c']) {
    replaceBlockData(doc, id, 'merged');
  }
  assert.deepEqual(doc.getMap(`${cards}:merged`).toJSON(), { question: 'B' });
  assert.deepEqual(doc.getMap(marks).get('merged').toJSON(), { color: 'red' });
});

// The records as a plugin sees them.
const seen = (doc, namespace, block) =>
  Object.fromEntries(
    recordMaps(doc, namespace, block).flatMap(map =>
      Object.entries(map.toJSON())
    )
  );

function sync(...docs) {
  const updates = docs.map(doc => Y.encodeStateAsUpdate(doc));
  for (const doc of docs) {
    updates.forEach(update => Y.applyUpdate(doc, update));
  }
}

test('records that join an existing block stay whole after any concurrent write', () => {
  const doc = fixture();
  doc.getMap(cards).set('old', new Y.Map([['answer', 'A']]));
  const peer = new Y.Doc();
  sync(doc, peer);
  peer.getMap(`${cards}:upper`).set('question', 'peer');
  replaceBlockData(doc, 'old', 'upper', true);
  removeBlockData(doc, 'old');
  const card = { question: { text: 'Q' }, empty: null, answer: 'A' };
  assert.deepEqual(seen(doc, cards, 'upper'), card);
  assert.deepEqual(seen(doc, marks, 'upper'), { color: 'red' });

  // The records can move on before the other device is back.
  replaceBlockData(doc, 'upper', 'converted');
  replaceBlockData(doc, 'upper', 'top', true);
  assert.deepEqual(seen(doc, cards, 'converted'), card);
  assert.deepEqual(seen(doc, cards, 'top'), card);

  sync(doc, peer);
  for (const device of [doc, peer]) {
    assert.deepEqual(seen(device, cards, 'upper'), { question: 'peer' });
    assert.deepEqual(seen(device, marks, 'upper'), { color: 'red' });
    replaceBlockData(device, 'upper', 'copy');
    assert.deepEqual(seen(device, cards, 'copy'), { question: 'peer' });
    removeBlockData(device, 'upper');
    assert.deepEqual(seen(device, cards, 'upper'), {});
    assert.deepEqual(seen(device, marks, 'upper'), {});
  }
});

test('two devices that join lines to one block at once keep one whole card', () => {
  const doc = new Y.Doc();
  const peer = new Y.Doc();
  for (const block of ['one', 'two']) {
    doc.getMap(`${cards}:${block}`).set('question', block);
  }
  doc.getMap(`${cards}:one`).set('answer', 'one');
  sync(doc, peer);
  replaceBlockData(doc, 'one', 'upper', true);
  replaceBlockData(peer, 'two', 'upper', true);
  sync(doc, peer);
  const result = seen(doc, cards, 'upper');
  assert.deepEqual(seen(peer, cards, 'upper'), result);
  assert.deepEqual(
    result,
    result.question === 'one'
      ? { question: 'one', answer: 'one' }
      : { question: 'two' }
  );
});

test('a type change is one Undo step and converges with an offline peer', () => {
  const doc = fixture();
  const blocks = doc.getMap('blocks');
  blocks.set('old', new Y.Map());
  const history = new Y.UndoManager(blocks, {
    trackedOrigins: new Set(['user']),
  });
  const detach = new WorkspaceBinding().attach(doc, history);
  const before = records(doc);
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));

  doc.transact(() => {
    blocks.set('new', new Y.Map());
    replaceBlockData(doc, 'old', 'new');
    removeBlockData(doc, 'old');
    blocks.delete('old');
  }, 'user');
  const after = records(doc);
  assert.equal(after[`${cards}:old`], undefined);
  assert.deepEqual(after[`${cards}:new`], before[`${cards}:old`]);
  history.undo();
  assert.deepEqual(records(doc), before);
  history.redo();
  assert.deepEqual(records(doc), after);

  // The peer edited another block while it was offline.
  peer.getMap(`${cards}:other`).set('question', 'edited');
  const update = Y.encodeStateAsUpdate(peer);
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  Y.applyUpdate(doc, update);
  assert.deepEqual(records(doc), records(peer));
  assert.deepEqual(records(doc), {
    ...after,
    [`${cards}:other`]: { question: 'edited' },
  });
  detach();
});

test('a rebuilt block accepts only valid plugin data from a snapshot', () => {
  const doc = new Y.Doc();
  const pluginData = JSON.parse(`{
    "${cards}": { "answer": 42 },
    "${cards}:records": { "question": "Q", "__proto__": "kept" },
    "${marks}": ["not", "a", "record"],
    "${marks}:records": "text",
    "ext:Not valid:records": { "value": 1 },
    "blocks": { "value": 1 }
  }`);
  restoreBlockData(doc, 'new', { pluginData });
  assert.deepEqual(
    [...doc.share.keys()].sort(),
    [cards, `${cards}:new`].sort()
  );
  assert.equal(doc.getMap(cards).get('new').get('answer'), 42);
  assert.equal(doc.getMap(`${cards}:new`).get('question'), 'Q');
  assert.equal(doc.getMap(`${cards}:new`).get('__proto__'), 'kept');

  for (const invalid of [undefined, null, 'text', 1, []]) {
    restoreBlockData(doc, 'other', { pluginData: invalid });
  }
  assert.equal(doc.share.size, 2);
});
