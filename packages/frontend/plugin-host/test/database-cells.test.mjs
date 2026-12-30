import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app, openWorkspace } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

const invalid = { code: 'invalid' };
const stale = { code: 'stale' };
const denied = { code: 'permission_denied' };
const unavailable = { code: 'unavailable' };
const limit = { code: 'limit' };
const readonly = { code: 'read_only' };
const read = 'notes.read';
const write = 'workspace.write';
const members = 'members.read';
const original = 'همه 🌱 tasks';
const url = 'https://example.test/tasks?q=1';
const fields = [
  { id: 'details', type: 'rich-text' },
  { id: 'link', type: 'link' },
  { id: 'amount', type: 'number' },
  { id: 'done', type: 'checkbox' },
  { id: 'date', type: 'date' },
  { id: 'progress', type: 'progress' },
  { id: 'status', type: 'select', options: ['New', 'Done'] },
  { id: 'tags', type: 'multi-select', options: ['a', 'b', 'c'] },
  { id: 'added', type: 'created-time' },
].map(field => ({ ...field, name: field.id }));

async function setup(t, capabilities = [read, write, members]) {
  const page = await openWorkspace(t, {
    plugin: { configure() {}, activate: ctx => ctx },
    manifest: { sdkVersion: '1.1.0', capabilities },
  });
  const { ctx, ws, workspace, host } = page;
  const id = await ctx.docs.create(ws, {
    title: 'Cells',
    blocks: [
      { flavour: 'affine:database', props: { title: 'Work', columns: fields } },
    ],
  });
  const doc = await ctx.docs.get(ws, id);
  t.after(() => doc.dispose());
  const blockId = doc
    .blocks()
    .find(block => block.flavour === 'affine:database').id;
  const db = doc.database(blockId);
  let rowId, empty;
  doc.transact(() => {
    rowId = db.insertRow({
      title: 'Daily',
      details: original,
      amount: 12,
      status: 'New',
      tags: ['a'],
    });
    empty = db.insertRow({ title: 'Empty' });
  });
  const document = workspace.docCollection.docs.get(id);
  const body = document.spaceDoc;
  const blocks = body.getMap('blocks');
  const row = blocks.get(rowId);
  const block = blocks.get(blockId);
  const cells = block.get('prop:cells').get(rowId);
  const raw = columnId => cells.get(columnId).get('value');
  const info = (columnId, row = rowId) => db.cellInfo(row, columnId);
  const command = ({ version, columnId, rowId }, change) => ({
    version,
    columnId,
    rowId,
    ...change,
  });
  const update = (current, change) =>
    doc.transact(() => db.editCell(command(current, change)));
  const set = (current, value) =>
    update(current, { kind: 'set', type: current.type, value });
  const native = () => {
    const store = document.getStore({ id }).load();
    return new app.DatabaseBlockDataSource(store.getBlock(blockId).model);
  };
  const grant = (capability, value) =>
    host.grants.set(host.entries.get(plugin), [capability], value);
  return {
    ...page,
    id,
    document,
    body,
    blocks,
    db,
    doc,
    block,
    blockId,
    rowId,
    row,
    empty,
    cells,
    raw,
    info,
    command,
    update,
    set,
    native,
    grant,
  };
}

const format = (offset, length, style) => ({
  kind: 'format',
  offset,
  length,
  style,
});
const replace = (offset, length, text, style) => ({
  kind: 'replace',
  offset,
  length,
  text,
  style,
});

