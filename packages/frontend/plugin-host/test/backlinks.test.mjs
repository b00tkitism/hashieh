import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BehaviorSubject, of, Subject } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

const read = 'notes.read';
const write = 'workspace.write';
const paragraph = text => ({ flavour: 'affine:paragraph', text });
const each = x => (Array.isArray(x) ? x : [x]);
const field = (fields, name) => each(fields[name])[0];
function matches(fields, query) {
  if (query.type === 'match')
    return each(fields[query.field]).includes(query.match);
  assert.equal(query.type, 'boolean');
  return query.queries.every(q => matches(fields, q));
}
async function setup(t, cloud = false, capabilities = [read, write]) {
  const rows = [];
  const requests = [];
  const state$ = new BehaviorSubject({
    completed: true,
    indexing: 0,
    total: 3,
  });
  const indexer = {
    docTitles$: new BehaviorSubject({}),
    addPriority: () => () => {},
    state$,
    search$(table, query, { pagination: { skip, limit }, prefer }) {
      requests.push({ table, query, skip, limit, prefer });
      assert.equal(table, 'block');
      assert.equal(prefer, 'local');
      assert(limit <= 100);
      const filtered = rows.filter(({ fields }) => matches(fields, query));
      return of({
        nodes: filtered.slice(skip, skip + limit),
        pagination: { hasMore: skip + limit < filtered.length },
      });
    },
  };
  const s = await collaboration(t, {
    cloud,
    hostClass: app.Host,
    personal: true,
    manifest: { capabilities },
    engine: { indexer },
  });
  const { ctx, ws, workspace, server, host } = s;
  const access = new Set();
  server.catalog = ({ only }, scope) => ({
    ...scope,
    ids: only.filter(id => access.has(id)).toSorted(),
    hasMore: false,
  });
  async function create(title, blocks = [paragraph(title)]) {
    if (!capabilities.includes(write)) return title;
    const id = await ctx.docs.create(ws, { title, blocks });
    access.add(id);
    return id;
  }
  const target = await create('Target');
  const source = await create('مبدأ', [
    paragraph('ببینید'),
    paragraph('second'),
  ]);
  const other = await create('Hidden source');
  const blocks = id =>
    workspace.docCollection.docs.get(id).spaceDoc.getMap('blocks');
  const block = (id, text) =>
    [...blocks(id).values()].find(v => v.get('prop:text')?.toString() === text);
  const link = (id, text, extra = {}) => {
    const b = block(id, text);
    const rich = b.get('prop:text');
    rich.insert(rich.length, ' ', {
      reference: { type: 'LinkedPage', pageId: target },
    });
    const fields = {
      docId: id,
      blockId: b.get('sys:id'),
      refDocId: [target],
      ref: [JSON.stringify({ docId: target })],
      flavour: 'affine:paragraph',
      content: text,
      ...extra,
    };
    rows.push({ fields });
    return fields;
  };
  const api = ctx.backlinks;
  const opened = [];
  host.binding.openDoc = (id, opts) => opened.push([id, opts]);
  return {
    ...s,
    opened,
    rows,
    requests,
    indexer,
    state$,
    access,
    target,
    source,
    other,
    link,
    blocks,
    block,
    create,
    page: opts => api.page(ws, target, opts),
    open: (item, opts) => api.open(ws, target, item, opts),
  };
}

