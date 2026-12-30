import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Y } from './load-module.mjs';
import { nativeCanvas, settled, sync } from './native-fixture.mjs';

const ink = {
  kind: 'highlighter',
  points: [
    [10, 10, 0.2],
    [50, 30, 0.8],
    [90, 10, 0.5],
  ],
  style: { stroke: '#ff0000', strokeWidth: 6 },
};
const field = {
  kind: 'edgeless-text',
  text: 'برگه\nText',
  bounds: [200, 150, 180, 90],
  wrap: true,
  style: { color: '#123456', textAlign: 'right' },
};
const edit = async (note, fn) => {
  let result;
  note.doc.transact(() => {
    result = fn();
  });
  await settled();
  return result;
};

test('highlighter strokes use native pressure and bounds and reject connector ends', async t => {
  const note = await nativeCanvas(t);
  const { doc, canvas, gfx, history } = note;
  const id = await edit(note, () => canvas.insertElement(doc, ink));
  assert.equal(gfx.getElementById(id).type, 'highlighter');
  const first = canvas.element(id);
  assert.deepEqual(first.points, ink.points);
  assert.deepEqual(first.style, ink.style);
  assert.deepEqual(canvas.elements('highlighter'), [id]);
  assert.deepEqual(
    canvas.query({ kinds: ['highlighter'] }).map(v => v.id),
    [id]
  );
  const [x, y, w, h] = first.bounds;
  await edit(note, () =>
    canvas.updateElement(
      doc,
      id,
      { kind: 'highlighter', bounds: [x + 120, y, w, h] },
      first
    )
  );
  assert.deepEqual(
    canvas.element(id).points,
    ink.points.map(([x, ...rest]) => [x + 120, ...rest])
  );
  const before = note.data();
  for (const [code, fn] of [
    [
      'invalid',
      () =>
        canvas.insertElement(doc, {
          kind: 'connector',
          source: { id },
          target: { at: [160, 0] },
        }),
    ],
    [
      'invalid',
      () => canvas.insertElement(doc, { kind: 'highlighter', points: [] }),
    ],
    [
      'invalid',
      () =>
        canvas.insertElement(doc, {
          kind: 'highlighter',
          points: [[1, 2, -1]],
        }),
    ],
    [
      'invalid',
      () =>
        canvas.updateElement(doc, id, {
          kind: 'highlighter',
          bounds: [20, 20, 20, 20],
          points: [
            [0, 1],
            [1, 1],
          ],
        }),
    ],
    [
      'stale',
      () =>
        canvas.updateElement(
          doc,
          id,
          { kind: 'highlighter', points: ink.points },
          first
        ),
    ],
  ]) {
    assert.throws(() => doc.transact(fn), { code });
    assert.deepEqual(note.data(), before);
  }
  await edit(note, () =>
    canvas.updateElement(doc, id, {
      kind: 'highlighter',
      points: ink.points.slice(0, 2),
    })
  );
  assert.deepEqual(canvas.element(id).points, ink.points.slice(0, 2));
  await edit(note, () => canvas.removeElement(doc, id));
  assert.equal(canvas.element(id), undefined);
  history.undo();
  await settled();
  assert.equal(canvas.element(id).kind, 'highlighter');
});

test('native text boxes keep ordered paragraphs through wrapping, moving, undo and reload', async t => {
  const note = await nativeCanvas(t);
  const { doc, canvas, gfx, history } = note;
  const id = await edit(note, () => canvas.insertElement(doc, field));
  const box = canvas.element(id);
  assert.equal(box.kind, field.kind);
  assert.equal(box.wrap, true);
  assert.deepEqual(box.style, field.style);
  assert.deepEqual(
    box.children.map(child => doc.block(child).text),
    ['برگه', 'Text']
  );
  assert.equal(gfx.getElementById(id).flavour, 'affine:edgeless-text');
  for (const patch of [
    { text: 'replace' },
    { children: [...box.children].reverse() },
    { latex: 'x^2' },
  ]) {
    assert.throws(
      () =>
        doc.transact(() =>
          canvas.updateElement(doc, id, { kind: box.kind, ...patch })
        ),
      { code: 'invalid' }
    );
  }
  const next = {
    kind: box.kind,
    wrap: false,
    bounds: [300, 500, 140, 110],
    rotate: 15,
  };
  await edit(note, () => {
    canvas.updateElement(doc, id, next, box);
    doc.setText(box.children[1], 'بازبینی');
  });
  const result = canvas.element(id);
  assert.deepEqual(result, { ...box, ...next });
  assert.equal(doc.block(box.children[1]).text, 'بازبینی');
  history.undo();
  await settled();
  assert.deepEqual(canvas.element(id), box);
  assert.equal(doc.block(box.children[1]).text, 'Text');
  history.redo();
  await settled();
  const copy = await nativeCanvas(
    t,
    Y.encodeStateAsUpdate(note.store.spaceDoc)
  );
  assert.deepEqual(copy.canvas.element(id), result);
  assert.equal(copy.doc.block(box.children[1]).text, 'بازبینی');
});

test('text content and independent whiteboard placement survive concurrent edits', async t => {
  const left = await nativeCanvas(t);
  const id = await edit(left, () => left.canvas.insertElement(left.doc, field));
  const right = await nativeCanvas(
    t,
    Y.encodeStateAsUpdate(left.store.spaceDoc)
  );
  const item = left.canvas.element(id),
    child = item.children[0];
  const bounds = [302, 418, 240, 85];
  await edit(left, () =>
    left.canvas.updateElement(left.doc, id, { kind: item.kind, bounds }, item)
  );
  await edit(right, () => right.doc.setText(child, 'Other editor'));
  sync(left, right);
  await settled();
  for (const copy of [left, right]) {
    assert.deepEqual(copy.canvas.element(id).bounds, bounds);
    assert.equal(copy.doc.block(child).text, 'Other editor');
  }
});
