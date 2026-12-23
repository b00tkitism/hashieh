// BlockSuite makes the model of a block only after the transaction that adds
// it. Until then, the edits of a plugin have to work without one.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app, openWorkspace } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

const names = { card: `${plugin}:card`, frame: `${plugin}:frame` };
names.box = `${plugin}:box`;
const link = `${plugin}.link`;
const mount = () => ({ dispose() {} });
const custom = {
  manifest: {
    capabilities: ['workspace.write', 'storage'],
    contributes: {
      blockFlavours: Object.values(names),
      inlineAttributes: [link],
    },
  },
  plugin: {
    configure(host) {
      const defaults = { target: '', count: 0 };
      const add = (flavour, more) =>
        host.registerBlock({ flavour, version: 1, defaults, mount, ...more });
      add(names.card);
      add(names.frame, { editableText: true });
      add(names.box, { children: true });
      host.registerInline({ name: link, prefix: '[[', suffix: ']]', mount });
    },
    activate: ctx => ctx,
  },
};
const line = (text, more) => ({ flavour: 'affine:paragraph', text, ...more });
const todo = text => ({
  flavour: 'affine:list',
  text,
  props: { type: 'todo' },
});
const card = (text, type = 'card', props = {}) => ({
  flavour: names[type],
  text,
  props,
});
const table = (...cells) => ({ flavour: 'affine:table', props: { cells } });
const invalid = { code: 'invalid' };

/** Shared data with its types, without the times that differ in each run. */
function dump(value) {
  if (value instanceof Y.Text) {
    return { text: value.toDelta() };
  }
  if (value instanceof Y.Array) {
    return { list: value.toArray().map(dump) };
  }
  if (value instanceof Y.Map) {
    return {
      map: Object.fromEntries(
        [...value]
          .filter(([key]) => !key.startsWith('prop:meta:'))
          .map(([key, item]) => [key, dump(item)])
      ),
    };
  }
  return value;
}
const dataOf = doc => dump(doc.getMap('blocks'));

/** A value of a model without its signals and caches. */
function plain(value) {
  if (value?.yText) {
    return { text: value.yText.toDelta() };
  }
  if (Array.isArray(value)) {
    return value.map(plain);
  }
  if (value?.yMap) {
    return value.yMap.toJSON();
  }
  return value && typeof value === 'object'
    ? Object.fromEntries(
        Object.entries(value)
          .filter(([key]) => !key.endsWith('$'))
          .map(([key, item]) => [key, plain(item)])
      )
    : value;
}

/** What the models say. It has to be what the shared data says. */
function modelsOf(store) {
  const blocks = store.spaceDoc.getMap('blocks');
  assert.deepEqual(
    Object.keys(store.blocks.peek()).sort(),
    [...blocks.keys()].sort()
  );
  const read = {};
  for (const [id, block] of blocks) {
    const { model } = store.getBlock(id);
    assert.equal(model.yBlock, block);
    const children = model.children.map(child => child.id);
    assert.deepEqual(children, block.get('sys:children').toArray(), id);
    const props = {};
    for (const key of model.keys.filter(key => !key.startsWith('meta:'))) {
      props[key] = plain(model.props[key]);
      const stored = block.get('prop:' + key);
      if (stored !== undefined && !(stored instanceof Y.AbstractType)) {
        assert.equal(model.props[key], stored, key);
        assert.equal(model.props[key + '$'].value, stored, key);
      }
    }
    read[id] = { flavour: model.flavour, children, props };
  }
  return read;
}

/** Files that the plugin stored. Only their keys matter here. */
const blobs = () => ({
  registerSource: async () => {},
  unregisterSource: async () => {},
  set: async () => {},
});

