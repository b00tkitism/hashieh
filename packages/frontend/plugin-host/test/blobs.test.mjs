import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { blobCases } from './blob-cases.mjs';
import { createHost, fixture } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const { pluginBlobKeys, readBlockRefs, readWorkspaceRefs } = await loadModule(
  '../src/blob-refs.ts'
);
const { removeBlockData, replaceBlockData } =
  await loadModule('../src/snapshot.ts');
const cards = 'org.example.cards';
const other = 'org.example.other';

const code = expected => error => {
  assert.equal(error.name, 'PluginError');
  assert.equal(error.code, expected);
  return true;
};

function note(...blocks) {
  const doc = new Y.Doc();
  for (const id of blocks) {
    doc
      .getMap('blocks')
      .set(id, new Y.Map([['sys:flavour', 'affine:paragraph']]));
  }
  return doc;
}

// Two documents are open in the editor's collection; `closed` was never loaded.
async function setup(t, { upload, state = {}, copyOf } = {}) {
  const runtime = createHost();
  const files = new Map();
  const saved = new Map([
    ['closed', Y.encodeStateAsUpdate(note('card', 'text'))],
  ]);
  const docs = new Map(
    ['note', 'closed'].map(id => {
      const spaceDoc =
        id === 'closed' || copyOf ? new Y.Doc() : note('card', 'text');
      if (id !== 'closed' && copyOf) {
        Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(copyOf));
      }
      const document = {
        spaceDoc,
        loaded: id !== 'closed',
        load() {
          Y.applyUpdate(spaceDoc, saved.get(id));
          document.loaded = true;
        },
      };
      return [id, document];
    })
  );
  const workspace = {
    id: 'notes',
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs,
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
    engine: {
      doc: {
        waitForDocLoaded: async () => {},
        storage: { getDoc: async id => ({ bin: saved.get(id) }) },
      },
      blob: {
        set: async record => files.set(record.key, record),
        get: async key => files.get(key),
        storage: {
          list: async () =>
            [...files.values()].map(({ key, data, mime }) => ({
              key,
              mime,
              size: data.length,
            })),
        },
        upload,
        blobState$: () => ({
          subscribe(next) {
            next(state);
            return { unsubscribe() {} };
          },
        }),
      },
    },
  };
  runtime.binding.set(workspace, 'note');
  await runtime.load(
    [cards, other].map(id =>
      fixture(
        id,
        { capabilities: ['storage', 'workspace.write'] },
        { activate: context => context }
      )
    )
  );
  await runtime.start();
  t.after(() => runtime.binding.set());
  return {
    runtime,
    workspace,
    files,
    saved,
    ctx: await runtime.activate(cards),
    second: await runtime.activate(other),
  };
}

// What a block or the workspace holds, without the separate entries that
// devices and Undo steps have for one hold.
const holds = (doc, block) =>
  Object.fromEntries(
    (block ? readBlockRefs(doc, block) : readWorkspaceRefs(doc)).map(
      ({ plugin, key, info }) => [`${plugin}:${key}`, info]
    )
  );
const entries = (doc, block) =>
  doc.getMap(block ? `ext:$blobs:${block}` : 'plugin:$blobs');

const file = (text = 'drawing') => new Blob([text], { type: 'image/png' });
const used = (doc, key) => pluginBlobKeys(doc, new Set([key])).has(key);

test('published notes never read the workspace file cache or follow its state', async t => {
  const { runtime, workspace, ctx } = await setup(t);
  const { blobs, workspace: values } = ctx.storage;
  const key = await blobs.put(file('private'), { ref: 'workspace' });
  assert.equal(await (await blobs.get(key)).text(), 'private');
  values.set('draft', 9);
  const changes = [];
  values.onDidChange(keys => changes.push(keys));
  const waiting = blobs.get(key);
  runtime.binding.set(
    {
      ...workspace,
      flavour: 'affine-cloud',
      openOptions: { isSharedMode: true },
    },
    'note',
    true
  );
  await assert.rejects(waiting, code('closed'));
  const denied = code('permission_denied');
  const get = t.mock.method(workspace.engine.blob, 'get');
  const watch = t.mock.method(workspace.engine.blob, 'blobState$');
  await assert.rejects(blobs.get(key), denied);
  await assert.rejects(blobs.get('unrelated'), denied);
  await assert.rejects(blobs.list(), denied);
  assert.throws(() => blobs.watch(key, () => {}), denied);
  assert.equal(get.mock.callCount(), 0);
  assert.equal(watch.mock.callCount(), 0);
  assert.throws(() => values.entries(), denied);
  workspace.rootYDoc.getMap('plugin:' + cards).set('draft', 10);
  assert.deepEqual(changes, []);
  runtime.binding.set(workspace, 'note');
  assert.equal(values.get('draft'), 10);
  assert.equal(await (await blobs.get(key)).text(), 'private');
});

