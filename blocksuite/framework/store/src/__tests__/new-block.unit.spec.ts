import { beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';

import { BlockSchemaExtension } from '../extension/schema.js';
import type { Store } from '../model/index.js';
import { defineBlockSchema } from '../model/index.js';
import { Boxed, Text } from '../reactive/index.js';
import { TestWorkspace } from '../test/test-workspace.js';
import { deleteReplacedBlocks, transferHooks } from '../transfer-hooks.js';
import {
  NoteBlockSchemaExtension,
  ParagraphBlockSchemaExtension,
  RootBlockSchemaExtension,
} from './test-schema.js';

const block = (flavour: string, isFlatData: boolean) =>
  BlockSchemaExtension(
    defineBlockSchema({
      flavour,
      metadata: { version: 1, role: 'content', isFlatData },
      props: internal => ({
        name: 'default',
        other: undefined as string | undefined,
        text: internal.Text(),
        list: [] as unknown[],
        nested: { a: 1, b: { c: 2 } } as Record<string, unknown>,
        ...(isFlatData ? {} : { box: internal.Boxed({}) }),
      }),
    })
  );
const extensions = [
  RootBlockSchemaExtension,
  NoteBlockSchemaExtension,
  ParagraphBlockSchemaExtension,
  block('affine:note-block-nested', false),
  block('affine:note-block-flat', true),
  BlockSchemaExtension(
    defineBlockSchema({
      flavour: 'affine:embed-card',
      metadata: {
        version: 1,
        role: 'content',
        children: [],
        mirror: 'affine:paragraph',
      },
      props: internal => ({ text: internal.Text() }),
    })
  ),
];

function open() {
  const collection = new TestWorkspace({ id: 'test' });
  collection.meta.initialize();
  let count = 0;
  Object.assign(collection, { idGenerator: () => `id${count++}` });
  const doc = collection.createDoc('home');
  const store = doc.getStore({ extensions });
  store.load();
  const page = store.addBlock('affine:page');
  const note = store.addBlock('affine:note', {}, page);
  store.addBlock('affine:paragraph', { text: new Text('one') }, note);
  store.resetHistory();
  return { doc, store, note, one: store.getModelById(note)!.children[0].id };
}
const line = (store: Store, text: string, parent: string) =>
  store.addBlock('affine:paragraph', { text: new Text(text) }, parent);
const yBlock = (store: Store, id: string) =>
  store.spaceDoc.getMap<Y.Map<any>>('blocks').get(id)!;

/** Shared data with its types. */
function dump(value: unknown): unknown {
  if (value instanceof Y.Text) return { text: value.toDelta() };
  if (value instanceof Y.Array) return { list: value.toArray().map(dump) };
  if (value instanceof Y.Map) {
    return {
      map: Object.fromEntries([...value].map(([key, v]) => [key, dump(v)])),
    };
  }
  return value;
}
const data = (store: Store) => dump(store.spaceDoc.getMap('blocks'));
/** A value of a model without its signals and caches. */
const plain = (value: unknown): unknown => {
  if (value instanceof Text) return { text: value.toDelta() };
  if (value instanceof Boxed) return { box: value.getValue() };
  if (value instanceof Y.AbstractType) return value.toJSON();
  if (Array.isArray(value)) return value.map(plain);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !key.endsWith('$'))
      .map(([key, item]) => [key, plain(item)])
  );
};
const models = (store: Store) =>
  Object.fromEntries(
    store.getAllModels().map(({ id, props, children }) => [
      id,
      {
        props: plain(props),
        children: children.map(child => child.id),
      },
    ])
  );

/** Run the steps at once and one by one. The result has to be the same. */
function compare(...steps: ((page: ReturnType<typeof open>) => void)[]) {
  const once = open();
  const each = open();
  const before = data(once.store);
  once.store.transact(() => steps.forEach(step => step(once)));
  steps.forEach(step => step(each));
  const after = data(once.store);
  expect(after).toEqual(data(each.store));
  expect(models(once.store)).toEqual(models(each.store));
  once.store.undo();
  expect(data(once.store)).toEqual(before);
  once.store.redo();
  expect(data(once.store)).toEqual(after);
  expect(models(once.store)).toEqual(models(each.store));
  return once;
}

let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  // A transaction only logs what is thrown in it.
  logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  return () => {
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  };
});

