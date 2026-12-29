import assert from 'node:assert/strict';
import { test } from 'node:test';

import { dependencyId } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';
import {
  Bound,
  ConnectorMode,
  nativeCanvas,
  nativeNote,
  settled,
  ShapeType,
  sync,
} from './native-fixture.mjs';
import { i18n } from './ui-fixture.mjs';

const { prepareAIEdit } = await loadModule(
  '../src/ai-edits.ts',
  {},
  { '@affine/i18n': i18n }
);

const shape = (x, y, text = 'Step') => ({
  kind: 'shape',
  shape: 'rect',
  bounds: [x, y, 100, 60],
  text,
});
const frame = (x, y, w, h, title = 'Frame') => ({
  kind: 'frame',
  bounds: [x, y, w, h],
  title,
});
const link = (source, target, mode = 'straight') => ({
  kind: 'connector',
  source: { id: source },
  target: { id: target },
  mode,
});
const picture = bounds => ({ sourceId: 'png', caption: '', size: 1, bounds });

async function setup(t, update) {
  const note = await nativeCanvas(t, update);
  const { doc, canvas, frames, history, surface, crud, gfx } = note;
  // One plugin transaction, then everything the editor does in response.
  const edit = async fn => {
    let result;
    doc.transact(() => {
      result = fn();
    });
    await settled();
    return result;
  };
  return {
    ...note,
    edit,
    insert: (...inputs) =>
      edit(() => inputs.map(input => canvas.insertElement(doc, input))),
    // What the user draws: a frame, and an arrow between any two elements.
    draw: (x, y, w, h) => {
      const { id } = frames.createFrameOnBound(new Bound(x, y, w, h));
      history.stopCapturing();
      return id;
    },
    join: async (source, target, props) => {
      const id = crud.addElement('connector', {
        source: { id: source },
        target: { id: target },
        ...props,
      });
      await settled();
      history.stopCapturing();
      return id;
    },
    // Grouping takes elements out of their frame. The group then joins it, but
    // not if its centre is over a frame it holds: name the frame in that case.
    group: async (ids, outer) => {
      for (const model of ids.map(id => gfx.getElementById(id))) {
        model.group?.removeChildren([model]);
      }
      const id = surface.addElement({
        type: 'group',
        title: new Y.Text('Group'),
        children: Object.fromEntries(ids.map(key => [key, true])),
      });
      await settled();
      if (outer) {
        const [holder, model] = [outer, id].map(key => gfx.getElementById(key));
        frames.addElementsToFrame(holder, [model]);
      }
      history.stopCapturing();
      return id;
    },
    children: id => canvas.element(id).children.toSorted(),
  };
}

// The change is one Undo step, and Undo and Redo restore the exact data.
async function oneStep({ history, data }, change) {
  history.stopCapturing();
  const steps = history.undoStack.length;
  const before = data();
  const result = await change();
  const after = data();
  assert.notDeepEqual(after, before);
  assert.equal(history.undoStack.length, steps + 1);
  history.undo();
  await settled();
  assert.deepEqual(data(), before);
  history.redo();
  await settled();
  assert.deepEqual(data(), after);
  assert.equal(history.undoStack.length, steps + 1);
  return result;
}

const dangling = ({ surface, gfx }) =>
  surface
    .getElementsByType('connector')
    .filter(({ source, target }) =>
      [source, target].some(end => end.id && !gfx.getElementById(end.id))
    );

test('native canvas elements enforce endpoint, ownership, permissions, locks and undo boundaries', async t => {
  const { ctx, doc, gfx, store, history, host } = await nativeCanvas(t);
  const canvas = ctx.canvas.current();
  const model = key => gfx.getElementById(key);
  const input = {
    kind: 'shape',
    shape: 'diamond',
    bounds: [0, 0, 100, 60],
    text: 'Start',
  };
  const frame = { kind: 'frame', bounds: [-20, -20, 400, 200], title: 'Draft' };
  const foreign = await (await host.activate(dependencyId)).docs.current();
  assert.throws(() => canvas.insertElement(doc, input), /transact/);
  assert.throws(
    () => foreign.transact(() => canvas.insertElement(foreign, input)),
    /this plugin/
  );
  for (const invalid of [
    { ...input, bounds: [0, 0, 0, 1] },
    { ...input, shape: 'unknown' },
    { ...input, index: 'xy' },
    { ...frame, bounds: [Infinity, 1, 1, 1] },
  ]) {
    assert.throws(() => doc.transact(() => canvas.insertElement(doc, invalid)));
  }
  assert.deepEqual(canvas.elements(), canvas.elements('note'));
  let a, b, edge, f;
  doc.transact(() => {
    a = canvas.insertElement(doc, input);
    b = canvas.insertElement(doc, {
      ...input,
      shape: 'ellipse',
      bounds: [200, 0, 100, 60],
    });
    f = canvas.insertElement(doc, frame);
  });
  assert.partialDeepStrictEqual(canvas.element(f), {
    ...frame,
    children: [a, b],
  });
  assert(model(a).index < model(b).index);
  assert(model(f).props.index < model(a).index);
  assert.deepEqual(canvas.elements('shape'), [a, b]);
  const link = {
    kind: 'connector',
    source: { id: a, position: [1, 0.5] },
    target: { id: b },
    mode: 'curve',
  };
  doc.transact(() => {
    edge = canvas.insertElement(doc, link);
    assert.deepEqual(canvas.elements('connector'), [edge]);
    assert.throws(() => canvas.removeElement(doc, a), /Disconnect/);
  });
  const detached = canvas.element(edge);
  detached.source.position[0] = 0;
  assert.partialDeepStrictEqual(canvas.element(edge), link);
  assert.throws(
    () => doc.transact(() => canvas.removeElement(doc, a)),
    /Disconnect/
  );
  assert.throws(
    () => doc.transact(() => canvas.updateElement(doc, a, frame)),
    /kind/
  );
  assert.throws(
    () =>
      doc.transact(() =>
        canvas.insertElement(doc, { ...link, target: { id: a } })
      ),
    /distinct/
  );
  model(b).lock();
  assert.throws(
    () => doc.transact(() => canvas.updateElement(doc, b, input)),
    /locked/
  );
  assert.throws(
    () => doc.transact(() => canvas.insertElement(doc, link)),
    /unlocked/
  );
  model(b).unlock();
  doc.transact(() => {
    canvas.updateElement(doc, edge, { ...link, mode: 'straight' });
    canvas.updateElement(doc, a, { ...input, text: 'Next' });
    canvas.updateElement(doc, f, { ...frame, title: 'Ready' });
  });
  assert.equal(canvas.element(edge).mode, 'straight');
  assert.equal(canvas.element(a).text, 'Next');
  assert.equal(canvas.element(f).title, 'Ready');
  history.undo();
  assert.equal(canvas.element(edge).mode, 'curve');
  assert.equal(canvas.element(a).text, 'Start');
  assert.equal(canvas.element(f).title, 'Draft');
  store.readonly = true;
  assert.throws(
    () => doc.transact(() => canvas.removeElement(doc, edge)),
    /Read-only/
  );
  store.readonly = false;
  doc.transact(() => {
    canvas.removeElement(doc, edge);
    canvas.removeElement(doc, a);
    assert.throws(() => canvas.insertElement(doc, link), /unlocked/);
    canvas.removeElement(doc, b);
    canvas.removeElement(doc, f);
  });
  assert.deepEqual(canvas.elements(), canvas.elements('note'));
});

test('shapes, routes and frames are the native ones the editor names', async t => {
  const note = await setup(t);
  const { doc, canvas, surface, store } = note;
  for (const name of Object.values(ShapeType)) {
    const [id] = await note.insert({ ...shape(0, 0), shape: name });
    assert.equal(surface.getElementById(id).shapeType, name);
  }
  const [a, b] = canvas.elements('shape');
  for (const [name, mode] of [
    ['straight', ConnectorMode.Straight],
    ['orthogonal', ConnectorMode.Orthogonal],
    ['curve', ConnectorMode.Curve],
  ]) {
    const [id] = await note.insert(link(a, b, name));
    const edge = surface.getElementById(id);
    assert.equal(edge.mode, mode);
    assert(edge.path.length >= 2);
    assert.equal(canvas.element(id).mode, name);
    await note.edit(() => canvas.removeElement(doc, id));
  }
  const [f] = await note.insert(frame(0, 0, 500, 500, 'Native'));
  const { props } = store.getBlock(f).model;
  assert.equal(props.title.toString(), 'Native');
  assert.equal(props.xywh, '[0,0,500,500]');
  assert.equal(Object.keys(props.childElementIds).length, 4);
});

test('a diagram drawn inside a frame is one Undo step and joins the frame', async t => {
  const note = await setup(t);
  const outer = note.draw(0, 0, 800, 600);
  const { doc, canvas } = note;
  const first = await note.insert(shape(10, 300));
  const ids = await oneStep(note, () =>
    note.edit(() => {
      const a = canvas.insertElement(doc, shape(10, 10));
      const b = canvas.insertElement(doc, shape(300, 10));
      const edge = canvas.insertElement(doc, link(a, b, 'orthogonal'));
      assert.deepEqual(note.children(outer), [...first, a, b, edge].sort());
      return [a, b, edge];
    })
  );
  assert.deepEqual(note.children(outer), [...first, ...ids].sort());
  // Images and nested frames join on the same terms.
  const [image, inner] = await oneStep(note, () =>
    note.edit(() => [
      canvas.insertImage(doc, picture([400, 300, 50, 50])),
      canvas.insertElement(doc, frame(500, 300, 100, 100)),
    ])
  );
  assert.deepEqual(
    note.children(outer),
    [...first, ...ids, image, inner].sort()
  );
});

test('an accepted AI diagram inside a frame is one Undo step', async t => {
  const note = await setup(t);
  const outer = note.draw(-50, -50, 800, 600);
  const [existing] = await note.insert(shape(600, 400));
  const prepared = await prepareAIEdit(note.binding, 'reviewed-ai')(
    { docId: 'note', workspaceId: 'notes' },
    {
      summary: 'Draw',
      operations: [
        {
          type: 'canvas.connector',
          key: 'edge',
          source: { key: 'start' },
          target: { key: 'end' },
          mode: 'curve',
        },
        {
          type: 'canvas.connector',
          key: 'other',
          source: { key: 'end' },
          target: { id: existing },
          mode: 'orthogonal',
        },
        {
          type: 'canvas.shape',
          key: 'start',
          shape: 'ellipse',
          bounds: [0, 0, 120, 80],
        },
        {
          type: 'canvas.shape',
          key: 'end',
          shape: 'diamond',
          bounds: [250, 100, 120, 80],
        },
      ],
    },
    new AbortController().signal
  );
  let updates = 0;
  await oneStep(note, async () => {
    note.store.spaceDoc.on('update', () => updates++);
    prepared.apply();
    await settled();
    assert.equal(updates, 1);
  });
  prepared.dispose();
  assert.equal(note.children(outer).length, 5);
});

test('membership matches the editor for every route, overlap and lock', async t => {
  const note = await setup(t);
  const { doc, canvas, surface, frames } = note;
  // Several overlapping frames, one of them locked, with no simple centres.
  for (const [x, y, w, h] of [
    [0, 0, 400, 300],
    [250, 150, 500, 400],
    [600, -200, 300, 500],
    [100, 400, 260, 300],
  ]) {
    note.draw(x, y, w, h);
  }
  frames.frames[2].lock();
  note.history.stopCapturing();
  let seed = 7;
  const random = max => {
    seed = (seed * 48271) % 2147483647;
    return seed % max;
  };
  let joined = 0;
  for (let round = 0; round < 40; round++) {
    const ids = await oneStep(note, () =>
      note.edit(() => {
        const kinds = ['rect', 'ellipse', 'diamond', 'triangle'];
        const [a, b] = [0, 1].map(() =>
          canvas.insertElement(doc, {
            ...shape(random(900) - 100, random(900) - 200),
            shape: kinds[random(4)],
          })
        );
        const ends = [{ id: a }, { id: b }].map(end =>
          random(2)
            ? { ...end, position: [random(11) / 10, random(11) / 10] }
            : end
        );
        const edge = canvas.insertElement(doc, {
          kind: 'connector',
          source: ends[0],
          target: ends[1],
          mode: ['straight', 'orthogonal', 'curve'][random(3)],
        });
        return [a, b, edge];
      })
    );
    for (const id of ids) {
      const model = surface.getElementById(id);
      const under = frames.getFrameFromPoint(model.elementBound.center);
      const expected = under && !under.isLocked() ? under.id : null;
      assert.equal(model.group?.id ?? null, expected);
      joined += expected ? 1 : 0;
    }
  }
  assert(joined > 20 && joined < 120, String(joined));
});

test('elements follow the final position of the transaction that creates them', async t => {
  const note = await setup(t);
  const { doc, canvas } = note;
  const outer = note.draw(0, 0, 400, 400);
  const [a, b, edge, image, late] = await oneStep(note, () =>
    note.edit(() => {
      const a = canvas.insertElement(doc, shape(1000, 0));
      const b = canvas.insertElement(doc, shape(10, 10));
      const edge = canvas.insertElement(doc, link(a, b));
      const image = canvas.insertImage(doc, picture([1000, 200, 50, 50]));
      canvas.updateElement(doc, a, { kind: 'shape', bounds: [10, 200, 90, 9] });
      canvas.updateElement(doc, b, { kind: 'shape', bounds: [200, 9, 90, 90] });
      canvas.updateImage(doc, image, picture([300, 300, 50, 50]));
      // A frame drawn last takes the centre of shapes it does not contain.
      const c = canvas.insertElement(doc, shape(2000, 0));
      const late = canvas.insertElement(doc, frame(2020, -50, 500, 500));
      assert.deepEqual(note.children(late), [c]);
      return [a, b, edge, image, late];
    })
  );
  assert.deepEqual(note.children(outer), [a, b, edge, image].sort());
  assert.equal(note.children(late).length, 1);
});

