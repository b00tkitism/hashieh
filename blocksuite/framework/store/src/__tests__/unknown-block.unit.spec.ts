import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';

import { BlockSchemaExtension } from '../extension/schema.js';
import type { YBlock } from '../model/block/types.js';
import { defineBlockSchema } from '../model/index.js';
import { Text } from '../reactive/index.js';
import { TestWorkspace } from '../test/test-workspace.js';
import { deleteJoinedBlock, deleteReplacedBlocks } from '../transfer-hooks.js';
import {
  type BlockSnapshot,
  type DocSnapshot,
  Slice,
  Transformer,
} from '../transformer/index.js';
import {
  ListBlockSchemaExtension,
  ParagraphBlockSchemaExtension,
  RootBlockSchemaExtension,
} from './test-schema.js';

const flavour = 'org.example.cards:card';
const card = (version = 1, extra: Record<string, unknown> = {}) =>
  BlockSchemaExtension(
    defineBlockSchema({
      flavour,
      metadata: { version, role: 'content', children: [], lazyDefaults: true },
      props: internal => ({
        front: '',
        count: 0,
        ...extra,
        text: internal.Text(),
      }),
    })
  );
// The application's note accepts content by role, the shared test schema by name.
const note = BlockSchemaExtension(
  defineBlockSchema({
    flavour: 'affine:note',
    props: () => ({}),
    metadata: {
      version: 1,
      role: 'hub',
      parent: ['affine:page'],
      children: ['@content'],
    },
  })
);
const database = BlockSchemaExtension(
  defineBlockSchema({
    flavour: 'affine:database',
    props: () => ({}),
    metadata: {
      version: 1,
      role: 'content',
      children: ['affine:paragraph'],
    },
  })
);
const native = [
  RootBlockSchemaExtension,
  note,
  database,
  ParagraphBlockSchemaExtension,
  ListBlockSchemaExtension,
];

function open(update?: Uint8Array, extensions = native) {
  const workspace = new TestWorkspace({ id: 'test' });
  workspace.meta.initialize();
  const doc = workspace.createDoc('home');
  doc.load();
  if (update) {
    Y.applyUpdate(doc.spaceDoc, update);
  }
  const store = doc.getStore({ extensions });
  const transformer = () =>
    new Transformer({
      schema: store.schema,
      blobCRUD: workspace.blobSync,
      docCRUD: {
        create: id => workspace.createDoc(id).getStore({ id, extensions }),
        get: id => workspace.getDoc(id)?.getStore({ id, extensions }) ?? null,
        delete: id => workspace.removeDoc(id),
      },
    });
  return { store, transformer };
}

const content = (value: string) => new Text(value);

// page > note > [first, fallback > card, last]
function create(under = 'affine:note') {
  const { store } = open(undefined, [...native, card()]);
  const page = store.addBlock('affine:page', {});
  let parent = store.addBlock('affine:note', {}, page);
  if (under !== 'affine:note') {
    parent = store.addBlock(under, {}, parent);
  }
  const first = store.addBlock(
    'affine:paragraph',
    { text: content('a') },
    parent
  );
  const fallback = store.addBlock(
    'affine:paragraph',
    { text: content('Front') },
    parent
  );
  const id = store.addBlock(
    flavour,
    { front: 'Front', count: 7, text: content('Front') },
    fallback
  );
  const last = store.addBlock(
    'affine:paragraph',
    { text: content('z') },
    parent
  );
  const raw = (doc: Y.Doc, key = id) =>
    (doc.getMap('blocks').get(key) as YBlock | undefined)?.toJSON();
  return {
    update: Y.encodeStateAsUpdate(store.spaceDoc),
    ids: { page, parent, first, fallback, id, last },
    raw,
    original: raw(store.spaceDoc),
  };
}

const update = (doc: Y.Doc) => Y.encodeStateAsUpdate(doc);
let error: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  error.mockRestore();
});

