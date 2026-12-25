import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app, openWorkspace } from './documents-fixture.mjs';
import { dependencyId as other, id } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';
import { until } from './until.mjs';

const { pluginsWithData } = await loadModule('../src/purge.ts');

const manifest = { capabilities: ['storage', 'workspace.write'] };
const signal = new AbortController().signal;
const open = async (t, options) => {
  const page = await openWorkspace(t, { manifest, ...options });
  page.host.binding.userData = app.userDataServices();
  return page;
};
const live = ({ workspace }, note) =>
  workspace.docCollection.docs.get(note).spaceDoc;

const lineOf = doc =>
  [...doc.getMap('blocks')].find(
    ([, block]) => block.get('sys:flavour') === 'affine:paragraph'
  )[0];

/** Everything that two plugins can keep in one note. */
function fill(doc) {
  const line = lineOf(doc);
  doc.transact(() => {
    for (const plugin of [id, other]) {
      doc.getMap(`ext:${plugin}:${line}`).set('color', 'red');
      doc.getMap(`ext:${plugin}`).set(line, new Y.Map([['old', 1]]));
      const joined = doc.getMap(`ext:${plugin}$joined:${line}`);
      joined.set('from', new Y.Map([['a', 1]]));
      joined.set('from$removed', []);
      doc.getText(`ext-text:${plugin}:body:${line}`).insert(0, 'draft');
      doc
        .getMap(`ext:$blobs:${line}`)
        .set(`${plugin}$1:file`, { size: 2000, mime: 'image/png' });
    }
  });
}

/** Undefined if a note has nothing of the plugin. */
const kept = (doc, plugin) => {
  const found = {};
  for (const name of doc.share.keys()) {
    if (name.startsWith('ext:$blobs')) {
      const own = [...doc.getMap(name).keys()].filter(key =>
        key.startsWith(plugin)
      );
      if (own.length) {
        found[name] = own;
      }
    } else if (name.startsWith('ext') && name.includes(plugin)) {
      const root = name.startsWith('ext-text:')
        ? doc.getText(name)
        : doc.getMap(name);
      const value = root.toJSON();
      if (value.length ?? Object.keys(value).length) {
        found[name] = value;
      }
    }
  }
  return Object.keys(found).length ? found : undefined;
};
const blocksOf = doc => doc.getMap('blocks').toJSON();

async function stored({ engine }, note) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, (await engine.storage.getDoc(note)).bin);
  return doc;
}

/** Notes with data of two plugins: closed, open, in Trash and without any. */
async function filled(t, options) {
  const first = await open(t);
  const { ctx, ws } = first;
  const notes = {};
  for (const name of ['closed', 'open', 'trash', 'plain']) {
    notes[name] = await ctx.docs.create(ws, {
      title: name,
      blocks: [{ flavour: 'affine:paragraph', text: name }],
    });
    if (name !== 'plain') {
      fill(live(first, notes[name]));
    }
  }
  const { rootYDoc } = first.workspace;
  for (const plugin of [id, other]) {
    rootYDoc.getMap(`plugin:${plugin}`).set('deck', { cards: 3 });
    rootYDoc
      .getMap('plugin:$blobs')
      .set(`${plugin}$1:cover`, { size: 500, mime: 'image/png' });
    const settings = rootYDoc.getMap('plugin-settings');
    settings.set(plugin, { size: 1, color: 'red' });
    settings.set(`${plugin}@version`, '1.0.0');
    settings.set(`${plugin}@set:size`, { version: '1.0.0', value: 1 });
    // In two formats, and one removed.
    settings.set(`${plugin}@1:size`, 2);
    settings.set(`${plugin}@2:size`, 3);
    settings.set(`${plugin}@2:color`, undefined);
  }
  first.ctx.storage.user.set('page', 7);
  first.workspace.docCollection.meta.setDocMeta(notes.trash, { trash: true });
  await first.engine.waitForUpdated();

  const page = await open(t, { name: ws.id, ...options });
  await page.engine.waitForDocLoaded(page.workspace.rootYDoc.guid);
  await until(() => page.workspace.docCollection.docs.has(notes.plain));
  page.workspace.docCollection.docs.get(notes.open).load();
  await page.engine.waitForDocLoaded(notes.open);
  return { ...page, notes, first };
}

