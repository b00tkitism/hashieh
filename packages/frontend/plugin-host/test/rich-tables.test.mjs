import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

const original = 'متن 🌱 sample';
const initial = [
  [original, 'قیمت'],
  ['a', 'b'],
];
const stale = { code: 'stale' },
  denied = { code: 'permission_denied' },
  invalid = { code: 'invalid' },
  missing = { code: 'not_found' };
const read = 'notes.read',
  write = 'workspace.write';
const tint = color => `var(--affine-v2-table-headerBackground-${color})`;
const ok = { status: 'updated' };
async function setup(t, cloud = false, cells = initial) {
  const space = await collaboration(t, {
    hostClass: app.Host,
    cloud,
    personal: true,
    manifest: { capabilities: [read, write] },
  });
  const { ctx, ws, workspace, server, host } = space;
  const id = await ctx.docs.create(ws, {
    title: 'Table',
    blocks: [{ flavour: 'affine:table', props: { cells } }],
  });
  const visible = new Set([id]);
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.filter(k => visible.has(k)).toSorted(),
    hasMore: false,
  });
  const doc = await ctx.docs.get(ws, id);
  t.after(() => doc.dispose());
  const blockId = doc.blocks().find(x => x.flavour === 'affine:table').id;
  const document = workspace.docCollection.docs.get(id);
  const block = document.spaceDoc.getMap('blocks').get(blockId);
  const api = ctx.tables;
  const page = (axis, fields = {}, opts) =>
    api.page(ws, id, { blockId, axis, ...fields }, opts);
  const rows = (await page('rows')).items;
  const columns = (await page('columns')).items;
  const rowId = rows[0].id,
    columnId = columns[0].id,
    address = { blockId, rowId, columnId };
  const key = `prop:cells.${rowId}:${columnId}.text`;
  const text = block.get(key);
  const get = (fields = {}, opts) =>
    api.cell(ws, id, { ...address, ...fields }, opts);
  const change = (input, opts) =>
    api.update(ws, id, { blockId, ...input }, opts);
  const update = ({ version }, edit, opts) =>
    change({ ...address, version, ...edit }, opts);
  const row = (background, state = rows[0]) =>
    change({ kind: 'row', rowId, version: state.version, background });
  const column = (fields, state = columns[0]) =>
    change({ kind: 'column', columnId, version: state.version, ...fields });
  const grant = (name, value) =>
    host.grants.set(host.entries.get(plugin), [name], value);
  return {
    ...space,
    visible,
    doc,
    id,
    document,
    blockId,
    block,
    api,
    address,
    text,
    page,
    rows,
    columns,
    update,
    get,
    row,
    column,
    grant,
    key,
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

test('one rich cell is edited in place, keeping unknown marks and all other cells', async t => {
  const { get, update, text, block, key, address, doc } = await setup(t);
  text.format(0, 3, { custom: { owner: 'secret' }, underline: true });
  const first = await get();
  assert.equal(first.text, original);
  assert.deepEqual(first.runs, [
    { offset: 0, length: 3, style: { underline: true } },
    { offset: 3, length: 10, style: {} },
  ]);
  assert(!JSON.stringify(first).includes('secret'));
  first.runs[0].style.underline = false;
  assert.equal((await get()).runs[0].style.underline, true);
  const style = { color: 'purple', background: 'yellow', bold: true };
  assert.deepEqual(await update(first, format(0, 3, style)), ok);
  assert.deepEqual((await get()).runs[0].style, { ...style, underline: true });
  assert.equal(text.toDelta()[0].attributes.custom.owner, 'secret');
  assert.equal(
    text.toDelta()[0].attributes.color,
    'var(--affine-text-highlight-foreground-purple)'
  );
  await assert.rejects(update(first, format(0, 3, { italic: true })), stale);
  const next = await get();
  await update(
    next,
    replace(7, 6, 'مثال', { italic: true, link: 'https://example.test/' })
  );
  const result = await get();
  assert.equal(result.text, 'متن 🌱 مثال');
  assert.deepEqual(result.runs.at(-1), {
    offset: 7,
    length: 4,
    style: { italic: true, link: 'https://example.test/' },
  });
  assert.equal(text.toDelta()[0].attributes.custom.owner, 'secret');
  await update(
    result,
    format(0, 3, { bold: false, color: null, background: null })
  );
  assert.deepEqual(text.toDelta()[0].attributes, {
    custom: { owner: 'secret' },
    underline: true,
  });
  await update(await get(), replace(3, 3, ''));
  await update(await get(), replace(3, 0, ' 🍀'));
  assert.equal(block.get(key), text);
  assert.deepEqual(doc.block(address.blockId).props.cells, [
    ['متن 🍀 مثال', 'قیمت'],
    ['a', 'b'],
  ]);
});

test('native column sizing and fills render in the live BlockSuite model with column precedence and safe resets', async t => {
  const { get, page, document, blockId, rows, columns, block, row, column } =
    await setup(t);
  const store = document.getStore({ id: document.id }).load();
  const model = () => store.getBlock(blockId).model.props;
  const r = rows[0].id,
    c = columns[0].id;
  assert.equal(columns[0].width, null);
  assert.equal(rows[0].background, null);
  assert.deepEqual(await row('blue'), ok);
  assert.equal(model().rows[r].backgroundColor, tint('blue'));
  assert.deepEqual(await column({ background: 'teal', width: 194.5 }), ok);
  assert.equal(model().columns[c].backgroundColor, tint('teal'));
  assert.equal(model().columns[c].width, 194.5);
  assert.equal((await get()).background, 'teal');
  assert.equal((await get({ columnId: columns[1].id })).background, 'blue');
  assert.equal((await get({ rowId: rows[1].id })).background, 'teal');
  await assert.rejects(column({ width: 200 }), stale);
  const changed = (await page('columns')).items[0];
  assert.equal(changed.width, 194.5);
  assert.equal(changed.background, 'teal');
  await column({ width: null, background: null }, changed);
  assert.equal((await get()).background, 'blue');
  assert.equal(model().columns[c].backgroundColor, undefined);
  assert.equal(model().columns[c].width, undefined);
  const unknown = `prop:columns.${c}.backgroundColor`;
  block.set(unknown, 'a-private-fill-value');
  const current = (await page('columns')).items[0];
  assert.equal(current.background, 'unknown');
  assert(!JSON.stringify(current).includes('private'));
  await column({ width: 225 }, current);
  assert.equal(block.get(unknown), 'a-private-fill-value');
  assert.equal(model().columns[c].width, 225);
  assert.equal((await get()).background, 'unknown');
  await row(null, (await page('rows')).items[0]);
  assert.equal(model().rows[r].backgroundColor, undefined);
});

test('a different device may edit another cell without invalidating this cell or a row cursor', async t => {
  const { document, blockId, rows, columns, key, page, get, update, text } =
    await setup(t);
  const { spaceDoc } = document;
  const peer = new Y.Doc();
  t.after(() => peer.destroy());
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(spaceDoc));
  const remote = peer.getMap('blocks').get(blockId);
  const other = `prop:cells.${rows[1].id}:${columns[1].id}.text`;
  const state = await get();
  const cursor = (await page('rows', { limit: 1 })).nextCursor;
  remote.get(other).insert(1, '!');
  const pending = Y.encodeStateAsUpdate(peer, Y.encodeStateVector(spaceDoc));
  Y.applyUpdate(spaceDoc, pending);
  Y.applyUpdate(spaceDoc, pending);
  await update(state, replace(0, 0, 'X'));
  assert.equal(text.toString(), 'X' + original);
  assert.equal(
    (await get({ rowId: rows[1].id, columnId: columns[1].id })).text,
    'b!'
  );
  assert.equal((await page('rows', { cursor })).items[0].id, rows[1].id);
  await assert.rejects(update(state, replace(0, 0, 'X')), stale);
  const next = await get();
  remote.get(key).insert(3, '!');
  Y.applyUpdate(
    spaceDoc,
    Y.encodeStateAsUpdate(peer, Y.encodeStateVector(spaceDoc))
  );
  await assert.rejects(update(next, format(0, 1, { bold: true })), stale);
  Y.applyUpdate(
    peer,
    Y.encodeStateAsUpdate(spaceDoc, Y.encodeStateVector(peer))
  );
  assert.equal(remote.get(key).toString(), text.toString());
  assert.equal(text.toString(), 'Xمتن! 🌱 sample');
});

