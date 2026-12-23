import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadModule, Y } from './load-module.mjs';

const { recordMaps, removeBlockData, replaceBlockData, restoreBlockData } =
  await loadModule('../src/snapshot.ts');
const { recordsForWriting } = await loadModule('../src/records.ts');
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

// Undo as the editor sets it up: it covers the changes of this device only.
function device(t, source, clientID) {
  const doc = new Y.Doc();
  doc.clientID = clientID ?? doc.clientID;
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));
  const history = new Y.UndoManager(doc.getMap('blocks'), {
    trackedOrigins: new Set(['user']),
    captureTimeout: 0,
  });
  t.after(new WorkspaceBinding().attach(doc, history));
  return {
    doc,
    history,
    write(values) {
      doc.transact(() => {
        for (const [key, value] of Object.entries(values)) {
          recordsForWriting(doc, cards, 'upper').set(key, value);
        }
      }, 'user');
    },
    clear() {
      doc.transact(() => {
        recordMaps(doc, cards, 'upper').forEach(map => map.clear());
      }, 'user');
    },
    join(from) {
      doc.transact(() => {
        replaceBlockData(doc, from, 'upper', true);
        removeBlockData(doc, from);
        doc.getMap('blocks').delete(from);
      }, 'user');
    },
  };
}

function page() {
  const doc = new Y.Doc();
  for (const id of ['upper', 'one', 'two']) {
    doc.getMap('blocks').set(id, new Y.Map());
  }
  return doc;
}

test('Undo of a line join leaves the card of another plugin that joined later', t => {
  const doc = page();
  doc.getMap(`${cards}:one`).set('question', 'Q');
  doc.getMap(`${marks}:two`).set('color', 'red');
  const a = device(t, doc);
  const b = device(t, doc);
  a.join('one');
  sync(a.doc, b.doc);
  b.join('two');
  sync(a.doc, b.doc);
  const both = [{ question: 'Q' }, { color: 'red' }];
  const upper = ({ doc }) => [
    seen(doc, cards, 'upper'),
    seen(doc, marks, 'upper'),
  ];
  assert.deepEqual([upper(a), upper(b)], [both, both]);

  a.history.undo();
  sync(a.doc, b.doc);
  for (const side of [a, b]) {
    assert.deepEqual(upper(side), [{}, { color: 'red' }]);
    assert.deepEqual(seen(side.doc, cards, 'one'), { question: 'Q' });
  }
  a.history.redo();
  sync(a.doc, b.doc);
  assert.deepEqual([upper(a), upper(b)], [both, both]);
  b.history.undo();
  sync(a.doc, b.doc);
  assert.deepEqual(upper(a), [{ question: 'Q' }, {}]);
  assert.deepEqual(seen(a.doc, marks, 'two'), { color: 'red' });
});

test('Undo of a line join leaves the card of the same plugin that joined at once', t => {
  const doc = page();
  for (const id of ['one', 'two']) {
    doc.getMap(`${cards}:${id}`).set('question', id);
  }
  // Either card can be the one that shows first.
  for (const [first, second] of [
    ['one', 'two'],
    ['two', 'one'],
  ]) {
    const a = device(t, doc);
    const b = device(t, doc);
    a.join(first);
    b.join(second);
    sync(a.doc, b.doc);
    a.history.undo();
    sync(a.doc, b.doc);
    for (const side of [a, b]) {
      assert.deepEqual(seen(side.doc, cards, 'upper'), { question: second });
      assert.deepEqual(seen(side.doc, cards, first), { question: first });
    }
  }
});

// Two devices can put a card on one line at the same time. One is hidden.
const meetings = {
  'an own card and a joined one': (a, b) => {
    a.join('one');
    b.write({ question: 'own', answer: 'own' });
  },
  'two joined cards': (a, b) => {
    a.join('one');
    b.join('two');
  },
};

function twoCards(t) {
  const doc = page();
  for (const id of ['one', 'two']) {
    for (const key of ['question', 'answer']) {
      doc.getMap(`${cards}:${id}`).set(key, id);
    }
  }
  return [device(t, doc), device(t, doc)];
}