describe('a block in the transaction that adds it', () => {
  test.each(['nested', 'flat'])('takes new props, %s', kind => {
    let id = '';
    const { store } = compare(
      ({ store, note }) => {
        id = store.addBlock(`affine:note-block-${kind}`, {}, note);
      },
      ({ store }) =>
        store.updateBlock(id, {
          name: 'new',
          other: 'set',
          list: [{ deep: [1] }, 'x'],
          nested: { b: { d: 3 }, e: ['x'] },
          text: new Text('text'),
          ...(kind === 'nested' && { box: new Boxed({ any: { thing: 1 } }) }),
        }),
      ({ store }) => store.updateBlock(id, { name: undefined, other: 'last' })
    );
    const { props } = store.getModelById(id)! as any;
    expect(props.name).toBe('new');
    expect(props.other).toBe('last');
    expect(props.nested).toEqual({ b: { d: 3 }, e: ['x'] });
    expect(props.text.toString()).toBe('text');
    if (kind === 'nested') {
      expect(props.box.getValue()).toEqual({ any: { thing: 1 } });
    }
  });

  test('writes neither unknown props nor what is there already', () => {
    const { store, note } = open();
    let id = '';
    store.transact(() => {
      id = line(store, 'a', note);
      const { clientID } = store.spaceDoc;
      const clock = Y.getState(store.spaceDoc.store, clientID);
      store.updateBlock(id, {
        type: 'text',
        unknown: 1,
        id: 'x',
        flavour: 'y',
      });
      expect(Y.getState(store.spaceDoc.store, clientID)).toBe(clock);
    });
    expect(yBlock(store, id).get('sys:id')).toBe(id);
  });

  test('gives its place and children to other new blocks', () => {
    let ids: string[] = [];
    compare(
      ({ store, note }) => {
        ids = ['a', 'b', 'c'].map(text => line(store, text, note));
      },
      ({ store }) => store.moveBlocks([ids[2]], ids[0]),
      ({ store, one }) => store.moveBlocks([one], ids[0], ids[2]),
      // It was there before, but its parent was not.
      ({ store, one }) => store.updateBlock(one, { type: 'h1' }),
      ({ store, note }) => store.moveBlocks([ids[0]], note, ids[1], false),
      ({ store }) => store.deleteBlock(ids[2])
    );
  });

  test('has a mirror', () => {
    const { store, note, one } = open();
    store.transact(() => {
      const mirror = line(store, 'card', note);
      const card = store.addBlock(
        'affine:embed-card',
        { text: new Text('card') },
        mirror
      );
      expect(store.getMirror(card)).toBe(null);
      expect(store.getMirrorId(card)).toBe(mirror);
      expect(store.getMirrorId(mirror)).toBe(null);
      store.moveBlocks([card], note, one);
      expect(yBlock(store, note).get('sys:children').toArray()).toEqual([
        mirror,
        one,
      ]);
    });
  });

  test('hands its metadata over to the block that replaces it', () => {
    const { store, note, one } = open();
    const replaced: string[] = [];
    const hook = (_: Y.Doc, from: string, to: string) =>
      void replaced.push(from, to);
    transferHooks.beforeReplace.add(hook);
    let id = '';
    store.transact(() => {
      id = line(store, '', note);
      deleteReplacedBlocks({ store, id }, one);
    });
    transferHooks.beforeReplace.delete(hook);
    expect(replaced).toEqual([id, one]);
    expect(store.hasBlock(id)).toBe(false);
  });

  test('is checked like any other', () => {
    const { store, note } = open();
    store.transact(() => {
      const id = line(store, 'a', note);
      const before = data(store);
      store.readonly = true;
      store.updateBlock(id, { type: 'h1' });
      store.moveBlocks([id], note);
      store.readonly = false;
      expect(data(store)).toEqual(before);
      const page = store.root!;
      expect(() => store.updateBlock(id, { children: [page] })).toThrow();
      expect(() => store.updateBlock('missing', {})).toThrow(/not found/);
      store.deleteBlock(id);
      expect(() => store.updateBlock(id, {})).toThrow(/not found/);
    });
    expect(logged).toHaveBeenCalledTimes(2);
    logged.mockClear();
  });

  test('reaches listeners and other stores whole', () => {
    const { doc, store, note } = open();
    const other = doc.getStore({ id: 'other', extensions });
    other.load();
    const seen: unknown[] = [];
    for (const each of [store, other]) {
      each.slots.blockUpdated.subscribe(event => {
        const { type, id } = event;
        const props = each.getModelById(id)?.props as { type?: string };
        seen.push([type, id, props?.type]);
      });
    }
    let id = '';
    store.transact(() => {
      id = line(store, 'a', note);
      store.updateBlock(id, { type: 'h1' });
      expect(seen).toEqual([]);
    });
    expect(seen).toEqual([
      ['add', id, 'h1'],
      ['add', id, 'h1'],
    ]);
    expect(models(other)).toEqual(models(store));
  });
});