test('the data of one plugin is counted and deleted, and nothing else', async t => {
  const page = await filled(t);
  const { host, workspace, notes } = page;
  const { docs } = workspace.docCollection;
  const run = remove => host.pluginData(id, { remove, signal });
  await assert.rejects(run(false), { code: 'unavailable' });
  await host.enable(id, false);

  const progress = [];
  const data = await host.pluginData(id, {
    signal,
    onProgress: (...step) => progress.push(step),
  });
  const { bytes, ...counts } = data;
  assert.deepEqual(counts, {
    shared: 1,
    settings: 2,
    own: 1,
    records: 12,
    notes: 3,
    files: 2,
    fileBytes: 2500,
    left: [],
  });
  assert(bytes > 100 && bytes < 2000);
  assert.deepEqual(progress.at(-1), [4, 4]);
  assert.equal(docs.get(notes.closed).loaded, false);
  assert.deepEqual(pluginsWithData(workspace.rootYDoc), [other, id].sort());

  // Another member has the note open and writes in it meanwhile.
  const names = ['closed', 'open', 'trash'];
  const before = {};
  for (const name of names) {
    before[name] = await stored(page, notes[name]);
    assert(kept(before[name], id));
  }
  const peer = await stored(page, notes.closed);
  const paragraph = peer.getMap('blocks').get(lineOf(peer));
  paragraph.get('prop:text').insert(0, 'still ');

  const { left, records } = await run(true);
  assert.deepEqual([left, records], [[], 12]);
  assert.equal(docs.get(notes.closed).loaded, false);
  await page.engine.waitForUpdated();
  for (const name of names) {
    const after = await stored(page, notes[name]);
    assert.equal(kept(after, id), undefined);
    assert.deepEqual(kept(after, other), kept(before[name], other));
    assert.deepEqual(blocksOf(after), blocksOf(before[name]));
  }
  assert.equal(kept(live(page, notes.open), id), undefined);

  const mine = await stored(page, notes.closed);
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(mine));
  Y.applyUpdate(mine, Y.encodeStateAsUpdate(peer));
  for (const doc of [mine, peer]) {
    assert.equal(kept(doc, id), undefined);
    assert(kept(doc, other));
    const text = doc.getMap('blocks').get(lineOf(doc)).get('prop:text');
    assert.equal(text.toString(), 'still closed');
  }

  assert.deepEqual(pluginsWithData(workspace.rootYDoc), [other]);
  assert.equal(
    [...workspace.rootYDoc.getMap('plugin-settings').keys()].some(key =>
      key.startsWith(id)
    ),
    false
  );
  assert(workspace.rootYDoc.getMap('plugin-settings').has(`${other}@2:size`));
  const again = await run(false);
  assert.deepEqual(
    [again.shared, again.settings, again.own, again.notes, again.files],
    [0, 0, 0, 0, 0]
  );
});

test('a member who was offline does not bring deleted settings back', async t => {
  const page = await filled(t);
  const { host, workspace } = page;
  const { rootYDoc } = workspace;
  const away = new Y.Doc();
  Y.applyUpdate(away, Y.encodeStateAsUpdate(rootYDoc));
  // Meanwhile that member changes a setting of another plugin.
  away.getMap('plugin-settings').set(`${other}@1:size`, 9);
  await host.enable(id, false);
  await host.pluginData(id, { remove: true, signal });
  Y.applyUpdate(rootYDoc, Y.encodeStateAsUpdate(away));
  Y.applyUpdate(away, Y.encodeStateAsUpdate(rootYDoc));
  for (const doc of [rootYDoc, away]) {
    const saved = doc.getMap('plugin-settings');
    assert(![...saved.keys()].some(key => key.startsWith(id)));
    assert.equal(saved.get(`${other}@1:size`), 9);
  }
  assert.deepEqual(pluginsWithData(rootYDoc), [other]);
});

test('Undo does not bring deleted plugin data back', async t => {
  const page = await filled(t);
  const { host, notes } = page;
  const doc = live(page, notes.open);
  const history = new Y.UndoManager(doc.getMap('blocks'), {
    trackedOrigins: new Set(['user']),
  });
  t.after(host.binding.attach(doc, history));
  const text = doc.getMap('blocks').get(lineOf(doc)).get('prop:text');
  doc.transact(() => text.insert(0, 'more '), 'user');
  await host.enable(id, false);
  await host.pluginData(id, { remove: true, signal });
  history.undo();
  assert.equal(text.toString(), 'open');
  assert.equal(kept(doc, id), undefined);
});

