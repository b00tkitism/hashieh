import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const stale = { code: 'stale' };
const denied = { code: 'permission_denied' };
const unavailable = { code: 'unavailable' };
const missing = { code: 'not_found' };
const busy = { code: 'busy' };
const invalid = { code: 'invalid' };
const element = (name, props = {}) =>
  Object.assign(document.createElement(name), props);

async function setup(t, cloud = false) {
  const page = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    manifest: {
      sdkVersion: '1.1.0',
      capabilities: ['notes.read', 'workspace.write', 'editor.observe'],
    },
  });
  const { ctx, ws, workspace, server, host } = page;
  const { binding } = host;
  const id = await ctx.docs.create(ws, {
    title: 'Database interaction',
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
            { id: 'amount', name: 'Amount', type: 'number' },
          ],
          rows: [
            { title: 'Zebra', Amount: 2, Status: 'Open' },
            { title: 'Apple', Amount: 3, Status: 'Closed' },
            { title: 'Yarrow', Amount: 1, Status: 'Open' },
          ],
          views: [
            { type: 'table', name: 'Tasks' },
            { type: 'kanban', name: 'Board', groupBy: 'Status' },
          ],
        },
      },
    ],
  });
  const visible = new Set([id]);
  server.catalog = ({ only }, audience) => ({
    ...audience,
    hasMore: false,
    ids: only.filter(id => visible.has(id)).toSorted(),
  });
  const doc = await ctx.docs.get(ws, id);
  t.after(() => doc.dispose());
  const blockId = doc
    .blocks()
    .find(block => block.flavour === 'affine:database').id;
  const db = doc.database(blockId);
  const [table, board] = db.views().map(view => view.id);
  const origin = workspace.docCollection.docs.get(id);
  const store = origin.getStore({ id }).load();
  const body = origin.spaceDoc;
  const model = store.getBlock(blockId).model;
  const source = new app.DatabaseBlockDataSource(model);
  const { viewManager } = source;
  // The actual renderer creates every tab's SingleView during mount. In
  // particular, TableSingleView may materialize missing default widths.
  const cached = new Map();
  for (const key of [table, board]) {
    const native = viewManager.viewGet(key);
    cached.set(key, native);
    native.properties$.peek();
    native.rows$.peek();
  }
  await new Promise(resolve => setTimeout(resolve, 0));
  const state = {};
  const calls = [];
  const block = element('affine-database', { model, viewType: 'display' });
  const editor = element('editor-host', {
    store,
    std: { store, range: { binding: { isComposing: false } } },
    view: { getBlock: key => (key === blockId ? block : undefined) },
  });
  const root = element('affine-page-root');
  const renderer = element('affine-data-view-renderer');
  block.host = editor;
  block.append(renderer);
  root.append(block);
  editor.append(root);
  document.body.append(editor);
  t.after(() => editor.remove());
  binding.set(workspace, id);
  host.input.current = () => editor;
  t.after(binding.attach(body, store.history.undoManager));
  const controls = { canUpdate: true };
  binding.permission = async (space, permission, key, mode) => {
    if (permission === 'Doc_Update') {
      calls.push({ permission, key, mode });
      return controls.canUpdate;
    }
    return true;
  };
  const logic = {
    get view() {
      return cached.get(viewManager.currentViewId$.peek());
    },
    selection$: { peek: () => state.selection },
  };
  renderer.logic = logic.root = {
    dataViewRenderer: renderer,
    config: { dataSource: source },
    currentView$: { peek: () => logic },
    currentViewId$: viewManager.currentViewId$,
  };
  block.openRowDetail = (view, rowId, signal, validate) => {
    calls.push({ viewId: view.id, rowId });
    const panel = element('affine-data-view-record-detail', { view, rowId });
    controls.signal = signal;
    controls.mount = () => {
      if (!signal.aborted && validate()) document.body.append(panel);
    };
    signal.addEventListener('abort', () => panel.remove(), { once: true });
    if (!controls.hold) controls.mount();
    t.after(() => panel.remove());
    return {
      failed: false,
      matches: detail => detail === panel,
      release: () => {
        controls.released = true;
      },
    };
  };
  function mount(rowIndex, columnId = 'amount', mobile = false) {
    const rowId = logic.view.rows$.peek()[rowIndex].rowId;
    const columnIndex = logic.view.properties$
      .peek()
      .findIndex(col => col.id === columnId);
    const row = element(mobile ? 'mobile-table-row' : 'data-view-table-row');
    row.dataset.rowId = rowId;
    const cell = element(
      mobile ? 'mobile-table-cell' : 'dv-table-view-cell-container',
      {
        tableViewLogic: logic,
        rowId,
        rowIndex,
        column: { id: columnId },
        columnIndex,
        scrollIntoView: opts => calls.push({ scroll: opts }),
        selectCurrentCell: editing => {
          calls.push({ editing, rowId, columnId });
          state.selection = {
            type: 'table',
            viewId: table,
            selectionType: 'area',
            focus: { rowIndex, columnIndex },
            rowsSelection: { start: rowIndex, end: rowIndex },
            columnsSelection: { start: columnIndex, end: columnIndex },
            isEditing: editing,
          };
        },
      }
    );
    row.append(cell);
    renderer.append(row);
    return cell;
  }
  const api = ctx.databaseInteraction;
  const read = opts => api.state(ws, id, blockId, opts);
  const open = (target, opts) => api.openRow(ws, id, target, opts);
  const reveal = (target, opts) =>
    api.revealCell(ws, id, { columnId: 'amount', ...target }, opts);
  const grant = (name, value) =>
    host.grants.set(host.entries.get(plugin), [name], value);
  return {
    ...page,
    id,
    doc,
    db,
    body,
    blockId,
    table,
    board,
    block,
    editor,
    renderer,
    state,
    viewManager,
    logic,
    mount,
    read,
    open,
    reveal,
    calls,
    controls,
    grant,
    visible,
  };
}