// The test of plugin_blob_refs.rs reads the same file.
test('the app keeps the files that the server keeps', async () => {
  const saved = await readFile(new URL('blob-cases.json', import.meta.url));
  const cases = JSON.parse(saved);
  assert.deepEqual(cases, blobCases(), 'Run node test/blob-cases.mjs');
  for (const { name, key, kept, update } of cases) {
    // Another device reads the document, and nobody has named its roots yet.
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Buffer.from(update, 'base64'));
    assert.equal(used(doc, key), kept, name);
  }
});

test('a very long text does not break the check for unused files', () => {
  const doc = new Y.Doc();
  const key = 'Ab01'.repeat(16);
  const text = '%' + '25'.repeat(4e6) + 'a'.repeat(9e6) + key;
  doc.getText(`ext-text:${cards}:body:card`).insert(0, text);
  assert.equal(used(doc, key), true);
});

test('a held file is in use until every plugin and block releases it', async t => {
  const { ctx, second, workspace } = await setup(t);
  const { blobs } = ctx.storage;
  const ref = { doc: 'note', block: 'card' };
  const doc = workspace.docCollection.docs.get('note').spaceDoc;

  const key = await blobs.put(file(), { ref });
  assert.equal(used(doc, key), true);
  blobs.retain(key, 'workspace');
  assert.equal(used(workspace.rootYDoc, key), true);
  await second.docs.get(second.workspaces.current, 'note');
  second.storage.blobs.retain(key, ref);

  assert.deepEqual(await blobs.list(), [
    { key, size: 7, mime: 'image/png', refs: ['workspace', ref] },
  ]);
  assert.deepEqual(await second.storage.blobs.list(), [
    { key, size: 7, mime: 'image/png', refs: [ref] },
  ]);

  blobs.release(key, ref);
  blobs.release(key, ref);
  blobs.release(key, 'workspace');
  assert.deepEqual(await blobs.list(), []);
  assert.equal(used(workspace.rootYDoc, key), false);
  assert.equal(used(doc, key), true);
  second.storage.blobs.release(key, ref);
  assert.equal(used(doc, key), false);
  // Releasing never deletes: a native image can have the same bytes.
  assert.ok(await blobs.get(key));
});

test('put holds a file for a closed document, and list finds it unopened', async t => {
  const { ctx, workspace, saved } = await setup(t);
  const { blobs } = ctx.storage;
  const ref = { doc: 'closed', block: 'text' };
  const closed = workspace.docCollection.docs.get('closed');
  assert.throws(() => blobs.retain('key', ref), code('closed'));

  const key = await blobs.put(file(), { ref });
  assert.equal(closed.loaded, true);
  saved.set('closed', Y.encodeStateAsUpdate(closed.spaceDoc));
  closed.loaded = false;
  assert.deepEqual(
    (await blobs.list()).map(({ refs }) => refs),
    [[ref]]
  );
  assert.equal(closed.loaded, false);
  assert.ok(key);
});

test('files are listed once the databases of this device are open', async t => {
  const { ctx, workspace } = await setup(t);
  const { blobs } = ctx.storage;
  const key = await blobs.put(file());
  blobs.retain('unknown', 'workspace');
  const { doc, blob } = workspace.engine;
  const opens = [];
  for (const [storage, method] of [
    [doc.storage, 'getDoc'],
    [blob.storage, 'list'],
  ]) {
    const read = storage[method];
    storage[method] = async () => {
      throw new Error('Connection has not been established');
    };
    const opened = new Promise(resolve =>
      opens.push(() => {
        storage[method] = read;
        resolve();
      })
    );
    storage.connection = { waitForConnected: () => opened };
  }
  const lists = Promise.all([blobs.list(), blobs.listLocal()]);
  opens.forEach(open => open());
  assert.deepEqual(
    (await lists).map(files => files.map(({ key }) => key)),
    [['unknown'], [key]]
  );
});