test('an absent plugin leaves its block in the tree without writing to it', () => {
  const { update: saved, ids, original, raw } = create();
  const { store } = open(saved);
  const before = Y.encodeStateVector(store.spaceDoc);
  const model = store.getModelById(ids.id);
  expect(model?.flavour).toBe(flavour);
  expect(model?.version).toBe(1);
  expect(store.getModelById(ids.fallback)?.children).toEqual([model]);
  // Nothing may edit its text in place of the plugin.
  expect(model?.text).toBeUndefined();
  expect(store.getBlock(ids.id)?.blockViewType).toBe('hidden');
  expect(raw(store.spaceDoc)).toEqual(original);
  expect(Y.encodeStateVector(store.spaceDoc)).toEqual(before);
  expect(error).not.toHaveBeenCalled();
});

test('merging the fallback paragraph keeps an absent block reachable, and Undo restores the paragraph', () => {
  const { update: saved, ids, original, raw } = create();
  const { store } = open(saved);
  store.captureSync();
  const note = store.getModelById(ids.parent)!;
  store.deleteBlock(ids.fallback, { bringChildrenTo: note });
  expect(store.hasBlock(ids.fallback)).toBe(false);
  expect(note.children.map(child => child.id)).toEqual([
    ids.first,
    ids.id,
    ids.last,
  ]);

  const again = open(update(store.spaceDoc), [...native, card()]).store;
  expect(again.getParent(ids.id)?.id).toBe(ids.parent);
  expect(raw(again.spaceDoc)).toEqual(original);

  store.undo();
  expect(store.getParent(ids.id)?.id).toBe(ids.fallback);
  expect(raw(store.spaceDoc)).toEqual(original);
});

test('a refused deletion changes nothing', () => {
  const { update: saved, ids } = create('affine:database');
  for (const extensions of [native, [...native, card()]]) {
    const { store } = open(saved, extensions);
    const before = Y.encodeStateVector(store.spaceDoc);
    const deletes = store.spaceDoc.getMap('blocks').toJSON();
    store.deleteBlock(ids.fallback, {
      bringChildrenTo: store.getModelById(ids.parent)!,
    });
    expect(error).toHaveBeenCalled();
    expect(Y.encodeStateVector(store.spaceDoc)).toEqual(before);
    expect(store.spaceDoc.getMap('blocks').toJSON()).toEqual(deletes);
    expect(store.getParent(ids.id)?.id).toBe(ids.fallback);
  }
});

test('a child that the parent rejects can go elsewhere, so the deletion is not refused', () => {
  const { update: saved, ids, original, raw } = create('affine:database');
  const setup = () => {
    const { store } = open(saved);
    const model = (id: string) => store.getModelById(id)!;
    const order = (id: string) => model(id).children.map(child => child.id);
    const nested = store.addBlock('affine:paragraph', {}, ids.fallback);
    return { store, model, order, nested };
  };
  const { store, model, order, nested } = setup();
  const own = ['b', 'c'].map(value =>
    store.addBlock('affine:paragraph', { text: content(value) }, ids.first)
  );
  store.deleteBlock(ids.fallback, {
    bringChildrenTo: model(ids.parent),
    bringRejectedTo: model(ids.first),
    bringRejectedAt: 1,
  });
  expect(order(ids.parent)).toEqual([ids.first, nested, ids.last]);
  expect(order(ids.first)).toEqual([own[0], ids.id, own[1]]);
  expect(raw(store.spaceDoc)).toEqual(original);

  // Neither of them accepts it: it goes after the nearest table.
  const other = setup();
  const table = other.store.addBlock(
    'affine:database',
    {},
    other.store.getParent(ids.parent)!
  );
  other.store.deleteBlock(ids.fallback, {
    bringChildrenTo: other.model(ids.parent),
    bringRejectedTo: other.model(table),
  });
  expect(other.order(ids.parent)).toEqual([ids.first, other.nested, ids.last]);
  const home = other.store.getParent(ids.id)!;
  expect(home.flavour).toBe('affine:note');
  expect(other.order(home.id)).toEqual([ids.parent, ids.id, table]);
  expect(error).not.toHaveBeenCalled();
});

