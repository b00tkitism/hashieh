import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const read = 'notes.read',
  write = 'workspace.write',
  storage = 'storage';
const invalid = { code: 'invalid' },
  stale = { code: 'stale' },
  conflict = { code: 'conflict' },
  denied = { code: 'permission_denied' };
const removed = { status: 'deleted' };
const title = 'زمینه';
const sample = 'A 🌱 ' + title + ' B';
const offset = sample.indexOf(title);
const { captureTextSplit, transferHooks } =
  app.modules['@blocksuite/affine/store'];
const { captureAnchorSplit } = await loadModule('../src/anchors-split.ts');
const { duplicateBlockData, restoreBlockData } =
  await loadModule('../src/snapshot.ts');
const options = {
  personal: true,
  hostClass: app.Host,
  manifest: { capabilities: [read, write, storage] },
};
const root = block => `ext:${plugin}$anchors:${block}`;

async function setup(t, cloud = false) {
  const space = await collaboration(t, { ...options, cloud });
  const { ctx, ws, host, workspace, server } = space;
  host.binding.canvasTools = app.canvasTools;
  const snapshots = app.snapshotMiddleware();
  transferHooks.snapshots.add(snapshots);
  transferHooks.beforeReplace.add(app.convertBlockData);
  transferHooks.beforeDelete.add(app.removeBlockData);
  t.after(() => {
    transferHooks.snapshots.delete(snapshots);
    transferHooks.beforeReplace.delete(app.convertBlockData);
    transferHooks.beforeDelete.delete(app.removeBlockData);
  });
  const id = await ctx.docs.create(ws, {
    title: 'Anchor test',
    template: true,
    blocks: [sample, 'Other'].map(text => ({
      flavour: 'affine:paragraph',
      text,
    })),
  });
  const visible = new Set([id]);
  server.catalog = ({ only }, scope) => ({
    ...scope,
    ids: only.filter(k => visible.has(k)).toSorted(),
    hasMore: false,
  });
  const doc = await ctx.docs.get(ws, id);
  t.after(() => doc.dispose());
  const note = doc.blocks().find(x => x.flavour === 'affine:note').id;
  const [first, second] = doc.block(note).children;
  const body = workspace.docCollection.docs.get(id).spaceDoc;
  const blocks = body.getMap('blocks');
  const rich = blocks.get(first).get('prop:text');
  const api = ctx.anchors;
  const span = { kind: 'text', blockId: first, offset, length: title.length };
  const block = { kind: 'block', blockId: first };
  const create = (target = span, opts) => api.create(ws, id, target, opts);
  const get = (key, opts) => api.resolve(ws, id, key, opts);
  const remove = (key, opts) => api.remove(ws, id, key, opts);
  const grant = (name, value) =>
    host.grants.set(host.entries.get(plugin), [name], value);
  return {
    ...space,
    api,
    grant,
    id,
    visible,
    doc,
    note,
    first,
    second,
    body,
    blocks,
    rich,
    span,
    block,
    create,
    get,
    remove,
  };
}

test('stable id, expected text, signal and private anchor storage survive a restart', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('persistent-anchors'));
  const id = crypto.randomUUID();
  const signal = new AbortController().signal;
  assert.equal(await s.create(s.span, { id, expectedText: title, signal }), id);
  const expected = { status: 'attached', blockId: s.first, target: s.span };
  assert.deepEqual(await s.get(id, { blockId: s.first, signal }), expected);
  assert.deepEqual(s.doc.records(s.first).keys(), []);
  s.doc.transact(() => s.doc.records(s.first).set(id, 'ordinary value'));
  assert(!JSON.stringify(s.body.getMap(root(s.first)).get(id)).includes(title));
  await assert.rejects(s.create(s.span, { id }), conflict);
  await assert.rejects(s.create(s.span, { expectedText: 'other' }), stale);
  await s.engine.waitForUpdated();
  const again = await collaboration(t, {
    ...options,
    cloud: false,
    name: s.ws.id,
  });
  assert.deepEqual(await again.ctx.anchors.resolve(s.ws, s.id, id), expected);
  assert.equal(await s.remove(id, { signal }), true);
  assert.equal(await s.remove(id), false);
  assert.deepEqual(await s.get(id), removed);
  assert.equal(s.doc.records(s.first).get(id), 'ordinary value');
});