test('pagination does not materialize cells, cursors bind the axis and expire after reorder', async t => {
  const { rows, columns, page, get, block, text } = await setup(
    t,
    false,
    Array.from({ length: 137 }, (_, i) => [String(i), 'value'])
  );
  assert.equal(rows.length, 50);
  const originalDelta = text.toDelta.bind(text);
  text.toDelta = () => assert.fail('layout fetched cell text');
  const first = await page('rows', { limit: 100 });
  assert.equal(first.items.length, 100);
  const rest = await page('rows', { cursor: first.nextCursor });
  assert.equal(rest.items.length, 37);
  assert.equal(rest.nextCursor, undefined);
  assert.equal(
    new Set([...first.items, ...rest.items].map(x => x.id)).size,
    137
  );
  await assert.rejects(page('columns', { cursor: first.nextCursor }), stale);
  await assert.rejects(page('rows', { limit: 101 }), invalid);
  await assert.rejects(page('columns', { cursor: 'abc' }), stale);
  text.toDelta = originalDelta;
  assert.equal((await get({ rowId: rest.items.at(-1).id })).text, '136');
  block.set(`prop:rows.${rows[0].id}.order`, 'z');
  await assert.rejects(page('rows', { cursor: first.nextCursor }), stale);
  assert.equal((await page('rows')).items[0].id, rows[1].id);
  assert.equal((await get({ columnId: columns[0].id })).text, '0');
});

