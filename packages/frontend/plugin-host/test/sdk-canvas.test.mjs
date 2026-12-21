import assert from 'node:assert/strict';
import { test } from 'node:test';

import { canvasFixture } from './canvas-fixture.mjs';
import { dependencyId, id } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

test('native canvas elements enforce endpoint, ownership, permissions, locks and undo boundaries', async t => {
  const { ctx, doc, gfx, binding, store, history, blocks, host } =
    await setup(t);
  binding.editor = () => ({ store, Text: Y.Text });
  const elements = store.spaceDoc.getMap('elements');
  history.addToScope(elements);
  const locked = new Set();
  // The native layer manager doesn't observe new elements until Yjs commits.
  gfx.layer.generateIndex = () => 'a0';
  const model = id => {
    const value = elements.get(id);
    return value
      ? { id, ...Object.fromEntries(value), isLocked: () => locked.has(id) }
      : null;
  };
  Object.defineProperty(gfx.surface, 'elementModels', {
    get: () => [...elements.keys()].map(model),
  });
  Object.assign(gfx.surface, {
    getElementById: model,
    getElementsByType: () => [],
    addElement(props) {
      const id = crypto.randomUUID();
      elements.set(id, new Y.Map(Object.entries(props)));
      return id;
    },
    updateElement(id, props) {
      for (const [key, value] of Object.entries(props)) {
        elements.get(id).set(key, value);
      }
    },
    deleteElement: id => elements.delete(id),
  });
  store.getBlock = id => ({
    model: blocks.has(id)
      ? {
          flavour: blocks.get(id).get('sys:flavour'),
          props: Object.fromEntries(
            [...blocks.get(id)].map(([k, v]) => [k.slice(5), v])
          ),
        }
      : undefined,
  });
  gfx.getElementById = id =>
    model(id) ??
    (blocks.has(id) ? { id, isLocked: () => locked.has(id) } : null);
  const canvas = await ctx.canvas.open();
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
  assert.deepEqual(canvas.elements(), []);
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
  assert.deepEqual(canvas.element(f), frame);
  assert(model(a).index < model(b).index);
  assert(blocks.get(f).get('prop:index') < model(a).index);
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
  assert.deepEqual(canvas.element(edge), link);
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
  locked.add(b);
  assert.throws(
    () => doc.transact(() => canvas.updateElement(doc, b, input)),
    /locked/
  );
  assert.throws(
    () => doc.transact(() => canvas.insertElement(doc, link)),
    /unlocked/
  );
  locked.clear();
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
  assert.deepEqual(canvas.elements(), []);
});

const image = {
  sourceId: 'original',
  size: 12,
  caption: 'Example',
  bounds: [20, 40, 80, 60],
};

async function setup(t) {
  const fixture = await canvasFixture();
  t.after(fixture.dispose);
  return fixture;
}

test('opening waits for the correct editor; event payloads and selection stay detached', async t => {
  const { ctx, root, binding, editor, doc, gfx } = await setup(t);
  const events = [];
  ctx.canvas.onDidChange(value => events.push(value));
  assert.equal(ctx.canvas.current(), undefined);
  root.isConnected = false;
  const pending = ctx.canvas.open();
  root.isConnected = true;
  binding.viewChanged.emit();
  const canvas = await pending;
  assert.equal(ctx.canvas.current(), canvas);
  assert.deepEqual(events, [canvas]);
  const updates = [];
  canvas.onViewportChange(view => updates.push(view));
  canvas.setViewport([-30, 16], 0.8);
  assert.deepEqual(updates[0], canvas.viewport());
  updates[0].center[0] = 45;
  assert.equal(canvas.viewport().center[0], -30);
  assert.throws(() => canvas.setViewport([NaN, 0], 1), /Invalid/);
  assert.throws(() => canvas.setViewport([1, 0], -1), /Invalid/);
  assert.throws(() => canvas.select(['missing']), /Unknown/);
  assert.deepEqual(canvas.bounds(), [
    { id: 'rectangle', x: 1, y: 2, w: 5, h: 10 },
  ]);
  doc.transact(() => canvas.insertImage(doc, image));
  const [key] = canvas.blocks('affine:image');
  canvas.onSelectionChange(ids => ids.pop());
  canvas.select([key, key]);
  assert.deepEqual(canvas.selection(), [key]);
  const first = canvas.suspendInput();
  canvas.suspendInput();
  first.dispose();
  assert.equal(editor.inert, true);
  editor.store.readonly = true;
  binding.viewChanged.emit();
  assert.equal(events.length, 2);
  assert(canvas.readonly);
  root.isConnected = false;
  binding.viewChanged.emit();
  assert.equal(events.at(-1), undefined);
  assert.equal(gfx.viewport.viewportUpdated.count(), 0);
  assert.equal(gfx.selection.slots.updated.count(), 0);
  assert.equal(editor.inert, false);
  assert.equal(canvas.active, false);
  assert.throws(() => canvas.viewport(), /closed/);
});

test('slow Edgeless mounts resolve on binding or at the deadline before the next frame', async t => {
  const { ctx, root, binding } = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  root.isConnected = false;
  const first = ctx.canvas.open();
  t.mock.timers.tick(6000);
  root.isConnected = true;
  binding.viewChanged.emit();
  assert.equal(await first, ctx.canvas.current());

  root.isConnected = false;
  const second = ctx.canvas.open();
  t.mock.timers.tick(14_999);
  root.isConnected = true;
  t.mock.timers.tick(1);
  assert.equal(await second, ctx.canvas.current());
});

