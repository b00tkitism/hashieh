import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app, openWorkspace } from './documents-fixture.mjs';
import { Y } from './load-module.mjs';

const columns = [
  { id: 'status', name: 'Status', type: 'select', options: ['Todo', 'Done'] },
  { id: 'tags', name: 'Tags', type: 'multi-select', options: ['a', 'b', 'c'] },
  { id: 'count', name: 'Count', type: 'number' },
  { id: 'due', name: 'Due', type: 'date' },
  { id: 'ok', name: 'OK', type: 'checkbox' },
  { id: 'part', name: 'Part', type: 'progress' },
  { id: 'text', name: 'Text', type: 'rich-text' },
  { id: 'link', name: 'Link', type: 'link' },
];
const invalid = { code: 'invalid' };

async function open(t, props = {}) {
  const page = await openWorkspace(t);
  const id = await page.ctx.docs.create(page.ws, {
    title: 'Note',
    blocks: [
      {
        flavour: 'affine:database',
        props: { title: 'Tasks', columns, ...props },
      },
    ],
  });
  const doc = await page.ctx.docs.get(page.ws, id);
  const block = doc
    .blocks()
    .find(({ flavour }) => flavour === 'affine:database').id;
  const document = page.workspace.docCollection.docs.get(id);
  /** What the app itself makes of the stored database. */
  const native = () => {
    const store = document.getStore({ id }).load();
    return new app.DatabaseBlockDataSource(store.getBlock(block).model);
  };
  return { ...page, id, doc, block, document, native, db: doc.database(block) };
}
const optionOf = (db, column, name) =>
  db
    .columns()
    .find(({ id }) => id === column)
    .options.find(option => option.name === name).id;

test('rows and cells can be written, and the app reads the same', async t => {
  const { doc, db, native } = await open(t);
  const due = Date.UTC(2026, 0, 2);
  let row;
  doc.transact(() => {
    row = db.insertRow({ title: 'Write', status: 'Done', tags: ['a', 'c'] });
    db.setCell(row, 'count', 3);
    db.setCell(row, 'due', due);
    db.setCell(row, 'ok', true);
    db.setCell(row, 'part', 40);
    db.setCell(row, 'text', 'Some text');
    db.setCell(row, 'link', 'https://example.test/');
  });
  const expected = {
    status: optionOf(db, 'status', 'Done'),
    tags: [optionOf(db, 'tags', 'a'), optionOf(db, 'tags', 'c')],
    count: 3,
    due,
    ok: true,
    part: 40,
    text: 'Some text',
    link: 'https://example.test/',
  };
  const [read] = db.rows();
  assert.equal(read.title, 'Write');
  const { title, ...cells } = read.cells;
  assert.equal(title, 'Write');
  assert.deepEqual(cells, expected);
  const source = native();
  assert.deepEqual(source.rows$.value, [row]);
  for (const [key, value] of Object.entries(expected)) {
    const stored = source.cellValueGet(row, key);
    assert.deepEqual(key === 'text' ? stored.toString() : stored, value, key);
  }
  assert.equal(source.cellValueGet(row, 'title').toString(), 'Write');
  assert.equal(source.viewDataList$.value[0].mode, 'table');
  source.viewManager.viewGet(source.viewDataList$.value[0].id);
});

test('a plugin reads and changes what the app wrote', async t => {
  const { doc, db, native } = await open(t);
  const source = native();
  const row = source.rowAdd('end');
  source.cellValueChange(row, 'count', 5);
  const added = source.propertyAdd('end', { type: 'number', name: 'More' });
  assert.equal(db.cell(row, 'count'), 5);
  assert(db.columns().some(({ id, name }) => id === added && name === 'More'));
  doc.transact(() => {
    db.setCell(row, added, 7);
    db.setCell(row, 'title', 'Named');
    db.setTitle('Other');
  });
  assert.equal(source.cellValueGet(row, added), 7);
  assert.equal(source.cellValueGet(row, 'title').toString(), 'Named');
  assert.equal(db.title, 'Other');
});