test('Undo and Redo do not bring back what the plugin itself wrote or deleted', async t => {
  const page = await filled(t);
  const { ctx, host, notes } = page;
  const doc = live(page, notes.open);
  const line = lineOf(doc);
  const history = new Y.UndoManager(doc.getMap('blocks'), {
    trackedOrigins: new Set(['user']),
  });
  let detach = host.binding.attach(doc, history);
  t.after(() => detach());
  const before = kept(doc, other);
  const text = doc.getMap('blocks').get(line).get('prop:text');
  const handle = await ctx.docs.get(page.ws, notes.open);
  t.after(() => handle.dispose());
  const write = fn => handle.transact(fn);
  write(() => handle.records(line).set('color', 'blue'));
  write(() => handle.sharedText(line, 'body').set('secret two'));
  // One step with data of both plugins and a file.
  doc.transact(() => {
    text.insert(0, 'more ');
    for (const plugin of [id, other]) {
      doc.getMap(`ext:${plugin}:${line}`).delete('color');
      doc.getMap(`ext:${plugin}`).delete(line);
      doc.getMap(`ext:$blobs:${line}`).delete(`${plugin}$1:file`);
    }
  }, 'user');
  write(() => handle.records(line).set('later', 1));
  // For Redo.
  history.undo();
  // An editor that is closed keeps its steps for when it opens again.
  detach();
  await host.enable(id, false);
  await host.pluginData(id, { remove: true, signal });
  detach = host.binding.attach(doc, history);
  history.redo();
  assert.equal(kept(doc, id), undefined);
  while (history.canUndo()) {
    history.undo();
    assert.equal(kept(doc, id), undefined);
  }
  assert.equal(text.toString(), 'open');
  assert.deepEqual(Object.keys(kept(doc, other)), Object.keys(before));
  while (history.canRedo()) {
    history.redo();
    assert.equal(kept(doc, id), undefined);
  }
  assert.equal(text.toString(), 'more open');
  await page.engine.waitForUpdated();
  const saved = await stored(page, notes.open);
  assert.equal(kept(saved, id), undefined);
  assert.deepEqual(blocksOf(saved), blocksOf(doc));
});

test('Undo does not bring back data that was gone before the purge', async t => {
  const page = await filled(t);
  const { ctx, host, notes } = page;
  page.workspace.docCollection.docs.get(notes.plain).load();
  await page.engine.waitForDocLoaded(notes.plain);
  const doc = live(page, notes.plain);
  const history = new Y.UndoManager(doc.getMap('blocks'));
  t.after(host.binding.attach(doc, history));
  const handle = await ctx.docs.get(page.ws, notes.plain);
  t.after(() => handle.dispose());
  const line = lineOf(doc);
  handle.transact(() => handle.records(line).set('color', 'blue'));
  handle.transact(() => handle.records(line).delete('color'));
  await host.enable(id, false);
  const data = await host.pluginData(id, { remove: true, signal });
  assert.equal(data.notes, 3);
  while (history.canUndo()) {
    history.undo();
    assert.equal(kept(doc, id), undefined);
  }
});

for (const isOpen of [true, false])
  test(`undo() of an edit keeps deleted plugin data deleted (${isOpen ? 'open' : 'closed'} note)`, async t => {
    const page = await filled(t);
    const { ctx, ws, host, notes, workspace, engine } = page;
    const note = isOpen ? notes.open : notes.closed;
    const read = async () =>
      isOpen ? live(page, note) : await stored({ engine }, note);
    const original = await read();
    const line = lineOf(original);
    const blocks = blocksOf(original);
    const others = kept(original, id);
    const mine = await ctx.docs.edit(ws, note, doc => doc.deleteBlock(line));
    // The app keeps files of deleted blocks, for Undo.
    assert.deepEqual(Object.keys(kept(await read(), other)), [
      `ext:$blobs:${line}`,
    ]);
    await host.pluginData(other, { remove: true, signal });
    await mine.undo();
    await engine.waitForUpdated();
    const after = await read();
    // The block and the data of other plugins come back.
    assert.deepEqual(blocksOf(after), blocks);
    assert.deepEqual(kept(after, id), others);
    assert.equal(kept(after, other), undefined);
    assert.equal(kept(await stored({ engine }, note), other), undefined);
    // What the plugin saves later is not deleted data.
    const doc = await ctx.docs.get(ws, note);
    t.after(() => doc.dispose());
    const content = workspace.docCollection.docs.get(note).spaceDoc;
    content.getMap(`ext:${other}:${line}`).set('color', 'new');
    const next = await ctx.docs.edit(ws, note, doc => doc.deleteBlock(line));
    assert.equal(kept(content, other), undefined);
    await next.undo();
    assert.deepEqual(kept(content, other), {
      [`ext:${other}:${line}`]: { color: 'new' },
    });
  });

test('a member who can only read deletes nothing', async t => {
  const { host, notes, ...page } = await filled(t);
  await host.enable(id, false);
  host.binding.canWriteWorkspace = false;
  await assert.rejects(host.pluginData(id, { remove: true, signal }), {
    code: 'read_only',
  });
  assert(kept(await stored(page, notes.closed), id));
  // Looking is allowed.
  assert.equal((await host.pluginData(id, { signal })).notes, 3);
});

