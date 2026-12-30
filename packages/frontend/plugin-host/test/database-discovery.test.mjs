import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BehaviorSubject, of, Subject } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

const stale = { code: 'stale' };
const denied = { code: 'permission_denied' };
const invalid = { code: 'invalid' };
const missing = { code: 'not_found' };
const unavailable = { code: 'unavailable' };
const limit = { code: 'limit' };
const matches = (fields, query) => {
  if (query.type === 'match')
    return [fields[query.field]].flat().includes(query.match);
  return query.queries.every(item => matches(fields, item));
};
const rows = [
  {
    title: 'First',
    details: 'خانه 🌱',
    amount: 3,
    done: false,
    status: 'Open',
    tags: ['Red', 'Blue'],
    due: 100,
  },
  {
    title: 'Second',
    details: 'Elsewhere',
    amount: 5,
    done: true,
    status: 'Closed',
    tags: ['Blue'],
    due: 200,
  },
  {
    title: 'Third',
    details: 'خانه',
    amount: 9,
    done: true,
    status: 'Open',
    tags: ['Red'],
    due: 300,
  },
];
const columns = [
  { id: 'details', type: 'rich-text' },
  { id: 'amount', type: 'number' },
  { id: 'done', type: 'checkbox' },
  { id: 'due', type: 'date' },
  { id: 'status', type: 'select', options: ['Open', 'Closed'] },
  { id: 'tags', type: 'multi-select', options: ['Red', 'Blue'] },
  { id: 'added', type: 'created-time' },
].map(item => ({ ...item, name: item.id }));

async function setup(t, cloud = false) {
  const hits = [];
  const requests = [];
  const priorities = [];
  const state$ = new BehaviorSubject({
    completed: true,
    indexing: 0,
    total: 3,
  });
  const indexer = {
    state$,
    docTitles$: new BehaviorSubject({}),
    addPriority: () => () => {},
    async waitForDocCompletedWithPriority(id) {
      priorities.push(id);
    },
    search$(table, query, options) {
      requests.push({ table, query, options });
      const { skip, limit } = options.pagination;
      const all = hits.filter(hit => matches(hit.fields, query));
      return of({
        nodes: all.slice(skip, skip + limit),
        pagination: { hasMore: skip + limit < all.length },
      });
    },
  };
  const page = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    manifest: {
      sdkVersion: '1.1.0',
      capabilities: ['notes.read', 'workspace.write'],
    },
    engine: { indexer },
  });
  const { ctx, ws, workspace, server, host } = page;
  const visible = new Set();
  server.catalog = ({ only }, audience) => ({
    ...audience,
    hasMore: false,
    ids: only.filter(id => visible.has(id)).toSorted(),
  });
  const api = ctx.databaseDiscovery;
  async function create(title, records = rows) {
    const docId = await ctx.docs.create(ws, {
      title: 'Note ' + title,
      blocks: [
        {
          flavour: 'affine:database',
          props: {
            title,
            columns,
            rows: records,
            views: [
              { type: 'table', name: 'Today' },
              { type: 'kanban', name: 'Board', groupBy: 'status' },
            ],
          },
        },
      ],
    });
    visible.add(docId);
    const doc = await ctx.docs.get(ws, docId);
    t.after(() => doc.dispose());
    const blockId = doc
      .blocks()
      .find(block => block.flavour === 'affine:database').id;
    const db = doc.database(blockId);
    const body = workspace.docCollection.docs.get(docId).spaceDoc;
    const blocks = body.getMap('blocks');
    const block = blocks.get(blockId);
    const hit = {
      fields: {
        docId,
        blockId,
        flavour: 'affine:database',
        content: 'stale index title',
        additional: 'PRIVATE',
      },
    };
    hits.push(hit);
    return {
      docId,
      blockId,
      body,
      blocks,
      block,
      db,
      doc,
      hit,
      schema: opts => api.schema(ws, docId, blockId, opts),
      query: opts => api.queryRows(ws, docId, blockId, opts),
    };
  }
  const grant = (name, value) =>
    host.grants.set(host.entries.get(plugin), [name], value);
  return {
    ...page,
    api,
    create,
    grant,
    visible,
    indexer,
    hits,
    requests,
    state$,
    priorities,
    find: opts => api.find(ws, opts),
  };
}