test('deleting a block with its children can spare the hidden ones', () => {
  const { update: saved, ids } = create();
  for (const keepHiddenChildren of [true, false]) {
    const { store } = open(saved);
    const nested = store.addBlock('affine:paragraph', {}, ids.fallback);
    store.moveBlocks(
      [store.getModelById(ids.id)!],
      store.getModelById(nested)!
    );
    store.deleteBlock(ids.fallback, {
      deleteChildren: true,
      keepHiddenChildren,
    });
    expect(store.hasBlock(nested)).toBe(false);
    expect(
      store.getModelById(ids.parent)!.children.map(child => child.id)
    ).toEqual(
      keepHiddenChildren ? [ids.first, ids.id, ids.last] : [ids.first, ids.last]
    );
  }
});

test('siblings and edge children skip a block that has no view', () => {
  const { update: saved, ids } = create();
  const { store } = open(saved);
  const fallback = store.getModelById(ids.fallback)!;
  expect(fallback.firstChild()).toBeNull();
  expect(fallback.lastChild()).toBe(fallback);
  store.deleteBlock(fallback, {
    bringChildrenTo: store.getModelById(ids.parent)!,
  });
  expect(store.getNext(ids.first)?.id).toBe(ids.last);
  expect(store.getPrev(ids.last)?.id).toBe(ids.first);
  // Moving a run of siblings still has to take the hidden one along.
  expect(store.getNexts(ids.first).map(model => model.id)).toEqual([
    ids.id,
    ids.last,
  ]);
});

test('lines around a hidden block move together, and it goes along where it may', () => {
  const { update: saved, ids } = create();
  const { store } = open(saved);
  const parent = store.getModelById(ids.parent)!;
  const model = (id: string) => store.getModelById(id)!;
  const order = (under = ids.parent) =>
    model(under).children.map(child => child.id);
  store.deleteBlock(ids.fallback, { bringChildrenTo: parent });
  const end = store.addBlock('affine:paragraph', {}, ids.parent);
  const lines = [model(ids.first), model(ids.last)];

  store.moveBlocks(lines, parent);
  expect(order()).toEqual([end, ids.first, ids.id, ids.last]);
  // A hidden block that marks the destination has to stay where it is.
  store.moveBlocks(lines, parent, model(ids.id));
  expect(order()).toEqual([end, ids.first, ids.last, ids.id]);
  store.moveBlocks([model(ids.id)], parent, model(ids.last));
  store.moveBlocks(lines, parent, model(end));
  expect(order()).toEqual([ids.first, ids.id, ids.last, end]);

  // This parent does not accept the hidden block.
  const table = store.addBlock('affine:database', {}, ids.parent);
  store.moveBlocks(lines, model(table));
  expect(order(table)).toEqual([ids.first, ids.last]);
  expect(order()).toEqual([ids.id, end, table]);
  expect(error).not.toHaveBeenCalled();

  // A visible block in between is still an error.
  store.moveBlocks([model(end), ...lines], parent);
  const third = store.addBlock('affine:paragraph', {}, ids.parent);
  const before = order();
  error.mockClear();
  store.moveBlocks([model(before[0]), model(third)], model(table));
  expect(error).toHaveBeenCalled();
  expect(order()).toEqual(before);
});

test('fields another client adds while the plugin is absent are exported', () => {
  const { update: saved, ids } = create();
  const { store, transformer } = open(saved);
  const peer = new Y.Doc();
  Y.applyUpdate(peer, saved);
  (peer.getMap('blocks').get(ids.id) as YBlock).set('prop:status', 'done');
  Y.applyUpdate(store.spaceDoc, update(peer));
  const slice = Slice.fromModels(store, [store.getModelById(ids.fallback)!]);
  const snapshot = transformer().sliceToSnapshot(slice);
  expect(snapshot?.content[0].children[0].props.status).toBe('done');
});

test('a flavour without a namespace, or in the native one, is still an error', () => {
  const { store } = open(create().update);
  const root = store.root!;
  for (const name of ['card', 'affine:gone']) {
    error.mockClear();
    const id = store.addBlock(name, {}, root.children[0]);
    expect(store.hasBlock(id)).toBe(false);
    expect(error).toHaveBeenCalled();
    expect(store.schema.isValid(name, 'affine:note')).toBe(false);
  }
  expect(store.schema.flavourSchemaMap.has(flavour)).toBe(false);
});

