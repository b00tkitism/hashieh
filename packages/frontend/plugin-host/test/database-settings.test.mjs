import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app, openWorkspace } from './documents-fixture.mjs';
import { Y } from './load-module.mjs';

const stale = { code: 'stale' },
  invalid = { code: 'invalid' },
  missing = { code: 'not_found' };
const byCount = [
  { columnId: 'count', direction: 'desc' },
  { columnId: 'title', direction: 'asc' },
];
async function open(t, capabilities = ['notes.read', 'workspace.write']) {
  const page = await openWorkspace(t, {
    manifest: { sdkVersion: '1.1.0', capabilities },
  });
  const id = await page.ctx.docs.create(page.ws, {
    title: 'View test',
    blocks: [
      {
        flavour: 'affine:database',
        props: {
          title: 'کارها',
          columns: [
            {
              id: 'status',
              name: 'Status',
              type: 'select',
              options: ['Open', 'Closed'],
            },
            { id: 'count', name: 'Count', type: 'number' },
            { id: 'due', name: 'Deadline', type: 'date' },
            { id: 'description', name: 'Description', type: 'rich-text' },
            { id: 'done', name: 'Done', type: 'checkbox' },
          ],
          rows: [
            { title: 'Z', Count: 2, Status: 'Open' },
            { title: 'A', Count: 2, Status: 'Closed' },
            { title: 'Y', Count: 3, Status: 'Open' },
          ],
          views: [
            { type: 'table', name: 'Original' },
            { type: 'kanban', name: 'Board', groupBy: 'Status' },
          ],
        },
      },
    ],
  });
  const doc = await page.ctx.docs.get(page.ws, id);
  const block = doc.blocks().find(b => b.flavour === 'affine:database').id;
  const source = page.workspace.docCollection.docs.get(id);
  const native = () => {
    const store = source.getStore({ id }).load();
    return new app.DatabaseBlockDataSource(store.getBlock(block).model);
  };
  const db = doc.database(block);
  const raw = source.spaceDoc.getMap('blocks').get(block);
  const [table, board] = db.views().map(view => view.id);
  const change = (id, change) =>
    doc.transact(() =>
      db.updateView(id, { version: db.viewSettings(id).version, ...change })
    );
  return {
    ...page,
    doc,
    db,
    block,
    source,
    id,
    raw,
    table,
    board,
    native,
    change,
  };
}

test('renaming, moving and copying preserve native settings and tab identity', async t => {
  const { db, table, board, doc, raw, native, change } = await open(t);
  const views = raw.get('prop:views');
  const held = views.get(1);
  held.set('future', new Y.Map([['option', 'keep']]));
  const source = native();
  const ids = () => source.viewDataList$.value.map(item => item.id);
  assert.deepEqual(ids(), [table, board]);
  const initial = db.viewSettings(board);
  assert.equal(initial.name, 'Board');
  assert.equal(initial.type, 'kanban');
  assert.deepEqual(initial.sort, []);
  change(board, { name: 'هفتهٔ بعد', before: table });
  assert.deepEqual(ids(), [board, table]);
  assert.equal(views.get(1), held);
  assert.equal(source.viewDataGet(board).name, 'هفتهٔ بعد');
  assert.equal(source.viewDataGet(board).groupBy.columnId, 'status');
  assert.throws(
    () => change(board, { name: 'bad', version: initial.version }),
    stale
  );
  let copy;
  const version = db.viewSettings(board).version;
  doc.transact(() => {
    copy = db.copyView(board, { version, name: 'کپی' });
  });
  assert.deepEqual(ids(), [board, copy, table]);
  assert.equal(source.viewDataGet(copy).name, 'کپی');
  assert.equal(source.viewDataGet(copy).groupBy.columnId, 'status');
  assert.equal(source.viewDataGet(copy).future.option, 'keep');
  assert.throws(
    () => doc.transact(() => db.copyView(board, { version })),
    stale
  );
  change(copy, { name: 'Separate', before: null });
  assert.deepEqual(ids(), [board, table, copy]);
  assert.equal(db.viewSettings(board).name, 'هفتهٔ بعد');
  let added;
  doc.transact(() => {
    added = db.addView({ type: 'table' }, board);
  });
  assert.deepEqual(ids(), [added, board, table, copy]);
  doc.transact(() => db.deleteView(added));
  assert.deepEqual(ids(), [board, table, copy]);
  assert.deepEqual(
    ids(),
    db.views().map(v => v.id)
  );
});