test('discovery resolves only authorized indexed candidates, fresh labels and live anchors', async t => {
  const { ctx, ws, host, create, visible, hits, find, requests } = await setup(
    t,
    true
  );
  assert.equal(ctx.env.supports('database-discovery'), true);
  const a = await create('Tasks');
  const secret = await create('Private');
  const b = await create('دوم');
  visible.delete(secret.docId);
  const unrelated = await ctx.docs.create(ws, { title: 'Unindexed' });
  visible.add(unrelated);
  hits.splice(1, 0, a.hit, {
    fields: { docId: a.docId, blockId: 'old', flavour: 'affine:database' },
  });
  a.doc.transact(() => a.db.setTitle('Latest'));
  const binds = t.mock.method(host.binding, 'bindDocument');
  const first = await find({ limit: 1 });
  assert.equal(first.complete, false);
  assert.deepEqual(first.items, [
    {
      docId: a.docId,
      blockId: a.blockId,
      title: 'Latest',
      docTitle: 'Note Tasks',
    },
  ]);
  assert.ok(first.cursor);
  const rest = await find({ cursor: first.cursor });
  assert.deepEqual(
    rest.items.map(item => item.blockId),
    [b.blockId]
  );
  assert.equal(rest.cursor, undefined);
  assert.ok(
    requests.every(
      ({ table, query, options }) =>
        table === 'block' &&
        query.queries[0].match === 'affine:database' &&
        options.prefer === 'local' &&
        options.pagination.limit <= 64
    )
  );
  assert.deepEqual(requests[0].options.fields, ['docId', 'blockId', 'flavour']);
  assert.ok(
    binds.mock.calls.every(({ arguments: args }) =>
      [a.docId, b.docId].includes(args[1])
    )
  );
  assert.deepEqual((await find({ docId: b.docId })).items, rest.items);
  await assert.rejects(find({ docId: a.docId, cursor: first.cursor }), stale);
  await assert.rejects(secret.schema(), denied);
  await assert.rejects(secret.query(), denied);
});

test('missing or stale entries cannot leak names, totals or continuation to a denied database', async t => {
  const { create, visible, find, hits } = await setup(t, true);
  const one = await create('Visible');
  const other = await create('Secret');
  const first = await find({ limit: 1 });
  const current = await find({ limit: 1 });
  visible.delete(other.docId);
  assert.deepEqual(await find({ limit: 1 }), {
    items: [
      {
        docId: one.docId,
        blockId: one.blockId,
        title: 'Visible',
        docTitle: 'Note Visible',
      },
    ],
    complete: true,
  });
  await assert.rejects(find({ cursor: first.cursor }), stale);
  visible.add(other.docId);
  hits.reverse();
  await assert.rejects(find({ cursor: current.cursor }), stale);
  one.blocks.delete(one.blockId);
  await assert.rejects(one.schema(), missing);
  assert.deepEqual(
    (await find()).items.map(item => item.docId),
    [other.docId]
  );
});

test('live schema and projected rows keep option IDs, native values and no opaque configuration', async t => {
  const { create } = await setup(t);
  const db = await create('Columns');
  const schema = await db.schema();
  assert.equal(schema.title, 'Columns');
  assert.equal(schema.blockId, db.blockId);
  assert.deepEqual(
    schema.views.map(view => view.type),
    ['table', 'kanban']
  );
  const field = id => schema.columns.find(column => column.id === id);
  assert.equal(field('title').projection, 'text');
  assert.equal(field('details').projection, 'text');
  assert.equal(field('amount').projection, 'value');
  assert.equal('data' in field('amount'), false);
  assert.deepEqual(
    field('status').options.map(opt => opt.name),
    ['Open', 'Closed']
  );
  const columnIds = schema.columns.map(field => field.id);
  const values = await db.query({ columnIds });
  const original = db.db.rows();
  assert.deepEqual(
    values.items.map(row => row.rowId),
    original.map(row => row.id)
  );
  for (const [index, row] of values.items.entries()) {
    for (const id of columnIds)
      assert.deepEqual(row.values[id], db.db.cellInfo(row.rowId, id).value);
    assert.equal(row.values.title, rows[index].title);
  }
  const unfiltered = await db.query();
  assert.deepEqual(unfiltered.items[0].values, { title: 'First' });
  for (const mode of ['any', 'all'])
    assert.deepEqual(
      await db.query({ filter: { mode, conditions: [] } }),
      unfiltered
    );
  assert.equal(values.items[0].values.status, field('status').options[0].id);
  assert.equal(values.items[0].values.details, 'خانه 🌱');
});

