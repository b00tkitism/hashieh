import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Y } from './load-module.mjs';
import { nativeCanvas, nativeNote, settled, sync } from './native-fixture.mjs';

const shape = (x, y, more) => ({
  kind: 'shape',
  shape: 'rect',
  bounds: [x, y, 100, 60],
  ...more,
});

async function setup(t, update) {
  const note = await nativeCanvas(t, update);
  const { doc, canvas, history, data } = note;
  // One Undo step, which Undo and Redo take back and repeat exactly.
  const edit = async fn => {
    history.stopCapturing();
    const steps = history.undoStack.length;
    const before = data();
    let result;
    doc.transact(() => {
      result = fn();
    });
    await settled();
    const after = data();
    assert.equal(history.undoStack.length, steps + 1);
    history.undo();
    await settled();
    assert.deepEqual(data(), before);
    history.redo();
    await settled();
    assert.deepEqual(data(), after);
    return result;
  };
  return {
    ...note,
    edit,
    insert: input => edit(() => canvas.insertElement(doc, input)),
    update: (id, patch, expected) =>
      edit(() => canvas.updateElement(doc, id, patch, expected)),
  };
}
const fails = (note, code, fn) => {
  const before = note.data();
  assert.throws(() => note.doc.transact(fn), { code });
  assert.deepEqual(note.data(), before);
};

test('shapes, text, connectors, frames and notes keep every styled field', async t => {
  const note = await setup(t);
  const { canvas, gfx } = note;
  const colors = { light: '#112233', dark: '#ddeeff' };
  const styled = shape(0, 0, {
    text: 'Yes?',
    rotate: 30,
    filled: true,
    style: {
      fill: colors,
      stroke: '--affine-palette-line-blue',
      strokeWidth: 6,
      strokeStyle: 'dash',
      radius: 0.1,
      color: '#ff0000',
      fontSize: 28,
      textAlign: 'left',
    },
  });
  const a = await note.insert(styled);
  assert.deepEqual(canvas.element(a), { ...styled, locked: false });
  const native = gfx.getElementById(a);
  assert.deepEqual(native.fillColor, { light: '#112233', dark: '#ddeeff' });
  assert.equal(native.strokeStyle, 'dash');
  assert.equal(native.rotate, 30);

  const b = await note.insert({
    kind: 'frame',
    bounds: [500, 0, 300, 300],
    title: 'Plan',
    style: { fill: '#eeeeee' },
  });
  assert.deepEqual(canvas.element(b).style, { fill: '#eeeeee' });
  await note.update(b, { kind: 'frame', style: { fill: colors } });
  assert.deepEqual(canvas.element(b).style, { fill: colors });

  const edge = {
    kind: 'connector',
    source: { id: a },
    target: { at: [300, 400] },
    mode: 'curve',
    label: 'no',
    startArrow: 'circle',
    endArrow: 'none',
    style: {
      stroke: '#00ff00',
      strokeWidth: 2,
      strokeStyle: 'dash',
      color: '#0000ff',
      fontSize: 20,
      textAlign: 'left',
    },
  };
  const c = await note.insert(edge);
  assert.deepEqual(canvas.element(c), { ...edge, locked: false });
  const connector = gfx.getElementById(c);
  assert(connector.hasLabel(), 'the editor draws the label');
  const [x, y, w, h] = connector.labelXYWH;
  const [cx, cy] = connector.getPointByOffsetDistance(0.5);
  assert(Math.hypot(x + w / 2 - cx, y + h / 2 - cy) < 0.01);
  assert.equal(w, 20, 'two characters of size 20');
  await note.update(c, { kind: 'connector', label: 'maybe' });
  assert.equal(connector.labelXYWH[2], 50);
  await note.update(c, { kind: 'connector', style: { fontSize: 40 } });
  assert.equal(connector.labelXYWH[2], 100);
  assert.equal(connector.labelStyle.fontFamily !== undefined, true);
  await note.update(c, { kind: 'connector', label: '' });
  assert.equal(connector.hasLabel(), false);

  const text = await note.insert({
    kind: 'text',
    bounds: [0, 600, 40, 1],
    text: 'one two',
    style: { fontSize: 16, color: colors, textAlign: 'right' },
  });
  const written = canvas.element(text);
  assert.equal(written.bounds[2], 40);
  assert(written.bounds[3] >= 32, 'the height follows the wrapped lines');
  assert.deepEqual(written.style, {
    color: colors,
    fontSize: 16,
    textAlign: 'right',
  });
  await note.update(text, { kind: 'text', text: 'one' });
  assert.equal(canvas.element(text).bounds[3], 16);

  // The same for a frame that has no model yet.
  const fresh = await note.edit(() => {
    const id = canvas.insertElement(note.doc, {
      kind: 'frame',
      bounds: [5000, 0, 10, 10],
    });
    const style = { fill: colors };
    canvas.updateElement(note.doc, id, { kind: 'frame', style });
    assert.deepEqual(canvas.element(id).style, style);
    return id;
  });
  assert.deepEqual(note.store.getBlock(fresh).model.props.background, colors);

  const page = canvas.elements('note');
  const n = await note.insert({
    kind: 'note',
    bounds: [900, 0, 400, 200],
    text: 'First\nSecond',
    style: { fill: colors },
  });
  assert.deepEqual(canvas.elements('note'), [...page, n]);
  const { children, ...rest } = canvas.element(n);
  assert.deepEqual(rest, {
    kind: 'note',
    bounds: [900, 0, 400, 200],
    style: { fill: colors },
    locked: false,
  });
  assert.deepEqual(
    children.map(id => note.store.getBlock(id).model.props.text.toString()),
    ['First', 'Second']
  );
  await note.update(n, { kind: 'note', bounds: [900, 50, 400, 200] });
  assert.equal(canvas.element(n).bounds[1], 50);
  fails(note, 'conflict', () => canvas.removeElement(note.doc, page[0]));
  await note.edit(() => canvas.removeElement(note.doc, n));
  assert.deepEqual(canvas.elements('note'), page);
});

