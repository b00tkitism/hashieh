// Undo in the app's own notes, after something else deleted what Undo restored.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Y } from './load-module.mjs';
import { line, openTwo, sync, whole } from './note-fixture.mjs';

test("Yjs has the app's patch, which keeps Undo from failing halfway", () => {
  const doc = new Y.Doc();
  const blocks = doc.getMap('blocks');
  const undo = new Y.UndoManager(blocks, { captureTimeout: 0 });
  const list = () => blocks.get('p').get('list');
  blocks.set('p', new Y.Map([['list', Y.Array.from(['x', 'y'])]]));
  list().delete(0);
  blocks.delete('p');
  undo.undo();
  list().push(['z']);
  undo.undo();
  list().delete(0);
  doc.transact(() => blocks.delete('p'), 'someone else');
  assert.doesNotThrow(
    () => undo.undo(),
    'Yjs runs without .yarn/patches/yjs-npm-13.6.21-c9f1f3397c.patch. An Undo can then lose or double blocks. Run yarn install, or move the patch to the new version of Yjs'
  );
});

/** What a user does. Each call is one step for Undo. */
function user(page) {
  const { store } = page;
  const text = id => store.getModelById(id).props.text;
  return {
    step(fn) {
      store.captureSync();
      store.transact(fn);
      store.captureSync();
    },
    type: (id, what, at = 0) => text(id).insert(what, at),
    erase: (id, at) => text(id).delete(at, 1),
    remove: id => store.deleteBlock(id),
    move: (id, to, isBefore) =>
      store.moveBlocks([id], page.note, isBefore ? to : store.getNext(to)),
    undo: () => store.undo(),
    redo: () => store.redo(),
  };
}

/** Both devices show the same, every block once, with all of its data. */
function check(left, right, what) {
  sync(left, right);
  assert.deepEqual(left.data(), right.data(), what);
  whole(left);
  whole(right);
}

const deletions = {
  'a plugin deleted': ({ left, id }) =>
    left.doc.transact(() => left.doc.deleteBlock(id), { undo: 'none' }),
  'another device deleted': ({ left, right, id }) => {
    sync(left, right);
    right.store.deleteBlock(id);
    sync(left, right);
  },
};
for (const [who, deleteIt] of Object.entries(deletions)) {
  for (const more of ['moved', 'deleted']) {
    test(`Undo skips a line that ${who} and restores one that the same step ${more}`, async t => {
      const [left, right] = await openTwo(t, { shown: true });
      const { doc, note, find } = left;
      doc.transact(
        () =>
          ['P', 'X', 'Z', 'LATER'].forEach(text =>
            doc.insertBlock(note, line(text))
          ),
        { undo: 'none' }
      );
      sync(left, right);
      const [P, X, Z, LATER] = ['P', 'X', 'Z', 'LATER'].map(find);
      const by = user(left);
      by.step(() => {
        by.erase(P, 0);
        by.type(P, 'text');
        if (more === 'moved') {
          by.move(X, LATER, false);
        } else {
          by.remove(LATER);
        }
      });
      by.step(() => by.remove(P));
      by.undo();
      by.step(() => by.type(P, 'more '));
      by.undo();
      by.step(() => by.type(Z, 'more '));
      assert.equal(doc.block(P).text, 'text');
      deleteIt({ left, right, id: P });
      by.undo();
      check(left, right);
      by.undo();
      check(left, right);
      const tree = ['note', 'one', 'two', 'X', 'Z', 'LATER'];
      assert.deepEqual(left.tree(), tree);
      assert.deepEqual(right.tree(), tree);
      assert.equal(doc.block(P), undefined);
      // The step can be done again, and Undo goes on working.
      by.redo();
      check(left, right);
      assert.deepEqual(
        left.tree(),
        more === 'moved'
          ? ['note', 'one', 'two', 'Z', 'LATER', 'X']
          : ['note', 'one', 'two', 'X', 'Z']
      );
      by.undo();
      check(left, right);
      assert.deepEqual(left.tree(), tree);
    });
  }
}