test.each([
  ['present', 'absent', 'present'],
  ['absent', 'present', 'present'],
  ['absent', 'absent', 'present'],
])(
  'snapshot round trip with the plugin %s on export and %s on import',
  async (exporting, importing) => {
    const { update: saved, ids, original, raw } = create();
    const setup = (state: string) =>
      state === 'present' ? [...native, card()] : native;
    const source = open(saved, setup(exporting));
    // An indented line gives the card a following sibling.
    source.store.moveBlocks(
      [source.store.getModelById(ids.last)!],
      source.store.getModelById(ids.fallback)!
    );
    const snapshot = JSON.parse(
      JSON.stringify(source.transformer().docToSnapshot(source.store))
    ) as DocSnapshot;
    snapshot.meta.id = 'copy';
    snapshot.blocks.children[0].children[1].children[0].version = 3;
    const target = open(undefined, setup(importing));
    const copy = await target.transformer().snapshotToDoc(snapshot);
    const tree = copy!.spaceDoc.getMap('blocks').toJSON();
    expect(tree[ids.fallback]['sys:children']).toEqual([ids.id, ids.last]);
    expect(raw(copy!.spaceDoc)).toEqual({
      ...original,
      // A registered schema stamps its own version on the blocks it creates.
      'sys:version': importing === 'present' ? 1 : 3,
    });
    const replaced = await target.transformer().snapshotToDoc(
      { ...snapshot, meta: { ...snapshot.meta, id: 'other' } },
      {
        replaceExisting: true,
      }
    );
    expect(replaced?.spaceDoc.getMap('blocks').toJSON()).toEqual(tree);
  }
);

test('an import keeps the text after a block it cannot create', async () => {
  const { update: saved, ids } = create();
  const { store, transformer } = open(saved);
  const snapshot = transformer().docToSnapshot(store)!;
  snapshot.meta.id = 'copy';
  snapshot.blocks.children[0].children[1].flavour = 'affine:gone';
  const target = open().transformer();
  const copy = await target.snapshotToDoc(snapshot);
  expect(
    copy?.getModelById(ids.parent)?.children.map(child => child.id)
  ).toEqual([ids.first, ids.last]);
  expect([...target.skipped]).toEqual(['affine:gone']);
});

test('opening an older block under a newer schema writes nothing, so a peer keeps its value', () => {
  const { update: saved, ids } = create();
  const next = [...native, card(2, { status: 'ready' })];
  const { store } = open(saved, next);
  const model = store.getModelById(ids.id)!;
  expect((model.props as { status?: string }).status).toBe('ready');
  const editor = new Y.Doc();
  Y.applyUpdate(editor, saved);
  expect(Y.encodeStateVector(store.spaceDoc)).toEqual(
    Y.encodeStateVector(editor)
  );
  // Both client orders: without the fix the higher client ID always wins.
  for (const clientID of [1, 2 ** 31]) {
    const peer = new Y.Doc();
    peer.clientID = clientID;
    Y.applyUpdate(peer, saved);
    (peer.getMap('blocks').get(ids.id) as YBlock).set('prop:status', 'done');
    const opened = open(saved, next).store;
    opened.updateBlock(ids.id, { count: 8 });
    Y.applyUpdate(opened.spaceDoc, update(peer));
    const merged = opened.getModelById(ids.id)!;
    expect(merged.props).toMatchObject({ status: 'done', count: 8 });
  }
  // A lazily supplied value can still be set, also to the default itself.
  store.updateBlock(ids.id, { status: 'ready' });
  expect(
    (store.spaceDoc.getMap('blocks').get(ids.id) as YBlock).get('prop:status')
  ).toBe('ready');
});