for (const [name, meet] of Object.entries(meetings)) {
  test(`Undo of an added record keeps showing the same card: ${name}`, t => {
    // The other card can also arrive after the edit.
    for (const late of [false, true]) {
      for (const editor of [0, 1]) {
        const sides = twoCards(t);
        const side = sides[editor];
        const shown = () => sides.map(({ doc }) => seen(doc, cards, 'upper'));
        const meets = () => sync(...sides.map(({ doc }) => doc));
        meet(...sides);
        if (!late) {
          meets();
        }
        const before = shown();
        side.write({ due: 1 });
        meets();
        const [edited] = shown();
        const { due, ...card } = edited;
        side.history.undo();
        meets();
        assert.deepEqual(shown(), [card, card]);
        if (!late) {
          assert.equal(due, 1);
          assert.deepEqual(shown(), before);
        }
        side.history.redo();
        meets();
        assert.deepEqual(shown(), [edited, edited]);
        side.history.undo();

        // The next write keeps this card, not the other one.
        side.write({ due: 2 });
        meets();
        assert.deepEqual(shown(), [
          { ...card, due: 2 },
          { ...card, due: 2 },
        ]);
      }
    }
  });
}

test('a card with a removed optional record is not a leftover', t => {
  const [a, b] = twoCards(t);
  a.join('one');
  const card = { question: 'own', answer: 'own' };
  b.write({ ...card, due: 1 });
  recordsForWriting(b.doc, cards, 'upper').delete('due');
  sync(a.doc, b.doc);
  assert.deepEqual(seen(a.doc, cards, 'upper'), card);
  assert.deepEqual(seen(b.doc, cards, 'upper'), card);
});

test('Undo keeps a new card on a line whose older card had the same record', t => {
  const doc = page();
  const upper = doc.getMap(`${cards}:upper`);
  for (const key of ['question', 'answer', 'due']) {
    upper.set(key, 'old');
  }
  upper.clear();
  doc.getMap(`${cards}:one`).set('question', 'one');
  const a = device(t, doc);
  const b = device(t, doc);
  a.join('one');
  const card = { question: 'new', answer: 'new' };
  b.write(card);
  b.write({ due: 1 });
  sync(a.doc, b.doc);
  assert.deepEqual(seen(a.doc, cards, 'upper'), { ...card, due: 1 });
  b.history.undo();
  sync(a.doc, b.doc);
  assert.deepEqual(seen(a.doc, cards, 'upper'), card);
  assert.deepEqual(seen(b.doc, cards, 'upper'), card);
});

test('Undo of a write next to a leftover keeps the joined card', t => {
  const doc = page();
  doc.getMap(`${cards}:one`).set('question', 'Q');
  for (const key of ['question', 'due']) {
    doc.getMap(`${cards}:upper`).set(key, 'old');
  }
  const a = device(t, doc);
  const b = device(t, doc);
  b.write({ due: 'later' });
  recordMaps(a.doc, cards, 'upper').forEach(map => map.clear());
  a.join('one');
  sync(a.doc, b.doc);
  a.write({ due: 1 });
  a.history.undo();
  sync(a.doc, b.doc);
  assert.deepEqual(seen(a.doc, cards, 'upper'), { question: 'Q' });
  assert.deepEqual(seen(b.doc, cards, 'upper'), { question: 'Q' });
});