test('native tab updates, duplicates and moves agree with extension reads', async t => {
  const { db, table, board, native, change } = await open(t);
  const source = native();
  const ids = () => db.views().map(item => item.id);
  change(board, { before: table });
  source.viewDataUpdate(board, () => ({ name: 'Native change' }));
  assert.equal(db.viewSettings(board).name, 'Native change');
  const copy = source.viewDataDuplicate(board);
  assert.deepEqual(ids(), [board, copy, table]);
  source.viewDataMoveTo(board, 'end');
  assert.deepEqual(ids(), [copy, table, board]);
  source.viewDataDelete(copy);
  assert.deepEqual(ids(), [table, board]);
  assert.deepEqual(
    ids(),
    source.viewDataList$.value.map(v => v.id)
  );
});

test('native ordered sorts use the requested keys and restore manual order', async t => {
  const { db, native, table, change, raw, board } = await open(t);
  const source = native();
  const view = source.viewManager.viewGet(table);
  const visible = () => view.rows$.value.map(row => db.row(row.rowId).title);
  assert.deepEqual(visible(), ['Z', 'A', 'Y']);
  change(table, { sort: byCount });
  assert.deepEqual(visible(), ['Y', 'A', 'Z']);
  assert.deepEqual(
    db.rows().map(r => r.title),
    ['Z', 'A', 'Y']
  );
  const sort = raw.get('prop:views').get(0).get('sort');
  const manual = sort.get('manuallySort');
  manual.push([db.rows()[0].id]);
  const detached = db.viewSettings(table);
  detached.sort[0].columnId = 'bad';
  assert.deepEqual(db.viewSettings(table).sort, byCount);
  change(table, { sort: [] });
  assert.equal(sort.get('manuallySort'), manual);
  assert.equal(manual.length, 1);
  assert.deepEqual(visible(), ['Z', 'A', 'Y']);
  change(board, { sort: byCount });
  assert.deepEqual(db.viewSettings(board).sort, byCount);
  assert.equal(source.viewDataGet(board).groupBy.columnId, 'status');
});

test('reject malformed settings atomically, including a bad last key or destination', async t => {
  const { db, doc, table, board, raw, change } = await open(t);
  const before = raw.toJSON();
  const { version } = db.viewSettings(table);
  assert.throws(
    () => db.updateView(table, { version, name: 'outside' }),
    invalid
  );
  for (const [patch, err] of [
    [{ name: '  ' }, invalid],
    [{ sort: [...byCount, byCount[0]] }, invalid],
    [{ sort: [...byCount, { columnId: 'bad', direction: 'desc' }] }, missing],
    [{ sort: [{ columnId: 'title', direction: 'up' }] }, invalid],
    [{ before: 'absent' }, missing],
    [{ mode: 'kanban' }, invalid],
  ])
    assert.throws(
      () => change(table, { name: 'bad', before: null, ...patch }),
      err
    );
  assert.throws(
    () => doc.transact(() => db.copyView(table, { version, before: 'absent' })),
    missing
  );
  assert.throws(
    () => doc.transact(() => db.copyView(board, { version })),
    stale
  );
  assert.throws(() => db.viewSettings('bad'), missing);
  assert.deepEqual(raw.toJSON(), before);
});

test('changed settings or schema invalidate a version while unrelated row edits do not', async t => {
  const { db, doc, table, board, raw, change } = await open(t);
  const { version } = db.viewSettings(table);
  doc.transact(() => db.setCell(db.rows()[0].id, 'count', 17));
  change(table, { version, name: 'Current' });
  const current = db.viewSettings(table).version;
  raw.get('prop:views').get(0).set('name', 'Other writer');
  assert.throws(
    () => change(table, { version: current, sort: byCount }),
    stale
  );
  const previous = db.viewSettings(board).version;
  doc.transact(() => db.deleteColumn('count'));
  assert.throws(
    () => change(board, { version: previous, name: 'lost' }),
    stale
  );
  assert.equal(db.viewSettings(table).name, 'Other writer');
});

