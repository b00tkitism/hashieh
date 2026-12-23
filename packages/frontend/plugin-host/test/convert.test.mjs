import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openWorkspace } from './documents-fixture.mjs';

function blobs() {
  const files = new Map();
  return {
    registerSource: async () => {},
    unregisterSource: async () => {},
    get: async key => files.get(key),
    set: async file => void files.set(file.key, file),
    files,
  };
}
const open = (t, options = {}) =>
  openWorkspace(t, {
    manifest: { capabilities: ['workspace.write', 'storage'] },
    engine: { blob: blobs() },
    ...options,
  });
const markdown = { format: 'markdown' };
const exported = async ({ ctx, ws }, id, options = markdown) => {
  const { data, ...rest } = await ctx.docs.export(ws, id, options);
  return { text: await data.text(), ...rest };
};
const shapeOf = async ({ ctx, ws }, id) => {
  const blocks = await ctx.docs.readBlocks(ws, id);
  const byId = new Map(blocks.map(block => [block.id, block]));
  const read = key => {
    const { flavour, text, children, props } = byId.get(key);
    return {
      flavour: flavour.replace('affine:', ''),
      ...(text && { text }),
      ...(props.type && props.type !== 'text' && { type: props.type }),
      ...(props.checked && { checked: true }),
      ...(props.cells && { cells: props.cells }),
      ...(children.length && { children: children.map(read) }),
    };
  };
  const note = blocks.find(({ flavour }) => flavour === 'affine:note');
  return note.children.map(read);
};

const sample = `# Plan

Some **bold** and [a link](https://example.test/).

* [x] done
* [ ] open
  * nested

| a | b |
| - | - |
| 1 | 2 |

\`\`\`js
const a = 1;
\`\`\`

---

سلام دنیا

> quoted
`;

test('Markdown becomes a note, and that note the same Markdown', async t => {
  const page = await open(t);
  const { ctx, ws } = page;
  const { docId, blockIds, warnings } = await ctx.docs.import(ws, sample, {
    ...markdown,
    title: 'Imported',
  });
  assert.deepEqual(warnings, []);
  assert.equal(ctx.docs.title(ws, docId), 'Imported');
  assert.deepEqual(await shapeOf(page, docId), [
    { flavour: 'paragraph', text: 'Plan', type: 'h1' },
    { flavour: 'paragraph', text: 'Some bold and a link.' },
    { flavour: 'list', text: 'done', type: 'todo', checked: true },
    {
      flavour: 'list',
      text: 'open',
      type: 'todo',
      children: [{ flavour: 'list', text: 'nested', type: 'bulleted' }],
    },
    {
      flavour: 'table',
      cells: [
        ['a', 'b'],
        ['1', '2'],
      ],
    },
    { flavour: 'code', text: 'const a = 1;' },
    { flavour: 'divider' },
    { flavour: 'paragraph', text: 'سلام دنیا' },
    { flavour: 'paragraph', text: 'quoted', type: 'quote' },
  ]);
  assert.equal(blockIds.length, 9);
  const first = await exported(page, docId);
  assert.deepEqual(first.warnings, []);
  const again = await ctx.docs.import(ws, first.text, markdown);
  const second = await exported(page, again.docId);
  // The title is a heading in the file, and so a line of the second note.
  assert.equal(second.text, first.text);
  for (const part of ['**bold**', '[a link](https://example.test/)', 'سلام']) {
    assert(first.text.includes(part), part);
  }
  const part = await exported(page, docId, {
    ...markdown,
    blockIds: [blockIds[7]],
  });
  assert.equal(part.text.trim(), 'سلام دنیا');
});