test('one frame holds a new image, however deep it is nested', async t => {
  const note = await setup(t);
  const { doc, canvas } = note;
  const outer = note.draw(0, 0, 800, 600);
  const [image, inner, middle] = await oneStep(note, () =>
    note.edit(() => [
      canvas.insertImage(doc, picture([100, 100, 50, 50])),
      canvas.insertElement(doc, frame(50, 50, 200, 200)),
      canvas.insertElement(doc, frame(20, 20, 400, 400)),
    ])
  );
  // Redo has just brought all three back.
  assert.deepEqual(note.children(outer), [middle]);
  assert.deepEqual(note.children(middle), [inner]);
  assert.deepEqual(note.children(inner), [image]);
});

test('a new frame can lie over the centre of a frame it contains', async t => {
  const note = await setup(t);
  const { doc, canvas } = note;
  const outer = note.draw(-500, -500, 3000, 3000);
  const around = note.draw(0, 0, 1000, 1000);
  const [inner] = await note.insert(frame(100, 100, 300, 300));
  // The centre of the new frame is over the one that it is told to hold.
  const [holder] = await oneStep(note, () =>
    note.insert({ ...frame(50, 50, 400, 100), children: [inner] })
  );
  assert.deepEqual(note.children(holder), [inner]);
  assert.deepEqual(note.children(around), [holder]);
  assert.deepEqual(note.children(outer), [around]);
  // The holder can also be a frame that has no model yet.
  const chain = await oneStep(note, () =>
    note.edit(() => {
      const top = canvas.insertElement(doc, frame(100, 700, 300, 300));
      const middle = canvas.insertElement(doc, {
        ...frame(4000, 0, 50, 50),
        children: [inner],
      });
      canvas.updateElement(doc, top, {
        kind: 'frame',
        bounds: [150, 150, 100, 400],
        children: [middle],
      });
      return [top, middle];
    })
  );
  assert.deepEqual(note.children(chain[0]), [chain[1]]);
  assert.deepEqual(note.children(chain[1]), [inner]);
  assert.deepEqual(note.children(inner), []);
  // Both are new here, and the later one is on top.
  const [first, second] = await oneStep(note, () =>
    note.edit(() => {
      const first = canvas.insertElement(doc, frame(500, 500, 400, 400));
      return [first, canvas.insertElement(doc, frame(550, 550, 300, 300))];
    })
  );
  assert(note.children(around).includes(first));
  assert.deepEqual(note.children(first), [second]);
});

test('what is added and removed in one transaction leaves nothing behind', async t => {
  const note = await setup(t);
  const { doc, canvas, surface, gfx } = note;
  const [kept] = await note.insert(shape(0, 0));
  const before = gfx.gfxElements.map(({ id }) => id).sort();
  await note.edit(() => {
    const a = canvas.insertElement(doc, shape(10, 10));
    const edge = canvas.insertElement(doc, link(kept, a));
    canvas.removeElements(doc, [a, edge]);
  });
  assert.deepEqual(
    surface.elementModels.map(({ id }) => id),
    [kept]
  );
  assert.deepEqual(surface.getElementsByType('connector'), []);
  await oneStep(note, () => note.edit(() => canvas.removeElement(doc, kept)));
  note.history.undo();
  await settled();
  assert.deepEqual(gfx.gfxElements.map(({ id }) => id).sort(), before);
});

test('new frames are presented in insertion order after existing ones', async t => {
  const note = await setup(t);
  const { doc, canvas, frames, crud } = note;
  const first = note.draw(-500, 0, 100, 100);
  const ids = await note.insert(
    ...[0, 1, 2, 3, 4].map(i => frame(i * 200, 0, 100, 100, `Slide ${i}`))
  );
  const presented = () => frames.frames.map(({ id }) => id);
  assert.deepEqual(presented(), [first, ...ids]);
  assert.deepEqual(canvas.elements('frame'), [first, ...ids]);
  // A plugin can place a slide, and only the moved slides are rewritten.
  const order = () =>
    Object.fromEntries(
      frames.frames.map(({ id, props }) => [id, props.presentationIndex])
    );
  const before = order();
  const [a, b, c, d, e] = ids;
  await oneStep(note, () =>
    note.edit(() => canvas.orderFrames(doc, [first, e, a, b, c, d]))
  );
  assert.deepEqual(presented(), [first, e, a, b, c, d]);
  assert.deepEqual({ ...order(), [e]: before[e] }, before);
  // Frames left out keep their places.
  await note.edit(() => canvas.orderFrames(doc, [d, first]));
  assert.deepEqual(presented(), [d, e, a, b, c, first]);
  assert.deepEqual(canvas.elements('frame'), presented());
  crud.addElement('shape', { shapeType: 'rect', xywh: '[0,0,1,1]' });
  const [some] = canvas.elements('shape');
  for (const [wrong, code] of [
    [[a, a], 'invalid'],
    [[some], 'not_found'],
    [['missing'], 'not_found'],
  ]) {
    assert.throws(() => doc.transact(() => canvas.orderFrames(doc, wrong)), {
      code,
    });
  }
  note.store.getBlock(a).model.lock();
  assert.throws(() => doc.transact(() => canvas.orderFrames(doc, [b, a])), {
    code: 'read_only',
  });
  assert.deepEqual(presented(), [d, e, a, b, c, first]);
});

test('a frame around existing elements holds and moves them', async t => {
  const note = await setup(t);
  const { doc, canvas, surface, store, gfx } = note;
  const [a, b, partly, away, held] = await note.insert(
    shape(100, 100),
    shape(300, 100),
    shape(450, 100),
    shape(900, 900),
    shape(100, 300)
  );
  const edge = await note.join(a, b);
  const members = await Promise.all(
    [shape(200, 200), shape(200, 260)].map(input => note.insert(input))
  );
  const group = await note.group(members.flat());
  surface.getElementById(held).lock();
  const text = store.addBlock(
    'affine:edgeless-text',
    { xywh: '[60,400,80,40]' },
    surface.id
  );
  note.history.stopCapturing();
  const [f] = await oneStep(note, () =>
    note.insert(frame(50, 50, 450, 500, 'Section'))
  );
  assert.deepEqual(note.children(f), [a, b, edge, group, text].sort());
  // An existing frame takes over what the plugin lists.
  await oneStep(note, () =>
    note.edit(() =>
      canvas.updateElement(doc, f, {
        kind: 'frame',
        children: [a, b, edge, group, text, partly],
      })
    )
  );
  assert.equal(surface.getElementById(partly).group.id, f);
  // Contents stay behind unless the plugin asks for them.
  const at = id => JSON.parse(gfx.getElementById(id).xywh).slice(0, 2);
  await note.edit(() =>
    canvas.updateElement(doc, f, { kind: 'frame', bounds: [40, 40, 450, 500] })
  );
  assert.deepEqual(at(a), [100, 100]);
  await oneStep(note, () =>
    note.edit(() =>
      canvas.updateElement(doc, f, {
        kind: 'frame',
        bounds: [1040, 140, 450, 500],
        moveContents: true,
      })
    )
  );
  assert.deepEqual(at(a), [1100, 200]);
  assert.deepEqual(at(partly), [1450, 200]);
  assert.deepEqual(at(text), [1060, 500]);
  assert.deepEqual(at(members[0][0]), [1200, 300]);
  assert.deepEqual(at(group), [1200, 300]);
  assert.deepEqual(at(away), [900, 900]);
  assert.deepEqual(at(held), [100, 300]);
  assert.equal(at(edge)[0], 1200);
  // Locked contents hold the frame in place.
  surface.getElementById(b).lock();
  const before = note.data();
  assert.throws(
    () =>
      doc.transact(() =>
        canvas.updateElement(doc, f, {
          kind: 'frame',
          bounds: [0, 0, 450, 500],
          moveContents: true,
        })
      ),
    { code: 'read_only' }
  );
  assert.deepEqual(note.data(), before);
});

test('frame contents can be named, released and nested', async t => {
  const note = await setup(t);
  const { doc, canvas, surface, crud } = note;
  const [a, b, c] = await note.insert(
    shape(100, 100),
    shape(300, 100),
    shape(2000, 0)
  );
  const [outer] = await note.insert({
    ...frame(0, 0, 1000, 1000),
    children: [a, c],
  });
  assert.deepEqual(note.children(outer), [a, c].sort());
  assert.equal(surface.getElementById(b).group, null);
  // A nested frame takes elements over from the frame around it.
  const [inner] = await oneStep(note, () =>
    note.insert(frame(50, 50, 200, 200))
  );
  assert.deepEqual(note.children(inner), [a]);
  assert.deepEqual(note.children(outer), [c, inner].sort());
  // What leaves the nested frame stays in the outer one.
  await oneStep(note, () =>
    note.edit(() =>
      canvas.updateElement(doc, inner, { kind: 'frame', children: [b] })
    )
  );
  assert.deepEqual(note.children(inner), [b]);
  assert.deepEqual(note.children(outer), [a, c, inner].sort());
  // Naming the surrounding frame turns the nesting around.
  const [around] = await note.insert({
    ...frame(400, 400, 50, 50),
    children: [outer],
  });
  assert.deepEqual(note.children(around), [outer]);
  assert(!note.children(outer).includes(around));

  const [x, y] = await note.insert(shape(5000, 0), shape(5200, 0));
  await note.group([x, y]);
  const before = note.data();
  for (const [children, code] of [
    [[a, a], 'invalid'],
    [[inner], 'invalid'],
    [[outer], 'invalid'],
    [['missing'], 'not_found'],
    [[surface.id], 'not_found'],
    [[x], 'conflict'],
  ]) {
    assert.throws(
      () =>
        doc.transact(() =>
          canvas.updateElement(doc, inner, { kind: 'frame', children })
        ),
      { code },
      String(children)
    );
  }
  surface.getElementById(c).lock();
  assert.throws(
    () =>
      doc.transact(() =>
        canvas.updateElement(doc, inner, { kind: 'frame', children: [c] })
      ),
    { code: 'read_only' }
  );
  surface.getElementById(c).unlock();
  assert.deepEqual(note.data(), before);
  // A locked element does not leave its frame.
  surface.getElementById(b).lock();
  const refuse = patch => {
    const state = note.data();
    assert.throws(
      () =>
        doc.transact(() =>
          canvas.updateElement(doc, inner, { kind: 'frame', ...patch })
        ),
      { code: 'read_only' }
    );
    assert.deepEqual(note.data(), state);
  };
  refuse({ children: [] });
  surface.getElementById(b).unlock();
  // Nor does one move because its group joins the frame.
  const { group } = surface.getElementById(x);
  surface.getElementById(x).lock();
  assert.equal(group.isLocked(), false);
  refuse({
    children: [group.id],
    bounds: [0, 0, 200, 200],
    moveContents: true,
  });
  surface.getElementById(x).unlock();
  // A note is canvas content too, a paragraph is not.
  const [page] = note.store.getBlocksByFlavour('affine:note');
  const [paragraph] = note.store.getBlocksByFlavour('affine:paragraph');
  await note.edit(() =>
    canvas.updateElement(doc, inner, { kind: 'frame', children: [page.id] })
  );
  assert.deepEqual(note.children(inner), [page.id]);
  assert.throws(
    () =>
      doc.transact(() =>
        canvas.updateElement(doc, inner, {
          kind: 'frame',
          children: [paragraph.id],
        })
      ),
    { code: 'not_found' }
  );
  assert(crud.getElementById(page.id));
});

test('removal covers attached connectors for shapes, images and frames', async t => {
  const note = await setup(t);
  const { doc, canvas, store, gfx } = note;
  const [page] = store.getBlocksByFlavour('affine:note');
  for (const kind of ['shape', 'image', 'frame']) {
    for (const joined of ['shape', 'note']) {
      const [other, target] = await note.edit(() => [
        joined === 'shape' ? canvas.insertElement(doc, shape(0, 0)) : page.id,
        kind === 'image'
          ? canvas.insertImage(doc, picture([600, 0, 50, 50]))
          : canvas.insertElement(
              doc,
              kind === 'shape' ? shape(600, 0) : frame(600, 0, 100, 100)
            ),
      ]);
      const edge = await note.join(other, target);
      const before = note.data();
      const remove = options =>
        kind === 'image'
          ? canvas.removeImage(doc, target, options)
          : canvas.removeElement(doc, target, options);
      assert.throws(() => doc.transact(() => remove()), {
        code: 'conflict',
        message: /Disconnect/,
      });
      gfx.getElementById(edge).lock();
      assert.throws(
        () => doc.transact(() => remove({ connectors: 'remove' })),
        { code: 'read_only' }
      );
      gfx.getElementById(edge).unlock();
      assert.deepEqual(note.data(), before);
      await oneStep(note, () =>
        note.edit(() => remove({ connectors: 'remove' }))
      );
      assert.equal(gfx.getElementById(edge), null);
      assert(gfx.getElementById(other));
      assert.deepEqual(dangling(note), []);
      if (joined === 'shape') {
        await note.edit(() => canvas.removeElement(doc, other));
      }
    }
  }
  // Any connector can be removed on its own, whatever it joins.
  const image = await note.edit(() =>
    canvas.insertImage(doc, picture([0, 0, 50, 50]))
  );
  const edge = await note.join(page.id, image);
  assert.deepEqual(canvas.element(edge).target, { id: image });
  await note.edit(() => {
    canvas.removeElement(doc, edge);
    // The index of the editor still lists it until the transaction ends.
    canvas.removeImage(doc, image);
  });
  assert.equal(gfx.getElementById(image), null);
});

