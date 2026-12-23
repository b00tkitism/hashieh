import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHost, dependencyId, fixture, id } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const { removeBlockData, replaceBlockData, restoreBlockData } =
  await loadModule('../src/snapshot.ts');
const { removeOrphans } = await loadModule('../src/orphans.ts');

const note = () => {
  const doc = new Y.Doc();
  for (const key of ['a', 'b']) {
    const block = new Y.Map();
    block.set('prop:text', new Y.Text(key));
    doc.getMap('blocks').set(key, block);
  }
  return doc;
};

const sync = (a, b) => {
  const [one, two] = [Y.encodeStateAsUpdate(a), Y.encodeStateAsUpdate(b)];
  Y.applyUpdate(a, two);
  Y.applyUpdate(b, one);
};

/** One device with the note open in an editor. */
async function device(t, from, capabilities = ['workspace.write']) {
  const host = createHost();
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(from));
  const history = new Y.UndoManager(doc.getMap('blocks'), {
    trackedOrigins: new Set(['user']),
  });
  t.after(host.binding.attach(doc, history));
  const ws = {
    id: 'w',
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs: new Map([['d', { spaceDoc: doc, loaded: true }]]),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
    engine: { doc: { waitForDocLoaded: async () => {} } },
  };
  host.binding.set(ws, 'd');
  t.after(() => host.binding.set());
  await host.load(
    [id, dependencyId].map(key =>
      fixture(key, { capabilities }, { activate: ctx => ctx })
    )
  );
  await host.start();
  const open = async key => (await host.activate(key)).docs.get(ws, 'd');
  return {
    host,
    doc,
    history,
    note: await open(id),
    other: await open(dependencyId),
  };
}

test('text that two offline devices write first, and then edit, keeps both', async t => {
  const base = note();
  const a = await device(t, base);
  const b = await device(t, base);
  const [one, two] = [a, b].map(side => side.note.sharedText('a', 'body'));
  assert.equal(one.value, '');
  // Reading leaves nothing behind.
  assert.equal([...a.doc.share.keys()].length, 1);
  a.note.transact(() => one.set('Hello'));
  b.note.transact(() => two.set('World'));
  sync(a.doc, b.doc);
  assert.equal(one.value, two.value);
  assert.match(one.value, /Hello/);
  assert.match(one.value, /World/);

  a.note.transact(() => one.set('one two three'));
  sync(a.doc, b.doc);
  a.note.transact(() =>
    one.edit([
      { start: 0, expected: 'one', replacement: '1' },
      { start: 13, expected: '', replacement: ' four' },
    ])
  );
  b.note.transact(() => two.set('one 2 three'));
  sync(a.doc, b.doc);
  assert.equal(one.value, '1 2 three four');
  assert.equal(two.value, one.value);
  // A copy of the document, such as a snapshot of the server, has it too.
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(b.doc));
  const c = await device(t, copy);
  assert.equal(c.note.sharedText('a', 'body').value, one.value);
});

test('Undo takes back only what this device wrote', async t => {
  const base = note();
  const a = await device(t, base);
  const b = await device(t, base);
  const [one, two] = [a, b].map(side => side.note.sharedText('a', 'body'));
  a.note.transact(() => one.set('ours'));
  sync(a.doc, b.doc);
  b.note.transact(() =>
    two.edit([{ start: 4, expected: '', replacement: ' theirs' }])
  );
  sync(a.doc, b.doc);
  a.history.undo();
  assert.equal(one.value, ' theirs');
  a.history.redo();
  assert.equal(one.value, 'ours theirs');
  // Deleting the block takes the text with it, in the same step.
  const blocks = a.doc.getMap('blocks');
  a.doc.transact(() => {
    // The app calls this for every block that it deletes.
    removeBlockData(a.doc, 'a');
    blocks.delete('a');
  }, 'user');
  assert.equal(one.value, '');
  a.history.undo();
  assert.equal(one.value, 'ours theirs');
});

test('events tell which part changed and who did it', async t => {
  const base = note();
  const a = await device(t, base);
  const b = await device(t, base);
  const text = a.note.sharedText('a', 'body');
  const events = [];
  const changes = [];
  const listener = text.onDidChange(event => events.push(event));
  a.note.onDidChange(event => changes.push(event));
  a.note.transact(() => text.set('one two three'));
  sync(a.doc, b.doc);
  const remote = b.note.sharedText('a', 'body');
  b.note.transact(() =>
    remote.edit([
      { start: 0, expected: 'one', replacement: '1' },
      { start: 8, expected: 'three', replacement: '' },
    ])
  );
  sync(a.doc, b.doc);
  assert.deepEqual(events, [
    {
      value: 'one two three',
      changes: [{ start: 0, removed: 0, inserted: 'one two three' }],
      local: true,
      source: 'plugin',
      self: true,
    },
    {
      value: '1 two ',
      changes: [
        { start: 0, removed: 3, inserted: '1' },
        { start: 8, removed: 5, inserted: '' },
      ],
      local: false,
      source: 'remote',
      self: false,
    },
  ]);
  assert.deepEqual(
    changes.map(({ changed }) => changed),
    [['a'], ['a']]
  );
  listener.dispose();
  a.note.transact(() => text.set(''));
  assert.equal(events.length, 2);
});

