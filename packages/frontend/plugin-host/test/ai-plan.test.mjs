import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app, openWorkspace } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { until } from './until.mjs';

const { prepareAIEdit } = app;
const { setTimeout: wait } = await import('node:timers/promises');

const text = (value, props) => ({
  flavour: 'affine:paragraph',
  text: value,
  props,
});

/** Notes that are not on screen, and a plugin that asks for reviews. */
async function setup(t, inits, options = {}) {
  const reviews = [];
  const first = await openWorkspace(t);
  const ids = [];
  for (const init of inits) {
    ids.push(await first.ctx.docs.create(first.ws, init));
  }
  await first.engine.waitForUpdated();
  const page = await openWorkspace(t, {
    name: first.ws.id,
    ...options,
    hostOptions: {
      aiEdits: () => assert.fail('No tool is used'),
      aiReview: (state, preview, controls) => {
        const review = { state, preview, controls, closed: 0 };
        reviews.push(review);
        return {
          dispose() {
            review.closed++;
          },
        };
      },
    },
  });
  await until(() => ids.every(id => page.ctx.docs.list(page.ws).includes(id)));
  const { ctx, ws } = page;
  const read = async id => {
    const blocks = await ctx.docs.readBlocks(ws, id);
    const byId = new Map(blocks.map(block => [block.id, block]));
    const note = blocks.find(({ flavour }) => flavour === 'affine:note');
    return note.children.map(child => byId.get(child));
  };
  return {
    ...page,
    ids,
    reviews,
    read,
    lines: async id => (await read(id)).map(block => block.text),
    /** Start a review and wait for its dialog. */
    async ask(plan, options) {
      const count = reviews.length;
      const answer = ctx.ai.review(plan, options);
      let ended = false;
      const end = () => (ended = true);
      answer.then(end, end);
      await until(() => ended || reviews.length > count);
      if (reviews.length === count) {
        // If it is refused, that is what the test should say.
        await answer;
      }
      return { answer, review: reviews.at(-1) };
    },
  };
}

const replace = (block, expected, replacement) => ({
  type: 'text.replace',
  blockId: block.id,
  start: block.text.indexOf(expected),
  expected,
  replacement,
});

test('a plugin can ask for a review of changes in several closed notes, with one Undo', async t => {
  const page = await setup(t, [
    { title: 'First', blocks: [text('call Ann'), text('old')] },
    { title: 'Second', blocks: [text('call Bob')] },
  ]);
  const { ctx, ids, ws } = page;
  const about = async id => {
    const [{ title, favorite }] = await ctx.docs.meta(ws, [id]);
    return [title, favorite];
  };
  const [[ann, old], [bob]] = await Promise.all(ids.map(page.read));
  const { answer, review } = await page.ask({
    summary: 'Tidy both notes',
    documents: [
      {
        docId: ids[0],
        operations: [
          replace(ann, 'Ann', 'Anna'),
          {
            type: 'block.insert',
            at: { after: ann.id },
            blocks: [text('new', { type: 'h2' })],
          },
          { type: 'block.delete', blockId: old.id, expected: { text: 'old' } },
          {
            type: 'doc.meta',
            expected: { title: 'First' },
            patch: { title: 'People', favorite: true },
          },
        ],
      },
      { docId: ids[1], operations: [replace(bob, 'Bob', 'Bill')] },
    ],
  });
  assert.equal(review.preview.document, undefined);
  assert.deepEqual(
    review.preview.documents.map(({ document }) => document.title),
    ['First', 'Second']
  );
  const [{ changes }] = review.preview.documents;
  assert.deepEqual(
    changes.map(({ type }) => type),
    [undefined, 'block.insert', 'block.delete', 'doc.meta', 'doc.meta']
  );
  // Nothing is written until the user agrees.
  assert.deepEqual(await page.lines(ids[0]), ['call Ann', 'old']);
  page.take();

  await review.controls.confirm();
  const result = await answer;
  assert.equal(result.status, 'applied');
  assert.deepEqual(
    result.results,
    ids.map(docId => ({ docId, status: 'applied' }))
  );
  assert.deepEqual(await page.lines(ids[0]), ['call Anna', 'new']);
  assert.deepEqual(await page.lines(ids[1]), ['call Bill']);
  assert.deepEqual(await about(ids[0]), ['People', true]);
  await until(() => page.events.length);
  assert(page.events.every(({ source }) => source !== 'plugin'));

  await result.undo();
  assert.deepEqual(await page.lines(ids[0]), ['call Ann', 'old']);
  assert.deepEqual(await page.lines(ids[1]), ['call Bob']);
  assert.deepEqual(await about(ids[0]), ['First', false]);
  // A second time changes nothing more.
  await result.undo();
  assert.deepEqual(await page.lines(ids[0]), ['call Ann', 'old']);
  const again = await openWorkspace(t, { name: ws.id });
  const saved = await again.ctx.docs.readBlocks(ws, ids[1]);
  assert(saved.some(block => block.text === 'call Bob'));
});