test('native title and rich cell keep shared text identity, links, unknown marks and neighbouring formats', async t => {
  const { info, row, rowId, raw, cells, update, native } = await setup(t);
  const source = native();
  const content = raw('details');
  const title = row.get('prop:text');
  cells.get('details').set('future', 99);
  content.format(0, 3, { italic: true, comment: 'private', future: 'opaque' });
  assert.equal(info('details').value, original);
  assert.deepEqual(info('details').runs[0], {
    offset: 0,
    length: 3,
    style: { italic: true },
  });
  update(
    info('details'),
    format(0, 3, { bold: true, link: url, color: 'green' })
  );
  update(info('details'), replace(7, 5, 'کارها', { underline: true }));
  update(info('title'), format(0, 5, { background: 'orange' }));
  update(info('title'), replace(5, 0, ' ☀'));
  assert.equal(raw('details'), content);
  assert.equal(cells.get('details').get('future'), 99);
  assert.equal(row.get('prop:text'), title);
  assert.equal(
    source.cellValueGet(rowId, 'details').toString(),
    'همه 🌱 کارها'
  );
  assert.equal(source.cellValueGet(rowId, 'title').toString(), 'Daily ☀');
  assert.equal(info('title').runs[0].style.background, 'orange');
  assert.deepEqual(info('details').runs[0].style, {
    italic: true,
    bold: true,
    link: url,
    color: 'green',
  });
  assert.equal(info('details').runs.at(-1).style.underline, true);
  const first = content.toDelta()[0].attributes;
  assert.equal(first.comment, 'private');
  assert.equal(first.future, 'opaque');
  assert.equal(first.link, url);
  update(info('details'), format(0, 3, { bold: false, link: null }));
  assert.deepEqual(info('details').runs[0].style, {
    italic: true,
    color: 'green',
  });
  assert.equal(content.toDelta()[0].attributes.future, 'opaque');
});

test('empty native rich cells are initialized only by an explicit first insertion', async t => {
  const { block, empty, info, update, native } = await setup(t);
  const cells = block.get('prop:cells').get(empty);
  const state = info('details', empty);
  assert.equal(state.value, '');
  assert.deepEqual(state.runs, []);
  assert.equal(cells.has('details'), false);
  assert.throws(() => update(state, format(0, 1, { bold: true })), invalid);
  assert.equal(cells.has('details'), false);
  update(
    state,
    replace(0, 0, 'First', { italic: true, link: 'mailto:team@example.test' })
  );
  assert.equal(
    info('details', empty).runs[0].style.link,
    'mailto:team@example.test'
  );
  assert.equal(native().cellValueGet(empty, 'details').toString(), 'First');
  assert.throws(() => update(state, replace(0, 0, 'Duplicate')), stale);
});

test('the native data source reads the typed scalar edits and stable option IDs', async t => {
  const { db, info, set, cells, rowId, native } = await setup(t);
  const source = native();
  const ids = column =>
    db
      .columns()
      .find(c => c.id === column)
      .options.map(o => o.id);
  const values = {
    link: url,
    amount: -6.25,
    done: true,
    date: Date.UTC(2026, 1, 1),
    progress: 87,
    status: ids('status')[1],
    tags: ids('tags').slice(1),
  };
  cells.get('amount').set('future', true);
  for (const [key, value] of Object.entries(values)) {
    const before = info(key);
    set(before, value);
    const after = info(key);
    assert.deepEqual(after.value, value, key);
    assert.notEqual(after.version, before.version, key);
    assert.deepEqual(source.cellValueGet(rowId, key), value, key);
    assert.throws(() => set(before, value), stale);
  }
  assert.equal(cells.get('amount').get('future'), true);
  assert.throws(() => set(info('status'), 'Done'), invalid);
  assert.throws(
    () => set(info('tags'), [ids('tags')[0], ids('tags')[0]]),
    invalid
  );
  for (const key of ['date', 'amount', 'status']) {
    set(info(key), null);
    assert.equal(info(key).value, null);
  }
  set(info('link'), '');
  assert.equal(info('link').value, '');
});

test('computed system fields mirror the native special getters and reject attempted writes', async t => {
  const { db, row, rowId, info, native, update, grant } = await setup(t);
  const stamp = Date.UTC(2026, 2, 2);
  row.set('prop:meta:createdAt', stamp);
  row.set('prop:meta:updatedAt', stamp + 1000);
  row.set('prop:meta:createdBy', 'alice');
  row.set('prop:meta:updatedBy', 'bob');
  const source = native();
  const fields = db.systemFields(rowId);
  assert.equal(fields.createdAt, stamp);
  assert.equal(fields.updatedAt, stamp + 1000);
  assert.equal(fields.createdBy, 'alice');
  assert.equal(fields.updatedBy, 'bob');
  assert.equal(fields.flavour, 'affine:paragraph');
  assert.equal(info('type').value, fields.type);
  for (const id of ['added', 'created-by', 'created-time', 'type']) {
    const current = info(id);
    assert.equal(current.readonly, true);
    assert.equal(current.version, null);
    if (id !== 'type')
      assert.equal(current.value, source.cellValueGet(rowId, id));
    assert.throws(
      () =>
        update(
          { ...current, version: 'forged' },
          { kind: 'set', type: 'date', value: 1 }
        ),
      readonly
    );
  }
  grant(members, false);
  assert.equal(info('created-by').value, null);
  assert.equal(db.systemFields(rowId).updatedBy, null);
  assert.equal(db.systemFields(rowId).createdAt, stamp);
  assert.equal(row.get('prop:meta:createdBy'), 'alice');
});