test('Yjs range tracks inserts inside it, excludes boundary inserts, and follows a concurrent prefix', async t => {
  const s = await setup(t);
  const key = await s.create();
  const peer = new Y.Doc();
  t.after(() => peer.destroy());
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(s.body));
  const remote = peer.getMap('blocks').get(s.first).get('prop:text');
  remote.insert(0, 'مقدمه ');
  s.rich.insert(offset + title.length, ' after');
  s.rich.insert(offset + 1, '!');
  s.rich.insert(offset, 'before ');
  Y.applyUpdate(
    s.body,
    Y.encodeStateAsUpdate(peer, Y.encodeStateVector(s.body))
  );
  const result = await s.get(key);
  assert.equal(result.status, 'moved');
  const { offset: start, length } = result.target;
  assert.equal(start, offset + 'before '.length + 'مقدمه '.length);
  assert.equal(
    s.rich.toString().slice(start, start + length),
    title[0] + '!' + title.slice(1)
  );
  s.rich.delete(start, length);
  assert.deepEqual(await s.get(key), removed);
});

test('invalid UTF-16 boundaries, invalid coordinates, excessive input and malformed persisted endpoints never select another range', async t => {
  const s = await setup(t);
  for (const target of [
    { ...s.span, offset: 3, length: 1 },
    { ...s.span, offset: 2, length: 1 },
    { ...s.span, length: 0 },
    { ...s.span, offset: 65537 },
    { ...s.block, fromDoc: s.id },
    { kind: 'region', elementId: s.note, bounds: { x: 0, y: 0, w: 1, h: -2 } },
  ]) {
    await assert.rejects(s.create(target), invalid);
  }
  await assert.rejects(s.get('invalid'), invalid);
  const key = await s.create();
  const map = s.body.getMap(root(s.first));
  const before = map.get(key).get('value');
  const ambiguous = { status: 'ambiguous', candidates: [s.first] };
  for (const start of [
    { client: -1, clock: 0 },
    { client: 0, clock: Number.MAX_SAFE_INTEGER + 1 },
    { client: 0, clock: 0, extra: true },
  ]) {
    map.set(key, { ...before, point: { ...before.point, start } });
    assert.deepEqual(await s.get(key), ambiguous);
  }
  const other = s.blocks.get(s.second).get('prop:text');
  const endpoint = Y.createRelativePositionFromTypeIndex(other, 1);
  map.set(key, {
    ...before,
    point: { ...before.point, start: { ...endpoint.item } },
  });
  assert.deepEqual(await s.get(key), ambiguous);
});

test('a block follows reordering, reports concurrent placement conflicts and disappears with its carrier', async t => {
  const s = await setup(t);
  const key = await s.create(s.block);
  assert.deepEqual(await s.get(key), {
    status: 'attached',
    blockId: s.first,
    target: s.block,
  });
  s.doc.transact(() => s.doc.moveBlock(s.first, s.note));
  assert.deepEqual(await s.get(key), {
    status: 'moved',
    blockId: s.first,
    target: s.block,
  });
  const other = s.blocks.get(s.second).get('sys:children');
  other.push([s.first]);
  assert.deepEqual(await s.get(key), {
    status: 'ambiguous',
    candidates: [s.first],
  });
  other.delete(0, 1);
  s.doc.transact(() => s.doc.deleteBlock(s.first));
  assert.deepEqual(await s.get(key), removed);
});