test('protected positions do not expose or overwrite reference and notification data', async t => {
  const { get, update, text } = await setup(t);
  text.insert(0, ' ', { mention: { member: 'alice', notification: 'secret' } });
  text.insert(2, ' ', { reference: { type: 'LinkedPage', pageId: 'private' } });
  const state = await get();
  assert.deepEqual(state.protectedOffsets, [0, 2]);
  assert(!/private|secret|alice/.test(JSON.stringify(state)));
  await assert.rejects(update(state, replace(0, 1, 'X')), invalid);
  await assert.rejects(update(state, format(0, 3, { italic: true })), invalid);
  await assert.rejects(update(state, replace(1, 1, '')), invalid);
  await update(state, replace(1, 1, 'جدید'));
  assert.deepEqual((await get()).protectedOffsets, [0, 5]);
  assert.equal(text.toDelta()[0].attributes.mention.notification, 'secret');
  assert.equal(text.toDelta()[2].attributes.reference.pageId, 'private');
});

test('invalid range and markup, hostile cell keys and unbounded fields leave the table unchanged', async t => {
  const { block, get, update, column, page, api, ws, id, address } =
    await setup(t);
  const state = await get();
  const before = JSON.stringify(block);
  for (const edit of [
    replace(5, 0, 'a'),
    replace(4, 1, 'b'),
    replace(100, 0, 'X'),
    replace(2, 0, '\udc00'),
    replace(2, 0, ''),
    replace(0, 1, '', { bold: true }),
    format(0, 0, { bold: true }),
    format(0, 2, { bold: 'true' }),
    format(0, 2, { background: 'url(https://example.test/)' }),
    format(0, 2, { mention: { member: 'alice' } }),
    format(0, 2, { link: 'javascript:abc' }),
    format(0, 2, {}),
    { ...replace(0, 1, 'A'), attributes: { latex: 'x' } },
  ])
    await assert.rejects(update(state, edit), invalid);
  await assert.rejects(update(state, replace(0, 0, 'x'.repeat(65536))), {
    code: 'limit',
  });
  for (const fields of [
    { width: 59 },
    { width: 4097 },
    { width: NaN },
    { width: Infinity },
    { width: 'auto' },
    { background: 'orange;display:none' },
    { background: 'unknown' },
    {},
  ])
    await assert.rejects(column(fields), invalid);
  for (const key of ['', '.', ':', 'ab:c', 'id.width', '../../', '\0'])
    await assert.rejects(get({ rowId: key }), invalid);
  await assert.rejects(page('columns', { limit: 0 }), invalid);
  await assert.rejects(get({ columnId: 'deleted' }), missing);
  await assert.rejects(
    api.cell(ws, id, { ...address, blockId: 'absent' }),
    missing
  );
  assert.equal(JSON.stringify(block), before);
});

