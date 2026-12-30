import { beforeEach, expect, test } from 'vitest';

import { BlockSchemaExtension } from '../extension/schema.js';
import {
  FallbackTextModel,
  FrameBlockModel,
} from '../model/block/unknown-block.js';
import type { Store } from '../model/index.js';
import { defineBlockSchema } from '../model/index.js';
import { Text } from '../reactive/index.js';
import { TestWorkspace } from '../test/test-workspace.js';
import { Slice } from '../transformer/index.js';
import {
  ParagraphBlockSchemaExtension,
  RootBlockSchemaExtension,
} from './test-schema.js';

const container = (flavour: string, role: string, children: string[]) =>
  BlockSchemaExtension(
    defineBlockSchema({
      flavour,
      props: () => ({}),
      metadata: { version: 1, role, children },
    })
  );
const extensions = [
  RootBlockSchemaExtension,
  ParagraphBlockSchemaExtension,
  container('affine:note', 'hub', ['@content']),
  container('affine:database', 'content', ['affine:paragraph']),
  BlockSchemaExtension(
    defineBlockSchema({
      flavour: 'org.example:card',
      metadata: {
        version: 1,
        role: 'content',
        children: [],
        mirror: 'affine:paragraph',
      },
      props: internal => ({ text: internal.Text() }),
      toModel: () => new FallbackTextModel<{ text: Text }>() as never,
    })
  ),
  ...(['text', 'children'] as const).map(part =>
    BlockSchemaExtension(
      defineBlockSchema({
        flavour: `org.example:${part}`,
        metadata: {
          version: 1,
          role: 'content',
          children: [],
          mirror: 'affine:paragraph',
          frames: [part],
        },
        props: internal => ({ text: internal.Text() }),
        toModel: () =>
          (part === 'text'
            ? new FrameBlockModel<{ text: Text }>()
            : new FallbackTextModel<{ text: Text }>()) as never,
      })
    )
  ),
];

let store: Store;
let note: string;
const line = (text: string, parent = note, index?: number) =>
  store.addBlock('affine:paragraph', { text: new Text(text) }, parent, index);
const card = (text: string, parent = note, type = 'card') => {
  const mirror = line(text, parent);
  const id = store.addBlock(
    `org.example:${type}` as never,
    { text: new Text(type === 'text' ? '' : text) },
    mirror
  );
  return { mirror, id };
};
const tree = (root = note): unknown[] =>
  store.getModelById(root)!.children.flatMap(({ id, flavour, children }) => {
    const text = store.spaceDoc.getMap<any>('blocks').get(id).get('prop:text');
    const name = flavour.startsWith('org') ? `[${text}]` : `${text}`;
    return children.length ? [name, tree(id)] : [name];
  });
const model = (id: string) => store.getModelById(id)!;

beforeEach(() => {
  const collection = new TestWorkspace({ id: 'test' });
  collection.meta.initialize();
  store = collection.createDoc('home').getStore({ extensions });
  store.load();
  const page = store.addBlock('affine:page' as never);
  note = store.addBlock('affine:note' as never, {}, page);
});

test('a parent is a mirror only while it repeats the text and starts with the block', () => {
  const { mirror, id } = card('a');
  expect(store.getMirror(id)?.id).toBe(mirror);
  expect(store.getMirrored(model(mirror))?.id).toBe(id);
  expect(store.getAnchor(model(id)).id).toBe(mirror);
  // A line indented below the block changes nothing about its text.
  const below = line('b', mirror);
  expect(store.getMirror(id)?.id).toBe(mirror);
  expect(store.getMirror(below)).toBeNull();
  expect(store.getAnchor(model(id)).id).toBe(id);
  model(mirror).text!.insert('!', 1);
  expect(store.getMirror(id)).toBeNull();
  expect(store.getMirrored(model(mirror))).toBeNull();
  model(mirror).text!.delete(1, 1);
  line('first', mirror, 0);
  expect(store.getMirror(id)).toBeNull();
});

test('a block is deleted with its mirror, and lines below it stay', () => {
  line('above');
  const { mirror, id } = card('a');
  line('one', mirror);
  line('two', mirror);
  line('below');
  store.resetHistory();
  store.deleteBlock(id);
  expect(tree()).toEqual(['above', 'one', 'two', 'below']);
  store.undo();
  expect(store.canUndo).toBe(false);
  expect(tree()).toEqual(['above', 'a', ['[a]', 'one', 'two'], 'below']);
  model(mirror).text!.insert('!', 1);
  store.deleteBlock(id);
  expect(tree()).toEqual(['above', 'a!', ['one', 'two'], 'below']);
});

test('a line that the container does not accept stays near the deleted block', () => {
  const table = store.addBlock('affine:database' as never, {}, note);
  const { mirror, id } = card('a', table);
  card('b', mirror);
  store.addBlock('org.example:card' as never, { text: new Text('c') }, mirror);
  store.deleteBlock(id);
  // A table accepts paragraphs only.
  expect(tree(table)).toEqual(['b', ['[b]']]);
  expect(tree()).toHaveLength(3);
  expect(tree().at(-1)).toBe('[c]');
});