test('a same-note duplicate has independent locations. Only an explicit carrier can remove one', async t => {
  const s = await setup(t);
  const key = await s.create();
  s.doc.transact(() => s.doc.setText(s.second, sample));
  duplicateBlockData(s.body, s.first, s.second);
  assert.deepEqual(await s.get(key), {
    status: 'ambiguous',
    candidates: [s.first, s.second].sort(),
  });
  await assert.rejects(s.remove(key), conflict);
  assert.equal((await s.get(key, { blockId: s.first })).status, 'attached');
  const to = s.blocks.get(s.second).get('prop:text');
  to.insert(0, '#');
  assert.deepEqual(await s.get(key, { blockId: s.second }), {
    status: 'moved',
    blockId: s.second,
    target: { ...s.span, offset: offset + 1, blockId: s.second },
  });
  assert.equal(await s.remove(key, { blockId: s.second }), true);
  assert.equal((await s.get(key)).status, 'attached');
});

test('native transfer rebases uniquely joined text and never guesses between repeated copies', async t => {
  for (const repeat of [false, true]) {
    const s = await setup(t);
    const id = await s.create();
    const prefix = 'joined ';
    s.doc.transact(() =>
      s.doc.setText(s.second, prefix + sample + (repeat ? sample : ''))
    );
    app.convertBlockData(s.body, s.first, s.second, true);
    app.removeBlockData(s.body, s.first);
    assert.deepEqual(
      await s.get(id),
      repeat
        ? { status: 'ambiguous', candidates: [s.second] }
        : {
            status: 'moved',
            blockId: s.second,
            target: {
              ...s.span,
              blockId: s.second,
              offset: offset + prefix.length,
            },
          }
    );
  }
});

test('whole note duplication and template staging rebase edited ranges on new native text identities', async t => {
  const s = await setup(t);
  const text = await s.create();
  const block = await s.create(s.block);
  s.rich.insert(0, '#');
  for (const id of [
    await s.ctx.docs.duplicate(s.ws, s.id),
    await s.ctx.templates.apply(s.ws, s.id),
  ]) {
    const located = await s.api.resolve(s.ws, id, text);
    assert.equal(located.status, 'moved');
    const { blockId } = located;
    assert.notEqual(blockId, s.first);
    assert.deepEqual(located.target, {
      ...s.span,
      blockId,
      offset: offset + 1,
    });
    assert.deepEqual(await s.api.resolve(s.ws, id, block), {
      status: 'moved',
      blockId,
      target: { kind: 'block', blockId },
    });
    const other = await s.ctx.docs.get(s.ws, id);
    try {
      other.transact(() => other.replaceText(blockId, 0, 0, 'copy '));
      assert.equal(
        (await s.api.resolve(s.ws, id, text)).target.offset,
        offset + 1 + 'copy '.length
      );
    } finally {
      other.dispose();
    }
  }
  assert.equal((await s.get(text)).target.offset, offset + 1);
});

test('native canvas regions follow translation and resize, then detach on delete or ID reuse', async t => {
  const s = await setup(t);
  const { canvas } = s.doc;
  let elementId;
  s.doc.transact(() => {
    elementId = canvas.insertElement(s.doc, {
      kind: 'shape',
      shape: 'rect',
      bounds: [100, 200, 120, 80],
    });
  });
  const region = {
    kind: 'region',
    elementId,
    bounds: { x: 130, y: 220, w: 60, h: 40 },
  };
  await assert.rejects(
    s.create({ ...region, bounds: { ...region.bounds, x: 60 } }),
    invalid
  );
  const key = await s.create(region);
  const first = await s.get(key);
  assert.equal(first.status, 'attached');
  assert.deepEqual(first.target, region);
  s.doc.transact(() =>
    canvas.updateElement(s.doc, elementId, {
      kind: 'shape',
      bounds: [0, 80, 240, 40],
    })
  );
  const moved = {
    status: 'moved',
    blockId: first.blockId,
    target: { ...region, bounds: { x: 60, y: 90, w: 120, h: 20 } },
  };
  assert.deepEqual(await s.get(key), moved);
  const duplicate = await s.ctx.docs.duplicate(s.ws, s.id);
  const copy = await s.api.resolve(s.ws, duplicate, key);
  assert.equal(copy.status, 'moved');
  assert.deepEqual(copy.target, moved.target);
  const elements = s.blocks
    .get(first.blockId)
    .get('prop:elements')
    .get('value');
  const clone = elements.get(elementId).clone();
  s.doc.transact(() => canvas.removeElement(s.doc, elementId));
  assert.deepEqual(await s.get(key), removed);
  elements.set(elementId, clone);
  assert.deepEqual(await s.get(key), removed);
});