test('member IDs are redacted without a manifest grant and malformed metadata stays private', async t => {
  const { db, row, rowId, info } = await setup(t, [read, write]);
  row.set('prop:meta:createdBy', 'alice');
  row.set('prop:meta:updatedBy', 'alice@example.test');
  row.set('prop:meta:createdAt', 'untrusted');
  assert.equal(info('created-by').value, null);
  assert.equal(db.systemFields(rowId).createdAt, null);
  assert.equal(db.systemFields(rowId).updatedBy, null);
});

test('protected object offsets are visible while targets and notification data stay private', async t => {
  const { info, raw, update } = await setup(t);
  const text = raw('details');
  text.insert(0, ' ', { mention: { member: 'alice', notification: 'secret' } });
  text.insert(2, ' ', { reference: { type: 'LinkedPage', pageId: 'private' } });
  const current = info('details');
  assert.deepEqual(current.protectedOffsets, [0, 2]);
  assert(!/private|secret|alice/.test(JSON.stringify(current)));
  assert.throws(() => update(current, replace(0, 1, 'X')), invalid);
  assert.throws(() => update(current, replace(1, 1, '')), invalid);
  assert.throws(() => update(current, format(1, 2, { bold: true })), invalid);
  update(current, replace(1, 1, 'new'));
  assert.deepEqual(info('details').protectedOffsets, [0, 4]);
  assert.equal(text.toDelta()[0].attributes.mention.notification, 'secret');
});

test('cell revisions scope one value and column, including changes made earlier in the current transaction', async t => {
  const { db, doc, rowId, empty, raw, info, command, update, set } =
    await setup(t);
  const state = info('details');
  const label = info('title');
  assert.equal(info('details').version, state.version);
  assert.throws(
    () => update({ ...state, rowId: empty }, replace(0, 0, 'X')),
    stale
  );
  assert.throws(
    () => update({ ...state, columnId: 'title' }, replace(0, 0, 'X')),
    stale
  );
  set(info('amount'), 88);
  assert.equal(info('details').version, state.version);
  doc.transact(() => {
    db.editCell(command(state, format(0, 3, { underline: true })));
    db.editCell(command(label, replace(0, 0, '☀ ')));
    assert.throws(
      () => db.editCell(command(state, replace(0, 0, 'late'))),
      stale
    );
    db.editCell(command(info('details'), replace(0, 0, 'X')));
  });
  assert.equal(info('details').value, 'X' + original);
  const before = info('details');
  raw('details').insert(0, 'X');
  raw('details').delete(0, 1);
  assert.throws(() => update(before, replace(0, 1, 'X')), stale);
  const amount = info('amount');
  doc.transact(() => {
    db.setCell(rowId, 'amount', 90);
    assert.throws(
      () =>
        db.editCell(command(amount, { kind: 'set', type: 'number', value: 1 })),
      stale
    );
  });
  const status = info('status');
  doc.transact(() => db.updateColumn('status', { name: 'Priority' }));
  assert.throws(() => set(status, null), stale);
});

test('native formatting from another device invalidates a token, while concurrent edits to existing shared text merge', async t => {
  const { body, info, blockId, rowId, update } = await setup(t);
  const state = info('details');
  const peer = new Y.Doc();
  t.after(() => peer.destroy());
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(body));
  const remote = peer
    .getMap('blocks')
    .get(blockId)
    .get('prop:cells')
    .get(rowId)
    .get('details')
    .get('value');
  remote.format(0, 3, { italic: true });
  Y.applyUpdate(body, Y.encodeStateAsUpdate(peer));
  assert.throws(() => update(state, replace(0, 3, 'lost')), stale);
  const fresh = info('details');
  assert.equal(fresh.runs[0].style.italic, true);
  remote.insert(remote.length, '!', { bold: true });
  update(fresh, replace(0, 0, '☀ '));
  const local = Y.encodeStateAsUpdate(body);
  Y.applyUpdate(body, Y.encodeStateAsUpdate(peer));
  Y.applyUpdate(peer, local);
  assert.equal(remote.toString(), '☀ ' + original + '!');
  assert.equal(info('details').value, remote.toString());
  assert.equal(info('details').runs.at(-1).style.bold, true);
});

