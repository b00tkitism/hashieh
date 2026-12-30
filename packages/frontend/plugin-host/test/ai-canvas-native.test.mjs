import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Y } from './load-module.mjs';
import { nativeCanvas, nativeNote, settled, sync } from './native-fixture.mjs';

const shape = (text, x, more) => ({
  kind: 'shape',
  shape: 'rect',
  bounds: [x, 0, 100, 100],
  text,
  ...more,
});

const update = (id, kind, patch) => ({
  type: 'canvas.update',
  id,
  expected: { kind },
  patch: { kind, ...patch },
});
const remove = (id, kind, more) => ({
  type: 'canvas.remove',
  id,
  expected: { kind },
  ...more,
});

async function setup(t) {
  const reviews = [];
  const note = await nativeCanvas(t, undefined, {
    aiEdits: () => assert.fail('No tool is used'),
    aiReview: (_, preview, controls) => {
      reviews.push({ preview, controls });
      return { dispose() {} };
    },
  });
  const { doc, binding } = note;
  binding.canvasTools = binding.editor().canvas;
  return {
    ...note,
    draw(...items) {
      let ids;
      doc.transact(() => {
        ids = items.map(item => doc.canvas.insertElement(doc, item));
      });
      return ids;
    },
    async ask(...operations) {
      const answer = note.ctx.ai.review({
        summary: 'Change the canvas',
        documents: [{ docId: 'note', operations }],
      });
      const count = reviews.length;
      let early;
      answer.then(
        value => {
          early = value;
        },
        () => {
          early = {};
        }
      );
      while (reviews.length === count && !early) {
        await settled();
      }
      if (early) {
        return answer;
      }
      const { preview, controls } = reviews.at(-1);
      return {
        preview,
        controls,
        async apply() {
          await controls.confirm();
          return answer;
        },
      };
    },
    kinds: kind => doc.canvas.elements(kind),
    read: id => doc.canvas.element(id),
  };
}

for (const mode of ['edgeless', 'page']) {
  test(`a reviewed edit can frame, change and remove elements in ${mode} mode, as one Undo step`, async t => {
    const note = await setup(t);
    note.binding.view = () => ({ mode, host: note.editor });
    const [kept, removed] = note.draw(shape('Keep', 0), shape('Remove', 500));
    await settled();
    note.history.stopCapturing();
    const steps = note.history.undoStack.length;
    const prepared = await note.ask(
      {
        type: 'canvas.update',
        id: kept,
        expected: { kind: 'shape', text: 'Keep' },
        patch: { kind: 'shape', text: 'Kept' },
      },
      {
        type: 'canvas.shape',
        key: 'added',
        shape: 'ellipse',
        bounds: [200, 0, 100, 100],
        text: 'Added',
      },
      {
        type: 'canvas.connector',
        key: 'line',
        source: { id: kept },
        target: { key: 'added' },
      },
      {
        type: 'canvas.frame',
        key: 'frame',
        title: 'Plan',
        bounds: [-20, -20, 400, 200],
        children: [{ id: kept }, { key: 'added' }],
      },
      {
        type: 'canvas.remove',
        id: removed,
        expected: { kind: 'shape', text: 'Remove' },
      }
    );
    assert.equal(prepared.preview.changes.length, 5);
    assert.deepEqual(note.kinds('frame'), []);
    await prepared.apply();
    await settled();
    assert.equal(note.history.undoStack.length, steps + 1);
    const [frame] = note.kinds('frame').map(note.read);
    assert.equal(frame.title, 'Plan');
    assert(frame.children.includes(kept));
    assert.equal(note.read(kept).text, 'Kept');
    assert.equal(note.read(removed), undefined);
    assert.equal(note.kinds('connector').length, 1);
    assert.equal(prepared.controls.canUndo(), true);
    note.history.undo();
    assert.deepEqual(note.kinds('frame'), []);
    assert.deepEqual(note.kinds('connector'), []);
    assert.equal(note.read(kept).text, 'Keep');
    assert.equal(note.read(removed).text, 'Remove');
    // It is undone already.
    assert.equal(prepared.controls.canUndo(), false);
  });
}