function target({ blockId, viewId, version, rows }, item = 0) {
  const { rowId, index } = rows[item];
  return { blockId, viewId, version, rowId, index };
}

test('native order, visible occurrence indices, cursor and selection follow the current filtered table', async t => {
  const { logic, read, blockId, table, state } = await setup(t);
  const ids = logic.view.rows$.peek().map(row => row.rowId);
  const first = await read({ limit: 1 });
  assert.equal(first.blockId, blockId);
  assert.equal(first.type, 'table');
  assert.equal(first.viewId, table);
  assert.equal(first.readOnly, false);
  assert.equal(first.count, 3);
  assert.equal(first.selection, 'none');
  assert.equal(first.focus, null);
  assert.deepEqual(first.rows, [
    { rowId: ids[0], index: 0, groupIndex: null, selected: false },
  ]);
  assert.ok(first.columnIds.includes('amount'));
  const next = await read({ cursor: first.cursor });
  assert.equal(next.version, first.version);
  assert.equal(next.cursor, undefined);
  assert.deepEqual(
    next.rows.map(row => row.rowId),
    ids.slice(1)
  );
  state.selection = {
    viewId: table,
    type: 'table',
    selectionType: 'row',
    rows: [{ id: ids[2] }, { id: ids[0] }, { id: 'missing' }],
  };
  const selected = await read();
  assert.equal(selected.selection, 'row');
  assert.deepEqual(
    selected.rows.map(row => row.selected),
    [true, false, true]
  );
  await assert.rejects(read({ cursor: first.cursor }), stale);
  logic.view.setSearch('Yarrow');
  const filtered = await read();
  assert.equal(filtered.count, 1);
  assert.deepEqual(filtered.rows, [
    { rowId: ids[2], index: 0, groupIndex: null, selected: true },
  ]);
  assert.notEqual(filtered.version, selected.version);
});

