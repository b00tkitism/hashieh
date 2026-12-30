import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

const read = 'notes.read',
  write = 'workspace.write';
const denied = { code: 'permission_denied' };
const columns = [
  { id: 'score', name: 'Score', type: 'number' },
  { id: 'details', name: 'Details', type: 'rich-text' },
  { id: 'stage', name: 'Stage', type: 'select', options: ['Open', 'Closed'] },
  { id: 'created', name: 'Created', type: 'created-time' },
];
async function setup(t, cloud = false) {
  const page = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    manifest: { capabilities: [read, write] },
  });
  const { ctx, ws, workspace, server, host } = page;
  const id = await ctx.docs.create(ws, {
    title: 'Database changes',
    blocks: [
      {
        flavour: 'affine:database',
        props: {
          title: 'Notes',
          columns,
          views: [
            { type: 'table', name: 'First' },
            { type: 'kanban', name: 'Board', groupBy: 'Stage' },
          ],
          rows: [
            {
              title: 'شروع',
              Score: 1,
              Details: 'Sensitive note',
              Stage: 'Open',
            },
            { title: 'Second', Score: 2 },
          ],
        },
      },
      { flavour: 'affine:database', props: { title: 'Unrelated' } },
      { flavour: 'affine:paragraph', text: 'Sibling' },
    ],
  });
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.filter(k => k === id),
    hasMore: false,
  });
  const doc = await ctx.docs.get(ws, id);
  t.after(() => doc.dispose());
  const [blockId, other] = doc
    .blocks()
    .filter(row => row.flavour === 'affine:database')
    .map(row => row.id);
  const db = doc.database(blockId);
  const [a, b] = db.rows().map(row => row.id);
  const [view, board] = db.views().map(tab => tab.id);
  const document = workspace.docCollection.docs.get(id);
  const body = document.spaceDoc;
  const blocks = body.getMap('blocks');
  const root = blocks.get(blockId);
  const changes = [];
  const listen = () => db.onDidChangeDetails(event => changes.push(event));
  const cell = (rowId, columnId) =>
    root.get('prop:cells').get(rowId).get(columnId).get('value');
  const native = () => {
    const store = document.getStore({ id }).load();
    return new app.DatabaseBlockDataSource(store.getBlock(blockId).model);
  };
  const entry = host.entries.get(plugin);
  const grant = (name, value) => host.grants.set(entry, [name], value);
  return {
    ...page,
    id,
    doc,
    db,
    blockId,
    other,
    a,
    b,
    view,
    board,
    body,
    blocks,
    root,
    changes,
    listen,
    cell,
    native,
    entry,
    grant,
    binding: host.binding,
  };
}

const addresses = event =>
  event.cells.map(cell => cell.rowId + '/' + cell.columnId).sort();
test('a transaction reports detached database addresses only, with one event per listener', async t => {
  const { ctx, doc, db, id, blockId, other, a, b, changes, listen } =
    await setup(t);
  assert(ctx.env.supports('database-changes'));
  assert.throws(() => db.onDidChangeDetails(null), { code: 'invalid' });
  const first = db.onDidChangeDetails(event => {
    event.rows.changed.length = 0;
    event.cells.length = 0;
  });
  const disposable = listen();
  doc.transact(() => doc.database(other).setTitle('Ignore me'));
  assert.deepEqual(changes, []);
  doc.transact(() => {
    db.setTitle('New private heading');
    db.setCell(a, 'title', 'عنوان');
    db.setCell(a, 'score', 123456);
    db.setCell(a, 'score', 42);
    db.setCell(b, 'score', 12);
  });
  assert.equal(changes.length, 1);
  const [event] = changes;
  assert.equal(event.docId, id);
  assert.equal(event.databaseId, blockId);
  assert.equal(event.source, 'plugin');
  assert.equal(event.origin, plugin);
  assert.equal(event.self, true);
  assert.equal(event.reload, null);
  assert(event.title && !event.schema);
  assert.deepEqual(event.rows.changed.sort(), [a, b].sort());
  assert.equal(event.rows.order, false);
  assert.deepEqual(
    addresses(event),
    [a + '/title', a + '/score', b + '/score'].sort()
  );
  assert.deepEqual(event.columns.changed, []);
  assert.doesNotMatch(
    JSON.stringify(event),
    /عنوان|123456|New private heading|Sensitive note/
  );
  first.dispose();
  disposable.dispose();
  disposable.dispose();
  doc.transact(() => db.setCell(a, 'score', 43));
  assert.equal(changes.length, 1);
});