test('a populated frame is removed with or without its contents', async t => {
  for (const contents of ['keep', 'remove']) {
    const note = await setup(t);
    const { doc, canvas, store, surface, gfx } = note;
    const outer = note.draw(-500, -500, 3000, 3000);
    const [f] = await note.insert(frame(0, 0, 900, 900));
    const [a, b, c, d] = await note.insert(
      shape(10, 10),
      shape(300, 10),
      shape(10, 300),
      shape(300, 300)
    );
    const group = await note.group([c, d]);
    const [nested] = await note.insert(frame(500, 500, 200, 200));
    const [deep] = await note.insert(shape(520, 520));
    const text = store.addBlock(
      'affine:edgeless-text',
      { xywh: '[700,100,80,40]' },
      surface.id
    );
    await note.edit(() =>
      canvas.updateElement(doc, f, {
        kind: 'frame',
        children: [a, b, group, nested, text],
      })
    );
    const [outside] = await note.insert(shape(1500, 0));
    const edge = await note.join(deep, outside);
    const inner = [a, b, group, nested, text];
    const before = note.data();
    assert.throws(() => doc.transact(() => canvas.removeElement(doc, f)), {
      code: 'conflict',
      message: /not empty/,
    });
    if (contents === 'remove') {
      assert.throws(
        () => doc.transact(() => canvas.removeElement(doc, f, { contents })),
        { code: 'conflict', message: /Disconnect/ }
      );
      surface.getElementById(deep).lock();
      assert.throws(
        () => doc.transact(() => canvas.removeElement(doc, f, { contents })),
        { code: 'read_only' }
      );
      surface.getElementById(deep).unlock();
    }
    assert.deepEqual(note.data(), before);
    note.history.stopCapturing();
    await oneStep(note, () =>
      note.edit(() =>
        canvas.removeElement(doc, f, { contents, connectors: 'remove' })
      )
    );
    assert.equal(canvas.element(f), undefined);
    assert(gfx.getElementById(outside));
    assert.deepEqual(dangling(note), []);
    if (contents === 'keep') {
      for (const id of inner) {
        assert.equal(gfx.getElementById(id).group.id, outer);
      }
      assert(gfx.getElementById(edge));
      assert.deepEqual(note.children(nested), [deep]);
    } else {
      for (const id of [...inner, c, d, deep, edge]) {
        assert.equal(gfx.getElementById(id), null);
      }
      assert(!note.children(outer).some(id => inner.includes(id)));
    }
  }
});

test('a plugin removes several elements it drew, in any order', async t => {
  const note = await setup(t);
  const { doc, canvas, surface, gfx } = note;
  const [f, a, b, edge] = await note.edit(() => {
    const f = canvas.insertElement(doc, frame(0, 0, 900, 900));
    const a = canvas.insertElement(doc, shape(10, 10));
    const b = canvas.insertElement(doc, shape(300, 10));
    return [f, a, b, canvas.insertElement(doc, link(a, b))];
  });
  for (const ids of [
    [f, a, b, edge],
    [edge, b, a, f],
  ]) {
    await oneStep(note, () => note.edit(() => canvas.removeElements(doc, ids)));
    assert.deepEqual(canvas.elements(), canvas.elements('note'));
    note.history.undo();
    await settled();
    assert.equal(canvas.elements().length, 5);
  }
  // One bad ID leaves everything in place.
  const before = note.data();
  for (const [ids, code] of [
    [[a, b, edge, 'missing'], 'not_found'],
    [[surface.id], 'not_found'],
    [[''], 'invalid'],
  ]) {
    assert.throws(() => doc.transact(() => canvas.removeElements(doc, ids)), {
      code,
    });
  }
  assert.throws(
    () => doc.transact(() => canvas.removeElements(doc, [a], { deep: true })),
    { code: 'invalid' }
  );
  assert.deepEqual(note.data(), before);
  // A group without elements goes with its last one, in the same step.
  const [x, y] = await note.insert(shape(2000, 0), shape(2200, 0));
  const group = await note.group([x, y]);
  const tie = await note.join(a, group);
  assert.throws(() => doc.transact(() => canvas.removeElements(doc, [x, y])), {
    message: /Disconnect/,
  });
  await oneStep(note, () =>
    note.edit(() => {
      canvas.removeElement(doc, x);
      canvas.removeElement(doc, y, { connectors: 'remove' });
    })
  );
  assert.equal(gfx.getElementById(group), null);
  assert.equal(gfx.getElementById(tie), null);
});

test('mind map nodes refuse generic changes and stay whole', async t => {
  const note = await setup(t);
  const { doc, canvas, surface } = note;
  const id = surface.addElement({
    type: 'mindmap',
    children: {
      text: 'Root',
      children: [
        { text: 'Branch', children: [{ text: 'Leaf' }, { text: 'Leaf 2' }] },
        { text: 'Other' },
      ],
    },
  });
  await settled();
  note.history.stopCapturing();
  const map = surface.getElementById(id);
  const steps = note.history.undoStack.length;
  const before = note.data();
  for (const node of map.childIds) {
    assert.equal(canvas.element(node).kind, 'shape');
    for (const change of [
      () => canvas.removeElement(doc, node),
      () => canvas.removeElements(doc, map.childIds),
      () => canvas.updateElement(doc, node, { kind: 'shape', text: 'New' }),
    ]) {
      assert.throws(() => doc.transact(change), {
        code: 'conflict',
        message: /mind map/,
      });
    }
  }
  await settled();
  assert.deepEqual(note.data(), before);
  assert.equal(note.history.undoStack.length, steps);
  assert.equal(map.childIds.length, 5);
  // It is still content of a frame: as a whole it moves, or goes in one step.
  const { x, y, w, h } = map.elementBound;
  const [f] = await note.insert(frame(x - 50, y - 50, w + 100, h + 100));
  assert.deepEqual(note.children(f), [id]);
  await oneStep(note, () =>
    note.edit(() =>
      canvas.updateElement(doc, f, {
        kind: 'frame',
        bounds: [x + 950, y - 50, w + 100, h + 100],
        moveContents: true,
      })
    )
  );
  assert.equal(map.elementBound.x, x + 1000);
  await oneStep(note, () =>
    note.edit(() => canvas.removeElement(doc, f, { contents: 'remove' }))
  );
  assert.equal(surface.elementModels.length, 0);
});

test('images and frames can be read, changed and removed where they are created', async t => {
  const note = await setup(t);
  const { doc, canvas, store } = note;
  const [image, f, a] = await oneStep(note, () =>
    note.edit(() => {
      const image = canvas.insertImage(doc, picture([0, 0, 50, 50]));
      const f = canvas.insertElement(doc, frame(100, 0, 100, 100, 'Draft'));
      const a = canvas.insertElement(doc, shape(1000, 0));
      assert(canvas.contains(image) && canvas.contains(f));
      assert.equal(canvas.locked(image), false);
      assert.deepEqual(canvas.blocks('affine:image'), [image]);
      assert.deepEqual(canvas.elements('frame'), [f]);
      assert.partialDeepStrictEqual(canvas.element(f), {
        ...frame(100, 0, 100, 100, 'Draft'),
        children: [],
      });
      canvas.updateImage(doc, image, picture([10, 10, 60, 60]));
      canvas.replaceImageSource(doc, image, 'other');
      canvas.updateElement(doc, f, {
        kind: 'frame',
        title: 'Final',
        bounds: [100, 0, 300, 300],
        children: [a],
      });
      const gone = canvas.insertImage(doc, picture([0, 0, 5, 5]));
      canvas.removeImage(doc, gone);
      assert.throws(() => canvas.removeImage(doc, gone), { code: 'not_found' });
      const empty = canvas.insertElement(doc, frame(0, 900, 100, 100));
      canvas.removeElement(doc, empty);
      canvas.orderFrames(doc, [f]);
      return [image, f, a];
    })
  );
  assert.deepEqual(doc.image(image), {
    sourceId: 'other',
    caption: '',
    bounds: [10, 10, 60, 60],
  });
  assert.partialDeepStrictEqual(canvas.element(f), {
    ...frame(100, 0, 300, 300, 'Final'),
    children: [a],
  });
  assert.equal(store.getBlock(f).model.props.title.toString(), 'Final');
  assert.deepEqual(canvas.elements('frame'), [f]);
});

test('updates write only what changed and can require a known state', async t => {
  const note = await setup(t);
  const { doc, canvas } = note;
  const [a, f] = await note.insert(shape(0, 0), frame(500, 0, 100, 100));
  const seen = canvas.element(a);
  await oneStep(note, () =>
    note.edit(() =>
      canvas.updateElement(doc, a, { kind: 'shape', filled: true }, seen)
    )
  );
  assert.deepEqual(canvas.element(a), { ...seen, filled: true });
  const before = note.data();
  assert.throws(
    () =>
      doc.transact(() =>
        canvas.updateElement(doc, a, { kind: 'shape', text: 'New' }, seen)
      ),
    { code: 'stale' }
  );
  assert.throws(
    () =>
      doc.transact(() =>
        canvas.updateElement(doc, f, { kind: 'frame', title: 'New' }, seen)
      ),
    { code: 'stale' }
  );
  let updates = 0;
  note.store.spaceDoc.on('update', () => updates++);
  await note.edit(() => {
    canvas.updateElement(doc, a, canvas.element(a));
    canvas.updateElement(doc, f, canvas.element(f), canvas.element(f));
  });
  assert.equal(updates, 0);
  assert.deepEqual(note.data(), before);
});

test('concurrent label, title and frame changes from two people all survive', async t => {
  const left = await setup(t);
  const [a, f, b, c] = await left.insert(
    { ...shape(1000, 0), text: 'Review draft 🌏' },
    frame(0, 0, 500, 500, 'Plan'),
    shape(2000, 0),
    shape(2000, 200)
  );
  const right = await setup(t, Y.encodeStateAsUpdate(left.store.spaceDoc));
  const label = ({ surface }) => surface.getElementById(a).text;
  label(left).format(0, 6, { bold: true });
  sync(left, right);
  // The plugin renames on one side while a person types on the other.
  await left.edit(() => {
    left.canvas.updateElement(left.doc, a, {
      kind: 'shape',
      text: 'Review final 🌍',
    });
    left.canvas.updateElement(left.doc, f, {
      kind: 'frame',
      title: 'Plan A',
      children: [b],
    });
  });
  label(right).insert(0, 'Please ');
  right.store.getBlock(f).model.props.title.insert('Our ', 0);
  await right.edit(() =>
    right.canvas.updateElement(right.doc, f, { kind: 'frame', children: [c] })
  );
  sync(left, right);
  await settled();
  for (const note of [left, right]) {
    assert.equal(note.canvas.element(a).text, 'Please Review final 🌍');
    assert.equal(note.canvas.element(f).title, 'Our Plan A');
    assert.deepEqual(note.children(f), [b, c].sort());
  }
  assert.deepEqual(left.data(), right.data());
  assert.deepEqual(
    label(left)
      .toDelta()
      .find(run => run.attributes?.bold),
    { insert: 'Review', attributes: { bold: true } }
  );
  // Undo takes back the plugin's part and leaves the other person's.
  left.history.undo();
  assert.equal(left.canvas.element(a).text, 'Please Review draft 🌏');
});

test('a peer without plugins sees the same canvas after every change', async t => {
  const note = await setup(t);
  const { doc, canvas, store } = note;
  const peer = nativeNote(Y.encodeStateAsUpdate(store.spaceDoc));
  t.after(peer.dispose);
  store.spaceDoc.on('update', update =>
    Y.applyUpdate(peer.store.spaceDoc, update)
  );
  const outer = note.draw(0, 0, 900, 900);
  const [f, a] = await note.edit(() => {
    const a = canvas.insertElement(doc, shape(10, 10));
    const b = canvas.insertElement(doc, shape(300, 10));
    canvas.insertElement(doc, link(a, b));
    return [canvas.insertElement(doc, frame(0, 0, 450, 100)), a];
  });
  await settled();
  const parents = ({ gfx }) =>
    Object.fromEntries(
      gfx.gfxElements.map(item => [item.id, item.group?.id ?? null])
    );
  assert.deepEqual(parents(peer), parents(note));
  assert.equal(parents(peer)[a], f);
  assert.equal(parents(peer)[f], outer);
  const same = () => {
    assert.deepEqual(peer.data(), note.data());
    assert.deepEqual(parents(peer), parents(note));
  };
  for (const contents of ['keep', 'remove']) {
    const before = note.data();
    await note.edit(() =>
      canvas.removeElement(doc, f, { contents, connectors: 'remove' })
    );
    same();
    note.history.undo();
    await settled();
    assert.deepEqual(note.data(), before);
    same();
  }
  note.history.redo();
  await settled();
  same();
  assert.equal(peer.history.undoStack.length, 0);
});