test('a deletion that keeps the children never leaves them without a parent', () => {
  const { update: saved, ids } = create('affine:database');
  const { store } = open(saved);
  const nested = store.addBlock('affine:paragraph', {}, ids.fallback);
  const note = store.getParent(ids.parent)!;
  store.resetHistory();
  store.deleteBlock(ids.fallback, { deleteChildren: false });
  expect(store.hasBlock(ids.fallback)).toBe(false);
  // The table accepts the line but not the card, so the note takes the card.
  expect(store.getModelById(ids.parent)?.children.map(({ id }) => id)).toEqual([
    ids.first,
    nested,
    ids.last,
  ]);
  expect(note.children.map(({ id }) => id)).toEqual([ids.parent, ids.id]);
  store.undo();
  expect(store.getParent(ids.id)?.id).toBe(ids.fallback);

  // Children that a new block already took over stay there.
  const next = store.addBlock(
    'affine:paragraph',
    { children: store.getModelById(ids.fallback)!.children },
    ids.parent,
    1
  );
  store.deleteBlock(ids.fallback, { deleteChildren: false });
  expect(store.getModelById(next)?.children.map(({ id }) => id)).toEqual([
    ids.id,
    nested,
  ]);
  expect(note.children.map(({ id }) => id)).toEqual([ids.parent]);
});

test('a part that fits only in its owner is deleted with it', () => {
  const [owner, part] = [
    ['test:file', {}],
    ['test:transcript', { parent: ['test:file'] }],
  ].map(([flavour, extra]) =>
    BlockSchemaExtension(
      defineBlockSchema({
        flavour: flavour as string,
        props: () => ({}),
        metadata: {
          version: 1,
          role: flavour === 'test:file' ? 'content' : 'viewer',
          ...(extra as { parent?: string[] }),
        },
      })
    )
  );
  const { store } = open(undefined, [...native, owner, part]);
  const page = store.addBlock('affine:page', {});
  const parent = store.addBlock('affine:note', {}, page);
  const first = store.addBlock('affine:paragraph', {}, parent);
  const file = store.addBlock('test:file', {}, parent);
  const line = store.addBlock('affine:database', {}, file);
  const transcript = store.addBlock('test:transcript', {}, file);
  const text = store.addBlock('affine:database', {}, transcript);
  const children = () =>
    store.getModelById(parent)!.children.map(({ id }) => id);
  for (const options of [
    { deleteChildren: false },
    // As when the user deletes text that is selected across it.
    {
      bringChildrenTo: store.getModelById(parent)!,
      bringRejectedTo: store.getModelById(first)!,
    },
  ]) {
    store.resetHistory();
    store.deleteBlock(file, options);
    expect(children()).toEqual([first, line]);
    const left = store.spaceDoc.getMap('blocks');
    expect([file, transcript, text].filter(id => left.has(id))).toEqual([]);
    store.undo();
    expect(children()).toEqual([first, file]);
    expect(store.getParent(text)?.id).toBe(transcript);
  }
});

test('what fits only in a line stays when the line goes', () => {
  const badge = BlockSchemaExtension(
    defineBlockSchema({
      flavour: 'test:badge',
      props: () => ({}),
      metadata: { version: 1, role: 'content', parent: ['affine:paragraph'] },
    })
  );
  const { store } = open(undefined, [...native, badge]);
  const page = store.addBlock('affine:page', {});
  const parent = store.addBlock('affine:note', {}, page);
  const add = (text: string, flavour = 'affine:paragraph') =>
    store.addBlock(flavour, { text: content(text) }, parent);
  const list = add('list', 'affine:list');
  const line = add('line');
  const first = store.addBlock('test:badge', {}, line);
  const nested = store.addBlock('affine:paragraph', {}, line);
  const second = store.addBlock('test:badge', {}, line);
  const last = add('last');
  const model = (id: string) => store.getModelById(id)!;
  const childrenOf = (id: string) => model(id).children.map(({ id }) => id);
  const before = childrenOf(parent);
  const inList = { bringChildrenTo: model(list) };
  for (const [name, remove, taken] of [
    ['delete', () => store.deleteBlock(line, { deleteChildren: false }), []],
    ['join', () => deleteJoinedBlock(model(line), list, inList), [nested]],
    [
      'replace',
      () => deleteReplacedBlocks(model(line), list, inList),
      [nested],
    ],
  ] as const) {
    store.resetHistory();
    remove();
    const rest = childrenOf(parent).filter(id => id !== nested);
    const holder = rest[1];
    expect(rest, name).toEqual([list, holder, last]);
    expect(before).not.toContain(holder);
    expect(model(holder).flavour).toBe('affine:paragraph');
    expect(model(holder).text?.toString()).toBe('');
    expect(childrenOf(holder), name).toEqual([first, second]);
    expect(childrenOf(list), name).toEqual(taken);
    store.undo();
    expect(childrenOf(parent)).toEqual(before);
    expect(childrenOf(line)).toEqual([first, nested, second]);
  }
});