test('native edits, rich formatting and row metadata identify the right cells without exposing identities', async t => {
  const { native, changes, listen, a, cell, blocks, body } = await setup(t);
  const view = native();
  listen();
  view.cellValueChange(a, 'score', 55);
  assert(changes.some(e => addresses(e).includes(a + '/score') && !e.self));
  changes.length = 0;
  cell(a, 'details').format(0, 5, { bold: true });
  assert.deepEqual(addresses(changes[0]), [a + '/details']);
  const row = blocks.get(a);
  changes.length = 0;
  body.transact(() => {
    row.set('prop:meta:createdAt', 1234);
    row.set('prop:meta:createdBy', 'sensitive-member');
    row.set('prop:checked', true);
  });
  assert.deepEqual(
    addresses(changes[0]),
    ['created-time', 'created', 'created-by', 'type']
      .map(name => a + '/' + name)
      .sort()
  );
  assert(!JSON.stringify(changes).includes('sensitive-member'));
  changes.length = 0;
  view.propertyNameSet('score', 'Points');
  assert(
    changes.some(
      event => event.schema && event.columns.changed.includes('score')
    )
  );
});

test('adding, moving, deleting and editing schema or rows invalidate the right identities and order', async t => {
  const { doc, db, a, b, listen, changes } = await setup(t);
  listen();
  let created;
  doc.transact(() => {
    created = db.insertRow({ title: 'Added', score: 4 }, a);
  });
  assert.deepEqual(changes.at(-1).rows.added, [created]);
  assert(changes.at(-1).rows.order);
  doc.transact(() => db.moveRow(b, created));
  const moved = changes.at(-1);
  assert(moved.rows.order);
  assert(moved.rows.changed.includes(b));
  assert.deepEqual(moved.rows.added, []);
  assert.deepEqual(moved.rows.removed, []);
  doc.transact(() => db.deleteRow(created));
  assert.deepEqual(changes.at(-1).rows.removed, [created]);
  doc.transact(() =>
    db.addColumn({ id: 'extra', name: 'Extra', type: 'number' }, 'score')
  );
  assert.deepEqual(changes.at(-1).columns.added, ['extra']);
  assert(changes.at(-1).schema && changes.at(-1).columns.order);
  doc.transact(() => db.updateColumn('extra', { name: 'Rename', decimal: 2 }));
  assert.deepEqual(changes.at(-1).columns.changed, ['extra']);
  doc.transact(() =>
    db.updateColumn('stage', { options: ['Open', 'Closed', 'Review'] })
  );
  assert.deepEqual(changes.at(-1).columns.changed, ['stage']);
  doc.transact(() => db.deleteColumn('extra'));
  assert.deepEqual(changes.at(-1).columns.removed, ['extra']);
  assert(changes.every(event => !event.reload));
});

test('view tab order stays independent from nested sort, filter, grouping and layout changes', async t => {
  const { doc, db, listen, changes, root, body, view, board } = await setup(t);
  listen();
  doc.transact(() =>
    db.updateView(view, {
      version: db.viewSettings(view).version,
      name: 'امتیاز',
      sort: [{ columnId: 'score', direction: 'desc' }],
      before: null,
    })
  );
  const shifted = changes.at(-1);
  assert.equal(shifted.views.order, true);
  assert.deepEqual(shifted.views.changed, [view]);
  assert.deepEqual(
    shifted.viewSettings.map(x => x.settings.sort()),
    [['name', 'sort']]
  );
  assert(!shifted.rows.order && !shifted.schema);
  const kanban = root.get('prop:views').get(1);
  body.transact(() => {
    kanban.get('filter').set('op', 'or');
    kanban.get('groupBy').set('hideEmpty', true);
    kanban.get('columns').get(0).set('hide', true);
  });
  const settings = changes.at(-1);
  assert.deepEqual(settings.views.changed, [board]);
  assert.deepEqual(
    settings.viewSettings.map(x => x.settings.sort()),
    [['filter', 'grouping', 'layout']]
  );
  assert.equal(settings.views.order, false);
  let tab;
  doc.transact(() => {
    tab = db.addView({ type: 'table', name: 'New' });
  });
  assert.deepEqual(changes.at(-1).views.added, [tab]);
  doc.transact(() => db.deleteView(tab));
  assert.deepEqual(changes.at(-1).views.removed, [tab]);
});