/** A note with the lines "one" and "two", closed or in an editor. */
async function open(t, { shown = false, from } = {}) {
  const page = await openWorkspace(t, {
    modules: app.modules,
    engine: { blob: blobs() },
    ...custom,
  });
  const { ctx, ws, host, workspace } = page;
  const { docCollection } = workspace;
  // The same IDs in every run.
  let count = 0;
  docCollection.idGenerator = () => `id${count++}`;
  const id = from
    ? docCollection.createDoc().id
    : await ctx.docs.create(ws, {
        title: 'Note',
        blocks: [line('one'), line('two')],
      });
  const document = docCollection.docs.get(id);
  host.binding.notes.close(document);
  for (const schema of host.extensions.schemas.values()) {
    document.storeExtensions.push(app.BlockSchemaExtension(schema));
  }
  if (from) {
    // Another device with the same note.
    document.load();
    Y.applyUpdate(document.spaceDoc, from);
  }
  if (shown) {
    // Not the store that the app may have made before it knew these blocks.
    const store = document.getStore({ id: 'shown' }).load();
    const { Text } = app.modules['@blocksuite/affine/store'];
    host.binding.editor = target =>
      target === document.spaceDoc ? { store, Text } : undefined;
    const { undoManager } = store.history;
    undoManager.clear();
    t.after(host.binding.attach(document.spaceDoc, undoManager));
  }
  const doc = await ctx.docs.get(ws, id);
  const find = text => doc.blocks().find(block => block.text === text)?.id;
  const editor = () =>
    host.binding.editor?.(document.spaceDoc) ??
    host.binding.notes.editor(document);
  return {
    ...page,
    id,
    doc,
    document,
    find,
    note: doc.blocks().find(({ flavour }) => flavour === 'affine:note').id,
    get store() {
      return editor().store;
    },
    data: () => dataOf(document.spaceDoc),
    /** A refused edit can use up some IDs, and so does the store after it. */
    numberFrom(next) {
      editor();
      count = next;
    },
    tree(id = this.note) {
      const { flavour, text, children } = doc.block(id);
      const name = flavour.startsWith('affine:')
        ? text || flavour.slice('affine:'.length)
        : `[${text}]`;
      return children.length
        ? [name, ...children.map(key => this.tree(key))]
        : name;
    },
  };
}