test('a block moves with its mirror and not between another one', () => {
  const a = card('a');
  const b = card('b');
  line('end');
  const whole = ['a', ['[a]'], 'b', ['[b]'], 'end'];
  const move = (id: string, to: string, at?: string, before?: boolean) => {
    store.moveBlocks([model(id)], model(to), at ? model(at) : null, before);
    const result = tree();
    store.undo();
    expect(tree()).toEqual(whole);
    return result;
  };
  store.resetHistory();
  const swapped = ['b', ['[b]'], 'a', ['[a]'], 'end'];
  expect(move(b.id, note, a.mirror)).toEqual(swapped);
  // As a command does that only knows the block that the user sees.
  expect(move(b.id, a.mirror, a.id)).toEqual(swapped);
  expect(move(a.id, b.mirror, b.id, false)).toEqual(swapped);
  store.moveBlocks([model(a.id)], model(a.mirror));
  expect(store.canUndo).toBe(false);
  store.moveBlocks([model(a.id), model(b.mirror), model(b.id)], model(note));
  expect(tree()).toEqual(['end', 'a', ['[a]'], 'b', ['[b]']]);
});

test('a block leaves the lines below it behind when it moves', () => {
  const { mirror, id } = card('a');
  const one = line('one', mirror);
  line('two', mirror);
  const end = line('end');
  const move = (to: string, at?: string, before?: boolean) => {
    store.resetHistory();
    store.moveBlocks([model(id)], model(to), at ? model(at) : null, before);
    const result = tree();
    store.undo();
    return result;
  };
  expect(move(note)).toEqual(['one', 'two', 'end', 'a', ['[a]']]);
  expect(move(mirror, one, false)).toEqual(['one', 'a', ['[a]'], 'two', 'end']);
  expect(move(mirror)).toEqual(['one', 'two', 'a', ['[a]'], 'end']);
  expect(move(end)).toEqual(['one', 'two', 'end', ['a', ['[a]']]]);
});

test('siblings and copies treat the block and its mirror as one', () => {
  const above = line('above');
  const { mirror, id } = card('a');
  const below = line('below');
  expect(store.getPrev(id)?.id).toBe(above);
  expect(store.getNext(id)?.id).toBe(below);
  store.addSiblingBlocks(model(id), [{ flavour: 'affine:paragraph' }]);
  expect(tree()).toEqual(['above', 'a', ['[a]'], '', 'below']);
  const nested = line('nested', mirror);
  expect(store.getNext(id)?.id).toBe(nested);
  const [copy] = Slice.fromModels(store, [model(id)]).content;
  expect(copy.flavour).toBe('affine:paragraph');
  expect(copy.children.map(child => child.id)).toEqual([id]);
});

test('a block that shows the other children takes them along', () => {
  const { mirror, id } = card('a', note, 'children');
  line('one', mirror);
  line('two', mirror);
  const end = line('end');
  expect(store.getAnchor(model(id)).id).toBe(mirror);
  expect(store.getMirrored(model(mirror))?.id).toBe(id);
  // For the user, the lines come next.
  expect(store.getNext(id)?.text?.toString()).toBe('one');
  store.moveBlocks([model(id)], model(note), model(end), false);
  expect(tree()).toEqual(['end', 'a', ['[a]', 'one', 'two']]);
  // Beside the block is beside all of it.
  store.moveBlocks([model(end)], model(mirror), model(id), false);
  expect(tree()).toEqual(['a', ['[a]', 'one', 'two'], 'end']);
  const slice = Slice.fromModels(store, [model(id)]);
  expect(slice.content[0].children.length).toBe(3);
  store.captureSync();
  store.deleteBlock(id);
  expect(tree()).toEqual(['end']);
  store.undo();
  expect(tree()).toEqual(['a', ['[a]', 'one', 'two'], 'end']);
  // Another client can add a line before it.
  line('zero', mirror, 0);
  expect(store.getMirror(id)?.id).toBe(mirror);
  // Without its line, the block has no place.
  store.deleteBlock(mirror, { bringChildrenTo: model(note) });
  expect(tree()).toEqual(['zero', 'one', 'two', 'end']);
});

test('a frame around a text goes with it and is no block of its own', () => {
  const { mirror, id } = card('a', note, 'text');
  const end = line('end');
  expect(model(id).text).toBeUndefined();
  model(mirror).text!.insert('b', 1);
  expect(store.getMirror(id)?.id).toBe(mirror);
  // The user is in the line, and the frame is nothing to go to.
  expect(store.getMirrored(model(mirror))).toBeNull();
  expect(model(mirror).firstChild()).toBeNull();
  expect(store.getBlock(id)!.blockViewType).toBe('display');
  expect(store.getAnchor(model(id)).id).toBe(mirror);
  store.moveBlocks([model(id)], model(note), model(end), false);
  expect(tree()).toEqual(['end', 'ab', ['[]']]);
  store.captureSync();
  store.deleteBlock(id, { keepMirror: true });
  expect(tree()).toEqual(['end', 'ab']);
  store.undo();
  // A line below is not a part of it.
  line('below', mirror);
  store.captureSync();
  store.deleteBlock(id);
  expect(tree()).toEqual(['end', 'below']);
  store.undo();
  store.deleteBlock(mirror, { bringChildrenTo: model(note) });
  expect(tree()).toEqual(['end', 'below']);
});