test('an update leaves native values alone that it does not name', async t => {
  const note = await setup(t);
  const { canvas, gfx, doc, surface } = note;
  const a = await note.insert(shape(0, 0, { text: 'A' }));
  surface.updateElement(a, {
    fillColor: { normal: 'url(#odd)' },
    shadow: { blur: 1, offsetX: 2, offsetY: 3, color: '#000' },
    shapeStyle: 'Scribbled',
  });
  assert.equal(canvas.element(a).style.fill, undefined, 'unknown, so left out');
  note.history.stopCapturing();
  let updates = 0;
  note.store.spaceDoc.on('update', () => updates++);
  doc.transact(() => canvas.updateElement(doc, a, canvas.element(a)));
  assert.equal(updates, 0);
  await note.update(a, {
    kind: 'shape',
    style: { strokeWidth: 8 },
  });
  const native = gfx.getElementById(a);
  assert.equal(native.strokeWidth, 8);
  assert.deepEqual(native.fillColor, { normal: 'url(#odd)' });
  assert.equal(native.shapeStyle, 'Scribbled');
  assert.equal(native.shadow.offsetX, 2);
  // A colour makes a shape visible, as in the editor's toolbar.
  await note.update(a, { kind: 'shape', style: { fill: '#123456' } });
  assert.equal(native.filled, true);
  await note.update(a, { kind: 'shape', style: { fill: 'transparent' } });
  assert.equal(native.filled, false);
  // Also one that the shape has kept since the user took the fill away.
  surface.updateElement(a, { fillColor: '#123456' });
  await note.update(a, { kind: 'shape', style: { fill: '#123456' } });
  assert.equal(native.filled, true);
  surface.updateElement(a, { filled: false });
  await note.update(a, {
    kind: 'shape',
    filled: false,
    style: { fill: '#123456', strokeWidth: 9 },
  });
  assert.equal(native.filled, false);
  for (const style of [
    { fill: 'red;}' },
    { fill: { light: '#fff' } },
    { strokeWidth: -1 },
    { shadow: 1 },
  ]) {
    fails(note, 'invalid', () =>
      canvas.updateElement(doc, a, { kind: 'shape', style })
    );
  }
  fails(note, 'invalid', () =>
    canvas.insertElement(doc, {
      kind: 'frame',
      bounds: [0, 0, 10, 10],
      style: { stroke: '#fff' },
    })
  );
  fails(note, 'invalid', () =>
    canvas.updateElement(doc, a, { kind: 'shape', locked: true })
  );
});