test('native Kanban uses group order, active cards and cell selection', async t => {
  const { viewManager, board, state, read, logic, open } = await setup(t);
  const previous = await read();
  viewManager.setCurrentView(board);
  const groups = logic.view.groupTrait.groupsDataList$.peek();
  const source = groups.find(group => group.rows.length);
  const cardId = source.rows[0].rowId;
  state.selection = {
    type: 'kanban',
    viewId: board,
    selectionType: 'card',
    cards: [{ groupKey: source.key, cardId }],
  };
  const snapshot = await read();
  assert.equal(snapshot.type, 'kanban');
  assert.equal(snapshot.viewId, board);
  assert.equal(snapshot.count, 3);
  assert.deepEqual(
    snapshot.rows.map(row => row.rowId),
    groups.flatMap(group => group.rows.map(row => row.rowId))
  );
  assert.deepEqual(
    snapshot.rows.filter(row => row.selected).map(row => row.rowId),
    [cardId]
  );
  assert.equal('groupKey' in snapshot.rows[0], false);
  state.selection = {
    type: 'kanban',
    viewId: board,
    selectionType: 'cell',
    groupKey: source.key,
    cardId,
    columnId: 'amount',
    isEditing: false,
  };
  const focused = await read();
  assert.equal(focused.focus.rowId, cardId);
  assert.equal(focused.focus.groupIndex, groups.indexOf(source));
  assert.equal(focused.focus.columnId, 'amount');
  await assert.rejects(open(target(previous)), stale);
});

test('native reveal does not edit the cell and supports an explicit selection', async t => {
  const { mount, read, reveal, calls, state, editor, doc } = await setup(t);
  const before = doc.blocks();
  mount(1);
  const position = target(await read(), 1);
  assert.deepEqual(await reveal(position), {
    status: 'revealed',
    focused: false,
  });
  assert.equal((await read()).focus, null);
  assert.deepEqual(await reveal({ ...position, focus: true }), {
    status: 'revealed',
    focused: true,
  });
  const focused = await read();
  assert.deepEqual(focused.focus, {
    rowId: position.rowId,
    columnId: 'amount',
    index: 1,
    groupIndex: null,
    editing: false,
  });
  assert.equal(focused.selection, 'area');
  assert.deepEqual(
    focused.rows.map(row => row.selected),
    [false, true, false]
  );
  assert.deepEqual(
    calls.map(call => call.editing ?? 'scroll'),
    ['scroll', 'scroll', false]
  );
  await assert.rejects(reveal(position), stale);
  state.selection = {
    ...state.selection,
    rowsSelection: { start: 0, end: 2 },
    isEditing: true,
  };
  const editing = await read();
  assert.ok(editing.rows.every(row => row.selected));
  await assert.rejects(reveal(target(editing)), busy);
  state.selection = undefined;
  editor.std.range.binding.isComposing = true;
  await assert.rejects(reveal(target(await read())), busy);
  assert.deepEqual(doc.blocks(), before);
});

test('a read-only mobile table still scrolls, declines cell focus and never opens a writable row panel', async t => {
  const { host, mount, read, reveal, open, calls } = await setup(t);
  mount(0, 'amount', true);
  host.binding.readOnly = true;
  const snapshot = await read();
  assert.equal(snapshot.readOnly, true);
  const position = target(snapshot);
  await assert.rejects(reveal({ ...position, focus: true }), unavailable);
  await assert.rejects(open(position), unavailable);
  assert.equal((await reveal(position)).status, 'revealed');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].scroll);
});

test('native detail waits for a mounted panel for the requested row and fresh update rights', async t => {
  const { read, open, controls, id, table, calls } = await setup(t, true);
  const position = target(await read(), 1);
  controls.canUpdate = false;
  await assert.rejects(open(position), denied);
  controls.canUpdate = true;
  assert.deepEqual(await open(position), { status: 'opened' });
  assert.deepEqual(calls.slice(-2), [
    { permission: 'Doc_Update', key: id, mode: 'fresh' },
    { viewId: table, rowId: position.rowId },
  ]);
  await assert.rejects(open(target(await read())), busy);
});