test('one note that changed stops the changes of all', async t => {
  const page = await setup(t, [
    { title: 'First', blocks: [text('one')] },
    { title: 'Second', blocks: [text('two')] },
  ]);
  const { ctx, ids, ws } = page;
  const [[one], [two]] = await Promise.all(ids.map(page.read));
  const plan = {
    summary: 'Both',
    documents: [
      { docId: ids[0], operations: [replace(one, 'one', '1')] },
      { docId: ids[1], operations: [replace(two, 'two', '2')] },
    ],
  };
  const { answer, review } = await page.ask(plan);
  await ctx.docs.edit(ws, ids[1], doc => doc.setText(two.id, 'too'));
  await review.controls.confirm();
  const result = await answer;
  assert.equal(result.status, 'stale');
  assert.deepEqual(result.results, [
    { docId: ids[0], status: 'unchanged' },
    { docId: ids[1], status: 'stale' },
  ]);
  assert.equal(result.undo, undefined);
  assert.deepEqual(await page.lines(ids[0]), ['one']);
  // A plan that is already out of date asks nothing at all.
  const count = page.reviews.length;
  const late = await ctx.ai.review(plan);
  assert.equal(late.status, 'stale');
  assert.equal(late.results[1].status, 'stale');
  assert.equal(page.reviews.length, count);
});

test('a note that changes while the dialog is open is named without an Apply', async t => {
  const page = await setup(t, [
    { title: 'First', blocks: [text('one')] },
    { title: 'Second', blocks: [text('two')] },
  ]);
  const { ctx, ids, ws } = page;
  const [[one], [two]] = await Promise.all(ids.map(page.read));
  const { answer } = await page.ask({
    summary: 'Both',
    documents: [
      { docId: ids[0], operations: [replace(one, 'one', '1')] },
      { docId: ids[1], operations: [replace(two, 'two', '2')] },
    ],
  });
  await ctx.docs.edit(ws, ids[1], doc => doc.setText(two.id, 'too'));
  assert.deepEqual(await answer, {
    status: 'stale',
    results: [
      { docId: ids[0], status: 'unchanged' },
      { docId: ids[1], status: 'stale' },
    ],
    code: 'conflict',
  });
});

test('losing the right to change the second note is reported for that note', async t => {
  const page = await setup(t, [
    { title: 'First', blocks: [text('one')] },
    { title: 'Second', blocks: [text('two')] },
  ]);
  const { ids, host } = page;
  const [[one], [two]] = await Promise.all(ids.map(page.read));
  const { answer, review } = await page.ask({
    summary: 'Both',
    documents: [
      { docId: ids[0], operations: [replace(one, 'one', '1')] },
      { docId: ids[1], operations: [replace(two, 'two', '2')] },
    ],
  });
  host.binding.docPermission = async (_, id) => () => id !== ids[1];
  await review.controls.confirm();
  const result = await answer;
  assert.equal(result.status, 'stale');
  assert.deepEqual(result.results, [
    { docId: ids[0], status: 'unchanged' },
    { docId: ids[1], status: 'denied' },
  ]);
  assert.deepEqual(await page.lines(ids[0]), ['one']);
});