test('concurrent label and style changes from two people all survive', async t => {
  const left = await setup(t);
  const a = await left.insert(shape(0, 0));
  const b = await left.insert(shape(300, 0));
  const edge = await left.insert({
    kind: 'connector',
    source: { id: a },
    target: { id: b },
    label: 'if ready',
  });
  const right = await setup(t, Y.encodeStateAsUpdate(left.store.spaceDoc));
  left.doc.transact(() =>
    left.canvas.updateElement(left.doc, edge, {
      kind: 'connector',
      label: 'only if ready',
      style: { stroke: '#ff0000' },
    })
  );
  right.doc.transact(() =>
    right.canvas.updateElement(right.doc, edge, {
      kind: 'connector',
      label: 'if ready now',
      endArrow: 'diamond',
    })
  );
  sync(left, right);
  await settled();
  for (const { canvas } of [left, right]) {
    const { label, endArrow, style } = canvas.element(edge);
    assert.equal(label, 'only if ready now');
    assert.equal(endArrow, 'diamond');
    assert.equal(style.stroke, '#ff0000');
  }
  assert.deepEqual(left.data(), right.data());
});

test('connectors join notes, frames, images and free points', async t => {
  const note = await setup(t);
  const { canvas, doc, gfx } = note;
  const [page] = canvas.elements('note');
  const ids = await note.edit(() => {
    const image = canvas.insertImage(doc, {
      sourceId: 'png',
      caption: '',
      size: 1,
      bounds: [0, 0, 50, 50],
    });
    const frame = canvas.insertElement(doc, {
      kind: 'frame',
      bounds: [400, 0, 100, 100],
      children: [],
    });
    const edges = [
      [{ id: page }, { id: image }],
      [{ id: image, position: [1, 0.5] }, { id: frame }],
      [{ at: [0, 900] }, { at: [100, 900] }],
    ].map(([source, target]) =>
      canvas.insertElement(doc, { kind: 'connector', source, target })
    );
    return { image, frame, edges };
  });
  assert.deepEqual(canvas.elements('connector'), ids.edges);
  assert(ids.edges.every(id => gfx.getElementById(id).path.length >= 2));
  assert.deepEqual(canvas.element(ids.edges[2]).source, { at: [0, 900] });
  const image = canvas.element(ids.image);
  assert.deepEqual(image, {
    kind: 'unsupported',
    type: 'affine:image',
    bounds: [0, 0, 50, 50],
    locked: false,
  });
  // Any element can be moved, also one that the SDK does not describe.
  await note.update(ids.image, { kind: 'unsupported', bounds: [0, 9, 50, 50] });
  assert.deepEqual(canvas.element(ids.image).bounds, [0, 9, 50, 50]);
  await note.update(ids.edges[2], {
    kind: 'connector',
    target: { id: ids.frame },
  });
  assert.deepEqual(canvas.element(ids.edges[2]).target, { id: ids.frame });
  for (const target of [{ id: ids.edges[0] }, { id: 'missing' }]) {
    fails(note, target.id === 'missing' ? 'not_found' : 'invalid', () =>
      canvas.insertElement(doc, {
        kind: 'connector',
        source: { at: [0, 0] },
        target,
      })
    );
  }
});

