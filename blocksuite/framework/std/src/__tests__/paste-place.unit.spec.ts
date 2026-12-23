import { type Store, Text } from '@blocksuite/store';
import {
  createAutoIncrementIdGenerator,
  TestWorkspace,
} from '@blocksuite/store/test';
import { beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';

import { PastePlace } from '../clipboard/paste-place.js';
import { TextSelection } from '../selection/index.js';
import {
  HeadingBlockSchemaExtension,
  NoteBlockSchemaExtension,
  RootBlockSchemaExtension,
} from './test-schema.js';

let store: Store;
let note: string;
let first: string;
let second: string;

const textOf = (id: string) => store.getModelById(id)!.text!;
const add = (text: Text | string, index?: number) =>
  store.addBlock(
    'test:heading',
    { text: typeof text === 'string' ? new Text(text) : text },
    note,
    index
  );
const placeIn = (blockId: string, index: number, length = 0) =>
  new PastePlace(
    store,
    new TextSelection({ from: { blockId, index, length }, to: null }),
    note,
    store.getModelById(note)!.children.findIndex(({ id }) => id === blockId) + 1
  );
/** The block, offset and length of the text, and the index for blocks. */
const at = (place: PastePlace) => {
  const { blockId, index, length } = place.selection?.from ?? {};
  return [blockId, index, length, place.position.index];
};
const nextTask = () => new Promise(resolve => setTimeout(resolve));

beforeEach(() => {
  const collection = new TestWorkspace({
    id: 'test',
    idGenerator: createAutoIncrementIdGenerator(),
  });
  collection.meta.initialize();
  const doc = collection.createDoc('home');
  store = doc.getStore({
    extensions: [
      RootBlockSchemaExtension,
      NoteBlockSchemaExtension,
      HeadingBlockSchemaExtension,
    ],
  });
  doc.load();
  note = store.addBlock('test:note', {}, store.addBlock('test:page'));
  first = add('first line');
  second = add('second line');
});

describe('PastePlace', () => {
  test('moves with the text in front of it', () => {
    const place = placeIn(first, 6);
    textOf(first).insert('the ', 0);
    expect(at(place)).toEqual([first, 10, 0, 1]);
    textOf(first).delete(0, 6);
    expect(at(place)).toEqual([first, 4, 0, 1]);
    // What is typed at the caret goes behind the paste.
    textOf(first).insert('X', 4);
    textOf(first).insert('Y', 7);
    expect(at(place)).toEqual([first, 4, 0, 1]);
    textOf(first).clear();
    expect(at(place)).toEqual([first, 0, 0, 1]);
  });

  test('keeps selected text, but nothing typed around it', () => {
    const place = placeIn(first, 6, 4);
    textOf(first).insert('A', 6);
    textOf(first).insert('B', 11);
    expect(at(place)).toEqual([first, 7, 4, 1]);
    textOf(first).insert('C', 9);
    expect(at(place)).toEqual([first, 7, 5, 1]);
    textOf(first).delete(8, 5);
    expect(at(place)).toEqual([first, 7, 1, 1]);
    // Nothing is left of it. The paste goes in front of what replaced it.
    textOf(first).replace(6, 2, 'typed');
    expect(at(place)).toEqual([first, 6, 0, 1]);
  });

  test('goes to the new line when its line is split in front', async () => {
    const place = placeIn(first, 10);
    const id = add(textOf(first).split(3), 1);
    expect(at(place)).toEqual([id, 7, 0, 2]);
    await nextTask();
    // And back, when that is undone.
    textOf(first).join(textOf(id));
    store.deleteBlock(store.getModelById(id)!);
    expect(at(place)).toEqual([first, 10, 0, 1]);
  });

  test('stays when its line is split behind or at it', () => {
    const place = placeIn(first, 5);
    add(textOf(first).split(8), 1);
    expect(at(place)).toEqual([first, 5, 0, 1]);
    add(textOf(first).split(5), 1);
    expect(at(place)).toEqual([first, 5, 0, 1]);
  });

  test('goes along when its line is joined or replaced', async () => {
    const place = placeIn(second, 0);
    const text = textOf(second);
    textOf(first).join(text);
    store.deleteBlock(store.getModelById(second)!);
    expect(at(place)).toEqual([first, 10, 0, 1]);
    await nextTask();
    // Another block type.
    const id = add(textOf(first).clone(), 0);
    store.deleteBlock(store.getModelById(first)!);
    expect(at(place)).toEqual([id, 10, 0, 1]);
  });

  test('goes along when text over several lines is replaced', () => {
    const place = placeIn(second, 8);
    store.transact(() => {
      textOf(first).delete(5, 5);
      textOf(first).insert('X', 5);
      textOf(second).delete(0, 7);
      textOf(first).join(textOf(second));
      store.deleteBlock(store.getModelById(second)!);
    });
    expect(textOf(first).toString()).toBe('firstXline');
    expect(at(place)).toEqual([first, 7, 0, 1]);
  });

  test('has only a position when its line is deleted', async () => {
    const place = placeIn(second, 3);
    const above = add('above', 1);
    store.deleteBlock(store.getModelById(second)!);
    expect(place.selection).toBe(null);
    expect(place.position).toEqual({ parent: note, index: 2 });
    await nextTask();
    // The same text somewhere else later is not this line.
    add('second line');
    expect(place.selection).toBe(null);
    store.deleteBlock(store.getModelById(above)!);
    store.deleteBlock(store.getModelById(first)!);
    expect(place.position).toEqual({ parent: note, index: 0 });
  });

  test('comes back when the deletion of its line is undone', async () => {
    store.resetHistory();
    const place = placeIn(second, 3);
    store.captureSync();
    store.deleteBlock(store.getModelById(second)!);
    expect(place.selection).toBe(null);
    await nextTask();
    store.undo();
    expect(at(place)).toEqual([second, 3, 0, 2]);
  });

  test('follows changes from others and counts embeds', () => {
    const place = placeIn(first, 10);
    const { spaceDoc } = store;
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(spaceDoc));
    const text = peer
      .getMap<Y.Map<Y.Text>>('blocks')
      .get(first)!
      .get('prop:text')!;
    text.insertEmbed(0, { image: 'x' });
    text.insert(3, 'PEER');
    Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(peer), 'peer');
    expect(at(place)).toEqual([first, 15, 0, 1]);
    place.dispose();
    textOf(first).insert('late', 0);
    expect(at(place)).toEqual([first, 15, 0, 1]);
  });

  test('without text it goes behind its block', () => {
    const place = new PastePlace(store, null, note, 1);
    add('new', 0);
    expect(place.selection).toBe(null);
    expect(place.position).toEqual({ parent: note, index: 2 });
    expect(new PastePlace(store, null).position).toEqual({});
  });
});
