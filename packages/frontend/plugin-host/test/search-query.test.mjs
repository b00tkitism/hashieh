import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import graphemer from 'graphemer';

import { loadModule, Y } from './load-module.mjs';

const {
  findReferences,
  IndexedDBDocStorage,
  IndexedDBIndexerStorage,
  IndexedDBIndexerSyncStorage,
  bindNativeDBApis,
  IndexerSyncImpl,
  searchNotes,
  SqliteIndexerStorage,
  watchIndex,
} = await loadModule(
  './search-index.ts',
  {
    BUILD_CONFIG: { enablePlugins: false },
    // The indexer's connection timeout would keep the process alive.
    setTimeout(run, ms, ...args) {
      const timer = setTimeout(run, ms, ...args);
      if (ms > 5000) timer.unref();
      return timer;
    },
  },
  // Bundlers and Node disagree about this module's default export.
  { yjs: Y, graphemer: graphemer.default },
  { target: 'node22', logLevel: 'error' }
);

const link = (pageId, params) => [
  ' ',
  { reference: { type: 'LinkedPage', pageId, ...(params && { params }) } },
];

function yText(...parts) {
  const text = new Y.Text();
  text.applyDelta(
    parts.map(part =>
      typeof part === 'string'
        ? { insert: part }
        : { insert: part[0], attributes: part[1] }
    )
  );
  return text;
}

function note(title, blocks = {}) {
  const doc = new Y.Doc();
  const map = doc.getMap('blocks');
  const add = (id, flavour, props, children = []) => {
    const block = new Y.Map();
    block.set('sys:id', id);
    block.set('sys:flavour', flavour);
    block.set('sys:children', Y.Array.from(children));
    for (const [key, value] of Object.entries(props)) {
      block.set(`prop:${key}`, value);
    }
    map.set(id, block);
  };
  const inside = new Set(Object.values(blocks).flatMap(item => item[2] ?? []));
  add('page', 'affine:page', { title: yText(title) }, ['note']);
  add(
    'note',
    'affine:note',
    {},
    Object.keys(blocks).filter(id => !inside.has(id))
  );
  for (const [id, [flavour, props, children]] of Object.entries(blocks)) {
    add(id, `affine:${flavour}`, props, children);
  }
  return { title, doc };
}
const paragraph = (...parts) => ['paragraph', { text: yText(...parts) }];

let count = 0;
async function library(t, notes, remote) {
  t.mock.method(console, 'log', () => {});
  const options = {
    id: `search-${++count}`,
    flavour: 'local',
    type: 'workspace',
  };
  const docs = new IndexedDBDocStorage(options);
  const local = new IndexedDBIndexerStorage(options);
  const clocks = new IndexedDBIndexerSyncStorage(options);
  const storages = [docs, local, clocks];
  for (const { connection } of storages) {
    connection.connect();
    await connection.waitForConnected();
  }
  const root = new Y.Doc();
  root.getMap('meta').set(
    'pages',
    Object.entries(notes).map(([id, { title }]) => ({ id, title }))
  );
  const push = (docId, doc) =>
    docs.pushDocUpdate({ docId, bin: Y.encodeStateAsUpdate(doc) });
  await push(options.id, root);
  for (const [id, { doc }] of Object.entries(notes)) {
    await push(id, doc);
  }
  const index = new IndexerSyncImpl(
    docs,
    { local, remotes: remote ? { cloud: remote(local) } : {} },
    clocks
  );
  t.after(async () => {
    await index.stop();
    for (const { connection } of storages) connection.disconnect();
  });
  const hidden = new Set();
  const access = {
    visible: id => id in notes && !hidden.has(id),
    title: id => notes[id]?.title,
  };
  const { signal } = new AbortController();
  return {
    index,
    storage: local,
    hidden,
    search: (text, query = {}, mode) =>
      searchNotes(index, access, text, query, query.signal ?? signal, mode),
    references: (query = {}) =>
      findReferences(index, access, query, query.signal ?? signal),
    async ready() {
      index.start();
      await index.waitForCompleted();
    },
  };
}

const marked = item =>
  (item.highlights ?? []).map(({ field, start, end }) =>
    item[field === 'title' ? 'title' : 'blockContent'].slice(start, end)
  );

const attack = '<img src=x onerror=alert(1)>';