test('removed connectors and the groups they empty take each other along', async t => {
  const note = await setup(t);
  const { doc, canvas, gfx } = note;
  for (const onlyConnector of [false, true]) {
    const [x, z, w, v] = await note.insert(
      shape(0, 0),
      shape(300, 0),
      shape(0, 300),
      shape(300, 300)
    );
    const edge = await note.join(x, z);
    const inner = await note.group(onlyConnector ? [edge] : [x, edge]);
    const group = await note.group([inner]);
    // Each arrow is the only element of a group that the next one ends at.
    const tie = await note.join(w, group);
    const last = await note.group([tie]);
    const end = await note.join(v, last);
    const before = note.data();
    assert.throws(() => doc.transact(() => canvas.removeElement(doc, x)), {
      code: 'conflict',
      message: /Disconnect/,
    });
    gfx.getElementById(end).lock();
    assert.throws(
      () =>
        doc.transact(() =>
          canvas.removeElement(doc, x, { connectors: 'remove' })
        ),
      { code: 'read_only' }
    );
    gfx.getElementById(end).unlock();
    assert.deepEqual(note.data(), before);
    await oneStep(note, () =>
      note.edit(() => canvas.removeElement(doc, x, { connectors: 'remove' }))
    );
    for (const id of [x, edge, inner, group, tie, last, end]) {
      assert.equal(gfx.getElementById(id), null);
    }
    assert.deepEqual(dangling(note), []);
    assert.deepEqual(canvas.elements('shape'), [z, w, v]);
    await note.edit(() => canvas.removeElements(doc, [z, w, v]));
  }
  // Removing the arrow itself empties its group too.
  const [a, b] = await note.insert(shape(0, 0), shape(300, 0));
  const edge = await note.join(a, b);
  const tie = await note.join(b, await note.group([edge]));
  assert.throws(() => doc.transact(() => canvas.removeElement(doc, edge)), {
    message: /Disconnect/,
  });
  await oneStep(note, () =>
    note.edit(() => canvas.removeElement(doc, edge, { connectors: 'remove' }))
  );
  assert.equal(gfx.getElementById(tie), null);
});

test('grouped images, frames and shapes are removed in one Undo step', async t => {
  const note = await setup(t);
  const { doc, canvas, gfx, store } = note;
  // Undo brings the element back over a frame, which must not list it too.
  const outer = note.draw(-100, -100, 900, 900);
  const peer = nativeNote(Y.encodeStateAsUpdate(store.spaceDoc));
  t.after(peer.dispose);
  store.spaceDoc.on('update', update =>
    Y.applyUpdate(peer.store.spaceDoc, update)
  );
  for (const kind of ['image', 'frame', 'shape']) {
    for (const alone of [false, true]) {
      const [target, other] = await note.edit(() => [
        kind === 'image'
          ? canvas.insertImage(doc, picture([0, 0, 50, 50]))
          : canvas.insertElement(
              doc,
              kind === 'frame' ? frame(0, 0, 50, 50) : shape(0, 0)
            ),
        canvas.insertElement(doc, shape(300, 0)),
      ]);
      const group = await note.group(alone ? [target] : [target, other], outer);
      assert(note.children(outer).includes(group));
      const before = note.data();
      await oneStep(note, () =>
        note.edit(() =>
          kind === 'image'
            ? canvas.removeImage(doc, target)
            : canvas.removeElement(doc, target)
        )
      );
      assert.equal(gfx.getElementById(target), null);
      assert.deepEqual(
        gfx.getElementById(group)?.childIds,
        alone ? undefined : [other]
      );
      assert.deepEqual(peer.data(), note.data());
      note.history.undo();
      await settled();
      assert.deepEqual(note.data(), before);
      assert.deepEqual(peer.data(), before);
      assert.equal(peer.gfx.getElementById(target).group.id, group);
      note.history.redo();
      await settled();
      assert.deepEqual(peer.data(), note.data());
    }
  }
});

test('an insertion that is taken back at once leaves its frame and Undo alone', async t => {
  const note = await setup(t);
  const { doc, canvas, history, surface } = note;
  const outer = note.draw(0, 0, 800, 600);
  await note.insert(shape(1000, 0));
  history.undo();
  await settled();
  const before = note.data();
  const steps = [history.undoStack.length, history.redoStack.length];
  const inputs = [
    () => canvas.insertElement(doc, shape(10, 10)),
    () => canvas.insertElement(doc, frame(10, 10, 100, 100)),
    () => canvas.insertImage(doc, picture([10, 10, 50, 50])),
  ];
  for (const insert of inputs) {
    assert.throws(
      () =>
        doc.transact(() => {
          insert();
          throw new Error('stop');
        }),
      /stop/
    );
    await settled();
    assert.deepEqual(note.data(), before);
    assert.deepEqual(
      [history.undoStack.length, history.redoStack.length],
      steps
    );
  }
  for (const insert of inputs) {
    let id;
    doc.transact(() => {
      id = insert();
    });
    doc.transact(() => canvas.removeElement(doc, id));
    await settled();
    assert.deepEqual(note.data(), before);
    assert.equal(history.undoStack.length, steps[0] + 2);
    history.undo();
    history.undo();
    await settled();
    assert.deepEqual(note.data(), before);
    doc.transact(insert);
    history.undo();
    await settled();
    assert.deepEqual(note.data(), before);
    assert.equal(history.undoStack.length, steps[0]);
    assert.equal(history.redoStack.length, 1);
  }
  // The same holds for what the user draws, which the editor places itself.
  const draw = () =>
    surface.addElement({ type: 'shape', xywh: '[10,10,50,50]' });
  draw();
  history.undo();
  await settled();
  assert.deepEqual(note.data(), before);
  assert.equal(history.redoStack.length, 1);
  const drawn = draw();
  await settled();
  assert.deepEqual(note.children(outer), [drawn]);
});

test('a callback that throws leaves no trace in the frames the editor holds', async t => {
  const note = await setup(t);
  const { doc, canvas, gfx, frames, history } = note;
  const f = note.draw(0, 0, 800, 600);
  const [a, b] = await note.insert(shape(10, 10), shape(2000, 0));
  history.stopCapturing();
  const model = gfx.getElementById(f);
  const before = note.data();
  for (const change of [
    () => canvas.insertElement(doc, shape(20, 20)),
    () => canvas.updateElement(doc, f, { kind: 'frame', children: [b] }),
    () => canvas.removeElement(doc, a),
    () => {
      canvas.updateElement(doc, f, { kind: 'frame', children: [] });
      canvas.insertImage(doc, picture([10, 10, 50, 50]));
    },
  ]) {
    assert.throws(
      () =>
        doc.transact(() => {
          change();
          throw new Error('stop');
        }),
      /stop/
    );
    await settled();
    assert.deepEqual(note.data(), before);
    assert.deepEqual(model.childIds, [a]);
    assert.equal(gfx.getElementById(a).group, model);
    assert.equal(gfx.getElementById(b).group, null);
  }
  // Adding to a frame rewrites its whole list from the model.
  frames.addElementsToFrame(model, [gfx.getElementById(b)]);
  assert.deepEqual(note.children(f), [a, b].sort());
  const listed = Object.keys(note.data()[f]['prop:childElementIds']);
  assert.deepEqual(listed.sort(), [a, b].sort());
});

test('the editor forgets a frame that held an element only during a write', async t => {
  for (const [name, fails] of [
    ['kept', false],
    ['failed', true],
  ]) {
    const note = await setup(t);
    const { doc, canvas, gfx, frames, history } = note;
    const f = note.draw(0, 0, 400, 400);
    const [s, g] = await note.insert(shape(1000, 0), shape(1050, 20));
    history.stopCapturing();
    const hold = (...children) =>
      canvas.updateElement(doc, f, { kind: 'frame', children });
    const before = note.data();
    const write = () =>
      doc.transact(() => {
        hold(s);
        // Looks up the frame of the shape while it is in there.
        canvas.updateElement(doc, s, shape(1000, 10));
        hold(g);
        if (fails) {
          throw new Error('stop');
        }
      });
    if (fails) {
      assert.throws(write, /stop/);
      assert.deepEqual(note.data(), before, name);
    } else {
      write();
    }
    await settled();
    const [low, high] = [s, g].map(id => gfx.getElementById(id));
    assert.deepEqual(note.children(f), fails ? [] : [g], name);
    assert.equal(low.group?.id, undefined, name);
    assert.equal(high.group?.id, fails ? undefined : f, name);
    if (!fails) {
      await note.edit(() => hold());
    }
    assert(low.index < high.index, name);
    assert(gfx.layer.getReorderedIndex(low, 'front') > high.index, name);
    assert(frames.createFrameOnElements([low, high]), name);
  }
});

test('an element that comes back does not move into a frame', async t => {
  const note = await setup(t);
  const { doc, canvas, history } = note;
  const f = note.draw(0, 0, 800, 600);
  const ids = await note.insert(shape(10, 10), frame(300, 10, 100, 100));
  ids.push(
    await note.edit(() => canvas.insertImage(doc, picture([10, 300, 50, 50])))
  );
  await note.edit(() =>
    canvas.updateElement(doc, f, { kind: 'frame', children: [] })
  );
  const peer = nativeNote(Y.encodeStateAsUpdate(note.store.spaceDoc));
  t.after(peer.dispose);
  note.store.spaceDoc.on('update', update =>
    Y.applyUpdate(peer.store.spaceDoc, update)
  );
  for (const id of ids) {
    await oneStep(note, () =>
      note.edit(() => canvas.removeElements(doc, [id]))
    );
    history.undo();
    await settled();
    assert.throws(
      () =>
        doc.transact(() => {
          canvas.removeElements(doc, [id]);
          throw new Error('stop');
        }),
      /stop/
    );
    await settled();
    assert.equal(history.redoStack.length, 1);
    assert.deepEqual(note.children(f), []);
    // Nor does another device that only watches.
    assert.deepEqual(peer.data(), note.data());
    assert.equal(peer.history.undoStack.length, 0);
  }
});

test('contents of a grouped frame go to the frame around the group', async t => {
  for (const alone of [false, true]) {
    const note = await setup(t);
    const { doc, canvas, gfx } = note;
    const outer = note.draw(0, 0, 900, 900);
    const [f] = await note.insert(frame(100, 100, 300, 300));
    const [s, u, other] = await note.insert(
      shape(110, 110),
      shape(110, 200),
      shape(600, 600)
    );
    assert.deepEqual(note.children(f), [s, u].sort());
    const inner = await note.group(alone ? [f] : [f, other]);
    const group = await note.group([inner], outer);
    const chain = id => gfx.surface.getGroups(id).map(item => item.id);
    assert.deepEqual(chain(s), [f, inner, group, outer]);
    await oneStep(note, () =>
      note.edit(() =>
        canvas.updateElement(doc, f, { kind: 'frame', children: [u] })
      )
    );
    assert.deepEqual(chain(s), [outer]);
    assert.deepEqual(chain(u), [f, inner, group, outer]);
    await oneStep(note, () =>
      note.edit(() => canvas.removeElement(doc, f, { contents: 'keep' }))
    );
    assert.deepEqual(chain(u), [outer]);
    assert.equal(!!gfx.getElementById(group), !alone);
  }
});

test('Undo puts a deleted element back where it was, whatever others did to the frame', async t => {
  const { Straight } = ConnectorMode;
  // What someone else does to the frame in the meantime.
  const others = {
    draws: peer =>
      peer.surface.addElement({
        type: 'shape',
        shapeType: 'rect',
        xywh: '[500,400,50,50]',
      }),
    empties: (peer, f) =>
      peer.frames.removeAllChildrenFromFrame(peer.gfx.getElementById(f)),
  };
  for (const act of Object.values(others)) {
    for (const byPlugin of [false, true]) {
      const note = await setup(t);
      const { doc, canvas, crud, gfx, history, surface } = note;
      const f = note.draw(0, 0, 800, 600);
      const [s, inner, over] = await note.insert(
        shape(10, 10),
        frame(200, 10, 100, 100),
        shape(10, 500)
      );
      const image = await note.edit(() =>
        canvas.insertImage(doc, picture([10, 300, 50, 50]))
      );
      const edge = await note.join(s, inner, { mode: Straight });
      await note.edit(() =>
        canvas.updateElement(doc, f, {
          kind: 'frame',
          children: [s, inner, image, edge],
        })
      );
      const held = [s, inner, image, edge].sort();
      assert.deepEqual(note.children(f), held);
      const peer = nativeNote(Y.encodeStateAsUpdate(note.store.spaceDoc));
      t.after(peer.dispose);
      // One of these only lies over the frame. It must stay out.
      const gone = [...held, over];
      history.stopCapturing();
      if (byPlugin) {
        await note.edit(() => canvas.removeElements(doc, gone));
      } else {
        crud.deleteElements(gone.map(id => gfx.getElementById(id)));
        await settled();
      }
      sync(note, peer);
      await settled();
      act(peer, f);
      await settled();
      sync(note, peer);
      await settled();
      const added = note.children(f);
      history.undo();
      await settled();
      sync(note, peer);
      await settled();
      assert.deepEqual(note.children(f), [...held, ...added].sort());
      assert.equal(surface.getGroup(over), null);
      assert.deepEqual(peer.data(), note.data());
      assert.equal(peer.surface.getGroup(s).id, f);
      assert.equal(history.redoStack.length, 1);
    }
  }
});

