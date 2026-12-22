import {
  removeBlockData,
  replaceBlockData,
  snapshotMiddleware,
} from '@affine-ext/host/snapshot';
import {
  BlockSchemaExtension,
  defineBlockSchema,
  Slice,
  transferHooks,
  Transformer,
} from '@blocksuite/store';
import { TestWorkspace } from '@blocksuite/store/test';
import * as Y from 'yjs';

import { transformModel } from '../../../../../blocksuite/affine/shared/src/utils/model/transform-model';
import { WorkspaceBinding } from '../../src/workspace';

window.test = async () => {
  const workspace = new TestWorkspace({ id: 'matrix' });
  workspace.meta.initialize();
  const extensions = ['root', 'content'].map(role =>
    BlockSchemaExtension(
      defineBlockSchema({
        flavour: role === 'root' ? 'affine:page' : 'example:paragraph',
        props: () => ({}),
        metadata: { version: 1, role },
      })
    )
  );
  const create = id => workspace.createDoc(id).getStore({ extensions });
  const source = create('source');
  source.load();
  const parent = source.addBlock('affine:page');
  const id = source.addBlock('example:paragraph', {}, parent);
  const ns = 'ext:org.example.widget';
  source.spaceDoc.getMap(ns).set(id, new Y.Map([['answer', 42]]));
  source.spaceDoc.getMap(`${ns}:${id}`).set('record', 20);
  source.spaceDoc.getMap(`${ns}:${id}`).set('__proto__', 'retained');
  source.spaceDoc.getMap(`${ns}:${id}`).set('answer', null);
  const tx = () =>
    new Transformer({
      schema: source.schema,
      blobCRUD: workspace.blobSync,
      docCRUD: {
        create,
        get: id => workspace.getDoc(id)?.getStore({ extensions }),
        delete: id => workspace.removeDoc(id),
      },
      middlewares: [snapshotMiddleware()],
    });
  const snapshot = JSON.parse(JSON.stringify(tx().docToSnapshot(source)));
  snapshot.meta.id = 'dest';
  snapshot.blocks.children[0].id = 'imported';
  const dest = await tx().snapshotToDoc(snapshot);
  const imported = dest.spaceDoc.getMap(ns).get('imported')?.get('answer');
  if (dest.spaceDoc.getMap(`${ns}:imported`).get('record') !== 20) {
    throw new Error('Missing remapped record');
  }
  const fields = dest.spaceDoc.getMap(`${ns}:imported`);
  if (fields.get('__proto__') !== 'retained' || fields.get('answer') !== null) {
    throw new Error('Snapshot dropped a record key or explicit null');
  }
  const slice = Slice.fromModels(source, [source.getModelById(id)]);
  const cut = JSON.parse(JSON.stringify(tx().sliceToSnapshot(slice)));
  cut.content[0].id = 'pasted';
  const binding = new WorkspaceBinding();
  const detach = binding.attach(source.spaceDoc, source.history.undoManager);
  const late = 'ext:org.example.late';
  cut.content[0].pluginData[late] = { score: 7 };
  await tx().snapshotToSlice(cut, source, parent);
  const data = source.spaceDoc.getMap(ns);
  const pasted = data.get('pasted')?.get('answer');
  transferHooks.beforeDelete.add(removeBlockData);
  source.captureSync();
  const updates = [];
  source.spaceDoc.on('update', () => updates.push(1));
  source.deleteBlock(source.getModelById('pasted'));
  const deleted =
    !data.has('pasted') &&
    !source.spaceDoc.getMap(late).has('pasted') &&
    !source.spaceDoc.getMap(`${ns}:pasted`).size;
  const count = updates.length;
  source.undo();
  if (source.spaceDoc.getMap(`${ns}:pasted`).get('record') !== 20) {
    throw new Error('Undo did not restore the pasted record');
  }
  const restored = source.spaceDoc.getMap(late).get('pasted')?.get('score');
  source.redo();
  if (data.has('pasted') || source.spaceDoc.getMap(`${ns}:pasted`).size) {
    throw new Error('Redo retained deleted block records');
  }
  const original = data.get(id).get('answer');
  // "Turn into" gives the block a new ID.
  transferHooks.beforeReplace.add(replaceBlockData);
  source.captureSync();
  const converted = transformModel(
    source.getModelById(id),
    'example:paragraph',
    { text: undefined }
  );
  const read = block => ({
    ...data.get(block)?.toJSON(),
    ...source.spaceDoc.getMap(`${ns}:${block}`).toJSON(),
  });
  const moved = read(converted).record;
  if (source.hasBlock(id) || Object.keys(read(id)).length) {
    throw new Error('The replaced block kept its records');
  }
  source.undo();
  const unmoved = read(id).record;
  if (source.hasBlock(converted) || Object.keys(read(converted)).length) {
    throw new Error('Undo kept the records of the new block');
  }
  source.redo();
  if (read(converted).record !== 20 || Object.keys(read(id)).length) {
    throw new Error('Redo did not move the records again');
  }
  detach();
  return {
    imported,
    pasted,
    deleted,
    restored,
    original,
    moved,
    unmoved,
    updates: count,
  };
};