test('reviewing native callout and equation properties keeps the displayed snapshot until confirmation', async t => {
  const page = await setup(t, [
    {
      title: 'Math',
      blocks: [
        {
          flavour: 'affine:callout',
          text: 'Question',
          props: { backgroundColorName: 'blue' },
        },
        { flavour: 'affine:latex', props: { latex: 'a+b' } },
      ],
    },
  ]);
  const {
    ctx,
    ids: [docId],
    ws,
  } = page;
  const [box, equation] = await page.read(docId);
  const plan = {
    summary: 'Edit the question',
    documents: [
      {
        docId,
        operations: [
          {
            type: 'block.update',
            blockId: box.id,
            expected: { props: { backgroundColorName: 'blue' } },
            patch: { backgroundColorName: 'green' },
          },
          {
            type: 'block.update',
            blockId: equation.id,
            expected: { props: { latex: 'a+b' } },
            patch: { latex: 'a-b' },
          },
        ],
      },
    ],
  };
  const { answer, review } = await page.ask(plan);
  await review.controls.confirm();
  const result = await answer;
  assert.equal(result.status, 'applied');
  const [first, second] = await page.read(docId);
  assert.equal(first.props.backgroundColorName, 'green');
  assert.equal(second.props.latex, 'a-b');
  await result.undo();
  const stale = await page.ask(plan);
  await ctx.docs.edit(ws, docId, doc =>
    doc.updateBlock(equation.id, { latex: 'a=b' }, equation)
  );
  await stale.review.controls.confirm();
  assert.equal((await stale.answer).status, 'stale');
  const [current, final] = await page.read(docId);
  assert.equal(current.props.backgroundColorName, 'blue');
  assert.equal(final.props.latex, 'a=b');
});

test('each kind of operation is checked before anything is shown or written', async t => {
  const page = await setup(t, [
    { title: 'Note', blocks: [text('one'), text('two')] },
  ]);
  const { ctx, ids } = page;
  const [docId] = ids;
  const [one, two] = await page.read(docId);
  const good = replace(one, 'one', '1');
  const cases = [
    [{ ...good, blockId: 'missing' }, 'invalid_request'],
    [
      { type: 'block.insert', blocks: [{ flavour: 'affine:no' }] },
      'invalid_request',
    ],
    [
      { type: 'block.insert', at: { after: 'missing' }, blocks: [text('x')] },
      'invalid_request',
    ],
    [
      {
        type: 'block.update',
        blockId: two.id,
        expected: { text: 'two' },
        patch: { type: 7 },
      },
      'invalid_request',
    ],
    [
      { type: 'block.delete', blockId: 'missing', expected: { text: '' } },
      'invalid_request',
    ],
    [
      { type: 'block.delete', blockId: two.id, expected: {} },
      'invalid_request',
    ],
    [
      {
        type: 'block.move',
        blockId: two.id,
        expected: { text: 'two' },
        to: { parent: two.id },
      },
      'invalid_request',
    ],
    [
      { type: 'doc.meta', expected: {}, patch: { nothing: 1 } },
      'invalid_request',
    ],
  ];
  for (const [operation, code] of cases) {
    await assert.rejects(
      ctx.ai.review({
        summary: 'Mixed',
        documents: [{ docId, operations: [good, operation] }],
      }),
      { name: 'AIError', code },
      JSON.stringify(operation)
    );
  }
  assert.equal(page.reviews.length, 0);
  assert.deepEqual(await page.lines(docId), ['one', 'two']);
});

