import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app, openWorkspace } from './documents-fixture.mjs';

const gallery = 'ext:org.example.test:gallery';
const rating = 'ext:org.example.test:rating';
const other = 'ext:org.example.other:map';

/** A note with a database, as AFFiNE without plugins sees it. */
async function open(t, options) {
  const page = await openWorkspace(t, options);
  // All databases of an app share the types.
  t.after(() => page.host.disable(page.host.entries.get('org.example.test')));
  const id = await page.ctx.docs.create(page.ws, {
    title: 'Board',
    blocks: [
      {
        flavour: 'affine:database',
        props: {
          title: 'Tasks',
          columns: [
            { id: 'text', name: 'Text', type: 'rich-text' },
            { id: 'count', name: 'Count', type: 'number' },
          ],
          rows: [
            { title: 'One', text: '3', count: 2 },
            { title: 'Two', text: '1', count: 1 },
          ],
        },
      },
    ],
  });
  const doc = await page.ctx.docs.get(page.ws, id);
  const block = doc
    .blocks()
    .find(({ flavour }) => flavour === 'affine:database').id;
  const store = page.workspace.docCollection.docs.get(id).getStore({ id });
  store.load();
  const { model } = store.getBlock(block);
  const stored = key => JSON.parse(JSON.stringify(model.yBlock.get(key)));
  const native = () => new app.DatabaseBlockDataSource(model);
  return { ...page, id, doc, block, store, model, stored, native };
}
/** Marks the stored view and column, as this host does for a plugin. */
const mark = ({ model, store }, view = gallery, column = rating) =>
  store.transact(() => {
    model.props.views = model.props.views.map(item => ({
      ...item,
      extension: view,
    }));
    model.props.columns = model.props.columns.map(item =>
      item.id === 'text' ? { ...item, data: { extension: column } } : item
    );
  });

test('AFFiNE alone cannot open a view of an unknown type', async t => {
  const page = await open(t);
  page.store.transact(() => {
    page.model.props.views = page.model.props.views.map(item => ({
      ...item,
      mode: gallery,
    }));
  });
  // The whole database fails with it, so such a type must never be stored.
  assert.throws(() => page.native().viewManager.currentView$.value, {
    message: /Unknown view type/,
  });
});

test('without the plugin, AFFiNE shows a table and text, and keeps both types', async t => {
  const page = await open(t);
  mark(page, other, other);
  const source = page.native();
  const { viewManager } = source;
  const view = viewManager.currentView$.value;
  assert.equal(view.type, 'table');
  assert.equal(source.propertyTypeGet('text'), 'rich-text');
  assert.deepEqual(
    view.rows$.value.map(
      ({ rowId }) => view.cellGetOrCreate(rowId, 'text').stringValue$.value
    ),
    ['3', '1']
  );
  // What a user does there.
  view.nameSet('Renamed');
  view.properties$.value.find(({ id }) => id === 'text').hideSet(true);
  source.propertyNameSet('text', 'Stars');
  const [row] = source.rows$.value;
  view.cellGetOrCreate(row, 'count').valueSet(5);
  source.viewDataDuplicate(view.id);
  source.propertyDuplicate('text');
  const views = page.stored('prop:views');
  assert.deepEqual(
    views.map(({ mode, extension }) => [mode, extension]),
    [
      ['table', other],
      ['table', other],
    ]
  );
  assert.equal(views[0].name, 'Renamed');
  assert.deepEqual(
    page
      .stored('prop:columns')
      .filter(({ type }) => type === 'rich-text')
      .map(({ data }) => data),
    [{ extension: other }, { extension: other }]
  );
  // Another type there is what the user wants to see everywhere.
  source.propertyTypeSet('text', 'number');
  const [column] = page.stored('prop:columns');
  assert.equal(column.type, 'number');
  assert.equal(column.data.extension, undefined);
  assert.equal(source.cellValueGet(row, 'text'), 3);
});