test('groups are created, moved, changed and taken apart in one step', async t => {
  const note = await setup(t);
  const { canvas, doc, surface } = note;
  const { a, b, c, f } = await note.edit(() => {
    const a = canvas.insertElement(doc, shape(0, 0));
    const b = canvas.insertElement(doc, shape(200, 0));
    const c = canvas.insertElement(doc, shape(400, 0));
    const f = canvas.insertElement(doc, {
      kind: 'frame',
      bounds: [-50, -50, 800, 300],
    });
    return { a, b, c, f };
  });
  assert.equal(canvas.element(a).parent, f);
  const g = await note.insert({
    kind: 'group',
    children: [a, b],
    title: 'Pair',
  });
  assert.deepEqual(canvas.element(g), {
    kind: 'group',
    title: 'Pair',
    children: [a, b],
    bounds: [0, 0, 300, 60],
    locked: false,
    parent: f,
  });
  assert.equal(canvas.element(a).parent, g);
  assert.equal(surface.getGroup(a).id, g);
  await note.update(g, { kind: 'group', bounds: [10, 20, 300, 60] });
  assert.deepEqual(canvas.element(b).bounds, [210, 20, 100, 60]);
  await note.update(g, { kind: 'group', children: [b, c], title: 'Other' });
  assert.equal(canvas.element(a).parent, f);
  assert.equal(canvas.element(c).parent, g);
  fails(note, 'invalid', () =>
    canvas.updateElement(doc, g, { kind: 'group', bounds: [0, 0, 1, 1] })
  );
  fails(note, 'conflict', () =>
    canvas.insertElement(doc, { kind: 'group', children: [a, b] })
  );
  assert.equal(
    await note.edit(() => canvas.arrange(doc, [g], { group: false })),
    undefined
  );
  assert.equal(canvas.element(g), undefined);
  assert.deepEqual(canvas.element(b).parent, f);
  assert.deepEqual(canvas.elements('shape'), [a, b, c]);
  const again = await note.edit(() =>
    canvas.arrange(doc, [a, b, c], { group: true, locked: true })
  );
  assert.equal(canvas.locked(again), true);
  assert.equal(canvas.locked(a), true, 'its elements are locked with it');
  fails(note, 'read_only', () =>
    canvas.arrange(doc, [a], { locked: false, order: 'back' })
  );
  await note.edit(() => canvas.arrange(doc, [again], { locked: false }));
  assert.equal(canvas.locked(a), false);
});

test('the drawing order changes for several elements at once', async t => {
  const note = await setup(t);
  const { canvas, doc } = note;
  const ids = await note.edit(() =>
    [0, 1, 2, 3].map(() => canvas.insertElement(doc, shape(0, 0)))
  );
  const order = () =>
    canvas
      .query({ kinds: ['shape'] })
      .map(({ id }) => ids.indexOf(id))
      .reverse()
      .join('');
  const arrange = (list, change) =>
    note.edit(() =>
      canvas.arrange(
        doc,
        list.map(i => ids[i]),
        { order: change }
      )
    );
  assert.equal(order(), '0123');
  await arrange([0, 1], 'front');
  assert.equal(order(), '2301');
  await arrange([0, 1], 'backward');
  assert.equal(order(), '2013');
  await arrange([2, 1], 'forward');
  assert.equal(order(), '0231');
  await arrange([1], 'back');
  assert.equal(order(), '1023');
  // Nothing changes at the end of the list, so nothing is written.
  let updates = 0;
  note.store.spaceDoc.on('update', () => updates++);
  doc.transact(() => canvas.arrange(doc, [ids[3]], { order: 'forward' }));
  assert.equal(updates, 0);
});

test('brush strokes keep their pressure and move as a whole', async t => {
  const note = await setup(t);
  const { canvas, doc } = note;
  const points = [
    [10, 10, 0.2],
    [50, 30, 0.8],
    [90, 10, 0.5],
  ];
  const id = await note.insert({
    kind: 'brush',
    points,
    style: { stroke: '#ff0000', strokeWidth: 4 },
  });
  const seen = canvas.element(id);
  assert.deepEqual(seen.points, points);
  assert.deepEqual(seen.style, { stroke: '#ff0000', strokeWidth: 4 });
  const [x, y, w, h] = seen.bounds;
  await note.update(id, { kind: 'brush', bounds: [x + 100, y, w, h] });
  assert.deepEqual(
    canvas.element(id).points,
    points.map(([px, ...rest]) => [px + 100, ...rest])
  );
  await note.update(id, { kind: 'brush', points: points.slice(0, 2) });
  assert.deepEqual(canvas.element(id).points, points.slice(0, 2));
  fails(note, 'invalid', () =>
    canvas.insertElement(doc, { kind: 'brush', points: [] })
  );
});