test('peer updates and undo or redo preserve the native change source and do not replay a delivered update', async t => {
  const { doc, db, body, blocks, blockId, listen, a, b, changes } =
    await setup(t);
  const peer = new Y.Doc();
  t.after(() => peer.destroy());
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(body));
  const manager = new Y.UndoManager(blocks, {
    trackedOrigins: new Set([plugin]),
  });
  t.after(() => manager.destroy());
  listen();
  doc.transact(() => db.setCell(a, 'score', 42));
  manager.undo();
  assert.equal(changes.at(-1).source, 'undo');
  manager.redo();
  assert.equal(changes.at(-1).source, 'redo');
  changes.length = 0;
  peer
    .getMap('blocks')
    .get(blockId)
    .get('prop:cells')
    .get(b)
    .get('score')
    .set('value', 28);
  const update = Y.encodeStateAsUpdate(peer, Y.encodeStateVector(body));
  Y.applyUpdate(body, update);
  Y.applyUpdate(body, update);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].source, 'remote');
  assert.equal(changes[0].self, false);
  assert.deepEqual(addresses(changes[0]), [b + '/score']);
  assert.equal(db.cell(a, 'score'), 42);
  assert.equal(db.cell(b, 'score'), 28);
});
const subscriptions = s =>
  s.entry.lifetime.resources()['event:doc.database.details'] ?? 0;

test('a read-only member can follow native writes until their read grant or the actual note permission ends', async t => {
  const s = await setup(t);
  const { binding, workspace, grant, id, listen, changes, cell, a } = s;
  binding.set(workspace, id, true);
  grant(write, false);
  let readState = 'allowed',
    watched = 0;
  binding.access = {
    known: () => ({ read: readState, write: 'denied' }),
    refresh: () => {},
    watch: () => {
      watched++;
      return () => {
        watched--;
      };
    },
  };
  listen();
  assert.equal(subscriptions(s), 1);
  assert.equal(watched, 1);
  cell(a, 'details').insert(0, 'Visible');
  assert.equal(changes.length, 1);
  grant(read, false);
  assert.throws(listen, denied);
  assert.equal(watched, 0);
  assert.equal(subscriptions(s), 0);
  grant(read, true);
  cell(a, 'details').insert(0, 'After');
  assert.equal(changes.length, 1);
  listen();
  readState = 'denied';
  binding.accessChanged.emit();
  assert.throws(listen, denied);
  readState = 'allowed';
  binding.accessChanged.emit();
  cell(a, 'details').insert(0, 'Again');
  assert.equal(changes.length, 1);
  assert.equal(watched, 0);
  assert.equal(subscriptions(s), 0);
});

test('Z09 a revoked reader receives no database content invalidations', async t => {
  const { db, binding, a, cell } = await setup(t);
  let read = 'allowed';
  binding.access = {
    known: () => ({ read, write: 'denied' }),
    refresh() {},
    watch: () => () => {},
  };
  const events = [];
  db.onDidChange(event => events.push(event));
  cell(a, 'details').insert(0, 'Visible');
  assert.equal(events.length, 1);
  read = 'denied';
  binding.accessChanged.emit();
  cell(a, 'details').insert(0, 'Private');
  assert.equal(events.length, 1);
});

test('Z09 native content listeners cannot follow a cloud account across a switch and return', async t => {
  const { doc, server, ws, ctx, id, db, a, cell } = await setup(t, true);
  const changes = [];
  ctx.docs.onDidChange(ws, event => {
    if (event.kind === 'content' && event.docId === id)
      changes.push('workspace');
  });
  doc.onDidChange(event => {
    if (event.kind === 'content') changes.push('note');
  });
  db.onDidChange(() => changes.push('database'));
  const text = doc.sharedText(a, 'message');
  let switching = false;
  text.onDidChange(() => {
    if (switching) {
      server.account$.next({ id: 'bob' });
      server.account$.next({ id: 'alice' });
    }
  });
  text.onDidChange(() => changes.push('text'));
  doc.watchRecords(a, () => changes.push('records'));
  const edit = value =>
    doc.transact(() => {
      cell(a, 'details').insert(0, value);
      text.set(value);
      doc.records(a).set('version', value);
    });
  edit('Visible');
  assert.deepEqual(changes.sort(), [
    'database',
    'note',
    'records',
    'text',
    'workspace',
  ]);
  changes.length = 0;
  switching = true;
  doc.transact(() => text.set('Switch'));
  edit('Other');
  assert.deepEqual(changes, []);
});