test('texts belong to one plugin, block and key, and need a transaction', async t => {
  const { note: mine, other } = await device(t, note());
  const text = mine.sharedText('a', 'a:b %');
  assert.throws(() => text.set('x'), { code: 'invalid' });
  mine.transact(() => text.set('x'));
  assert.equal(mine.sharedText('a', 'a').value, '');
  assert.equal(mine.sharedText('b', 'a:b %').value, '');
  assert.equal(other.sharedText('a', 'a:b %').value, '');
  for (const key of ['', undefined, 1, 'x'.repeat(257), '\uD800']) {
    assert.throws(() => mine.sharedText('a', key), { code: 'invalid' });
  }
  const write = fn => () => mine.transact(fn);
  const edit = (start, expected, replacement = '') =>
    write(() => text.edit([{ start, expected, replacement }]));
  assert.throws(edit(0, 'y'), { code: 'stale' });
  assert.throws(edit(1, 'x'), { code: 'invalid' });
  assert.throws(edit(0.5, ''), { code: 'invalid' });
  assert.throws(
    write(() =>
      text.edit([
        { start: 0, expected: 'x', replacement: '1' },
        { start: 0, expected: 'x', replacement: '2' },
      ])
    ),
    { code: 'invalid' }
  );
  assert.throws(
    write(() => mine.sharedText('gone', 'k').set('x')),
    { code: 'not_found' }
  );
  // A failed transaction leaves nothing.
  assert.throws(
    write(() => {
      text.set('half');
      throw new Error('Stop');
    }),
    /Stop/
  );
  assert.equal(text.value, 'x');
});

test('a reader cannot write', async t => {
  const { note: handle } = await device(t, note(), []);
  assert.equal(handle.canWrite, false);
  const text = handle.sharedText('a', 'body');
  assert.throws(() => text.set('x'), /capability/);
});

const textOf = (doc, block, plugin = id) =>
  doc.getText(`ext-text:${plugin}:body:${block}`);

test('text follows its block with the records of the plugin', () => {
  const doc = note();
  textOf(doc, 'a').insert(0, 'draft');
  textOf(doc, 'a', dependencyId).insert(0, 'other');
  doc.getMap(`ext:${dependencyId}:b`).set('n', 1);
  replaceBlockData(doc, 'a', 'b');
  assert.equal(textOf(doc, 'b').toString(), 'draft');
  // Never the text of one block with the records of another.
  assert.equal(textOf(doc, 'b', dependencyId).toString(), '');
  removeBlockData(doc, 'a');
  assert.equal(textOf(doc, 'a').toString(), '');
  textOf(doc, 'a').insert(0, 'later');
  replaceBlockData(doc, 'a', 'b');
  assert.equal(textOf(doc, 'b').toString(), 'draft');
});

test('a snapshot restores only text that has a valid name', () => {
  const doc = note();
  restoreBlockData(doc, 'a', {
    pluginData: {
      [`ext:${id}:texts`]: { body: 'draft', '': 'no', list: ['no'] },
      'ext:Not valid:texts': { body: 'no' },
      [`ext:${dependencyId}:texts`]: 'no',
    },
  });
  assert.equal(textOf(doc, 'a').toString(), 'draft');
  assert.deepEqual(
    [...doc.share.keys()].filter(key => key.startsWith('ext')),
    [`ext-text:${id}:body:a`]
  );
});

test('text that arrives for a deleted block is cleaned up', () => {
  const doc = note();
  doc.getMap('blocks').delete('a');
  textOf(doc, 'a').insert(0, 'late');
  textOf(doc, 'b').insert(0, 'kept');
  assert.equal(removeOrphans(doc), false);
  assert.equal(textOf(doc, 'a').toString(), '');
  assert.equal(textOf(doc, 'b').toString(), 'kept');
});

test('closed notes and record reads include the text', async t => {
  const { host, doc } = await device(t, note());
  textOf(doc, 'a').insert(0, 'draft');
  const ctx = await host.activate(id);
  host.binding.workspace.engine.doc.storage = {
    getDoc: async () => ({ bin: Y.encodeStateAsUpdate(doc) }),
  };
  const [block] = await ctx.docs.readBlocks({ id: 'w' }, 'd', ['a'], {
    records: true,
  });
  assert.deepEqual(block.texts, { body: 'draft' });
});