test('bounded row filters use public operators, exact option IDs and grouped conditions', async t => {
  const { create } = await setup(t);
  const db = await create('Filter');
  const schema = await db.schema();
  const ids = id =>
    schema.columns
      .find(column => column.id === id)
      .options.map(option => option.id);
  const [open] = ids('status');
  const [red, blue] = ids('tags');
  const filter = {
    mode: 'all',
    conditions: [
      { columnId: 'details', operator: 'contains', value: 'خانه' },
      { columnId: 'amount', operator: 'greaterOrEqual', value: 3 },
      { columnId: 'status', operator: 'oneOf', value: [open] },
      {
        mode: 'any',
        conditions: [
          { columnId: 'done', operator: 'checked' },
          { columnId: 'tags', operator: 'containsAll', value: [red, blue] },
        ],
      },
    ],
  };
  const page = await db.query({ filter, limit: 1 });
  assert.deepEqual(
    page.items.map(row => row.values.title),
    ['First']
  );
  const next = await db.query({ filter, cursor: page.cursor });
  assert.deepEqual(
    next.items.map(row => row.values.title),
    ['Third']
  );
  assert.equal(next.cursor, undefined);
  const where = (...conditions) =>
    db.query({ filter: { mode: 'all', conditions } });
  assert.deepEqual(
    (
      await where(
        { columnId: 'due', operator: 'before', value: 201 },
        { columnId: 'title', operator: 'startsWith', value: 'sEc' }
      )
    ).items.map(item => item.values.title),
    ['Second']
  );
  await assert.rejects(
    where({ columnId: 'status', operator: 'oneOf', value: ['bad-option'] }),
    missing
  );
  await assert.rejects(
    where({ columnId: 'title', operator: 'equal', value: 0 }),
    invalid
  );
  await assert.rejects(db.query({ columnIds: ['amount', 'amount'] }), invalid);
  await assert.rejects(db.query({ columnIds: ['__proto__'] }), invalid);
  await assert.rejects(db.query({ columnIds: ['gone'] }), missing);
  const cycle = { mode: 'any', conditions: [] };
  cycle.conditions.push(cycle);
  await assert.rejects(db.query({ filter: cycle }), limit);
});

test('query continuation expires on a title edit, changed filters, a different target and grant changes', async t => {
  const { create, grant } = await setup(t);
  const a = await create('First');
  const b = await create('Second');
  const { cursor, items } = await a.query({ limit: 1 });
  assert.ok(cursor);
  await assert.rejects(b.query({ cursor }), stale);
  await assert.rejects(a.query({ cursor, columnIds: ['amount'] }), stale);
  await assert.rejects(
    a.query({ cursor, filter: { mode: 'all', conditions: [] } }),
    stale
  );
  a.doc.transact(() => a.db.setCell(items[0].rowId, 'title', 'Changed'));
  await assert.rejects(a.query({ cursor }), stale);
  const refreshed = await a.query({ limit: 1 });
  assert.equal(refreshed.items[0].values.title, 'Changed');
  grant('notes.read', false);
  await assert.rejects(a.query(), denied);
  grant('notes.read', true);
  await assert.rejects(a.query({ cursor: refreshed.cursor }), stale);
});