test('results are the exact text of a note, with matches as ranges', async t => {
  const { search, ready } = await library(t, {
    title: note(`Orion <b>${attack}</b> &amp;`, {
      p: paragraph('Orion in the text'),
    }),
    block: note('Other', { p: paragraph(`${attack} <b> orion </b> &lt;`) }),
    target: note(`Nebula ${attack} <b>`, {}),
    row: note('Table', {
      db: ['database', { title: yText('Data') }, ['r']],
      r: paragraph(link('target')),
    }),
  });
  await ready();
  const { items, indexing, cursor } = await search('orion');
  assert.equal(indexing, false);
  assert.equal(cursor, undefined);
  const byId = Object.fromEntries(items.map(item => [item.docId, item]));
  assert.equal(byId.title.title, `Orion <b>${attack}</b> &amp;`);
  assert.equal(byId.title.blockId, 'p');
  assert.equal(byId.title.blockContent, 'Orion in the text');
  assert.deepEqual(marked(byId.title), ['Orion', 'Orion']);
  assert.equal(byId.block.title, 'Other');
  assert.equal(byId.block.blockId, 'p');
  assert.equal(byId.block.blockContent, `${attack} <b> orion </b> &lt;`);
  assert.deepEqual(marked(byId.block), ['orion']);

  const linked = (await search('nebula')).items.find(
    ({ docId }) => docId === 'row'
  );
  assert.equal(linked.title, 'Table');
  assert.equal(linked.blockId, 'r');
  assert.equal(linked.blockContent, `Nebula ${attack} <b>`);
  assert.deepEqual(marked(linked), ['Nebula']);
});

test('a long title is complete, and its ranges are where the match is', async t => {
  const title = `${'Some words before it '.repeat(5)}quasar ${'and after '.repeat(9)}`;
  const { search, ready } = await library(t, {
    long: note(title, { p: paragraph(`${'x '.repeat(60)}quasar`) }),
  });
  await ready();
  const [item] = (await search('quasar')).items;
  assert.equal(item.title, title);
  assert.deepEqual(marked(item), ['quasar', 'quasar']);
  assert(item.blockContent.startsWith('...'));
});

test('pages reach every note once, also with filters and hidden notes', async t => {
  const notes = Object.fromEntries(
    Array.from({ length: 120 }, (_, i) => [
      `n${i}`,
      note(`Note ${i}`, { p: paragraph(`comet ${i}`) }),
    ])
  );
  // Rows that link to a matching note come last, unless they match themselves.
  notes.comet = note('Comet');
  for (let i = 0; i < 30; i++) {
    notes[`r${i}`] = note(`Rows ${i}`, {
      db: ['database', { title: yText(i === 7 ? 'comet' : 'Data') }, ['r']],
      r: paragraph(link('comet')),
    });
  }
  const { search, hidden, ready } = await library(t, notes);
  await ready();
  hidden.add('n5');
  hidden.add('r3');
  const expected = Object.keys(notes)
    .filter(id => !hidden.has(id))
    .sort();
  async function every(query) {
    const pages = [];
    let cursor;
    do {
      const page = await search('comet', { ...query, cursor });
      pages.push(page.items.map(({ docId }) => docId));
      ({ cursor } = page);
    } while (cursor);
    return pages;
  }
  const pages = await every({ limit: 25 });
  assert.deepEqual(pages.flat().sort(), expected);
  assert(pages.slice(0, -1).every(page => page.length === 25));
  assert.equal((await search('comet')).items.length, 50);
  assert.deepEqual((await every({ docIds: ['n3', 'r2', 'n5'] })).flat(), [
    'n3',
    'r2',
  ]);
  assert.deepEqual((await every({ flavours: ['affine:page'] })).flat(), [
    'comet',
  ]);
  assert.deepEqual((await every({ flavours: ['affine:database'] })).flat(), [
    'r7',
  ]);
  assert.deepEqual((await search('comet', { docIds: [] })).items, []);
  assert.deepEqual((await search('  ')).items, []);
  for (const query of [{ limit: 0 }, { limit: 201 }, { cursor: 'x' }]) {
    await assert.rejects(search('comet', query), { code: 'invalid' });
  }
});

test('combined search requires a real remote index while ordinary search can fall back to local', async t => {
  const { search, ready, index, storage } = await library(t, {
    device: note('comet'),
  });
  await ready();
  const options = { prefer: 'remote' };
  const ordinary = await search('comet', options);
  assert.deepEqual(
    ordinary.items.map(x => x.docId),
    ['device']
  );
  await assert.rejects(
    search('comet', options, 'direct'),
    /Remote index unavailable/
  );
  const local = await search('comet', { prefer: 'local' }, 'direct');
  assert.deepEqual(local.items, ordinary.items);
  const remote = limited(storage);
  index.setRemotes({ cloud: remote });
  const result = await search('comet', options, 'direct');
  assert.deepEqual(result.items, ordinary.items);
  index.setRemotes({});
  await assert.rejects(
    search('comet', options, 'direct'),
    /Remote index unavailable/
  );
});