test('closing a handle or lingering observer during an account switch releases every callback', async t => {
  const s = await setup(t, true);
  s.listen();
  s.server.account$.next({ id: 'bob' });
  s.server.account$.next({ id: 'alice' });
  assert.equal(subscriptions(s), 0);
  s.cell(s.a, 'details').insert(0, 'Changed');
  assert.deepEqual(s.changes, []);
  s.listen();
  s.doc.dispose();
  assert.equal(subscriptions(s), 0);
  assert.throws(s.listen, { code: 'closed' });
  s.cell(s.a, 'details').insert(0, 'Changed');
  assert.deepEqual(s.changes, []);
});

test('a workspace change, explicit access invalidation or disable closes a live subscription', async t => {
  for (const reason of ['workspace', 'access', 'disable']) {
    const s = await setup(t);
    s.listen();
    if (reason === 'workspace') s.binding.set();
    if (reason === 'access') s.binding.invalidate(s.id, 'access');
    if (reason === 'disable') await s.host.disable(s.entry);
    assert.equal(subscriptions(s), 0, reason);
    s.cell(s.a, 'details').insert(0, 'Changed');
    assert.deepEqual(s.changes, [], reason);
  }
});

test('one final reload notice covers unknown changes, bulk edits, database replacement or removal', async t => {
  for (const reason of ['limit', 'unknown', 'replaced', 'removed']) {
    const s = await setup(t);
    s.listen();
    if (reason === 'limit') {
      const many = Array.from(
        { length: 513 },
        (_, i) =>
          new Y.Map([
            ['id', 'field-' + i],
            ['name', 'Field'],
            ['type', 'number'],
          ])
      );
      s.root.get('prop:columns').push(many);
    }
    if (reason === 'unknown') s.binding.invalidate(s.id, 'content');
    if (reason === 'replaced') s.blocks.set(s.blockId, s.root.clone());
    if (reason === 'removed')
      s.doc.transact(() => s.doc.deleteBlock(s.blockId, { recursive: true }));
    assert.equal(s.changes.length, 1, reason);
    const [event] = s.changes;
    assert.equal(event.reload, reason);
    assert.deepEqual(event.cells, []);
    assert.deepEqual(event.rows.changed, []);
    assert.deepEqual(event.columns.added, []);
    assert.equal(subscriptions(s), 0);
  }
});

test('synchronous access loss during setup cannot leak a watcher', async t => {
  const s = await setup(t);
  let watching = false;
  s.binding.access = {
    known: () => ({ read: watching ? 'denied' : 'allowed', write: 'denied' }),
    refresh: () => {},
    watch: () => {
      watching = true;
      s.binding.accessChanged.emit();
      return () => {
        watching = false;
      };
    },
  };
  assert.throws(s.listen, { code: 'closed' });
  assert.equal(watching, false);
  assert.equal(subscriptions(s), 0);
  s.cell(s.a, 'details').insert(0, 'Private');
  assert.deepEqual(s.changes, []);
});

test('row availability follows the stored child list even when the row body arrives separately', async t => {
  const s = await setup(t);
  const copy = s.blocks.get(s.a).clone();
  s.listen();
  s.blocks.delete(s.a);
  assert.deepEqual(s.changes.at(-1).rows.removed, [s.a]);
  assert.equal(s.db.row(s.a), undefined);
  s.blocks.set(s.a, copy);
  assert.deepEqual(s.changes.at(-1).rows.added, [s.a]);
  assert.equal(s.db.row(s.a).title, 'شروع');
});

test('registration cannot capture a transient row deletion that later rolls back', async t => {
  const s = await setup(t);
  s.listen();
  let refused = false;
  assert.throws(() =>
    s.doc.transact(() => {
      s.db.deleteRow(s.a);
      assert.throws(s.listen, { code: 'invalid' });
      refused = true;
      throw new Error('Rollback');
    })
  );
  assert(refused);
  assert.equal(subscriptions(s), 1);
  assert.deepEqual(s.changes, []);
  assert.equal(s.db.row(s.a).title, 'شروع');
  s.doc.transact(() => s.db.setCell(s.a, 'title', 'Restored'));
  assert.deepEqual(s.changes.at(-1).rows.changed, [s.a]);
  assert.deepEqual(addresses(s.changes.at(-1)), [s.a + '/title']);
});