test('the Undo of a review takes a canvas back too, unless someone changed it', async t => {
  const note = await setup(t);
  const [first, second] = note.draw(shape('First', 0), shape('Second', 300));
  const update = (id, before, after) => ({
    type: 'canvas.update',
    id,
    expected: { kind: 'shape', text: before },
    patch: { kind: 'shape', text: after },
  });
  const one = await note.ask(update(first, 'First', '1'));
  const applied = await one.apply();
  await applied.undo();
  assert.equal(note.read(first).text, 'First');

  const two = await note.ask(update(second, 'Second', '2'));
  const kept = await two.apply();
  note.doc.transact(() =>
    note.doc.canvas.updateElement(note.doc, second, {
      kind: 'shape',
      text: '2, edited by a peer',
    })
  );
  assert.equal(two.controls.canUndo(), false);
  await assert.rejects(kept.undo(), { code: 'conflict' });
  assert.equal(note.read(second).text, '2, edited by a peer');
});

test('an element is only changed as the model saw it, and never below a lock', async t => {
  const note = await setup(t);
  const [a, b, free] = note.draw(
    shape('A', 0),
    shape('B', 200),
    shape('Free', 600)
  );
  const change = (id, expected) => ({
    type: 'canvas.update',
    id,
    expected,
    patch: { kind: 'shape', text: 'x' },
  });
  const { status } = await note.ask(change(a, { kind: 'shape', text: 'Z' }));
  assert.equal(status, 'stale');
  await assert.rejects(note.ask(change('missing', { kind: 'shape' })), {
    code: 'invalid_request',
  });
  const moved = await note.ask(change(a, { kind: 'shape', text: 'A' }));
  const [group] = note.draw({ kind: 'group', children: [a, b] });
  note.store.transact(() => {
    note.gfx.getElementById(group).lock();
  });
  assert.equal((await moved.apply()).status, 'stale');
  const other = await note.ask(change(free, { kind: 'shape' }));
  assert.equal((await other.apply()).status, 'applied');
  assert.equal(note.read(free).text, 'x');
  assert.equal(note.read(a).text, 'A');
  for (const operation of [
    change(a, { kind: 'shape' }),
    { type: 'canvas.remove', id: a, expected: { kind: 'shape' } },
  ]) {
    await assert.rejects(note.ask(operation), {
      code: 'permission_denied',
    });
  }
});

test('removing an element says what else goes, and new connectors to it stop it', async t => {
  const note = await setup(t);
  const [a, b] = note.draw(shape('A', 0), shape('B', 300));
  const [line] = note.draw({
    kind: 'connector',
    source: { id: a },
    target: { id: b },
  });
  const remove = { type: 'canvas.remove', id: a, expected: { kind: 'shape' } };
  await assert.rejects(note.ask(remove), { code: 'invalid_request' });
  const prepared = await note.ask({ ...remove, connectors: 'remove' });
  assert.deepEqual(
    prepared.preview.changes.map(({ target }) => target).sort(),
    [a, line].sort()
  );
  note.draw({ kind: 'connector', source: { id: b }, target: { id: a } });
  assert.equal((await prepared.apply()).status, 'stale');
  assert.equal(note.read(a).text, 'A');
});