// A server refuses larger queries than these.
function limited(local) {
  const check = (query, { pagination: { limit, skip = 0 } }) => {
    const count = ({ query: inner, queries = [] }) =>
      [inner, ...queries]
        .filter(Boolean)
        .reduce((sum, item) => sum + count(item), 1);
    assert(count(query) <= 100, 'search query is too complex');
    assert(limit + skip <= 10_000);
  };
  return {
    connection: { waitForConnected: async () => {} },
    search$(table, query, options) {
      check(query, options);
      return local.search$(table, query, options);
    },
    aggregate$(table, query, field, options) {
      check(query, options);
      return local.aggregate$(table, query, field, options);
    },
  };
}

const linkRows = (...ids) =>
  note('Table', {
    db: ['database', { title: yText('Data') }, ids.map(id => `r${id}`)],
    ...Object.fromEntries(ids.map(id => [`r${id}`, paragraph(link(`t${id}`))])),
  });

/** Follow every cursor. Only the last page may be short. */
async function everyPage(search, options, cursor) {
  const found = [];
  const sizes = [];
  do {
    const page = await search('comet', { ...options, cursor });
    found.push(...page.items.map(({ docId }) => docId));
    sizes.push(page.items.length);
    ({ cursor } = page);
  } while (cursor);
  assert(sizes.slice(0, -1).every(size => size === options.limit));
  return found.sort();
}

test('a server gives the rows for every matching title, once for each note', async t => {
  const count = 90;
  const ids = Array.from({ length: count }, (_, i) => i);
  const notes = Object.fromEntries(
    ids.flatMap(id => [
      [`t${id}`, note(`comet ${id}`)],
      [`row${id}`, linkRows(id)],
    ])
  );
  // These belong to several groups of titles.
  notes.ends = linkRows(0, count - 1);
  notes.all = linkRows(...ids);
  const { search, hidden, ready } = await library(t, notes, limited);
  await ready();
  hidden.add('t1');
  hidden.add('row40');
  const expected = Object.keys(notes)
    .filter(id => !hidden.has(id) && id !== 'row1')
    .sort();
  const options = { prefer: 'remote', limit: 200 };
  assert.deepEqual(await everyPage(search, options), expected);
  // Small pages end within a group and between two.
  assert.deepEqual(
    await everyPage(search, { ...options, limit: 7 }, 'r0.0'),
    expected.filter(id => !id.startsWith('t'))
  );
});

const source = value => ({
  subscribe(observer) {
    observer.next(value);
    return { unsubscribe() {} };
  },
});

// The IndexedDB of these tests needs minutes for so many notes.
function memoryIndex(tables) {
  const list = value => [value ?? []].flat();
  const holds = (row, { type, occur, field, match, query, queries }) => {
    if (type === 'boolean') {
      const check = item => holds(row, item);
      return occur === 'must' ? queries.every(check) : queries.some(check);
    }
    if (type === 'boost') return holds(row, query);
    return list(row[field]).some(value =>
      /^(title|content)$/.test(field) ? value.includes(match) : value === match
    );
  };
  const cut = (items, { skip = 0, limit }) => [
    items.slice(skip, skip + limit),
    { hasMore: items.length > skip + limit },
  ];
  const find = (table, query) =>
    tables[table]
      .filter(row => holds(row, query))
      .map(fields => ({ score: 1, fields }));
  return {
    state$: source({ completed: true, indexing: 0, total: 1 }),
    search$(table, query, options) {
      const [nodes, pagination] = cut(find(table, query), options.pagination);
      return source({ nodes, pagination });
    },
    aggregate$(table, query, field, options) {
      const groups = Map.groupBy(find(table, query), row => row.fields[field]);
      const [buckets, pagination] = cut([...groups], options.pagination);
      return source({
        buckets: buckets.map(([key, rows]) => ({
          key,
          hits: { nodes: cut(rows, options.hits.pagination)[0] },
        })),
        pagination,
      });
    },
  };
}

test('the local index gives the rows for every matching title, once for each note', async () => {
  const count = 1210;
  const doc = [];
  const block = [];
  const row = (docId, id) =>
    block.push({
      docId,
      blockId: `r${id}`,
      flavour: 'affine:paragraph',
      parentFlavour: 'affine:database',
      refDocId: [`t${id}`],
    });
  for (let i = 0; i < count; i++) {
    doc.push({ docId: `t${i}`, title: `comet ${i}` });
    row(`row${i}`, i);
    row('all', i);
  }
  row('ends', 0);
  row('ends', count - 1);
  const index = memoryIndex({ doc, block });
  const access = { visible: () => true, title: () => 'Table' };
  const { signal } = new AbortController();
  const search = (text, options) =>
    searchNotes(index, access, text, options, signal);
  const expected = [...new Set(block.map(({ docId }) => docId))].sort();
  for (const limit of [200, 97]) {
    assert.deepEqual(await everyPage(search, { limit }), expected);
  }
});