test('blocks can be updated and moved, and only what they need has to stay', async t => {
  const page = await setup(t, [
    { title: 'Note', blocks: [text('one'), text('two'), text('three')] },
  ]);
  const { ctx, ids, ws } = page;
  const [docId] = ids;
  const [one, two, three] = await page.read(docId);
  const { answer, review } = await page.ask({
    summary: 'Order',
    documents: [
      {
        docId,
        operations: [
          {
            type: 'block.update',
            blockId: two.id,
            expected: { props: { type: 'text' } },
            patch: { type: 'h1' },
          },
          {
            type: 'block.move',
            blockId: three.id,
            expected: { text: 'three' },
            to: { before: one.id },
          },
        ],
      },
    ],
  });
  // The text of the first one is not part of the plan.
  await ctx.docs.edit(ws, docId, doc => doc.setText(one.id, 'ONE'));
  await review.controls.confirm();
  const { status, undo } = await answer;
  assert.equal(status, 'applied');
  const blocks = await page.read(docId);
  assert.deepEqual(
    blocks.map(block => [block.text, block.props.type]),
    [
      ['three', 'text'],
      ['ONE', 'text'],
      ['two', 'h1'],
    ]
  );
  await undo();
  assert.deepEqual(await page.lines(docId), ['ONE', 'two', 'three']);
});

test('Undo refuses after someone changed what was applied, and then changes no note', async t => {
  const page = await setup(t, [
    { title: 'First', blocks: [text('one')] },
    { title: 'Second', blocks: [text('two')] },
  ]);
  const { ctx, ids, ws } = page;
  const [[one], [two]] = await Promise.all(ids.map(page.read));
  const { answer, review } = await page.ask({
    summary: 'Both',
    documents: [
      { docId: ids[0], operations: [replace(one, 'one', '1')] },
      { docId: ids[1], operations: [replace(two, 'two', '2')] },
    ],
  });
  await review.controls.confirm();
  const { undo } = await answer;
  const shown = [];
  review.controls.subscribe(state => shown.push(state));
  assert.equal(review.controls.canUndo(), true);
  await ctx.docs.edit(ws, ids[1], doc =>
    doc.setText(two.id, '2, edited by a peer')
  );
  assert.equal(review.controls.canUndo(), false);
  await assert.rejects(undo(), { name: 'AIError', code: 'conflict' });
  await review.controls.undo();
  assert.equal(shown.at(-1).status, 'applied');
  assert.equal(shown.at(-1).notice, 'undo-failed');
  assert.deepEqual(await page.lines(ids[0]), ['1']);
  assert.deepEqual(await page.lines(ids[1]), ['2, edited by a peer']);
});

test('an action of the plugin runs once, and only after the user agreed', async t => {
  const page = await setup(t, []);
  let runs = 0;
  let received;
  const action = {
    details: [{ label: 'Due', value: 'Tomorrow, 09:00' }],
    async confirm(options) {
      runs++;
      received = options;
      await wait(10);
    },
  };
  const { answer, review } = await page.ask({ summary: 'Remind me', action });
  assert.deepEqual(review.preview.details, action.details);
  await assert.rejects(page.ctx.ai.review({ summary: 'Another', action }), {
    code: 'busy',
  });
  assert.equal(runs, 0);
  await Promise.all([review.controls.confirm(), review.controls.confirm()]);
  await review.controls.confirm();
  assert.deepEqual(await answer, {
    status: 'applied',
    results: [],
    action: 'applied',
  });
  assert.equal(runs, 1);
  assert(received.signal instanceof AbortSignal);

  const second = await page.ask({ summary: 'Again', action });
  second.review.controls.reject();
  assert.equal((await second.answer).status, 'rejected');
  assert.equal(runs, 1);
});

test('an action that fails after the notes were changed says what is done', async t => {
  const page = await setup(t, [{ title: 'Note', blocks: [text('one')] }]);
  const [docId] = page.ids;
  const [one] = await page.read(docId);
  const { answer, review } = await page.ask({
    summary: 'Change and send',
    documents: [{ docId, operations: [replace(one, 'one', '1')] }],
    action: {
      details: [{ label: 'Send to', value: 'example.com' }],
      confirm() {
        throw new Error('private detail');
      },
    },
  });
  await review.controls.confirm();
  const result = await answer;
  assert.equal(result.status, 'failed');
  assert.equal(result.action, 'failed');
  assert.deepEqual(result.results, [{ docId, status: 'applied' }]);
  assert(!JSON.stringify(result).includes('private'));
  await result.undo();
  assert.deepEqual(await page.lines(docId), ['one']);
});