test('a change that the canvas would refuse is refused before the user sees it', async t => {
  const note = await setup(t);
  const [a, b, inGroup, other] = note.draw(
    shape('A', 0),
    shape('B', 300),
    shape('In a group', 600),
    shape('Too', 800)
  );
  const [line, frame, group] = note.draw(
    { kind: 'connector', source: { id: a }, target: { id: b } },
    { kind: 'frame', title: 'Frame', bounds: [0, 500, 100, 100] },
    { kind: 'group', children: [inGroup, other] }
  );
  await settled();
  const drawn = {
    type: 'canvas.shape',
    key: 'new',
    shape: 'rect',
    bounds: [0, 900, 10, 10],
  };
  const framed = children => ({
    type: 'canvas.frame',
    key: 'frame',
    bounds: [0, 0, 100, 100],
    children,
  });
  const remove = { type: 'canvas.remove', id: a, expected: { kind: 'shape' } };
  const missing = { id: 'missing' };
  const cases = {
    'a lock': [update(a, 'shape', { text: 'x', locked: true })],
    'another parent': [update(a, 'shape', { text: 'x', parent: frame })],
    'a missing end': [update(line, 'connector', { target: missing })],
    'a missing end beside a new one': [
      drawn,
      update(line, 'connector', { source: { key: 'new' }, target: missing }),
    ],
    'both ends at one shape': [
      update(line, 'connector', { target: { id: a } }),
    ],
    'both ends at a new shape': [
      drawn,
      update(line, 'connector', {
        source: { key: 'new' },
        target: { key: 'new' },
      }),
    ],
    'a missing element in a frame': [
      update(frame, 'frame', { children: [a, 'missing'] }),
    ],
    'a missing element in a new frame': [framed([missing])],
    'an element of a group in a new frame': [framed([{ id: inGroup }])],
    'a shape twice in a new frame': [
      drawn,
      framed([{ key: 'new' }, { key: 'new' }]),
    ],
    'another size for a group': [
      update(group, 'group', { bounds: [600, 0, 1, 1] }),
    ],
    'a new connector to a shape that goes': [
      { ...remove, connectors: 'remove' },
      drawn,
      {
        type: 'canvas.connector',
        key: 'edge',
        source: { key: 'new' },
        target: { id: a },
      },
    ],
    'a new frame around a shape that goes': [
      { ...remove, connectors: 'remove' },
      framed([{ id: a }]),
    ],
    'a frame that takes a shape that goes': [
      { ...remove, connectors: 'remove' },
      update(frame, 'frame', { children: [a] }),
    ],
  };
  for (const [name, operations] of Object.entries(cases)) {
    const outcome = await note.ask(...operations).then(
      ({ status }) => status ?? 'shown',
      error => error.code
    );
    assert.equal(outcome, 'invalid_request', name);
  }
  // A connector can still be moved to a new shape.
  const moved = await note.ask(
    drawn,
    update(line, 'connector', { target: { key: 'new' } })
  );
  assert.equal((await moved.apply()).status, 'applied');
  assert.notEqual(note.read(line).target.id, b);
});

test('elements that go together can be removed, whichever of them allows it', async t => {
  const note = await setup(t);
  const [a, b, single] = note.draw(
    shape('A', 0),
    shape('B', 300),
    shape('Single', 600)
  );
  const [line, group] = note.draw(
    { kind: 'connector', source: { id: a }, target: { id: b } },
    { kind: 'group', children: [single] }
  );
  await settled();
  const pair = await note.ask(
    remove(a, 'shape'),
    remove(line, 'connector', { connectors: 'remove' })
  );
  assert.deepEqual(
    pair.preview.changes.map(({ target }) => target).sort(),
    [a, line].sort()
  );
  assert.equal((await pair.apply()).status, 'applied');
  assert.deepEqual(
    [a, line, b].map(id => !!note.read(id)),
    [false, false, true]
  );
  // The editor also removes a group that has nothing left.
  const last = await note.ask(remove(single, 'shape'));
  assert.deepEqual(
    last.preview.changes.map(({ target }) => target).sort(),
    [single, group].sort()
  );
  assert.equal((await last.apply()).status, 'applied');
  await settled();
  assert.equal(note.read(group), undefined);
});

const linesOf = (note, holder) =>
  note.doc.block(holder).children.map(id => note.doc.block(id).text);
const drawNote = (note, text, x = 1000) =>
  note.draw({ kind: 'note', bounds: [x, 0, 400, 200], text })[0];

test('the text of a canvas note is in the review of its removal, and an edit of it ends the review', async t => {
  const note = await setup(t);
  const id = drawNote(note, 'canvas text');
  const [group] = note.draw({
    kind: 'group',
    children: [id, ...note.draw(shape('Beside', 1500))],
  });
  await settled();
  const [line] = note.doc.block(id).children;
  // Below another block, where no list of the note changes.
  const { Text } = note.binding.editor();
  const nested = note.store.addBlock(
    'affine:paragraph',
    { text: new Text('below') },
    line
  );
  const words = note.store.spaceDoc
    .getMap('blocks')
    .get(nested)
    .get('prop:text');
  await settled();
  for (const operation of [remove(id, 'note'), remove(group, 'group')]) {
    const prepared = await note.ask(operation);
    const { before } = prepared.preview.changes.find(
      ({ target }) => target === id
    );
    assert.equal(before.kind, 'note');
    assert.deepEqual(
      before.children.map(({ text, children }) => [
        text,
        children.map(child => child.text),
      ]),
      [['canvas text', ['below']]]
    );
    words.insert(0, 'new ');
    await settled();
    assert.equal((await prepared.apply()).status, 'stale');
    assert.ok(note.read(id));
    words.delete(0, 4);
    await settled();
  }
  const last = await note.ask(remove(group, 'group'));
  assert.equal((await last.apply()).status, 'applied');
  assert.equal(note.read(id), undefined);
});

