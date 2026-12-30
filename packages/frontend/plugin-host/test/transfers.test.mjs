// Defines the browser classes that the editor reads while it loads.
import './native-fixture.mjs';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as Y from 'yjs';

import { id } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const host = await loadModule('./transfer-modules.ts');
const { transferHooks } = host;
const snapshots = host.snapshotMiddleware();
transferHooks.snapshots.add(snapshots);
transferHooks.beforeReplace.add(host.convertBlockData);
transferHooks.afterCopy.add(host.duplicateBlockData);

function setup(t) {
  const collection = new host.TestWorkspace({ id: 'notes' });
  collection.meta.initialize();
  const extensions = [
    host.RootBlockSchemaExtension,
    host.NoteBlockSchemaExtension,
    host.ParagraphBlockSchemaExtension,
  ];
  const open = key => {
    const doc = collection.getDoc(key) ?? collection.createDoc(key);
    doc.load();
    return doc.getStore({ extensions });
  };
  const store = open('source');
  const page = store.addBlock('affine:page');
  const note = store.addBlock('affine:note', {}, page);
  const paragraphs = ['First', 'Second'].map(text =>
    store.addBlock('affine:paragraph', { text: new host.Text(text) }, note)
  );
  const records = (from, key) => from.spaceDoc.getMap(`ext:${id}:${key}`);
  paragraphs.forEach((key, index) => records(store, key).set('n', index));
  const binding = new host.WorkspaceBinding();
  binding.set({
    id: 'notes',
    rootYDoc: collection.doc,
    docCollection: collection,
  });
  const events = [];
  const seen = [];
  binding.changes.subscribe(event => {
    events.push(event);
    for (const { to } of event.transfers ?? []) {
      seen.push(records(open(event.docId), to).get('n'));
      assert(event.added.includes(to) || event.changed.includes(to));
    }
  });
  t.after(() => {
    binding.set();
    collection.dispose();
  });
  return {
    store,
    binding,
    note,
    paragraphs,
    open,
    events,
    seen,
    transfers: () => events.flatMap(event => event.transfers ?? []),
    job: middlewares =>
      new host.Transformer({
        schema: store.schema,
        blobCRUD: collection.blobSync,
        docCRUD: {
          create: open,
          get: key => collection.getDoc(key)?.getStore({ extensions }) ?? null,
          delete: key => collection.removeDoc(key),
        },
        middlewares: [
          ...middlewares,
          host.replaceIdMiddleware(() => collection.idGenerator()),
        ],
      }),
  };
}

test('"Turn into" and "Duplicate" say which block the new one came from', t => {
  const { store, note, paragraphs, transfers, seen, events } = setup(t);
  const [first, second] = paragraphs;
  const copy = host.addBlockCopy(store.getBlock(first).model, {});
  assert.deepEqual(transfers(), [
    { from: first, to: copy, reason: 'duplicate' },
  ]);
  events.length = 0;
  const heading = store.addBlock('affine:paragraph', { type: 'h1' }, note);
  host.deleteReplacedBlocks(store.getBlock(second).model, heading);
  assert.deepEqual(transfers(), [
    { from: second, to: heading, reason: 'convert' },
  ]);
  assert.deepEqual(events.at(-1).removed, [second]);
  assert.deepEqual(seen, [0, 1]);
});

test('paste and page copies map every new ID to its original', async t => {
  const { store, paragraphs, open, job, transfers, events, seen } = setup(t);
  const target = open('target');
  const page = target.addBlock('affine:page');
  const note = target.addBlock('affine:note', {}, page);
  const models = paragraphs.map(key => store.getBlock(key).model);
  const copy = job([...transferHooks.snapshots]).sliceToSnapshot(
    host.Slice.fromModels(store, models)
  );
  for (const [middleware, reason] of [
    [host.snapshotMiddleware(target.spaceDoc), 'paste'],
    [snapshots, 'duplicate'],
  ]) {
    events.length = 0;
    seen.length = 0;
    await job([middleware]).snapshotToSlice(
      structuredClone(copy),
      target,
      note
    );
    const { children } = target.getBlock(note).model;
    assert.deepEqual(
      transfers(),
      children.slice(-2).map((model, index) => ({
        from: paragraphs[index],
        to: model.id,
        reason,
        fromDoc: 'source',
      }))
    );
    assert.deepEqual(seen, [0, 1]);
  }
  // Within one note the original is in the same document.
  events.length = 0;
  await job([host.snapshotMiddleware(store.spaceDoc)]).snapshotToSlice(
    structuredClone(copy),
    store,
    store.getParent(paragraphs[0]).id
  );
  assert.deepEqual(
    transfers().map(({ from, fromDoc }) => [from, fromDoc]),
    paragraphs.map(key => [key, undefined])
  );
});