test('native grouping includes empty headers, collapse hides its rows and the old target expires', async t => {
  const { ctx, ws, id, table, blockId, renderer, read, logic, open } =
    await setup(t);
  const source = renderer.logic.config.dataSource;
  source.viewDataUpdate(table, () => ({
    groupBy: {
      type: 'groupBy',
      columnId: 'status',
      name: 'select',
      hideEmpty: false,
    },
    groupProperties: [],
  }));
  const groups = logic.view.groupTrait.groupsDataList$.peek();
  const native = groups.map((group, index) => {
    let collapsed = false;
    const header = element(
      index % 2 === 0 ? 'affine-data-view-table-group' : 'mobile-table-group',
      {
        group,
        tableViewLogic: logic,
        collapsed$: { peek: () => collapsed },
        setCollapsed: next => {
          collapsed = next;
        },
      }
    );
    renderer.append(header);
    return header;
  });
  const first = await read();
  assert.deepEqual(
    first.groups,
    groups.map((group, index) => ({ key: group.key, index, collapsed: false }))
  );
  const groupIndex = groups.findIndex(group => group.rows.length === 2);
  assert.ok(groupIndex >= 0);
  const set = (version, collapsed) =>
    ctx.databaseInteraction.setGroupCollapsed(ws, id, {
      blockId,
      viewId: table,
      version,
      groupIndex,
      collapsed,
    });
  assert.deepEqual(await set(first.version, true), { collapsed: true });
  assert.equal(native[groupIndex].collapsed$.peek(), true);
  const folded = await read();
  assert.notEqual(folded.version, first.version);
  assert.equal(folded.count, 1);
  assert.equal(folded.groups[groupIndex].collapsed, true);
  assert.ok(folded.rows.every(row => row.groupIndex !== groupIndex));
  await assert.rejects(set(first.version, false), stale);
  await assert.rejects(open(target(first)), stale);
  assert.deepEqual(await set(folded.version, false), { collapsed: false });
  assert.deepEqual((await read()).rows, first.rows);
  native[groupIndex].remove();
  await assert.rejects(set((await read()).version, true), unavailable);
});

test('native sorting changes visible order and expires an action for the previous view', async t => {
  const { doc, db, table, read, reveal } = await setup(t);
  const before = await read();
  const original = before.rows.map(row => row.rowId);
  doc.transact(() =>
    db.updateView(table, {
      version: db.viewSettings(table).version,
      sort: [{ columnId: 'amount', direction: 'desc' }],
    })
  );
  const after = await read();
  assert.deepEqual(
    after.rows.map(row => row.rowId),
    [original[1], original[0], original[2]]
  );
  await assert.rejects(reveal(target(before)), stale);
  await assert.rejects(
    reveal({ ...target(after), rowId: original[0] }),
    missing
  );
  await assert.rejects(reveal({ ...target(after), columnId: 'gone' }), missing);
  await assert.rejects(reveal(target(after)), unavailable);
});

test('requires a mounted display block under the current page and exact renderer', async t => {
  const { host, read, editor, block, renderer } = await setup(t);
  block.viewType = 'preview';
  await assert.rejects(read(), unavailable);
  block.viewType = 'display';
  renderer.remove();
  await assert.rejects(read(), unavailable);
  block.append(renderer);
  const original = renderer.logic;
  renderer.logic = { ...original, dataViewRenderer: element('div') };
  await assert.rejects(read(), unavailable);
  renderer.logic = original;
  assert.equal((await read()).count, 3);
  host.input.current = () => undefined;
  await assert.rejects(read(), unavailable);
  host.input.current = () => editor;
  editor.append(block);
  await assert.rejects(read(), unavailable);
});