test('wrong values are refused and a stale value is noticed', async t => {
  const { doc, db } = await open(t, { rows: [{ title: 'One', Count: 1 }] });
  const [{ id: row }] = db.rows();
  doc.transact(() => {
    for (const [column, value] of [
      ['count', '1'],
      ['status', 'Unknown'],
      ['tags', 'a'],
      ['ok', 1],
      ['part', 101],
      ['due', 'today'],
      ['text', 1],
    ]) {
      assert.throws(() => db.setCell(row, column, value), invalid, column);
    }
    const missing = { code: 'not_found' };
    assert.throws(() => db.setCell(row, 'none', 1), missing);
    assert.throws(() => db.setCell('none', 'count', 1), missing);
    assert.throws(() => db.insertRow({ count: 'x' }), invalid);
    assert.throws(() => db.setCell(row, 'count', 3, 2), { code: 'stale' });
    db.setCell(row, 'count', 2, 1);
  });
  assert.equal(db.rows().length, 1);
  assert.equal(db.cell(row, 'count'), 2);
  assert.throws(() => db.setCell(row, 'count', 3), invalid);
});

test('columns can be added, changed, converted and deleted', async t => {
  const { doc, db, native } = await open(t, {
    rows: [
      { title: 'One', Status: 'Todo', Count: 1 },
      { title: 'Two', Status: 'Done' },
    ],
  });
  const [one, two] = db.rows().map(({ id }) => id);
  const todo = optionOf(db, 'status', 'Todo');
  let price;
  doc.transact(() => {
    price = db.addColumn(
      { name: 'Price', type: 'number', format: 'currencyEUR', decimal: 2 },
      'status'
    );
    db.updateColumn('status', {
      name: 'State',
      options: [{ id: todo, name: 'Open' }, 'Done', 'Later'],
    });
    db.updateColumn('count', { type: 'rich-text' });
    assert.throws(() => db.addColumn({ name: 'X', type: 'none' }), invalid);
    assert.throws(() => db.updateColumn('ok', { options: ['a'] }), invalid);
    assert.throws(() => db.deleteColumn('title'), { code: 'not_found' });
  });
  const source = native();
  assert.deepEqual(source.propertyDataGet(price), {
    decimal: 2,
    format: 'currencyEUR',
  });
  assert.equal(db.columns()[1].id, price);
  assert.equal(db.cell(one, 'status'), todo);
  assert.equal(optionOf(db, 'status', 'Open'), todo);
  assert.equal(source.cellValueGet(one, 'count').toString(), '1');
  doc.transact(() => {
    db.updateColumn('status', { type: 'multi-select' });
    db.updateColumn('count', { type: 'number' });
    db.deleteColumn('ok');
  });
  assert.deepEqual(db.cell(one, 'status'), [todo]);
  assert.deepEqual(db.cell(two, 'status'), [optionOf(db, 'status', 'Done')]);
  assert.equal(db.cell(one, 'count'), 1);
  assert(!db.columns().some(({ id }) => id === 'ok'));
});

