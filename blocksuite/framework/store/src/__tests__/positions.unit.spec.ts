import { afterEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';

import { TestWorkspace } from '../test/test-workspace.js';
import { transferHooks } from '../transfer-hooks.js';
import { keepPositionsRight } from '../yjs/index.js';
import {
  NoteBlockSchemaExtension,
  ParagraphBlockSchemaExtension,
  RootBlockSchemaExtension,
} from './test-schema.js';

// Yjs takes a new client ID when an update arrives in a transaction, and logs it.
vi.spyOn(console, 'log').mockImplementation(() => {});

/** Two devices, and what the first one does with an update of the other. */
function open() {
  const doc = new Y.Doc();
  const other = new Y.Doc();
  const [data, list, text] = [
    doc.getMap('data'),
    doc.getArray<string>('list'),
    doc.getText('text'),
  ];
  list.push([...'abcdefgh']);
  text.insert(0, 'abcdefgh');
  Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
  // Yjs remembers these places.
  list.insert(6, ['-']);
  text.insert(6, '-');
  other.getMap('data').set('key', 1);
  other.getArray('list').insert(0, ['x', 'y']);
  other.getText('text').insert(0, 'xy');
  const update = () =>
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(other, Y.encodeStateVector(doc)));
  const edit = () => {
    list.delete(list.toArray().indexOf('f'));
    text.delete(text.toString().indexOf('f'), 1);
    list.insert(list.toArray().indexOf('e'), ['+']);
    text.insert(text.toString().indexOf('e'), '+');
  };
  const check = () => {
    expect(list.toArray().join('')).toBe('xyabcd+e-gh');
    expect(text.toString()).toBe('xyabcd+e-gh');
  };
  return { doc, data, update, edit, check };
}

describe('a listener that Yjs calls before those of a list', () => {
  test('writes where it means to', () => {
    const { doc, data, update, edit, check } = open();
    keepPositionsRight(doc);
    data.observe(() => {
      // Each edit is a transaction of its own.
      edit();
      check();
    });
    update();
    check();
  });

  test('does so if it is the first to care about it', () => {
    const { doc, data, update, edit, check } = open();
    data.observe(() => {
      keepPositionsRight(doc);
      doc.transact(edit);
    });
    update();
    check();
  });

  test('does so if it applies the update itself', () => {
    const { doc, data, update, edit, check } = open();
    keepPositionsRight(doc);
    const listener = () => {
      data.unobserve(listener);
      update();
      edit();
    };
    data.observe(listener);
    data.set('own', 1);
    check();
  });

  test('does so in one transaction with the update', () => {
    const { doc, update, edit, check } = open();
    keepPositionsRight(doc);
    doc.transact(() => {
      update();
      keepPositionsRight(doc);
      edit();
    });
    check();
  });
});

describe('a store', () => {
  const extensions = [
    RootBlockSchemaExtension,
    NoteBlockSchemaExtension,
    ParagraphBlockSchemaExtension,
  ];
  const openStore = () => {
    const workspace = new TestWorkspace({ id: 'test' });
    workspace.meta.initialize();
    const store = workspace.createDoc('home').getStore({ extensions });
    store.load();
    const page = store.addBlock('affine:page');
    const note = store.addBlock('affine:note', {}, page);
    const lines = Array.from({ length: 6 }, () =>
      store.addBlock('affine:paragraph', {}, note)
    );
    return { store, note, lines };
  };
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  afterEach(() => {
    transferHooks.writeFailed.clear();
    logged.mockClear();
  });

  test('lets listeners write during an update', () => {
    const { store, note, lines } = openStore();
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(store.spaceDoc));
    const added = store.addBlock('affine:paragraph', {}, note, 5);
    other.getMap('data').set('key', 1);
    const children = other
      .getMap<Y.Map<Y.Array<string>>>('blocks')
      .get(note)!
      .get('sys:children')!;
    children.insert(0, ['x', 'y']);
    const { spaceDoc } = store;
    const listener = () => {
      spaceDoc.getMap('data').unobserve(listener);
      store.deleteBlock(lines[2]);
      store.moveBlocks([lines[3]], note, lines[0]);
    };
    spaceDoc.getMap('data').observe(listener);
    Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(other));
    const [a, b, , d, e, f] = lines;
    const blocks = spaceDoc.getMap<Y.Map<Y.Array<string>>>('blocks');
    expect(blocks.get(note)!.get('sys:children')!.toArray()).toEqual([
      'x',
      'y',
      d,
      a,
      b,
      e,
      added,
      f,
    ]);
    expect(logged).not.toHaveBeenCalled();
  });

  test('tells who asks that a write has failed', () => {
    const { store } = openStore();
    const fail = () =>
      store.transact(() => {
        throw new Error('no');
      });
    expect(fail).not.toThrow();
    expect(logged).toHaveBeenCalledTimes(2);
    logged.mockClear();
    const heard: unknown[] = [];
    const listener = (doc: Y.Doc, error: unknown) => {
      heard.push(doc);
      throw error;
    };
    transferHooks.writeFailed.add(listener);
    expect(fail).toThrow('no');
    expect(heard).toEqual([store.spaceDoc]);
    expect(store.spaceDoc._transaction).toBe(null);
    expect(logged).not.toHaveBeenCalled();
  });
});