const { signal } = app.modules['@preact/signals-core'];
const mounts = [];
/** Shows its props, and records what happens to it. */
const recorder = (name, draw) => (el, props) => {
  const view = { name, el, props, updates: 0, isDisposed: false };
  mounts.push(view);
  draw(el, props);
  return {
    update(next) {
      view.props = next;
      view.updates++;
      el.replaceChildren();
      draw(el, next);
    },
    dispose() {
      view.isDisposed = true;
    },
  };
};
const stars = (el, { value }) => {
  el.textContent = '*'.repeat(value ?? 0);
};
const titles = (el, { rows }) => {
  el.textContent = rows.map(({ title }) => title).join(',');
};
const plugin = {
  configure(host) {
    host.registerDatabaseColumn({
      type: rating,
      name: 'Rating',
      defaultValue: 0,
      toText: String,
      fromText: text => {
        const value = Number(text);
        return value >= 0 && value <= 5 ? value : undefined;
      },
      mountCell: recorder('cell', stars),
    });
    host.registerDatabaseView({
      type: gallery,
      name: 'Gallery',
      mount: recorder('view', titles),
    });
  },
  activate: ctx => ctx,
};
const withPlugin = {
  plugin,
  modules: app.modules,
  databases: async () => app.databaseExtensions,
};
const settle = () => new Promise(resolve => setTimeout(resolve, 20));
// This page cannot make custom elements. Chromium tests the real one, see
// database-views.mjs.
const createElement = document.createElement.bind(document);
document.createElement = (name, options) => {
  const el = createElement(name, options);
  if (name === 'affine-ext-mount') {
    const point = new app.MountPoint({
      name: 'View',
      open: () => {
        const container = createElement('span');
        el.append(container);
        return container;
      },
      close: () => el.replaceChildren(),
    });
    Object.defineProperty(el, 'content', { set: next => point.show(next) });
  }
  return el;
};
/** Draws one view of a database as the block does. */
function show(t, source) {
  const el = document.createElement('div');
  document.body.append(el);
  const view = source.viewManager.currentView$.value;
  const Logic = view.meta.renderer.pcLogic(view);
  const root = {
    config: { headerWidget: undefined, eventTrace() {} },
    selection$: { value: undefined },
    opened: [],
    openDetailPanel: ({ rowId }) => root.opened.push(rowId),
  };
  const logic = new Logic(root, view);
  const drawn = logic.renderer(el, { logic }, () => {});
  t.after(() => {
    drawn.unmount();
    el.remove();
  });
  return { el, logic, root, view, drawn };
}

test('a plugin shows its view and column where others see a table and text', async t => {
  mounts.length = 0;
  const page = await open(t, withPlugin);
  const { doc, block, ctx } = page;
  assert(ctx.env.supports('database-types'));
  const db = doc.database(block);
  let view;
  let stars;
  doc.transact(() => {
    view = db.addView({ type: gallery });
    stars = db.addColumn({ name: 'Stars', type: rating });
    for (const [index, { id }] of db.rows().entries()) {
      db.setCell(id, stars, index + 3);
    }
  });
  const stored = page.stored('prop:views').find(({ id }) => id === view);
  assert.equal(stored.mode, 'table');
  assert.equal(stored.name, 'Gallery');
  const column = page.stored('prop:columns').find(({ id }) => id === stars);
  assert.equal(column.type, 'rich-text');
  assert.deepEqual(
    db.views().map(({ type }) => type),
    ['table', gallery]
  );
  const read = db.columns().find(({ id }) => id === stars);
  assert.deepEqual(read, { id: stars, name: 'Stars', type: rating, data: {} });
  assert.deepEqual(
    db.rows().map(({ cells }) => cells[stars]),
    [3, 4]
  );

  const source = page.native();
  source.viewManager.setCurrentView(view);
  assert.equal(source.viewManager.currentView$.value.type, gallery);
  assert.equal(source.propertyTypeGet(stars), rating);
  const shown = show(t, source);
  await settle();
  const [mounted] = mounts;
  assert.equal(shown.el.textContent.trim(), 'One,Two');
  assert.equal(mounted.props.rows[0].cells[stars], 3);
  assert.equal(mounted.props.readonly, false);

  // Its edits are those of the document, one Undo step each.
  const [first, second] = mounted.props.rows;
  mounted.props.transact(database => {
    database.setCell(first.id, stars, 5);
    database.setCell(second.id, stars, 0);
  });
  await settle();
  assert.equal(mounts.length, 1);
  assert.deepEqual(
    mounted.props.rows.map(({ cells }) => cells[stars]),
    [5, 0]
  );
  assert.throws(
    () =>
      mounted.props.transact(database => database.setCell(first.id, stars, 9)),
    { code: 'invalid' }
  );
  // What the user filters and sorts is what the view gets.
  shown.view.dataUpdate(() => ({
    filter: {
      type: 'group',
      op: 'and',
      conditions: [
        {
          type: 'filter',
          left: { type: 'ref', name: stars },
          function: 'isNotEmpty',
          args: [],
        },
      ],
    },
  }));
  await settle();
  assert.equal(shown.el.textContent.trim(), 'One');
  const [row] = [shown.logic.addRow('end')];
  assert.deepEqual(shown.root.opened, [row]);
});