test('options keep their IDs in the other type of options', async t => {
  const { doc, db, native } = await open(t, {
    columns: [
      {
        id: 'place',
        name: 'Place',
        type: 'select',
        options: ['Berlin, Germany', 'Paris, France', 'Rome'],
      },
    ],
    rows: [
      { title: 'One', Place: 'Berlin, Germany' },
      { title: 'Two', Place: 'Rome' },
      { title: 'Three' },
    ],
  });
  const cells = () => db.rows().map(row => row.cells.place);
  const options = () => db.columns()[1].options;
  const convert = patch => doc.transact(() => db.updateColumn('place', patch));
  const before = options();
  const [berlin, paris, rome] = before.map(({ id }) => id);
  const [one, two] = db.rows().map(({ id }) => id);
  convert({ type: 'multi-select' });
  assert.deepEqual(cells(), [[berlin], [rome], []]);
  assert.deepEqual(options(), before);
  doc.transact(() => db.setCell(two, 'place', [paris, rome]));
  convert({ type: 'select' });
  assert.deepEqual(cells(), [berlin, paris, null]);
  assert.deepEqual(options(), before);
  // The app does the same with the same data.
  const source = native();
  source.propertyTypeSet('place', 'multi-select');
  assert.deepEqual(cells(), [[berlin], [paris], []]);
  assert.deepEqual(options(), before);
  // New options, of which some are the old ones. Those in use stay.
  convert({
    type: 'select',
    options: [{ id: paris, name: 'Paris' }, 'Rome', 'Oslo'],
  });
  assert.deepEqual(cells(), [berlin, paris, null]);
  assert.deepEqual(
    options().map(({ name }) => name),
    ['Paris', 'Rome', 'Oslo', 'Berlin, Germany']
  );
  assert.deepEqual(
    [0, 1, 3].map(index => options()[index].id),
    [paris, rome, berlin]
  );
  assert.equal(options()[1].color, before[2].color);
  // An option that is gone leaves its ID in the cell, as before.
  doc.transact(() => db.updateColumn('place', { options: ['Paris'] }));
  convert({ type: 'multi-select' });
  assert.deepEqual(native().cellValueGet(one, 'place'), [berlin]);
  assert.deepEqual(db.cell(one, 'place'), []);
});

/** Cells that hold an option which the user deleted in the menu of the app. */
async function openDeletedOption(t) {
  const options = ['Old', 'Live', 'More'];
  const page = await open(t, {
    columns: [
      { id: 'tags', name: 'Tags', type: 'multi-select', options },
      { id: 'one', name: 'One', type: 'select', options },
    ],
    rows: [
      { title: 'Both', Tags: ['Old', 'Live'], One: 'Old' },
      { title: 'Edit', Tags: ['Old', 'Live'], One: 'Old' },
      { title: 'Only old', Tags: ['Old'], One: 'Live' },
    ],
  });
  const { db, native } = page;
  const ids = options.map(name => optionOf(db, 'tags', name));
  for (const id of ['tags', 'one']) {
    const { options: all, ...data } = native().propertyDataGet(id);
    const left = all.filter(({ value }) => value !== 'Old');
    native().propertyDataSet(id, { ...data, options: left });
  }
  const stored = (row, column) => native().cellValueGet(row, column);
  const rows = db.rows().map(({ id }) => id);
  assert.deepEqual(stored(rows[0], 'tags'), ids.slice(0, 2));
  return { ...page, rows, ids, stored };
}

test('a cell with a deleted option can be read, written and copied', async t => {
  const { doc, db, rows, ids, stored } = await openDeletedOption(t);
  const [both, edit, onlyOld] = rows;
  const [old, live, more] = ids;
  const { cells } = db.row(both);
  let copied;
  doc.transact(() => {
    // The value that is there changes nothing.
    db.setCell(both, 'tags', db.cell(both, 'tags'));
    db.setCell(edit, 'tags', [...db.cell(edit, 'tags'), more], [live]);
    db.setCell(edit, 'one', null);
    copied = db.insertRow(cells);
  });
  // Plugins see what the user sees.
  assert.deepEqual(cells, { title: 'Both', tags: [live], one: null });
  assert.deepEqual(db.cell(onlyOld, 'tags'), []);
  assert.deepEqual(db.row(copied).cells, cells);
  assert.deepEqual(stored(both, 'tags'), [old, live]);
  assert.deepEqual(stored(edit, 'tags'), [live, more]);
  assert.equal(stored(edit, 'one'), null);
});

test('a converted cell keeps the options that still exist', async t => {
  const { doc, db, rows, ids, stored } = await openDeletedOption(t);
  const [both, , onlyOld] = rows;
  const [old, live] = ids;
  const convert = (id, type) =>
    doc.transact(() => db.updateColumn(id, { type }));
  convert('tags', 'select');
  assert.equal(stored(both, 'tags'), live);
  // There is nothing else to keep. The app leaves the ID there too.
  assert.equal(stored(onlyOld, 'tags'), old);
  convert('tags', 'multi-select');
  assert.deepEqual(stored(both, 'tags'), [live]);
  assert.deepEqual(stored(onlyOld, 'tags'), [old]);
});

