import { expect, test } from 'vitest';
import * as Y from 'yjs';

import { TestWorkspace } from '../test/test-workspace.js';
import {
  NoteBlockSchemaExtension,
  RootBlockSchemaExtension,
} from './test-schema.js';

// A note, and a copy on another device that only follows it. Like a server, it
// frees what was deleted.
function setup() {
  const collection = new TestWorkspace({ id: 'test' });
  collection.meta.initialize();
  const store = collection.createDoc('doc').getStore({
    extensions: [RootBlockSchemaExtension, NoteBlockSchemaExtension],
  });
  store.load();
  const page = store.addBlock('affine:page');
  const note = store.addBlock('affine:note', { xywh: '[0,0,1,1]' }, page);
  const copy = new Y.Doc();
  const { spaceDoc } = store;
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(spaceDoc));
  spaceDoc.on('update', update => Y.applyUpdate(copy, update));
  store.resetHistory();
  const props = (doc: Y.Doc) =>
    (doc.getMap('blocks').get(note) as Y.Map<unknown> | undefined)?.toJSON();
  return { store, copy, note, spaceDoc, props };
}

test('a block that changed before it was deleted is restored on every device', () => {
  const { store, copy, note, spaceDoc, props } = setup();
  const before = props(spaceDoc);
  store.transact(() => {
    store.updateBlock(note, { xywh: '[1,1,1,1]' });
    store.updateBlock(note, { xywh: '[2,2,2,2]', index: 'b1' });
    store.deleteBlock(note);
  });
  expect(props(copy)).toBeUndefined();
  for (let i = 0; i < 3; i++) {
    store.undo();
    expect(props(spaceDoc)).toEqual(before);
    expect(props(copy)).toEqual(before);
    store.redo();
    expect(props(copy)).toBeUndefined();
  }
  // Later changes to the restored block arrive as well.
  store.undo();
  store.updateBlock(note, { xywh: '[3,3,3,3]' });
  expect(props(copy)).toEqual({ ...before, 'prop:xywh': '[3,3,3,3]' });
  expect(props(copy)).toEqual(props(spaceDoc));
});

test('Undo still leaves a value alone that someone else changed since', () => {
  const { store, copy, note, spaceDoc, props } = setup();
  store.updateBlock(note, { xywh: '[1,1,1,1]' });
  const block = copy.getMap('blocks').get(note) as Y.Map<unknown>;
  block.set('prop:xywh', '[9,9,9,9]');
  Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(copy));
  store.undo();
  expect(props(spaceDoc)?.['prop:xywh']).toBe('[9,9,9,9]');
  expect(props(copy)).toEqual(props(spaceDoc));
});