test('schema omits member identities, custom data and unsafe fallback values', async t => {
  const { create } = await setup(t);
  const a = await create('Schema');
  const custom = a.block
    .get('prop:columns')
    .toArray()
    .find(item => item.get('id') === 'details');
  const metadata = custom.get('data');
  metadata.set('extension', 'test.custom');
  metadata.set('secret', 'PRIVATE');
  a.block.get('prop:columns').push([
    new Y.Map([
      ['id', 'creator'],
      ['type', 'created-by'],
      ['name', 'Creator'],
    ]),
  ]);
  const schema = await a.schema();
  assert.equal(JSON.stringify(schema).includes('PRIVATE'), false);
  for (const id of ['details', 'creator']) {
    assert.equal(
      schema.columns.find(column => column.id === id).projection,
      'unsupported'
    );
    await assert.rejects(a.query({ columnIds: [id] }), unavailable);
    await assert.rejects(
      a.query({
        filter: {
          mode: 'all',
          conditions: [{ columnId: id, operator: 'empty' }],
        },
      }),
      unavailable
    );
  }
  const first = a.db.rows()[0].id;
  a.block.get('prop:cells').get(first).get('amount').set('value', 'broken');
  await assert.rejects(a.query({ columnIds: ['amount'] }), unavailable);
  assert.deepEqual((await a.query()).items[0].values, { title: 'First' });
});

test('a late allowed-ID response after document revocation cannot release schema, rows or indexed titles', async t => {
  const { create, visible, server, topic, find } = await setup(t, true);
  const a = await create('Sensitive');
  const grants = topic('doc.grants.changed');
  for (const read of [a.schema, a.query, find]) {
    visible.add(a.docId);
    const before = server.catalog;
    let sent = false;
    server.catalog = (input, audience) => {
      const result = before(input, audience);
      if (!sent && grants.observed) {
        sent = true;
        visible.delete(a.docId);
        grants.next({ docId: a.docId });
      }
      return result;
    };
    await assert.rejects(read(), read === find ? stale : denied);
    assert.ok(sent);
    assert.equal(grants.observed, false);
    server.catalog = before;
  }
});

test('read-only members can query but unknown roles, lost workspace rights and stale identities fail closed', async t => {
  const { create, server, grant, find } = await setup(t, true);
  const db = await create('For readers');
  grant('workspace.write', false);
  server.access.role = 'Collaborator';
  assert.equal((await db.query()).items.length, 3);
  assert.equal((await find()).items.length, 1);
  server.access.role = 'Unknown';
  await assert.rejects(db.schema(), denied);
  server.access.role = 'Admin';
  server.access.permissions.Workspace_Sync = false;
  await assert.rejects(find(), denied);
  server.access.permissions.Workspace_Sync = true;
  server.actor = 'other-id';
  await assert.rejects(db.query(), denied);
});