/**
 * A server drops notes only after it has cut a page (query_runtime.rs). For
 * groups it leaves the page short. For titles it reads on, at most twice.
 */
function withholding(local, withheld) {
  const server = limited(local);
  const read = found =>
    new Promise((resolve, reject) =>
      found.subscribe({ next: resolve, error: reject, complete() {} })
    );
  const later = promise => ({
    subscribe(observer) {
      promise.then(observer.next, observer.error);
      return { unsubscribe() {} };
    },
  });
  return {
    state$: local.state$,
    search$(table, query, options) {
      const run = async () => {
        let { skip = 0, limit } = options.pagination;
        const nodes = [];
        let page;
        for (let i = 0; i < 3 && limit > nodes.length; i++) {
          const pagination = { skip, limit: limit - nodes.length };
          page = await read(
            server.search$(table, query, { ...options, pagination })
          );
          skip += pagination.limit;
          nodes.push(
            ...page.nodes.filter(({ fields }) => !withheld.has(fields.docId))
          );
          if (!page.pagination.hasMore) break;
        }
        return { nodes, pagination: page.pagination };
      };
      return later(run());
    },
    aggregate$(...args) {
      const run = async () => {
        const { buckets, pagination } = await read(server.aggregate$(...args));
        return {
          buckets: buckets.filter(({ key }) => !withheld.has(key)),
          pagination,
        };
      };
      return later(run());
    },
  };
}

/** Notes with the text, and rows that link to the notes with the title. */
function memoryNotes(texts, titles) {
  const doc = [];
  const block = [];
  for (let i = 0; i < texts; i++) {
    block.push({
      docId: `n${i}`,
      blockId: 'p',
      flavour: 'affine:paragraph',
      content: 'comet',
    });
  }
  for (let i = 0; i < titles; i++) {
    doc.push({ docId: `t${i}`, title: `comet ${i}` });
    for (const docId of [`row${i}`, `next${i - 1}`]) {
      block.push({
        docId,
        blockId: `r${i}`,
        flavour: 'affine:paragraph',
        parentFlavour: 'affine:database',
        refDocId: [`t${i}`],
      });
    }
  }
  return memoryIndex({ doc, block });
}
const everything = { visible: () => true, title: () => 'Note' };

test('notes that a server withholds neither repeat others nor end the results', async () => {
  const withheld = new Set([
    'n1',
    'n2',
    'n4',
    'n49',
    'n119',
    // Whole pages, at the start of the rows too.
    ...Array.from({ length: 25 }, (_, i) => `n${60 + i}`),
    ...Array.from({ length: 12 }, (_, i) => `row${i}`),
    ...Array.from({ length: 12 }, (_, i) => `next${i - 1}`),
    'row30',
    'next50',
    'row89',
    // Titles in each group.
    't3',
    't20',
    't21',
    't45',
    't70',
    't71',
    't95',
  ]);
  const titles = 130;
  const index = withholding(memoryNotes(120, titles), withheld);
  const { signal } = new AbortController();
  const search = (text, options) =>
    searchNotes(index, everything, text, options, signal);
  const expected = new Set();
  for (let i = 0; i < 120; i++) expected.add(`n${i}`);
  for (let i = 0; i < titles; i++) {
    if (!withheld.has(`t${i}`)) expected.add(`row${i}`).add(`next${i - 1}`);
  }
  const visible = [...expected].filter(id => !withheld.has(id)).sort();
  for (const limit of [1, 5, 7, 10, 50, 200]) {
    const found = await everyPage(search, { prefer: 'remote', limit });
    assert.deepEqual(found, visible, `${limit} notes in a page`);
  }
  // A cursor still works when the next page has another size.
  const first = await search('comet', { prefer: 'remote', limit: 48 });
  const rest = await everyPage(
    search,
    { prefer: 'remote', limit: 9 },
    first.cursor
  );
  assert.deepEqual(
    [...first.items.map(({ docId }) => docId), ...rest].sort(),
    visible
  );
});

test('a remote query with many block types and notes stays within the limits', async () => {
  const titles = 60;
  const index = withholding(memoryNotes(60, titles), new Set());
  const { signal } = new AbortController();
  const search = (text, options) =>
    searchNotes(index, everything, text, options, signal);
  const all = [];
  for (let i = 0; i < 60; i++) all.push(`n${i}`);
  for (let i = 0; i < titles; i++) all.push(`row${i}`, `next${i - 1}`);
  const types = Array.from({ length: 81 }, (_, i) =>
    i ? `affine:type-${i}` : 'affine:paragraph'
  );
  for (const count of [1, 14, 15, 26, 80]) {
    // Few enough for the query, and more than it can hold.
    for (const size of [7, 22, 40, 150]) {
      const docIds = all.slice(-size);
      const found = await everyPage(search, {
        prefer: 'remote',
        limit: 50,
        // A repeated type is not another one.
        flavours: [...types.slice(0, count), types[0]],
        docIds,
      });
      assert.deepEqual(found, [...docIds].sort(), `${count} types, ${size}`);
    }
  }
  await assert.rejects(search('comet', { prefer: 'remote', flavours: types }), {
    code: 'invalid',
  });
  const local = await search('comet', { flavours: types });
  assert.equal(local.items.length, 50);
});

