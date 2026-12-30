import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'notes.read',
  write = 'workspace.write',
  observe = 'editor.observe';
const denied = { code: 'permission_denied' };
const inspect = 'test.row',
  cell = 'test.cell',
  change = 'test.update',
  saved = 'test.saved';

async function setup(t, cloud = false) {
  const page = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    manifest: {
      capabilities: [read, write, observe],
      contributes: { commands: [{ id: saved, title: 'Saved' }] },
    },
  });
  const { ctx, host, ws, workspace, server } = page;
  const { binding } = host;
  const id = await ctx.docs.create(ws, {
    title: 'Action targets',
    blocks: [
      {
        flavour: 'affine:database',
        props: {
          title: 'Private database',
          columns: [
            { id: 'score', name: 'Score', type: 'number' },
            { id: 'امتیاز', name: 'Points', type: 'number' },
            { id: 'project:score', name: 'Project', type: 'number' },
            { id: 'created', name: 'Created', type: 'created-time' },
            {
              id: 'stage',
              name: 'Stage',
              type: 'select',
              options: ['Open', 'Closed'],
            },
          ],
          views: [
            { type: 'table', name: 'List' },
            { type: 'kanban', name: 'Board', groupBy: 'Stage' },
          ],
          rows: [
            { title: 'Secret', Score: 1, Stage: 'Open' },
            { title: 'Second', Score: 2, Stage: 'Closed' },
          ],
        },
      },
    ],
  });
  const accessible = new Set([id]);
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.filter(k => accessible.has(k)),
    hasMore: false,
  });
  const doc = await ctx.docs.get(ws, id);
  t.after(() => doc.dispose());
  const blockId = doc
    .blocks()
    .find(block => block.flavour === 'affine:database').id;
  const db = doc.database(blockId);
  const [a, b] = db.rows().map(row => row.id);
  const [list, board] = db.views().map(view => view.id);
  const store = workspace.docCollection.docs.get(id).getStore({ id }).load();
  const model = store.getBlock(blockId).model;
  const source = new app.DatabaseBlockDataSource(model);
  const manager = source.viewManager;
  assert.equal(manager.currentView$.peek().id, list);
  const selection$ = app.appSignal({ type: 'table', viewId: list });
  // The real renderer caches a separate viewGet result, not the manager's
  // currentView$ instance. Compare active IDs and exact mounted logic.
  const tableView = manager.viewGet(list);
  const boardView = manager.viewGet(board);
  assert.notEqual(tableView, manager.currentView$.peek());
  const logic = {
    get view() {
      return manager.currentViewId$.peek() === list ? tableView : boardView;
    },
    selection$,
  };
  const root = {
    config: { dataSource: source },
    currentView$: app.appSignal(logic),
    currentViewId$: manager.currentViewId$,
  };
  logic.root = root;
  const block = Object.assign(document.createElement('affine-database'), {
    model,
    viewType: 'display',
  });
  const editor = Object.assign(document.createElement('editor-host'), {
    store,
    std: { store, range: { binding: { isComposing: false } } },
    view: { getBlock: key => (key === blockId ? block : undefined) },
  });
  const renderer = Object.assign(
    document.createElement('affine-data-view-renderer'),
    { logic: root }
  );
  root.dataViewRenderer = renderer;
  block.host = editor;
  block.append(renderer);
  const container = document.createElement('affine-page-root');
  container.append(block);
  editor.append(container);
  document.body.append(editor);
  t.after(() => editor.remove());
  binding.set(workspace, id);
  host.input.current = () => editor;
  t.after(binding.attach(store.spaceDoc, store.history.undoManager));
  binding.permission = async () => true;
  const calls = [];
  const run = at => calls.push(at);
  const add = (id, title, extra) =>
    ctx.commands.add({ id, title, run, ...extra });
  const reader = add(inspect, 'بازبینی');
  add(cell, 'Read field');
  const writer = add(change, 'Update field');
  const register = (command = inspect, target = 'row', mutable = false) =>
    ctx.ui.registerDatabaseAction({ command, target, write: mutable });
  const offer = (more = {}) =>
    app.databaseActionItems(host, {
      view: logic.view,
      rowId: b,
      selectedRowIds: [a, b],
      columnId: 'score',
      current: () => true,
      ...more,
    });
  const entry = host.entries.get(plugin);
  const grant = (name, value) => host.grants.set(entry, [name], value);
  return {
    ...page,
    id,
    db,
    blockId,
    dbModel: model,
    a,
    b,
    list,
    board,
    editor,
    block,
    view: logic.view,
    manager,
    renderer,
    selection$,
    binding,
    calls,
    accessible,
    run,
    add,
    reader,
    writer,
    register,
    offer,
    entry,
    grant,
  };
}