test('two people can fill the same frame at the same time', async t => {
  const note = await setup(t);
  const { history } = note;
  const f = note.draw(0, 0, 800, 600);
  const peer = nativeNote(Y.encodeStateAsUpdate(note.store.spaceDoc));
  t.after(peer.dispose);
  const draw = async ({ surface }, x) => {
    const id = surface.addElement({
      type: 'shape',
      shapeType: 'rect',
      xywh: `[${x},10,50,50]`,
    });
    await settled();
    return id;
  };
  const mine = await draw(note, 10);
  const theirs = await draw(peer, 100);
  sync(note, peer);
  await settled();
  assert.deepEqual(note.children(f), [mine, theirs].sort());
  assert.deepEqual(peer.data(), note.data());
  // Each takes back only what is theirs.
  history.undo();
  await settled();
  assert.deepEqual(note.children(f), [theirs]);
});

test('the label of a connector moves in the same Undo step', async t => {
  const label = () => ({
    text: new Y.Text('yes'),
    labelXYWH: [0, 0, 40, 20],
    labelOffset: { distance: 0.3 },
  });
  for (const mode of [
    ConnectorMode.Straight,
    ConnectorMode.Orthogonal,
    ConnectorMode.Curve,
  ]) {
    const note = await setup(t);
    const { doc, canvas, surface, history } = note;
    const f = note.draw(-50, -50, 900, 700);
    const [a, b, c, d] = await note.insert(
      shape(0, 0),
      shape(400, 90),
      shape(100, 400),
      { ...shape(500, 450), shape: 'diamond' }
    );
    const image = await note.edit(() =>
      canvas.insertImage(doc, picture([700, 300, 50, 50]))
    );
    const edges = [
      await note.join(a, b, { mode, ...label() }),
      await note.join(b, image, { mode, ...label() }),
    ];
    // One arrow is part of a group, and another one ends at that group.
    const inside = await note.join(c, d, { mode, ...label() });
    const group = await note.group([c, d, inside], f);
    edges.push(inside, await note.join(group, a, { mode, ...label() }));
    const places = () =>
      edges.map(id => {
        const edge = surface.getElementById(id);
        const [x, y, w, h] = edge.labelXYWH;
        const [left, top] = edge.getPointByOffsetDistance(0.3);
        assert(
          Math.hypot(x + w / 2 - left, y + h / 2 - top) < 0.01,
          `label ${edges.indexOf(id)} is off its connector`
        );
        return edge.labelXYWH;
      });
    // Someone who only watches does not write, and gets no Undo step.
    const peer = nativeNote(Y.encodeStateAsUpdate(note.store.spaceDoc));
    t.after(peer.dispose);
    note.store.spaceDoc.on('update', update =>
      Y.applyUpdate(peer.store.spaceDoc, update)
    );
    const changes = [
      () =>
        canvas.updateElement(doc, a, {
          kind: 'shape',
          bounds: [9, -40, 90, 50],
        }),
      () => canvas.updateImage(doc, image, picture([650, -30, 70, 70])),
      () =>
        canvas.updateElement(doc, c, {
          kind: 'shape',
          bounds: [40, 300, 120, 80],
        }),
      () => {
        canvas.updateElement(doc, b, {
          kind: 'shape',
          bounds: [300, 200, 50, 50],
        });
        canvas.updateElement(doc, b, {
          kind: 'shape',
          shape: 'ellipse',
          bounds: [350, 150, 90, 40],
        });
        canvas.updateElement(doc, d, {
          kind: 'shape',
          bounds: [600, 500, 60, 60],
        });
      },
      () =>
        canvas.updateElement(doc, f, {
          kind: 'frame',
          bounds: [250, 450, 900, 700],
          moveContents: true,
        }),
      () =>
        canvas.updateElement(doc, edges[0], {
          kind: 'connector',
          mode: mode === ConnectorMode.Curve ? 'straight' : 'curve',
          source: { id: a, position: [1, 0.5] },
        }),
      // The group gets smaller.
      () => {
        canvas.removeElements(doc, [d, inside]);
        edges.splice(2, 1);
      },
    ];
    for (const change of changes) {
      const before = places();
      await oneStep(note, () => note.edit(change));
      assert.notDeepEqual(places(), before);
      assert.deepEqual(peer.data(), note.data());
      assert.equal(peer.history.undoStack.length, 0);
    }
    // Opening the note finds every label in place.
    const other = nativeNote(Y.encodeStateAsUpdate(note.store.spaceDoc));
    t.after(other.dispose);
    assert.deepEqual(other.data(), note.data());
    assert.equal(
      other.store.spaceDoc.store.clients.has(other.store.spaceDoc.clientID),
      false
    );
    // Undo by itself does not clear Redo.
    history.undo();
    await settled();
    assert.equal(history.redoStack.length, 1);
  }
});

test('orderFrames leaves frames that are locked or not listed alone', async t => {
  const note = await setup(t);
  const { doc, canvas, frames, store } = note;
  const ids = await note.insert(
    ...[0, 1, 2, 3, 4, 5].map(i => frame(i * 200, 0, 100, 100))
  );
  const [a, b, c, d, e, f] = ids;
  const model = id => store.getBlock(id).model;
  model(b).lock();
  const presented = () => frames.frames.map(({ id }) => id);
  const keys = () =>
    Object.fromEntries(ids.map(id => [id, model(id).props.presentationIndex]));
  const order = async (listed, expected) => {
    const before = keys();
    await oneStep(note, () => note.edit(() => canvas.orderFrames(doc, listed)));
    assert.deepEqual(presented(), expected);
    const after = keys();
    return ids.filter(id => after[id] !== before[id]);
  };
  // The longest run in order would be the listed ones here.
  assert.deepEqual(await order([c, a], [c, b, a, d, e, f]), [a, c]);
  assert.deepEqual(await order([e, f, c, a], [e, b, f, d, c, a]), [a, c, e, f]);
  // Two frames with the same key, as two people can leave them, are only
  // rewritten if something has to go between them. Then the locked one stays.
  const reset = async places => {
    ids.forEach((id, i) => {
      const props = model(id).props;
      if (places[i]) {
        props.presentationIndex = places[i];
      } else {
        delete props.presentationIndex;
      }
    });
    await settled();
    note.history.stopCapturing();
  };
  await reset(['a1', 'a2', 'a2', 'a3', 'a4', 'a5']);
  const [first, second] = presented().slice(1, 3);
  assert.deepEqual([first, second].sort(), [b, c].sort());
  assert.deepEqual(await order([d, a], [d, first, second, a, e, f]), [a, d]);
  // Old frames without a key are presented last, and need none.
  await reset(['a1', 'a2', 'a3', 'a4', undefined, undefined]);
  const tail = presented().slice(4);
  assert.deepEqual(await order([c, a], [c, b, a, d, ...tail]), [a, c]);
  // A locked frame without a key cannot stay in front of one that has a key.
  await reset(['a1', undefined, undefined, undefined, undefined, undefined]);
  const legacy = presented();
  assert.equal(legacy[0], a);
  model(b).unlock();
  model(legacy[1]).lock();
  note.history.stopCapturing();
  const before = note.data();
  assert.throws(
    () => doc.transact(() => canvas.orderFrames(doc, [legacy[2], a])),
    { code: 'read_only' }
  );
  assert.deepEqual(note.data(), before);
});

test('what changes and then goes in one Undo step comes back whole for everyone', async t => {
  const label = () => ({
    text: new Y.Text('yes'),
    labelXYWH: [0, 0, 40, 20],
    labelOffset: { distance: 0.5 },
  });
  const make = async () => {
    const note = await setup(t);
    const { canvas, doc } = note;
    const f = note.draw(0, 0, 900, 700);
    const [a, b, over] = await note.insert(
      shape(10, 10),
      shape(400, 10),
      shape(2000, 0)
    );
    const [first, second] = await note.insert(
      frame(10, 300, 100, 100),
      frame(300, 300, 100, 100)
    );
    const image = await note.edit(() =>
      canvas.insertImage(doc, picture([600, 400, 50, 50]))
    );
    const edge = await note.join(a, b, {
      mode: ConnectorMode.Orthogonal,
      ...label(),
    });
    // A watching device, and a server that keeps the note without opening it.
    const start = Y.encodeStateAsUpdate(note.store.spaceDoc);
    const peer = nativeNote(start);
    t.after(peer.dispose);
    const server = new Y.Doc();
    Y.applyUpdate(server, start);
    note.store.spaceDoc.on('update', update => {
      Y.applyUpdate(peer.store.spaceDoc, update);
      Y.applyUpdate(server, update);
    });
    return { ...note, peer, server, f, a, b, over, first, second, image, edge };
  };
  const move = ({ canvas, doc }, id, kind = 'shape') =>
    canvas.updateElement(doc, id, { kind, bounds: [50, 60, 70, 80] });
  const changes = {
    shape: note => {
      move(note, note.over);
      note.canvas.updateElement(note.doc, note.over, {
        kind: 'shape',
        shape: 'ellipse',
        text: 'Other',
        filled: true,
      });
      note.canvas.removeElement(note.doc, note.over);
    },
    image: note => {
      note.canvas.updateImage(note.doc, note.image, {
        ...picture([500, 500, 60, 60]),
        caption: 'New',
      });
      note.canvas.removeImage(note.doc, note.image);
    },
    frame: note => {
      move(note, note.first, 'frame');
      note.canvas.removeElement(note.doc, note.first);
    },
    order: note => {
      note.canvas.orderFrames(note.doc, [note.second, note.first, note.f]);
      note.canvas.removeElements(note.doc, [note.first, note.second]);
    },
    // The entry of the shape in the frame is written again, and the label of
    // the connector is placed.
    contents: note => {
      const { canvas, doc, f, a, b } = note;
      canvas.updateElement(doc, f, { kind: 'frame', children: [b] });
      canvas.updateElement(doc, f, { kind: 'frame', children: [a, b] });
      move(note, a);
      canvas.updateElement(doc, f, {
        kind: 'frame',
        bounds: [100, 100, 950, 750],
        moveContents: true,
      });
      canvas.removeElements(doc, [f], {
        contents: 'remove',
        connectors: 'remove',
      });
    },
  };
  // One transaction, or two that become one step.
  const ways = [
    (note, change) => note.edit(() => change(note)),
    async (note, change) => {
      const steps = [];
      const { canvas } = note;
      const record = Object.fromEntries(
        Object.keys(canvas)
          .filter(key => typeof canvas[key] === 'function')
          .map(key => [key, (...args) => steps.push([key, args])])
      );
      change({ ...note, canvas: record });
      for (const [key, args] of steps) {
        note.doc.transact(() => canvas[key](...args), {
          undo: 'merge',
          mergeKey: 'one',
        });
        await settled();
      }
    },
  ];
  const plain = doc => JSON.parse(JSON.stringify(doc.getMap('blocks')));
  const matches = ({ peer, server, data, store }, when) => {
    assert.deepEqual(peer.data(), data(), when);
    assert.deepEqual(plain(server), plain(store.spaceDoc), when);
    assert.equal(peer.history.undoStack.length, 0, when);
  };
  for (const [name, change] of Object.entries(changes)) {
    for (const way of ways) {
      const note = await make();
      const { history } = note;
      const before = note.data();
      const boxes = () =>
        [note.a, note.over, note.first, note.image].map(
          id => note.peer.gfx.getElementById(id)?.xywh
        );
      const places = boxes();
      history.stopCapturing();
      const steps = history.undoStack.length;
      await way(note, change);
      assert.equal(history.undoStack.length, steps + 1, name);
      const after = note.data();
      matches(note, `${name} done`);
      // The copies that Undo makes are deleted and copied in turn.
      for (let i = 0; i < 3; i++) {
        history.undo();
        await settled();
        assert.deepEqual(note.data(), before, name);
        matches(note, `${name} undone`);
        assert.deepEqual(boxes(), places);
        history.redo();
        await settled();
        assert.deepEqual(note.data(), after, name);
        matches(note, `${name} redone`);
      }
    }
  }
  // The same without any plugin.
  const note = await make();
  const { crud, gfx, history, store, over } = note;
  const image = await note.edit(() =>
    note.canvas.insertImage(note.doc, picture([2500, 0, 50, 50]))
  );
  const before = note.data();
  history.stopCapturing();
  store.transact(() => {
    crud.updateElement(over, { xywh: '[1,2,30,40]' });
    crud.updateElement(image, { xywh: '[3,4,50,60]' });
    crud.deleteElements([over, image].map(id => gfx.getElementById(id)));
  });
  await settled();
  matches(note, 'deleted by the user');
  history.undo();
  await settled();
  assert.deepEqual(note.data(), before);
  matches(note, 'restored by the user');
});

test('a label stays on its elbow connector wherever the shapes are', async t => {
  const note = await setup(t);
  const { doc, canvas, surface } = note;
  const [a, b] = await note.insert(shape(0, 0), shape(400, 0));
  const edges = [];
  for (const position of [undefined, [1, 0.5]]) {
    edges.push(
      await note.join(a, b, {
        source: { id: a, position },
        mode: ConnectorMode.Orthogonal,
        text: new Y.Text('yes'),
        labelXYWH: [0, 0, 40, 20],
        labelOffset: { distance: 0.5 },
      })
    );
  }
  const peer = nativeNote(Y.encodeStateAsUpdate(note.store.spaceDoc));
  t.after(peer.dispose);
  note.store.spaceDoc.on('update', update =>
    Y.applyUpdate(peer.store.spaceDoc, update)
  );
  // A gap of 20 makes the route as short as it can be.
  const places = [[-120, 0]];
  for (const x of [-240, -120, -100, -50, 0, 60, 120, 300]) {
    for (const y of [-160, -80, -60, 0, 20, 80, 160]) {
      places.push([x, y]);
    }
  }
  for (const [x, y] of places) {
    if (canvas.element(b).bounds.join() === [x, y, 100, 60].join()) {
      continue;
    }
    await oneStep(note, () =>
      note.edit(() =>
        canvas.updateElement(doc, b, { kind: 'shape', bounds: [x, y, 100, 60] })
      )
    );
    for (const id of edges) {
      const { labelXYWH } = surface.getElementById(id);
      assert(labelXYWH.every(Number.isFinite), `${x},${y}: ${labelXYWH}`);
    }
    assert.deepEqual(peer.data(), note.data());
    assert.equal(peer.history.undoStack.length, 0);
  }
  const other = nativeNote(Y.encodeStateAsUpdate(note.store.spaceDoc));
  t.after(other.dispose);
  assert.deepEqual(other.data(), note.data());
});

