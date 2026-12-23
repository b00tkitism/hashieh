import {
  createAutoIncrementIdGenerator,
  TestWorkspace,
} from '@blocksuite/store/test';
import { expect, test } from 'vitest';

import { effects } from '../../effects.js';
import { GfxControllerIdentifier } from '../../gfx/identifiers.js';
import { SurfaceSelection } from '../../selection/index.js';
import { TestEditorContainer } from '../test-editor.js';
import {
  RootBlockSchemaExtension,
  SurfaceBlockSchemaExtension,
} from '../test-schema.js';
import { testSpecs } from '../test-spec.js';

effects();

test('ends the editing state of a selection without elements', async () => {
  const collection = new TestWorkspace({
    id: 'test-collection',
    idGenerator: createAutoIncrementIdGenerator(),
  });
  collection.meta.initialize();
  const doc = collection.createDoc('home');
  const store = doc.getStore({
    extensions: [RootBlockSchemaExtension, SurfaceBlockSchemaExtension],
  });
  doc.load();
  const surfaceId = store.addBlock(
    'test:surface',
    {},
    store.addBlock('test:page')
  );
  const container = new TestEditorContainer();
  container.doc = store;
  container.specs = testSpecs;
  document.body.append(container);
  await container.updateComplete;

  const { selection } = container.std.get(GfxControllerIdentifier);
  selection.set([new SurfaceSelection(surfaceId, [], true)]);
  expect(selection.editing).toBe(true);
  selection.set({ elements: [], editing: false });
  expect(selection.editing).toBe(false);
  container.remove();
});
