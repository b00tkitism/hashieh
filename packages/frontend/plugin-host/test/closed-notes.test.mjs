import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app, openWorkspace } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

const { setTimeout: wait } = await import('node:timers/promises');

const text = (value, props) => ({
  flavour: 'affine:paragraph',
  text: value,
  props,
});
const todo = value => ({
  flavour: 'affine:list',
  text: value,
  props: { type: 'todo' },
});
const loaded = ({ workspace }) =>
  [...workspace.docCollection.docs.values()].filter(doc => doc.loaded).length;

async function until(check, message) {
  for (let i = 0; i < 200; i++) {
    if (await check()) {
      return;
    }
    await wait(50);
  }
  assert.fail(message);
}

/** Notes that this page has not opened, as after a restart of the app. */
async function closedNotes(t, inits, options = {}) {
  const first = await openWorkspace(t);
  const ids = [];
  for (const init of inits) {
    ids.push(await first.ctx.docs.create(first.ws, init));
  }
  await first.engine.waitForUpdated();
  const second = await openWorkspace(t, {
    name: first.ws.id,
    ...options,
  });
  await until(
    () => ids.every(id => second.ctx.docs.list(second.ws).includes(id)),
    'The notes are not listed'
  );
  return { ...second, ids, first };
}

const lines = async ({ ctx, ws }, id) => {
  const blocks = await ctx.docs.readBlocks(ws, id);
  const byId = new Map(blocks.map(block => [block.id, block]));
  const note = blocks.find(({ flavour }) => flavour === 'affine:note');
  return note.children.map(child => byId.get(child).text);
};
const noteOf = doc =>
  doc.blocks().find(({ flavour }) => flavour === 'affine:note').id;
const lineOf = (doc, value) =>
  doc.blocks().find(({ text }) => text === value).id;

test('blocks of a closed note can be added, checked, moved and deleted', async t => {
  const page = await closedNotes(t, [
    { title: 'Inbox', blocks: [text('one'), todo('two'), text('three')] },
  ]);
  const { ctx, ws, ids } = page;
  const doc = await ctx.docs.get(ws, ids[0]);
  doc.transact(() => {
    const note = noteOf(doc);
    doc.insertBlock(note, text('four'));
    doc.updateBlock(lineOf(doc, 'two'), { checked: true });
    doc.moveBlock(lineOf(doc, 'three'), note, lineOf(doc, 'one'));
    doc.deleteBlock(lineOf(doc, 'one'));
  });
  assert.equal(doc.block(lineOf(doc, 'two')).props.checked, true);
  await page.engine.waitForUpdated(ids[0]);
  doc.dispose();
  assert.throws(() => doc.blocks(), { code: 'closed' });
  const again = await openWorkspace(t, { name: ws.id });
  assert.deepEqual(await lines(again, ids[0]), ['three', 'two', 'four']);
});

test('edits leave no notes loaded and lose nothing', async t => {
  const count = 200;
  const page = await closedNotes(
    t,
    Array.from({ length: count }, (_, i) => ({
      title: `Note ${i}`,
      blocks: [text(`line ${i}`)],
    }))
  );
  const { ctx, ws, ids } = page;
  assert.equal(loaded(page), 0);
  await Promise.all(
    ids.map((id, i) =>
      ctx.docs.edit(ws, id, doc => {
        doc.insertBlock(noteOf(doc), todo(`task ${i}`));
        doc.records(lineOf(doc, `line ${i}`)).set('done', i);
      })
    )
  );
  await until(() => loaded(page) === 0, 'Notes stay loaded');
  const again = await openWorkspace(t, { name: ws.id });
  for (const [i, id] of ids.entries()) {
    const blocks = await again.ctx.docs.readBlocks(ws, id, undefined, {
      records: true,
    });
    const line = blocks.find(block => block.text === `line ${i}`);
    assert.deepEqual(line.records, { done: i });
    assert(blocks.some(block => block.text === `task ${i}`));
  }
});