test('a stalled canvas times out and a cancelled opening cannot revive at the deadline', async t => {
  const { ctx, root } = await setup(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  root.isConnected = false;
  const stalled = assert.rejects(ctx.canvas.open(), { name: 'TimeoutError' });
  t.mock.timers.tick(15_000);
  await stalled;

  const cancel = new AbortController();
  const pending = ctx.canvas.open({ signal: cancel.signal });
  t.mock.timers.tick(14_999);
  root.isConnected = true;
  cancel.abort();
  t.mock.timers.tick(1);
  await assert.rejects(pending, { name: 'AbortError' });
});

test('native image operations and plugin records share Undo and preserve unrelated properties', async t => {
  const { ctx, doc, blocks, history, gfx, store, host } = await setup(t);
  const canvas = await ctx.canvas.open();
  const foreign = await (await host.activate(dependencyId)).docs.current();
  assert.throws(() => canvas.insertImage(doc, image), /transact/);
  assert.throws(
    () => foreign.transact(() => canvas.insertImage(foreign, image)),
    /this plugin/
  );
  const png = new Blob(['bytes'], { type: 'image/png' });
  assert.equal(await canvas.storeImage(doc, png), 'bytes');
  await assert.rejects(canvas.storeImage(doc, new Blob(['text'])), /image/);
  await assert.rejects(
    canvas.storeImage(doc, { type: 'image/png' }),
    TypeError
  );
  for (const bounds of [
    [0, 0, 0, 10],
    [0, Infinity, 10, 10],
    [0, 0, 3],
  ]) {
    assert.throws(
      () => doc.transact(() => canvas.insertImage(doc, { ...image, bounds })),
      /Invalid/
    );
  }
  assert.equal(blocks.size, 0);
  let key;
  doc.transact(() => {
    key = canvas.insertImage(doc, image);
    doc.records(key).set('revision', 1);
  });
  assert.equal(history.undoStack.length, 1);
  assert.equal(doc.image(key).caption, image.caption);
  doc.image(key).bounds[0] = 100;
  assert.deepEqual(doc.image(key).bounds, image.bounds);
  history.undo();
  assert.equal(doc.image(key), undefined);
  assert.equal(doc.records(key).get('revision'), undefined);
  history.redo();
  assert.equal(doc.records(key).get('revision'), 1);
  store.updateBlock(key, { rotate: 44 });
  doc.transact(() =>
    canvas.updateImage(doc, key, { ...image, bounds: [1, 2, 3, 4] })
  );
  doc.transact(() => canvas.replaceImageSource(doc, key, 'new'));
  assert.equal(doc.image(key).sourceId, 'new');
  assert.deepEqual(doc.image(key).bounds, [1, 2, 3, 4]);
  assert.equal(doc.block(key).props.rotate, 44);
  assert.equal(doc.block(key).props.index, 'z1');
  const lookup = gfx.getElementById;
  for (const model of [{ isLocked: () => true }, {}, null]) {
    gfx.getElementById = () => model;
    assert(canvas.locked(key));
    assert.throws(
      () => doc.transact(() => canvas.removeImage(doc, key)),
      /locked/
    );
  }
  gfx.getElementById = lookup;
  store.updateBlock(key, { xywh: 'broken' });
  assert.equal(doc.image(key), undefined);
  doc.transact(() => canvas.removeImage(doc, key));
  assert.equal(blocks.size, 0);
  assert.equal(doc.records(key).get('revision'), undefined);
});

test('awaited image writes fail closed on view replacement, Trash, revoked permissions and unload', async t => {
  for (const change of [
    ({ view }) => {
      view.mode = 'page';
    },
    ({ gfx }) => {
      gfx.surface = { ...gfx.surface };
    },
    ({ store }) => {
      store.readonly = true;
    },
    ({ binding }) => {
      binding.readOnly = true;
    },
    ({ workspace, list }) => {
      workspace.docCollection.docs.clear();
      list.emit();
    },
    ({ host }) => host.enable(id, false),
  ]) {
    const f = await setup(t);
    const canvas = await f.ctx.canvas.open();
    f.store.blobSync.set = async () => {
      await change(f);
      return 'new-source';
    };
    await assert.rejects(
      canvas.storeImage(f.doc, new Blob(['png'], { type: 'image/png' })),
      /closed|permission|disposed/
    );
    assert.equal(f.blocks.size, 0);
  }
});

test('opening is cancelled on abort, unload or navigation away and back to the same doc', async t => {
  const { ctx, binding, workspace, host, root } = await setup(t);
  root.isConnected = false;
  const cancel = new AbortController();
  const first = ctx.canvas.open({ signal: cancel.signal });
  cancel.abort();
  await assert.rejects(first, { name: 'AbortError' });
  const next = ctx.canvas.open();
  binding.set(workspace);
  binding.set(workspace, 'note');
  await assert.rejects(next, /changed/);
  const last = ctx.canvas.open();
  const rejected = assert.rejects(last, { name: 'AbortError' });
  await host.enable(id, false);
  await rejected;
});