test('an export neither opens nor changes a note', async t => {
  const page = await open(t);
  const { docId } = await page.ctx.docs.import(page.ws, sample, markdown);
  await page.engine.waitForUpdated();
  const next = await open(t, { name: page.ws.id });
  const document = () => next.workspace.docCollection.docs.get(docId);
  for (let i = 0; !document() && i < 100; i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const events = next.events.length;
  for (const format of ['markdown', 'html', 'snapshot']) {
    const { text } = await exported(next, docId, { format });
    assert(text.includes('Plan'), format);
    assert.equal(document().loaded, false, format);
  }
  assert.equal(next.events.length, events);
  await assert.rejects(next.ctx.docs.export(next.ws, 'none', markdown), {
    code: 'not_found',
  });
  await assert.rejects(
    next.ctx.docs.export(next.ws, docId, { ...markdown, blockIds: ['none'] }),
    { code: 'not_found' }
  );
  await assert.rejects(
    next.ctx.docs.export(next.ws, docId, { format: 'pdf' }),
    { code: 'invalid' }
  );
});

test('Markdown goes into a note at a place, as one Undo step', async t => {
  const page = await open(t);
  const { ctx, ws, workspace } = page;
  const id = await ctx.docs.create(ws, {
    blocks: ['one', 'two'].map(text => ({ flavour: 'affine:paragraph', text })),
  });
  const before = await shapeOf(page, id);
  const note = (await ctx.docs.readBlocks(ws, id)).find(
    ({ flavour }) => flavour === 'affine:note'
  );
  const store = workspace.docCollection.docs.get(id).getStore({ id }).load();
  store.resetHistory();
  const into = { doc: id, parent: note.id, before: note.children[1] };
  const { docId, blockIds } = await ctx.docs.import(ws, sample, {
    ...markdown,
    into,
  });
  assert.equal(docId, id);
  const after = await shapeOf(page, id);
  assert.equal(after.length, 11);
  assert.deepEqual([after[0], after.at(-1)], before);
  // An editor that shows the note has the models.
  const model = store.getBlock(note.id).model;
  assert.deepEqual(
    model.children.map(child => child.id),
    [note.children[0], ...blockIds, note.children[1]]
  );
  assert.equal(store.getBlock(blockIds[0]).model.text.toString(), 'Plan');
  assert.equal(page.events.at(-1).self, true);
  // A place that cannot hold it, and one that is gone.
  for (const [place, code] of [
    [{ ...into, parent: note.children[0], before: undefined }, 'invalid'],
    [{ ...into, parent: 'none' }, 'not_found'],
    [{ ...into, before: 'none' }, 'stale'],
    [{ ...into, doc: 'none' }, 'not_found'],
  ]) {
    await assert.rejects(
      ctx.docs.import(ws, sample, { ...markdown, into: place }),
      { code }
    );
  }
  assert.deepEqual(await shapeOf(page, id), after);
});

test('pictures come along with a file, and go into it', async t => {
  const page = await open(t);
  const { ctx, ws } = page;
  const blob = new Blob(['picture'], { type: 'image/png' });
  const { docId, warnings } = await ctx.docs.import(
    ws,
    '![one](assets/a%20b.png)\n\n![two](assets/none.png)\n',
    { ...markdown, assets: [{ path: 'assets/a b.png', blob }] }
  );
  assert.equal(warnings.length, 1);
  const image = (await ctx.docs.readBlocks(ws, docId)).filter(
    ({ flavour }) => flavour === 'affine:image'
  );
  assert.equal(image.length, 1);
  const file = await ctx.storage.blobs.get(image[0].props.sourceId);
  assert.equal(await file.text(), 'picture');
  for (const format of ['markdown', 'html', 'snapshot']) {
    const { text, assets } = await exported(page, docId, { format });
    assert.equal(assets.length, 1, format);
    assert.match(assets[0].path, /^assets\/.+\.png$/);
    if (format !== 'snapshot') {
      assert(text.includes(assets[0].path), format);
    }
    const again = await ctx.docs.import(ws, text, { format, assets });
    assert.deepEqual(again.warnings, [], format);
    const blocks = await ctx.docs.readBlocks(ws, again.docId);
    const copy = blocks.find(({ flavour }) => flavour === 'affine:image');
    assert.equal(copy.props.sourceId, image[0].props.sourceId, format);
  }
});

test('a snapshot brings back everything, with new IDs', async t => {
  const page = await open(t);
  const { ctx, ws, workspace } = page;
  const id = await ctx.docs.create(ws, {
    title: 'Whole',
    blocks: [
      { flavour: 'affine:paragraph', text: 'noted' },
      {
        flavour: 'affine:database',
        props: {
          title: 'Tasks',
          columns: [{ id: 'n', name: 'N', type: 'number' }],
          rows: [{ title: 'Row', N: 4 }],
        },
      },
    ],
  });
  const store = workspace.docCollection.docs.get(id).getStore({ id }).load();
  const [surface] = store.getModelsByFlavour('affine:surface');
  surface.addElement({ type: 'shape', xywh: '[0,0,10,10]' });
  store.addBlock('affine:frame', { xywh: '[0,0,9,9]' }, surface.id);
  const doc = await ctx.docs.get(ws, id);
  const line = doc.blocks().find(({ text }) => text === 'noted').id;
  doc.transact(() => {
    doc.records(line).set('done', { by: 'me' });
    doc.sharedText(line, 'draft').set('hello');
  });
  const file = await exported(page, id, { format: 'snapshot' });
  const { docId, warnings } = await ctx.docs.import(ws, file.text, {
    format: 'snapshot',
  });
  assert.deepEqual(warnings, []);
  assert.equal(ctx.docs.title(ws, docId), 'Whole');
  const copy = await ctx.docs.get(ws, docId);
  const blocks = copy.blocks();
  const flavours = list => list.map(({ flavour }) => flavour).sort();
  assert.deepEqual(flavours(blocks), flavours(doc.blocks()));
  const old = new Set(doc.blocks().map(block => block.id));
  assert(blocks.every(block => !old.has(block.id)));
  const noted = blocks.find(({ text }) => text === 'noted').id;
  assert.deepEqual(copy.records(noted).entries(), { done: { by: 'me' } });
  assert.equal(copy.sharedText(noted, 'draft').value, 'hello');
  const { id: database } = blocks.find(
    ({ flavour }) => flavour === 'affine:database'
  );
  const [row] = copy.database(database).rows();
  assert.deepEqual([row.title, row.cells.n], ['Row', 4]);
  const canvas = blocks.find(({ flavour }) => flavour === 'affine:surface');
  assert.equal(Object.keys(canvas.props.elements.value).length, 1);
  // Markdown has no place for a canvas, and says so.
  const text = await exported(page, id);
  assert.equal(text.warnings.length > 0, true);
});

test('a snapshot goes into a note without its canvas, and says so', async t => {
  const page = await open(t);
  const { ctx, ws, workspace } = page;
  const snapshot = { format: 'snapshot' };
  const id = await ctx.docs.create(ws, { title: 'Canvas' });
  const other = await ctx.docs.create(ws, { title: 'Other' });
  const store = workspace.docCollection.docs.get(id).getStore({ id }).load();
  const [surface] = store.getModelsByFlavour('affine:surface');
  const shape = surface.addElement({ type: 'shape', xywh: '[0,0,10,10]' });
  const frame = store.addBlock(
    'affine:frame',
    { xywh: '[0,0,9,9]' },
    surface.id
  );
  const doc = await ctx.docs.get(ws, id);
  const noteOf = async id =>
    (await ctx.docs.readBlocks(ws, id)).find(
      ({ flavour }) => flavour === 'affine:note'
    ).id;
  const parent = await noteOf(id);
  doc.transact(() => {
    for (const reference of [shape, frame]) {
      doc.insertBlock(parent, {
        flavour: 'affine:surface-ref',
        props: { reference },
      });
    }
  });
  const refs = doc.block(parent).children.slice(-2);
  const shown = async (id, blockIds) =>
    (await ctx.docs.readBlocks(ws, id))
      .filter(
        ({ id, flavour }) =>
          flavour === 'affine:surface-ref' &&
          (!blockIds || blockIds.includes(id))
      )
      .map(({ props }) => props.reference);
  const whole = await exported(page, id, snapshot);
  // A note of its own has the canvas.
  const own = await ctx.docs.import(ws, whole.text, snapshot);
  assert.deepEqual(own.warnings, []);
  const elements = (await ctx.docs.readBlocks(ws, own.docId)).map(
    ({ id }) => id
  );
  const [ownShape, ownFrame] = await shown(own.docId);
  assert.equal(ownShape, shape);
  assert(ownFrame !== frame && elements.includes(ownFrame));
  // AFFiNE finds the original in the other note, unless that is gone.
  const missing = [shape, frame].map(id => `Missing canvas element: ${id}`);
  const elsewhere = await ctx.docs.import(ws, whole.text, {
    ...snapshot,
    into: { doc: other, parent: await noteOf(other) },
  });
  assert.deepEqual(elsewhere.warnings, [
    'Left out: the canvas (2)',
    ...missing,
  ]);
  assert.deepEqual(await shown(other), [shape, frame]);
  // Here they are.
  const same = await ctx.docs.import(ws, whole.text, {
    ...snapshot,
    into: { doc: id, parent },
  });
  assert.deepEqual(same.warnings, ['Left out: the canvas (2)']);
  assert.deepEqual(await shown(id, same.blockIds), [shape, frame]);
  const part = await exported(page, id, { ...snapshot, blockIds: refs });
  const alone = await ctx.docs.import(ws, part.text, snapshot);
  assert.deepEqual(alone.warnings, missing);
  assert.deepEqual(await shown(alone.docId), [shape, frame]);
});

test('what cannot be imported leaves nothing behind', async t => {
  const page = await open(t);
  const { ctx, ws } = page;
  const count = ctx.docs.list(ws).length;
  const cases = [
    ['{"a":1}', { format: 'snapshot' }, 'invalid'],
    ['nothing', { format: 'snapshot' }, 'invalid'],
    [5, markdown, 'invalid'],
    ['a', { format: 'docx' }, 'invalid'],
  ];
  for (const [data, options, code] of cases) {
    await assert.rejects(ctx.docs.import(ws, data, options), { code });
  }
  const controller = new AbortController();
  const { signal } = controller;
  const importing = ctx.docs.import(ws, sample, { ...markdown, signal });
  controller.abort(new Error('stop'));
  await assert.rejects(importing, /stop/);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(ctx.docs.list(ws).length, count);
  const reader = await open(t, { manifest: { capabilities: [] } });
  await assert.rejects(reader.ctx.docs.import(reader.ws, sample, markdown), {
    code: 'missing_capability',
  });
  const refused = await open(t);
  refused.host.binding.permission = async () => false;
  await assert.rejects(refused.ctx.docs.import(refused.ws, sample, markdown), {
    code: 'permission_denied',
  });
});

test('front matter gives the title, and HTML stays inert', async t => {
  const page = await open(t);
  const { ctx, ws } = page;
  const front = '---\ntitle: "Named"\ntags: [a]\n---\n\ntext\n';
  const { docId, warnings } = await ctx.docs.import(ws, front, markdown);
  assert.equal(ctx.docs.title(ws, docId), 'Named');
  assert.match(warnings[0], /tags/);
  assert.deepEqual(await shapeOf(page, docId), [
    { flavour: 'paragraph', text: 'text' },
  ]);
  globalThis.ran = false;
  const html =
    '<title>A &amp; B</title><h2>Head</h2><script>globalThis.ran = true</script>' +
    '<p onclick="globalThis.ran = true">Text <a href="javascript:alert(1)">x</a></p>';
  const result = await ctx.docs.import(ws, html, { format: 'html' });
  assert.equal(globalThis.ran, false);
  assert.equal(ctx.docs.title(ws, result.docId), 'A & B');
  const { text } = await exported(page, result.docId, { format: 'html' });
  assert(text.includes('Head') && !text.includes('onclick'));
  assert(!/<script|javascript:/i.test(text));
  const odd = await ctx.docs.create(ws, { title: '<img src=x>' });
  const safe = await exported(page, odd, { format: 'html' });
  assert(!safe.text.includes('<img src=x>'));
});