test('a cell shows the value, and anyone can edit it as text', async t => {
  mounts.length = 0;
  const page = await open(t, withPlugin);
  const { doc, block, store } = page;
  mark(page, null);
  const source = page.native();
  const view = source.viewManager.currentView$.value;
  assert.equal(view.type, 'table');
  const db = doc.database(block);
  const [row] = source.rows$.value;
  const cell = view.cellGetOrCreate(row, 'text');
  const isEditing$ = signal(false);
  const el = document.createElement('div');
  document.body.append(el);
  let life;
  const render = cell.property.renderer$.value.view;
  const drawn = render(
    el,
    {
      cell,
      isEditing$,
      selectCurrentCell: value => (isEditing$.value = value),
    },
    value => {
      life = value;
    }
  );
  t.after(() => el.remove());
  assert.equal(el.textContent, '***');
  const [mounted] = mounts;
  mounted.props.setValue(2);
  assert.equal(db.cell(row, 'text'), 2);
  assert.equal(el.textContent, '**');

  assert(life.beforeEnterEditMode());
  isEditing$.value = true;
  const input = el.querySelector('input');
  assert.equal(input.value, '2');
  assert.equal(input.getAttribute('aria-label'), 'Text');
  input.value = '4';
  life.beforeExitEditingMode();
  isEditing$.value = false;
  assert.equal(db.cell(row, 'text'), 4);
  assert.equal(el.textContent, '****');
  // It means nothing, so the value stays.
  isEditing$.value = true;
  el.querySelector('input').value = 'many';
  life.beforeExitEditingMode();
  isEditing$.value = false;
  assert.equal(db.cell(row, 'text'), 4);

  // Someone without the plugin types in it.
  const text = cell.value$.value.yText ?? cell.value$.value;
  text.insert(text.length, ' of 5');
  assert.equal(db.cell(row, 'text'), null);
  assert.equal(mounts.at(-1).props.text, '4 of 5');
  assert.equal(mounts.at(-1).props.value, null);
  assert.throws(() => mounts.at(-1).props.setValue(7), { code: 'invalid' });
  // The user can take the permission back while the cell is there.
  const { host } = page;
  const entry = host.entries.get('org.example.test');
  host.grants.set(entry, ['workspace.write'], false);
  await settle();
  assert.equal(mounts.at(-1).props.readonly, true);
  assert.throws(() => mounts.at(-1).props.setValue(1), {
    code: 'permission_denied',
  });
  host.grants.set(entry, ['workspace.write'], true);
  await settle();
  assert.equal(mounts.at(-1).props.readonly, false);
  store.readonly = true;
  await settle();
  assert.throws(() => mounts.at(-1).props.setValue(1), { code: 'read_only' });
  assert.equal(life.beforeEnterEditMode(), false);
  drawn.unmount();
  assert(mounts.every(({ isDisposed }) => isDisposed));
});

test('types come and go with the plugin, and the data stays', async t => {
  const page = await open(t, withPlugin);
  const { host } = page;
  mark(page);
  // A table that opens writes the order of its columns, as it always did.
  const data = () => [
    page.stored('prop:views').map(({ mode, extension }) => [mode, extension]),
    page.stored('prop:columns'),
    page.stored('prop:cells'),
  ];
  const before = data();
  const source = page.native();
  const { viewManager } = source;
  assert.equal(viewManager.currentView$.value.type, gallery);
  assert(viewManager.viewMetas.some(({ type }) => type === gallery));
  await host.disable(host.entries.get('org.example.test'));
  assert.equal(viewManager.currentView$.value.type, 'table');
  assert.equal(source.propertyTypeGet('text'), 'rich-text');
  assert(!viewManager.viewMetas.some(({ type }) => type === gallery));
  await settle();
  assert.deepEqual(data(), before);
});

test('the user can change to the type of a plugin and back', async t => {
  const page = await open(t, withPlugin);
  const source = page.native();
  const { viewManager } = source;
  const [id] = viewManager.views$.value;
  const stored = () => page.stored('prop:views').find(view => view.id === id);
  const filter = {
    type: 'group',
    op: 'and',
    conditions: [
      {
        type: 'filter',
        left: { type: 'ref', name: 'text' },
        function: 'isNotEmpty',
        args: [],
      },
    ],
  };
  source.viewDataUpdate(id, () => ({ filter }));
  viewManager.viewChangeType(id, gallery);
  assert.deepEqual([stored().mode, stored().extension], ['table', gallery]);
  assert.deepEqual(stored().filter, filter);
  source.viewDataUpdate(id, () => ({ name: 'Mine' }));
  assert.deepEqual([stored().mode, stored().extension], ['table', gallery]);
  viewManager.viewChangeType(id, 'kanban');
  assert.deepEqual([stored().mode, stored().extension], ['kanban', null]);
  assert.deepEqual(stored().filter, filter);
  viewManager.viewChangeType(id, 'table');
  assert.equal(viewManager.currentView$.value.type, 'table');
  const added = viewManager.viewAdd(gallery);
  assert.equal(viewManager.viewGet(added).type, gallery);
  assert.equal(page.stored('prop:views').at(-1).mode, 'table');

  const text = () =>
    source.rows$.value.map(row => String(source.cellValueGet(row, 'text')));
  source.propertyTypeSet('text', rating);
  assert.equal(source.propertyTypeGet('text'), rating);
  assert.deepEqual(text(), ['3', '1']);
  source.propertyTypeSet('text', 'number');
  assert.deepEqual(text(), ['3', '1']);
  source.propertyTypeSet('text', 'rich-text');
  assert.equal(source.propertyTypeGet('text'), 'rich-text');
  const db = page.doc.database(page.block);
  page.doc.transact(() => db.updateColumn('count', { type: rating }));
  assert.deepEqual(
    db.rows().map(({ cells }) => cells.count),
    [2, 1]
  );
  page.doc.transact(() => db.updateColumn('count', { type: 'number' }));
  assert.deepEqual(
    db.rows().map(({ cells }) => cells.count),
    [2, 1]
  );
});