// Each list of steps runs as one transaction and as one for each step.
const cases = {
  'a line is added, changed, moved and filled': [
    ({ doc, note }, $) => ($.a = doc.insertBlock(note, line('new'))),
    ({ doc }, $) => doc.updateBlock($.a, { type: 'h3' }),
    ({ doc, note, find }, $) => doc.moveBlock($.a, note, find('one')),
    ({ doc }, $) => doc.setText($.a, 'A new line'),
    ({ doc }, $) => doc.formatText($.a, 2, 3, { bold: true }),
    ({ doc }, $) => doc.replaceText($.a, 3, 2, 'EW', { inherit: 'left' }),
    ({ doc }, $) =>
      doc.applyTextEdits([
        { id: $.a, start: 6, expected: 'line', replacement: 'heading' },
      ]),
    ({ doc }, $) => doc.insertInline($.a, 0, '[[x]]', { [link]: 'x' }),
    ({ doc }, $) => doc.setInline($.a, 0, 5, { [link]: 'y' }),
    ({ doc }, $) => doc.updateBlock($.a, { type: 'h3' }),
  ],
  'blocks go into, beside and out of new blocks': [
    ({ doc, note }, $) => ($.a = doc.insertBlock(note, todo('a'))),
    ({ doc }, $) => ($.b = doc.insertBlock($.a, line('b'))),
    ({ doc }, $) => ($.c = doc.insertBlock($.a, line('c'), $.b)),
    ({ doc }, $) =>
      ($.d = doc.insertBlock($.c, line('d', { children: [todo('e')] }))),
    ({ doc }, $) => doc.updateBlock($.a, { checked: true }),
    ({ doc }, $) => doc.updateBlock($.d, { type: 'quote' }),
    // One that was there into a new one, and changed there.
    ({ doc, find }, $) => doc.moveBlock(find('one'), $.a, $.b),
    ({ doc, find }) => doc.updateBlock(find('one'), { type: 'h2' }),
    ({ doc, find }, $) => doc.moveBlock($.b, { before: find('two') }),
    ({ doc, find }, $) => doc.moveBlock($.d, { after: find('two') }),
    ({ doc }, $) => doc.moveBlock($.c, { parent: $.d }),
    ({ doc, note }, $) => doc.moveBlock($.a, note),
    ({ doc, find }) => doc.deleteBlock(find('e')),
    ({ doc }, $) => doc.deleteBlock($.b),
  ],
  'every kind of block takes new props': [
    ({ doc, note }, $) =>
      ($.mark = doc.insertBlock(note, {
        flavour: 'affine:bookmark',
        props: { url: 'https://example.test/', caption: 'old' },
      })),
    ({ doc }, $) =>
      doc.updateBlock($.mark, { caption: null, title: 'T', style: 'list' }),
    ({ doc, note }, $) =>
      ($.code = doc.insertBlock(note, { flavour: 'affine:code', text: 'x' })),
    ({ doc }, $) => doc.updateBlock($.code, { language: 'rust' }),
    ({ doc, note }, $) =>
      ($.image = doc.insertBlock(note, {
        flavour: 'affine:image',
        props: { sourceId: $.file },
      })),
    ({ doc }, $) => doc.updateBlock($.image, { width: 20, caption: 'c' }),
    ({ doc, note }, $) =>
      ($.link = doc.insertBlock(note, {
        flavour: 'affine:embed-linked-doc',
        props: { pageId: $.page },
      })),
    ({ doc }, $) => doc.updateBlock($.link, { title: 'Alias' }),
  ],
  'a table changes its size': [
    ({ doc, note }, $) =>
      ($.a = doc.insertBlock(note, table(['a', 'b'], ['c', 'd']))),
    ({ doc }, $) =>
      doc.updateBlock($.a, {
        cells: [
          ['a', 'B', 'x'],
          ['c', 'd', 'y'],
          ['e', 'f', 'z'],
        ],
      }),
    ({ doc }, $) => doc.updateBlock($.a, { cells: [['a', 'B']] }),
    ({ doc, find }, $) => doc.moveBlock($.a, { before: find('two') }),
  ],
  'a database gets, changes and moves rows, columns and views': [
    ({ doc, note }, $) => {
      $.a = doc.insertBlock(note, {
        flavour: 'affine:database',
        props: {
          title: 'Tasks',
          columns: [
            { id: 'count', name: 'Count', type: 'number' },
            { id: 'state', name: 'State', type: 'select', options: ['x'] },
          ],
          rows: [{ title: 'first', Count: 1 }],
        },
      });
      $.db = () => doc.database($.a);
      $.first = $.db().rows()[0].id;
    },
    (_, $) => $.db().setTitle('Work'),
    (_, $) => ($.second = $.db().insertRow({ title: 'second', count: 2 })),
    (_, $) => ($.third = $.db().insertRow({ title: 'third' }, $.second)),
    (_, $) => $.db().moveRow($.second, $.first),
    (_, $) => $.db().moveRow($.first),
    (_, $) =>
      $.db().setCell($.first, 'state', $.db().columns()[2].options[0].id),
    (_, $) => ($.text = $.db().addColumn({ name: 'Text', type: 'rich-text' })),
    (_, $) => $.db().setCell($.third, $.text, 'words'),
    (_, $) => $.db().updateColumn('count', { type: 'rich-text', name: 'N' }),
    (_, $) => $.db().setCell($.second, 'title', 'Second'),
    (_, $) => $.db().addView({ type: 'kanban', groupBy: 'state' }),
    ({ doc }, $) => ($.below = doc.insertBlock($.third, line('below'))),
    ({ doc }, $) => doc.updateBlock($.below, { type: 'h1' }),
    (_, $) => $.db().deleteRow($.first),
    ({ doc, find }, $) => doc.moveBlock(find('one'), $.a, $.third),
    (_, $) => $.db().deleteColumn($.text),
  ],
  'custom blocks and their hidden lines stay together': [
    ({ doc, note }, $) => ($.a = doc.insertBlock(note, line('a'))),
    ({ doc }, $) =>
      ($.card = doc.insertCustomBlock(card('card'), { before: $.a })),
    ({ doc }, $) => doc.updateCustomBlock($.card, { text: 'Card' }),
    ({ doc }, $) =>
      doc.updateCustomBlock($.card, { props: { count: 2, target: 'x' } }),
    ({ doc, note }, $) => doc.insertBlock(note, line('above'), $.card),
    ({ doc }, $) => ($.next = doc.insertCustomBlock(card('next'), $.card)),
    ({ doc, find }, $) => doc.moveBlock(find('one'), { after: $.card }),
    ({ doc, find }, $) => doc.moveBlock($.card, { after: find('two') }),
    ({ doc, note }, $) => doc.moveBlock($.next, note, $.card),
    ({ doc }, $) => doc.moveBlock($.a, { before: $.next }),
    ({ doc, note }, $) =>
      ($.frame = doc.insertCustomBlock(card('frame', 'frame'), {
        parent: note,
      })),
    ({ doc }, $) => doc.updateCustomBlock($.frame, { text: 'Frame' }),
    ({ doc }, $) =>
      ($.box = doc.insertCustomBlock(card('box', 'box'), { after: $.frame })),
    ({ doc }, $) => ($.inside = doc.insertBlock($.box, line('inside'))),
    ({ doc }, $) => doc.updateBlock($.inside, { type: 'h1' }),
    ({ doc }, $) => doc.updateCustomBlock($.box, { text: 'Box' }),
    ({ doc }, $) => doc.moveBlock($.box, { before: $.card }),
    ({ doc }, $) =>
      doc.deleteBlock($.next, { expected: doc.customBlock($.next) }),
  ],
  'new blocks take the place of blank lines': [
    ({ doc, note }, $) => ($.a = doc.insertBlock(note, line(''))),
    ({ doc }, $) => doc.records($.a).set('key', 'moves'),
    ({ doc }, $) =>
      ($.card = doc.insertCustomBlock(card('card'), {
        after: $.a,
        replaceEmpty: true,
      })),
    ({ doc, note }, $) => ($.b = doc.insertBlock(note, line(''))),
    ({ doc, find }, $) =>
      doc.moveBlock(find('one'), { after: $.b, replaceEmpty: true }),
    // Neither is blank any more.
    ({ doc, note }, $) => ($.c = doc.insertBlock(note, line(''))),
    ({ doc }, $) => doc.insertBlock($.c, line('below')),
    ({ doc }, $) =>
      doc.insertCustomBlock(card('last'), { after: $.c, replaceEmpty: true }),
  ],
};