test('untrusted snapshot data cannot import foreign clocks, fall outside a block or manufacture a zero-width result', async t => {
  const s = await setup(t);
  const valid = {
    kind: 'text',
    size: sample.length,
    offset,
    length: title.length,
  };
  const keys = Array.from({ length: 5 }, () => crypto.randomUUID());
  const input = {
    [keys[0]]: { v: 1, point: valid },
    [keys[1]]: { v: 1, point: { ...valid, offset: sample.length, length: 20 } },
    [keys[2]]: { v: 1, point: { ...valid, start: { clock: 1, client: 0 } } },
    [keys[3]]: { v: 1, point: { ...valid, size: sample.length + 1 } },
    [keys[4]]: { v: 1, point: { ...valid, length: 0 } },
  };
  restoreBlockData(s.body, s.first, {
    props: { text: { delta: [{ insert: sample }] } },
    pluginData: { [`ext:${plugin}$anchors`]: input },
  });
  assert.deepEqual(await s.get(keys[0]), {
    status: 'moved',
    blockId: s.first,
    target: s.span,
  });
  for (const key of [keys[1], keys[3]])
    assert.deepEqual(await s.get(key), {
      status: 'ambiguous',
      candidates: [s.first],
    });
  for (const key of [keys[2], keys[4]])
    assert.deepEqual(await s.get(key), removed);
  assert.deepEqual(s.doc.records(s.first).keys(), []);
});

test('read-only members resolve anchors independent of workspace write rights, while changed storage or note grants stop reads', async t => {
  const s = await setup(t, true);
  const key = await s.create();
  s.host.binding.set(s.workspace, s.id, true);
  assert.equal((await s.get(key)).status, 'attached');
  await assert.rejects(s.create(), { code: 'read_only' });
  await assert.rejects(s.remove(key), { code: 'read_only' });
  s.host.binding.set(s.workspace, s.id, false);
  s.grant(write, false);
  assert.equal((await s.get(key)).status, 'attached');
  await assert.rejects(s.create(), denied);
  s.grant(write, true);
  for (const capability of [storage, read]) {
    s.grant(capability, false);
    await assert.rejects(s.get(key), denied);
    await assert.rejects(s.remove(key), denied);
    await assert.rejects(s.create(), denied);
    s.grant(capability, true);
  }
  s.visible.delete(s.id);
  await assert.rejects(s.get(key), denied);
  await assert.rejects(s.remove(key), denied);
});

test('fresh document approval rejects stale intervals, offline answers, cancellation and revocation without changing metadata', async t => {
  const s = await setup(t, true);
  const key = await s.create();
  const { binding } = s.host;
  const map = s.body.getMap(root(s.first));
  binding.permission = async () => false;
  await assert.rejects(s.remove(key), denied);
  binding.permission = async () => undefined;
  await assert.rejects(s.create(), { code: 'offline' });
  binding.permission = async () => {
    s.rich.delete(offset + 1, 1);
    s.rich.insert(offset + 1, '!');
    return true;
  };
  await assert.rejects(s.create(), stale);
  binding.permission = async () => {
    s.rich.insert(0, '#');
    return true;
  };
  await assert.rejects(s.create(), stale);
  const stop = new AbortController();
  binding.permission = async () => {
    stop.abort();
    return true;
  };
  await assert.rejects(s.remove(key, { signal: stop.signal }), {
    name: 'AbortError',
  });
  await assert.rejects(s.get(key, { signal: stop.signal }), {
    name: 'AbortError',
  });
  binding.permission = async () => {
    s.grant(storage, false);
    return true;
  };
  await assert.rejects(s.remove(key), denied);
  assert.deepEqual([...map.keys()], [key]);
});