test('one plugin transaction can be undone and failed edits leave the native values intact', async t => {
  const { ctx, ws, id, db, doc, blockId, info, command } = await setup(t);
  const title = info('title');
  const text = info('details');
  const first = command(title, replace(0, 5, 'Weekly', { bold: true }));
  const second = command(text, format(0, 3, { italic: true }));
  assert.throws(() => db.editCell(first), invalid);
  assert.throws(
    () =>
      doc.transact(() => {
        db.editCell(first);
        db.editCell(command(text, format(4, 1, { bold: true })));
      }),
    invalid
  );
  assert.equal(info('title').value, 'Daily');
  assert.equal(info('details').runs[0].style.italic, undefined);
  const edit = await ctx.docs.edit(ws, id, handle => {
    const current = handle.database(blockId);
    current.editCell(
      command(info('title'), replace(0, 5, 'Weekly', { bold: true }))
    );
    current.editCell(second);
  });
  assert.equal(info('title').value, 'Weekly');
  assert.equal(info('details').runs[0].style.italic, true);
  await edit.undo();
  assert.equal(info('title').value, 'Daily');
  assert.equal(info('details').runs[0].style.italic, undefined);
});

test('malformed setters, invalid UTF-16 boundaries and unsafe links fail before changing the cell', async t => {
  const { info, update, set, raw, doc, db, rowId } = await setup(t);
  const current = info('details');
  for (const edit of [
    replace(4, 1, 'X'),
    replace(5, 0, 'X'),
    replace(0, 1, '\udc00'),
    replace(0, 0, ''),
    replace(0, 1, '', { bold: true }),
    format(-1, 1, { bold: true }),
    format(0, 1, { color: 'var(--bad)' }),
    format(0, 1, { link: 'javascript:alert(0)' }),
    format(0, 1, { link: 'https://test:secret@example.test' }),
    { kind: 'set', type: 'text', value: 'flattened' },
    { ...replace(0, 1, 'a'), attribute: 'private' },
  ])
    assert.throws(() => update(current, edit), invalid);
  for (const link of [
    'javascript:alert(0)',
    'https://user:password@example.test',
    'file:///etc',
    'https://example.test/a\nb',
  ])
    assert.throws(() => set(info('link'), link), invalid);
  for (const [key, value] of [
    ['amount', Number.NaN],
    ['progress', 101],
    ['done', 1],
    ['date', 1e20],
  ])
    assert.throws(() => set(info(key), value), invalid);
  assert.throws(() => info('constructor'), invalid);
  assert.throws(() => db.cellInfo(rowId, 'missing'), { code: 'not_found' });
  assert.equal(raw('details').toString(), original);
  doc.transact(() =>
    db.setCell(rowId, 'link', 'https://alice:secret@example.test')
  );
  assert.throws(() => info('link'), unavailable);
  raw('details').format(0, 1, { link: 'https://alice:secret@example.test' });
  assert(!JSON.stringify(info('details')).includes('secret'));
});

test('future column data, cell objects, orphaned choices and unsafe structure are never overwritten', async t => {
  const { block, info, cells, db, doc, raw, rowId, blocks } = await setup(t);
  const column = id =>
    block
      .get('prop:columns')
      .toArray()
      .find(item => item.get('id') === id);
  const details = raw('details');
  column('details').get('data').set('extension', 'ext:unknown:future');
  assert.throws(() => info('details'), unavailable);
  assert.equal(raw('details'), details);
  const future = new Y.Map([['future', 'hidden']]);
  cells.get('amount').set('value', future);
  assert.throws(() => info('amount'), unavailable);
  assert.equal(raw('amount'), future);
  doc.transact(() => db.updateColumn('tags', { options: ['b', 'c'] }));
  assert.throws(() => info('tags'), unavailable);
  assert.equal(raw('tags').length, 1);
  const note = doc.blocks().find(block => block.flavour === 'affine:note');
  blocks.get(note.id).get('sys:children').push([rowId]);
  assert.throws(() => info('title'), unavailable);
});