async function prepare(t, options) {
  const page = await open(t, options);
  const $ = { file: 'file', page: page.id };
  $.file = await page.ctx.storage.blobs.put(
    new Blob(['picture'], { type: 'image/png' })
  );
  return { page, $ };
}

for (const shown of [false, true]) {
  const where = shown ? 'an open' : 'a closed';
  for (const [name, steps] of Object.entries(cases)) {
    test(`${name} in one transaction of ${where} note`, async t => {
      const one = await prepare(t, { shown });
      const many = await prepare(t, { shown });
      const before = one.page.data();
      assert.deepEqual(before, many.page.data());
      // A second editor of the same note, such as in a split view.
      const { document } = one.page;
      const beside = document.getStore({ id: 'beside' }).load();
      const peer = await open(t, {
        shown,
        from: Y.encodeStateAsUpdate(document.spaceDoc),
      });
      steps.forEach((step, index) => {
        try {
          many.page.doc.transact(() => step(many.page, many.$));
        } catch (cause) {
          throw new Error(`Step ${index} of many`, { cause });
        }
      });
      const seen = [];
      const watch = one.page.doc.onDidChange(event => seen.push(event));
      one.page.doc.transact(() =>
        steps.forEach((step, index) => {
          try {
            step(one.page, one.$);
          } catch (cause) {
            throw new Error(`Step ${index} of one`, { cause });
          }
        })
      );
      watch.dispose();
      const after = one.page.data();
      assert.deepEqual(after, many.page.data());
      const models = modelsOf(one.page.store);
      assert.deepEqual(models, modelsOf(many.page.store));
      assert.deepEqual(modelsOf(beside), models);

      // The event names what is there now, and nothing else.
      const [old, now] = [before, after].map(({ map }) => Object.keys(map));
      assert.equal(seen.length, 1);
      const [{ added, changed, removed, self }] = seen;
      assert.equal(self, true);
      assert.deepEqual(
        added.toSorted(),
        now.filter(id => !old.includes(id)).sort()
      );
      assert.deepEqual(
        removed.toSorted(),
        old.filter(id => !now.includes(id)).sort()
      );
      assert(changed.every(id => now.includes(id) && old.includes(id)));

      const { spaceDoc } = document;
      Y.applyUpdate(peer.document.spaceDoc, Y.encodeStateAsUpdate(spaceDoc));
      assert.deepEqual(peer.data(), after);
      assert.deepEqual(modelsOf(peer.store), models);

      if (shown) {
        const { history } = one.page.store;
        assert.equal(history.undoManager.undoStack.length, 1);
        one.page.store.undo();
        assert.deepEqual(one.page.data(), before);
        modelsOf(one.page.store);
        modelsOf(beside);
        one.page.store.redo();
        assert.deepEqual(one.page.data(), after);
        assert.deepEqual(modelsOf(one.page.store), models);
        assert.deepEqual(modelsOf(beside), models);
      }
    });

    test(`${name}, and an error at the end of ${where} note`, async t => {
      const { page, $ } = await prepare(t, { shown });
      const { doc, document } = page;
      const before = page.data();
      const models = modelsOf(page.store);
      const vector = Y.encodeStateVector(document.spaceDoc);
      const seen = [];
      const watch = doc.onDidChange(event => seen.push(event));
      assert.throws(
        () =>
          doc.transact(() => {
            steps.forEach(step => step(page, $));
            throw new Error('Too late');
          }),
        /Too late/
      );
      assert.deepEqual(page.data(), before);
      assert.deepEqual(modelsOf(page.store), models);
      assert.deepEqual(Y.encodeStateVector(document.spaceDoc), vector);
      // It works as if nothing had happened.
      doc.transact(() => steps.forEach(step => step(page, $)));
      modelsOf(page.store);
      watch.dispose();
      assert.equal(seen.length, 1);
    });
  }
}