test('only active, owned, direct commands can be registered with read and observation grants', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('database-actions'));
  const api = s.ctx.ui;
  s.add('test.editor', 'Selected text', {
    editor: { surfaces: ['more'], selection: 'text' },
  });
  s.add('test.bidi', 'Name\u202edanger');
  for (const invalid of [
    {},
    { command: inspect, target: 'title' },
    { command: inspect, target: 'row', extra: true },
    { command: inspect, target: 'cell', write: 'yes' },
    ...['test.editor', 'test.bidi', saved, 'other.plugin', ''].map(command => ({
      command,
      target: 'row',
    })),
  ])
    assert.throws(() => api.registerDatabaseAction(invalid), {
      code: 'invalid',
    });
  for (const name of [read, observe]) {
    s.grant(name, false);
    assert.throws(() => s.register(), denied);
    s.grant(name, true);
  }
  s.grant(write, false);
  assert.throws(() => s.register(change, 'cell', true), denied);
  const reader = s.register();
  assert.throws(() => s.register(), { code: 'conflict' });
  await s.offer()[0].run();
  assert.equal(s.calls[0].writable, false);
  reader.dispose();
  reader.dispose();
  assert.deepEqual(s.offer(), []);
});

test('native multi-selection preserves the clicked row and column, exposes only IDs and invokes once', async t => {
  const s = await setup(t);
  s.register();
  s.register(cell, 'cell');
  s.register(change, 'cell', true);
  const offered = s.offer();
  assert.equal(offered.length, 3);
  assert(offered[0].name.includes('بازبینی'));
  assert(offered[0].name.includes(plugin));
  assert.deepEqual(s.calls, []);
  const address = {
    workspaceId: s.ws.id,
    docId: s.id,
    blockId: s.blockId,
    viewId: s.list,
    rowId: s.b,
    selectedRowIds: [s.a, s.b],
    writable: true,
  };
  await offered[1].run();
  assert.deepEqual(s.calls[0], { ...address, kind: 'cell', columnId: 'score' });
  await assert.rejects(offered[2].run(), denied);
  const row = s.offer({ columnId: undefined });
  assert.equal(row.length, 1);
  await row[0].run();
  assert.deepEqual(s.calls[1], { ...address, kind: 'row' });
  await s.offer()[2].run();
  assert.equal(s.calls.length, 3);
  assert.doesNotMatch(
    JSON.stringify(s.calls),
    /Private database|Secret|Second/
  );
});

test('row and cell menus reject hidden, detached, stale and cross-view locations', async t => {
  const s = await setup(t);
  s.register();
  s.register(cell, 'cell');
  for (const more of [
    { columnId: 'missing' },
    { current: () => false },
    { rowId: 'other' },
    { selectedRowIds: [s.a] },
    { selectedRowIds: [s.b, s.blockId] },
    { selectedRowIds: Array.from({ length: 257 }, () => s.b) },
  ])
    assert.deepEqual(s.offer(more), []);
  const [row] = s.offer();
  s.text(s.id).get(s.a).get('prop:text').insert(0, 'edit');
  await assert.rejects(row.run());
  const [cellAction] = s.offer();
  s.dbModel.yBlock.get('prop:cells').get(s.b).get('score').set('value', 5);
  await assert.rejects(cellAction.run());
  const [before] = s.offer();
  s.selection$.value = { type: 'table', viewId: s.list };
  await assert.rejects(before.run());
  const [disposed] = s.offer();
  s.renderer.remove();
  await assert.rejects(disposed.run());
  assert.deepEqual(s.offer(), []);
  s.block.append(s.renderer);
  s.block.viewType = 'bypass';
  assert.deepEqual(s.offer(), []);
  s.block.viewType = 'display';
  const previousView = s.view;
  s.manager.setCurrentView(s.board);
  assert.deepEqual(s.offer({ view: previousView }), []);
  s.manager.setCurrentView(s.list);
  s.host.input.current = () => ({ ...s.editor });
  assert.deepEqual(s.offer(), []);
  assert.deepEqual(s.calls, []);
});