test('a changing workspace, cancellation and extension revocation dispose pending index subscriptions', async t => {
  const { create, indexer, host, find, grant } = await setup(t);
  await create('Waiting');
  const waiting = new Subject();
  indexer.search$ = () => waiting;
  async function interrupt(run) {
    const controller = new AbortController();
    const pending = assert.rejects(find({ signal: controller.signal }));
    for (let i = 0; i < 80 && !waiting.observed; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.ok(waiting.observed);
    run(controller);
    await pending;
    assert.equal(waiting.observed, false);
  }
  await interrupt(controller => controller.abort());
  await interrupt(() => grant('notes.read', false));
  grant('notes.read', true);
  await interrupt(() => host.binding.set(undefined));
});

test('battery-limited discovery prioritizes only authorized notes and never returns cached index metadata', async t => {
  const { create, state$, visible, priorities, indexer, find } = await setup(
    t,
    true
  );
  const allowed = await create('Allowed');
  const other = await create('Private');
  visible.delete(other.docId);
  state$.next({
    completed: false,
    total: 2,
    indexing: 1,
    batterySaveMode: true,
  });
  const result = await find({ docId: allowed.docId });
  assert.equal(result.complete, false);
  assert.deepEqual(priorities, [allowed.docId]);
  assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
  assert.deepEqual((await find({ docId: other.docId })).items, []);
  assert.deepEqual(priorities, [allowed.docId]);
  indexer.search$ = undefined;
  await assert.rejects(find(), unavailable);
  assert.equal((await allowed.schema()).title, 'Allowed');
});

test('sparse row matching yields a bounded continuation and can be cancelled between chunks', async t => {
  const { create } = await setup(t);
  const records = Array.from({ length: 1030 }, (_, i) => ({
    title: 'Entry ' + i,
  }));
  const db = await create('Large', records);
  const filter = {
    mode: 'all',
    conditions: [{ columnId: 'title', operator: 'is', value: 'Entry 1029' }],
  };
  const first = await db.query({ filter });
  assert.deepEqual(first.items, []);
  assert.ok(first.cursor);
  const next = await db.query({ filter, cursor: first.cursor });
  assert.deepEqual(
    next.items.map(row => row.values.title),
    ['Entry 1029']
  );
  assert.equal(next.cursor, undefined);
  const controller = new AbortController();
  const pending = db.query({ filter, signal: controller.signal });
  setTimeout(() => controller.abort(), 0);
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(db.query({ limit: 101 }), invalid);
});

test('revoking the next page anchor at final disclosure rejects the page instead of losing later candidates', async t => {
  const { create, visible, server, topic, find } = await setup(t, true);
  const a = await create('A');
  const b = await create('B');
  const c = await create('C');
  const before = server.catalog;
  server.catalog = (input, audience) => {
    if (topic('doc.grants.changed').observed && input.only.includes(b.docId))
      visible.delete(b.docId);
    return before(input, audience);
  };
  await assert.rejects(find({ limit: 1 }), stale);
  const first = await find({ limit: 1 });
  assert.equal(first.items[0].docId, a.docId);
  assert.ok(first.cursor);
  const rest = await find({ cursor: first.cursor });
  assert.deepEqual(
    rest.items.map(item => item.docId),
    [c.docId]
  );
  assert.equal(rest.cursor, undefined);
});

test('row filters agree with native table and board managers for every supported predicate', async t => {
  const { create, workspace } = await setup(t);
  const a = await create('Predicates', [...rows, { title: 'Blank' }]);
  const { db, doc, blockId, docId } = a;
  const store = workspace.docCollection.docs
    .get(docId)
    .getStore({ id: docId })
    .load();
  const native = new app.DatabaseBlockDataSource(store.getBlock(blockId).model);
  const options = id =>
    db
      .columns()
      .find(column => column.id === id)
      .options.map(option => option.id);
  const [open] = options('status');
  const tags = options('tags');
  const groups = [
    [
      'title',
      ['is', 'isNot', 'contains', 'doesNotContain', 'startsWith', 'endsWith'],
      'fIrST',
    ],
    ['details', ['empty', 'notEmpty']],
    ['details', ['contains'], 'خانه'],
    [
      'amount',
      [
        'equal',
        'notEqual',
        'greaterThan',
        'lessThan',
        'greaterOrEqual',
        'lessOrEqual',
      ],
      5,
    ],
    ['due', ['before', 'after'], 200],
    ['due', ['before', 'after'], { daysFromToday: 0 }],
    ['status', ['oneOf', 'notOneOf'], [open]],
    [
      'tags',
      ['containsAny', 'containsNone', 'containsAll', 'missingAny'],
      tags,
    ],
    ['done', ['checked', 'unchecked']],
  ];
  const filters = groups.flatMap(([columnId, operators, value]) =>
    operators.map(operator => ({
      mode: 'all',
      conditions: [{ columnId, operator, value }],
    }))
  );
  filters.push(
    { mode: 'any', conditions: [] },
    { mode: 'all', conditions: [] }
  );
  for (const tab of db.views()) {
    const view = native.viewManager.viewGet(tab.id);
    for (const filter of filters) {
      doc.transact(() =>
        db.updateView(tab.id, {
          version: db.viewSettings(tab.id).version,
          filter,
        })
      );
      const expected = view.rows$.peek().map(item => item.rowId);
      const actual = await a.query({ filter });
      assert.deepEqual(
        actual.items.map(item => item.rowId),
        expected,
        JSON.stringify({ tab: tab.type, filter })
      );
    }
  }
});