test('the other methods of the handle know a new block too', async t => {
  const { doc, note, data } = await open(t);
  const heard = [];
  doc.transact(() => {
    const a = doc.insertBlock(note, line('a', { children: [line('b')] }));
    assert.equal(doc.parent(a), note);
    assert.equal(doc.block(a).children.length, 1);
    assert.deepEqual(doc.textRuns(a), [{ insert: 'a' }]);
    assert(doc.blocks().some(({ id }) => id === a));
    const records = doc.records(a);
    records.set('key', { any: 1 });
    assert.deepEqual(records.entries(), { key: { any: 1 } });
    const watch = doc.watchRecords(a, ({ keys }) => heard.push(keys));
    t.after(() => watch.dispose());
    doc.sharedText(a, 'key').set('shared');
    assert.equal(doc.sharedText(a, 'key').value, 'shared');
    const own = doc.insertCustomBlock(card('card'), { parent: a });
    const { text, props } = doc.customBlock(own);
    assert.equal(text, 'card');
    assert.deepEqual(props, { target: '', count: 0 });
    assert.equal(doc.readCustomBlock(own).status, 'ready');
    doc.updateCustomBlock(own, { props: { target: 'x' } });
    assert.equal(doc.customBlock(own).props.target, 'x');
    const rule = doc.insertBlock(note, { flavour: 'affine:divider' });
    assert.equal(doc.image(rule), undefined);
    const rows = doc.insertBlock(note, { flavour: 'affine:database' });
    const db = doc.database(rows);
    const events = db.onDidChange(({ added }) => heard.push(added.length));
    t.after(() => events.dispose());
    const row = db.insertRow({ title: 'row' });
    assert.equal(db.row(row).title, 'row');
    assert.equal(db.cell(row, 'title'), 'row');
    assert.equal(db.views().length, 1);
    db.deleteView(db.addView({ type: 'table' }));
    doc.deleteBlock(a, { recursive: true });
    assert.equal(doc.block(a), undefined);
    assert.equal(doc.block(own), undefined);
  });
  // The divider, the database and its row.
  assert.deepEqual(heard, [3]);
  assert(!JSON.stringify(data()).includes('card'));
});