test('text that means nothing to a plugin stays until someone clears it', async t => {
  const page = await open(t, {
    ...withPlugin,
    plugin: {
      ...plugin,
      configure(host) {
        host.registerDatabaseColumn({
          type: rating,
          name: 'Rating',
          defaultValue: null,
          toText: String,
          fromText: text => (/^[0-5]$/.test(text) ? Number(text) : undefined),
          mountCell() {},
        });
      },
    },
  });
  const { doc, block } = page;
  const db = doc.database(block);
  const [one, two] = db.rows().map(({ id }) => id);
  const stored = (row, column = 'text') =>
    page.stored('prop:cells')[row]?.[column]?.value;
  const convert = (column, type) =>
    doc.transact(() => db.updateColumn(column, { type }));
  doc.transact(() => {
    db.setCell(one, 'text', 'very good');
    db.setCell(two, 'text', '03');
    db.setCell(two, 'count', 9);
  });
  convert('text', rating);
  convert('count', rating);
  assert.deepEqual([db.cell(one, 'text'), stored(one)], [null, 'very good']);
  assert.equal(stored(two), '03');
  assert.deepEqual([db.cell(one, 'count'), stored(one, 'count')], [2, '2']);
  assert.equal(stored(two, 'count'), '9');
  convert('text', 'rich-text');
  convert('count', 'number');
  assert.equal(db.cell(one, 'text'), 'very good');
  assert.deepEqual([db.cell(one, 'count'), db.cell(two, 'count')], [2, 9]);
  convert('text', rating);
  // Neither does text that a user pastes delete a value.
  const property = page
    .native()
    .viewManager.currentView$.value.propertyGetOrCreate('text');
  property.valueSetFromString(one, '4');
  assert.equal(db.cell(one, 'text'), 4);
  property.valueSetFromString(one, 'excellent');
  assert.equal(db.cell(one, 'text'), 4);
  // The same value as before, but not the same text.
  assert.equal(db.cell(two, 'text'), null);
  doc.transact(() => db.setCell(two, 'text', null, null));
  assert.equal(stored(two), '');
});

test('new databases can have them, and wrong types are refused', async t => {
  const page = await open(t, withPlugin);
  const { ctx, ws } = page;
  const board = props => ({
    title: 'New',
    blocks: [{ flavour: 'affine:database', props }],
  });
  const id = await ctx.docs.create(
    ws,
    board({
      columns: [{ name: 'Stars', type: rating }],
      rows: [{ title: 'A', Stars: 4 }],
      views: [{ type: gallery }],
    })
  );
  const doc = await ctx.docs.get(ws, id);
  const db = doc.database(
    doc.blocks().find(({ flavour }) => flavour === 'affine:database').id
  );
  assert.equal(db.views()[0].type, gallery);
  assert.equal(db.rows()[0].cells[db.columns()[1].id], 4);
  for (const props of [
    { columns: [{ name: 'Map', type: other }] },
    { views: [{ type: other }] },
    { columns: [{ name: 'Stars', type: rating }], rows: [{ Stars: 9 }] },
  ]) {
    await assert.rejects(ctx.docs.create(ws, board(props)), {
      code: 'invalid',
    });
  }
  const refused = { activate: ctx => ctx };
  for (const spec of [
    { type: 'gallery', name: 'Gallery', mount() {} },
    { type: other, name: 'Gallery', mount() {} },
    { type: gallery, name: 'Gallery' },
  ]) {
    const { ctx } = await openWorkspace(t, {
      ...withPlugin,
      plugin: {
        ...refused,
        configure: host => host.registerDatabaseView(spec),
      },
    }).catch(error => ({ error }));
    assert.equal(ctx, undefined);
  }
});