test('a server is not asked for results beyond its limit', async () => {
  const index = withholding(memoryNotes(0, 10_050), new Set());
  // Few titles fit into a query with so many types. Rows would take long.
  let asked = 0;
  const search$ = (...args) => {
    asked = args[2].pagination.skip + args[2].pagination.limit;
    return index.search$(...args);
  };
  const aggregate$ = () =>
    source({ buckets: [], pagination: { hasMore: false } });
  const flavours = Array.from({ length: 47 }, (_, i) => `affine:type-${i}`);
  const page = await searchNotes(
    { ...index, search$, aggregate$ },
    everything,
    'comet',
    { prefer: 'remote', flavours },
    new AbortController().signal
  );
  assert.deepEqual(page, { items: [], indexing: false });
  assert.equal(asked, 10_000);
});

test('a query says that notes are still being indexed, and can be cancelled', async t => {
  const { index, search, references, ready } = await library(t, {
    a: note('Pulsar'),
  });
  assert.deepEqual(await search('pulsar'), { items: [], indexing: true });
  assert.deepEqual(await references(), { items: [], complete: false });
  const states = [];
  const stop = watchIndex(index, state => states.push(state.indexing));
  await ready();
  await new Promise(resolve => setTimeout(resolve, 1100));
  stop();
  assert.equal(states.at(-1), false);
  assert.equal((await search('pulsar')).items.length, 1);

  const cancelled = AbortSignal.abort(new Error('typed on'));
  await assert.rejects(search('pulsar', { signal: cancelled }), /typed on/);
  let unsubscribed = 0;
  const controller = new AbortController();
  t.mock.method(index, 'aggregate$', () => ({
    subscribe: () => ({ unsubscribe: () => unsubscribed++ }),
  }));
  const waiting = search('pulsar', { signal: controller.signal });
  setTimeout(() => controller.abort(new Error('typed on')), 20);
  await assert.rejects(waiting, /typed on/);
  assert.equal(unsubscribed, 1);
});

// What the server sends: whole texts, no bucket scores, no empty highlights.
function server(t, rows) {
  const queries = [];
  const count = query =>
    1 +
    [query.query, ...(query.queries ?? [])]
      .filter(Boolean)
      .map(count)
      .reduce((a, b) => a + b, 0);
  return () => {
    const respond = (query, options, value) => {
      queries.push(count(query));
      assert(count(query) <= 100, 'search query is too complex');
      const { limit, skip = 0 } = options.pagination;
      assert(limit + skip <= 10_000);
      return Promise.resolve(value(skip, limit));
    };
    t.after(() => assert(queries.length > 0));
    return {
      connection: { waitForConnected: async () => {} },
      search$: (_table, query, options) =>
        respond(query, options, () => ({
          nodes: [],
          pagination: { hasMore: false },
        })),
      aggregate$: (_table, query, _field, options) =>
        respond(query, options, (skip, limit) => {
          const { before, end } = options.hits.highlights[0];
          const all = rows(text =>
            text.replace(/orion/gi, word => before + word + end)
          );
          return {
            buckets: all.slice(skip, skip + limit),
            pagination: { hasMore: all.length > skip + limit },
          };
        }),
    };
  };
}

test('results from a server have the same form', async t => {
  const notes = Object.fromEntries(
    Array.from({ length: 70 }, (_, i) => [`n${i}`, note(`Note ${i}`)])
  );
  notes.title = note(`Orion ${attack}`);
  const text = `${attack} orion <b> ${'words '.repeat(30)}`;
  const remote = server(t, mark => [
    {
      key: 'title',
      count: 1,
      hits: {
        nodes: [
          {
            fields: { blockId: ['page'], flavour: ['affine:page'] },
            highlights: { content: [mark(`Orion ${attack}`)] },
          },
        ],
      },
    },
    ...Array.from({ length: 70 }, (_, i) => ({
      key: `n${i}`,
      count: 1,
      hits: {
        nodes: [
          {
            fields: { blockId: ['p'], flavour: ['affine:paragraph'] },
            highlights: i ? { content: [mark(text)] } : undefined,
          },
        ],
      },
    })),
  ]);
  const { search, ready } = await library(t, notes, remote);
  await ready();
  const { items, cursor } = await search('orion', { prefer: 'remote' });
  assert.equal(items.length, 50);
  assert.deepEqual(items[0], {
    docId: 'title',
    title: `Orion ${attack}`,
    score: 0,
    highlights: [{ field: 'title', start: 0, end: 5 }],
  });
  assert.deepEqual(items[1], {
    docId: 'n0',
    title: 'Note 0',
    score: 0,
    blockId: 'p',
  });
  assert.equal(items[2].blockContent, text);
  assert.deepEqual(marked(items[2]), ['orion']);
  const rest = await search('orion', { prefer: 'remote', cursor });
  assert.equal(rest.items.length, 21);
  // Longer lists than a server accepts are applied here.
  const docIds = Array.from({ length: 60 }, (_, i) => `n${i + 5}`);
  const chosen = await search('orion', {
    prefer: 'remote',
    docIds,
    limit: 200,
  });
  assert.deepEqual(
    chosen.items.map(({ docId }) => docId),
    docIds
  );
});