test('two devices can reorder, rename and edit a sort on one view without losing changes', async t => {
  const { db, source, board, table, change, native } = await open(t);
  const second = new Y.Doc();
  Y.applyUpdate(second, Y.encodeStateAsUpdate(source.spaceDoc));
  const other = second.getMap('blocks').get(db.id).get('prop:views').get(1);
  other.set('name', 'Other');
  change(board, { sort: byCount, before: table });
  Y.applyUpdate(source.spaceDoc, Y.encodeStateAsUpdate(second), 'remote');
  const ui = native();
  assert.equal(ui.viewDataList$.value[0].id, board);
  assert.equal(ui.viewDataGet(board).name, 'Other');
  assert.deepEqual(db.viewSettings(board).sort, byCount);
  assert.equal(ui.viewDataGet(board).groupBy.columnId, 'status');
});

test('closing a handle ends the authority to read or change its view', async t => {
  const { db, doc, board } = await open(t);
  const { version } = db.viewSettings(board);
  doc.dispose();
  assert.throws(() => db.viewSettings(board), { code: 'closed' });
  assert.throws(() => db.updateView(board, { version, name: 'Late' }), {
    code: 'closed',
  });
});

test('native resizing keeps the map of sort keys being edited on another device', async t => {
  const { db, source, table, change, native, raw } = await open(t);
  const ui = native();
  const view = ui.viewManager.viewGet(table);
  change(table, { sort: byCount });
  const first = raw.get('prop:views').get(0);
  const sort = first.get('sort');
  const second = new Y.Doc();
  Y.applyUpdate(second, Y.encodeStateAsUpdate(source.spaceDoc));
  const other = second.getMap('blocks').get(db.id).get('prop:views').get(0);
  other.get('sort').get('sortBy').get(0).set('desc', false);
  other.set('name', 'Renamed elsewhere');
  view.propertyGetOrCreate('count').viewDataUpdate(() => ({ width: 310 }));
  assert.equal(first.get('sort') === sort, true);
  Y.applyUpdate(source.spaceDoc, Y.encodeStateAsUpdate(second), 'remote');
  const current = db.viewSettings(table);
  assert.equal(current.name, 'Renamed elsewhere');
  assert.equal(current.sort[0].direction, 'asc');
  assert.equal(
    ui.viewDataGet(table).columns.find(c => c.id === 'count').width,
    310
  );
});

test('removing a column preserves remaining sort keys, and an empty patch clears dead references', async t => {
  const { db, doc, table, change, native, raw } = await open(t);
  change(table, { sort: byCount });
  const ui = native().viewManager.viewGet(table);
  doc.transact(() => db.deleteColumn('count'));
  assert.deepEqual(db.viewSettings(table).sort, byCount.slice(1));
  assert.deepEqual(
    ui.rows$.value.map(row => db.row(row.rowId).title),
    ['A', 'Y', 'Z']
  );
  change(table, { sort: [] });
  assert.equal(
    raw.get('prop:views').get(0).get('sort').get('sortBy').length,
    0
  );
  change(table, { sort: [{ columnId: 'due', direction: 'desc' }] });
  doc.transact(() => db.deleteColumn('due'));
  assert.deepEqual(db.viewSettings(table).sort, []);
  change(table, { sort: [] });
  assert.equal(
    raw.get('prop:views').get(0).get('sort').get('sortBy').length,
    0
  );
});

test('an empty value tied with another empty value falls through to the next key', async t => {
  const { db, doc, table, change, native } = await open(t);
  const ui = native().viewManager.viewGet(table);
  const rows = db.rows().map(r => r.id);
  for (const key of ['count', 'status', 'due']) {
    doc.transact(() => {
      for (const row of rows) db.setCell(row, key, null);
    });
    change(table, { sort: [{ columnId: key, direction: 'desc' }, byCount[1]] });
    assert.deepEqual(
      ui.rows$.value.map(row => db.row(row.rowId).title),
      ['A', 'Y', 'Z']
    );
  }
});

test('grouped tables sort rows until the user clears sorting, then recover the group order', async t => {
  const { db, table, change, native } = await open(t);
  const source = native();
  const ui = source.viewManager.viewGet(table);
  const [z, , y] = db.rows().map(r => r.id);
  source.viewDataUpdate(table, () => ({
    groupBy: {
      type: 'groupBy',
      columnId: 'status',
      name: 'select',
      hideEmpty: false,
    },
    groupProperties: [],
  }));
  const group = () =>
    ui.groupTrait.groupsDataList$.value.find(g => g.rows.length === 2);
  const key = group().key;
  source.viewDataUpdate(table, () => ({
    groupProperties: [{ key, manuallyCardSort: [z, y] }],
  }));
  const ids = () => group().rows.map(row => row.rowId);
  assert.deepEqual(ids(), [z, y]);
  change(table, { sort: byCount });
  assert.deepEqual(ids(), [y, z]);
  change(table, { sort: [] });
  assert.deepEqual(ids(), [z, y]);
});