test('any mix of edits is the same in one transaction as in many', async t => {
  let seed = 1;
  const random = max => {
    seed = (seed * 48271) % 2147483647;
    return seed % max;
  };
  const pick = list => list[random(list.length)];
  const texts = ['', '', 'some', 'words', '🌙'];
  const create = () =>
    pick([
      () => line(pick(texts)),
      () => line(pick(texts), { children: [line('x'), todo('y')] }),
      () => todo(pick(texts)),
      () => ({ flavour: 'affine:divider' }),
      () => ({ flavour: 'affine:code', text: pick(texts) }),
      () => table(['a', 'b'], ['c', 'd']),
      () => ({
        flavour: 'affine:database',
        props: {
          columns: [{ id: 'n', name: 'N', type: 'number' }],
          rows: [{ title: 'r', N: 1 }, { title: 's' }],
        },
      }),
    ])();
  /** An edit that means the same in two notes with the same content. */
  const edit = blocks => {
    const { id, flavour, children } = pick(blocks);
    const other = pick(blocks).id;
    const child = children.length ? pick(children) : undefined;
    const block = create();
    const text = pick(texts) || 'text';
    const type = pick(['h1', 'text', 'todo']);
    const own = card(text, pick(['card', 'frame', 'box']));
    const count = random(3);
    const place = pick([
      { before: other },
      { after: other },
      { parent: other },
      { after: other, replaceEmpty: true },
      undefined,
    ]);
    if (flavour === 'affine:database' && random(3)) {
      const next = child && pick(children);
      return pick([
        doc => doc.database(id).insertRow({ title: text, n: count }, child),
        doc => doc.database(id).moveRow(next, child),
        doc => doc.database(id).moveRow(next),
        doc => doc.database(id).setCell(child, 'n', count),
        doc => doc.database(id).deleteRow(child),
        doc => doc.database(id).updateColumn('n', { type: 'rich-text' }),
      ]);
    }
    if (flavour.startsWith(plugin) && random(3)) {
      const values = pick([{ text }, { props: { count } }]);
      return doc => doc.updateCustomBlock(id, values);
    }
    return pick([
      doc => doc.insertBlock(id, block),
      doc => doc.insertBlock(id, block, child),
      doc => doc.insertCustomBlock(own, place),
      doc => doc.insertCustomBlock(own, place),
      doc => doc.updateBlock(id, { type }),
      doc => doc.updateBlock(id, { cells: [['a', text], ['b']] }),
      doc => doc.setText(id, text),
      doc => doc.moveBlock(id, other, child),
      doc => doc.moveBlock(id, other),
      doc => doc.moveBlock(id, place ?? {}),
      doc => doc.moveBlock(id, place ?? {}),
      doc => doc.deleteBlock(id, { recursive: !!count }),
    ]);
  };
  const attempt = fn => {
    try {
      fn();
      return 'done';
    } catch (error) {
      return error.code ?? String(error);
    }
  };
  const rounds = Number(process.env.BA_ROUNDS ?? 20);
  const outcomes = {};
  for (let round = 1; round <= rounds; round++) {
    const shown = !!(round % 2);
    const [one, many] = [await open(t, { shown }), await open(t, { shown })];
    seed = round;
    const before = one.data();
    one.doc.transact(() => {
      for (let i = 0; i < 40; i++) {
        const blocks = one.doc.blocks();
        blocks.sort((a, b) => (a.id < b.id ? -1 : 1));
        const run = edit(blocks);
        const what = `round ${round}, edit ${i}: ${run}`;
        [one, many].forEach(page => page.numberFrom(100 * (i + 1)));
        const wanted = attempt(() => many.doc.transact(() => run(many.doc)));
        const outcome = attempt(() => run(one.doc));
        assert.equal(outcome, wanted, what);
        assert.deepEqual(one.data(), many.data(), what);
        outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
      }
    });
    const what = `round ${round}`;
    assert.deepEqual(one.data(), many.data(), what);
    assert.deepEqual(modelsOf(one.store), modelsOf(many.store), what);
    if (shown) {
      const after = one.data();
      one.store.undo();
      assert.deepEqual(one.data(), before, what);
      one.store.redo();
      assert.deepEqual(one.data(), after, what);
      modelsOf(one.store);
    }
  }
  // Most of them do something, and nothing fails for want of a model.
  assert(outcomes.done > rounds * 15, JSON.stringify(outcomes));
  // The last one is the schema of the store.
  const known = new Set(['done', 'invalid', 'stale', 'not_found', '9']);
  assert.deepEqual(
    Object.keys(outcomes).filter(key => !known.has(key)),
    []
  );
});

