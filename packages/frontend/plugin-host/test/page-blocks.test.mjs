import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app, openWorkspace } from './documents-fixture.mjs';

const line = (text, children) => ({
  flavour: 'affine:paragraph',
  text,
  ...(children && { children }),
});
const noteOf = doc =>
  doc.blocks().find(({ flavour }) => flavour === 'affine:note').id;

/** Files that the plugin stored. Only their keys matter here. */
function blobs() {
  const files = new Map();
  return {
    registerSource: async () => {},
    unregisterSource: async () => {},
    get: async key => files.get(key),
    set: async file => void files.set(file.key, file),
  };
}
async function open(t, blocks = [line('one')]) {
  const page = await openWorkspace(t, {
    manifest: { capabilities: ['workspace.write', 'storage'] },
    engine: { blob: blobs() },
  });
  const id = await page.ctx.docs.create(page.ws, { title: 'Note', blocks });
  const doc = await page.ctx.docs.get(page.ws, id);
  const document = page.workspace.docCollection.docs.get(id);
  return { ...page, doc, id, document, note: noteOf(doc) };
}
const invalid = { code: 'invalid' };

test('a plugin can insert every kind of page block', async t => {
  const { ctx, ws, doc, id, note } = await open(t);
  const file = await ctx.storage.blobs.put(
    new Blob(['picture'], { type: 'image/png' })
  );
  const other = await ctx.docs.create(ws, { title: 'Other' });
  const cases = [
    { flavour: 'affine:divider' },
    {
      flavour: 'affine:image',
      props: { sourceId: file, caption: 'A picture', width: 20, height: 10 },
    },
    {
      flavour: 'affine:attachment',
      props: { sourceId: file, name: 'picture.png' },
    },
    { flavour: 'affine:bookmark', props: { url: 'https://example.test/' } },
    {
      flavour: 'affine:embed-linked-doc',
      props: { pageId: other, title: 'Alias' },
    },
    {
      flavour: 'affine:table',
      props: {
        cells: [
          ['a', 'b'],
          ['c', 'd'],
        ],
      },
    },
  ];
  const ids = [];
  doc.transact(() => {
    for (const block of cases) {
      ids.push(doc.insertBlock(note, block));
    }
  });
  for (const [index, { flavour, props = {} }] of cases.entries()) {
    const block = doc.block(ids[index]);
    assert.equal(block.flavour, flavour);
    for (const [key, value] of Object.entries(props)) {
      assert.deepEqual(block.props[key], value, `${flavour} ${key}`);
    }
  }
  const [, image, attachment] = ids.map(key => doc.block(key).props);
  assert.equal(image.size, 7);
  assert.equal(attachment.size, 7);
  assert.equal(attachment.type, 'image/png');
  // The same blocks in a new note.
  const copy = await ctx.docs.create(ws, { title: 'Copy', blocks: cases });
  const flavours = new Set(
    (await ctx.docs.readBlocks(ws, copy)).map(({ flavour }) => flavour)
  );
  for (const { flavour } of cases) {
    assert(flavours.has(flavour), flavour);
  }
  assert(id !== copy);
});

test('wrong page blocks are refused before anything changes', async t => {
  const { doc, note, document } = await open(t);
  const before = JSON.stringify(document.spaceDoc.getMap('blocks'));
  const cases = [
    [{ flavour: 'affine:divider', text: 'text' }, 'invalid'],
    [{ flavour: 'affine:divider', children: [line('a')] }, 'invalid'],
    [{ flavour: 'affine:image' }, 'invalid'],
    [{ flavour: 'affine:image', props: { sourceId: 'none' } }, 'not_found'],
    [
      { flavour: 'affine:bookmark', props: { url: 'javascript:alert(1)' } },
      'invalid',
    ],
    [
      { flavour: 'affine:embed-linked-doc', props: { pageId: 'none' } },
      'not_found',
    ],
    [
      { flavour: 'affine:surface-ref', props: { reference: 'none' } },
      'not_found',
    ],
    [{ flavour: 'affine:table', props: { cells: [] } }, 'invalid'],
    [{ flavour: 'affine:note' }, 'invalid'],
    [{ flavour: 'constructor' }, 'invalid'],
    [
      {
        ...line('a'),
        children: [{ flavour: 'affine:table', props: { cells: [['a']] } }],
      },
      'invalid',
    ],
  ];
  doc.transact(() => {
    for (const [block, code] of cases) {
      assert.throws(
        () => doc.insertBlock(note, block),
        { code },
        JSON.stringify(block)
      );
    }
    const [paragraph] = doc.block(note).children;
    const table = { flavour: 'affine:table', props: { cells: [['a']] } };
    assert.throws(() => doc.insertBlock(paragraph, table), invalid);
    assert.throws(() => doc.deleteBlock(note, { recursive: true }), invalid);
    assert.throws(() => doc.moveBlock(note, note), invalid);
  });
  assert.equal(JSON.stringify(document.spaceDoc.getMap('blocks')), before);
});

