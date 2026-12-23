import assert from 'node:assert/strict';
import { test } from 'node:test';

import { nativeCanvas, settled } from './native-fixture.mjs';

const shape = (text, x, more) => ({
  kind: 'shape',
  shape: 'rect',
  bounds: [x, 0, 100, 100],
  text,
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