test('native filters apply nested groups, typed values, options, empty cells and date offsets', async t => {
  const { db, table, native, doc, change } = await open(t);
  const view = native().viewManager.viewGet(table);
  const shown = () => view.rows$.value.map(item => db.row(item.rowId).title);
  const [z, a, y] = db.rows().map(item => item.id);
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  doc.transact(() => {
    db.setCell(z, 'due', day.getTime() - 1000);
    db.setCell(a, 'due', day.getTime() + 1000);
    db.setCell(y, 'done', true);
  });
  const status = db.columns().find(c => c.id === 'status').options[0].id;
  const filter = {
    mode: 'all',
    conditions: [
      { columnId: 'count', operator: 'greaterOrEqual', value: 2 },
      {
        mode: 'any',
        conditions: [
          { columnId: 'title', operator: 'startsWith', value: 'Y' },
          { columnId: 'due', operator: 'before', value: { daysFromToday: 0 } },
        ],
      },
      { columnId: 'status', operator: 'oneOf', value: [status] },
    ],
  };
  change(table, { filter });
  assert.deepEqual(db.viewSettings(table).filter, filter);
  assert.deepEqual(shown(), ['Z', 'Y']);
  const apply = (columnId, operator, value) =>
    change(table, {
      filter: { mode: 'all', conditions: [{ columnId, operator, value }] },
    });
  apply('due', 'after', { daysFromToday: 0 });
  assert.deepEqual(shown(), ['A']);
  apply('due', 'before', day.getTime());
  assert.deepEqual(shown(), ['Z']);
  apply('due', 'empty');
  assert.deepEqual(shown(), ['Y']);
  apply('due', 'notEmpty');
  assert.deepEqual(shown(), ['Z', 'A']);
  apply('title', 'doesNotContain', 'a');
  assert.deepEqual(shown(), ['Z', 'Y']);
  apply('count', 'lessThan', 3);
  assert.deepEqual(shown(), ['Z', 'A']);
  apply('done', 'checked');
  assert.deepEqual(shown(), ['Y']);
  change(table, { filter: { mode: 'all', conditions: [] } });
  assert.deepEqual(shown(), ['Z', 'A', 'Y']);
});

test('filter inputs reject cycles, stale options and wrong operands before renaming a tab', async t => {
  const { db, table, change } = await open(t);
  const original = db.viewSettings(table);
  const group = { mode: 'all', conditions: [] };
  group.conditions.push(group);
  assert.throws(() => change(table, { filter: group, name: 'Never' }), {
    code: 'limit',
  });
  for (const [condition, reason = invalid] of [
    [{ columnId: 'due', operator: 'before', value: { daysFromToday: 0.25 } }],
    [{ columnId: 'count', operator: 'is', value: '2' }],
    [{ columnId: 'done', operator: 'checked', value: true }],
    [{ columnId: 'title', operator: 'contains' }],
    [{ columnId: 'missing', operator: 'empty' }, missing],
    [{ columnId: 'status', operator: 'oneOf', value: ['missing'] }, missing],
    [{ columnId: 'title', operator: 'unknown' }],
  ])
    assert.throws(
      () =>
        change(table, {
          filter: { mode: 'any', conditions: [condition] },
          name: 'Never',
        }),
      reason
    );
  assert.deepEqual(db.viewSettings(table), original);
});
test('unreadable native operators survive a rename and can be replaced explicitly', async t => {
  const { raw, table, change, db } = await open(t);
  const view = raw.get('prop:views').get(0);
  const conditions = view.get('filter').get('conditions');
  conditions.push([new Y.Map([['type', 'future']])]);
  assert.equal(db.viewSettings(table).filter, null);
  change(table, { name: 'Kept' });
  assert.equal(
    view.get('filter').get('conditions').get(0).get('type'),
    'future'
  );
  change(table, { filter: { mode: 'all', conditions: [] } });
  assert.deepEqual(db.viewSettings(table).filter, {
    mode: 'all',
    conditions: [],
  });
});