test('after an action that fails, the dialog says what is done and still offers Undo', async t => {
  const page = await setup(t, [{ title: 'Note', blocks: [text('one')] }]);
  const [docId] = page.ids;
  const [one] = await page.read(docId);
  const { answer, review } = await page.ask({
    summary: 'Change and send',
    documents: [{ docId, operations: [replace(one, 'one', '1')] }],
    action: {
      details: [{ label: 'Send to', value: 'example.com' }],
      confirm: () => Promise.reject(new Error('No connection')),
    },
  });
  const shown = [];
  review.controls.subscribe(state => shown.push(state));
  await review.controls.confirm();
  assert.equal((await answer).action, 'failed');
  assert.deepEqual(await page.lines(docId), ['1']);
  assert.equal(shown.at(-1).status, 'failed');
  assert.equal(shown.at(-1).notice, 'incomplete');
  assert.equal(review.controls.canUndo(), true);
  await review.controls.undo();
  assert.deepEqual(await page.lines(docId), ['one']);
  assert.equal(shown.at(-1).status, 'undone');
  assert.equal(shown.at(-1).notice, undefined);
  assert.equal(review.controls.canUndo(), false);
});

test('a plan whose parts exclude each other is refused before the user sees it', async t => {
  const page = await setup(t, [
    { title: 'First', blocks: [text('one')] },
    { title: 'Second', blocks: [text('A'), text('B'), text('C')] },
  ]);
  const { ctx, ids } = page;
  const [[one], [a, b, c]] = await Promise.all(ids.map(page.read));
  const move = (block, to) => ({
    type: 'block.move',
    blockId: block.id,
    expected: { text: block.text },
    to,
  });
  const remove = (block, recursive) => ({
    type: 'block.delete',
    blockId: block.id,
    expected: { text: block.text },
    ...(recursive && { recursive }),
  });
  const insert = at => ({ type: 'block.insert', at, blocks: [text('new')] });
  const cases = {
    'two blocks that go into each other': [
      move(a, { parent: b.id }),
      move(b, { parent: a.id }),
    ],
    'the same with one between them': [
      move(a, { parent: b.id }),
      move(c, { after: a.id }),
      move(b, { parent: c.id }),
    ],
    'a block that goes into a deleted one': [
      move(b, { parent: a.id }),
      remove(a),
    ],
    'the same, with all that is in it': [
      move(b, { parent: a.id }),
      remove(a, true),
    ],
    'the same in another order': [remove(a, true), move(b, { parent: a.id })],
    'a new block in a deleted one': [insert({ parent: a.id }), remove(a, true)],
    'a new block beside one that goes there': [
      move(b, { parent: a.id }),
      insert({ after: b.id }),
      remove(a, true),
    ],
  };
  for (const [name, operations] of Object.entries(cases)) {
    await assert.rejects(
      ctx.ai.review({
        summary: 'Both',
        documents: [
          { docId: ids[0], operations: [replace(one, 'one', '1')] },
          { docId: ids[1], operations },
        ],
      }),
      error => {
        assert.equal(error.code, 'invalid_request', name);
        assert.match(error.message, /At operations\.\d\./, name);
        return true;
      },
      name
    );
  }
  assert.equal(page.reviews.length, 0);
  assert.deepEqual(await page.lines(ids[0]), ['one']);
  assert.deepEqual(await page.lines(ids[1]), ['A', 'B', 'C']);
});