test('references need write access, a known place and a valid key', async t => {
  const { ctx, runtime, workspace, files } = await setup(t);
  const { blobs } = ctx.storage;
  const ref = { doc: 'note', block: 'card' };
  await ctx.docs.get(ctx.workspaces.current, 'note');

  for (const [bad, expected] of [
    [{ doc: 'note', block: 'gone' }, 'not_found'],
    [{ doc: 'gone', block: 'card' }, 'not_found'],
    [{ doc: 'note' }, 'invalid'],
    ['Workspace', 'invalid'],
    [null, 'invalid'],
  ]) {
    assert.throws(() => blobs.retain('key', bad), code(expected));
    await assert.rejects(blobs.put(file(), { ref: bad }), code(expected));
  }
  assert.throws(() => blobs.retain('', ref), code('invalid'));
  assert.equal(files.size, 0, 'a refused reference stores no file');

  runtime.binding.readOnly = true;
  assert.throws(() => blobs.retain('key', ref), code('read_only'));
  assert.throws(() => blobs.release('key', ref), code('read_only'));
  runtime.binding.readOnly = false;
  runtime.binding.canWriteWorkspace = false;
  assert.throws(() => blobs.retain('key', 'workspace'), code('read_only'));
  runtime.binding.canWriteWorkspace = true;
  await runtime.enable(cards, false);
  assert.throws(() => blobs.retain('key', ref), code('disposed'));
  await assert.rejects(blobs.list(), code('disposed'));
  assert.equal(workspace.rootYDoc.share.has('plugin:$blobs'), false);
});

test('references join a transaction, and follow Undo of a deleted block', async t => {
  const { ctx, runtime, workspace } = await setup(t);
  const { blobs } = ctx.storage;
  const ref = { doc: 'note', block: 'card' };
  const { spaceDoc } = workspace.docCollection.docs.get('note');
  const blocks = spaceDoc.getMap('blocks');
  const history = new Y.UndoManager(blocks, {
    trackedOrigins: new Set(['user']),
    captureTimeout: 0,
  });
  t.after(runtime.binding.attach(spaceDoc, history));
  const doc = await ctx.docs.get(ctx.workspaces.current, 'note');
  const refs = async () => (await blobs.list()).map(({ key }) => key);

  doc.transact(() => {
    doc.records('card').set('file', { name: 'a' });
    blobs.retain('a', ref);
  });
  assert.equal(history.undoStack.length, 1);
  history.undo();
  assert.deepEqual(await refs(), []);
  history.redo();
  assert.deepEqual(await refs(), ['a']);

  // By itself a reference is nothing a user could undo.
  const steps = history.undoStack.length;
  blobs.retain('b', ref);
  assert.equal(history.undoStack.length, steps);

  // The editor removes the data of a block together with the block.
  spaceDoc.transact(() => {
    removeBlockData(spaceDoc, 'card');
    blocks.delete('card');
  }, 'user');
  assert.deepEqual(await refs(), []);
  history.undo();
  assert.deepEqual(await refs(), ['a', 'b']);
});

test('Redo of an inserted block finds a file that was held outside Undo', async t => {
  const { ctx, runtime, workspace } = await setup(t);
  const { blobs } = ctx.storage;
  const { spaceDoc } = workspace.docCollection.docs.get('note');
  const blocks = spaceDoc.getMap('blocks');
  const history = new Y.UndoManager(blocks, {
    trackedOrigins: new Set(['user']),
    captureTimeout: 0,
  });
  t.after(runtime.binding.attach(spaceDoc, history));
  spaceDoc.transact(() => {
    blocks.set('new', new Y.Map([['sys:flavour', 'affine:paragraph']]));
  }, 'user');
  const key = await blobs.put(file(), { ref: { doc: 'note', block: 'new' } });
  history.undo();
  assert.deepEqual(await blobs.list(), []);
  assert.equal(used(spaceDoc, key), false);
  history.redo();
  assert.equal(used(spaceDoc, key), true);
  assert.equal((await blobs.list()).length, 1);
});

// Another device with the same document, which is offline until `sync`.
function device(doc) {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  return {
    peer,
    sync() {
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    },
  };
}