test('what fits only in a line is imported in one', async () => {
  const only = (name: string, parent: string) =>
    BlockSchemaExtension(
      defineBlockSchema({
        flavour: `org.example.raw:${name}`,
        props: () => ({}),
        metadata: { version: 1, role: 'content', parent: [parent] },
      })
    );
  const { store, transformer } = open(undefined, [
    ...native,
    only('badge', 'affine:paragraph'),
    only('check', 'affine:list'),
    only('item', 'org.example.raw:shelf'),
  ]);
  const page = store.addBlock('affine:page', {});
  const parent = store.addBlock('affine:note', {}, page);
  store.addBlock('affine:paragraph', { text: content('last') }, parent);
  const block = (name: string) => ({
    type: 'block' as const,
    id: `${name}-${store.workspace.idGenerator()}`,
    flavour:
      { line: 'affine:paragraph', page: 'affine:page' }[name] ??
      `org.example.raw:${name}`,
    props: {},
    children: [],
  });
  const skipped: string[][] = [];
  const paste = (...names: string[]) => {
    const job = store.getTransformer([
      ({ slots }) => {
        slots.afterImport.subscribe(event => {
          if (event.type === 'slice' && event.skipped.length) {
            skipped.push(event.skipped);
          }
        });
      },
    ]);
    return job.snapshotToSlice(
      {
        type: 'slice',
        workspaceId: 'test',
        pageId: 'home',
        content: names.map(block),
      },
      store,
      parent,
      0
    );
  };
  const tree = () =>
    store
      .getModelById(parent)!
      .children.map(({ flavour, children }) =>
        [flavour, ...children.map(({ flavour }) => flavour)]
          .map(flavour => flavour.split(':')[1])
          .join(' > ')
      );

  const names = ['badge', 'badge', 'check', 'item', 'line', 'badge'];
  const slice = await paste(...names);
  const pasted = [
    'paragraph > badge > badge',
    'list > check',
    'paragraph',
    'paragraph > badge',
  ];
  expect(tree()).toEqual([...pasted, 'paragraph']);
  // The caller gets what it gave, not the lines around it.
  expect(slice?.data.content.map(({ id }) => id.split('-')[0])).toEqual(
    names.filter(name => name !== 'item')
  );

  const single = block('check');
  const model = await transformer().snapshotToBlock(single, store, parent);
  expect(model?.id).toBe(single.id);
  expect(tree()).toEqual([...pasted, 'paragraph', 'list > check']);

  // Nothing is left of this one. A failure would paste a text instead of it.
  expect((await paste('item'))?.data.content).toEqual([]);
  expect(tree()).toHaveLength(6);
  expect(skipped).toEqual([['org.example.raw:item'], ['org.example.raw:item']]);

  // A native block alone fails, so that its text can be pasted.
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(await paste('page')).toBeUndefined();
  error.mockRestore();
  expect(await paste('page', 'line')).toBeDefined();
  expect(tree()).toHaveLength(7);
  expect(skipped).toHaveLength(3);
  expect(skipped[2]).toEqual(['affine:page']);
});

