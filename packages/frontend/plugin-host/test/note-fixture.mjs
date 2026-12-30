// A plugin that edits a note, on one device or two.
import assert from 'node:assert/strict';

import { app, openWorkspace } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

export const names = { card: `${plugin}:card`, frame: `${plugin}:frame` };
names.box = `${plugin}:box`;
export const link = `${plugin}.link`;
const mount = () => ({ dispose() {} });
export const custom = {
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
export const line = (text, more) => ({
  flavour: 'affine:paragraph',
  text,
  ...more,
});
export const todo = text => ({
  flavour: 'affine:list',
  text,
  props: { type: 'todo' },
});
export const card = (text, type = 'card', props = {}) => ({
  flavour: names[type],
  text,
  props,
});
export const table = (...cells) => ({
  flavour: 'affine:table',
  props: { cells },
});
export const invalid = { code: 'invalid' };

/** Shared data with its types, without the times that differ in each run. */
export function dump(value) {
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
export const dataOf = doc => dump(doc.getMap('blocks'));

/** A value of a model without its signals and caches. */
export function plain(value) {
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
export function modelsOf(store) {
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
export async function open(t, { shown = false, from } = {}) {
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

/** Give each device what the other one has. */
export function sync(...pages) {
  const docs = pages.map(({ document }) => document.spaceDoc);
  const updates = docs.map(doc => Y.encodeStateAsUpdate(doc));
  docs.forEach(doc => updates.forEach(update => Y.applyUpdate(doc, update)));
}

/** Two devices with the same note. */
export async function openTwo(t, options) {
  const left = await open(t, options);
  const right = await open(t, {
    ...options,
    from: Y.encodeStateAsUpdate(left.document.spaceDoc),
  });
  let count = 0;
  right.workspace.docCollection.idGenerator = () => `right${count++}`;
  return [left, right];
}

/** How often the page shows each block, searched without any shortcut. */
export function shownIn({ store }) {
  const blocks = store.spaceDoc.getMap('blocks');
  const counts = new Map();
  const visit = id => {
    counts.set(id, (counts.get(id) ?? 0) + 1);
    if (counts.get(id) === 1) {
      blocks
        .get(id)
        .get('sys:children')
        .toArray()
        .filter(child => store.getBlock(child))
        .forEach(visit);
    }
  };
  visit(store.root.id);
  return counts;
}

/** The page lists every block once, and each of them exists. */
export function whole(page) {
  const blocks = page.document.spaceDoc.getMap('blocks');
  const listed = [...blocks.values()].flatMap(block =>
    block.get('sys:children').toArray()
  );
  assert.deepEqual(
    listed.filter(id => !blocks.has(id)),
    []
  );
  assert.equal(new Set(listed).size, listed.length);
  assert.equal(shownIn(page).size, blocks.size);
  modelsOf(page.store);
}