test('the total view budget is checked before a large valid filter or rename can make it unreadable', async t => {
  const { db, table, raw, change } = await open(t);
  const target = raw
    .get('prop:columns')
    .toArray()
    .find(item => item.get('id') === 'status')
    .get('data');
  const ids = Array.from({ length: 256 }, (_, i) =>
    String(i).padStart(256, '0')
  );
  const options = new Y.Array();
  options.push(
    ids.map(
      id =>
        new Y.Map([
          ['id', id],
          ['value', id.slice(-3)],
          ['color', 'red'],
        ])
    )
  );
  target.set('options', options);
  const filter = {
    mode: 'any',
    conditions: Array.from({ length: 16 }, () => ({
      columnId: 'status',
      operator: 'oneOf',
      value: ids,
    })),
  };
  const before = db.viewSettings(table);
  assert.throws(() => change(table, { name: 'Large', filter, sort: byCount }), {
    code: 'limit',
  });
  assert.deepEqual(db.viewSettings(table), before);
  change(table, { name: 'Still editable' });
  assert.equal(db.viewSettings(table).name, 'Still editable');
});
test('no-operand filters ignore a retained native date or text literal', async t => {
  const { db, table, raw, change } = await open(t);
  const condition = {
    columnId: 'due',
    operator: 'before',
    value: { daysFromToday: -1 },
  };
  change(table, { filter: { mode: 'all', conditions: [condition] } });
  const native = raw
    .get('prop:views')
    .get(0)
    .get('filter')
    .get('conditions')
    .get(0);
  native.set('function', 'isEmpty');
  assert.deepEqual(db.viewSettings(table).filter, {
    mode: 'all',
    conditions: [{ columnId: 'due', operator: 'empty' }],
  });
});

test('native groups follow option order, direction, empty and hidden flags without losing manual rows', async t => {
  const { db, raw, native, table, board, change } = await open(t);
  const source = native();
  const view = source.viewManager.viewGet(table);
  const boardView = source.viewManager.viewGet(board);
  const [yes, no] = db
    .columns()
    .find(c => c.id === 'status')
    .options.map(item => item.id);
  const groups = v => v.groupTrait.groupsDataList$.value?.map(g => g.key);
  assert.equal(db.viewSettings(table).grouping, null);
  assert.deepEqual(db.viewSettings(board).grouping.order, [
    'Ungroups',
    yes,
    no,
  ]);
  change(table, {
    grouping: { columnId: 'status', order: [no, yes], showEmpty: true },
  });
  assert.deepEqual(groups(view), [no, yes, 'Ungroups']);
  const target = raw.get('prop:views').get(0);
  const props = target.get('groupProperties');
  props.get(1).get('manuallyCardSort').push([db.rows()[2].id]);
  props.get(1).set('future', true);
  change(table, {
    grouping: { columnId: 'status', direction: 'desc', showEmpty: false },
  });
  assert.deepEqual(groups(view), [yes, no]);
  assert.equal(target.get('groupProperties'), props);
  assert.deepEqual(
    view.groupTrait.groupsDataList$.value[0].rows.map(
      row => db.row(row.rowId).title
    ),
    ['Y', 'Z']
  );
  change(table, {
    grouping: {
      columnId: 'status',
      direction: 'asc',
      order: [yes, no],
      hidden: [no],
    },
  });
  assert.deepEqual(groups(view), [yes]);
  assert.equal(target.get('groupProperties').get(0).get('future'), true);
  assert.equal(
    target.get('groupProperties').get(0).get('manuallyCardSort').length,
    1
  );
  const before = db.viewSettings(table);
  change(table, {
    name: 'Retain groups',
    sort: byCount,
    layout: { columns: [{ id: 'count', width: 319 }] },
  });
  assert.deepEqual(db.viewSettings(table).grouping, before.grouping);
  assert.deepEqual(groups(view), [yes]);
  change(table, {
    grouping: { columnId: 'done', order: ['false', 'true'], showEmpty: true },
  });
  assert.deepEqual(groups(view), ['false', 'true']);
  assert.deepEqual(db.viewSettings(table).grouping.hidden, []);
  change(table, { grouping: null });
  assert.equal(db.viewSettings(table).grouping, null);
  assert.equal(groups(view), undefined);
  change(board, {
    grouping: { columnId: 'status', order: [no, yes], showEmpty: false },
  });
  assert.deepEqual(groups(boardView), [no, yes]);
  change(board, { grouping: { columnId: 'done', showEmpty: true } });
  assert.deepEqual(groups(boardView), ['true', 'false']);
});