test('read-only, lost grants, cancellation and a switched account cannot apply an edit', async t => {
  const {
    id,
    host,
    workspace,
    server,
    grant,
    block,
    visible,
    page,
    get,
    update,
    column,
  } = await setup(t, true);
  const before = JSON.stringify(block);
  const edit = format(0, 3, { underline: true });
  host.binding.set(workspace, id, true);
  const state = await get();
  await assert.rejects(update(state, edit), { code: 'read_only' });
  await assert.rejects(column({ width: 200 }), { code: 'read_only' });
  host.binding.set(workspace, id, false);
  grant(write, false);
  assert.equal((await get()).text, original);
  await assert.rejects(update(state, edit), denied);
  grant(write, true);
  grant(read, false);
  await assert.rejects(page('columns'), denied);
  await assert.rejects(get(), denied);
  grant(read, true);
  await assert.rejects(update(state, edit), stale);
  await assert.rejects(column({ width: 200 }), stale);
  const fresh = await get();
  const signal = AbortSignal.abort();
  await assert.rejects(update(fresh, edit, { signal }), { name: 'AbortError' });
  await assert.rejects(get({}, { signal }), { name: 'AbortError' });
  server.before = () => {
    server.before = undefined;
    server.account$.next({ id: 'bob', label: 'Bob' });
    server.account$.next({ id: 'alice', label: 'Alice' });
  };
  await assert.rejects(update(fresh, edit), { code: 'closed' });
  await assert.rejects(update(fresh, edit), stale);
  visible.delete(id);
  await assert.rejects(get(), denied);
  await assert.rejects(page('rows'), denied);
  await assert.rejects(update(fresh, edit), denied);
  assert.equal(JSON.stringify(block), before);
});

test('cloud permission is refreshed immediately before writing, including a late denial', async t => {
  const { host, text, update, get, grant } = await setup(t, true);
  const edit = replace(0, 0, 'A');
  const current = await get();
  host.binding.permission = async () => undefined;
  await assert.rejects(update(current, edit), { code: 'offline' });
  host.binding.permission = async () => false;
  await assert.rejects(update(current, edit), denied);
  host.binding.permission = async () => {
    grant(write, false);
    return true;
  };
  await assert.rejects(update(current, edit), denied);
  assert.equal(text.toString(), original);
});

test('deleting a table or reversing an unrelated field change cannot revive a stale edit version', async t => {
  const { blockId, block, doc, text, get, update, column, columns } =
    await setup(t);
  const state = await get();
  text.insert(0, 'A');
  text.delete(0, 1);
  await assert.rejects(update(state, replace(0, 0, 'X')), stale);
  const key = `prop:columns.${columns[0].id}.width`;
  block.set(key, 88);
  block.delete(key);
  await assert.rejects(column({ width: 133 }), stale);
  const next = await get();
  doc.transact(() => doc.deleteBlock(blockId));
  await assert.rejects(update(next, replace(0, 0, 'X')), missing);
  await assert.rejects(get(), missing);
});

test('a change that would cross the 4096 run read limit rolls back in full', async t => {
  const { text, get, update } = await setup(t, false, [['']]);
  text.applyDelta(
    Array.from({ length: 4096 }, (_, i) => ({
      insert: i === 0 ? 'abc' : 'x',
      attributes: i % 2 ? { bold: true } : { italic: true },
    }))
  );
  const before = await get();
  assert.equal(before.runs.length, 4096);
  await assert.rejects(update(before, format(1, 1, { bold: true })), {
    code: 'limit',
  });
  const check = await get();
  assert.equal(check.text, before.text);
  assert.deepEqual(check.runs, before.runs);
});