test('a deleted option leaves nothing in a text', async t => {
  const { doc, db, rows } = await openDeletedOption(t);
  const [both, , onlyOld] = rows;
  doc.transact(() => db.updateColumn('tags', { type: 'rich-text' }));
  assert.equal(db.cell(both, 'tags'), 'Live');
  assert.equal(db.cell(onlyOld, 'tags'), '');
});

test('rows can be moved and deleted, with what is in them', async t => {
  const { doc, db, document, native } = await open(t, {
    rows: ['a', 'b', 'c'].map(title => ({ title, Count: 1 })),
  });
  const titles = () => db.rows().map(({ title }) => title);
  const [a, b, c] = db.rows().map(({ id }) => id);
  doc.transact(() => {
    db.moveRow(c, a);
    db.insertRow({ title: 'new' }, b);
    doc.insertBlock(b, { flavour: 'affine:paragraph', text: 'inside' });
  });
  assert.deepEqual(titles(), ['c', 'a', 'new', 'b']);
  doc.transact(() => db.deleteRow(b));
  assert.deepEqual(titles(), ['c', 'a', 'new']);
  assert(!doc.blocks().some(({ text }) => text === 'inside'));
  const cells = document.spaceDoc.getMap('blocks').get(db.id).get('prop:cells');
  assert(!cells.has(b));
  assert.equal(native().rows$.value.length, 3);
});

test('two devices that fill different cells keep both', async t => {
  const { doc, db, document } = await open(t, { rows: [{ title: 'One' }] });
  const [{ id: row }] = db.rows();
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(document.spaceDoc));
  const cells = other.getMap('blocks').get(db.id).get('prop:cells');
  const cell = new Y.Map([
    ['columnId', 'count'],
    ['value', 9],
  ]);
  cells.get(row).set('count', cell);
  doc.transact(() => db.setCell(row, 'ok', true));
  Y.applyUpdate(document.spaceDoc, Y.encodeStateAsUpdate(other));
  assert.equal(db.cell(row, 'count'), 9);
  assert.equal(db.cell(row, 'ok'), true);
});

test('views are listed, added and deleted, and the app opens them', async t => {
  const { doc, db, native } = await open(t, {
    rows: [{ title: 'One', Status: 'Done' }],
    views: [{ type: 'table' }, { type: 'kanban', groupBy: 'Status' }],
  });
  const source = native();
  const kanban = source.viewManager.viewGet(db.views()[1].id);
  assert.equal(db.views()[1].groupBy, 'status');
  assert.equal(kanban.groupTrait.groupInfo$.value.config.name, 'select');
  let id;
  doc.transact(() => {
    assert.throws(
      () => db.addView({ type: 'kanban', groupBy: 'link' }),
      invalid
    );
    id = db.addView({ type: 'table', name: 'Second' });
  });
  assert.equal(source.viewDataGet(id).name, 'Second');
  doc.transact(() => {
    for (const view of db.views().slice(1)) {
      db.deleteView(view.id);
    }
    assert.throws(() => db.deleteView(db.views()[0].id), invalid);
  });
  assert.equal(db.views().length, 1);
});

test('changes to rows and cells are reported, others are not', async t => {
  const { doc, db } = await open(t, { rows: [{ title: 'One' }] });
  const [{ id: row }] = db.rows();
  const events = [];
  const watch = db.onDidChange(event => events.push(event));
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  const note = doc.parent(db.id);
  doc.transact(() =>
    doc.insertBlock(note, { flavour: 'affine:paragraph', text: 'x' })
  );
  await settle();
  // The note is not a part of the database.
  assert.equal(events.length, 0);
  doc.transact(() => db.setCell(row, 'count', 1));
  doc.transact(() => doc.setText(row, 'Two'));
  await settle();
  assert.equal(events.length, 2);
  assert(events.every(({ self }) => self));
  watch.dispose();
  doc.transact(() => db.setCell(row, 'count', 2));
  await settle();
  assert.equal(events.length, 2);
});