test('a mind map is created and changed as a tree', async t => {
  const note = await setup(t);
  const { canvas, doc, surface } = note;
  const texts = ({ text, children = [] }) => [text, ...children.map(texts)];
  const id = await note.insert({
    kind: 'mindmap',
    bounds: [100, 200, 1, 1],
    root: {
      text: 'Root',
      children: [{ text: 'A', children: [{ text: 'A1' }] }, { text: 'B' }],
    },
    layout: 'right',
    theme: 2,
  });
  const map = canvas.element(id);
  assert.deepEqual(texts(map.root), ['Root', ['A', ['A1']], ['B']]);
  assert.deepEqual(map.bounds.slice(0, 2), [100, 200]);
  assert.equal(map.layout, 'right');
  assert.equal(map.theme, 2);
  const [a, b] = map.root.children;
  const left = key => canvas.element(key).bounds[0];
  assert(left(map.root.id) < left(a.id), 'laid out in the same step');
  assert.equal(canvas.element(a.id).parent, id);
  await note.update(id, { kind: 'mindmap', layout: 'left' });
  assert(left(map.root.id) > left(a.id));
  await note.update(id, {
    kind: 'mindmap',
    root: {
      ...map.root,
      children: [{ ...b, children: [{ text: 'B1' }] }, { text: 'C' }],
    },
  });
  const next = canvas.element(id);
  assert.deepEqual(texts(next.root), ['Root', ['B', ['B1']], ['C']]);
  assert.equal(next.root.children[0].id, b.id);
  assert.equal(canvas.element(a.id), undefined);
  assert.equal(surface.getElementsByType('shape').length, 4);
  const [x, y, w, h] = next.bounds;
  await note.update(id, { kind: 'mindmap', bounds: [x + 50, y, w, h] });
  assert.equal(canvas.element(id).bounds[0], x + 50);
  fails(note, 'not_found', () =>
    canvas.updateElement(doc, id, {
      kind: 'mindmap',
      root: { text: 'Root', children: [{ id: 'gone', text: '' }] },
    })
  );
  const peer = nativeNote(Y.encodeStateAsUpdate(note.store.spaceDoc));
  t.after(peer.dispose);
  await settled();
  assert.deepEqual(peer.data(), note.data(), 'a peer has nothing to correct');
});

test('queries find elements by area, point and kind, topmost first', async t => {
  const note = await setup(t);
  const { canvas, doc } = note;
  const [a, b, c] = await note.edit(() => [
    canvas.insertElement(doc, shape(0, 0, { filled: true })),
    canvas.insertElement(doc, shape(50, 0, { filled: true })),
    canvas.insertElement(doc, shape(1000, 0, { filled: true })),
  ]);
  const ids = options => canvas.query(options).map(({ id }) => id);
  assert.deepEqual(ids({ bounds: [0, 0, 200, 200] }), [b, a]);
  assert.deepEqual(ids({ point: [75, 30] }), [b, a]);
  assert.deepEqual(ids({ point: [75, 30], limit: 1 }), [b]);
  assert.deepEqual(ids({ kinds: ['frame'] }), []);
  assert.deepEqual(canvas.query({ point: [1010, 30] }), [
    { id: c, element: canvas.element(c) },
  ]);
  doc.transact(() => {
    canvas.updateElement(doc, c, { kind: 'shape', bounds: [0, 0, 100, 60] });
    const d = canvas.insertElement(doc, shape(0, 0));
    canvas.removeElement(doc, a);
    assert.deepEqual(ids({ bounds: [0, 0, 200, 200] }), [d, c, b]);
    assert.deepEqual(ids({ bounds: [1000, 0, 200, 200] }), []);
  });
  assert.throws(() => canvas.query({ limit: 0 }), { code: 'invalid' });
});

const frame = () => new Promise(resolve => setTimeout(resolve, 150));