test('one edit of a closed note can be undone', async t => {
  const page = await open(t);
  const before = page.data();
  const edit = await page.ctx.docs.edit(page.ws, page.id, doc => {
    const id = doc.insertBlock(page.note, line('new'));
    doc.updateBlock(id, { type: 'h3' });
    doc.moveBlock(id, page.note, page.find('one'));
  });
  assert.deepEqual(page.tree(), ['note', 'new', 'one', 'two']);
  await edit.undo();
  assert.deepEqual(page.data(), before);
});

test('a refused edit of a new block changes nothing and can be caught', async t => {
  for (const shown of [false, true]) {
    const page = await open(t, { shown });
    const { doc, note, find } = page;
    doc.transact(() => {
      const a = doc.insertBlock(note, line('a'));
      const b = doc.insertBlock(a, line('b'));
      const rows = doc.insertBlock(note, {
        flavour: 'affine:database',
        props: { rows: [{ title: 'row' }] },
      });
      const cells = doc.insertBlock(note, table(['x']));
      const rule = doc.insertBlock(note, { flavour: 'affine:divider' });
      const own = doc.insertCustomBlock(card('card'), a);
      const gone = doc.insertBlock(note, line('gone'));
      doc.deleteBlock(gone);
      const row = doc.database(rows).rows()[0].id;
      const before = page.data();
      for (const [fn, error] of [
        [() => doc.updateBlock(a, { type: 'h9' }), invalid],
        [() => doc.updateBlock(a, { text: 'x' }), invalid],
        [() => doc.updateBlock(rows, { title: 'x' }), invalid],
        [() => doc.updateBlock(own, {}), invalid],
        [() => doc.updateBlock(cells, { cells: [] }), invalid],
        [() => doc.updateBlock(gone, { type: 'h1' }), { code: 'not_found' }],
        [() => doc.moveBlock(gone, note), { code: 'not_found' }],
        [() => doc.moveBlock(a, note, gone), { code: 'stale' }],
        [() => doc.moveBlock(a, { after: gone }), { code: 'not_found' }],
        [() => doc.insertCustomBlock(card('x'), gone), { code: 'not_found' }],
        // What may contain what.
        [() => doc.moveBlock(a, b), invalid],
        [() => doc.moveBlock(a, a), invalid],
        [() => doc.moveBlock(cells, a), invalid],
        [() => doc.moveBlock(rule, rows), invalid],
        [() => doc.moveBlock(a, rule), invalid],
        [() => doc.moveBlock(note, a), invalid],
        [() => doc.insertBlock(rule, line('x')), invalid],
        [() => doc.insertBlock(rows, table(['x'])), invalid],
        [() => doc.deleteBlock(a), invalid],
        [() => doc.database(rows).moveRow(a), { code: 'not_found' }],
        [() => doc.database(rows).moveRow(row, a), { code: 'not_found' }],
        [
          () => doc.updateCustomBlock(own, { text: 'x' }, card('other')),
          { code: 'stale' },
        ],
      ]) {
        assert.throws(fn, error, String(fn));
        assert.deepEqual(page.data(), before, String(fn));
      }
      doc.moveBlock(find('two'), a);
    });
    assert.deepEqual(page.tree().slice(0, 3), [
      'note',
      'one',
      ['a', 'b', 'two'],
    ]);
    modelsOf(page.store);
  }
});

