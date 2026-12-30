import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app } from './documents-fixture.mjs';
import { setupWorkbench } from './workbench-navigation-fixture.mjs';

const first = '2026-03-08T05:00:00Z',
  latest = '2026-03-09T05:00:00Z';
const item = {
  id: 453,
  book_id: 42,
  text: '**Keep** ![literal](https://example.test/no-asset)',
  note: 'این یک یادداشت است',
  created_at: first,
  updated_at: first,
  is_deleted: false,
  is_discard: false,
  readwise_url: 'https://readwise.io/open/453',
};
const book = {
  user_book_id: 42,
  title: 'Readwise review',
  author: 'Example',
  is_deleted: false,
};
const identity = { type: 'readwise', integrationId: 'test-profile' };
const response = (rows, meta = {}) =>
  new Response(
    JSON.stringify({
      results: [{ ...book, ...meta, highlights: rows }],
      nextPageCursor: null,
    })
  );
const parse = (
  data,
  budget = app.reviewBudget(),
  signal = new AbortController().signal
) => app.reviewPage(data, budget, signal);

test('review streams only allowlisted active highlights, preserving numeric IDs and notes', async () => {
  const budget = app.reviewBudget();
  const actual = await parse(
    response(
      [
        { ...item, custom: 'omitted', tags: ['omitted'] },
        { is_discard: true, text: 'omitted' },
        { is_deleted: true },
      ],
      { extra: ['omitted'] }
    ),
    budget
  );
  assert.deepEqual(actual, {
    count: 1,
    nextPageCursor: null,
    results: [{ ...book, highlights: [item] }],
  });
  assert.deepEqual(
    (await parse(response([item], { is_deleted: true }), budget)).results,
    []
  );
  await assert.rejects(
    parse(response([{ ...item, id: String(item.id) }]), budget)
  );
  for (const change of [
    { book_id: 43 },
    { id: '__proto__' },
    { readwise_url: 'https://example.test/' },
    { text: 'x'.repeat(65537) },
    { updated_at: 'not a date' },
  ]) {
    await assert.rejects(parse(response([{ ...item, ...change }])));
  }
});

test('one response, a crawl and a single oversized book have independent bounds', async () => {
  const budget = app.reviewBudget();
  budget.bytes = 24;
  await assert.rejects(parse(response([item]), budget));
  await assert.rejects(
    parse(response(Array.from({ length: 1001 }, () => ({ is_deleted: true }))))
  );
  let stopped = 0;
  const stream = new ReadableStream({
    start(out) {
      out.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
    },
    cancel() {
      stopped++;
    },
  });
  await assert.rejects(parse(new Response(stream)));
  assert.equal(stopped, 1);
  const scope = new AbortController();
  const held = parse(
    new Response(
      new ReadableStream({
        cancel() {
          stopped++;
        },
      })
    ),
    app.reviewBudget(),
    scope.signal
  );
  scope.abort();
  await assert.rejects(held, { name: 'AbortError' });
  assert.equal(stopped, 2);
});

async function native(t) {
  const { workspace, scope } = await setupWorkbench(t);
  const docs = scope.get(app.DocsService),
    refs = scope.get(app.IntegrationRefStore);
  const source = scope.get(app.ReadwiseStore);
  const stop = new AbortController();
  const checks = [],
    applied = [];
  const review = {
    signal: stop.signal,
    active: () => !stop.signal.aborted,
    authorize: async id => {
      checks.push(id);
      return true;
    },
  };
  const flow = (highlights = [item], settings = {}) =>
    app.prepareReadwiseReview({
      docs,
      refs,
      source,
      review,
      highlights,
      settings: {
        tags: ['sample'],
        syncNewHighlights: true,
        updateStrategy: 'append',
        ...settings,
      },
      applyTags: (id, tags) => applied.push([id, tags]),
      integrationId: identity.integrationId,
      books: { 42: book },
    });
  const targets = () => refs.getRefs(identity, true);
  const texts = id =>
    [
      ...workspace.docCollection.docs
        .get(id)
        .spaceDoc.getMap('blocks')
        .values(),
    ].flatMap(block => block.get('prop:text')?.toString() ?? []);
  const commit = (plan, ids = [item.id]) =>
    plan.commit(ids, stop.signal, () => {});
  return {
    docs,
    refs,
    source,
    stop,
    checks,
    applied,
    review,
    flow,
    targets,
    texts,
    commit,
  };
}

