import assert from 'node:assert/strict';
import { test } from 'node:test';

import { canvasFixture } from './canvas-fixture.mjs';
import { dependencyId, id } from './host-fixture.mjs';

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

test('a canvas says why it cannot be changed, and when that changes', async t => {
  const { ctx, binding, workspace } = await setup(t);
  const canvas = await ctx.canvas.open();
  const reasons = [];
  ctx.canvas.onDidChange(now => reasons.push(now?.readonlyReason));
  assert.equal(canvas.readonlyReason, undefined);
  for (const reason of ['mobile-editing-disabled', 'user-mode', 'trash']) {
    binding.readOnly = true;
    binding.readOnlyReason = reason;
    binding.viewChanged.emit();
    assert.equal(canvas.readonlyReason, reason);
  }
  assert.deepEqual(reasons, ['mobile-editing-disabled', 'user-mode', 'trash']);
  binding.readOnlyReason = undefined;
  assert.equal(canvas.readonlyReason, 'permission');
  workspace.openOptions = { isSharedMode: true };
  assert.equal(canvas.readonlyReason, 'shared');
  binding.readOnly = false;
  assert.equal(canvas.readonlyReason, undefined);
});

test('viewport events can be limited to one for each frame', async t => {
  const { ctx } = await setup(t);
  const canvas = await ctx.canvas.open();
  const seen = [];
  const sub = canvas.onViewportChange(({ zoom }) => seen.push(zoom), {
    throttle: 'frame',
  });
  canvas.setViewport([0, 0], 0.5);
  canvas.setViewport([0, 0], 0.6);
  assert.deepEqual(seen, []);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(seen, [0.6]);
  canvas.setViewport([0, 0], 0.7);
  sub.dispose();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(seen, [0.6]);
});