test('an edit of a database in a closed note can be undone', async t => {
  const { ctx, ws, id, doc, db, block } = await open(t, {
    rows: [{ title: 'One', Count: 1 }],
  });
  const before = db.rows();
  const edit = await ctx.docs.edit(ws, id, target => {
    const same = target.database(block);
    same.setCell(before[0].id, 'count', 2);
    same.insertRow({ title: 'Two' });
  });
  assert.equal(db.rows().length, 2);
  await edit.undo();
  assert.deepEqual(db.rows(), before);
  assert.throws(() => doc.database(before[0].id), invalid);
});

test('an open editor shows what a plugin changes, and its Undo', async t => {
  const { ctx, ws, id, db, block, document, native } = await open(t, {
    rows: [{ title: 'One', Status: 'Todo', Count: 1 }],
  });
  const source = native();
  const { model } = document.getStore({ id }).load().getBlock(block);
  const [{ id: row }] = db.rows();
  const shown = () => ({
    cells: ['status', 'count', 'text'].map(column =>
      String(source.cellValueGet(row, column))
    ),
    plain: String(model.props.cells[row].count?.value),
    columns: model.props.columns.map(({ name }) => name),
    signals: model.props.columns$.value.map(({ name }) => name),
    title: model.props.title.toString(),
  });
  const before = shown();
  const seen = [];
  const watch = model.propsUpdated.subscribe(({ key }) => seen.push(key));
  const edit = await ctx.docs.edit(ws, id, doc => {
    const same = doc.database(block);
    same.setCell(row, 'count', 2);
    same.setCell(row, 'text', 'new');
    same.setCell(row, 'status', 'Done');
    same.updateColumn('count', { name: 'Amount' });
    same.addColumn({ name: 'Last', type: 'number' });
    same.setTitle('Changed');
  });
  const after = shown();
  assert.deepEqual(after.cells, [optionOf(db, 'status', 'Done'), '2', 'new']);
  assert.equal(after.plain, '2');
  assert(after.columns.includes('Amount') && after.columns.includes('Last'));
  assert.deepEqual(after.signals, after.columns);
  assert.equal(after.title, 'Changed');
  assert(seen.includes('cells') && seen.includes('columns'));
  await edit.undo();
  assert.deepEqual(shown(), before);
  watch.unsubscribe();
});

test('the app follows columns that another device added or Redo brought back', async t => {
  const { ctx, ws, id, db, block, document, native } = await open(t, {
    rows: [{ title: 'One' }],
  });
  const source = native();
  const store = document.getStore({ id }).load();
  const { model } = store.getBlock(block);
  const [{ id: row }] = db.rows();
  // The column of titles needs no entry in the prop.
  const names = list =>
    list.map(({ name }) => name).filter(name => name !== 'Title');
  /** The app, the model and the document have to agree. */
  const agree = () => {
    const expected = names(db.columns());
    assert.deepEqual(names(model.props.columns), expected);
    assert.deepEqual(names(model.props.columns$.value), expected);
    assert.deepEqual(
      names(
        source.properties$.value.map(key => ({
          name: source.propertyNameGet(key),
        }))
      ),
      expected
    );
  };
  const [{ color }] = db.columns().find(c => c.id === 'status').options;
  const options = key =>
    db
      .columns()
      .find(column => column.id === key)
      .options.map(o => o.name);
  const edit = change =>
    ctx.docs.edit(ws, id, doc => change(doc.database(block)));
  /** As the app does when the user adds an option. */
  const addOption = (key, name) => {
    const data = source.propertyDataGet(key);
    source.propertyDataSet(key, {
      options: [...data.options, { id: `id-${name}`, value: name, color }],
    });
  };

  const peer = new Y.Doc();
  const pull = () =>
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(document.spaceDoc));
  const push = () =>
    Y.applyUpdate(document.spaceDoc, Y.encodeStateAsUpdate(peer), 'remote');
  const peerColumns = () =>
    peer.getMap('blocks').get(block).get('prop:columns');
  pull();
  peerColumns().push([
    new Y.Map([
      ['id', 'peer'],
      ['name', 'Peer'],
      ['type', 'select'],
      [
        'data',
        new Y.Map([
          [
            'options',
            Y.Array.from([
              new Y.Map([
                ['id', 'id-X'],
                ['value', 'X'],
                ['color', color],
              ]),
            ]),
          ],
        ]),
      ],
    ]),
  ]);
  push();
  agree();
  await edit(same => {
    same.updateColumn('peer', {
      name: 'Renamed',
      options: [...same.columns().find(c => c.id === 'peer').options, 'Y'],
    });
    same.setCell(row, 'peer', 'Y');
  });
  agree();
  const written = db.cell(row, 'peer');
  addOption('peer', 'Z');
  assert.deepEqual(options('peer'), ['X', 'Y', 'Z']);
  assert.equal(db.cell(row, 'peer'), written);
  agree();

  // The same when the other device changes its column in place.
  pull();
  const last = peerColumns().get(peerColumns().length - 1);
  last.set('name', 'Again');
  push();
  agree();

  store.captureSync();
  const added = source.propertyAdd('end', { type: 'number', name: 'User' });
  store.undo();
  store.redo();
  agree();
  await edit(same => same.updateColumn(added, { name: 'Plugin' }));
  agree();
  source.propertyDataSet(added, { decimal: 2 });
  assert.equal(names(db.columns()).at(-1), 'Plugin');
  agree();
});