test('readonly editors and denied roles preserve readers and suppress writers', async t => {
  const s = await setup(t, true);
  s.register();
  s.register(change, 'cell', true);
  s.binding.set(s.workspace, s.id, true);
  const readers = s.offer();
  assert.equal(readers.length, 1);
  await readers[0].run();
  assert.equal(s.calls[0].writable, false);
  s.binding.set(s.workspace, s.id, false);
  const requests = [];
  s.binding.permission = async (_, right, id, mode) => {
    requests.push({ right, id, mode });
    return false;
  };
  await assert.rejects(s.offer()[1].run(), denied);
  await s.offer()[0].run();
  assert.equal(s.calls[1].writable, false);
  assert.deepEqual(
    requests,
    Array.from({ length: 2 }, () => ({
      right: 'Doc_Update',
      id: s.id,
      mode: 'fresh',
    }))
  );
  s.accessible.clear();
  await assert.rejects(s.offer()[0].run(), denied);
  s.accessible.add(s.id);
  s.server.access.permissions.Workspace_Sync = false;
  await assert.rejects(s.offer()[0].run(), denied);
  assert.equal(s.calls.length, 2);
});
test('pending role checks cannot retarget commands after grants, data or handler changes', async t => {
  for (const reason of [
    'selection',
    'view',
    'pane',
    'grant',
    'write-grant',
    'command',
    'account',
    'role',
    'close',
    'changed',
    'subscription',
  ]) {
    const s = await setup(t, true);
    const handler = s.ctx.commands.register(saved, s.run);
    const sub = s.register(saved, 'cell', true);
    const arrived = Promise.withResolvers(),
      release = Promise.withResolvers();
    s.binding.permission = async () => {
      arrived.resolve();
      return release.promise;
    };
    const [item] = s.offer();
    assert(item, reason);
    const pending = item.run();
    await Promise.race([
      arrived.promise,
      pending.then(() => assert.fail('Ran without role check')),
    ]);
    if (reason === 'selection') s.selection$.value = undefined;
    if (reason === 'view') s.manager.setCurrentView(s.board);
    if (reason === 'pane') s.host.input.current = () => undefined;
    if (reason === 'grant') s.grant(observe, false);
    if (reason === 'write-grant') s.grant(write, false);
    if (reason === 'command') {
      handler.dispose();
      s.ctx.commands.register(saved, s.run);
    }
    if (reason === 'account') s.server.account$.next({ id: 'other' });
    if (reason === 'role') s.topic('doc.grants.changed').next({});
    if (reason === 'close') s.binding.set();
    if (reason === 'changed')
      s.binding.changes.emit({ kind: 'access', docId: s.id });
    if (reason === 'subscription') sub.dispose();
    release.resolve(true);
    await assert.rejects(pending);
    assert.deepEqual(s.calls, [], reason);
    assert(!s.topic('doc.grants.changed').observed);
  }
});

test('registration disposal, grant loss, and command replacement retire captured choices', async t => {
  const s = await setup(t);
  const old = s.register();
  const [before] = s.offer();
  old.dispose();
  const current = s.register();
  await assert.rejects(before.run());
  const [replacement] = s.offer();
  s.reader.dispose();
  assert.equal(s.entry.lifetime.resources()['database-action'], undefined);
  s.add(inspect, 'بازبینی');
  await assert.rejects(replacement.run());
  assert.deepEqual(s.offer(), []);
  current.dispose();
  s.register();
  const [lost] = s.offer();
  s.grant(observe, false);
  assert.deepEqual(s.offer(), []);
  s.grant(observe, true);
  await assert.rejects(lost.run());
  assert.deepEqual(s.offer(), []);
  s.register();
  s.entry.lifetime.dispose();
  assert.deepEqual(s.offer(), []);
  assert.deepEqual(s.calls, []);
});
test('board header cells resolve the mounted tab, and calculated cells are never offered to writers', async t => {
  const s = await setup(t);
  s.register(cell, 'cell');
  s.register(change, 'cell', true);
  const readonly = s.offer({ columnId: 'created' });
  assert.equal(readonly.length, 1);
  await readonly[0].run();
  assert.equal(s.calls[0].writable, false);
  const [before] = s.offer();
  s.manager.setCurrentView(s.board);
  s.selection$.value = { type: 'kanban', viewId: s.board };
  await assert.rejects(before.run());
  const board = s.offer({ columnId: 'title', selectedRowIds: [s.b] });
  assert.equal(board.length, 2);
  await board[0].run();
  assert.deepEqual(s.calls[1], {
    workspaceId: s.ws.id,
    docId: s.id,
    blockId: s.blockId,
    viewId: s.board,
    rowId: s.b,
    selectedRowIds: [s.b],
    writable: true,
    kind: 'cell',
    columnId: 'title',
  });
});
test('localized and punctuated SDK column IDs remain exact, without CSS lookup or ASCII coercion', async t => {
  const s = await setup(t);
  s.register();
  s.register(cell, 'cell');
  for (const columnId of ['امتیاز', 'project:score']) {
    const items = s.offer({ columnId });
    assert.equal(items.length, 2);
    await items[1].run();
    assert.equal(s.calls.at(-1).columnId, columnId);
  }
  for (const columnId of [
    'constructor',
    'prototype',
    '__proto__',
    'bad\0field',
    '\ud800',
  ]) {
    assert.deepEqual(s.offer({ columnId }), []);
  }
});