test('a slice does not fail halfway for a block that does not fit', async () => {
  const table = BlockSchemaExtension(
    defineBlockSchema({
      flavour: 'affine:table',
      props: () => ({}),
      metadata: { version: 1, role: 'content', parent: ['affine:note'] },
    })
  );
  const { store } = open(undefined, [...native, table]);
  const page = store.addBlock('affine:page', {});
  const parent = store.addBlock('affine:note', {}, page);
  const line = store.addBlock('affine:paragraph', {}, parent);
  type Block = [flavour: string, ...children: Block[]];
  const block = ([flavour, ...children]: Block): BlockSnapshot => ({
    type: 'block',
    id: store.workspace.idGenerator(),
    flavour,
    props: {},
    children: children.map(block),
  });
  const paste = async (target: string, content: Block[], merged = false) => {
    let skipped: string[] | undefined;
    const job = store.getTransformer([
      ({ slots }) => {
        slots.beforeImport.subscribe(event => {
          if (event.type === 'slice') event.merged = merged;
        });
        slots.afterImport.subscribe(event => {
          if (event.type === 'slice') skipped = event.skipped;
        });
      },
    ]);
    const slice = await job.snapshotToSlice(
      {
        type: 'slice',
        workspaceId: 'test',
        pageId: 'home',
        content: content.map(block),
      },
      store,
      target
    );
    return slice && skipped;
  };
  const tree = (id: string): string[] =>
    store
      .getModelById(id)!
      .children.flatMap(({ id, flavour }) => [
        flavour.split(':')[1],
        ...tree(id).map(name => `  ${name}`),
      ]);

  // A second try would paste the merged text again.
  expect(await paste(line, [['affine:table']], true)).toEqual(['affine:table']);
  expect(tree(parent)).toEqual(['paragraph']);

  // The note accepts what the item of a list does not.
  const list: Block = [
    'affine:list',
    ['affine:list', ['affine:table']],
    ['affine:paragraph'],
  ];
  expect(await paste(parent, [list, ['affine:paragraph']])).toEqual([]);
  const lines = ['list', '  list', '  paragraph'];
  expect(tree(parent)).toEqual(['paragraph', ...lines, 'table', 'paragraph']);
  expect(await paste(line, [list])).toEqual(['affine:table']);
  expect(tree(line)).toEqual(lines);
});

test('a block with flat data survives an import without its plugin', async () => {
  const flat = BlockSchemaExtension(
    defineBlockSchema({
      flavour: 'org.example.cards:table',
      metadata: { version: 2, role: 'content', isFlatData: true },
      props: () => ({
        rows: {} as Record<string, { title: string }>,
        note: '',
      }),
    })
  );
  const present = open(undefined, [...native, flat]);
  const page = present.store.addBlock('affine:page', {});
  const parent = present.store.addBlock('affine:note', {}, page);
  const id = present.store.addBlock(
    'org.example.cards:table',
    { rows: { r1: { title: 'kept' }, r2: { title: 'two' } }, note: 'n' },
    parent
  );
  const raw = (doc: Y.Doc, key = id) => {
    const block = (doc.getMap('blocks').get(key) as YBlock).toJSON();
    return Object.fromEntries(
      Object.entries(block).filter(([key]) => key.startsWith('prop:'))
    );
  };
  const original = raw(present.store.spaceDoc);
  expect(original).toEqual({
    'prop:rows.r1.title': 'kept',
    'prop:rows.r2.title': 'two',
    'prop:note': 'n',
  });

  const exported = present.transformer().docToSnapshot(present.store)!;
  let snapshot = JSON.parse(JSON.stringify(exported)) as DocSnapshot;
  // Import and export twice without the plugin, then open it with the plugin.
  for (let i = 0; i < 2; i++) {
    const absent = open();
    snapshot.meta.id = `copy-${i}`;
    const imported = (await absent.transformer().snapshotToDoc(snapshot))!;
    expect(raw(imported.spaceDoc)).toEqual(original);
    const { store } = open(update(imported.spaceDoc), [...native, flat]);
    const model = store.getModelById(id)!;
    expect(model.props).toMatchObject({
      rows: { r1: { title: 'kept' }, r2: { title: 'two' } },
      note: 'n',
    });
    snapshot = JSON.parse(
      JSON.stringify(absent.transformer().docToSnapshot(imported))
    );
  }
  snapshot.meta.id = 'enabled';
  const enabled = open(undefined, [...native, flat]);
  const imported = (await enabled.transformer().snapshotToDoc(snapshot))!;
  expect(raw(imported.spaceDoc)).toEqual(original);

  // The same on the clipboard.
  const slice = present
    .transformer()
    .sliceToSnapshot(
      Slice.fromModels(present.store, [present.store.getModelById(id)!])
    )!;
  const { store, transformer } = open();
  const root = store.addBlock('affine:page', {});
  const target = store.addBlock('affine:note', {}, root);
  await transformer().snapshotToSlice(slice, store, target);
  expect(raw(store.spaceDoc)).toEqual(original);
});