test('what an offline device changed in a removed card never hides a joined one', () => {
  const old = { question: 'old', answer: 'old', due: 1 };
  const card = { question: 'Q', answer: 'A' };
  const shapes = {
    named: doc =>
      Object.entries(old).forEach(([key, value]) =>
        doc.getMap(`${cards}:upper`).set(key, value)
      ),
    // From an older archive. New changes go to the named root.
    nested: doc =>
      doc.getMap(cards).set('upper', new Y.Map(Object.entries(old))),
  };
  for (const [shape, fill] of Object.entries(shapes)) {
    for (const key of ['due', 'note']) {
      const doc = page();
      fill(doc);
      Object.entries(card).forEach(([name, value]) =>
        doc.getMap(`${cards}:one`).set(name, value)
      );
      const peer = new Y.Doc();
      sync(doc, peer);
      recordMaps(doc, cards, 'upper').forEach(map => map.clear());
      replaceBlockData(doc, 'one', 'upper', true);
      removeBlockData(doc, 'one');
      recordsForWriting(peer, cards, 'upper').set(key, 2);
      sync(doc, peer);
      for (const side of [doc, peer]) {
        assert.deepEqual(seen(side, cards, 'upper'), card, `${shape} ${key}`);
        // Copies and moves take the whole card too.
        replaceBlockData(side, 'upper', 'copy');
        assert.deepEqual(seen(side, cards, 'copy'), card);
      }

      // The next write keeps the card. The leftover does not come back.
      recordsForWriting(doc, cards, 'upper').set('answer', 'New');
      sync(doc, peer);
      assert.deepEqual(seen(peer, cards, 'upper'), { ...card, answer: 'New' });
      recordsForWriting(peer, cards, 'upper').clear();
      assert.deepEqual(seen(peer, cards, 'upper'), {});
    }
  }
});

// The leftover can reach the other device in either order of client IDs.
const orders = [
  [1, 2],
  [2, 1],
];

for (const who of ['one device', 'two devices']) {
  test(`a leftover stays one after Undo and Redo of its removal: ${who}`, t => {
    for (const ids of orders) {
      const doc = page();
      doc.getMap(`${cards}:one`).set('question', 'Q');
      doc.getMap(`${cards}:one`).set('answer', 'A');
      for (const key of ['question', 'answer', 'due']) {
        doc.getMap(`${cards}:upper`).set(key, 'old');
      }
      const [a, b] = ids.map(id => device(t, doc, id));
      const remover = who === 'one device' ? a : device(t, doc, 3);
      remover.clear();
      sync(a.doc, remover.doc);
      a.join('one');
      sync(a.doc, remover.doc);
      const steps = who === 'one device' ? [1, 2] : [1];
      // Again, because the first round leaves a note that Undo does not cover.
      for (const _ of [1, 2]) {
        steps.forEach(() => remover.history.undo());
        steps.forEach(() => remover.history.redo());
      }
      b.write({ note: 1 });
      sync(a.doc, remover.doc, b.doc);
      const card = { question: 'Q', answer: 'A' };
      for (const side of [a, b]) {
        assert.deepEqual(seen(side.doc, cards, 'upper'), card);
      }
      a.write({ due: 1 });
      sync(a.doc, b.doc);
      assert.deepEqual(seen(b.doc, cards, 'upper'), { ...card, due: 1 });
    }
  });
}

test('Redo of a removal and a join recognizes what was added meanwhile', t => {
  const doc = page();
  doc.getMap(`${cards}:one`).set('question', 'Q');
  doc.getMap(`${cards}:upper`).set('question', 'old');
  const a = device(t, doc);
  const b = device(t, doc);
  a.clear();
  a.join('one');
  a.history.undo();
  a.history.undo();
  sync(a.doc, b.doc);
  b.write({ note: 1 });
  sync(a.doc, b.doc);
  a.history.redo();
  a.history.redo();
  sync(a.doc, b.doc);
  assert.deepEqual(seen(a.doc, cards, 'upper'), { question: 'Q' });
  assert.deepEqual(seen(b.doc, cards, 'upper'), { question: 'Q' });
});

test('Redo of a join does not take a new card for a leftover', t => {
  const doc = page();
  doc.getMap(`${cards}:one`).set('question', 'Q');
  doc.getMap(`${cards}:upper`).set('question', 'old');
  const a = device(t, doc);
  const b = device(t, doc);
  a.clear();
  a.join('one');
  a.history.undo();
  a.history.undo();
  sync(a.doc, b.doc);
  b.clear();
  b.write({ question: 'new' });
  b.write({ due: 1 });
  sync(a.doc, b.doc);
  a.history.redo();
  a.history.redo();
  sync(a.doc, b.doc);
  assert.deepEqual(seen(a.doc, cards, 'upper'), { question: 'new', due: 1 });
  b.history.undo();
  sync(a.doc, b.doc);
  assert.deepEqual(seen(a.doc, cards, 'upper'), { question: 'new' });
  assert.deepEqual(seen(b.doc, cards, 'upper'), { question: 'new' });
});