test('review commits only selected literal paragraphs and native sync references, skipping repeats and appending updates', async t => {
  const s = await native(t);
  const plan = await s.flow([item, { ...item, id: 456, text: 'unselected' }]);
  assert.equal(plan.targets.get(item.id).action, 'new');
  await s.commit(plan);
  await assert.rejects(s.commit(plan));
  const [ref] = s.targets(),
    id = ref.id;
  assert.equal(s.targets().length, 1);
  assert.deepEqual(ref.refMeta, { highlightId: item.id, updatedAt: first });
  assert.deepEqual(s.texts(id), [item.text, item.note]);
  assert.deepEqual(s.applied, [[id, ['sample']]]);
  const record = s.docs.list.doc$(id).value;
  assert.equal(record.title$.value, book.title);
  const props = record.getProperties();
  assert.equal(props.integrationType, 'readwise');
  assert.equal(props['readwise:author'], book.author);
  assert.equal(props['readwise:readwise_url'], item.readwise_url);
  assert.equal(props['readwise:note'], undefined);
  assert.equal(props['readwise:text'], undefined);
  const unchanged = await s.flow();
  assert.equal(unchanged.targets.get(item.id).action, 'skip');
  await s.commit(unchanged);
  const update = await s.flow([
    { ...item, updated_at: latest, text: 'Addition', note: null },
  ]);
  assert.equal(update.targets.get(item.id).action, 'update');
  assert.equal(update.targets.get(item.id).docId, id);
  await s.commit(update);
  assert.deepEqual(s.texts(id), [item.text, item.note, 'Addition']);
  assert.deepEqual(
    s.targets().map(row => row.refMeta),
    [{ highlightId: item.id, updatedAt: latest }]
  );
  assert.equal(s.checks.at(-1), id);
  await assert.rejects(s.flow([item], { updateStrategy: 'override' }));
});

test('moving an association during final authorization never changes the reviewed action', async t => {
  const s = await native(t);
  const plan = await s.flow();
  const existing = s.docs.createDoc({ title: 'Different destination' }).id;
  s.review.authorize = async () => {
    s.refs.createRef(existing, {
      ...identity,
      refMeta: { highlightId: item.id, updatedAt: first },
    });
    return true;
  };
  await assert.rejects(s.commit(plan));
  assert.equal(s.applied.length, 0);
  assert(!s.texts(existing).includes(item.text));
  assert.equal(s.targets().length, 1);
  s.review.authorize = async () => true;
  const update = await s.flow([{ ...item, updated_at: latest }]);
  s.refs.deleteRef(existing);
  await assert.rejects(s.commit(update));
  assert.equal(s.targets().length, 0);
});

test('aborting a held native append leaves its text, tags and sync reference intact', async t => {
  const s = await native(t);
  await s.commit(await s.flow());
  const [previous] = s.targets();
  const next = await s.flow([
    { ...item, updated_at: latest, text: 'do not append' },
  ]);
  const held = Promise.withResolvers(),
    started = Promise.withResolvers();
  const { doc, release } = s.docs.open(previous.id);
  try {
    doc.waitForSyncReady = () => {
      started.resolve();
      return held.promise;
    };
    const pending = s.commit(next);
    await started.promise;
    s.stop.abort();
    await assert.rejects(pending);
    held.resolve();
    assert.deepEqual(s.targets(), [previous]);
    assert.deepEqual(s.texts(previous.id), [item.text, item.note]);
    assert.equal(s.applied.length, 1);
  } finally {
    held.resolve();
    release();
  }
});

test('revocation while a target is pending does not create even an empty note', async t => {
  const s = await native(t);
  const before = s.docs.list.docsMap$.value.size;
  const held = Promise.withResolvers();
  const plan = await s.flow();
  const started = Promise.withResolvers();
  s.review.authorize = () => {
    started.resolve();
    return held.promise;
  };
  const pending = s.commit(plan);
  await started.promise;
  s.stop.abort();
  held.resolve(true);
  await assert.rejects(pending);
  assert.equal(s.docs.list.docsMap$.value.size, before);
  assert.equal(s.targets().length, 0);
  assert.equal(s.applied.length, 0);
});

test('conflicting titles for a repeated book never change a review destination', async () => {
  const contradictory = {
    ...book,
    title: 'Another book',
    highlights: [{ ...item, id: 999 }],
  };
  const page = { results: [{ ...book, highlights: [item] }, contradictory] };
  await assert.rejects(parse(new Response(JSON.stringify(page))));
  const budget = app.reviewBudget();
  await parse(response([item]), budget);
  await assert.rejects(parse(response([], { title: 'Another book' }), budget));
});

test('preview and publication await the account reference table before classifying a new item', async t => {
  for (const phase of ['preview', 'commit']) {
    const s = await native(t);
    const plan = phase === 'commit' ? await s.flow() : undefined;
    const held = Promise.withResolvers(),
      started = Promise.withResolvers();
    s.source.waitForReview = (tables, signal) => {
      assert(tables.some(id => id.endsWith('$docIntegrationRef')));
      assert(!signal.aborted);
      started.resolve();
      return held.promise;
    };
    const pending = plan ? s.commit(plan) : s.flow();
    await started.promise;
    const existing = s.docs.createDoc({ title: 'Arrived during sync' }).id;
    s.refs.createRef(existing, {
      ...identity,
      refMeta: { highlightId: item.id, updatedAt: first },
    });
    held.resolve();
    if (phase === 'commit') await assert.rejects(pending);
    else assert.equal((await pending).targets.get(item.id).action, 'skip');
    assert.equal(s.targets().length, 1);
    assert.equal(s.applied.length, 0);
    assert(!s.texts(existing).includes(item.text));
  }
});