test('native grouping by date interval, text and buckets survives copying', async t => {
  const { db, table, native, doc, change } = await open(t);
  const view = native().viewManager.viewGet(table);
  for (const [interval, name] of [
    ['day', 'date-day'],
    ['weekSunday', 'date-week-sun'],
    ['weekMonday', 'date-week-mon'],
    ['month', 'date-month'],
    ['year', 'date-year'],
    ['relative', 'date-relative'],
  ]) {
    const grouping = {
      columnId: 'due',
      interval,
      showEmpty: true,
      direction: 'desc',
    };
    change(table, { grouping });
    assert.equal(view.groupTrait.groupInfo$.value.config.name, name);
    assert.deepEqual(db.viewSettings(table).grouping, {
      ...grouping,
      order: [],
      hidden: [],
    });
  }
  for (const [columnId, name] of [
    ['description', 'text'],
    ['count', 'number'],
    ['title', 'text'],
  ]) {
    change(table, { grouping: { columnId } });
    assert.equal(view.groupTrait.groupInfo$.value.config.name, name);
  }
  const settings = db.viewSettings(table);
  let copy;
  doc.transact(() => {
    copy = db.copyView(table, { version: settings.version });
  });
  assert.deepEqual(db.viewSettings(copy).grouping, settings.grouping);
  change(table, { grouping: null });
  assert.deepEqual(db.viewSettings(copy).grouping, settings.grouping);
});

test('native column layout includes omitted columns and preserves extra settings and card headers', async t => {
  const { db, table, board, native, raw, change } = await open(t);
  const initial = db.viewSettings(table).layout;
  assert.deepEqual(
    initial.columns.map(c => c.id),
    db.columns().map(c => c.id)
  );
  assert.equal(initial.columns[0].width, 260);
  assert.equal(initial.columns[1].width, 180);
  const order = initial.columns.map(c => c.id).reverse();
  const source = native();
  const view = source.viewManager.viewGet(table);
  const cards = source.viewManager.viewGet(board);
  change(table, {
    layout: {
      order,
      columns: [
        { id: 'description', visible: false },
        { id: 'count', width: 324, statistic: 'sum' },
        { id: 'done', width: 34 },
      ],
    },
  });
  assert.deepEqual(
    view.properties$.value.map(c => c.id),
    order.filter(id => id !== 'description')
  );
  assert.equal(view.propertyGetOrCreate('count').width$.value, 324);
  assert.equal(view.propertyGetOrCreate('count').statCalcOp$.value, 'sum');
  const held = raw
    .get('prop:views')
    .get(0)
    .get('columns')
    .get(order.indexOf('count'));
  held.set('future', 'yes');
  change(table, {
    layout: {
      columns: [
        { id: 'description', visible: true },
        { id: 'count', statistic: null },
      ],
    },
  });
  assert.equal(
    raw.get('prop:views').get(0).get('columns').get(order.indexOf('count')),
    held
  );
  assert.equal(held.get('future'), 'yes');
  assert.equal(view.propertyGetOrCreate('count').statCalcOp$.value, undefined);
  assert.equal(view.propertyGetOrCreate('count').width$.value, 324);
  assert.deepEqual(
    view.properties$.value.map(c => c.id),
    order
  );
  change(board, {
    layout: {
      order,
      cardTitle: 'description',
      cardIcon: false,
      columns: [{ id: 'count', visible: false }],
    },
  });
  assert.equal(cards.getHeaderTitle('any').id, 'description');
  assert.equal(cards.getHeaderIcon('any'), undefined);
  assert.deepEqual(
    cards.properties$.value.map(c => c.id),
    order.filter(id => id !== 'count')
  );
  assert.equal(db.viewSettings(board).layout.cardIcon, false);
  change(board, { layout: { cardTitle: null, cardIcon: true } });
  assert.equal(cards.getHeaderTitle('any'), undefined);
  assert.equal(cards.getHeaderIcon('any').id, 'type');
  assert.equal(db.viewSettings(board).grouping.columnId, 'status');
});