test('a leftover of a removed joined card does not hide a newer card', t => {
  const card = { question: 'new', answer: 'new' };
  for (const again of [false, true]) {
    for (const ids of orders) {
      const doc = page();
      const upper = doc.getMap(`${cards}:upper`);
      for (const key of ['question', 'answer', 'due']) {
        upper.set(key, 'old');
      }
      upper.clear();
      doc.getMap(`${cards}:one`).set('question', 'Q');
      doc.getMap(`${cards}:one`).set('answer', 'A');
      const [a, b] = ids.map(id => device(t, doc, id));
      a.join('one');
      sync(a.doc, b.doc);
      a.clear();
      a.write(card);
      if (again) {
        a.history.undo();
        a.history.undo();
        a.history.redo();
        a.history.redo();
      }
      b.write({ due: 5 });
      sync(a.doc, b.doc);
      assert.deepEqual(seen(a.doc, cards, 'upper'), card);
      assert.deepEqual(seen(b.doc, cards, 'upper'), card);
      b.write({ due: 1 });
      sync(a.doc, b.doc);
      assert.deepEqual(seen(a.doc, cards, 'upper'), { ...card, due: 1 });
    }
  }
});

test('a joined card without an optional record still wins over a leftover', () => {
  const doc = page();
  const upper = doc.getMap(`${cards}:upper`);
  const lower = doc.getMap(`${cards}:one`);
  for (const key of ['question', 'answer', 'due']) {
    upper.set(key, 'old');
    lower.set(key, 'new');
  }
  const peer = new Y.Doc();
  sync(doc, peer);
  peer.getMap(`${cards}:upper`).set('due', 'later');
  upper.clear();
  replaceBlockData(doc, 'one', 'upper', true);
  recordsForWriting(doc, cards, 'upper').delete('due');
  sync(doc, peer);
  const card = { question: 'new', answer: 'new' };
  assert.deepEqual(seen(doc, cards, 'upper'), card);
  assert.deepEqual(seen(peer, cards, 'upper'), card);
});

test('a card that another device wrote anew hides a joined one as before', () => {
  const doc = page();
  const upper = doc.getMap(`${cards}:upper`);
  upper.set('question', 'old');
  upper.set('answer', 'old');
  doc.getMap(`${cards}:one`).set('question', 'Q');
  upper.clear();
  const peer = new Y.Doc();
  sync(doc, peer);
  replaceBlockData(doc, 'one', 'upper', true);
  peer.getMap(`${cards}:upper`).set('question', 'peer');
  peer.getMap(`${cards}:upper`).set('answer', 'peer');
  sync(doc, peer);
  const card = { question: 'peer', answer: 'peer' };
  assert.deepEqual(seen(doc, cards, 'upper'), card);
  assert.deepEqual(seen(peer, cards, 'upper'), card);
});

test('a card can join a block whose older card was emptied', () => {
  for (const joined of [true, false]) {
    const doc = page();
    doc.getMap(cards).set('upper', new Y.Map([['question', 'old']]));
    doc.getMap(cards).get('upper').clear();
    doc.getMap(cards).set('one', new Y.Map([['question', 'nested']]));
    doc.getMap(`${cards}:one`).set('answer', 'named');
    replaceBlockData(doc, 'one', 'upper', joined);
    removeBlockData(doc, 'one');
    assert.deepEqual(seen(doc, cards, 'upper'), {
      question: 'nested',
      answer: 'named',
    });
  }
});

test('a new card on a joined line does not belong to the Undo of that join', t => {
  const doc = page();
  doc.getMap(`${cards}:one`).set('question', 'Q');
  const a = device(t, doc);
  const b = device(t, doc);
  a.join('one');
  sync(a.doc, b.doc);
  recordsForWriting(b.doc, cards, 'upper').clear();
  recordsForWriting(b.doc, cards, 'upper').set('question', 'new');
  sync(a.doc, b.doc);
  a.history.undo();
  sync(a.doc, b.doc);
  assert.deepEqual(seen(a.doc, cards, 'upper'), { question: 'new' });
  assert.deepEqual(seen(b.doc, cards, 'one'), { question: 'Q' });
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