test('rights are checked again for each edit of a new block', async t => {
  const page = await open(t);
  const { doc, note, host, id, ctx, ws } = page;
  let allowed = true;
  host.binding.docPermission = async () => () => allowed;
  const limited = await ctx.docs.get(ws, id);
  const before = page.data();
  for (const change of [
    (doc, a) => doc.updateBlock(a, { type: 'h1' }),
    (doc, a) => doc.moveBlock(a, note, page.find('one')),
    (doc, a) => doc.deleteBlock(a),
  ]) {
    allowed = true;
    assert.throws(
      () =>
        limited.transact(() => {
          const a = limited.insertBlock(note, line('a'));
          allowed = false;
          change(limited, a);
        }),
      { code: 'read_only' }
    );
    assert.deepEqual(page.data(), before);
  }
  allowed = true;
  doc.transact(() => {
    const a = doc.insertBlock(note, line('a'));
    page.store.readonly = true;
    assert.throws(() => doc.updateBlock(a, { type: 'h1' }), {
      code: 'read_only',
    });
    page.store.readonly = false;
    doc.updateBlock(a, { type: 'h1' });
  });
  assert.equal(doc.block(page.find('a')).props.type, 'h1');
});

test('two devices that edit at the same time keep both', async t => {
  const left = await open(t, { shown: true });
  const right = await open(t, {
    shown: true,
    from: Y.encodeStateAsUpdate(left.document.spaceDoc),
  });
  const edit = ({ doc, note, find }, name) =>
    doc.transact(() => {
      const a = doc.insertBlock(note, line(name));
      doc.updateBlock(a, { type: 'h3' });
      doc.insertCustomBlock(card(`${name} card`), { before: a });
      doc.moveBlock(a, { before: find('one') });
      doc.moveBlock(doc.insertBlock(note, todo(`${name} todo`)), a);
    });
  // IDs come from the devices, so they must differ here.
  let count = 0;
  right.workspace.docCollection.idGenerator = () => `right${count++}`;
  const [a, b] = [left, right].map(({ document }) => document.spaceDoc);
  edit(left, 'left');
  edit(right, 'right');
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  const both = left.data();
  assert.deepEqual(right.data(), both);
  assert.deepEqual(modelsOf(left.store), modelsOf(right.store));
  for (const name of ['left', 'right']) {
    const { props, children } = left.doc.block(left.find(name));
    assert.equal(props.type, 'h3');
    assert.deepEqual(children, [left.find(`${name} todo`)]);
  }
  left.store.undo();
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  assert.equal(right.find('left'), undefined);
  assert.equal(right.doc.block(right.find('right')).props.type, 'h3');
  left.store.redo();
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  assert.deepEqual(right.data(), both);
  assert.deepEqual(modelsOf(right.store), modelsOf(left.store));
});