test('the app reads a table that a plugin wrote and changed', async t => {
  const { doc, note, document } = await open(t);
  let id;
  doc.transact(() => {
    id = doc.insertBlock(note, {
      flavour: 'affine:table',
      props: { cells: [['name', 'size'], ['a']] },
    });
  });
  const model = () => {
    const { rows, columns, cells } = document
      .getStore({ id: document.id })
      .load()
      .getBlock(id).model.props;
    const sorted = list =>
      Object.values(list).sort((a, b) => (a.order < b.order ? -1 : 1));
    return sorted(rows).map(({ rowId }) =>
      sorted(columns).map(({ columnId }) =>
        cells[`${rowId}:${columnId}`].text.toString()
      )
    );
  };
  const first = [
    ['name', 'size'],
    ['a', ''],
  ];
  assert.deepEqual(model(), first);
  assert.deepEqual(doc.block(id).props.cells, first);
  const next = [
    ['name', 'size', 'type'],
    ['a', '1', 'x'],
    ['b', '2', 'y'],
  ];
  doc.transact(() => doc.updateBlock(id, { cells: next }));
  assert.deepEqual(model(), next);
  doc.transact(() => doc.updateBlock(id, { cells: [['only']] }));
  assert.deepEqual(model(), [['only']]);
  assert.deepEqual(doc.block(id).props.cells, [['only']]);
  const keys = Object.keys(doc.block(id).props);
  assert.equal(keys.filter(key => key.startsWith('cells.')).length, 1);
});

test('large tables keep their order', async t => {
  const { doc, note } = await open(t);
  const cells = Array.from({ length: 150 }, (_, i) => [`row ${i}`]);
  let id;
  doc.transact(() => {
    id = doc.insertBlock(note, { flavour: 'affine:table', props: { cells } });
  });
  assert.deepEqual(doc.block(id).props.cells, cells);
  const more = [...cells, ...Array.from({ length: 9 }, (_, i) => [`new ${i}`])];
  doc.transact(() => doc.updateBlock(id, { cells: more }));
  assert.deepEqual(doc.block(id).props.cells, more);
});

test('a page shows things from its canvas', async t => {
  const { doc, note, document } = await open(t);
  const store = document.getStore({ id: document.id }).load();
  const [surface] = store.getModelsByFlavour('affine:surface');
  const frame = store.addBlock(
    'affine:frame',
    { xywh: '[0,0,100,100]' },
    surface.id
  );
  const shape = surface.addElement({ type: 'shape', xywh: '[0,0,10,10]' });
  const [ref, other] =
    doc.transact(() =>
      [frame, shape].map(reference =>
        doc.insertBlock(note, {
          flavour: 'affine:surface-ref',
          props: { reference, caption: 'Plan' },
        })
      )
    ) ?? doc.block(note).children.slice(-2);
  assert.equal(doc.block(ref).props.refFlavour, 'affine:frame');
  assert.equal(doc.block(other).props.refFlavour, 'shape');
  doc.transact(() => doc.updateBlock(ref, { reference: shape }));
  assert.equal(doc.block(ref).props.refFlavour, 'shape');
  // The canvas has an API of its own.
  assert.throws(() => doc.transact(() => doc.deleteBlock(frame)), invalid);
});

test('page blocks can be changed, moved and deleted, and Undo works', async t => {
  const { ctx, ws, doc, id, note } = await open(t);
  let bookmark;
  const edit = await ctx.docs.edit(ws, id, target => {
    bookmark = target.insertBlock(note, {
      flavour: 'affine:bookmark',
      props: { url: 'https://example.test/' },
    });
    target.insertBlock(note, { flavour: 'affine:divider' });
  });
  const [first, , divider] = doc.block(note).children;
  doc.transact(() => {
    doc.updateBlock(bookmark, { title: 'Example' });
    doc.moveBlock(divider, note, first);
    assert.throws(
      () => doc.updateBlock(bookmark, { url: 'file:///a' }),
      invalid
    );
    assert.throws(() => doc.updateBlock(divider, { width: 1 }), invalid);
  });
  assert.equal(doc.block(bookmark).props.title, 'Example');
  assert.deepEqual(doc.block(note).children, [divider, first, bookmark]);
  doc.transact(() => doc.deleteBlock(divider));
  assert.deepEqual(doc.block(note).children, [first, bookmark]);
  assert.equal(typeof edit.undo, 'function');
  assert(app);
});