test('the review also shows what other blocks of the canvas hold', async t => {
  const note = await setup(t);
  const { store } = note;
  const id = store.addBlock(
    'affine:edgeless-text',
    { xywh: '[2000,0,100,50]' },
    note.surface.id
  );
  const line = store.addBlock(
    'affine:paragraph',
    { text: new (note.binding.editor().Text)('free text') },
    id
  );
  await settled();
  assert.equal(note.read(id).kind, 'edgeless-text');
  const prepared = await note.ask(remove(id, 'edgeless-text'));
  assert.equal(prepared.preview.changes[0].before.kind, 'edgeless-text');
  assert.deepEqual(
    prepared.preview.changes[0].before.children.map(({ text }) => text),
    ['free text']
  );
  store.spaceDoc.getMap('blocks').get(line).get('prop:text').insert(0, 'more ');
  assert.equal((await prepared.apply()).status, 'stale');
});

test('a plan can change the blocks of a canvas note together with the note', async t => {
  const note = await setup(t);
  const id = drawNote(note, 'canvas text');
  await settled();
  const element = note.read(id);
  const insert = {
    type: 'block.insert',
    at: { parent: id },
    blocks: [{ flavour: 'affine:paragraph', text: 'NEW' }],
  };
  const grown = await note.ask(insert, {
    type: 'canvas.update',
    id,
    expected: { kind: 'note' },
    // As a plugin sends back what it has read.
    patch: { ...element, bounds: [1000, 0, 400, 300] },
  });
  assert.equal((await grown.apply()).status, 'applied');
  assert.deepEqual(note.read(id).bounds, [1000, 0, 400, 300]);
  assert.deepEqual(linesOf(note, id), ['canvas text', 'NEW']);
  await settled();

  const steps = note.history.undoStack.length;
  note.history.stopCapturing();
  const target = drawNote(note, 'Target', 2000);
  await settled();
  const [text, added] = note.doc.block(id).children;
  const moved = await note.ask(
    {
      type: 'block.move',
      blockId: text,
      expected: { text: 'canvas text' },
      to: { parent: target },
    },
    remove(id, 'note')
  );
  const { before } = moved.preview.changes.find(
    ({ type }) => type === 'canvas.remove'
  );
  assert.deepEqual(
    before.children.map(child => child.text),
    ['NEW']
  );
  assert.equal((await moved.apply()).status, 'applied');
  await settled();
  assert.equal(note.read(id), undefined);
  assert.equal(note.doc.block(added), undefined);
  assert.deepEqual(linesOf(note, target), ['Target', 'canvas text']);
  assert.ok(note.history.undoStack.length > steps);
  note.history.undo();
  assert.deepEqual(linesOf(note, id), ['canvas text', 'NEW']);
});

test('nothing can be put or changed in a canvas note that the plan removes', async t => {
  const note = await setup(t);
  const id = drawNote(note, 'canvas text');
  const [group] = note.draw({
    kind: 'group',
    children: [id, ...note.draw(shape('Beside', 1500))],
  });
  const other = drawNote(note, 'other', 3000);
  await settled();
  const [line] = note.doc.block(id).children;
  const [away] = note.doc.block(other).children;
  const cases = {
    'a new block': {
      type: 'block.insert',
      at: { parent: id },
      blocks: [{ flavour: 'affine:paragraph', text: 'NEW' }],
    },
    'a new block beside another': {
      type: 'block.insert',
      at: { after: line },
      blocks: [{ flavour: 'affine:paragraph', text: 'NEW' }],
    },
    'a moved block': {
      type: 'block.move',
      blockId: away,
      expected: { text: 'other' },
      to: { parent: id },
    },
    'an edited text': {
      type: 'text.replace',
      blockId: line,
      start: 0,
      expected: 'canvas',
      replacement: 'new',
    },
    'a changed block': {
      type: 'block.update',
      blockId: line,
      expected: { text: 'canvas text' },
      patch: { type: 'h1' },
    },
    'a deleted block': {
      type: 'block.delete',
      blockId: line,
      expected: { text: 'canvas text' },
    },
  };
  for (const [name, operation] of Object.entries(cases)) {
    for (const removal of [remove(id, 'note'), remove(group, 'group')]) {
      const outcome = await note.ask(operation, removal).then(
        ({ status }) => status ?? 'shown',
        error => error.code
      );
      assert.equal(outcome, 'invalid_request', name);
    }
  }
});