test('element changes name each element, its source and what follows it', async t => {
  const note = await setup(t);
  const { canvas, doc, gfx, history, host, store } = note;
  const events = [];
  const seen = async () => {
    await frame();
    return events.splice(0).map(event => ({
      ...event,
      added: event.added.toSorted(),
      changed: event.changed.toSorted(),
    }));
  };
  const listener = canvas.onDidChangeElements(event => events.push(event));
  const own = { source: 'plugin', origin: host.entries.keys().next().value };
  let a, b, edge;
  doc.transact(() => {
    a = canvas.insertElement(doc, shape(0, 0));
    b = canvas.insertElement(doc, shape(300, 0));
    edge = canvas.insertElement(doc, {
      kind: 'connector',
      source: { id: a },
      target: { id: b },
    });
  });
  const ids = [a, b, edge].toSorted();
  const made = { ...own, self: true, added: ids, changed: [], removed: [] };
  assert.deepEqual(await seen(), [made]);
  doc.transact(() =>
    canvas.updateElement(doc, a, { kind: 'shape', bounds: [0, 9, 100, 60] })
  );
  assert.deepEqual(await seen(), [
    { ...made, added: [], changed: [a, edge].toSorted() },
  ]);
  doc.transact(() =>
    canvas.updateElement(doc, a, { kind: 'shape', text: 'Hi' })
  );
  assert.deepEqual(await seen(), [{ ...made, added: [], changed: [a] }]);
  history.undo();
  history.redo();
  const undone = await seen();
  assert.deepEqual(
    undone.map(({ source, changed, self }) => [source, changed, self]),
    [
      ['undo', [a], false],
      ['redo', [a], false],
    ]
  );
  // While the user drags, nothing is shared yet, but the models move.
  const model = gfx.getElementById(b);
  model.stash('xywh');
  model.xywh = '[400,0,100,60]';
  model.xywh = '[500,0,100,60]';
  const user = { source: 'user', self: false, added: [], removed: [] };
  assert.deepEqual(await seen(), [{ ...user, changed: [b, edge].toSorted() }]);
  assert.deepEqual(canvas.element(b).bounds, [500, 0, 100, 60]);
  model.pop('xywh');
  assert.equal((await seen()).length, 1);
  // A frame is a block. Text in a note is not a canvas change of its own.
  const [page] = canvas.elements('note');
  const framed = note.frames.createFrameOnBound({
    serialize: () => '[900,0,50,50]',
    x: 900,
    y: 0,
    w: 50,
    h: 50,
  });
  assert.deepEqual((await seen())[0].added, [framed.id]);
  store.updateBlock(page, { xywh: '[0,-3000,400,200]' });
  assert.deepEqual(await seen(), [{ ...user, changed: [page] }]);
  const peer = await setup(t, Y.encodeStateAsUpdate(store.spaceDoc));
  peer.doc.transact(() => peer.canvas.removeElements(peer.doc, [b, edge]));
  sync(note, peer);
  const [remote] = await seen();
  assert.equal(remote.source, 'remote');
  assert.deepEqual(remote.removed.toSorted(), [b, edge].toSorted());
  // Added and removed before anybody could see it.
  doc.transact(() => canvas.insertElement(doc, shape(0, 0)));
  history.undo();
  const both = await seen();
  assert(both.every(({ added, removed }) => added.length + removed.length));
  doc.transact(() => canvas.removeElement(doc, a));
  listener.dispose();
  assert.deepEqual(await seen(), []);
});