// The app copies all cells for each of these, which takes the longer the more
// rows there are. Once for each written cell froze the app for many seconds.
test('an edit of many rows does not copy the database for each cell', async t => {
  const { ctx, ws, id, db, doc, block, document, native } = await open(t);
  const count = 60;
  doc.transact(() => {
    for (let index = 0; index < count; index++) {
      db.insertRow({ title: `Row ${index}`, count: index, tags: ['a', 'b'] });
    }
  });
  const source = native();
  const { model } = document.getStore({ id }).load().getBlock(block);
  let copies = 0;
  t.after(model.props.cells$.subscribe(() => copies++));
  const edit = async (name, change) => {
    copies = 0;
    const done = await ctx.docs.edit(ws, id, doc =>
      change(doc.database(block))
    );
    assert(copies > 0 && copies <= 3, `${name}: ${copies} copies`);
    return done;
  };
  const undo = async (name, done) => {
    copies = 0;
    await done.undo();
    assert(copies > 0 && copies <= 3, `Undo of ${name}: ${copies} copies`);
  };
  /** The signal, the model and the document have to agree. */
  const values = column => {
    const rows = db.rows();
    const read = rows.map(row => row.cells[column]);
    assert.deepEqual(
      rows.map(row => source.cellValueGet(row.id, column) ?? null),
      read
    );
    assert.deepEqual(
      rows.map(row => model.props.cells[row.id][column]?.value ?? null),
      read
    );
    return read;
  };
  const numbers = values('count');
  const tags = values('tags');

  const written = await edit('setCell', same =>
    same.rows().forEach(row => same.setCell(row.id, 'count', 7))
  );
  assert.deepEqual(
    values('count'),
    numbers.map(() => 7)
  );
  await undo('setCell', written);
  assert.deepEqual(values('count'), numbers);

  const converted = await edit('updateColumn', same =>
    same.updateColumn('tags', { type: 'select' })
  );
  assert.deepEqual(
    values('tags'),
    tags.map(() => optionOf(db, 'tags', 'a'))
  );
  await undo('updateColumn', converted);
  assert.deepEqual(values('tags'), tags);

  // A write that fails is taken back in the models too.
  copies = 0;
  assert.throws(() =>
    doc.transact(() => {
      db.rows().forEach(row => db.setCell(row.id, 'count', 8));
      throw new Error('stop');
    })
  );
  assert(copies <= 3, `A failed edit: ${copies} copies`);
  assert.deepEqual(values('count'), numbers);
});