test('checks plugin grant continuity, workspace read access, cancellation and strict options', async t => {
  const { read, reveal, grant, visible, id } = await setup(t, true);
  const first = await read();
  for (const name of ['editor.observe', 'notes.read']) {
    grant(name, false);
    await assert.rejects(read(), denied);
    grant(name, true);
    await assert.rejects(reveal(target(first)), stale);
  }
  await assert.rejects(async () => read({ limit: 101 }), invalid);
  await assert.rejects(async () => read({ cursor: 'other.1' }), invalid);
  await assert.rejects(
    async () => reveal({ ...target(first), raw: true }),
    invalid
  );
  await assert.rejects(
    async () => reveal({ ...target(first), rowId: '"' }),
    invalid
  );
  await assert.rejects(read({ signal: AbortSignal.abort() }), {
    name: 'AbortError',
  });
  visible.delete(id);
  await assert.rejects(read(), denied);
});

test('a late visible-ID answer cannot act after access changed or an editor switch', async t => {
  const { server, visible, host, read, mount, reveal, calls, id } = await setup(
    t,
    true
  );
  const position = target(await read());
  mount(0);
  const before = server.catalog;
  server.catalog = (input, audience) => {
    const allowed = before(input, audience);
    visible.delete(id);
    host.binding.invalidate(id, 'access');
    server.catalog = before;
    return allowed;
  };
  await assert.rejects(reveal(position), denied);
  visible.add(id);
  const fresh = target(await read());
  server.catalog = (input, audience) => {
    host.input.current = () => undefined;
    return before(input, audience);
  };
  await assert.rejects(reveal(fresh), unavailable);
  assert.deepEqual(calls, []);
});

test('row detail refuses reference redirects, while cancellation stops waiting for a missing panel', async t => {
  const { body, read, open, calls, controls } = await setup(t);
  const row = target(await read());
  const text = body.getMap('blocks').get(row.rowId).get('prop:text');
  text.delete(0, text.length);
  text.insert(0, ' ', {
    reference: { type: 'LinkedPage', pageId: 'another-note' },
  });
  await assert.rejects(open(target(await read())), unavailable);
  assert.equal(
    calls.some(call => call.rowId),
    false
  );
  controls.hold = true;
  const controller = new AbortController();
  const pending = open(target(await read(), 1), { signal: controller.signal });
  const done = assert.rejects(pending, { name: 'AbortError' });
  for (let i = 0; i < 80 && !calls.some(call => call.rowId); i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(calls.some(call => call.rowId));
  await assert.rejects(open(target(await read(), 2)), busy);
  assert.equal(calls.filter(call => call.rowId).length, 1);
  controller.abort();
  await done;
  assert.equal(controls.signal.aborted, true);
  assert.equal(controls.released, true);
  controls.mount();
  assert.equal(document.querySelector('affine-data-view-record-detail'), null);
  controls.hold = false;
  assert.deepEqual(await open(target(await read(), 2)), { status: 'opened' });
  assert.equal(controls.signal.aborted, false);
});

test('a late native request cannot materialize after revocation or borrow a same-row panel', async t => {
  const { read, open, controls, grant, logic } = await setup(t);
  const position = target(await read());
  controls.hold = true;
  const pending = open(position);
  const done = assert.rejects(pending);
  for (let i = 0; i < 80 && !controls.mount; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(controls.mount);
  const other = element('affine-data-view-record-detail', {
    view: logic.view,
    rowId: position.rowId,
  });
  document.body.append(other);
  t.after(() => other.remove());
  await new Promise(resolve => setTimeout(resolve, 45));
  grant('editor.observe', false);
  controls.mount();
  await done;
  assert.equal(controls.signal.aborted, true);
  assert.equal(controls.released, true);
  assert.deepEqual(
    [...document.querySelectorAll('affine-data-view-record-detail')],
    [other]
  );
});