test('a note that the app opens during an edit stays loaded', async t => {
  const page = await closedNotes(t, [
    { title: 'Open', blocks: [text('one')] },
    { title: 'Closed', blocks: [text('one')] },
  ]);
  const { ctx, ws, ids, scope } = page;
  const doc = await ctx.docs.get(ws, ids[0]);
  const other = await ctx.docs.get(ws, ids[1]);
  const { release } = scope.get(app.DocsService).open(ids[0]);
  const { docs } = page.workspace.docCollection;
  const { spaceDoc } = docs.get(ids[0]);
  const store = docs.get(ids[0]).getStore({ id: ids[0] }).load();
  doc.transact(() => doc.insertBlock(noteOf(doc), text('two')));
  assert.equal(store.getBlock(lineOf(doc, 'two')).model.text.toString(), 'two');
  doc.dispose();
  other.dispose();
  await until(() => !docs.get(ids[1]).loaded, 'The closed note stays loaded');
  assert.equal(docs.get(ids[0]).loaded, true);
  assert.equal(docs.get(ids[0]).spaceDoc, spaceDoc);
  release();
});

test('the app follows a database of a note that a plugin used in the background', async t => {
  const page = await closedNotes(t, [
    {
      title: 'Closed',
      blocks: [
        {
          flavour: 'affine:database',
          props: {
            title: 'Tasks',
            columns: [{ id: 'count', name: 'Count', type: 'number' }],
            rows: [{ title: 'One', Count: 1 }],
          },
        },
      ],
    },
  ]);
  const { ctx, ws, ids, workspace } = page;
  const [id] = ids;
  const doc = await ctx.docs.get(ws, id);
  const document = workspace.docCollection.docs.get(id);
  const open = t.mock.method(document, 'openTemporaryStore');
  // Without an editor there is no canvas to draw on, but the models are made.
  assert.throws(() =>
    doc.transact(() =>
      doc.canvas.insertElement(doc, {
        kind: 'text',
        text: 'Text',
        position: { x: 0, y: 0 },
      })
    )
  );
  assert.equal(open.mock.callCount(), 1);

  const block = doc
    .blocks()
    .find(({ flavour }) => flavour === 'affine:database').id;
  const { model } = document.getStore({ id }).load().getBlock(block);
  const source = new app.DatabaseBlockDataSource(model);
  const seen = [];
  t.after(
    model.props.columns$.subscribe(columns =>
      seen.push(columns.map(({ name }) => name).join())
    )
  );
  const db = doc.database(block);
  const [{ id: row }] = db.rows();
  const cell = [];
  t.after(
    model.props.cells$.subscribe(cells => cell.push(cells[row].count.value))
  );
  source.cellValueChange(row, 'count', 2);
  assert.equal(cell.at(-1), 2);
  doc.transact(() => {
    db.setCell(row, 'count', 3);
    db.updateColumn('count', { name: 'Amount' });
  });
  assert.equal(cell.at(-1), 3);
  assert.match(seen.at(-1), /Amount/);
  doc.dispose();
});

test('edits of a note that the app keeps loaded do not add up', async t => {
  const page = await closedNotes(t, [
    {
      title: 'Journal',
      blocks: [
        {
          flavour: 'affine:database',
          props: {
            title: 'Tasks',
            columns: [{ id: 'count', name: 'Count', type: 'number' }],
            rows: [{ title: 'One', Count: 1 }],
          },
        },
      ],
    },
  ]);
  const { ctx, ws, ids, workspace } = page;
  const [id] = ids;
  const document = workspace.docCollection.docs.get(id);
  const store = document.getStore({ id }).load();
  const open = t.mock.method(document, 'openTemporaryStore');
  const unload = t.mock.method(document, 'unload');
  for (let i = 1; i <= 3; i++) {
    await ctx.docs.edit(ws, id, doc =>
      doc.insertBlock(noteOf(doc), text(`line ${i}`))
    );
    await until(() => unload.mock.callCount() === i, 'The note is still used');
  }
  assert.equal(document.loaded, true);
  assert.equal(open.mock.callCount(), 1);
  assert.deepEqual((await lines(page, id)).slice(1), [
    'line 1',
    'line 2',
    'line 3',
  ]);

  // The app opens such a store for the preview of each dragged block.
  for (let i = 0; i < 5; i++) {
    document.getStore({
      query: { mode: 'strict', match: [{ id: `${i}`, viewType: 'display' }] },
    });
  }
  const model = store
    .getAllModels()
    .find(({ flavour }) => flavour === 'affine:database');
  const [row] = model.children;
  const cells = model.yBlock.get('prop:cells');
  const copy = t.mock.method(cells, 'entries');
  new app.DatabaseBlockDataSource(model).cellValueChange(row.id, 'count', 2);
  assert.equal(copy.mock.callCount(), 1);
  assert.equal(model.props.cells$.value[row.id].count.value, 2);
});