test('cell revisions are bounded and revoked observers are released', async t => {
  const { text, get, page, grant, update, document, host } = await setup(
    t,
    false,
    Array.from({ length: 129 }, () => ['item'])
  );
  // The write path checks placement using a live BlockSuite store, which
  // installs its own text listener. Open the model before taking a baseline.
  assert(host.binding.notes.editor(document));
  const observers = () => [...text._eH.l];
  const before = observers();
  const first = await get();
  const active = observers();
  assert.equal(active.length, before.length + 1);
  const next = await page('rows', { limit: 100 });
  for (const { id: rowId } of next.items.slice(1)) await get({ rowId });
  for (const { id: rowId } of (await page('rows', { cursor: next.nextCursor }))
    .items)
    await get({ rowId });
  assert.deepEqual(observers(), before);
  await assert.rejects(update(first, replace(0, 0, 'x')), stale);
  await get();
  assert.deepEqual(observers(), active);
  grant(read, false);
  assert.deepEqual(observers(), before);
});

test('duplicating a note retains cell marks, size and fill with separate edit versions, and restore keeps the original', async t => {
  const { ctx, ws, id, get, api, row, column, update } = await setup(t);
  await row('green');
  await column({ width: 212 });
  await update(await get(), format(0, 3, { underline: true, color: 'purple' }));
  const original = await get();
  const copy = await ctx.docs.duplicate(ws, id);
  const target = (await ctx.docs.readBlocks(ws, copy)).find(
    block => block.flavour === 'affine:table'
  );
  assert(target);
  const blockId = target.id;
  const rows = await api.page(ws, copy, { blockId, axis: 'rows' });
  const columns = await api.page(ws, copy, { blockId, axis: 'columns' });
  const address = {
    blockId,
    rowId: rows.items[0].id,
    columnId: columns.items[0].id,
  };
  const cell = await api.cell(ws, copy, address);
  assert.notEqual(cell.version, original.version);
  assert.equal(columns.items[0].width, 212);
  assert.equal(cell.background, 'green');
  assert.equal(cell.text, original.text);
  assert.deepEqual(cell.runs, original.runs);
  await assert.rejects(
    api.update(ws, copy, {
      ...address,
      version: original.version,
      ...replace(0, 0, 'X'),
    }),
    stale
  );
  await api.update(ws, copy, {
    ...address,
    version: cell.version,
    ...replace(0, 0, 'X'),
  });
  await ctx.docs.trash(ws, id);
  await assert.rejects(get(), missing);
  await ctx.docs.restore(ws, id);
  const restored = await get();
  assert.equal(restored.text, original.text);
  assert.equal(restored.background, 'green');
  assert.deepEqual(restored.runs, original.runs);
  assert.equal((await api.cell(ws, copy, address)).text, 'X' + original.text);
});