test('a new hold outlives a release on another device', async t => {
  const { ctx, workspace } = await setup(t);
  const { blobs } = ctx.storage;
  const { spaceDoc } = workspace.docCollection.docs.get('note');
  const ref = { doc: 'note', block: 'card' };
  const doc = await ctx.docs.get(ctx.workspaces.current, 'note');
  const key = await blobs.put(file(), { ref });
  await blobs.put(file(), { ref: 'workspace' });
  const name = `${cards}:${key}`;
  for (const [root, block, hold] of [
    [spaceDoc, 'card', () => blobs.put(file(), { ref })],
    [
      workspace.rootYDoc,
      undefined,
      () => blobs.put(file(), { ref: 'workspace' }),
    ],
    [
      spaceDoc,
      'card',
      () =>
        doc.transact(() => {
          blobs.retain(key, ref);
          doc.records('card').set('file', { key });
        }),
    ],
  ]) {
    const { peer, sync } = device(root);
    entries(peer, block).clear();
    await hold();
    sync();
    for (const copy of [root, peer]) {
      assert.deepEqual(holds(copy, block), {
        [name]: { size: 7, mime: 'image/png' },
      });
    }
  }
  // A release that saw the hold still ends it.
  const { peer, sync } = device(spaceDoc);
  entries(peer, 'card').clear();
  sync();
  assert.deepEqual(
    (await blobs.list()).map(({ refs }) => refs),
    [['workspace']]
  );
});

test('holding a file again is neither a change nor an Undo step', async t => {
  const { ctx, second, runtime, workspace } = await setup(t);
  const { blobs } = ctx.storage;
  const { spaceDoc } = workspace.docCollection.docs.get('note');
  const history = new Y.UndoManager(spaceDoc.getMap('blocks'), {
    trackedOrigins: new Set(['user']),
    captureTimeout: 0,
  });
  t.after(runtime.binding.attach(spaceDoc, history));
  const ref = { doc: 'note', block: 'card' };
  const doc = await ctx.docs.get(ctx.workspaces.current, 'note');
  const key = await blobs.put(file(), { ref });
  const events = [];
  doc.onDidChange(event => events.push(event.changed));
  const peerEvents = [];
  const seenBySecond = await second.docs.get(second.workspaces.current, 'note');
  seenBySecond.onDidChange(event => peerEvents.push(event.changed));

  let updates = 0;
  spaceDoc.on('update', () => updates++);
  blobs.retain(key, ref);
  doc.transact(() => blobs.retain(key, ref));
  assert.equal(updates, 0);
  assert.equal(history.undoStack.length, 0);

  await blobs.put(file(), { ref });
  assert.equal(updates, 1);
  assert.deepEqual(events, []);

  doc.transact(() => {
    blobs.retain(key, ref);
    doc.records('card').set('title', 'Sketch');
  });
  assert.deepEqual(events, [['card']]);
  assert.deepEqual(peerEvents, [['card']]);
  assert.equal(history.undoStack.length, 1);
  history.undo();
  assert.equal(doc.records('card').get('title'), undefined);
  assert.equal((await blobs.list()).length, 1);

  await second.docs.get(second.workspaces.current, 'note');
  events.length = 0;
  second.storage.blobs.retain(key, ref);
  assert.deepEqual(events, [['card']], 'a first hold is a change');
});

// A note whose editor has an Undo history, and a card that shows a file.
async function undoable(t, options) {
  const setting = await setup(t, options);
  const { ctx, runtime, workspace } = setting;
  const { spaceDoc } = workspace.docCollection.docs.get('note');
  const history = new Y.UndoManager(spaceDoc.getMap('blocks'), {
    trackedOrigins: new Set(['user']),
    captureTimeout: 0,
  });
  t.after(runtime.binding.attach(spaceDoc, history));
  const doc = await ctx.docs.get(ctx.workspaces.current, 'note');
  const { blobs } = ctx.storage;
  const ref = { doc: 'note', block: 'card' };
  return {
    ...setting,
    history,
    spaceDoc,
    doc,
    blobs,
    ref,
    // What a plugin does when the user adds a file to a card.
    add: (key, field, options) =>
      doc.transact(() => {
        blobs.retain(key, ref);
        doc.records('card').set(field, key);
      }, options),
    refs: async () => (await blobs.list()).flatMap(({ refs }) => refs),
  };
}