for (const kind of ['frame', 'group']) {
  test(`a ${kind} with the note of the page can be removed with all it holds, which the review shows`, async t => {
    const note = await setup(t);
    const [page] = note.kinds('note');
    const [line] = note.doc.block(page).children;
    note.store.spaceDoc
      .getMap('blocks')
      .get(line)
      .get('prop:text')
      .insert(0, 'PAGE TEXT');
    const [single] = note.draw(shape('Beside', 0));
    const [holder] = note.draw({
      kind,
      children: [page, single],
      ...(kind === 'frame' && {
        title: 'Frame',
        bounds: [-100, -2100, 800, 2400],
      }),
    });
    await settled();
    // By itself, the note has to stay.
    await assert.rejects(note.ask(remove(page, 'note')), {
      code: 'invalid_request',
    });
    const prepared = await note.ask(
      remove(holder, kind, kind === 'frame' ? { contents: 'remove' } : {})
    );
    const { changes } = prepared.preview;
    assert.deepEqual(
      changes.map(({ target }) => target).sort(),
      [holder, page, single].sort()
    );
    assert.deepEqual(
      changes
        .find(({ target }) => target === page)
        .before.children.map(({ text }) => text),
      ['PAGE TEXT']
    );
    assert.equal((await prepared.apply()).status, 'applied');
    assert.deepEqual(
      [holder, page, single].map(id => note.read(id)),
      [undefined, undefined, undefined]
    );
  });
}

test('what a plan changes counts for what goes with an element that it removes', async t => {
  const note = await setup(t);
  const [a, b, c, d, e] = note.draw(
    ...['A', 'B', 'C', 'D', 'E'].map((name, i) => shape(name, i * 300))
  );
  const [line, group] = note.draw(
    { kind: 'connector', source: { id: a }, target: { id: b } },
    { kind: 'group', children: [d] }
  );
  await settled();
  for (const [options, from, to] of [
    [{}, b, c],
    [{ connectors: 'remove' }, c, e],
  ]) {
    const prepared = await note.ask(
      update(line, 'connector', { target: { id: to } }),
      remove(from, 'shape', options)
    );
    assert.deepEqual(
      prepared.preview.changes.map(({ type, target }) => [type, target]),
      [
        ['canvas.update', line],
        ['canvas.remove', from],
      ]
    );
    assert.equal((await prepared.apply()).status, 'applied');
    assert.equal(note.read(from), undefined);
    assert.equal(note.read(line).target.id, to);
    await settled();
  }
  // A group that gets another element does not end with its old one.
  const refilled = await note.ask(
    update(group, 'group', { children: [a] }),
    remove(d, 'shape')
  );
  assert.deepEqual(
    refilled.preview.changes.map(({ target }) => target),
    [group, d]
  );
  assert.equal((await refilled.apply()).status, 'applied');
  await settled();
  assert.deepEqual(note.read(group).children, [a]);
  // One that goes anyway cannot be changed as well.
  await assert.rejects(
    note.ask(
      update(line, 'connector', { label: 'x' }),
      remove(e, 'shape', { connectors: 'remove' })
    ),
    { code: 'invalid_request' }
  );
});