test('the index of the native apps gives the same excerpts', async () => {
  const text = `${attack} <b>orion</b>`;
  const start = text.indexOf('orion');
  bindNativeDBApis({});
  const native = new SqliteIndexerStorage({
    id: 'native',
    flavour: 'local',
    type: 'workspace',
  });
  const hit = {
    id: 'a:p',
    score: 2,
    fields: [
      { field: 'blockId', values: ['p'] },
      { field: 'flavour', values: ['affine:paragraph'] },
      { field: 'content', values: ['skipped', text] },
    ],
    highlights: [
      {
        field: 'content',
        values: [{ valueIndex: 1, spans: [{ start, end: start + 5 }] }],
      },
    ],
  };
  Object.defineProperty(native.connection, 'apis', {
    value: {
      indexSearch: async () => ({ total: 0, hits: [] }),
      indexAggregate: async () => ({
        total: 1,
        buckets: [{ key: 'a', count: 1, score: 2, hits: [hit] }],
      }),
    },
  });
  const { signal } = new AbortController();
  const index = {
    state$: {
      subscribe(observer) {
        observer.next({ completed: true, indexing: 0, total: 2 });
        return { unsubscribe() {} };
      },
    },
    search$: (...args) => native.search$(...args),
    aggregate$: (...args) => native.aggregate$(...args),
  };
  const access = { visible: () => true, title: () => 'A' };
  const { items } = await searchNotes(index, access, 'orion', {}, signal);
  assert.equal(items.length, 1);
  assert.equal(items[0].blockContent, text);
  assert.deepEqual(marked(items[0]), ['orion']);
  assert.equal(items[0].blockContent.slice(start, start + 5), 'orion');
});

/** The library of the native apps. The total of its groups counts rows. */
function nativeIndex(tables) {
  const index = memoryIndex(tables);
  const generic = ({ kind, value, clauses = [], ...rest }) => {
    const queries = clauses.map(generic);
    return { ...rest, type: kind, match: value, queries, query: queries[0] };
  };
  const every = { pagination: { limit: Infinity } };
  const read = found => {
    let value;
    found.subscribe({ next: next => (value = next) });
    return value;
  };
  const hit = ({ score, fields }) => ({
    id: `${fields.docId}:${fields.blockId}`,
    score,
    fields: Object.entries(fields).map(([field, value]) => ({
      field,
      values: [value].flat(),
    })),
    highlights: [],
  });
  const search = (table, query) =>
    read(index.search$(table, generic(query), every)).nodes;
  const storage = new SqliteIndexerStorage({
    id: `native-${++count}`,
    flavour: 'local',
    type: 'workspace',
  });
  const calls = [];
  Object.defineProperty(storage.connection, 'apis', {
    value: {
      async indexSearch(table, query, { limit, offset }) {
        const nodes = search(table, query);
        const hits = nodes.slice(offset, offset + limit).map(hit);
        return { total: nodes.length, hits };
      },
      async indexAggregate(table, query, field, limit, offset, hits) {
        const { buckets } = read(
          index.aggregate$(table, generic(query), field, {
            ...every,
            hits: { pagination: { limit: hits.limit } },
          })
        );
        const found = buckets.slice(offset, offset + limit);
        calls.push({ offset, found: found.length });
        return {
          total: search(table, query).length,
          buckets: found.map(({ key, hits }) => ({
            key,
            count: hits.nodes.length,
            score: 1,
            hits: hits.nodes.map(hit),
          })),
        };
      },
    },
  });
  return {
    calls,
    storage,
    state$: index.state$,
    search$: (...args) => storage.search$(...args),
    aggregate$: (...args) => storage.aggregate$(...args),
  };
}