test('size limits reject oversized edits, keep reads bounded and expire the oldest edit tickets', async t => {
  const { info, doc, db, update, raw } = await setup(t);
  const current = info('details');
  assert.throws(() => update(current, replace(0, 0, 'x'.repeat(65536))), limit);
  assert.equal(info('details').value, original);
  const rows = [];
  doc.transact(() => {
    for (let i = 0; i < 130; i++)
      rows.push(db.insertRow({ title: 'Entry ' + i }));
  });
  for (const id of rows) info('title', id);
  assert.throws(() => update(current, format(0, 2, { bold: true })), stale);
  raw('details').insert(0, 'X'.repeat(65536));
  assert.throws(() => info('details'), limit);
});

test('bound handles, grants and actual note permissions are rechecked on every cell operation', async t => {
  const { db, rowId, doc, workspace, host, info, update, grant, id } =
    await setup(t);
  const current = info('title');
  const change = replace(0, 1, 'Z');
  host.binding.set(workspace, id, true);
  assert.throws(() => update(current, change), readonly);
  host.binding.set(workspace, id, false);
  grant(write, false);
  assert.equal(info('title').value, 'Daily');
  assert.throws(() => update(current, change), denied);
  grant(write, true);
  const fresh = info('title');
  grant(read, false);
  assert.throws(() => info('title'), denied);
  assert.throws(() => db.systemFields(rowId), denied);
  grant(read, true);
  assert.throws(() => update(fresh, change), stale);
  host.binding.access = {
    known: () => ({ read: 'denied', write: 'denied' }),
    refresh: () => {},
    watch: () => () => {},
  };
  assert.throws(() => info('title'), denied);
  assert.throws(() => db.systemFields(rowId), denied);
  doc.dispose();
  assert.throws(() => info('title'), { code: 'closed' });
});

test('a single-cell read reuses the parent index and does not copy unrelated columns or values', async t => {
  const { block, info } = await setup(t);
  const title = info('title');
  const unrelated = block
    .get('prop:columns')
    .toArray()
    .find(item => item.get('id') === 'tags');
  const options = t.mock.method(unrelated.get('data'), 'toJSON');
  const rows = t.mock.method(block.get('sys:children'), 'toArray');
  const cells = t.mock.method(block.get('prop:cells'), 'toJSON');
  assert.equal(info('details').value, original);
  assert.equal(info('title').version, title.version);
  assert.equal(options.mock.callCount(), 0);
  assert.equal(rows.mock.callCount(), 0);
  assert.equal(cells.mock.callCount(), 0);
});

test('too many rich runs trigger full rollback even if the caller catches the edit error', async t => {
  const { raw, doc, db, info, command } = await setup(t);
  const text = raw('details');
  text.delete(0, text.length);
  text.applyDelta(
    Array.from({ length: 4096 }, (_, index) => ({
      insert: index === 0 ? 'ABC' : 'x',
      attributes: index % 2 ? { bold: true } : { italic: true },
    }))
  );
  const before = info('details');
  assert.equal(before.runs.length, 4096);
  assert.throws(
    () =>
      doc.transact(() => {
        db.editCell(command(info('title'), replace(0, 0, 'Transient')));
        assert.throws(
          () => db.editCell(command(before, format(1, 1, { bold: true }))),
          limit
        );
      }),
    limit
  );
  assert.equal(info('title').value, 'Daily');
  assert.deepEqual(info('details').runs, before.runs);
});