// How often the editor asks which group holds an element. Time would depend on
// the machine.
function lookups({ surface }) {
  let count = 0;
  for (const name of ['getGroup', 'getGroups']) {
    const native = surface[name];
    surface[name] = function (...args) {
      count++;
      return native.apply(this, args);
    };
  }
  return () => {
    const result = count;
    count = 0;
    return result;
  };
}

const groupOf = ({ surface, gfx }, ...ids) =>
  surface.addElement({
    type: 'group',
    title: new Y.Text('Group'),
    index: gfx.layer.generateIndex(),
    children: Object.fromEntries(ids.map(id => [id, true])),
  });

test('routing connectors between groups grows with their number', async t => {
  const measure = async size => {
    const note = await setup(t);
    const { crud } = note;
    const shapes = await note.insert(
      ...Array.from({ length: size }, (_, i) => shape(i * 200, 0))
    );
    const groups = [];
    for (const id of shapes) {
      groups.push(groupOf(note, id));
    }
    await settled();
    note.store.transact(() => {
      for (let i = 1; i < size; i++) {
        crud.addElement('connector', {
          source: { id: groups[i - 1] },
          target: { id: groups[i] },
          mode: ConnectorMode.Straight,
        });
      }
    });
    await settled();
    // Move all of them at once.
    const count = lookups(note);
    await note.edit(() => {
      for (const id of shapes) {
        const [x] = note.canvas.element(id).bounds;
        note.canvas.updateElement(note.doc, id, {
          kind: 'shape',
          bounds: [x, 50, 100, 60],
        });
      }
    });
    return count();
  };
  const [few, many] = [await measure(20), await measure(80)];
  assert(many < few * 7, `${few} lookups for 20 groups, ${many} for 80`);
});

// Checks that the editor draws every element once and in order. Returns how many
// there are.
function ordered({ gfx, surface, store }) {
  const { layer } = gfx;
  const listed = [...layer.canvasElements, ...layer.blocks];
  const ids = elements => elements.map(({ id }) => id);
  assert.deepEqual(
    ids(listed).toSorted(),
    ids([
      ...surface.elementModels,
      ...surface.children,
      ...store.getModelsByFlavour('affine:note'),
    ]).toSorted()
  );
  assert.deepEqual(
    ids(layer.layers.flatMap(({ elements }) => elements)),
    ids(listed.toSorted(layer.compare))
  );
  for (const { set, elements } of layer.layers) {
    assert.deepEqual([...set].toSorted(layer.compare), elements);
  }
  return listed.length;
}

test('a frame around many groups orders the canvas once', async t => {
  const measure = async size => {
    const note = await setup(t);
    const { history } = note;
    const shapes = await note.insert(
      ...Array.from({ length: size }, (_, i) => shape(i * 200, 0))
    );
    const groups = [];
    for (const id of shapes) {
      groups.push(groupOf(note, id));
    }
    await settled();
    const peer = nativeNote(Y.encodeStateAsUpdate(note.store.spaceDoc));
    t.after(peer.dispose);
    const results = [];
    const counts = [lookups(note), lookups(peer)];
    const run = async act => {
      await act();
      await settled();
      sync(note, peer);
      await settled();
      results.push(...counts.map(count => count()));
      const elements = ordered(note);
      assert.equal(ordered(peer), elements);
      counts.forEach(count => count());
      return elements;
    };
    history.stopCapturing();
    const all = await run(() => note.insert(frame(-50, -50, size * 200, 200)));
    const [f] = note.canvas.elements('frame');
    assert.deepEqual(note.children(f), groups.toSorted());
    assert.equal(await run(() => history.undo()), all - 1);
    assert.equal(await run(() => history.redo()), all);
    return results;
  };
  const [few, many] = [await measure(20), await measure(80)];
  many.forEach((count, i) =>
    assert(count < few[i] * 8, `${few} lookups for 20 groups, ${many} for 80`)
  );
});

test('groups come before their contents, also beside others with their index', async t => {
  const note = await setup(t);
  const { store, surface } = note;
  // Devices that are apart can give several elements the same index.
  const shapes = await note.insert(
    ...Array.from({ length: 6 }, (_, i) => shape(i * 200, 0))
  );
  const groups = [shapes.slice(0, 2), shapes.slice(2, 4)].map(ids =>
    groupOf(note, ...ids)
  );
  store.transact(() => {
    for (const id of [...groups, ...shapes.slice(4)]) {
      surface.updateElement(id, { index: 'aE' });
    }
  });
  await settled();
  const peer = nativeNote(Y.encodeStateAsUpdate(store.spaceDoc));
  t.after(peer.dispose);
  for (const { gfx } of [note, peer]) {
    const order = gfx.layer.layers.flatMap(({ elements }) =>
      elements.map(({ id }) => id)
    );
    for (const id of groups) {
      const at = order.indexOf(id);
      assert.deepEqual(
        order.slice(at + 1, at + 3).toSorted(),
        [...gfx.getElementById(id).childIds].toSorted()
      );
    }
  }
  assert.equal(ordered(peer), ordered(note));
});

test('the drawing order holds what is there, once', async t => {
  const note = await setup(t);
  const { doc, canvas, history, surface } = note;
  const [a, b, c, d] = await note.insert(
    ...[0, 1, 2, 3].map(i => shape(1000 + i * 200, 0))
  );
  surface.addElement({ type: 'group', index: 'a9', children: { [a]: true } });
  await settled();
  history.stopCapturing();
  const peer = nativeNote(Y.encodeStateAsUpdate(note.store.spaceDoc));
  t.after(peer.dispose);
  const check = async () => {
    await settled();
    sync(note, peer);
    await settled();
    assert.equal(ordered(peer), ordered(note));
  };
  // A group takes its elements from between the others.
  for (const ids of [
    [a, b],
    [b, c],
    [d, b],
    [a, c],
  ]) {
    history.undo();
    await check();
    groupOf(note, ...ids);
    await check();
    history.stopCapturing();
  }
  await note.edit(() => canvas.removeElements(doc, [a, c, d]));
  await check();
  for (let i = 0; i < 2; i++) {
    history.undo();
    await check();
    history.redo();
    await check();
  }
  // A group changes while a new element exists only for a moment.
  const [e, g] = await note.insert(shape(2000, 0), shape(2200, 0));
  groupOf(note, e, g);
  await check();
  await note.edit(() => {
    canvas.removeElement(doc, e);
    canvas.removeElement(doc, canvas.insertElement(doc, shape(3000, 0)));
  });
  await check();
});

test('a diagram of new blocks has its labels in one Undo step', async t => {
  const note = await setup(t);
  const { doc, canvas, surface } = note;
  note.draw(-100, -100, 2000, 2000);
  const parts = {
    shape: x => canvas.insertElement(doc, shape(x, 0)),
    note: x =>
      canvas.insertElement(doc, { kind: 'note', bounds: [x, 90, 300, 100] }),
    image: x => canvas.insertImage(doc, picture([x, 200, 80, 80])),
    turned: x => {
      const id = canvas.insertImage(doc, picture([x, 300, 90, 40]));
      canvas.updateElement(doc, id, { kind: 'unsupported', rotate: 30 });
      return id;
    },
    frame: x => canvas.insertElement(doc, frame(x, 400, 200, 80)),
    free: x => ({ at: [x, 700] }),
  };
  const end = value => (typeof value === 'string' ? { id: value } : value);
  let count = 0;
  for (const mode of ['straight', 'orthogonal', 'curve']) {
    for (const [from, to] of [
      ['shape', 'note'],
      ['shape', 'image'],
      ['turned', 'shape'],
      ['shape', 'frame'],
      ['free', 'note'],
      ['note', 'image'],
    ]) {
      for (const label of ['yes', undefined]) {
        const what = `${from} to ${to}, ${mode}, ${label}`;
        const ids = await oneStep(note, () =>
          note.edit(() => {
            const ends = [parts[from](0), parts[to](600)].map(end);
            const [source, target] = ends;
            const edge = canvas.insertElement(doc, {
              kind: 'connector',
              source,
              target,
              mode,
              label,
            });
            return [...ends.flatMap(({ id }) => id ?? []), edge];
          })
        ).catch(error => {
          throw new Error(what, { cause: error });
        });
        const edge = surface.getElementById(ids.at(-1));
        if (label) {
          const [x, y, w, h] = edge.labelXYWH;
          const [left, top] = edge.getPointByOffsetDistance(0.5);
          assert(
            Math.hypot(x + w / 2 - left, y + h / 2 - top) < 0.01,
            `${what}: off its connector`
          );
        }
        await note.edit(() =>
          canvas.removeElements(doc, ids, {
            connectors: 'remove',
            contents: 'keep',
          })
        );
        count++;
      }
    }
  }
  assert.equal(count, 36);
});

test('blocks in and under new notes are changed and moved in the same step', async t => {
  const note = await setup(t);
  const { doc, canvas, surface, store } = note;
  const line = text => ({ flavour: 'affine:paragraph', text });
  const ids = await oneStep(note, () =>
    note.edit(() => {
      const [left, right] = [0, 600].map(x =>
        canvas.insertElement(doc, { kind: 'note', bounds: [x, 0, 300, 100] })
      );
      const edge = canvas.insertElement(doc, link(left, right));
      const group = canvas.insertElement(doc, {
        kind: 'group',
        children: [left, right],
      });
      const [first] = doc.block(left).children;
      const heading = doc.insertBlock(left, line('Heading'));
      doc.updateBlock(heading, { type: 'h3' });
      doc.moveBlock(heading, right);
      const below = doc.insertBlock(left, line('Below'), first);
      doc.moveBlock(below, heading);
      const table = doc.insertBlock(right, {
        flavour: 'affine:table',
        props: { cells: [['a']] },
      });
      doc.updateBlock(table, { cells: [['a', 'b']] });
      doc.moveBlock(table, right, heading);
      canvas.updateElement(doc, left, {
        kind: 'note',
        bounds: [0, 300, 300, 100],
      });
      assert.throws(() => doc.moveBlock(left, right), { code: 'invalid' });
      assert.throws(() => doc.updateBlock(left, {}), { code: 'invalid' });
      return { left, right, edge, group, heading, below, table };
    })
  );
  const { left, right, heading, below, table } = ids;
  assert.deepEqual(doc.block(right).children.slice(-2), [table, heading]);
  assert.deepEqual(doc.block(heading).children, [below]);
  assert.equal(store.getBlock(heading).model.props.type, 'h3');
  assert.deepEqual(doc.block(table).props.cells, [['a', 'b']]);
  assert.deepEqual(note.children(ids.group), [left, right].sort());
  assert.deepEqual(dangling(note), []);
  // As if the notes had been there before.
  const { path } = surface.getElementById(ids.edge);
  const copy = await setup(t, Y.encodeStateAsUpdate(store.spaceDoc));
  assert.deepEqual(copy.data(), note.data());
  await copy.edit(() => {
    const move = y =>
      copy.canvas.updateElement(copy.doc, left, {
        kind: 'note',
        bounds: [0, y, 300, 100],
      });
    move(200);
    move(300);
  });
  assert.deepEqual(copy.surface.getElementById(ids.edge).path, path);
});

const nodesOf = ({ id, text, children = [] }) => ({
  [text]: id,
  ...Object.assign({}, ...children.map(nodesOf)),
});

test('a mind map that lost a node to another person can still be changed', async t => {
  for (const lost of ['Leaf', 'Middle', 'Last']) {
    const left = await setup(t);
    const [id] = await left.insert({
      kind: 'mindmap',
      bounds: [0, 0, 100, 100],
      root: {
        text: 'Root',
        children: [
          { text: 'Middle', children: [{ text: 'Leaf' }] },
          { text: 'Last' },
        ],
      },
    });
    const right = await setup(t, Y.encodeStateAsUpdate(left.store.spaceDoc));
    const { root } = left.canvas.element(id);
    const nodes = nodesOf(root);
    const without = ({ children = [], ...node }) => ({
      ...node,
      children: children.filter(({ text }) => text !== lost).map(without),
    });
    // One deletes the node while the other moves it.
    await left.edit(() =>
      left.canvas.updateElement(left.doc, id, {
        kind: 'mindmap',
        root: without(root),
      })
    );
    const map = right.surface.getElementById(id);
    right.store.transact(() => {
      const detail = map.children.get(nodes[lost]);
      map.children.set(nodes[lost], { ...detail, index: 'a5' });
      if (lost === 'Last') {
        // And adds one below it, which stays without a place in the tree.
        const text = new Y.Text('Late');
        const late = right.surface.addElement({ type: 'shape', text });
        map.children.set(late, { index: 'a0', parent: nodes[lost] });
      }
    });
    await settled();
    sync(left, right);
    await settled();
    const peers = [left, right];
    peers.push(await setup(t, Y.encodeStateAsUpdate(left.store.spaceDoc)));
    for (const { surface } of peers) {
      const { children } = surface.getElementById(id);
      assert(children.has(nodes[lost]), 'the entry of the node is back');
      assert.equal(surface.getElementById(nodes[lost]), null);
    }
    for (const [i, peer] of peers.entries()) {
      const { canvas, doc } = peer;
      const change = async patch => {
        await oneStep(peer, () =>
          peer.edit(() =>
            canvas.updateElement(doc, id, { kind: 'mindmap', ...patch })
          )
        );
        return canvas.element(id);
      };
      const now = canvas.element(id).root;
      assert.equal(nodesOf(now)[lost], undefined);
      assert.equal((await change({ theme: 3 })).theme, 3, `${lost} ${i}`);
      for (const layout of ['left', 'balance']) {
        assert.equal((await change({ layout })).layout, layout);
      }
      const added = { ...now, text: 'New', children: [{ text: 'More' }] };
      const { root: next } = await change({ root: added });
      assert.equal(next.text, 'New');
      assert.deepEqual(
        next.children.map(({ text }) => text),
        ['More']
      );
    }
  }
});

