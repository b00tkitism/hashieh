import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { loadModule, Y } from './load-module.mjs';

const { BlockTree, transact } = await loadModule(
  '.',
  {},
  {},
  {
    entryPoints: undefined,
    stdin: {
      contents: `
      export { BlockTree } from './block-tree';
      export { transact } from './transactions';
    `,
      resolveDir: fileURLToPath(new URL('../src', import.meta.url)),
    },
  }
);

function create(blocks, id, flavour, children = []) {
  blocks.set(
    id,
    new Y.Map([
      ['sys:flavour', flavour],
      ['sys:children', Y.Array.from(children)],
    ])
  );
}
function open(t) {
  const doc = new Y.Doc();
  t.after(() => doc.destroy());
  const blocks = doc.getMap('blocks');
  return { doc, blocks, listOf: id => blocks.get(id).get('sys:children') };
}

/** The same answers, searched in the shared data. */
function check(blocks, tree, what) {
  const lists = [...blocks].map(([id, block]) => [
    id,
    // Undo can take the list away that another device wrote into.
    block.get('sys:children')?.toArray() ?? [],
  ]);
  const parentsOf = id =>
    lists.filter(([, ids]) => ids.includes(id)).map(([key]) => key);
  const children = new Set(lists.flatMap(([, ids]) => ids));
  for (const id of new Set([...blocks.keys(), ...children])) {
    const found = tree.parentsOf(id).toSorted();
    assert.deepEqual(found, parentsOf(id).sort(), `${what}: ${id}`);
  }
  const pages = [...blocks].filter(
    ([, block]) => block.get('sys:flavour') === 'affine:page'
  );
  assert.equal(tree.page, pages.at(-1)?.[0], what);
}

test('the tree follows every way to change a note', t => {
  let seed = 7;
  const random = max => {
    seed = (seed * 48271) % 2147483647;
    return seed % max;
  };
  const pages = [open(t), open(t)];
  // Which of two edits comes first depends on these.
  pages.forEach(({ doc }, index) => (doc.clientID = index + 1));
  const trees = pages.map(({ blocks }) => BlockTree.of(blocks));
  assert.equal(BlockTree.of(pages[0].blocks), trees[0]);
  const [undo] = pages.map(({ blocks }) => new Y.UndoManager(blocks));
  let count = 0;
  const change = ({ blocks, listOf }) => {
    const ids = [...blocks.keys()];
    const id = ids[random(ids.length)];
    const kind = random(8);
    if (id && !listOf(id)) {
      blocks.get(id).set('sys:children', new Y.Array());
    }
    if (!id || kind < 2) {
      const key = `b${count++}`;
      create(blocks, key, random(20) ? 'affine:note' : 'affine:page');
      if (id) {
        listOf(id).insert(random(listOf(id).length + 1), [key]);
      }
    } else if (kind < 5) {
      const list = listOf(id);
      const other = ids[random(ids.length)];
      list.insert(random(list.length + 1), [other, other].slice(random(2)));
    } else if (kind === 5 && listOf(id).length) {
      listOf(id).delete(random(listOf(id).length), 1);
    } else if (kind === 6 && !random(3)) {
      blocks.delete(id);
    } else {
      blocks.get(id).set('sys:children', Y.Array.from(ids.slice(0, 2)));
    }
  };
  for (let i = 0; i < 400; i++) {
    const at = random(2);
    const { doc, blocks } = pages[at];
    const what = `step ${i}`;
    const fails = !random(4);
    try {
      transact(doc, 'org.example.test', () => {
        for (let j = random(6); j >= 0; j--) {
          change(pages[at]);
          if (random(2)) {
            check(blocks, trees[at], `${what}, running`);
          }
        }
        if (fails) {
          throw new Error('Taken back');
        }
      });
    } catch (error) {
      assert.match(String(error), /Taken back/);
    }
    check(blocks, trees[at], what);
    if (!random(5)) {
      undo[random(2) ? 'undo' : 'redo']();
      check(pages[0].blocks, trees[0], `${what}, undone`);
    }
    if (!random(10)) {
      // In the middle of an edit.
      doc.transact(() => {
        change(pages[at]);
        check(blocks, trees[at], `${what}, before the update`);
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(pages[1 - at].doc));
        check(blocks, trees[at], `${what}, after the update`);
        change(pages[at]);
        check(blocks, trees[at], `${what}, at the end`);
      });
      check(blocks, trees[at], `${what}, and over`);
    }
    if (!random(5)) {
      const [a, b] = pages.map(page => page.doc);
      Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
      Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
      pages.forEach((page, k) => check(page.blocks, trees[k], `${what}, sync`));
    }
  }
});

test('listeners that ask or write see the tree as it is', t => {
  const { doc, blocks, listOf } = open(t);
  create(blocks, 'page', 'affine:page', ['a']);
  create(blocks, 'a', 'affine:note');
  let tree;
  let seen = 0;
  // The first one runs before the tree hears of anything itself.
  blocks.observeDeep(() => {
    tree ??= BlockTree.of(blocks);
    check(blocks, tree, 'before');
    if (seen++ < 3) {
      create(blocks, `new${seen}`, 'affine:note');
      check(blocks, tree, 'written');
      doc.transact(() => {
        listOf('a').push([`new${seen}`]);
        check(blocks, tree, 'writing');
      });
      check(blocks, tree, 'after');
    }
  });
  doc.transact(() => {
    create(blocks, 'b', 'affine:note');
    tree = BlockTree.of(blocks);
    listOf('page').push(['b']);
    check(blocks, tree, 'made in a transaction');
  });
  assert(seen > 3);
  assert.equal(tree.isIn('new3', 'page'), true);
  assert.equal(tree.isIn('page', 'new3'), false);
  assert.equal(
    tree.isIn('new3', 'page', id => id !== 'a'),
    false
  );
});

test('blocks that hold each other end no search', t => {
  const { blocks } = open(t);
  create(blocks, 'page', 'affine:page', ['c']);
  create(blocks, 'a', 'affine:note', ['b', 'b']);
  create(blocks, 'b', 'affine:note', ['a']);
  create(blocks, 'c', 'affine:note', ['a', 'b', 'a']);
  const tree = BlockTree.of(blocks);
  assert.equal(tree.isIn('a', 'page'), true);
  assert.equal(tree.isIn('page', 'a'), false);
  tree.keepOnly('a', 'c', 2);
  assert.deepEqual(blocks.get('c').get('sys:children').toArray(), ['b', 'a']);
  assert.deepEqual(tree.parentsOf('a'), ['c']);
});