test('switching accounts back while access is pending invalidates the prior request', async t => {
  const s = await setup(t, true);
  const key = await s.create();
  s.server.before = () => {
    s.server.before = undefined;
    s.server.account$.next({ id: 'bob', label: 'Bob' });
    s.server.account$.next({ id: 'alice', label: 'Alice' });
  };
  await assert.rejects(s.get(key), { code: 'closed' });
});

test('removing disabled extension data clears only its roots, leaving the ordinary document untouched', async t => {
  const s = await setup(t);
  s.host.binding.userData = app.userDataServices();
  const key = await s.create();
  const own = s.body.getMap(root(s.first)).get(key);
  own.set('start', own.get('value').point.start);
  const another = s.body.getMap(`ext:org.example.other$anchors:${s.first}`);
  another.set(key, s.body.getMap(root(s.first)).get(key).clone());
  await s.engine.waitForUpdated();
  await s.host.enable(plugin, false);
  const signal = new AbortController().signal;
  const counts = await s.host.pluginData(plugin, { signal });
  assert.equal(counts.records, 1);
  await s.host.pluginData(plugin, { signal, remove: true });
  assert.equal(s.body.getMap(root(s.first)).size, 0);
  assert.equal(another.has(key), true);
  assert.equal(s.rich.toString(), sample);
});
function peerSpan(source, peer, blockId, key) {
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(source, Y.encodeStateVector(peer)));
  const text = peer.getMap('blocks').get(blockId).get('prop:text');
  const slot = peer.getMap(root(blockId)).get(key);
  const value = slot.get('value');
  assert.deepEqual(slot.get('carrier') ?? value.carrier, {
    ...peer.getMap('blocks').get(blockId)._item.id,
  });
  const index = (item, assoc) => {
    const position = Y.createAbsolutePositionFromRelativePosition(
      new Y.RelativePosition(null, null, item, assoc),
      peer,
      false
    );
    assert.equal(position.type, text);
    return position.index;
  };
  const offset = index(slot.get('start') ?? value.point.start, 0);
  return {
    offset,
    length: index(slot.get('end') ?? value.point.end, -1) - offset,
  };
}

test('splitting a native paragraph preserves prefix and suffix ranges and leaves straddling spans ambiguous', async t => {
  const s = await setup(t);
  const left = await s.create({ ...s.span, offset: 0, length: 1 });
  const right = await s.create();
  const through = await s.create({
    ...s.span,
    offset: 0,
    length: sample.length,
  });
  const store = s.workspace.docCollection.docs
    .get(s.id)
    .getStore({ id: s.id })
    .load();
  const model = store.getModelById(s.first);
  t.after(s.host.binding.attach(store.spaceDoc, store.history.undoManager));
  store.resetHistory();
  store.captureSync();
  transferHooks.beforeTextSplit.add(captureAnchorSplit);
  t.after(() => transferHooks.beforeTextSplit.delete(captureAnchorSplit));
  const split = captureTextSplit(store, s.first, offset, 0);
  const suffix = model.props.text.split(offset);
  const to = store.addBlock('affine:paragraph', { text: suffix }, s.note, 1);
  split(to);
  assert.equal((await s.get(left)).status, 'attached');
  assert.deepEqual(await s.get(right), {
    status: 'moved',
    blockId: to,
    target: { ...s.span, blockId: to, offset: 0 },
  });
  assert.deepEqual(await s.get(through), {
    status: 'ambiguous',
    candidates: [s.first],
  });
  store.undo();
  assert.equal(store.hasBlock(to), false);
  assert.deepEqual(await s.get(right), {
    status: 'attached',
    blockId: s.first,
    target: s.span,
  });
  assert.equal((await s.get(through)).status, 'attached');
  const peer = new Y.Doc();
  t.after(() => peer.destroy());
  assert.deepEqual(peerSpan(s.body, peer, s.first, right), {
    offset,
    length: title.length,
  });
  store.redo();
  assert.equal((await s.get(right)).blockId, to);
  assert.deepEqual(peerSpan(s.body, peer, to, right), {
    offset: 0,
    length: title.length,
  });
  store.getModelById(to).props.text.insert('!', 0);
  assert.equal((await s.get(right)).target.offset, 1);
});

