import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadModule, Y } from './load-module.mjs';

const cards = 'ext:org.example.cards';

class Provider {
  setup() {}
}
class LifeCycleWatcher {
  constructor(std) {
    this.std = std;
  }
}
// In safe mode and in builds without plugins the runtime has no host.
const native = await loadModule(
  './passive-editor.ts',
  {},
  {
    './runtime': {},
    '@blocksuite/affine/ext-loader': {
      ViewExtensionProvider: Provider,
      StoreExtensionProvider: Provider,
    },
    '@blocksuite/affine/std': { LifeCycleWatcher },
  }
);
const { transferHooks, recordMaps } = native;

function open(t, ...texts) {
  // What bootPluginHost registers before it finds out that plugins are off.
  transferHooks.beforeReplace.add(native.replaceBlockData);
  transferHooks.afterCopy.add(native.replaceBlockData);

  const workspace = new native.TestWorkspace({ id: 'notes' });
  workspace.meta.initialize();
  const extensions = ['root', 'content'].map(role =>
    native.BlockSchemaExtension(
      native.defineBlockSchema({
        flavour: role === 'root' ? 'affine:page' : 'affine:paragraph',
        props: internal => ({ text: internal.Text() }),
        metadata: { version: 1, role },
      })
    )
  );
  const store = workspace.createDoc('note').getStore({ extensions });
  store.load();
  const page = store.addBlock('affine:page');
  const ids = texts.map(text =>
    store.addBlock('affine:paragraph', { text: new native.Text(text) }, page)
  );
  store.resetHistory();

  const registered = [];
  new native.PluginViewBridge().setup({
    scope: 'page',
    register: extension => registered.push(extension),
  });
  const editor = new registered[0]({
    clipboard: { use() {}, unuse() {} },
    store,
  });
  editor.mounted();
  t.after(() => {
    editor.unmounted();
    transferHooks.beforeReplace.clear();
    transferHooks.afterCopy.clear();
    workspace.dispose();
  });
  const { spaceDoc } = store;
  return {
    store,
    ids,
    spaceDoc,
    block: id => store.getModelById(id),
    // Another device, which has the plugin, writes these.
    annotate(id, question) {
      const peer = new Y.Doc();
      peer.getMap(`${cards}:${id}`).set('question', question);
      Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(peer));
      peer.destroy();
    },
    records: id =>
      Object.fromEntries(
        recordMaps(spaceDoc, cards, id).flatMap(map => [...map])
      ),
  };
}

test('without plugins, Undo of a line join takes the records back', t => {
  const { store, ids, block, annotate, records } = open(t, '', 'text');
  const [blank, line] = ids;
  annotate(line, 'Q');
  const join = () => {
    store.captureSync();
    store.transact(() => {
      block(blank).text.join(block(line).text);
      native.deleteJoinedBlock(block(line), blank);
    });
  };
  for (let round = 0; round < 2; round++) {
    join();
    assert.equal(store.hasBlock(line), false);
    assert.equal(block(blank).text.toString(), 'text');
    assert.deepEqual(records(blank), { question: 'Q' });
    store.undo();
    assert.equal(block(line).text.toString(), 'text');
    assert.deepEqual(records(blank), {});
    assert.deepEqual(records(line), { question: 'Q' });
  }
  store.redo();
  assert.deepEqual(records(blank), { question: 'Q' });
  store.undo();

  // The card changed since the first join. The new version moves.
  annotate(line, 'New Q');
  const saved = records(line);
  join();
  assert.deepEqual(records(blank), saved);
});

test('without plugins, Undo of a type change or a copy leaves no records behind', t => {
  const { store, ids, block, annotate, records } = open(t, 'text');
  const [line] = ids;
  annotate(line, 'Q');
  const added = [
    () => native.addBlockCopy(block(line), {}),
    () => {
      const id = store.addBlock('affine:paragraph', {}, store.root.id);
      native.deleteReplacedBlocks(block(line), id);
      return id;
    },
  ];
  for (const add of added) {
    store.captureSync();
    const id = add();
    assert.deepEqual(records(id), { question: 'Q' });
    store.undo();
    assert.equal(store.hasBlock(id), false);
    assert.deepEqual(records(id), {});
    assert.deepEqual(records(line), { question: 'Q' });
  }
});

test('a copy of joined text carries its records', t => {
  const { store, ids, block, annotate, spaceDoc } = open(t, '', 'text');
  const [blank, line] = ids;
  annotate(line, 'Q');
  const copied = () =>
    store
      .getTransformer([native.snapshotMiddleware(spaceDoc)])
      .blockToSnapshot(block(blank)).pluginData;
  assert.equal(copied(), undefined);
  native.deleteJoinedBlock(block(line), blank);
  assert.deepEqual(copied(), { [`${cards}:records`]: { question: 'Q' } });
  annotate(blank, 'Own');
  assert.deepEqual(copied(), { [`${cards}:records`]: { question: 'Own' } });
});

test('an emptied card in the older format does not stop a join', t => {
  const { ids, block, annotate, records, spaceDoc } = open(t, 'one', 'two');
  const [upper, lower] = ids;
  spaceDoc.getMap(cards).set(upper, new Y.Map([['question', 'old']]));
  spaceDoc.getMap(cards).get(upper).clear();
  annotate(lower, 'Q');
  native.deleteJoinedBlock(block(lower), upper);
  assert.deepEqual(records(upper), { question: 'Q' });
});

test('a copy of joined text leaves out what remains of a removed card', t => {
  const { store, ids, block, annotate, spaceDoc } = open(t, 'one', 'two');
  const [upper, lower] = ids;
  const old = spaceDoc.getMap(`${cards}:${upper}`);
  old.set('question', 'old');
  old.set('due', 1);
  annotate(lower, 'Q');
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(spaceDoc));
  peer.getMap(`${cards}:${upper}`).set('due', 2);
  old.clear();
  native.deleteJoinedBlock(block(lower), upper);
  Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(peer));
  const { pluginData } = store
    .getTransformer([native.snapshotMiddleware(spaceDoc)])
    .blockToSnapshot(block(upper));
  assert.deepEqual(pluginData, { [`${cards}:records`]: { question: 'Q' } });
});