test('the index of the native apps is not read past the last note', async () => {
  bindNativeDBApis({});
  const block = [];
  for (let i = 0; i < 40; i++) {
    for (let row = 0; row < 250; row++) {
      const blockId = `p${row}`;
      const flavour = 'affine:paragraph';
      block.push(
        { docId: `n${i}`, blockId, flavour, content: 'comet' },
        {
          docId: `row${i}`,
          blockId,
          flavour,
          parentFlavour: 'affine:database',
          refDocId: ['t'],
        }
      );
    }
  }
  const doc = [{ docId: 't', title: 'comet' }];
  const index = nativeIndex({ doc, block });
  const { signal } = new AbortController();
  const search = (text, options) =>
    searchNotes(index, everything, text, options, signal);
  const expected = [...new Set(block.map(({ docId }) => docId))].sort();
  for (const [limit, most] of [
    [200, 3],
    [50, 5],
    [20, 8],
    [1, 160],
  ]) {
    index.calls.length = 0;
    assert.deepEqual(await everyPage(search, { limit }), expected);
    const { length } = index.calls;
    assert(length <= most, `${length} calls for pages of ${limit}`);
    const beyond = index.calls.filter(call => call.offset && !call.found);
    assert.deepEqual(beyond, []);
  }

  // Every user of the storage sees where the groups end.
  const query = { type: 'match', field: 'content', match: 'comet' };
  const groups = async (skip, limit) => {
    const { buckets, pagination } = await index.storage.aggregate(
      'block',
      query,
      'docId',
      { pagination: { skip, limit }, hits: { pagination: { limit: 1 } } }
    );
    return [buckets.length, pagination.hasMore];
  };
  assert.deepEqual(await groups(0, 39), [39, true]);
  assert.deepEqual(await groups(0, 40), [40, false]);
  assert.deepEqual(await groups(39, 10), [1, false]);
  assert.deepEqual(await groups(0, Infinity), [40, false]);
  assert.deepEqual(await groups(0, 0xffffffff), [40, false]);
});

test('results that are left out do not cost a request each', async () => {
  const texts = 5000;
  const titles = 30;
  const memory = memoryNotes(texts, titles);
  const { signal } = new AbortController();
  // More than a query for a server can hold, and the last ones it finds.
  const last = Array.from({ length: 50 }, (_, i) => `n${texts - 50 + i}`);
  const rows = Array.from({ length: titles }, (_, i) => `row${i}`);
  const early = Array.from({ length: texts - 50 }, (_, i) => `n${i}`);
  const all = [
    ...early,
    ...last,
    ...rows,
    ...rows.map((_, i) => `next${i - 1}`),
  ];
  const none = new Set();
  for (const [name, options, withheld, visible, expected] of [
    ['a list', { docIds: [...last, ...rows] }, none, () => true, null],
    ['the server', {}, new Set(early), () => true, all.slice(early.length)],
    ['this device', {}, none, id => !early.includes(id), null],
  ]) {
    const index = withholding(memory, withheld);
    let requests = 0;
    const counted = {
      ...index,
      aggregate$(...args) {
        requests++;
        return index.aggregate$(...args);
      },
    };
    const access = { ...everything, visible };
    const search = (text, more) =>
      searchNotes(counted, access, text, { ...more, ...options }, signal);
    const remote = { prefer: 'remote' };
    const first = await search('comet', { ...remote, limit: 1 });
    assert.deepEqual(
      first.items.map(({ docId }) => docId),
      [last[0]]
    );
    assert(requests <= 30, `${requests} requests for one note after ${name}`);
    const wanted = expected ?? options.docIds ?? all.slice(early.length);
    // The rest of a page that was read for more notes than it returned.
    for (const limit of [1, 7]) {
      requests = 0;
      const found = await everyPage(search, { ...remote, limit }, first.cursor);
      assert.deepEqual(found, wanted.filter(id => id !== last[0]).sort());
      assert(requests < 1000, `${requests} requests, ${name}, ${limit}`);
    }
  }
});

/** Every reference in the documents themselves, read without the index. */
function scan(notes) {
  const found = new Set();
  const add = (docId, blockId, kind, pageId, params) => {
    if (typeof pageId !== 'string' || !(pageId in notes)) return;
    for (const target of params?.blockIds?.length
      ? params.blockIds
      : [undefined]) {
      found.add([docId, blockId, pageId, target, kind].join('|'));
    }
  };
  for (const [docId, { doc }] of Object.entries(notes)) {
    for (const [blockId, block] of doc.getMap('blocks')) {
      const kind = {
        'affine:database': 'cell',
        'affine:table': 'cell',
        'affine:embed-linked-doc': 'card',
        'affine:embed-synced-doc': 'embed',
      }[block.get('sys:flavour')];
      add(
        docId,
        blockId,
        kind,
        block.get('prop:pageId'),
        block.get('prop:params')
      );
      const visit = value => {
        if (value instanceof Y.Text) {
          for (const { attributes } of value.toDelta()) {
            const { pageId, params } = attributes?.reference ?? {};
            add(docId, blockId, kind ?? 'link', pageId, params);
          }
        } else if (value instanceof Y.Map) {
          value.forEach(visit);
        }
      };
      block.forEach((value, key) => key !== 'prop:title' && visit(value));
    }
  }
  return [...found].sort();
}