test('native snapshots paginate more than 512 independently merged roots without dropping the carrier', async t => {
  const s = await setup(t);
  const key = await s.create(s.block);
  const map = s.body.getMap(root(s.first));
  const value = map.get(key);
  const extra = Array.from({ length: 512 }, () => crypto.randomUUID());
  s.body.transact(() => {
    for (const id of extra) map.set(id, value.clone());
  });
  await assert.rejects(s.create(), { code: 'limit' });
  const copy = await s.ctx.docs.duplicate(s.ws, s.id);
  const first = await s.api.resolve(s.ws, copy, key);
  assert.equal(first.status, 'moved');
  const target = s.workspace.docCollection.docs
    .get(copy)
    .spaceDoc.getMap(root(first.blockId));
  assert.deepEqual([...target.keys()].sort(), [key, ...extra].sort());
  assert.equal((await s.api.resolve(s.ws, copy, extra.at(-1))).status, 'moved');
});
test('a surface snapshot limited to selected elements carries only the chosen region', async t => {
  const s = await setup(t);
  const elements = [];
  s.doc.transact(() => {
    for (const x of [100, 400])
      elements.push(
        s.doc.canvas.insertElement(s.doc, {
          kind: 'shape',
          shape: 'rect',
          bounds: [x, 200, 120, 80],
        })
      );
  });
  const marked = await s.create({
    kind: 'region',
    elementId: elements[0],
    bounds: { x: 120, y: 220, w: 40, h: 30 },
  });
  const hidden = await s.create({
    kind: 'region',
    elementId: elements[1],
    bounds: { x: 420, y: 220, w: 40, h: 30 },
  });
  const store = s.workspace.docCollection.docs
    .get(s.id)
    .getStore({ id: s.id })
    .load();
  const surface = store.getBlocksByFlavour('affine:surface')[0].model;
  const job = store.getTransformer([
    ({ transformerConfigs }) => {
      transformerConfigs.set('selectedElements', new Set([elements[0]]));
      return () => {};
    },
    app.snapshotMiddleware(s.body),
  ]);
  try {
    const snapshot = job.blockToSnapshot(surface);
    assert.deepEqual(Object.keys(snapshot.props.elements), [elements[0]]);
    const copied = snapshot.pluginData[`ext:${plugin}$anchors`];
    assert.deepEqual(Object.keys(copied), [marked]);
    assert(!JSON.stringify(snapshot).includes(hidden));
  } finally {
    job[Symbol.dispose]();
  }
});
test('a nested block reports a move of its ancestor without changing its own native id', async t => {
  const s = await setup(t);
  let child;
  s.doc.transact(() => {
    child = s.doc.insertBlock(s.first, {
      flavour: 'affine:paragraph',
      text: 'nested',
    });
  });
  const target = { kind: 'block', blockId: child };
  const key = await s.create(target);
  assert.equal((await s.get(key)).status, 'attached');
  s.doc.transact(() => s.doc.moveBlock(s.first, s.note));
  assert.deepEqual(await s.get(key), {
    status: 'moved',
    blockId: child,
    target,
  });
});
test('Undo restores endpoints for a live peer and after reload without another history step', async t => {
  const s = await setup(t);
  const key = await s.create();
  const peer = new Y.Doc();
  t.after(() => peer.destroy());
  const expected = { offset, length: title.length };
  assert.deepEqual(peerSpan(s.body, peer, s.first, key), expected);
  const store = s.workspace.docCollection.docs
    .get(s.id)
    .getStore({ id: s.id })
    .load();
  const history = store.history.undoManager;
  t.after(s.host.binding.attach(store.spaceDoc, history));
  store.resetHistory();
  store.captureSync();
  store.getModelById(s.first).props.text.delete(offset - 1, title.length + 1);
  assert.deepEqual(await s.get(key), removed);
  assert.equal(history.undoStack.length, 1);
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(s.body, Y.encodeStateVector(peer)));
  store.undo();
  assert.equal(history.undoStack.length, 0);
  assert.equal(history.redoStack.length, 1);
  assert.equal((await s.get(key)).status, 'attached');
  assert.deepEqual(peerSpan(s.body, peer, s.first, key), expected);
  store.redo();
  assert.deepEqual(await s.get(key), removed);
  store.undo();
  assert.deepEqual(peerSpan(s.body, peer, s.first, key), expected);
  await s.engine.waitForUpdated();
  const again = await collaboration(t, {
    ...options,
    cloud: false,
    name: s.ws.id,
  });
  assert.deepEqual(await again.ctx.anchors.resolve(s.ws, s.id, key), {
    status: 'attached',
    blockId: s.first,
    target: s.span,
  });
});
for (const reverse of [false, true]) {
  test(`disconnected endpoint Undos merge on both devices and a fresh peer with ${reverse ? 'descending' : 'ascending'} client IDs`, async t => {
    const s = await setup(t);
    const id = await s.create();
    const snapshot = Y.encodeStateAsUpdate(s.body);
    const devices = [new Y.Doc(), new Y.Doc()];
    const third = new Y.Doc();
    t.after(() => {
      for (const peer of [...devices, third]) peer.destroy();
    });
    const ids = [];
    for (let id = 1; ids.length < 2; id++)
      if (!s.body.store.clients.has(id)) ids.push(id);
    if (reverse) ids.reverse();
    for (const [side, doc] of devices.entries()) {
      Y.applyUpdate(doc, snapshot);
      doc.clientID = ids[side];
      const blocks = doc.getMap('blocks');
      const map = doc.getMap(root(s.first));
      const undo = new Y.UndoManager([blocks, map]);
      t.after(s.host.binding.attach(doc, undo));
      const text = blocks.get(s.first).get('prop:text');
      text.delete(offset + (side ? title.length - 1 : 0), 1);
      undo.undo();
      assert.equal(text.toString(), sample);
      assert.equal(map.get(id).has(side ? 'end' : 'start'), true);
      assert.equal(map.get(id).has(side ? 'start' : 'end'), false);
      assert.equal(undo.undoStack.length, 0);
    }
    const merged = Y.mergeUpdates(
      devices.map(doc => Y.encodeStateAsUpdate(doc))
    );
    for (const doc of [...devices, third, s.body]) Y.applyUpdate(doc, merged);
    const expected = { offset, length: title.length };
    assert.deepEqual(peerSpan(devices[0], third, s.first, id), expected);
    for (const device of devices)
      assert.deepEqual(peerSpan(third, device, s.first, id), expected);
    assert.equal(
      third.getMap('blocks').get(s.first).get('prop:text').toString(),
      sample
    );
    assert.deepEqual(await s.get(id), {
      status: 'attached',
      blockId: s.first,
      target: s.span,
    });
  });
}