test('Undo of every step that held a file releases it', async t => {
  for (const mime of ['image/png', undefined]) {
    const { blobs, history, spaceDoc, add, ref, refs } = await undoable(t);
    // Without storing or reading it first, the plugin does not know the type.
    const key = mime ? await blobs.put(file()) : 'elsewhere';
    const steps = ['file', 'title', 'cover'];
    steps.forEach(field => add(key, field));
    assert.equal(history.undoStack.length, steps.length);
    for (let round = 0; round < 2; round++) {
      for (const left of [2, 1, 0]) {
        history.undo();
        assert.deepEqual(await refs(), left ? [ref] : []);
        assert.equal(used(spaceDoc, key), left > 0);
      }
      for (const _ of steps) {
        history.redo();
        assert.deepEqual(await refs(), [ref]);
      }
    }
  }
});

test('Undo of a move and of a later renewal leaves one hold', async t => {
  const { blobs, doc, history, ref, refs } = await undoable(t);
  const text = { doc: 'note', block: 'text' };
  const key = await blobs.put(file(), { ref });
  doc.transact(() => {
    blobs.retain(key, text);
    blobs.release(key, ref);
  });
  doc.transact(() => {
    blobs.retain(key, text);
    doc.records('text').set('title', 'Moved');
  });
  assert.deepEqual(await refs(), [text]);
  history.undo();
  history.undo();
  assert.deepEqual(await refs(), [ref]);
  history.redo();
  history.redo();
  assert.deepEqual(await refs(), [text]);
});

test('learning the type of a file does not take its hold out of Undo', async t => {
  const { blobs, files, doc, history, add, ref, refs } = await undoable(t);
  files.set('late', {
    key: 'late',
    data: new Uint8Array(3),
    mime: 'image/png',
  });
  add('late', 'file');
  await blobs.get('late');
  // By itself, or as the only call in a transaction, this is no step.
  for (const again of [
    () => blobs.retain('late', ref),
    () => doc.transact(() => blobs.retain('late', ref)),
  ]) {
    again();
    assert.equal(history.undoStack.length, 1);
    files.clear();
    assert.deepEqual(await blobs.list(), [
      { key: 'late', size: 3, mime: 'image/png', refs: [ref] },
    ]);
    history.undo();
    assert.deepEqual(await refs(), []);
    history.redo();
    assert.deepEqual(await refs(), [ref]);
    history.undo();
    add('late', 'file');
  }
});

test('a transaction that fails renews nothing', async t => {
  const { blobs, doc, spaceDoc, history, ref } = await undoable(t);
  const key = await blobs.put(file(), { ref });
  const written = () =>
    [...entries(spaceDoc, 'card')._map].map(([name, { id }]) => [name, id]);
  const before = written();
  assert.equal(before.length, 1);
  assert.throws(() =>
    doc.transact(() => {
      doc.records('card').set('title', 'Sketch');
      blobs.retain(key, ref);
      throw new Error('failed');
    })
  );
  assert.deepEqual(written(), before);
  assert.equal(history.undoStack.length, 0);
});

test('Undo of an older step does not take back a hold made outside Undo', async t => {
  const upload = Promise.withResolvers();
  const uploading = Promise.withResolvers();
  const { blobs, workspace, history, add, ref, refs } = await undoable(t);
  workspace.engine.blob.upload = () => {
    uploading.resolve();
    return upload.promise;
  };
  const key = await blobs.put(file());
  // The user adds the file, adds it again, and presses Undo while it uploads.
  // The plugin was promised this hold and has yet to write its record.
  add(key, 'file');
  const again = blobs.put(file(), { ref, waitForUpload: true });
  await uploading.promise;
  history.undo();
  upload.resolve(true);
  await again;
  assert.deepEqual(await refs(), [ref]);
  blobs.release(key, ref);

  // The same for a write that asks to stay out of Undo.
  add(key, 'file');
  add(key, 'cover', { undo: 'none' });
  history.undo();
  assert.deepEqual(await refs(), [ref]);
});

// Two devices with the same note, each with its own host and Undo history. Yjs
// lets the higher client ID win between concurrent values.
async function twoDevices(t, firstWins, prepare = async () => {}) {
  const first = await undoable(t);
  await prepare(first);
  const second = await undoable(t, { copyOf: first.spaceDoc });
  first.spaceDoc.clientID = firstWins ? 2000 : 1000;
  second.spaceDoc.clientID = firstWins ? 1000 : 2000;
  return {
    first,
    second,
    sync() {
      const [a, b] = [first.spaceDoc, second.spaceDoc];
      Y.applyUpdate(a, Y.encodeStateAsUpdate(b), 'remote');
      Y.applyUpdate(b, Y.encodeStateAsUpdate(a), 'remote');
    },
  };
}