test('data goes only while the account is an owner or admin', async t => {
  const { host, notes, ...page } = await filled(t);
  const { binding } = host;
  await host.enable(id, false);
  const remove = () => host.pluginData(id, { remove: true, signal });
  const isKept = async () => {
    assert(page.workspace.rootYDoc.getMap(`plugin:${id}`).size);
    assert(kept(await stored(page, notes.closed), id));
  };
  // The page still shows the button from before.
  binding.managePermission = async () => false;
  await assert.rejects(remove(), { code: 'permission_denied' });
  await isKept();
  binding.managePermission = async () => undefined;
  await assert.rejects(remove(), { code: 'offline' });
  await isKept();
  assert.equal((await host.pluginData(id, { signal })).notes, 3);
  binding.managePermission = async () => true;
  binding.canManageWorkspace = false;
  await assert.rejects(remove(), { code: 'permission_denied' });
  await isKept();
  binding.canManageWorkspace = true;
  assert.equal((await remove()).notes, 3);
  assert.equal(page.workspace.rootYDoc.getMap(`plugin:${id}`).size, 0);
});

test('a deletion waits for a slow server, and says so', async t => {
  const page = await filled(t);
  const { host } = page;
  await host.enable(id, false);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answer = Promise.withResolvers();
  const asked = Promise.withResolvers();
  host.binding.managePermission = () => {
    asked.resolve();
    return answer.promise;
  };
  let waits = 0;
  const removal = host.pluginData(id, {
    remove: true,
    signal,
    onWaiting: () => waits++,
  });
  await asked.promise;
  assert.equal(waits, 0);
  t.mock.timers.tick(5000);
  assert.equal(waits, 1);
  assert(page.workspace.rootYDoc.getMap(`plugin:${id}`).size);
  t.mock.timers.reset();
  answer.resolve(true);
  assert.equal((await removal).notes, 3);
  assert.equal(page.workspace.rootYDoc.getMap(`plugin:${id}`).size, 0);
});

test('notes that cannot be checked or changed are named', async t => {
  const { host, notes, ...page } = await filled(t);
  const { docs } = page.workspace.docCollection;
  await host.enable(id, false);
  // Listed by the server, but its content has not arrived.
  docs.set('missing', { loaded: false });
  host.binding.docPermission = async (_, note) => () => note !== notes.closed;
  const { left, notes: changed } = await host.pluginData(id, {
    remove: true,
    signal,
  });
  assert.equal(changed, 2);
  assert.deepEqual(
    left.sort((a, b) => (a.reason < b.reason ? -1 : 1)),
    [
      { id: notes.closed, reason: 'denied' },
      { id: 'missing', reason: 'missing' },
    ]
  );
  assert(kept(await stored(page, notes.closed), id));
});

test('closed notes are read once the database is open, unless cancelled', async t => {
  const { host, notes, engine } = await filled(t);
  await host.enable(id, false);
  const { storage } = engine;
  const { getDoc } = storage;
  let open;
  const opened = new Promise(resolve => (open = resolve));
  let isOpen = false;
  t.mock.method(storage.connection, 'waitForConnected', () => opened);
  t.mock.method(storage, 'getDoc', async note => {
    if (!isOpen) {
      throw new Error('Connection has not been established');
    }
    return getDoc.call(storage, note);
  });
  const cancel = new AbortController();
  const cancelled = host.pluginData(id, { signal: cancel.signal });
  const counting = host.pluginData(id, { signal });
  cancel.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  isOpen = true;
  open();
  const { left, notes: found } = await counting;
  assert.deepEqual(left, []);
  assert.equal(found, Object.keys(notes).length - 1);
});

test('deleting stops when it is cancelled or the plugin is turned on', async t => {
  const { host, notes, ...page } = await filled(t);
  await host.enable(id, false);
  const cancel = new AbortController();
  host.binding.docPermission = async () => {
    cancel.abort();
    return () => true;
  };
  await assert.rejects(
    host.pluginData(id, { remove: true, signal: cancel.signal }),
    { name: 'AbortError' }
  );
  host.binding.docPermission = async () => {
    await host.enable(id, true);
    return () => true;
  };
  await assert.rejects(host.pluginData(id, { remove: true, signal }), {
    code: 'unavailable',
  });
  for (const name of ['closed', 'trash']) {
    assert(kept(await stored(page, notes[name]), id));
  }
  assert(page.workspace.rootYDoc.getMap(`plugin:${id}`).size);
});