test('references equal a scan of every note, in pages and by direction', async t => {
  const cells = new Y.Map([
    [
      'r1',
      new Y.Map([
        ['text', new Y.Map([['value', yText('see', link('b'), link('c'))]])],
        ['number', new Y.Map([['value', 4]])],
      ]),
    ],
    ['r2', new Y.Map([['text', new Y.Map([['value', yText(link('b'))]])]])],
  ]);
  const notes = {
    a: note('A', {
      twice: paragraph(link('b'), 'and', link('b'), link('c')),
      block: paragraph(link('b', { mode: 'page', blockIds: ['x', 'y'] })),
      self: paragraph(link('a')),
      card: ['embed-linked-doc', { pageId: 'b' }],
      synced: [
        'embed-synced-doc',
        { pageId: 'c', params: { blockIds: ['x'] } },
      ],
      db: [
        'database',
        {
          title: yText('Data'),
          cells,
          columns: Y.Array.from([
            new Y.Map([
              ['id', 'text'],
              ['type', 'rich-text'],
            ]),
            new Y.Map([
              ['id', 'number'],
              ['type', 'number'],
            ]),
          ]),
        },
        ['r1', 'r2'],
      ],
      r1: paragraph(link('c')),
      r2: paragraph('no link'),
      table: ['table', { 'cells.r:c.text': yText(link('b')) }],
      // None of these leads to a note.
      gone: paragraph(link('deleted')),
      empty: paragraph(link('')),
      number: ['embed-linked-doc', { pageId: 7 }],
      address: paragraph(['b', { link: 'https://x.test/workspace/w/b' }]),
    }),
    b: note('B', { back: paragraph(link('a')) }),
    c: note('C'),
  };
  for (let i = 0; i < 40; i++) {
    notes[`n${i}`] = note(`N${i}`, {
      p: paragraph(link('b'), link(`n${(i + 1) % 40}`)),
    });
  }
  const { references, hidden, ready } = await library(t, notes);
  await ready();
  const expected = scan(notes);
  assert(expected.length > 80);
  const text = ({ docId, blockId, targetDocId, targetBlockId, kind }) =>
    [docId, blockId, targetDocId, targetBlockId, kind].join('|');
  async function every(query = {}) {
    const items = [];
    let cursor;
    do {
      const page = await references({ ...query, cursor });
      assert.equal(page.complete, true);
      items.push(...page.items.map(text));
      ({ cursor } = page);
    } while (cursor);
    return items.sort();
  }
  assert.deepEqual(await every(), expected);
  assert.deepEqual(await every({ limit: 1 }), expected);
  assert.deepEqual(await every({ limit: 7 }), expected);
  const part = (at, value) =>
    expected.filter(item => item.split('|')[at] === value);
  assert.deepEqual(await every({ from: 'a' }), part(0, 'a'));
  assert.deepEqual(await every({ to: 'b' }), part(2, 'b'));
  assert.deepEqual(await every({ to: 'b', blockId: 'x' }), [
    'a|block|b|x|link',
  ]);
  assert.deepEqual(await every({ from: 'a', to: 'a' }), ['a|self|a||link']);
  await assert.rejects(references({ blockId: 'x' }), { code: 'invalid' });
  await assert.rejects(references({ cursor: '1' }), { code: 'invalid' });

  hidden.add('b');
  assert.deepEqual(
    await every(),
    expected.filter(item => !/^b\||\|b\|/.test(item))
  );
  hidden.clear();
});

test('damaged rows of the index are skipped', async () => {
  const node = {
    docId: 'a',
    blockId: 'p',
    flavour: 'affine:paragraph',
    ref: [
      '{broken',
      'null',
      '7',
      '{"docId":""}',
      '{"docId":"b","blockIds":[3]}',
    ],
  };
  const index = {
    state$: source({
      completed: false,
      indexing: 0,
      total: 3,
      errorMessage: 'one note is damaged',
    }),
    search$: () =>
      source({
        nodes: [{ fields: { ...node, ref: '' } }, { fields: node }],
        pagination: { hasMore: false },
      }),
  };
  const access = { visible: () => true, title: () => undefined };
  const { signal } = new AbortController();
  assert.deepEqual(await findReferences(index, access, {}, signal), {
    items: [{ docId: 'a', blockId: 'p', targetDocId: 'b', kind: 'link' }],
    complete: false,
  });
});