test('Undo on one device leaves what other devices and steps hold', async t => {
  for (const firstWins of [true, false]) {
    for (const before of ['put', 'step', 'nothing']) {
      for (const there of ['put', 'step']) {
        const name = JSON.stringify({ firstWins, before, there });
        let key;
        const { first, second, sync } = await twoDevices(
          t,
          firstWins,
          async ({ blobs, ref, add }) => {
            key = await blobs.put(file(), before === 'put' ? { ref } : {});
            if (before === 'step') {
              add(key, 'file');
            }
          }
        );
        const check = async held => {
          sync();
          for (const { refs, ref, spaceDoc } of [first, second]) {
            assert.deepEqual(await refs(), held ? [ref] : [], name);
            // The record of the plugin can name a file in its own way.
            assert.equal(`${cards}:${key}` in holds(spaceDoc, 'card'), held);
          }
        };
        first.add(key, 'caption');
        if (there === 'put') {
          await second.blobs.put(file(), { ref: second.ref });
        } else {
          second.add(key, 'color');
        }
        await check(true);
        while (first.history.undo());
        await check(true);
        while (second.history.undo());
        await check(before === 'put' || there === 'put');
        while (first.history.redo());
        await check(true);
        first.blobs.release(key, first.ref);
        await check(false);
      }
    }
  }
});

test('Undo does not bring back a hold that release has ended', async t => {
  const { blobs, spaceDoc, history, add, ref, refs } = await undoable(t);
  const key = await blobs.put(file(), { ref });
  add(key, 'caption');
  blobs.release(key, ref);
  history.undo();
  assert.deepEqual(await refs(), []);

  // The same if a step made the first hold.
  add(key, 'file');
  add(key, 'caption');
  blobs.release(key, ref);
  history.undo();
  assert.deepEqual(await refs(), []);
  history.undo();
  assert.deepEqual(await refs(), []);

  // The same if the user merged a block that needs the file into this one.
  const text = { doc: 'note', block: 'text' };
  await blobs.put(file(), { ref });
  await blobs.put(file(), { ref: text });
  spaceDoc.transact(() => {
    replaceBlockData(spaceDoc, 'text', 'card', true);
    removeBlockData(spaceDoc, 'text');
  }, 'user');
  assert.deepEqual(await refs(), [ref]);
  blobs.release(key, ref);
  history.undo();
  assert.deepEqual(await refs(), [text]);
});

test('Undo of a merge leaves the older hold of the block', async t => {
  const { blobs, spaceDoc, history, add, ref, refs } = await undoable(t);
  const text = { doc: 'note', block: 'text' };
  const key = await blobs.put(file(), { ref: text });
  add(key, 'file');
  spaceDoc.transact(() => {
    replaceBlockData(spaceDoc, 'text', 'card', true);
    removeBlockData(spaceDoc, 'text');
  }, 'user');
  add(key, 'caption');
  assert.deepEqual(await refs(), [ref]);
  history.undo();
  history.undo();
  assert.deepEqual((await refs()).map(({ block }) => block).sort(), [
    'card',
    'text',
  ]);
  history.undo();
  assert.deepEqual(await refs(), [text]);
});

test('put outlives a put and release on another device', async t => {
  for (const firstWins of [true, false]) {
    const { first, second, sync } = await twoDevices(t, firstWins);
    const key = await first.blobs.put(file(), { ref: first.ref });
    first.blobs.release(key, first.ref);
    await second.blobs.put(file(), { ref: second.ref });
    sync();
    assert.deepEqual(await first.refs(), [first.ref]);
    assert.deepEqual(await second.refs(), [second.ref]);

    // Holding the file again elsewhere is no news for a plugin here.
    const events = [];
    first.doc.onDidChange(event => events.push(event.changed));
    await second.blobs.put(file(), { ref: second.ref });
    sync();
    assert.deepEqual(events, []);
    second.blobs.release(key, second.ref);
    sync();
    assert.deepEqual(events, [['card']]);
  }
});