test('backlink previews use only readable source text and bounded cursors scoped to a target and grant', async t => {
  const s = await setup(t, true);
  const {
    ctx,
    ws,
    target,
    source,
    other,
    link,
    requests,
    access,
    page,
    state$,
    rows,
  } = s;
  assert(ctx.env.supports('note-backlinks'));
  link(target, 'Target');
  link(other, 'Hidden source');
  access.delete(other);
  const first = link(source, 'ببینید', {
    markdownPreview: '[private](secret)',
    additional: '{',
    content: ['ببینید', 'secret'],
  });
  rows.push({ fields: first });
  link(source, 'second', { content: '😺'.repeat(500) });
  const a = await page({ limit: 1 });
  assert.equal(a.items.length, 1);
  assert.equal(a.complete, true);
  assert(a.nextAfter);
  assert.deepEqual(a.items[0], {
    docId: source,
    blockId: field(first, 'blockId'),
    kind: 'link',
    mode: 'page',
    title: 'مبدأ',
    preview: 'ببینید',
  });
  assert.doesNotMatch(JSON.stringify(a), /secret|Hidden|private/);
  const b = await page({ limit: 1, after: a.nextAfter });
  assert.equal(b.items.length, 1);
  assert.equal(b.items[0].preview.length, 512);
  assert(!b.nextAfter);
  await assert.rejects(ctx.backlinks.page(ws, source, { after: a.nextAfter }), {
    code: 'stale',
  });
  state$.next({ completed: false, indexing: 1, total: 3 });
  assert.equal((await page()).complete, false);
  assert(requests.length > 1);
  s.server.account$.next({ id: 'bob' });
  s.server.actor = 'bob';
  await assert.rejects(page({ after: a.nextAfter }), { code: 'stale' });
});
test('battery saver limits priority to recent permitted saves even when cloud search falls back to local hits', async t => {
  const { source, other, target, indexer, state$, access, link, page } =
    await setup(t, true);
  link(source, 'ببینید');
  link(other, 'Hidden source');
  access.delete(other);
  state$.next({
    batterySaveMode: true,
    completed: false,
    indexing: 200,
    total: 300,
  });
  const local = indexer.search$.bind(indexer);
  let queries = 0;
  let available = false;
  indexer.search$ = (table, query, options) => {
    if (options.prefer === 'remote') {
      queries++;
      if (!available) throw new Error('No server search');
      // The server can return a deleted column and omit local table links.
      return of({
        nodes: [source, other].map(docId => ({
          fields: {
            docId,
            blockId: 'old',
            flavour: 'affine:database',
            refDocId: [target],
          },
        })),
        pagination: { hasMore: false },
      });
    }
    return local(table, query, { ...options, prefer: 'local' });
  };
  const raised = [];
  indexer.waitForDocCompletedWithPriority = async (id, priority, signal) => {
    signal.throwIfAborted();
    assert(priority > 1);
    raised.push(id);
  };
  const result = await page();
  assert.equal(queries, 1);
  assert.deepEqual(raised, [source]);
  assert.equal(result.complete, false);
  assert.deepEqual(
    result.items.map(x => x.docId),
    [source]
  );
  available = true;
  const remote = await page();
  assert.equal(queries, 2);
  // The worker is free to answer remote requests from the device, even
  // if only some of the recent documents have been indexed locally.
  assert.deepEqual(raised, [source, source]);
  assert.deepEqual(remote.items, result.items);
});
test('real row and cell links target the parent database, and detached references cannot open', async t => {
  const s = await setup(t);
  const { ctx, ws, create, rows, link, blocks, target, page, open, opened } = s;
  const docId = await create('With database', [
    {
      flavour: 'affine:database',
      props: {
        title: 'برنامه',
        columns: [{ id: 'text', name: 'Details', type: 'rich-text' }],
        rows: [{ title: 'row', text: 'cell' }],
      },
    },
  ]);
  const doc = await ctx.docs.get(ws, docId);
  const databaseId = doc.blocks().find(b => b.flavour === 'affine:database').id;
  const db = doc.database(databaseId);
  const row = db.rows()[0];
  const props = {
    additional: JSON.stringify({ databaseName: 'برنامه', displayMode: 'page' }),
  };
  link(docId, 'row', {
    ...props,
    parentFlavour: ['affine:database'],
    parentBlockId: [databaseId],
  });
  const cell = blocks(docId)
    .get(databaseId)
    .get('prop:cells')
    .get(row.id)
    .get('text');
  const value = new Y.Text();
  cell.set('value', value);
  value.insert(0, ' ', { reference: { type: 'LinkedPage', pageId: target } });
  rows.push({
    fields: {
      ...props,
      docId,
      blockId: databaseId,
      flavour: 'affine:database',
      content: ['برنامه', 'Details'],
      refDocId: target,
      ref: JSON.stringify({ docId: target }),
    },
  });
  const { items } = await page();
  assert.equal(items.length, 2);
  for (const [i, item] of items.entries()) {
    assert.equal(item.kind, i ? 'cell' : 'row');
    assert.equal(item.databaseId, databaseId);
    assert.equal(item.preview, 'برنامه');
    await open({ ...item, databaseId: 'bad' });
  }
  assert.deepEqual(opened, [
    [docId, { blockId: databaseId, mode: 'page' }],
    [docId, { blockId: databaseId, mode: 'page' }],
  ]);
  const note = [...blocks(docId).values()].find(
    x => x.get('sys:flavour') === 'affine:note'
  );
  note.set('prop:displayMode', 'edgeless');
  for (const item of items) await open(item);
  assert.deepEqual(
    opened.slice(2),
    items.map(() => [docId, { mode: 'edgeless', blockId: note.get('sys:id') }])
  );
  const columns = blocks(docId).get(databaseId).get('prop:columns');
  const index = columns.toArray().findIndex(col => col.get('id') === 'text');
  assert(index >= 0);
  columns.delete(index, 1);
  assert(value.length > 0);
  await assert.rejects(open(items[1]), { code: 'stale' });
  value.delete(0, 1);
  await assert.rejects(open(items[1]), { code: 'stale' });
  doc.transact(() => db.deleteRow(row.id));
  await assert.rejects(open(items[0]), { code: 'stale' });
  assert.equal(opened.length, 4);
});
test('an active canvas uses viewport coordinates and a folded page reveals links without a shared edit', async t => {
  const { workspace, source, host, link, blocks, page, open, opened, block } =
    await setup(t);
  const title = block(source, 'ببینید');
  title.set('prop:type', 'h1');
  title.set('prop:collapsed', true);
  const heading = title.get('sys:id');
  link(source, 'second');
  const ref = (await page()).items[0];
  const note = [...blocks(source).values()].find(
    x => x.get('sys:flavour') === 'affine:note'
  );
  const doc = workspace.docCollection.docs.get(source);
  const store = { id: source, spaceDoc: doc.spaceDoc };
  let expanded = false;
  let scrolled = false;
  let centered;
  const bound = { x: 1200, y: 1400, w: 50, h: 60 };
  const gfx = {
    doc: store,
    surface: {},
    getElementById: id =>
      id === note.get('sys:id') ? { elementBound: bound } : undefined,
    fitToScreen: ({ bounds }) => {
      centered = bounds[0];
    },
  };
  const editor = {
    isConnected: true,
    store,
    querySelector: () => ({ gfx, isConnected: true }),
    view: {
      getBlock: id =>
        id === heading
          ? {
              sectionCollapsed: true,
              expandForNavigation: () => {
                expanded = true;
              },
            }
          : id === ref.blockId
            ? {
                isConnected: true,
                getBoundingClientRect: () => ({ height: expanded ? 30 : 0 }),
                scrollIntoView: () => {
                  scrolled = true;
                },
              }
            : undefined,
    },
  };
  let mode = 'page';
  host.binding.set(workspace, source, true);
  host.binding.view = () => ({ mode, host: editor });
  t.after(() => host.binding.set(workspace));
  await open(ref);
  assert(expanded && scrolled);
  assert.equal(title.get('prop:collapsed'), true);
  mode = 'edgeless';
  note.set('prop:displayMode', 'edgeless');
  await open(ref);
  assert.equal(centered, bound);
  assert.equal(opened.length, 0);
  // A fresh whiteboard sizes its note while opening. The reference itself
  // is unchanged and the viewport must still move to it.
  mode = 'page';
  centered = undefined;
  host.binding.openDoc = () => {
    mode = 'edgeless';
    note.set('prop:xywh', '[1200,1400,50,45]');
  };
  await open(ref);
  assert.equal(centered, bound);
  mode = 'page';
  centered = undefined;
  host.binding.openDoc = () => {
    mode = 'edgeless';
    const rich = blocks(source).get(ref.blockId).get('prop:text');
    rich.delete(rich.length - 1, 1);
  };
  await assert.rejects(open(ref), { code: 'stale' });
  assert.equal(centered, undefined);
});
test('normal, linked-card and canvas navigation re-read the source instead of trusting caller fields', async t => {
  const {
    page,
    open,
    source,
    blocks,
    block,
    link,
    target,
    create,
    rows,
    opened,
  } = await setup(t);
  const one = link(source, 'ببینید');
  const canvas = await create('canvas', [paragraph('second')]);
  const two = link(canvas, 'second');
  const note = [...blocks(canvas).values()].find(
    b => b.get('sys:flavour') === 'affine:note'
  );
  const noteBlockId = note.get('sys:id');
  note.set('prop:displayMode', 'edgeless');
  two.additional = [JSON.stringify({ displayMode: 'edgeless', noteBlockId })];
  const card = await create('Card', [
    { flavour: 'affine:embed-linked-doc', props: { pageId: target } },
  ]);
  const id = [...blocks(card).values()]
    .find(b => b.get('sys:flavour') === 'affine:embed-linked-doc')
    .get('sys:id');
  rows.push({
    fields: {
      docId: card,
      blockId: id,
      flavour: 'affine:embed-linked-doc',
      refDocId: target,
      ref: JSON.stringify({ docId: target }),
    },
  });
  const { items } = await page();
  assert.equal(items[2].kind, 'card');
  for (const item of items)
    await open({ ...item, mode: 'wrong', block: 'wrong' });
  assert.deepEqual(opened, [
    [source, { mode: 'page', blockId: one.blockId }],
    [canvas, { mode: 'edgeless', blockId: noteBlockId }],
    [card, { mode: 'page', blockId: id }],
  ]);
  const rich = block(source, 'ببینید ').get('prop:text');
  rich.delete(rich.length - 1, 1);
  await assert.rejects(open(items[0]), { code: 'stale' });
  await assert.rejects(open({ ...items[0], blockId: noteBlockId }), {
    code: 'stale',
  });
  assert.equal(opened.length, 3);
});
test('an authorized continuation lost at the final check does not silently truncate the list', async t => {
  const { source, link, page, server, other, access } = await setup(t, true);
  link(source, 'ببینید');
  link(other, 'Hidden source');
  link(source, 'second');
  const previous = server.catalog;
  let count = 0;
  server.catalog = (input, scope) => {
    if (input.only.includes(other) && ++count === 2) access.delete(other);
    return previous(input, scope);
  };
  await assert.rejects(page({ limit: 1 }), { code: 'stale' });
  const next = await page({ limit: 1 });
  assert(next.nextAfter);
  assert.equal(
    (await page({ after: next.nextAfter })).items[0].preview,
    'second'
  );
});
test('a whiteboard text box is the destination of a reference in its paragraph', async t => {
  const { blocks, source, link, page, open, opened } = await setup(t);
  link(source, 'second');
  const note = [...blocks(source).values()].find(
    x => x.get('sys:flavour') === 'affine:note'
  );
  note.set('sys:flavour', 'affine:edgeless-text');
  const { items } = await page();
  await open(items[0]);
  assert.deepEqual(opened, [
    [source, { mode: 'edgeless', blockId: note.get('sys:id') }],
  ]);
});
test('a late source or target denial, Trash, workspace loss or account switch cannot disclose previews or navigate', async t => {
  const s = await setup(t, true);
  const {
    page,
    open,
    source,
    target,
    other,
    link,
    server,
    access,
    opened,
    host,
    ctx,
    ws,
  } = s;
  link(source, 'ببینید');
  link(other, 'Hidden source');
  const { items } = await page();
  access.delete(source);
  assert.deepEqual(
    (await page()).items.map(x => x.docId),
    [other]
  );
  await assert.rejects(open(items[0]), { code: 'permission_denied' });
  access.add(source);
  host.binding.waitForNavigation = async () => {
    access.delete(target);
  };
  await assert.rejects(open(items[0]), { code: 'permission_denied' });
  await assert.rejects(page(), { code: 'permission_denied' });
  access.add(target);
  host.binding.access = {
    known: (_, id) => ({
      read: id === source ? 'denied' : 'allowed',
      write: 'denied',
    }),
    refresh() {},
  };
  assert.equal((await page()).items.length, 1);
  host.binding.access = undefined;
  await ctx.docs.trash(ws, source);
  assert.deepEqual(
    (await page()).items.map(x => x.docId),
    [other]
  );
  server.access.permissions.Workspace_Sync = false;
  await assert.rejects(page(), { code: 'permission_denied' });
  server.access.permissions.Workspace_Sync = true;
  const pending = page();
  server.account$.next({ id: 'bob' });
  await assert.rejects(pending, { code: 'closed' });
  assert.equal(opened.length, 0);
});
test('backlinks refuse invalid inputs and missing grants. Aborting and revoking release the index subscription', async t => {
  const guest = await setup(t, false, []);
  await assert.rejects(guest.page(), { code: 'missing_capability' });
  const { indexer, host, page, open } = await setup(t);
  for (const opts of [
    { limit: 51 },
    { after: 1 },
    { limit: 0 },
    { extra: true },
  ])
    await assert.rejects(page(opts), { code: 'invalid' });
  await assert.rejects(open({ docId: 'x', blockId: '../' }), {
    code: 'invalid',
  });
  const pending = new Subject();
  const { promise, resolve } = Promise.withResolvers();
  indexer.search$ = () => {
    resolve();
    return pending;
  };
  const controller = new AbortController();
  const first = page({ signal: controller.signal });
  await promise;
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert(!pending.observed);
  const start = Promise.withResolvers();
  indexer.search$ = () => {
    start.resolve();
    return pending;
  };
  const next = page();
  await start.promise;
  host.grants.set(host.entries.get(plugin), [read], false);
  await assert.rejects(next, { code: 'permission_denied' });
  assert(!pending.observed);
});