test('an empty line takes over what plugins saved with a pasted one', t => {
  const { store, note, paragraphs, transfers } = setup(t);
  const add = () =>
    store.addBlock('affine:paragraph', { text: new host.Text() }, note);
  const saved = {
    id: 'gone',
    pluginData: {
      [`ext:${id}:records`]: { n: 7, only: 'theirs' },
      'ext:org.example.other:records': { x: 1 },
    },
  };
  const entries = (key, namespace = `ext:${id}`) =>
    store.spaceDoc.getMap(`${namespace}:${key}`).toJSON();
  const [empty, second] = [add(), add()];
  store.transact(() =>
    host.pasteBlockData(store.spaceDoc, empty, saved, 'elsewhere')
  );
  store.transact(() =>
    host.pasteBlockData(store.spaceDoc, second, saved, store.spaceDoc.guid)
  );
  assert.deepEqual(entries(empty), { n: 7, only: 'theirs' });
  assert.deepEqual(transfers(), [
    { from: 'gone', to: empty, reason: 'paste', fromDoc: 'elsewhere' },
    { from: 'gone', to: second, reason: 'paste' },
  ]);
  // What the same plugin has for the line makes room, as a whole. What other
  // plugins have for it stays.
  const [taken] = paragraphs;
  const third = store.spaceDoc.getMap(`ext:org.example.third:${taken}`);
  const old = store.spaceDoc.getMap(`ext:${id}:${taken}`);
  const joined = store.spaceDoc.getMap(`ext:${id}$joined:${taken}`);
  store.transact(() => {
    third.set('y', 2);
    old.set('mine', true);
    joined.set('line', new Y.Map([['z', 3]]));
  });
  store.transact(() => host.pasteBlockData(store.spaceDoc, taken, saved));
  assert.deepEqual(entries(taken), { n: 7, only: 'theirs' });
  assert.equal(joined.size, 0);
  assert.deepEqual(entries(taken, 'ext:org.example.other'), { x: 1 });
  assert.deepEqual(entries(taken, 'ext:org.example.third'), { y: 2 });
});

test('an imported archive reports how its IDs were remapped', async t => {
  const { store, note, paragraphs, job, transfers, events, open } = setup(t);
  const snapshot = JSON.parse(
    JSON.stringify(job([...transferHooks.snapshots]).docToSnapshot(store))
  );
  events.length = 0;
  const imported = await job([...transferHooks.snapshots]).snapshotToDoc(
    snapshot
  );
  assert.notEqual(imported.id, 'source');
  const map = new Map(transfers().map(({ from, to }) => [from, to]));
  assert.deepEqual([...map.keys()], [store.root.id, note, ...paragraphs]);
  for (const [from, to] of map) {
    assert.notEqual(from, to);
    assert.equal(
      open(imported.id).getBlock(to).flavour,
      store.getBlock(from).flavour
    );
  }
  for (const { reason, fromDoc } of transfers()) {
    assert.deepEqual([reason, fromDoc], ['import', 'source']);
  }
  assert.equal(events[0].kind, 'created');
});

test('a join that failed is not reported as one', t => {
  const { store, paragraphs, events, binding } = setup(t);
  const [from, to] = paragraphs;
  const join = () => host.convertBlockData(store.spaceDoc, from, to, true);
  assert.throws(
    () =>
      binding.transact(store.spaceDoc, id, () => {
        join();
        throw new Error('failed');
      }),
    /failed/
  );
  assert.deepEqual(events, []);
  binding.transact(store.spaceDoc, id, join);
  assert.deepEqual(events[0].transfers, [{ from, to, reason: 'convert' }]);
});

test('shared text comes along with copies, pastes and archives', async t => {
  const { store, paragraphs, open, job } = setup(t);
  const [first] = paragraphs;
  const text = (from, key) =>
    from.spaceDoc.getText(`ext-text:${id}:body:${key}`).toString();
  store.spaceDoc.getText(`ext-text:${id}:body:${first}`).insert(0, 'draft');
  const copy = host.addBlockCopy(store.getBlock(first).model, {});
  assert.equal(text(store, copy), 'draft');

  const target = open('target');
  const page = target.addBlock('affine:page');
  const note = target.addBlock('affine:note', {}, page);
  const slice = job([...transferHooks.snapshots]).sliceToSnapshot(
    host.Slice.fromModels(store, [store.getBlock(first).model])
  );
  await job([host.snapshotMiddleware(target.spaceDoc)]).snapshotToSlice(
    structuredClone(slice),
    target,
    note
  );
  assert.equal(
    text(target, target.getBlock(note).model.children[0].id),
    'draft'
  );

  const archive = JSON.parse(
    JSON.stringify(job([...transferHooks.snapshots]).docToSnapshot(store))
  );
  const imported = open(
    (await job([...transferHooks.snapshots]).snapshotToDoc(archive)).id
  );
  const [block] = imported.root.children[0].children;
  assert.equal(text(imported, block.id), 'draft');
});