test('the preview of a deletion leaves out what the plan moves away first', async t => {
  const page = await setup(t, [
    {
      title: 'Note',
      blocks: [
        { ...text('A'), children: [text('kept'), text('lost')] },
        text('B'),
      ],
    },
  ]);
  const [docId] = page.ids;
  const [a, b] = await page.read(docId);
  const blocks = await page.ctx.docs.readBlocks(page.ws, docId);
  const kept = blocks.find(block => block.text === 'kept');
  const { answer, review } = await page.ask({
    summary: 'Keep one line',
    documents: [
      {
        docId,
        operations: [
          {
            type: 'block.delete',
            blockId: a.id,
            expected: { text: 'A' },
            recursive: true,
          },
          {
            type: 'block.move',
            blockId: kept.id,
            expected: { text: 'kept' },
            to: { after: b.id },
          },
        ],
      },
    ],
  });
  const [{ before }] = review.preview.changes;
  assert.deepEqual(
    before.children.map(child => child.text),
    ['lost']
  );
  await review.controls.confirm();
  assert.equal((await answer).status, 'applied');
  assert.deepEqual(await page.lines(docId), ['B', 'kept']);
});

test('a note that cannot be written after all leaves none of the others changed', async t => {
  const page = await setup(t, [
    { title: 'First', blocks: [text('one')] },
    { title: 'Second', blocks: [text('two')] },
    { title: 'Third', blocks: [text('three')] },
  ]);
  const { ctx, ids, ws, host } = page;
  const [[one], [two], [three]] = await Promise.all(ids.map(page.read));
  const { answer, review } = await page.ask({
    summary: 'All three',
    documents: [
      {
        docId: ids[0],
        operations: [
          replace(one, 'one', '1'),
          {
            type: 'doc.meta',
            expected: { title: 'First' },
            patch: { title: 'Changed', favorite: true },
          },
        ],
      },
      { docId: ids[1], operations: [replace(two, 'two', '2')] },
      { docId: ids[2], operations: [replace(three, 'three', '3')] },
    ],
  });
  // Something in the app answers the first change by changing the second note.
  const content = id =>
    host.binding.workspace.docCollection.docs.get(id).spaceDoc;
  content(ids[0]).once('update', () => {
    content(ids[1])
      .getMap('blocks')
      .get(two.id)
      .get('prop:text')
      .insert(0, 'not ');
  });
  await review.controls.confirm();
  const result = await answer;
  assert.equal(result.status, 'stale');
  assert.deepEqual(result.results, [
    { docId: ids[0], status: 'unchanged' },
    { docId: ids[1], status: 'stale' },
    { docId: ids[2], status: 'unchanged' },
  ]);
  assert.equal(result.undo, undefined);
  assert.equal(review.controls.canUndo(), false);
  assert.deepEqual(await page.lines(ids[0]), ['one']);
  assert.deepEqual(await page.lines(ids[1]), ['not two']);
  assert.deepEqual(await page.lines(ids[2]), ['three']);
  const [{ title, favorite }] = await ctx.docs.meta(ws, [ids[0]]);
  assert.deepEqual([title, favorite], ['First', false]);
});

test('what the app writes between the notes of a plan is not deleted unseen', async t => {
  const page = await setup(t, [
    { title: 'First', blocks: [text('one')] },
    { title: 'Second', blocks: [text('two'), text('three')] },
  ]);
  const { ids, host } = page;
  const [[one], [two]] = await Promise.all(ids.map(page.read));
  const { answer, review } = await page.ask({
    summary: 'Both',
    documents: [
      { docId: ids[0], operations: [replace(one, 'one', '1')] },
      {
        docId: ids[1],
        operations: [
          {
            type: 'block.delete',
            blockId: two.id,
            expected: { text: 'two' },
          },
        ],
      },
    ],
  });
  const content = id =>
    host.binding.workspace.docCollection.docs.get(id).spaceDoc;
  content(ids[0]).once('update', () => {
    content(ids[1])
      .getMap('blocks')
      .get(two.id)
      .get('prop:text')
      .insert(0, 'not ');
  });
  await review.controls.confirm();
  assert.equal((await answer).status, 'stale');
  assert.deepEqual(await page.lines(ids[0]), ['one']);
  assert.deepEqual(await page.lines(ids[1]), ['not two', 'three']);
});