test('a new hold outlives a release elsewhere that was undone and redone', async t => {
  for (const firstWins of [true, false]) {
    for (const before of ['put', 'step']) {
      for (const there of ['put', 'step']) {
        const name = JSON.stringify({ firstWins, before, there });
        const { first, second, sync } = await twoDevices(t, firstWins);
        const hold = async (how, field) => {
          const { blobs, ref, add } = second;
          const key = await blobs.put(file(), how === 'put' ? { ref } : {});
          if (how === 'step') {
            add(key, field);
          }
          return key;
        };
        const key = await hold(before, 'file');
        sync();
        first.doc.transact(() => first.blobs.release(key, first.ref));
        // Undo must not write the entry of the other device again.
        for (let i = 0; i < 2; i++) {
          first.history.undo();
          assert.deepEqual(await first.refs(), [first.ref], name);
          assert(used(first.spaceDoc, key), name);
          first.history.redo();
          assert.deepEqual(await first.refs(), [], name);
        }
        await hold(there, 'cover');
        sync();
        for (const { refs, ref, blobs } of [first, second]) {
          assert.deepEqual(await refs(), [ref], name);
          blobs.release(key, ref);
          assert.deepEqual(await refs(), [], name);
        }
      }
    }
  }
});

test('many sessions that renew one hold leave few entries', async t => {
  const { blobs, spaceDoc, history, add, ref, refs } = await undoable(t);
  const key = await blobs.put(file());
  for (let session = 1; session <= 40; session++) {
    spaceDoc.clientID = session;
    add(key, 'caption');
    add(key, 'title');
  }
  assert.ok(entries(spaceDoc, 'card').size <= 10);
  assert.deepEqual(await blobs.list(), [
    { key, size: 7, mime: 'image/png', refs: [ref] },
  ]);
  history.undo();
  assert.deepEqual(await refs(), [ref]);
  blobs.release(key, ref);
  assert.equal(entries(spaceDoc, 'card').size, 0);
});

test('a file keeps its size and type when it moves to another place', async t => {
  const { ctx, workspace, files } = await setup(t);
  const { blobs } = ctx.storage;
  const { spaceDoc } = workspace.docCollection.docs.get('note');
  const card = { doc: 'note', block: 'card' };
  const text = { doc: 'note', block: 'text' };
  await ctx.docs.get(ctx.workspaces.current, 'note');
  const drawing = { size: 7, mime: 'application/x-drawing' };
  const holdIn = (block, key) => holds(spaceDoc, block)[`${cards}:${key}`];

  // Held by an earlier session of the plugin, and not on this device.
  spaceDoc.getMap('ext:$blobs:card').set(`${cards}:old`, drawing);
  blobs.retain('old', text);
  blobs.release('old', card);
  assert.deepEqual(holdIn('text', 'old'), drawing);
  assert.deepEqual(await blobs.list(), [
    { key: 'old', ...drawing, refs: [text] },
  ]);
  blobs.release('old', text);
  blobs.retain('old', 'workspace');
  assert.deepEqual(await blobs.list(), [
    { key: 'old', ...drawing, refs: ['workspace'] },
  ]);
  blobs.release('old', 'workspace');

  // Stored without a reference, or only read before.
  const key = await blobs.put(new Blob(['drawing'], { type: drawing.mime }));
  blobs.retain(key, card);
  assert.deepEqual(holdIn('card', key), drawing);
  files.set('native', {
    key: 'native',
    data: new Uint8Array(3),
    mime: 'image/png',
  });
  blobs.retain('native', card);
  assert.deepEqual(holdIn('card', 'native'), {});
  await blobs.get('native');
  blobs.retain('native', card);
  assert.deepEqual(holdIn('card', 'native'), { size: 3, mime: 'image/png' });
});

test('retry asks the server even if it once had the file', async t => {
  const server = new Set();
  const receipts = new Set();
  const { ctx } = await setup(t, {
    // What BlobFrontend.upload does with the receipts of this device.
    upload: async (key, force) => {
      if (force || !receipts.has(key)) {
        server.add(key);
        receipts.add(key);
      }
      return true;
    },
  });
  const { blobs } = ctx.storage;
  const key = await blobs.put(file(), { waitForUpload: true });
  server.clear();
  await blobs.retry(key);
  assert.deepEqual([...server], [key]);
});

