/** @vitest-environment happy-dom */

import 'fake-indexeddb/auto';

import { getStoreManager } from '@affine/core/blocksuite/manager/store';
import {
  restoreWorkspaceData,
  saveWorkspaceData,
  snapshotMiddleware,
} from '@affine-ext/host/snapshot';
import { AffineSchemas } from '@blocksuite/affine/schemas';
import {
  Schema,
  type Store,
  Text,
  transferHooks,
} from '@blocksuite/affine/store';
import { TestWorkspace } from '@blocksuite/affine/store/test';
import { ZipTransformer } from '@blocksuite/affine/widgets/linked-doc';
import { sha } from '@blocksuite/global/utils';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const plugin = 'org.example.cards';
const extensions = getStoreManager().config.init().value.get('store');
const schema = () => new Schema().register(AffineSchemas);
const middleware = snapshotMiddleware();

function workspace(id: string) {
  const collection = new TestWorkspace({ id });
  collection.meta.initialize();
  return collection;
}

beforeEach(() => {
  transferHooks.snapshots.add(middleware);
  transferHooks.archiveData.set('plugins', {
    save: saveWorkspaceData,
    restore: restoreWorkspaceData,
  });
});
afterEach(() => {
  transferHooks.snapshots.delete(middleware);
  transferHooks.archiveData.delete('plugins');
  vi.restoreAllMocks();
});

async function store(collection: TestWorkspace, text: string, type: string) {
  const file = new Blob([text], { type });
  const key = await sha(await file.arrayBuffer());
  await collection.blobSync.set(key, file);
  return { key, info: { size: file.size, mime: type } };
}

async function save(
  collection: TestWorkspace,
  doc: Store,
  options?: { workspaceData?: boolean }
) {
  let archive: Blob | undefined;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => {
    archive = blob as Blob;
    return 'blob:archive';
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  await ZipTransformer.exportDocs(collection, schema(), [doc], options);
  return archive!;
}

async function source() {
  const collection = workspace('source');
  const doc = collection.createDoc().getStore({ extensions });
  doc.load();
  const root = doc.addBlock('affine:page', { title: new Text('Cards') });
  const note = doc.addBlock('affine:note', {}, root);
  const card = doc.addBlock(
    'affine:paragraph',
    { text: new Text('Card') },
    note
  );
  const drawing = await store(collection, 'drawing', 'application/x-drawing');
  const deck = await store(collection, 'deck', 'application/x-deck');
  const refs = doc.spaceDoc.getMap(`ext:$blobs:${card}`);
  refs.set(`${plugin}:${drawing.key}`, drawing.info);
  // Two plugins can hold one file, and the archive needs it once.
  refs.set(`org.example.other:${drawing.key}`, {});
  collection.doc
    .getMap('plugin:$blobs')
    .set(`${plugin}:${deck.key}`, deck.info);
  collection.doc
    .getMap(`plugin:${plugin}`)
    .set(`${doc.id}:${card}`, { due: 3, from: `${doc.id}:${card}` });
  collection.doc.getMap(`plugin:${plugin}`).set('order', ['new', 'due']);
  return { collection, doc, card, drawing, deck };
}

const cardOf = (doc: Store) => doc.getModelsByFlavour('affine:paragraph')[0].id;
const held = (doc: Store) =>
  doc.spaceDoc.getMap(`ext:$blobs:${cardOf(doc)}`).toJSON();
// Import opens documents with the extensions of the workspace.
function importTarget() {
  const target = workspace('target');
  target.storeExtensions = extensions;
  return target;
}

test('an archive restores the files and workspace data of plugins', async () => {
  const { collection, doc, drawing, deck } = await source();
  expect(ZipTransformer.hasWorkspaceData(collection)).toBe(true);
  const archive = await save(collection, doc, { workspaceData: true });

  const target = importTarget();
  const existing = target.doc.getMap(`plugin:${plugin}`);
  existing.set('order', ['mine']);
  const confirm = vi.fn(() => true);
  const [imported] = await ZipTransformer.importDocs(
    target,
    schema(),
    archive,
    undefined,
    confirm
  );
  expect(confirm).toHaveBeenCalledOnce();
  const card = cardOf(imported!);
  expect(imported!.id).not.toBe(doc.id);
  expect(held(imported!)).toEqual({
    [`${plugin}:${drawing.key}`]: drawing.info,
    [`org.example.other:${drawing.key}`]: {},
  });
  expect(target.doc.getMap('plugin:$blobs').toJSON()).toEqual({
    [`${plugin}:${deck.key}`]: deck.info,
  });
  for (const [{ key, info }, text] of [
    [drawing, 'drawing'],
    [deck, 'deck'],
  ] as const) {
    const file = await target.blobSync.get(key);
    expect(await file?.text()).toBe(text);
    expect(file?.type).toBe(info.mime);
  }
  // Keys follow the new document and block. Values already there win.
  expect(existing.toJSON()).toEqual({
    order: ['mine'],
    [`${imported!.id}:${card}`]: { due: 3, from: `${imported!.id}:${card}` },
  });
});

test('workspace data stays out unless the user confirms it', async () => {
  const { collection, doc, drawing, deck } = await source();
  for (const [archive, asked] of [
    [await save(collection, doc), false],
    [await save(collection, doc, { workspaceData: true }), true],
  ] as const) {
    for (const answer of [undefined, () => false]) {
      const confirm = answer && vi.fn(answer);
      const target = importTarget();
      const [imported] = await ZipTransformer.importDocs(
        target,
        schema(),
        archive,
        undefined,
        confirm
      );
      if (confirm) {
        expect(confirm).toHaveBeenCalledTimes(asked ? 1 : 0);
      }
      expect(Object.keys(held(imported!))).toHaveLength(2);
      expect(await target.blobSync.get(drawing.key)).toBeTruthy();
      expect(await target.blobSync.get(deck.key)).toBeFalsy();
      expect(saveWorkspaceData(target.doc)).toBeUndefined();
    }
  }
});

test('an archive cannot replace a file with other content', async () => {
  const { collection, doc, drawing } = await source();
  const archive = await save(collection, doc);
  await collection.blobSync.set(drawing.key, new Blob(['forged']));
  const forged = await save(collection, doc);
  expect(forged.size).not.toBe(archive.size);

  const target = importTarget();
  await ZipTransformer.importDocs(target, schema(), forged);
  expect(await target.blobSync.get(drawing.key)).toBeFalsy();
});

test('damaged workspace data is refused or cleaned', () => {
  const { doc } = workspace('target');
  const ids = new Map<string, string>();
  for (const data of [null, [], {}, { version: 2, plugins: {} }]) {
    expect(() => restoreWorkspaceData(doc, data, ids)).toThrow(
      'Unknown format'
    );
  }
  const data = JSON.parse(`{
    "version": 1,
    "plugins": {
      "${plugin}": { "__proto__": "kept" },
      "$blobs": { "${plugin}:x": {} },
      "Not valid": { "value": 1 },
      "org.example.other": ["not", "a", "map"]
    },
    "files": { "${plugin}:key": { "size": "big" }, "$x:key": {}, "key": {} }
  }`);
  expect(restoreWorkspaceData(doc, data, ids)).toEqual([
    { id: 'key', type: undefined },
  ]);
  expect(
    Object.fromEntries(
      [...doc.share.keys()]
        .filter(name => name.startsWith('plugin:'))
        .map(name => [name, [...doc.getMap(name)]])
    )
  ).toEqual({
    [`plugin:${plugin}`]: [['__proto__', 'kept']],
    'plugin:$blobs': [[`${plugin}:key`, {}]],
  });
});