test('a plan for a canvas can be as large as the documented limits say', async t => {
  const note = await setup(t);
  const shapes = note.draw(
    ...Array.from({ length: 500 }, (_, i) => shape(`S${i}`, i * 200))
  );
  const lines = Array.from({ length: 1500 }, (_, i) => `Line ${i}`);
  const { Text } = note.binding.editor();
  const drawLines = ([text, ...others]) => {
    const id = drawNote(note, text);
    others.forEach(line =>
      note.store.addBlock('affine:paragraph', { text: new Text(line) }, id)
    );
    return id;
  };
  const list = drawLines(lines);
  const [pen, frame] = note.draw(
    {
      kind: 'brush',
      points: Array.from({ length: 5000 }, (_, i) => [i, 3000 + (i % 7), 0.5]),
    },
    { kind: 'frame', bounds: [-50, -50, 100_200, 200], children: shapes }
  );
  await settled();

  const changed = await note.ask(
    ...shapes.map(id => update(id, 'shape', { text: 'New' }))
  );
  assert.equal(changed.preview.changes.length, 500);
  assert.equal((await changed.apply()).status, 'applied');
  assert(shapes.every(id => note.read(id).text === 'New'));

  const added = await note.ask(
    ...shapes.map((_, i) => ({
      type: 'canvas.shape',
      key: `key${i}`,
      shape: 'rect',
      bounds: [i * 200, 5000, 100, 100],
      text: 'Added',
    }))
  );
  assert.equal(added.preview.changes.length, 500);
  added.controls.reject();

  const many = await note.ask(...shapes.map(id => remove(id, 'shape')));
  assert.equal(many.preview.changes.length, 500);
  many.controls.reject();

  // One operation can hold as much.
  const removed = async (id, kind) => {
    const { preview, controls } = await note.ask(remove(id, kind));
    controls.reject();
    return preview.changes[0].before;
  };
  const { children } = await removed(list, 'note');
  assert.deepEqual(
    children.map(({ text }) => text),
    lines
  );
  assert.equal((await removed(pen, 'brush')).points.length, 5000);
  const whole = await note.ask(remove(frame, 'frame', { contents: 'remove' }));
  assert.equal(whole.preview.changes.length, 501);
  assert.equal((await whole.apply()).status, 'applied');
  assert.deepEqual(note.kinds('shape'), []);

  // What is larger than the limit is still refused.
  const [first, second] = [1, 2].map(() =>
    drawLines(Array.from({ length: 60 }, () => 'x'.repeat(10_000)))
  );
  await settled();
  await removed(first, 'note');
  await assert.rejects(
    note.ask(remove(first, 'note'), remove(second, 'note')),
    { code: 'limit_exceeded' }
  );
});

for (const isRemoved of [false, true]) {
  test(`the Undo of a review gives a group its size back, and a connector that ${isRemoved ? 'went' : 'stayed'} its place`, async t => {
    const note = await setup(t);
    const [a, b, c] = note.draw(
      shape('A', 0),
      { ...shape('B', 0), bounds: [0, 1000, 100, 100] },
      shape('C', 1000)
    );
    const [group] = note.draw({ kind: 'group', children: [a, b] });
    const [line] = note.draw({
      kind: 'connector',
      source: { id: group },
      target: { id: c },
      label: 'Label',
    });
    await settled();
    await settled();
    const other = nativeNote(Y.encodeStateAsUpdate(note.store.spaceDoc));
    t.after(() => other.dispose());
    const state = ({ surface, data }) => ({
      box: surface.getElementById(group).xywh,
      path: surface.getElementById(line).xywh,
      stored: data(),
    });
    const before = state(note);
    assert.equal(before.box, '[0,0,100,1100]');
    assert.deepEqual(state(other), before);
    const prepared = await note.ask(
      remove(b, 'shape'),
      ...(isRemoved ? [remove(line, 'connector')] : [])
    );
    assert.equal((await prepared.apply()).status, 'applied');
    await settled();
    sync(note, other);
    await settled();
    for (const { surface } of [note, other]) {
      assert.equal(surface.getElementById(group).xywh, '[0,0,100,100]');
    }
    await prepared.controls.undo();
    await settled();
    await settled();
    assert.deepEqual(state(note), before);
    // Also where all of it arrives at once.
    sync(note, other);
    await settled();
    assert.deepEqual(state(other), before);
    sync(note, other);
    assert.deepEqual(note.data(), before.stored);
  });
}