test('retain alone writes nothing twice, and offline changes merge', async t => {
  const { ctx, workspace } = await setup(t);
  const { blobs } = ctx.storage;
  const ref = { doc: 'note', block: 'card' };
  const { spaceDoc } = workspace.docCollection.docs.get('note');
  const key = await blobs.put(file(), { ref });
  let updates = 0;
  spaceDoc.on('update', () => updates++);
  blobs.retain(key, ref);
  assert.equal(updates, 0);

  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(spaceDoc));
  peer.getMap('ext:$blobs:card').set(`${cards}:from-peer`, {});
  blobs.release(key, ref);
  Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(peer));
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(spaceDoc));
  assert.deepEqual(
    (await blobs.list()).map(item => item.key),
    ['from-peer']
  );
  assert.deepEqual(holds(peer, 'card'), {
    [`${cards}:from-peer`]: {},
  });
});

test('merged and copied blocks keep the files of every source', () => {
  const doc = new Y.Doc();
  doc.getMap('ext:$blobs:a').set(`${cards}:1`, { size: 1 });
  doc.getMap('ext:$blobs:b').set(`${cards}:2`, {});
  for (const id of ['a', 'b']) {
    replaceBlockData(doc, id, 'merged');
    removeBlockData(doc, id);
  }
  assert.deepEqual(holds(doc, 'merged'), {
    [`${cards}:1`]: { size: 1 },
    [`${cards}:2`]: {},
  });
  assert.equal(doc.getMap('ext:$blobs:a').size, 0);
});

test('put confirms local storage only, unless it waits for the upload', async t => {
  const started = Promise.withResolvers();
  let result = started.promise;
  let uploading = Promise.withResolvers();
  const { ctx, files } = await setup(t, {
    upload() {
      uploading.resolve();
      return result;
    },
    state: { overSize: true, errorMessage: 'Too large' },
  });
  const { blobs } = ctx.storage;
  const key = await blobs.put(file());
  assert.ok(files.has(key), 'resolved while nothing is uploaded');

  let settled = false;
  const waiting = blobs.put(file(), { waitForUpload: true });
  void waiting.finally(() => (settled = true));
  await uploading.promise;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(settled, false);
  started.resolve(true);
  assert.equal(await waiting, key);

  const fail = message => {
    result = Promise.reject(new Error(message));
    result.catch(() => {});
  };
  fail('Too large');
  assert.equal(await blobs.put(file()), key);
  const seen = [];
  blobs.watch(key, state => seen.push(state.errorMessage));
  assert.deepEqual(seen, ['Too large']);
  const count = () => ctx.diagnostics.snapshot().resources['event:blobs'];
  const other = blobs.watch(key, () => {});
  assert.equal(count(), 2);
  other.dispose();
  assert.equal(count(), 1);
  await assert.rejects(
    blobs.put(file(), { waitForUpload: true }),
    code('limit')
  );
  await assert.rejects(blobs.retry(key), code('limit'));

  // Cancelling stops the wait. The stored file and its reference stay.
  result = new Promise(() => {});
  uploading = Promise.withResolvers();
  const controller = new AbortController();
  const ref = { doc: 'note', block: 'card' };
  const cancelled = blobs.put(file('second'), {
    ref,
    waitForUpload: true,
    signal: controller.signal,
  });
  await uploading.promise;
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.deepEqual(
    (await blobs.list()).map(({ refs }) => refs),
    [[ref]]
  );
  await assert.rejects(
    blobs.put(file('third'), { signal: controller.signal }),
    { name: 'AbortError' }
  );
  assert.equal(files.size, 2);
});

test('upload failures say what the plugin can do', async t => {
  let message = 'Storage over capacity.';
  const { ctx } = await setup(t, {
    upload: async () => {
      throw new Error(message);
    },
  });
  await assert.rejects(ctx.storage.blobs.retry('key'), code('quota'));
  message = 'Failed to fetch';
  await assert.rejects(ctx.storage.blobs.retry('key'), code('unavailable'));
  // What BlobFrontend.upload says about a file that is not on this device.
  message = 'Blob key not found';
  await assert.rejects(ctx.storage.blobs.retry('key'), code('not_found'));
});

test('a wait for the upload never succeeds in a workspace without a server', async t => {
  // The storage engine reports success when there is nowhere to upload to.
  const { ctx, workspace, files } = await setup(t, {
    upload: async () => true,
  });
  workspace.flavour = 'local';
  const { blobs } = ctx.storage;
  await assert.rejects(
    blobs.put(file(), { ref: 'workspace', waitForUpload: true }),
    code('unavailable')
  );
  assert.equal(files.size, 1);
  assert.equal((await blobs.list()).length, 1);
  await assert.rejects(blobs.retry([...files.keys()][0]), code('unavailable'));
});