test('native rowAdd establishes a shared row map before peers fill distinct columns', async t => {
  const { body, blockId, blocks, native, info, set } = await setup(t);
  const source = native();
  const columns = blocks.get(blockId).get('prop:cells');
  const children = blocks.get(blockId).get('sys:children');
  const before = new Set(children.toArray());
  const added = [];
  const onInsert = () => {
    for (const id of children.toArray()) {
      if (!before.has(id)) added.push([id, columns.get(id) instanceof Y.Map]);
    }
  };
  children.observe(onInsert);
  const row = source.rowAdd('end');
  children.unobserve(onInsert);
  assert.deepEqual(added, [[row, true]]);
  const peer = new Y.Doc();
  t.after(() => peer.destroy());
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(body));
  const remote = peer.getMap('blocks').get(blockId).get('prop:cells').get(row);
  remote.set(
    'done',
    new Y.Map([
      ['columnId', 'done'],
      ['value', true],
    ])
  );
  set(info('amount', row), 42);
  const local = Y.encodeStateAsUpdate(body);
  Y.applyUpdate(body, Y.encodeStateAsUpdate(peer));
  Y.applyUpdate(peer, local);
  assert.equal(remote.get('amount').get('value'), 42);
  assert.equal(remote.get('done').get('value'), true);
  assert.equal(info('done', row).value, true);
  assert.equal(source.cellValueGet(row, 'amount'), 42);
  assert.equal(source.cellValueGet(row, 'done'), true);
});

test('native conversion moves and initializes selected rows in the same transaction', async t => {
  const { document, id, doc, blockId, blocks } = await setup(t);
  const store = document.getStore({ id }).load();
  const note = doc.blocks().find(block => block.flavour === 'affine:note').id;
  const ids = ['affine:paragraph', 'affine:list'].map(flavour =>
    store.addBlock(flavour, {}, note)
  );
  const selectedModels = ids.map(id => store.getBlock(id).model);
  const manager = { clear: t.mock.fn() };
  const host = {
    store,
    selection: manager,
    std: { command: { exec: () => [true, { selectedModels }] } },
  };
  const moved = [];
  const inspect = () => {
    const target = Array.from(blocks.values()).find(
      item =>
        item.get('sys:flavour') === 'affine:database' &&
        item.get('sys:id') !== blockId
    );
    if (!target || !target.get('sys:children').length) return;
    moved.push(
      target
        .get('sys:children')
        .toArray()
        .every(id => target.get('prop:cells').get(id) instanceof Y.Map)
    );
  };
  document.spaceDoc.on('afterTransaction', inspect);
  try {
    app.convertToDatabase(host, 'table');
  } finally {
    document.spaceDoc.off('afterTransaction', inspect);
  }
  assert.equal(manager.clear.mock.callCount(), 1);
  assert.equal(moved[0], true);
  const other = doc
    .blocks()
    .find(block => block.flavour === 'affine:database' && block.id !== blockId);
  assert.deepEqual(
    doc
      .database(other.id)
      .rows()
      .map(row => row.id),
    ids
  );
});

test('an older imported row without a shared cell map allows reads and title edits but no implicit initialization', async t => {
  const { document, id, blockId, block, info, set, update, native } =
    await setup(t);
  const store = document.getStore({ id }).load();
  const row = store.addBlock('affine:paragraph', {}, blockId);
  const cells = block.get('prop:cells');
  assert.equal(cells.has(row), false);
  assert.equal(info('details', row).value, '');
  set(info('done', row), false);
  update(info('title', row), replace(0, 0, 'Imported'));
  assert.equal(info('title', row).value, 'Imported');
  assert.throws(() => set(info('done', row), true), unavailable);
  assert.throws(
    () => update(info('details', row), replace(0, 0, 'X')),
    unavailable
  );
  assert.equal(cells.has(row), false);
  native().cellValueChange(row, 'amount', 1);
  set(info('done', row), true);
  assert.equal(info('done', row).value, true);
  assert.equal(info('amount', row).value, 1);
});

test('newly integrated scalar cells, shared texts and row titles cannot reuse an earlier in-transaction version', async t => {
  const { db, doc, empty, info, command } = await setup(t);
  doc.transact(() => {
    db.setCell(empty, 'amount', 1);
    const first = info('amount', empty);
    db.editCell(command(first, { kind: 'set', type: 'number', value: 2 }));
    assert.throws(
      () =>
        db.editCell(command(first, { kind: 'set', type: 'number', value: 3 })),
      stale
    );
    assert.equal(info('amount', empty).value, 2);
    const row = db.insertRow({ title: 'Added', details: 'Detail' });
    for (const key of ['title', 'details']) {
      const current = info(key, row);
      db.editCell(command(current, replace(0, 1, '')));
      assert.throws(
        () => db.editCell(command(current, replace(0, 1, ''))),
        stale
      );
      assert.equal(info(key, row).value, current.value.slice(1));
    }
  });
});