test('a note works as before after it was freed', async t => {
  const page = await closedNotes(t, [{ title: 'Note', blocks: [text('one')] }]);
  const { ctx, ws, ids, events } = page;
  const document = page.workspace.docCollection.docs.get(ids[0]);
  await ctx.docs.edit(ws, ids[0], doc =>
    doc.insertBlock(noteOf(doc), text('two'))
  );
  await until(() => !document.loaded, 'The note stays loaded');
  page.take();
  const doc = await ctx.docs.get(ws, ids[0]);
  doc.transact(() => doc.insertBlock(noteOf(doc), text('three')));
  assert.deepEqual(await lines(page, ids[0]), ['one', 'two', 'three']);
  assert.deepEqual(
    events.filter(({ kind }) => kind === 'content').map(({ self }) => self),
    [true]
  );
});

test('one edit sets the date of the last change once, and reading never does', async t => {
  const page = await closedNotes(t, [{ title: 'Note', blocks: [text('one')] }]);
  const { ctx, ws, ids, workspace } = page;
  const { meta } = workspace.docCollection;
  const date = () => meta.getDocMeta(ids[0]).updatedDate;
  const before = date();
  const doc = await ctx.docs.get(ws, ids[0]);
  await ctx.docs.readBlocks(ws, ids[0]);
  doc.blocks();
  doc.transact(() => {});
  assert.throws(() =>
    doc.transact(() => {
      doc.setText(lineOf(doc, 'one'), 'none');
      throw new Error('stop');
    })
  );
  assert.equal(date(), before);
  let writes = 0;
  workspace.rootYDoc.on('update', () => writes++);
  await wait(5);
  await ctx.docs.edit(ws, ids[0], note => {
    note.setText(lineOf(note, 'one'), 'two');
    note.insertBlock(noteOf(note), text('three'));
  });
  assert(date() > before);
  assert.equal(writes, 1);
});

test('undo takes back an edit of a closed note', async t => {
  const page = await closedNotes(t, [
    { title: 'Note', blocks: [text('one'), text('two'), todo('three')] },
  ]);
  const { ctx, ws, ids } = page;
  const [id] = ids;
  await ctx.docs.edit(ws, id, doc => {
    doc.records(lineOf(doc, 'two')).set('card', { due: 5 });
    doc.formatText(lineOf(doc, 'two'), 0, 2, { bold: true });
  });
  const state = async () =>
    (
      await ctx.docs.readBlocks(ws, id, undefined, {
        records: true,
        textRuns: true,
      })
    ).sort((a, b) => (a.id < b.id ? -1 : 1));
  const before = await state();
  const edit = await ctx.docs.edit(ws, id, doc => {
    const note = noteOf(doc);
    doc.updateBlock(lineOf(doc, 'three'), { checked: true });
    doc.setText(lineOf(doc, 'one'), 'changed one');
    doc.moveBlock(lineOf(doc, 'three'), note, lineOf(doc, 'changed one'));
    doc.deleteBlock(lineOf(doc, 'two'));
    doc.insertBlock(note, text('four'));
  });
  assert.equal(edit.changed, true);
  assert.deepEqual(await lines(page, id), ['three', 'changed one', 'four']);
  await edit.undo();
  assert.deepEqual(await state(), before);
  await edit.undo();
  assert.deepEqual(await state(), before);
});

