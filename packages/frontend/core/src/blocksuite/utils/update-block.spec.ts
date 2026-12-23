import 'fake-indexeddb/auto';

import { getStoreManager } from '@affine/core/blocksuite/manager/store';
import { removeBlockData, replaceBlockData } from '@affine-ext/host/snapshot';
import {
  type BlockModel,
  type Store,
  Text,
  transferHooks,
} from '@blocksuite/affine/store';
import { TestWorkspace } from '@blocksuite/affine/store/test';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';

import { BlockDiffService } from '../ai/services/block-diff';
import { applyPatchToDoc } from '../ai/utils/apply-model/apply-patch-to-doc';
import { deleteForReplacement } from './update-block';

const extensions = getStoreManager().config.init().value.get('store');
const cards = 'ext:org.example.cards';

describe('AI edits of whole blocks', () => {
  let store: Store;
  let note: BlockModel;

  beforeEach(() => {
    // The Markdown adapter checks links against the address of the page.
    vi.stubGlobal('location', { origin: 'https://example.com' });
    transferHooks.beforeDelete.add(removeBlockData);
    transferHooks.beforeReplace.add(replaceBlockData);
    const collection = new TestWorkspace({ id: 'test' });
    collection.meta.initialize();
    store = collection.createDoc('page0').getStore({ extensions });
    store.load();
    const root = store.addBlock('affine:page', { title: new Text('') });
    note = store.getModelById(store.addBlock('affine:note', {}, root))!;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    transferHooks.beforeDelete.delete(removeBlockData);
    transferHooks.beforeReplace.delete(replaceBlockData);
  });

  function add(text: string, parent: BlockModel | string = note, props = {}) {
    const id = store.addBlock(
      'affine:paragraph',
      { text: new Text(text), ...props },
      parent
    );
    store.spaceDoc.getMap(`${cards}:${id}`).set('question', text);
    store.spaceDoc.getMap(`${cards}:${id}`).observe(() => {});
    store.history.undoManager.addToScope(
      store.spaceDoc.getMap(`${cards}:${id}`)
    );
    store.resetHistory();
    return id;
  }

  // Another client, which has the plugin, writes a card.
  function addHidden(parent: string, id = 'card') {
    const { spaceDoc } = store;
    spaceDoc.transact(() => {
      const blocks = spaceDoc.getMap<Y.Map<unknown>>('blocks');
      blocks.set(
        id,
        new Y.Map<unknown>([
          ['sys:id', id],
          ['sys:flavour', 'org.example.cards:card'],
          ['sys:version', 1],
          ['sys:children', new Y.Array()],
        ])
      );
      (blocks.get(parent)!.get('sys:children') as Y.Array<string>).push([id]);
    }, 'remote');
  }

  const record = (id: string) =>
    store.spaceDoc.getMap(`${cards}:${id}`).get('question');
  const replace = (id: string, content: string) =>
    applyPatchToDoc(store, [{ op: 'replace', id, content }]);
  const lines = (parent: BlockModel = note) =>
    parent.children.map(child => child.text?.toString());

  test('changed text keeps the block, its records and its hidden card', async () => {
    const id = add('Hello', note, { collapsed: true });
    addHidden(id);
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(store.spaceDoc));
    // A device that is offline edits the record.
    peer.getMap(`${cards}:${id}`).set('answer', 'offline');

    await replace(id, '# **New** text');
    const [block] = note.children;
    expect(block.id).toBe(id);
    expect(block.props).toMatchObject({ type: 'h1', collapsed: true });
    expect(block.text!.toDelta()).toEqual([
      { insert: 'New', attributes: { bold: true } },
      { insert: ' text' },
    ]);
    expect(record(id)).toBe('Hello');
    expect(store.getParent('card')?.id).toBe(id);
    Y.applyUpdate(store.spaceDoc, Y.encodeStateAsUpdate(peer));
    expect(store.spaceDoc.getMap(`${cards}:${id}`).toJSON()).toEqual({
      question: 'Hello',
      answer: 'offline',
    });

    store.undo();
    expect(lines()).toEqual(['Hello']);
    expect(block.props).toMatchObject({ type: 'text' });
    peer.destroy();
  });

  test('a changed type moves the records and nested blocks to the new block', async () => {
    const id = add('Hello');
    const child = add('child', id);
    addHidden(id);
    const newIds = await replace(id, '* Hello\n  child');
    const [block] = note.children;
    expect(note.children).toHaveLength(1);
    expect(block.flavour).toBe('affine:list');
    expect(newIds).toEqual(new Map([[id, block.id]]));
    expect(record(block.id)).toBe('Hello');
    expect(record(id)).toBeUndefined();
    expect(store.getParent('card')?.id).toBe(block.id);
    expect(store.hasBlock(child)).toBe(false);

    store.undo();
    expect(note.children.map(model => model.id)).toEqual([id]);
    expect(note.children[0].flavour).toBe('affine:paragraph');
    expect(record(id)).toBe('Hello');
    expect(store.getParent('card')?.id).toBe(id);
  });

  test('a type without nested blocks leaves them next to it', async () => {
    const id = add('Hello');
    addHidden(id);
    await replace(id, '```js\ncode\n```');
    expect(note.children.map(model => model.flavour)).toEqual([
      'affine:code',
      'org.example.cards:card',
    ]);
    expect(record(note.children[0].id)).toBe('Hello');
  });

  test('nested lines keep their records unless they are removed', async () => {
    const id = add('parent');
    const [a, b, c] = ['a', 'b', 'c'].map(text => add(text, id));
    const picture = store.addBlock('affine:divider', {}, id);
    addHidden(b);
    const parent = store.getModelById(id)!;

    await replace(id, 'Parent\n\na\n\nnew\n\nb\n\nc');
    expect(lines()).toEqual(['Parent']);
    expect(lines(parent)).toEqual(['a', 'new', 'b', 'c', undefined]);
    expect(parent.children[2].id).toBe(b);

    await replace(id, 'Parent\n\na\n\nnew\n\nB\n\nc');
    expect(parent.children.map(child => child.id)).toEqual([
      a,
      parent.children[1].id,
      b,
      c,
      picture,
    ]);
    expect([a, b, c].map(record)).toEqual(['a', 'b', 'c']);
    expect(store.getParent('card')?.id).toBe(b);

    await replace(id, 'Parent\n\na\n\nc');
    expect(lines(parent)).toEqual(['a', 'c', undefined, undefined]);
    expect(store.hasBlock(b)).toBe(false);
    expect(store.getParent('card')?.id).toBe(id);
    expect(store.hasBlock(picture)).toBe(true);
  });

  test('several blocks in place of one are all added', async () => {
    const id = add('one');
    const after = add('after');
    await replace(id, 'one\n\n* two\n\nthree');
    expect(lines()).toEqual(['one', 'two', 'three', 'after']);
    expect(note.children[0].id).toBe(id);
    expect(note.children[3].id).toBe(after);
  });

  test('empty content clears the block and does not fail', async () => {
    const id = add('one');
    await replace(id, '');
    expect(note.children.map(model => model.id)).toEqual([id]);
    expect(lines()).toEqual(['']);
  });

  test('a block deleted during the conversion stays deleted', async () => {
    const id = add('one');
    const done = replace(id, 'two');
    store.deleteBlock(id);
    await done;
    expect(note.children).toEqual([]);
  });

  test('accepting a type change does not offer it again', async () => {
    const id = add('Hello');
    add('last');
    const service = new BlockDiffService();
    const original = await service.getMarkdownFromDoc(store);
    await service.apply(
      store,
      original.replace('Hello', '* Hello') +
        '\n<!-- block_id=other flavour=affine:paragraph -->\nother\n'
    );
    const { updates } = service.getDiff();
    expect(Object.keys(updates)).toEqual([id]);
    await service.accept(
      { type: 'update', payload: { id, content: updates[id] } },
      store
    );
    expect(service.getDiff().updates).toEqual({});
    expect(service.getDiff().deletes).toEqual([]);
    expect(Object.values(service.getDiff().inserts).flat()).toHaveLength(1);
  });

  test('accepting everything inserts after a block that changed its type', async () => {
    add('first');
    const id = add('Hello');
    add('last');
    const service = new BlockDiffService();
    const original = await service.getMarkdownFromDoc(store);
    await service.apply(
      store,
      original.replace(
        'Hello\n',
        '* Hello\n\n<!-- block_id=other flavour=affine:paragraph -->\nother\n'
      )
    );
    await service.acceptAll(store);
    expect(lines()).toEqual(['first', 'Hello', 'other', 'last']);
    expect(store.hasBlock(id)).toBe(false);
    expect(record(note.children[1].id)).toBe('Hello');
  });

  test('replacing selected blocks keeps records and hidden cards', () => {
    const old = ['a', 'b', 'c'].map(text => add(text));
    addHidden(old[2]);
    const added = ['A', 'B'].map(text =>
      store.addBlock('affine:paragraph', { text: new Text(text) }, note)
    );
    const models = (ids: string[]) => ids.map(id => store.getModelById(id)!);
    deleteForReplacement(models(old), []);
    expect(note.children).toHaveLength(5);

    deleteForReplacement(models(old), models(added));
    expect(lines()).toEqual(['A', 'B']);
    expect(added.map(record)).toEqual(['a', 'b']);
    expect(store.getParent('card')?.id).toBe(added[1]);
  });
});