test('a deletion, its Undo and later changes that arrive together are reported', async t => {
  const later = {
    nothing: () => {},
    move: ({ canvas, doc }, id) => {
      const { kind, bounds } = canvas.element(id);
      const [x, y, w, h] = bounds;
      canvas.updateElement(doc, id, { kind, bounds: [x + 40, y + 50, w, h] });
    },
    text: ({ canvas, doc }, id) => {
      const { kind } = canvas.element(id);
      if (kind === 'shape' || kind === 'frame') {
        const field = kind === 'shape' ? 'text' : 'title';
        canvas.updateElement(doc, id, { kind, [field]: 'Later' });
      }
    },
  };
  for (const [what, change] of Object.entries(later)) {
    for (const way of ['delete and undo', 'undo and redo']) {
      const left = await setup(t);
      const { canvas, doc, history } = left;
      const [page] = canvas.elements('note');
      history.stopCapturing();
      const ids = {};
      doc.transact(() => {
        const add = input => canvas.insertElement(doc, input);
        ids.free = add(shape(0, 0));
        ids.grouped = add(shape(300, 0));
        ids.other = add(shape(300, 200));
        ids.group = add({
          kind: 'group',
          children: [ids.grouped, ids.other],
        });
        ids.edge = add({
          kind: 'connector',
          source: { id: ids.free },
          target: { id: ids.grouped },
        });
        ids.note = add({ kind: 'note', bounds: [0, 500, 300, 100] });
        ids.held = add(shape(1020, 20));
        ids.frame = add({
          kind: 'frame',
          bounds: [1000, 0, 400, 400],
          children: [ids.held],
        });
        ids.untouched = add(shape(3000, 0));
      });
      await settled();
      const right = await setup(t, Y.encodeStateAsUpdate(left.store.spaceDoc));
      await settled();
      await frame();
      right.binding.canvasTools = right.binding.editor().canvas;
      const heard = { view: [], document: [] };
      right.canvas.onDidChangeElements(event => heard.view.push(event));
      right.doc.canvas.onDidChangeElements(event => heard.document.push(event));
      const read = () =>
        new Map(
          right.canvas
            .elements()
            .map(id => [id, JSON.stringify(right.canvas.element(id))])
        );
      const before = read();
      const targets = [ids.free, ids.grouped, ids.note, ids.held, ids.frame];
      if (way === 'delete and undo') {
        history.stopCapturing();
        doc.transact(() =>
          canvas.removeElements(doc, [...targets, ids.edge], {
            contents: 'remove',
          })
        );
        history.undo();
      } else {
        history.undo();
        assert.deepEqual(canvas.elements(), [page]);
        history.redo();
      }
      await settled();
      doc.transact(() => targets.forEach(id => change(left, id)));
      await settled();
      sync(left, right);
      await settled();
      await frame();
      const after = read();
      const name = `${what}, ${way}`;
      assert.deepEqual(right.data(), left.data(), name);
      assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort());
      const everything = Object.values(ids);
      const expected =
        way === 'undo and redo'
          ? everything
          : everything.filter(id => id !== ids.other && id !== ids.untouched);
      for (const events of Object.values(heard)) {
        const [event, ...more] = events;
        assert.deepEqual(more, [], name);
        const { added, changed, removed, source, self } = event ?? {};
        assert.deepEqual(
          { added, changed: changed?.toSorted(), removed, source, self },
          {
            added: [],
            changed: expected.toSorted(),
            removed: [],
            source: 'remote',
            self: false,
          },
          name
        );
        for (const [id, value] of after) {
          assert(value === before.get(id) || changed.includes(id), name);
        }
      }
      // What arrived is known: the next change is reported once, as usual.
      heard.view.length = 0;
      doc.transact(() => later.move(left, ids.note));
      sync(left, right);
      await frame();
      assert.deepEqual(
        heard.view.map(({ added, changed, removed }) => [
          added,
          changed,
          removed,
        ]),
        [[[], [ids.note], []]],
        name
      );
    }
  }
});