test('nodes made in the running transaction belong to their mind map', async t => {
  const note = await setup(t);
  const { doc, canvas } = note;
  const refuse = node => {
    for (const change of [
      () => canvas.removeElement(doc, node),
      () => canvas.arrange(doc, [node], { order: 'front' }),
      () =>
        canvas.updateElement(doc, node, {
          kind: 'shape',
          bounds: [900, 900, 10, 10],
        }),
    ]) {
      assert.throws(change, { code: 'conflict', message: /mind map/ });
    }
  };
  const id = await oneStep(note, () =>
    note.edit(() => {
      const id = canvas.insertElement(doc, {
        kind: 'mindmap',
        bounds: [0, 0, 100, 100],
        root: { text: 'Root', children: [{ text: 'A' }] },
      });
      const { root } = canvas.element(id);
      for (const node of Object.values(nodesOf(root))) {
        assert.equal(canvas.element(node).parent, id);
        refuse(node);
      }
      return id;
    })
  );
  await oneStep(note, () =>
    note.edit(() => {
      const { root } = canvas.element(id);
      const more = [...root.children, { text: 'B' }];
      canvas.updateElement(doc, id, {
        kind: 'mindmap',
        root: { ...root, children: more },
      });
      const { B } = nodesOf(canvas.element(id).root);
      assert.equal(canvas.element(B).parent, id);
      refuse(B);
      canvas.updateElement(doc, id, { kind: 'mindmap', theme: 3 });
      // A new frame takes in the map, not its nodes.
      const { bounds } = canvas.element(id);
      const [x, y, w, h] = bounds;
      const around = frame(x - 50, y - 50, w + 100, h + 100);
      const holder = canvas.insertElement(doc, around);
      assert.deepEqual(canvas.element(holder).children, [id]);
    })
  );
  // A whole map can still go where it was made.
  const before = note.data();
  await note.edit(() => {
    const id = canvas.insertElement(doc, {
      kind: 'mindmap',
      bounds: [3000, 3000, 100, 100],
      root: { text: 'Root', children: [{ text: 'A' }] },
    });
    canvas.removeElement(doc, id);
  });
  assert.deepEqual(note.data(), before);
});

test('a group moves and goes in the transaction that made it', async t => {
  const note = await setup(t);
  const { doc, canvas } = note;
  const make = () => {
    const ids = [shape(0, 0), shape(200, 0)].map(input =>
      canvas.insertElement(doc, input)
    );
    return [canvas.insertElement(doc, { kind: 'group', children: ids }), ids];
  };
  const [group, ids] = await oneStep(note, () =>
    note.edit(() => {
      const [group, ids] = make();
      const bounds = [50, 70, 300, 60];
      canvas.updateElement(doc, group, { kind: 'group', bounds });
      assert.deepEqual(canvas.element(group).bounds, bounds);
      return [group, ids];
    })
  );
  assert.deepEqual(
    ids.map(id => canvas.element(id).bounds.slice(0, 2)),
    [
      [50, 70],
      [250, 70],
    ]
  );
  assert.deepEqual(note.children(group), ids.toSorted());
  const before = note.data();
  await note.edit(() => {
    const [group, ids] = make();
    canvas.removeElement(doc, group);
    assert.deepEqual(
      ids.map(id => canvas.element(id)),
      [undefined, undefined]
    );
  });
  assert.deepEqual(note.data(), before);
});

test('new blocks that a plugin groups over a frame belong to the group', async t => {
  const note = await setup(t);
  const { doc, canvas, surface, gfx } = note;
  const outer = note.draw(-100, -100, 2000, 2000);
  // Each case has its own row: a new frame would take in what is under it.
  let y = 0;
  const parts = {
    note: x =>
      canvas.insertElement(doc, { kind: 'note', bounds: [x, y, 300, 100] }),
    image: x => canvas.insertImage(doc, picture([x, y, 80, 80])),
    frame: x => canvas.insertElement(doc, frame(x, y, 200, 80)),
    shape: x => canvas.insertElement(doc, shape(x, y)),
  };
  const groupings = {
    insert: children => canvas.insertElement(doc, { kind: 'group', children }),
    arrange: ids => canvas.arrange(doc, ids, { group: true }),
  };
  const held = [];
  for (const [part, make] of Object.entries(parts)) {
    for (const [how, join] of Object.entries(groupings)) {
      const what = `${part}, ${how}`;
      const [a, b, group] = await oneStep(note, () =>
        note.edit(() => {
          const ids = [make(0), make(500)];
          return [...ids, join(ids)];
        })
      ).catch(error => {
        throw new Error(what, { cause: error });
      });
      held.push(group);
      assert.deepEqual(note.children(outer), held.toSorted(), what);
      assert.deepEqual(note.children(group), [a, b].sort(), what);
      for (const id of [a, b]) {
        assert.equal(canvas.element(id).parent, group, what);
        assert.equal(gfx.getElementById(id).group.id, group, what);
      }
      const copy = await setup(t, Y.encodeStateAsUpdate(note.store.spaceDoc));
      assert.equal(copy.canvas.element(a).parent, group, what);
      await oneStep(note, () =>
        note.edit(() =>
          canvas.updateElement(doc, group, { kind: 'group', children: [b] })
        )
      );
      assert.deepEqual(note.children(group), [b], what);
      assert.equal(canvas.element(a).parent, outer, what);
      held.push(a);
      y += 150;
    }
  }
  // Into a group that is there already, and into one inside a new group.
  const [first, second, group] = await note.edit(() => {
    const ids = [parts.shape(0), parts.shape(300)];
    return [...ids, groupings.insert(ids)];
  });
  const late = await oneStep(note, () =>
    note.edit(() => {
      const id = parts.note(800);
      canvas.updateElement(doc, group, {
        kind: 'group',
        children: [first, second, id],
      });
      return id;
    })
  );
  assert.equal(canvas.element(late).parent, group);
  y += 150;
  const [deep, inner, top] = await oneStep(note, () =>
    note.edit(() => {
      const deep = parts.note(0);
      const inner = groupings.insert([deep, parts.image(500)]);
      return [deep, inner, groupings.insert([inner, parts.frame(1000)])];
    })
  );
  assert.equal(canvas.element(deep).parent, inner);
  assert.equal(canvas.element(inner).parent, top);
  held.push(group, top);
  assert.deepEqual(note.children(outer), held.toSorted());
  assert.equal(surface.getElementById(top).descendantElements.length, 4);
});

test('a new frame can hold a new group with the frame under its centre', async t => {
  const note = await setup(t);
  const { doc, canvas } = note;
  const under = note.draw(0, 0, 1000, 1000);
  const [holder, group] = await oneStep(note, () =>
    note.edit(() => {
      const other = canvas.insertElement(doc, shape(3000, 0));
      const children = [under, other];
      const group = canvas.insertElement(doc, { kind: 'group', children });
      return [
        canvas.insertElement(doc, {
          ...frame(100, 100, 200, 200),
          children: [group],
        }),
        group,
      ];
    })
  );
  assert.deepEqual(note.children(holder), [group]);
  assert.deepEqual(note.children(under), []);
  assert.equal(canvas.element(holder).parent, undefined);
});

test('an element that a group and a frame both list leaves the group', async t => {
  const note = await setup(t);
  const { doc, canvas, gfx } = note;
  const outer = note.draw(-100, -100, 1000, 1000);
  const [a, b, group] = await note.edit(() => {
    const ids = [shape(0, 0), shape(300, 0)].map(input =>
      canvas.insertElement(doc, input)
    );
    return [
      ...ids,
      canvas.insertElement(doc, { kind: 'group', children: ids }),
    ];
  });
  // Two people at once: one groups it, the other puts it into the frame.
  const { props } = gfx.getElementById(outer);
  note.store.transact(() => (props.childElementIds[a] = true));
  await settled();
  await oneStep(note, () =>
    note.edit(() =>
      canvas.updateElement(doc, group, { kind: 'group', children: [b] })
    )
  );
  assert.deepEqual(note.children(group), [b]);
  assert.deepEqual(note.children(outer), [a, group].sort());
});

test('a connector keeps its route to a mind map or group through Undo and Redo', async t => {
  const holders = {
    mindmap: {
      make: ({ canvas, doc }) =>
        canvas.insertElement(doc, {
          kind: 'mindmap',
          bounds: [0, 0, 100, 100],
          root: { text: 'Root', children: [{ text: 'A' }, { text: 'B' }] },
        }),
      grow: ({ canvas, doc }, id) => {
        const { root } = canvas.element(id);
        const children = [...root.children, { text: 'C' }];
        canvas.updateElement(doc, id, {
          kind: 'mindmap',
          root: { ...root, children },
        });
      },
      shrink: ({ canvas, doc }, id) => {
        const { root } = canvas.element(id);
        const children = root.children.slice(1);
        canvas.updateElement(doc, id, {
          kind: 'mindmap',
          root: { ...root, children },
        });
      },
    },
    group: {
      make: ({ canvas, doc }) =>
        canvas.insertElement(doc, {
          kind: 'group',
          children: [0, 200, 400].map(y =>
            canvas.insertElement(doc, shape(0, y))
          ),
        }),
      grow: ({ canvas, doc }, id) => {
        const { children } = canvas.element(id);
        const added = canvas.insertElement(doc, shape(0, 600));
        canvas.updateElement(doc, id, {
          kind: 'group',
          children: [...children, added],
        });
      },
      shrink: ({ canvas, doc }, id) => {
        const { children } = canvas.element(id);
        canvas.updateElement(doc, id, {
          kind: 'group',
          children: children.filter(
            child => canvas.element(child).bounds[1] !== 400
          ),
        });
      },
    },
  };
  for (const [kind, { make, ...changes }] of Object.entries(holders)) {
    for (const [change, apply] of Object.entries(changes)) {
      for (const mode of ['straight', 'orthogonal', 'curve']) {
        for (const together of [true, false]) {
          const what = `${kind}, ${change}, ${mode}, ${together}`;
          const note = await setup(t);
          const { doc, canvas, surface, history } = note;
          const holder = await note.edit(() => make(note));
          const [box] = await note.insert(shape(-400, -600));
          history.stopCapturing();
          const steps = history.undoStack.length;
          const connect = () =>
            canvas.insertElement(doc, link(box, holder, mode));
          let edge;
          if (together) {
            edge = await note.edit(() => {
              apply(note, holder);
              return connect();
            });
          } else {
            await note.edit(() => apply(note, holder));
            history.stopCapturing();
            edge = await note.edit(connect);
          }
          const state = () => {
            const { xywh, absolutePath } = surface.getElementById(edge);
            const { x, y, w, h } = surface.getElementById(holder);
            return JSON.stringify([xywh, absolutePath, x, y, w, h]);
          };
          const before = state();
          while (history.undoStack.length > steps) {
            history.undo();
            await settled();
          }
          while (history.redoStack.length) {
            history.redo();
            await settled();
          }
          assert.equal(state(), before, what);
          await note.edit(() =>
            canvas.updateElement(doc, box, {
              kind: 'shape',
              bounds: [-500, -650, 100, 60],
            })
          );
          const copy = await setup(
            t,
            Y.encodeStateAsUpdate(note.store.spaceDoc)
          );
          assert.equal(
            surface.getElementById(edge).xywh,
            copy.surface.getElementById(edge).xywh,
            what
          );
        }
      }
    }
  }
});