test('reject invalid grouping and layout atomically even after valid settings', async t => {
  const { db, table, board, raw, change } = await open(t);
  const unavailable = { code: 'unavailable' };
  const before = raw.toJSON();
  const fields = db.columns().map(c => c.id);
  for (const [id, patch, error] of [
    [board, { grouping: null }, unavailable],
    [table, { grouping: { columnId: 'gone' } }, missing],
    [table, { grouping: { columnId: 'count', interval: 'day' } }, invalid],
    [
      table,
      { grouping: { columnId: 'done', order: ['true', 'true'] } },
      invalid,
    ],
    [table, { grouping: { columnId: 'due', order: ['today'] } }, unavailable],
    [table, { grouping: { columnId: 'status', hidden: ['unknown'] } }, missing],
    [table, { layout: { order: fields.slice(1) } }, invalid],
    [
      table,
      { layout: { columns: fields.map(id => ({ id, visible: false })) } },
      invalid,
    ],
    [
      table,
      {
        layout: {
          columns: [
            { id: 'count', width: 130 },
            { id: 'done', width: 33 },
          ],
        },
      },
      invalid,
    ],
    [table, { layout: { columns: [{ id: 'count', width: 10000 }] } }, invalid],
    [
      table,
      {
        layout: {
          columns: [
            { id: 'count', statistic: 'sum' },
            { id: 'title', statistic: 'average' },
          ],
        },
      },
      invalid,
    ],
    [table, { layout: { cardIcon: true } }, unavailable],
    [board, { layout: { cardTitle: 'count' } }, unavailable],
    [
      board,
      { layout: { columns: [{ id: 'count', width: 180 }] } },
      unavailable,
    ],
    [
      board,
      { layout: { columns: [{ id: 'missing', visible: true }] } },
      missing,
    ],
    [
      table,
      {
        grouping: { columnId: 'done' },
        layout: { columns: [{ id: 'gone', width: 155 }] },
      },
      missing,
    ],
  ]) {
    assert.throws(
      () => change(id, { name: 'bad', before: null, sort: byCount, ...patch }),
      error
    );
    assert.deepEqual(raw.toJSON(), before);
  }
});

test('layout cells and group display flags retain concurrent changes by another writer', async t => {
  const { db, table, doc, source, change } = await open(t);
  change(table, {
    layout: { columns: [{ id: 'count', width: 228 }] },
    grouping: { columnId: 'done', showEmpty: true },
  });
  const second = new Y.Doc();
  Y.applyUpdate(second, Y.encodeStateAsUpdate(source.spaceDoc));
  const other = second.getMap('blocks').get(db.id).get('prop:views').get(0);
  other
    .get('columns')
    .toArray()
    .find(c => c.get('id') === 'due')
    .set('width', 333);
  other.get('groupBy').set('hideEmpty', true);
  change(table, {
    layout: { columns: [{ id: 'count', width: 250 }] },
    grouping: { columnId: 'done', direction: 'desc' },
  });
  const ticket = db.viewSettings(table).version;
  Y.applyUpdate(source.spaceDoc, Y.encodeStateAsUpdate(second), 'remote');
  const { layout, grouping } = db.viewSettings(table);
  assert.equal(layout.columns.find(c => c.id === 'count').width, 250);
  assert.equal(layout.columns.find(c => c.id === 'due').width, 333);
  assert.equal(grouping.direction, 'desc');
  assert.equal(grouping.showEmpty, false);
  assert.throws(
    () =>
      doc.transact(() =>
        db.updateView(table, {
          version: ticket,
          layout: { columns: [{ id: 'due', width: 444 }] },
        })
      ),
    stale
  );
});