test('a document changes its canvas in Page mode and without an editor', async t => {
  const note = await setup(t);
  const { doc, canvas, binding, ctx, store } = note;
  binding.canvasTools = binding.editor().canvas;
  const view = binding.view();
  view.mode = 'page';
  assert.equal(ctx.canvas.current(), undefined);
  assert.equal(canvas.active, false);
  const events = [];
  doc.canvas.onDidChangeElements(event => events.push(event));
  const [a, edge] = await note.edit(() => {
    const a = doc.canvas.insertElement(doc, shape(0, 0, { text: 'Page' }));
    const edge = doc.canvas.insertElement(doc, {
      kind: 'connector',
      source: { id: a },
      target: { at: [500, 0] },
      label: 'go',
    });
    return [a, edge];
  });
  await frame();
  assert(events.some(({ added }) => added.includes(a)));
  // The same without an editor, on the store of a note that is only loaded.
  const editor = binding.editor;
  binding.editor = () => undefined;
  binding.notes.editor = () => ({ store, Text: editor().Text });
  assert.deepEqual(doc.canvas.element(a).text, 'Page');
  assert.deepEqual(
    doc.canvas.query({ bounds: [-10, -10, 200, 200] }).map(({ id }) => id),
    [edge, a]
  );
  const b = await note.edit(() => {
    const b = doc.canvas.insertElement(doc, shape(0, 200));
    doc.canvas.insertElement(doc, { kind: 'group', children: [a, b] });
    doc.canvas.arrange(doc, [edge], { order: 'back' });
    return b;
  });
  binding.editor = editor;
  view.mode = 'edgeless';
  const open = await ctx.canvas.open();
  assert.deepEqual(open.element(b), doc.canvas.element(b));
  assert.deepEqual(open.elements(), doc.canvas.elements());
  assert.equal(open.query({ kinds: ['connector', 'shape'] }).at(-1).id, edge);
  const other = {};
  assert.throws(
    () => doc.transact(() => doc.canvas.insertElement(other, shape(0, 0))),
    { code: 'invalid' }
  );
  assert.throws(() => doc.canvas.insertElement(doc, shape(0, 0)), {
    code: 'invalid',
  });
  store.readonly = true;
  assert.throws(
    () => doc.transact(() => doc.canvas.insertElement(doc, shape(0, 0))),
    { code: 'read_only' }
  );
  store.readonly = false;
});

test('doc.canvas uses the editor that is open now', async t => {
  const note = await setup(t);
  const { doc, binding, store } = note;
  binding.canvasTools = binding.editor().canvas;
  const base = binding.editor();
  let gfx = note.gfx;
  binding.editor = () => ({ ...base, gfx });
  const add = x => note.edit(() => doc.canvas.insertElement(doc, shape(x, 0)));
  const all = { bounds: [-1000, -1000, 5000, 2000] };
  const shapes = [await add(0)];
  assert.equal(doc.canvas.query(all).length, 1);
  // The user changes the mode, or closes one of two panes.
  note.std.unmount();
  const next = note.mount();
  t.after(() => next.std.unmount());
  gfx = next.gfx;
  for (const x of [200, 400, 600]) {
    shapes.push(await add(x));
  }
  assert.deepEqual(
    doc.canvas.query(all).map(({ id }) => id),
    shapes.toReversed()
  );
  assert.deepEqual(
    doc.canvas
      .bounds()
      .map(({ id }) => id)
      .filter(id => shapes.includes(id)),
    shapes
  );
  const keys = shapes.map(id => gfx.getElementById(id).index);
  assert.deepEqual(keys, [...new Set(keys)].toSorted());
  assert.equal(store, gfx.doc);
});

test('doc.canvas reports a drag in an editor that opens later', async t => {
  const note = await setup(t);
  const { doc, binding } = note;
  binding.canvasTools = binding.editor().canvas;
  const a = await note.insert(shape(0, 0));
  // Until then, the host has the note in a store of its own.
  const closed = nativeNote(Y.encodeStateAsUpdate(note.store.spaceDoc));
  t.after(closed.dispose);
  const { editor } = binding;
  binding.editor = () => undefined;
  binding.notes.editor = () => ({ store: closed.store, Text: editor().Text });
  const events = [];
  const listener = doc.canvas.onDidChangeElements(e => events.push(e));
  binding.editor = editor;
  binding.viewChanged.emit();
  const drag = async x => {
    const model = note.gfx.getElementById(a);
    model.stash('xywh');
    model.xywh = `[${x},0,100,60]`;
    await frame();
  };
  await drag(300);
  assert.deepEqual(
    events.map(({ changed, source }) => [changed, source]),
    [[[a], 'user']]
  );
  listener.dispose();
  await drag(400);
  assert.equal(events.length, 1);
});