test('undo keeps what others added and is refused where they changed the same', async t => {
  const page = await closedNotes(t, [
    { title: 'Note', blocks: [text('one'), text('two')] },
  ]);
  const { ctx, ws, ids } = page;
  const [id] = ids;
  const added = await ctx.docs.edit(ws, id, doc =>
    doc.insertBlock(noteOf(doc), text('mine'))
  );
  const changed = await ctx.docs.edit(ws, id, doc =>
    doc.setText(lineOf(doc, 'one'), 'uno')
  );
  // Another device appends a line and changes the first one.
  const { bin } = await page.engine.storage.getDoc(id);
  const peer = new Y.Doc();
  Y.applyUpdate(peer, bin);
  const vector = Y.encodeStateVector(peer);
  const blocks = [...peer.getMap('blocks').values()];
  const note = blocks.find(b => b.get('sys:flavour') === 'affine:note');
  peer.transact(() => {
    const line = new Y.Map([
      ['sys:id', 'peer'],
      ['sys:flavour', 'affine:paragraph'],
      ['sys:version', 1],
      ['sys:children', new Y.Array()],
      ['prop:type', 'text'],
      ['prop:text', new Y.Text('theirs')],
      ['prop:collapsed', false],
    ]);
    peer.getMap('blocks').set('peer', line);
    note.get('sys:children').push(['peer']);
    blocks
      .find(b => String(b.get('prop:text')) === 'uno')
      .get('prop:text')
      .insert(3, '!');
  });
  await page.engine.storage.pushDocUpdate({
    docId: id,
    bin: Y.encodeStateAsUpdate(peer, vector),
  });
  await until(
    async () => (await lines(page, id)).includes('theirs'),
    'The other device is not heard'
  );
  await added.undo();
  assert.deepEqual(await lines(page, id), ['uno!', 'two', 'theirs']);
  await assert.rejects(changed.undo(), { code: 'stale' });
  assert.deepEqual(await lines(page, id), ['uno!', 'two', 'theirs']);
});

test('an edit that fails or is not allowed changes nothing', async t => {
  let allowed = true;
  const page = await closedNotes(t, [{ title: 'Note', blocks: [text('one')] }]);
  const { ctx, ws, ids, host } = page;
  const [id] = ids;
  await assert.rejects(
    ctx.docs.edit(ws, id, doc => {
      doc.insertBlock(noteOf(doc), text('two'));
      doc.insertBlock('missing', text('three'));
    }),
    { code: 'not_found' }
  );
  await assert.rejects(
    ctx.docs.edit(ws, id, async () => {}),
    { code: 'invalid' }
  );
  await assert.rejects(
    ctx.docs.edit(ws, 'missing', () => {}),
    {
      code: 'not_found',
    }
  );
  host.binding.docPermission = async () => () => allowed;
  const doc = await ctx.docs.get(ws, id);
  allowed = false;
  assert.throws(
    () => doc.transact(() => doc.insertBlock(noteOf(doc), text('two'))),
    { code: 'read_only' }
  );
  await assert.rejects(
    ctx.docs.edit(ws, id, note => note.insertBlock(noteOf(note), text('two'))),
    { code: 'read_only' }
  );
  await assert.rejects(
    ctx.docs.edit(ws, id, () => {}, { signal: AbortSignal.abort() }),
    { name: 'AbortError' }
  );
  // The models did not keep what failed.
  allowed = true;
  doc.transact(() => doc.insertBlock(noteOf(doc), text('last')));
  assert.deepEqual(await lines(page, id), ['one', 'last']);
});

test('two devices append to the same closed note offline', async t => {
  const page = await closedNotes(t, [{ title: 'Note', blocks: [text('one')] }]);
  const { ctx, ws, ids } = page;
  const [id] = ids;
  const { bin } = await page.engine.storage.getDoc(id);
  const other = await openWorkspace(t, { from: page });
  await other.engine.storage.pushDocUpdate({ docId: id, bin });
  await ctx.docs.edit(ws, id, doc =>
    doc.insertBlock(noteOf(doc), text('here'))
  );
  await other.ctx.docs.edit(other.ws, id, doc =>
    doc.insertBlock(noteOf(doc), text('there'))
  );
  const copies = await Promise.all(
    [page, other].map(
      async ({ engine }) => (await engine.storage.getDoc(id)).bin
    )
  );
  await page.engine.storage.pushDocUpdate({ docId: id, bin: copies[1] });
  await other.engine.storage.pushDocUpdate({ docId: id, bin: copies[0] });
  await until(
    async () => (await lines(page, id)).length === 3,
    'The devices do not agree'
  );
  assert.deepEqual(await lines(page, id), await lines(other, id));
  assert.deepEqual((await lines(page, id)).sort(), ['here', 'one', 'there']);
});

test('a plugin that stops lets go of its notes', async t => {
  const page = await closedNotes(t, [{ title: 'Note', blocks: [text('one')] }]);
  await page.ctx.docs.get(page.ws, page.ids[0]);
  await page.ctx.docs.get(page.ws, page.ids[0]);
  assert.equal(loaded(page), 1);
  await page.host.deactivate?.(plugin);
  page.host.entries.get(plugin)?.lifetime.dispose();
  await until(() => loaded(page) === 0, 'The note stays loaded');
});