test('native resizing and visibility changes keep the other peer’s property and extra fields', async t => {
  const { db, table, native, source, change, raw } = await open(t);
  const view = native().viewManager.viewGet(table);
  change(table, {
    layout: { columns: [{ id: 'count', width: 248, statistic: 'sum' }] },
  });
  const first = raw.get('prop:views').get(0);
  const columns = first.get('columns');
  const held = columns.toArray().find(c => c.get('id') === 'count');
  held.set('future', 'yes');
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(source.spaceDoc));
  const remote = other
    .getMap('blocks')
    .get(db.id)
    .get('prop:views')
    .get(0)
    .get('columns');
  remote
    .toArray()
    .find(c => c.get('id') === 'due')
    .set('width', 333);
  remote
    .toArray()
    .find(c => c.get('id') === 'count')
    .set('hide', true);
  view.propertyGetOrCreate('count').updateWidth(301);
  view.propertyGetOrCreate('description').hideSet(true);
  view.propertyGetOrCreate('count').updateStatCalcOp();
  assert.equal(first.get('columns'), columns);
  assert.equal(held.get('future'), 'yes');
  Y.applyUpdate(source.spaceDoc, Y.encodeStateAsUpdate(other), 'remote');
  const state = db.viewSettings(table).layout;
  assert.equal(state.columns.find(c => c.id === 'count').width, 301);
  assert.equal(state.columns.find(c => c.id === 'count').visible, false);
  assert.equal(state.columns.find(c => c.id === 'count').statistic, null);
  assert.equal(state.columns.find(c => c.id === 'due').width, 333);
  assert.equal(state.columns.find(c => c.id === 'description').visible, false);
  assert.equal(view.propertyGetOrCreate('due').width$.value, 333);
});

test('a peer changing the previous grouping cannot mismatch a new column and strategy', async t => {
  const { db, board, raw, change, source, doc } = await open(t);
  doc.transact(() =>
    db.addColumn({
      id: 'another',
      type: 'select',
      name: 'Another',
      options: ['One', 'Two'],
    })
  );
  const held = raw.get('prop:views').get(1).get('groupBy');
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(source.spaceDoc));
  const old = other
    .getMap('blocks')
    .get(db.id)
    .get('prop:views')
    .get(1)
    .get('groupBy');
  old.set('columnId', 'done');
  old.set('name', 'boolean');
  change(board, { grouping: { columnId: 'another' } });
  assert.notEqual(raw.get('prop:views').get(1).get('groupBy'), held);
  Y.applyUpdate(source.spaceDoc, Y.encodeStateAsUpdate(other), 'remote');
  assert.equal(db.viewSettings(board).grouping.columnId, 'another');
  assert.equal(
    raw.get('prop:views').get(1).get('groupBy').get('name'),
    'select'
  );
});

test('hiding and unhiding a group never promotes it to the front of the table or board', async t => {
  const { db, board, table, native, change, doc } = await open(t);
  doc.transact(() =>
    db.addColumn({
      id: 'codes',
      type: 'select',
      name: 'Codes',
      options: [
        { id: '2', name: 'Later' },
        { id: '1', name: 'First' },
        { id: 't', name: 'Third' },
      ],
    })
  );
  const views = native().viewManager;
  for (const id of [board, table]) {
    const view = views.viewGet(id);
    const groups = () => view.groupTrait.groupsDataList$.value.map(g => g.key);
    for (const columnId of ['status', 'codes']) {
      change(id, { grouping: { columnId, showEmpty: true } });
      const order = groups();
      assert.deepEqual(db.viewSettings(id).grouping.order, order);
      const last = order.at(-1);
      change(id, { grouping: { columnId, hidden: [last] } });
      assert.deepEqual(groups(), order.slice(0, -1));
      assert.deepEqual(db.viewSettings(id).grouping.order, order);
      change(id, { grouping: { columnId, hidden: [] } });
      assert.deepEqual(groups(), order);
      change(id, { grouping: { columnId, order: [last] } });
      assert.equal(groups()[0], last);
    }
  }
});

test('only native groupable columns can create or retarget boards and deleted columns can be repaired', async t => {
  const { db, table, board, doc, change } = await open(t);
  for (const columnId of ['count', 'description', 'due', 'title']) {
    assert.throws(() => change(board, { grouping: { columnId } }), {
      code: 'unavailable',
    });
    assert.throws(
      () =>
        doc.transact(() => db.addView({ type: 'kanban', groupBy: columnId })),
      invalid
    );
  }
  change(board, { layout: { cardTitle: 'description' } });
  change(table, { grouping: { columnId: 'status' } });
  doc.transact(() => {
    db.deleteColumn('description');
    db.deleteColumn('status');
  });
  assert.equal(db.viewSettings(board).grouping, undefined);
  assert.equal(db.viewSettings(board).layout.cardTitle, null);
  change(board, {
    layout: { cardTitle: 'title' },
    grouping: { columnId: 'done' },
  });
  assert.equal(db.viewSettings(board).layout.cardTitle, 'title');
  assert.equal(db.viewSettings(board).grouping.columnId, 'done');
  change(table, { grouping: null });
  assert.equal(db.viewSettings(table).grouping, null);
});