test('a group over a frame that it holds does not join that frame', async t => {
  const makers = {
    insert: (canvas, doc, children) =>
      canvas.insertElement(doc, { kind: 'group', children }),
    arrange: (canvas, doc, ids) => canvas.arrange(doc, ids, { group: true }),
  };
  const flags = [false, true];
  const cases = Object.keys(makers).flatMap(how =>
    flags.flatMap(nested =>
      flags.flatMap(fresh =>
        flags.flatMap(beside =>
          flags.map(within => ({ how, nested, fresh, beside, within }))
        )
      )
    )
  );
  for (const { how, nested, fresh, beside, within } of cases) {
    const what = JSON.stringify({ how, nested, fresh, beside, within });
    const make = makers[how];
    const note = await setup(t);
    const { doc, canvas, gfx } = note;
    const around = within ? note.draw(-1000, -1000, 3000, 3000) : undefined;
    const old = fresh ? undefined : note.draw(0, 0, 400, 400);
    const [held, group, top] = await oneStep(note, () =>
      note.edit(() => {
        const held = old ?? canvas.insertElement(doc, frame(0, 0, 400, 400));
        const ids = beside
          ? [held, canvas.insertElement(doc, shape(420, 100))]
          : [held];
        const group = make(canvas, doc, ids);
        const top = nested ? make(canvas, doc, [group]) : group;
        // Reading and changing it goes on in the same transaction.
        assert.equal(canvas.element(group).kind, 'group', what);
        canvas.updateElement(doc, top, { kind: 'group', title: 'Mine' });
        return [held, group, top];
      })
    ).catch(error => {
      throw new Error(what, { cause: error });
    });
    assert.equal(canvas.element(held).parent, group, what);
    assert.deepEqual(note.children(held), [], what);
    assert.equal(canvas.element(top).parent, around, what);
    assert.equal(gfx.getElementById(top).group?.id, around, what);
    const copy = await setup(t, Y.encodeStateAsUpdate(note.store.spaceDoc));
    assert.equal(
      copy.gfx.getElementById(held).groups.length,
      1 + nested + within,
      what
    );
  }
  // The editor chooses the same for what the user groups.
  const note = await setup(t);
  const drawn = note.draw(0, 0, 400, 400);
  const group = await note.group([drawn]);
  assert.equal(note.canvas.element(group).parent, undefined);
  // The same goes for a frame that was taken out of the one around it.
  const below = note.draw(3000, 0, 2000, 2000);
  const inner = note.draw(3500, 500, 400, 400);
  await note.edit(() =>
    note.canvas.updateElement(note.doc, below, { kind: 'frame', children: [] })
  );
  const [byPlugin] = await note.insert({ kind: 'group', children: [inner] });
  assert.equal(note.canvas.element(byPlugin).parent, undefined);
});

test('a new label lies on a connector that was there before', async t => {
  for (const mode of ['straight', 'orthogonal', 'curve']) {
    for (const native of [true, false]) {
      for (const grouped of [true, false]) {
        const what = JSON.stringify({ mode, native, grouped });
        const note = await setup(t);
        const { doc, canvas, surface, history } = note;
        const [a, b] = await note.insert(shape(1000, 1000), shape(1500, 1300));
        const edge = native
          ? await note.join(a, b, {
              mode: ConnectorMode[mode[0].toUpperCase() + mode.slice(1)],
            })
          : (await note.insert(link(a, b, mode)))[0];
        const group =
          grouped &&
          (await note.edit(() =>
            canvas.arrange(doc, [a, b, edge], { group: true })
          ));
        history.stopCapturing();
        // What a freshly opened copy makes of the note is right.
        const check = async when => {
          const copy = await setup(
            t,
            Y.encodeStateAsUpdate(note.store.spaceDoc)
          );
          const [own, other] = [note, copy].map(({ surface }) =>
            [edge, ...(group ? [group] : [])].map(id => {
              const { labelXYWH, elementBound } = surface.getElementById(id);
              const { x, y, w, h } = elementBound;
              return [labelXYWH, x, y, w, h];
            })
          );
          assert.deepEqual(own, other, `${what}, ${when}`);
          assert.ok(own[0][1] >= 1000, `${what}, ${when}`);
        };
        const label = text =>
          canvas.updateElement(doc, edge, { kind: 'connector', label: text });
        let seen;
        await oneStep(note, () =>
          note.edit(() => {
            label('yes');
            seen = canvas.element(edge).bounds;
          })
        );
        assert.ok(!seen || seen[0] >= 1000, what);
        await check('new');
        await oneStep(note, () => note.edit(() => label('no, not at all')));
        await check('longer');
        await note.edit(() => label(''));
        assert.equal(surface.getElementById(edge).labelXYWH, undefined);
        await oneStep(note, () =>
          note.edit(() => {
            label('again');
            canvas.updateElement(doc, b, {
              kind: 'shape',
              bounds: [1700, 1600, 100, 60],
            });
          })
        );
        await check('again, with an end that moves');
      }
    }
  }
});

test('connectors to a group of blocks are routed when the note opens', async t => {
  const failures = [];
  const onError = error => failures.push(error);
  process.on('uncaughtException', onError);
  t.after(() => process.off('uncaughtException', onError));
  for (const mode of ['straight', 'orthogonal', 'curve']) {
    for (const part of ['note', 'image']) {
      const what = `${mode}, ${part}`;
      const note = await setup(t);
      const { doc, canvas } = note;
      const [group, box, other, ...edges] = await note.edit(() => {
        const block =
          part === 'note'
            ? canvas.insertElement(doc, {
                kind: 'note',
                bounds: [0, 0, 300, 100],
              })
            : canvas.insertImage(doc, picture([0, 0, 300, 100]));
        const group = canvas.insertElement(doc, {
          kind: 'group',
          children: [block],
        });
        const [box, other] = [shape(500, -400), shape(900, -400)].map(input =>
          canvas.insertElement(doc, input)
        );
        return [
          group,
          box,
          other,
          canvas.insertElement(doc, link(group, box, mode)),
          canvas.insertElement(doc, link(box, group, mode)),
          canvas.insertElement(doc, link(box, other, mode)),
        ];
      });
      const routes = ({ surface }) =>
        edges.map(id => {
          const { xywh, absolutePath } = surface.getElementById(id);
          return [xywh, absolutePath.map(point => [...point])];
        });
      const copy = await setup(t, Y.encodeStateAsUpdate(note.store.spaceDoc));
      await settled();
      assert.deepEqual(failures, [], what);
      assert.deepEqual(routes(copy), routes(note), what);
      for (const opened of [note, copy]) {
        await opened.edit(() => {
          opened.canvas.updateElement(opened.doc, box, {
            kind: 'shape',
            bounds: [500, -700, 100, 60],
          });
          opened.canvas.updateElement(opened.doc, group, {
            kind: 'group',
            bounds: [0, 200, 300, 100],
          });
        });
      }
      assert.deepEqual(routes(copy), routes(note), what);
      assert.ok(copy.surface.getElementById(other), what);
    }
  }
});

test('a connector that cannot be routed does not stop the others', async t => {
  const note = await setup(t);
  const { canvas, doc, surface } = note;
  const errors = t.mock.method(console, 'error', () => {});
  const [a, b, c] = await note.insert(
    shape(0, 0),
    shape(500, 0),
    shape(500, 500)
  );
  const bad = await note.join(a, b);
  const [good] = await note.insert(link(a, c));
  const before = surface.getElementById(good).xywh;
  // A newer version can have a mode that this one does not know.
  note.store.transact(() => (surface.getElementById(bad).mode = 9));
  await settled();
  await note.edit(() =>
    canvas.updateElement(doc, a, { kind: 'shape', bounds: [-300, 0, 100, 60] })
  );
  assert.notEqual(surface.getElementById(good).xywh, before);
  assert.ok(errors.mock.callCount());
});

test('a connector to a group without any element left does not break changes', async t => {
  for (const mode of ['straight', 'orthogonal', 'curve']) {
    const note = await setup(t);
    const { canvas, doc } = note;
    const [box, group, edge] = await note.edit(() => {
      const box = canvas.insertElement(doc, shape(500, 500));
      const group = canvas.insertElement(doc, {
        kind: 'group',
        children: [canvas.insertElement(doc, shape(0, 0))],
      });
      return [box, group, canvas.insertElement(doc, link(box, group, mode))];
    });
    // One person groups an element while another deletes it.
    const stored = new Y.Doc();
    Y.applyUpdate(stored, Y.encodeStateAsUpdate(note.store.spaceDoc));
    stored.transact(() => {
      const elements = [...stored.getMap('blocks').values()]
        .find(block => block.get('sys:flavour') === 'affine:surface')
        .get('prop:elements')
        .get('value');
      elements.get(group).set('children', new Y.Map([['gone', true]]));
    });
    const copy = await setup(t, Y.encodeStateAsUpdate(stored));
    await oneStep(copy, () =>
      copy.edit(() => {
        copy.canvas.updateElement(copy.doc, box, {
          kind: 'shape',
          bounds: [700, 700, 100, 60],
        });
        copy.canvas.updateElement(copy.doc, edge, {
          kind: 'connector',
          label: 'yes',
        });
      })
    );
    assert.equal(copy.canvas.element(edge).label, 'yes', mode);
  }
});

test('what is deleted and brought back stays live for others who see both at once', async t => {
  const kinds = {
    shape: ({ canvas, doc }) => canvas.insertElement(doc, shape(100, 100)),
    text: ({ canvas, doc }) =>
      canvas.insertElement(doc, {
        kind: 'text',
        bounds: [100, 100, 200, 30],
        text: 'Hello',
      }),
    brush: ({ canvas, doc }) =>
      canvas.insertElement(doc, {
        kind: 'brush',
        points: [
          [100, 100],
          [200, 160],
        ],
      }),
    mindmap: ({ canvas, doc }) =>
      canvas.insertElement(doc, {
        kind: 'mindmap',
        bounds: [100, 100, 100, 100],
        root: { text: 'Root', children: [{ text: 'A' }] },
      }),
    group: ({ canvas, doc }) =>
      canvas.insertElement(doc, {
        kind: 'group',
        children: [
          canvas.insertElement(doc, shape(100, 100)),
          canvas.insertElement(doc, {
            kind: 'note',
            bounds: [300, 100, 300, 100],
          }),
        ],
      }),
    frame: ({ canvas, doc }) =>
      canvas.insertElement(doc, {
        ...frame(100, 100, 600, 400),
        children: [canvas.insertElement(doc, shape(120, 120))],
      }),
    note: ({ canvas, doc }) =>
      canvas.insertElement(doc, { kind: 'note', bounds: [100, 100, 300, 100] }),
    image: ({ canvas, doc }) =>
      canvas.insertImage(doc, picture([100, 100, 80, 80])),
  };
  for (const [kind, make] of Object.entries(kinds)) {
    for (const way of ['delete and undo', 'undo and redo']) {
      for (const holder of [null, 'group', 'frame']) {
        if (holder === 'frame' && kind === 'frame') {
          continue;
        }
        const what = `${kind}, ${way}, ${holder}`;
        const left = await setup(t);
        const { doc, canvas, history } = left;
        if (holder === 'frame') {
          left.draw(0, 0, 2000, 2000);
        }
        const [box] = await left.insert(shape(1000, 1000));
        history.stopCapturing();
        const id = await left.edit(() => make(left));
        if (holder === 'group') {
          await left.edit(() =>
            canvas.arrange(doc, [id, box], { group: true })
          );
        }
        const edges = kind === 'brush' ? [] : await left.insert(link(box, id));
        const right = await setup(
          t,
          Y.encodeStateAsUpdate(left.store.spaceDoc)
        );
        await settled();
        history.stopCapturing();
        if (way === 'delete and undo') {
          await left.edit(() =>
            canvas.removeElements(doc, [...edges, id], { contents: 'remove' })
          );
          history.undo();
        } else {
          const steps = history.undoStack.length;
          while (history.undoStack.length) {
            history.undo();
          }
          while (history.undoStack.length < steps) {
            history.redo();
          }
        }
        await settled();
        sync(left, right);
        await settled();
        sync(left, right);
        await settled();
        const known = ({ canvas, surface, gfx, store }) =>
          JSON.parse(
            JSON.stringify([
              canvas
                .elements()
                .map(id => [id, canvas.element(id)])
                .sort(),
              [...store.spaceDoc.getMap('blocks').keys()]
                .map(key => store.getBlock(key)?.model)
                .map(model => [model?.id, model?.text?.toString()]),
              surface.elementModels
                .map(({ id, elementBound: { x, y, w, h } }) => [
                  id,
                  [x, y, w, h],
                  surface.getGroup(id)?.id ?? null,
                ])
                .sort(),
              gfx.gfxElements.map(({ id }) => id).sort(),
            ])
          );
        assert.deepEqual(right.data(), left.data(), what);
        assert.deepEqual(known(right), known(left), what);
        const fresh = await setup(
          t,
          Y.encodeStateAsUpdate(left.store.spaceDoc)
        );
        assert.deepEqual(known(right), known(fresh), what);
        // Later work of the other person reaches everyone.
        const { kind: type, bounds } = right.canvas.element(id);
        const moved = bounds && [bounds[0] + 50, bounds[1] + 70];
        await right.edit(() =>
          right.canvas.updateElement(right.doc, id, {
            kind: type,
            bounds: [...moved, ...bounds.slice(2)],
          })
        );
        sync(left, right);
        await settled();
        assert.deepEqual(
          left.canvas.element(id).bounds.slice(0, 2),
          moved,
          what
        );
        assert.deepEqual(known(right), known(left), what);
        assert.equal(
          new Set(right.gfx.gfxElements).size,
          right.gfx.gfxElements.length,
          what
        );
        assert.ok(
          right.gfx.grid
            .search(new Bound(...bounds))
            .every(model => right.gfx.getElementById(model.id) === model),
          what
        );
      }
    }
  }
});

test('grouping nothing is refused', async t => {
  const note = await setup(t);
  const { doc, canvas, history, data } = note;
  history.stopCapturing();
  const before = data();
  const steps = history.undoStack.length;
  assert.throws(
    () => doc.transact(() => canvas.arrange(doc, [], { group: true })),
    { code: 'invalid' }
  );
  await settled();
  assert.deepEqual(data(), before);
  assert.equal(history.undoStack.length, steps);
  assert.deepEqual(canvas.elements('group'), []);
});