test('stored author columns redact malformed and unauthorized IDs on every database projection', async t => {
  const { row, rowId, doc, db, block, info, grant } = await setup(t);
  const column = new Y.Map([
    ['id', 'creator'],
    ['type', 'created-by'],
    ['name', 'Creator'],
    ['data', new Y.Map()],
  ]);
  block.get('prop:columns').push([column]);
  function check(expected) {
    assert.equal(info('creator').value, expected);
    assert.equal(info('created-by').value, expected);
    assert.equal(db.systemFields(rowId).createdBy, expected);
    assert.equal(db.cell(rowId, 'creator'), expected);
    assert.equal(db.row(rowId).cells.creator, expected);
    assert.equal(
      db.rows().find(row => row.id === rowId).cells.creator,
      expected
    );
  }
  row.set('prop:meta:createdBy', 'alice@example.test');
  check(null);
  row.set('prop:meta:createdBy', 'alice');
  check('alice');
  grant(members, false);
  check(null);
  assert.throws(
    () => doc.transact(() => db.setCell(rowId, 'creator', 'mallory')),
    invalid
  );
  assert.equal(row.get('prop:meta:createdBy'), 'alice');
});

test('queued writes from a change subscription invalidate scalar and rich versions before deferred observers run', async t => {
  const { db, info, row, update } = await setup(t);
  const outcomes = [];
  let active = true;
  const subscription = db.onDidChangeDetails(() => {
    if (!active) return;
    active = false;
    for (const [column, edit] of [
      ['amount', { kind: 'set', type: 'number', value: 2 }],
      ['details', replace(0, 1, 'X')],
    ]) {
      try {
        const first = info(column);
        update(first, edit);
        outcomes.push([column, 'updated']);
        update(
          first,
          column === 'amount' ? { ...edit, value: 3 } : replace(0, 1, 'Y')
        );
        outcomes.push([column, 'unexpected repeat']);
      } catch (error) {
        outcomes.push([column, error.code ?? String(error)]);
      }
    }
  });
  try {
    row.get('prop:text').insert(0, 'Signal ');
  } finally {
    subscription.dispose();
  }
  assert.deepEqual(outcomes, [
    ['amount', 'updated'],
    ['amount', 'stale'],
    ['details', 'updated'],
    ['details', 'stale'],
  ]);
  assert.equal(info('amount').value, 2);
  assert.equal(info('details').value, 'X' + original.slice(1));
});

test('a custom view rechecks document read and update access even when its store is still editable', async t => {
  const { host, id, document, blockId, rowId, command, info } = await setup(t);
  const entry = host.entries.get(plugin);
  const store = document.getStore({ id }).load();
  const { binding, grants } = host;
  const rights = { read: 'allowed', write: 'allowed' };
  binding.access = {
    known: () => rights,
    refresh: () => {},
    watch: () => () => {},
  };
  const view = app
    .databaseAccess({
      binding,
      id: plugin,
      lifetime: entry.lifetime,
      contributions: host.extensions.contributions.get(entry),
      check: name => grants.check(entry, name),
      mayWrite: () => grants.has(entry, write),
      watchGrants: changed => grants.watch(entry, changed),
    })
    .open(store, blockId);
  const state = () => view.reading.cellInfo(rowId, 'amount');
  const put = value => {
    const current = state();
    view.transact(db =>
      db.editCell(command(current, { kind: 'set', type: 'number', value }))
    );
  };
  assert.equal(store.readonly, false);
  assert.equal(view.canWrite(), true);
  assert.equal(state().value, 12);
  put(13);
  assert.equal(info('amount').value, 13);
  for (const status of ['denied', 'unknown']) {
    rights.write = status;
    assert.equal(view.canWrite(), false);
    assert.equal(state().value, 13);
    assert.throws(() => put(55), readonly);
  }
  rights.write = 'allowed';
  rights.read = 'denied';
  assert.equal(view.canWrite(), false);
  assert.throws(state, denied);
  rights.read = 'allowed';
  put(14);
  assert.equal(info('amount').value, 14);
});
