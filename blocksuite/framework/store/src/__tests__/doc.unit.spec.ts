import { beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';

import type { BlockModel, Store } from '../model/index.js';
import { createAutoIncrementIdGenerator } from '../test/index.js';
import { TestWorkspace } from '../test/test-workspace.js';
import {
  DividerBlockSchemaExtension,
  ListBlockSchemaExtension,
  NoteBlockSchemaExtension,
  ParagraphBlockSchemaExtension,
  type RootBlockModel,
  RootBlockSchemaExtension,
} from './test-schema.js';

const extensions = [
  RootBlockSchemaExtension,
  ParagraphBlockSchemaExtension,
  ListBlockSchemaExtension,
  NoteBlockSchemaExtension,
  DividerBlockSchemaExtension,
];

function createTestOptions() {
  const idGenerator = createAutoIncrementIdGenerator();
  return { id: 'test-collection', idGenerator };
}

test('trigger props updated', () => {
  const options = createTestOptions();
  const collection = new TestWorkspace(options);
  collection.meta.initialize();

  const doc = collection.createDoc('home');
  doc.load();
  const store = doc.getStore({
    extensions,
  });

  store.addBlock('affine:page');

  const rootModel = store.root as RootBlockModel;

  expect(rootModel).not.toBeNull();

  const onPropsUpdated = vi.fn();
  rootModel.propsUpdated.subscribe(onPropsUpdated);

  const getColor = () =>
    (rootModel.yBlock.get('prop:style') as Y.Map<string>).get('color');

  const getItems = () => rootModel.yBlock.get('prop:items') as Y.Array<unknown>;
  const getCount = () => rootModel.yBlock.get('prop:count');

  rootModel.props.count = 1;
  expect(onPropsUpdated).toBeCalledTimes(1);
  expect(onPropsUpdated).toHaveBeenNthCalledWith(1, { key: 'count' });
  expect(getCount()).toBe(1);

  rootModel.props.count = 2;
  expect(onPropsUpdated).toBeCalledTimes(2);
  expect(onPropsUpdated).toHaveBeenNthCalledWith(2, { key: 'count' });
  expect(getCount()).toBe(2);

  rootModel.props.style.color = 'blue';
  expect(onPropsUpdated).toBeCalledTimes(3);
  expect(onPropsUpdated).toHaveBeenNthCalledWith(3, { key: 'style' });
  expect(getColor()).toBe('blue');

  rootModel.props.style = { color: 'red' };
  expect(onPropsUpdated).toBeCalledTimes(4);
  expect(onPropsUpdated).toHaveBeenNthCalledWith(4, { key: 'style' });
  expect(getColor()).toBe('red');

  rootModel.props.style.color = 'green';
  expect(onPropsUpdated).toBeCalledTimes(5);
  expect(onPropsUpdated).toHaveBeenNthCalledWith(5, { key: 'style' });
  expect(getColor()).toBe('green');

  rootModel.props.items.push(1);
  expect(onPropsUpdated).toBeCalledTimes(6);
  expect(onPropsUpdated).toHaveBeenNthCalledWith(6, { key: 'items' });
  expect(getItems().get(0)).toBe(1);

  rootModel.props.items[0] = { id: '1' };
  expect(onPropsUpdated).toBeCalledTimes(7);
  expect(onPropsUpdated).toHaveBeenNthCalledWith(7, { key: 'items' });
  expect(getItems().get(0)).toBeInstanceOf(Y.Map);
  expect((getItems().get(0) as Y.Map<unknown>).get('id')).toBe('1');
});

test('stash and pop', () => {
  const options = createTestOptions();
  const collection = new TestWorkspace(options);
  collection.meta.initialize();

  const doc = collection.createDoc('home');
  doc.load();
  const store = doc.getStore({
    extensions,
  });

  store.addBlock('affine:page');

  const rootModel = store.root as RootBlockModel;

  expect(rootModel).not.toBeNull();

  const onPropsUpdated = vi.fn();
  rootModel.propsUpdated.subscribe(onPropsUpdated);

  const getCount = () => rootModel.yBlock.get('prop:count');
  const getColor = () =>
    (rootModel.yBlock.get('prop:style') as Y.Map<string>).get('color');

  rootModel.props.count = 1;
  expect(onPropsUpdated).toBeCalledTimes(1);
  expect(onPropsUpdated).toHaveBeenNthCalledWith(1, { key: 'count' });
  expect(getCount()).toBe(1);

  rootModel.stash('count');
  rootModel.props.count = 2;
  expect(onPropsUpdated).toBeCalledTimes(3);
  expect(onPropsUpdated).toHaveBeenNthCalledWith(3, { key: 'count' });
  expect(rootModel.yBlock.get('prop:count')).toBe(1);

  rootModel.pop('count');
  expect(onPropsUpdated).toBeCalledTimes(4);
  expect(onPropsUpdated).toHaveBeenNthCalledWith(4, { key: 'count' });
  expect(rootModel.yBlock.get('prop:count')).toBe(2);

  rootModel.props.style.color = 'blue';
  expect(getColor()).toBe('blue');
  expect(onPropsUpdated).toBeCalledTimes(5);
  expect(onPropsUpdated).toHaveBeenNthCalledWith(5, { key: 'style' });

  rootModel.stash('style');
  rootModel.props.style = {
    color: 'red',
  };
  expect(getColor()).toBe('blue');
  expect(onPropsUpdated).toBeCalledTimes(7);
  expect(onPropsUpdated).toHaveBeenNthCalledWith(7, { key: 'style' });

  rootModel.pop('style');
  expect(getColor()).toBe('red');
  expect(onPropsUpdated).toBeCalledTimes(8);
  expect(onPropsUpdated).toHaveBeenNthCalledWith(8, { key: 'style' });

  rootModel.stash('style');
  expect(onPropsUpdated).toBeCalledTimes(9);
  expect(onPropsUpdated).toHaveBeenNthCalledWith(9, { key: 'style' });

  rootModel.props.style.color = 'green';
  expect(onPropsUpdated).toBeCalledTimes(10);
  expect(onPropsUpdated).toHaveBeenNthCalledWith(10, { key: 'style' });
  expect(getColor()).toBe('red');

  rootModel.pop('style');
  expect(getColor()).toBe('green');
  expect(onPropsUpdated).toBeCalledTimes(11);
  expect(onPropsUpdated).toHaveBeenNthCalledWith(11, { key: 'style' });
});

test('always get latest value in onChange', () => {
  const options = createTestOptions();
  const collection = new TestWorkspace(options);
  collection.meta.initialize();

  const doc = collection.createDoc('home');
  doc.load();
  const store = doc.getStore({
    extensions,
  });

  store.addBlock('affine:page');

  const rootModel = store.root as RootBlockModel;

  expect(rootModel).not.toBeNull();

  let value: unknown;
  rootModel.propsUpdated.subscribe(({ key }) => {
    // @ts-expect-error ignore
    value = rootModel.props[key];
  });

  rootModel.props.count = 1;
  expect(value).toBe(1);

  rootModel.stash('count');

  rootModel.props.count = 2;
  expect(value).toBe(2);

  rootModel.pop('count');

  rootModel.props.count = 3;
  expect(value).toBe(3);

  rootModel.props.style.color = 'blue';
  expect(value).toEqual({ color: 'blue' });

  rootModel.stash('style');
  rootModel.props.style = { color: 'red' };
  expect(value).toEqual({ color: 'red' });
  rootModel.props.style.color = 'green';
  expect(value).toEqual({ color: 'green' });

  rootModel.pop('style');
  rootModel.props.style.color = 'yellow';
  expect(value).toEqual({ color: 'yellow' });
});

test('a block that another person deletes and brings back gets a new model', () => {
  const open = (update?: Uint8Array) => {
    const collection = new TestWorkspace(createTestOptions());
    collection.meta.initialize();
    const doc = collection.createDoc('home');
    doc.load();
    const store = doc.getStore({ extensions });
    update && Y.applyUpdate(store.spaceDoc, update);
    return store;
  };
  const left = open();
  const page = left.addBlock('affine:page');
  const note = left.addBlock('affine:note', {}, page);
  const line = left.addBlock('affine:paragraph', {}, note);
  const child = left.addBlock('affine:paragraph', {}, line);
  left.getModelById(line)!.text!.insert('Hello', 0);
  const right = open(Y.encodeStateAsUpdate(left.spaceDoc));
  const before = right.getModelById(line)!;

  left.captureSync();
  left.deleteBlock(note);
  left.undo();
  Y.applyUpdate(right.spaceDoc, Y.encodeStateAsUpdate(left.spaceDoc));

  const after = right.getModelById(line)!;
  expect(after).not.toBe(before);
  expect(after.text!.toString()).toBe('Hello');
  expect(right.getModelById(note)!.children).toEqual([after]);
  expect(after.children.map(({ id }) => id)).toEqual([child]);
  expect(after.parent!.id).toBe(note);
  after.text!.insert('!', 5);
  Y.applyUpdate(left.spaceDoc, Y.encodeStateAsUpdate(right.spaceDoc));
  expect(left.getModelById(line)!.text!.toString()).toBe('Hello!');
});

test('query', () => {
  const options = createTestOptions();
  const collection = new TestWorkspace(options);
  collection.meta.initialize();
  const doc = collection.createDoc('home');
  doc.load();
  const store1 = doc.getStore({
    extensions,
  });
  const store2 = doc.getStore({
    extensions,
  });
  const store3 = doc.getStore({
    extensions,
    query: {
      mode: 'loose',
      match: [
        {
          flavour: 'affine:list',
          viewType: 'hidden',
        },
      ],
    },
  });
  expect(store1).toBe(store2);
  expect(store1).not.toBe(store3);

  const page = store1.addBlock('affine:page');
  const note = store1.addBlock('affine:note', {}, page);
  const paragraph1 = store1.addBlock('affine:paragraph', {}, note);
  const list1 = store1.addBlock('affine:list' as never, {}, note);

  expect(store2?.getBlock(paragraph1)?.blockViewType).toBe('display');
  expect(store2?.getBlock(list1)?.blockViewType).toBe('display');
  expect(store3?.getBlock(list1)?.blockViewType).toBe('hidden');

  const list2 = store1.addBlock('affine:list' as never, {}, note);

  expect(store2?.getBlock(list2)?.blockViewType).toBe('display');
  expect(store3?.getBlock(list2)?.blockViewType).toBe('hidden');
});

test('local readonly', () => {
  const options = createTestOptions();
  const collection = new TestWorkspace(options);
  collection.meta.initialize();
  const doc = collection.createDoc('home');
  const store1 = doc.getStore({
    extensions,
  });
  const store2 = doc.getStore({
    readonly: true,
    extensions,
  });
  const store3 = doc.getStore({ readonly: false, extensions });

  expect(store1.readonly).toBeFalsy();
  expect(store2.readonly).toBeTruthy();
  expect(store3.readonly).toBeFalsy();

  store1.readonly = true;

  expect(store1.readonly).toBeTruthy();
  expect(store2.readonly).toBeTruthy();
  expect(store3.readonly).toBeFalsy();

  store1.readonly = false;

  expect(store1.readonly).toBeFalsy();
  expect(store2.readonly).toBeTruthy();
  expect(store3.readonly).toBeFalsy();
});

describe('move blocks', () => {
  type Context = { doc: Store; page: BlockModel; notes: BlockModel[] };
  beforeEach((context: Context) => {
    const options = createTestOptions();
    const collection = new TestWorkspace(options);
    collection.meta.initialize();

    const doc = collection.createDoc('home');
    doc.load();
    const store = doc.getStore({ extensions });
    const pageId = store.addBlock('affine:page');
    const page = store.getBlock(pageId)!.model;

    const noteIds = store.addBlocks(
      [1, 2, 3].map(i => ({
        flavour: 'affine:note',
        blockProps: { id: `${i}` },
      })),
      page
    );
    const notes = noteIds.map(id => store.getBlock(id)!.model);

    context.doc = store;
    context.page = page;
    context.notes = notes;
  });

  test('move block to itself', ({ doc, page, notes }: Context) => {
    const noteIds = notes.map(({ id }) => id);

    doc.moveBlocks([notes[0]], page, notes[0], true);
    expect(page.children.map(({ id }) => id)).toEqual(noteIds);

    doc.moveBlocks([notes[0]], page, notes[0], false);
    expect(page.children.map(({ id }) => id)).toEqual(noteIds);
  });
});

test('a new block does not search the note for ancestors to show', () => {
  const collection = new TestWorkspace(createTestOptions());
  collection.meta.initialize();
  const doc = collection.createDoc('home');
  doc.load();
  const store = doc.getStore({ extensions });
  const page = store.addBlock('affine:page');
  const note = store.addBlock('affine:note', {}, page);
  const getParent = vi.spyOn(store, 'getParent');
  store.addBlocks(
    Array.from({ length: 50 }, () => ({ flavour: 'affine:paragraph' })),
    note
  );
  expect(store.getModelById(note)?.children.length).toBe(50);
  expect(getParent.mock.calls.length).toBeLessThan(50);
});