test('concurrent deletion and layout changes leave no phantom row or column in the app, SDK, reloaded table or exports', async t => {
  const {
    ctx,
    ws,
    id,
    document,
    doc,
    block,
    blockId,
    rows,
    columns,
    row,
    column,
    page,
    get,
    engine,
  } = await setup(t, false, [
    ['A', 'B', 'C'],
    ['D', 'kept', 'F'],
    ['G', 'H', 'I'],
  ]);
  const live = document
    .getStore({ id: document.id })
    .load()
    .getBlock(blockId).model;
  const manager = new app.TableDataManager(live);
  assert.equal(manager.uiColumns$.value.length, 3);
  assert.equal(manager.uiRows$.value.length, 3);
  const a = document.spaceDoc;
  const b = new Y.Doc();
  t.after(() => b.destroy());
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  const remote = b.getMap('blocks').get(blockId);
  // Device A formats the first row and column and moves the last pair.
  await row('blue');
  await column({ width: 200 });
  block.set(`prop:rows.${rows[2].id}.order`, 'z');
  block.set(`prop:columns.${columns[2].id}.order`, 'z');
  // Device B has not seen those updates. It deletes both pairs.
  b.transact(() => {
    for (const i of [0, 2]) {
      const rowId = rows[i].id,
        columnId = columns[i].id;
      for (const field of ['order', 'rowId'])
        remote.delete(`prop:rows.${rowId}.${field}`);
      for (const field of ['order', 'columnId'])
        remote.delete(`prop:columns.${columnId}.${field}`);
      for (const item of columns)
        remote.delete(`prop:cells.${rowId}:${item.id}.text`);
      for (const item of rows)
        remote.delete(`prop:cells.${item.id}:${columnId}.text`);
    }
  });
  const fromB = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
  const fromA = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
  Y.applyUpdate(a, fromB);
  Y.applyUpdate(b, fromA);
  const check = manager => {
    assert.deepEqual(
      manager.uiRows$.value.map(x => x.rowId),
      [rows[1].id]
    );
    assert.deepEqual(
      manager.uiColumns$.value.map(x => x.columnId),
      [columns[1].id]
    );
    assert.equal(
      manager.getCell(rows[1].id, columns[1].id).text.toString(),
      'kept'
    );
  };
  // Incomplete registers really exist on each device. Reading never revives or deletes them.
  for (const record of [block, remote]) {
    assert.equal(
      record.get(`prop:rows.${rows[0].id}.backgroundColor`),
      tint('blue')
    );
    assert.equal(record.get(`prop:columns.${columns[0].id}.width`), 200);
    assert.equal(record.get(`prop:rows.${rows[2].id}.order`), 'z');
    assert.equal(record.get(`prop:columns.${columns[2].id}.order`), 'z');
  }
  check(manager);
  assert.deepEqual(doc.block(blockId).props.cells, [['kept']]);
  assert.deepEqual(
    (await page('rows')).items.map(x => x.id),
    [rows[1].id]
  );
  assert.deepEqual(
    (await page('columns')).items.map(x => x.id),
    [columns[1].id]
  );
  await assert.rejects(get(), missing);
  const html = await (
    await ctx.docs.export(ws, id, { format: 'html' })
  ).data.text();
  assert.equal((html.match(/<td\b/g) ?? []).length, 1);
  assert.match(html, /kept/);
  const md = await (
    await ctx.docs.export(ws, id, { format: 'markdown' })
  ).data.text();
  assert.match(md, /^\s*\|\s*kept\s*\|\s*$/m);
  await engine.waitForUpdated(id);
  const again = await collaboration(t, {
    hostClass: app.Host,
    name: ws.id,
    cloud: false,
    personal: true,
    manifest: { capabilities: [read, write] },
  });
  const freshDoc = await again.ctx.docs.get(again.ws, id, {
    requireContent: true,
  });
  t.after(() => freshDoc.dispose());
  const fresh = again.workspace.docCollection.docs.get(id);
  check(
    new app.TableDataManager(
      fresh.getStore({ id: fresh.id }).load().getBlock(blockId).model
    )
  );
  assert.deepEqual(freshDoc.block(blockId).props.cells, [['kept']]);
});

test('a concurrent new row and new column cannot create two competing texts at their empty intersection', async t => {
  const { document, blockId, rows, block, page, get, update } = await setup(t);
  const manager = new app.TableDataManager(
    document.getStore({ id: document.id }).load().getBlock(blockId).model
  );
  const peer = new Y.Doc();
  t.after(() => peer.destroy());
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(document.spaceDoc));
  const remote = peer.getMap('blocks').get(blockId);
  const rowId = manager.addRow(1);
  const columnId = 'new-column';
  remote.set(`prop:columns.${columnId}.columnId`, columnId);
  remote.set(`prop:columns.${columnId}.order`, 'a2');
  for (const row of rows)
    remote.set(`prop:cells.${row.id}:${columnId}.text`, new Y.Text('there'));
  Y.applyUpdate(
    document.spaceDoc,
    Y.encodeStateAsUpdate(peer, Y.encodeStateVector(document.spaceDoc))
  );
  assert.equal((await page('rows')).items.length, 3);
  assert.equal((await page('columns')).items.length, 3);
  assert.equal((await get({ columnId })).text, 'there');
  assert.equal((await get({ rowId })).text, '');
  const absent = `prop:cells.${rowId}:${columnId}.text`;
  assert.equal(block.has(absent), false);
  await assert.rejects(get({ rowId, columnId }), { code: 'unavailable' });
  await assert.rejects(
    update(await get(), { ...replace(0, 0, 'X'), rowId, columnId }),
    { code: 'unavailable' }
  );
  assert.equal(block.has(absent), false);
});