test('two requests in the same moment open one dialog', async t => {
  const page = await setup(t, [
    { title: 'Note', blocks: [text('one'), text('two')] },
  ]);
  const [docId] = page.ids;
  const [one, two] = await page.read(docId);
  const ask = operation =>
    page.ctx.ai.review({
      summary: 'Change',
      documents: [{ docId, operations: [operation] }],
    });
  const first = ask(replace(one, 'one', '1'));
  await assert.rejects(ask(replace(two, 'two', '2')), { code: 'busy' });
  await until(() => page.reviews.length > 0);
  assert.equal(page.reviews.length, 1);
  page.reviews[0].controls.reject();
  assert.equal((await first).status, 'rejected');
  // One that never got a dialog does not block the next.
  await assert.rejects(ask({ ...replace(one, 'one', '1'), blockId: 'no' }), {
    code: 'invalid_request',
  });
  const last = await page.ask({
    summary: 'Change',
    documents: [{ docId, operations: [replace(two, 'two', '2')] }],
  });
  last.review.controls.reject();
  assert.equal((await last.answer).status, 'rejected');
});

test('the signal of a request closes its dialog, and the plan of a request is a copy', async t => {
  const page = await setup(t, [{ title: 'Note', blocks: [text('one')] }]);
  const [docId] = page.ids;
  const [one] = await page.read(docId);
  const controller = new AbortController();
  const operation = replace(one, 'one', '1');
  const plan = {
    summary: 'Change',
    documents: [{ docId, operations: [operation] }],
  };
  const first = await page.ask(plan, { signal: controller.signal });
  controller.abort();
  await assert.rejects(first.answer, { name: 'AIError', code: 'cancelled' });
  assert.equal(first.review.closed, 1);
  await first.review.controls.confirm();
  assert.deepEqual(await page.lines(docId), ['one']);

  const second = await page.ask(plan);
  operation.replacement = 'unreviewed';
  await second.review.controls.confirm();
  assert.equal((await second.answer).status, 'applied');
  assert.deepEqual(await page.lines(docId), ['1']);
});

test('a review needs workspace.write only to change notes, and never runs for a tool', async t => {
  const page = await setup(t, [{ title: 'Note', blocks: [text('one')] }], {
    manifest: { capabilities: ['ai.tools'] },
  });
  const { ctx, host, ids } = page;
  await assert.rejects(
    ctx.ai.review({
      summary: 'Change',
      documents: [
        {
          docId: ids[0],
          operations: [{ type: 'block.insert', blocks: [text('x')] }],
        },
      ],
    }),
    { name: 'AIError', code: 'permission_denied' }
  );
  const { answer, review } = await page.ask({
    summary: 'Act',
    action: { details: [], confirm() {} },
  });
  await review.controls.confirm();
  assert.equal((await answer).status, 'applied');
  assert.equal(host.entries.get(plugin).lifetime.disposed, false);
});

test('chat proposals can name other notes, within the limits of a chat', async t => {
  const page = await setup(t, [
    { title: 'First', blocks: [text('one')] },
    { title: 'Second', blocks: [text('two')] },
  ]);
  const { host, ids } = page;
  const [[one], [two]] = await Promise.all(ids.map(page.read));
  const prepare = prepareAIEdit(host.binding, 'affine-ext:ai');
  const { signal } = new AbortController();
  const prepared = await prepare(
    { docId: ids[0] },
    {
      summary: 'Both',
      documents: [
        { docId: ids[0], operations: [replace(one, 'one', '1')] },
        { docId: ids[1], operations: [replace(two, 'two', '2')] },
      ],
    },
    signal
  );
  prepared.apply();
  prepared.dispose();
  assert.deepEqual(await page.lines(ids[1]), ['2']);
  await assert.rejects(
    prepare(
      { docId: ids[0] },
      {
        summary: 'Too many',
        documents: Array.from({ length: 9 }, (_, i) => ({
          docId: `note-${i}`,
          operations: [replace(one, 'one', '1')],
        })),
      },
      signal
    ),
    { code: 'invalid_request' }
  );
});
