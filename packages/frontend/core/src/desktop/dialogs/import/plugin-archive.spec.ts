/** @vitest-environment happy-dom */

import 'fake-indexeddb/auto';

import { getStoreManager } from '@affine/core/blocksuite/manager/store';
import { askWorkspaceData } from '@affine/core/components/hooks/affine/workspace-data-prompt';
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
import {
  createAssetsArchive,
  Unzip,
  ZipTransformer,
} from '@blocksuite/affine/widgets/linked-doc';
import { sha } from '@blocksuite/global/utils';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';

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
// Names of holds end with the device that wrote them: "<plugin>$<entry>:<key>".
const plain = (holds: Y.Map<unknown>) =>
  [...holds].map(([name, info]) => [name.replace(/\$[^:]*/, ''), info]);
const holdsIn = (holds: Y.Map<unknown>) => Object.fromEntries(plain(holds));
const held = (doc: Store) =>
  holdsIn(doc.spaceDoc.getMap(`ext:$blobs:${cardOf(doc)}`));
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
  expect(holdsIn(target.doc.getMap('plugin:$blobs'))).toEqual({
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

// A copy of an archive with some of its files replaced or added.
async function altered(
  archive: Blob,
  change: (path: string) => string | undefined,
  added: Record<string, string> = {}
) {
  const unzip = new Unzip();
  await unzip.load(archive);
  const zip = await createAssetsArchive(new Map(), []);
  for (const { path, content } of unzip) {
    await zip.file(path, change(path) ?? content);
  }
  for (const [path, content] of Object.entries(added)) {
    await zip.file(path, content);
  }
  return zip.generate();
}

test('pages have their files before the user answers the question', async () => {
  const { collection, doc, drawing, deck } = await source();
  const archive = await save(collection, doc, { workspaceData: true });
  const target = importTarget();
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<boolean>();
  const importing = ZipTransformer.importDocs(
    target,
    schema(),
    archive,
    undefined,
    () => {
      asked.resolve();
      return answer.promise;
    }
  );
  await asked.promise;
  expect(target.docs.size).toBe(1);
  const file = await target.blobSync.get(drawing.key);
  expect(await file?.text()).toBe('drawing');
  expect(file?.type).toBe(drawing.info.mime);
  answer.resolve(true);
  await importing;
  expect(await target.blobSync.get(deck.key)).toBeTruthy();
});

test('unusable workspace data does not fail the import', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { collection, doc, drawing, deck } = await source();
  const archive = await save(collection, doc, { workspaceData: true });
  for (const [data, questions] of [
    ['{"version":2,"plugins":{}}', 1],
    ['{"version":1,"plu', 0],
  ] as const) {
    const damaged = await altered(archive, path =>
      path === 'workspace/plugins.json' ? data : undefined
    );
    const target = importTarget();
    const skipped = vi.fn();
    const confirm = vi.fn(() => true);
    const [imported] = await ZipTransformer.importDocs(
      target,
      schema(),
      damaged,
      skipped,
      confirm
    );
    expect(Object.keys(held(imported!))).toHaveLength(2);
    expect(await target.blobSync.get(drawing.key)).toBeTruthy();
    expect(await target.blobSync.get(deck.key)).toBeFalsy();
    expect(skipped).toHaveBeenCalledExactlyOnceWith([], 0, true);
    expect(confirm).toHaveBeenCalledTimes(questions);
  }
});

test('an archive with a damaged page leaves nothing behind', async () => {
  const { collection, doc } = await source();
  const archive = await altered(await save(collection, doc), () => undefined, {
    'Broken.snapshot.json': '{"type":"page","meta":',
  });
  const target = importTarget();
  await expect(
    ZipTransformer.importDocs(target, schema(), archive)
  ).rejects.toThrow(SyntaxError);
  expect(target.docs.size).toBe(0);
});

test('a file keeps its type when no reference knows it', async () => {
  const { collection, doc, card, drawing } = await source();
  doc.spaceDoc.getMap(`ext:$blobs:${card}`).set(`${plugin}:${drawing.key}`, {});
  const archive = await save(collection, doc);
  const target = importTarget();
  await ZipTransformer.importDocs(target, schema(), archive);
  expect((await target.blobSync.get(drawing.key))?.type).toBe(
    'application/x-drawing'
  );

  // Damaged types are no reason to lose the page or the file.
  vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const types of ['{', 'null', '[1]', `{"${drawing.key}":1}`]) {
    const other = importTarget();
    await ZipTransformer.importDocs(
      other,
      schema(),
      await altered(archive, path =>
        path === 'asset-types.json' ? types : undefined
      )
    );
    expect(await (await other.blobSync.get(drawing.key))?.text()).toBe(
      'drawing'
    );
  }
});

test('workspace values follow new IDs next to any character', () => {
  const page = 'fCCtLIhWwj';
  const block = 't_eGDmpdX-';
  const long = `${page}-longer`;
  const ids = new Map([
    [page, 'Zh_jrLZFBR'],
    [block, 'Srl0z4wFvT'],
    [long, 'LONG_ID_00'],
    ['short', 'never'],
  ]);
  const { doc } = workspace('target');
  const keys = ['-', '_', ':', '/', '', ' '].map(
    mark => `k${mark}${page}${mark}${block}${mark}${block}`
  );
  const values = Object.fromEntries(keys.map(key => [key, [key]]));
  restoreWorkspaceData(
    doc,
    {
      version: 1,
      plugins: {
        [plugin]: { ...values, [long]: `${long} ${page}`, short: 'short' },
      },
    },
    ids
  );
  const renamed = keys.map(key =>
    key.replaceAll(page, 'Zh_jrLZFBR').replaceAll(block, 'Srl0z4wFvT')
  );
  expect(doc.getMap(`plugin:${plugin}`).toJSON()).toEqual({
    ...Object.fromEntries(renamed.map(key => [key, [key]])),
    LONG_ID_00: 'LONG_ID_00 Zh_jrLZFBR',
    short: 'short',
  });
});

test('cancelling the import answers a question that nobody can see', async () => {
  const controller = new AbortController();
  // Another dialog took the place of this one, so no callback ever runs.
  const asked = askWorkspaceData(
    () => {},
    'import',
    new Proxy({}, { get: () => () => '' }) as never,
    controller.signal
  );
  controller.abort();
  expect(await asked).toBe(false);
});

test('cancelling before the question means no', async () => {
  const controller = new AbortController();
  const { collection, doc, deck } = await source();
  const archive = await save(collection, doc, { workspaceData: true });
  const target = importTarget();
  const open = vi.fn();
  // Nothing stops the pages, so the import still gets to its question.
  controller.abort();
  const [imported] = await ZipTransformer.importDocs(
    target,
    schema(),
    archive,
    undefined,
    () =>
      askWorkspaceData(
        open,
        'import',
        new Proxy({}, { get: () => () => '' }) as never,
        controller.signal
      )
  );
  expect(open).not.toHaveBeenCalled();
  expect(imported).toBeTruthy();
  expect(await target.blobSync.get(deck.key)).toBeFalsy();
  expect(saveWorkspaceData(target.doc)).toBeUndefined();
});

test('an archive cannot change what the workspace knows about its files', async () => {
  const { collection, doc, deck } = await source();
  const archive = await save(collection, doc, { workspaceData: true });
  const forged = await altered(archive, path =>
    path === 'workspace/plugins.json'
      ? JSON.stringify({
          version: 1,
          plugins: {},
          files: {
            [`${plugin}:${deck.key}`]: { size: 1, mime: 'text/html' },
            // Another plugin that holds the same file, also here.
            [`org.example.other:${deck.key}`]: { size: 2, mime: 'text/css' },
          },
        })
      : undefined
  );
  const name = `${plugin}:${deck.key}`;
  for (const [current, restored] of [
    [deck.info, deck.info],
    // What is still unknown here may come from the archive.
    [{ mime: 'application/x-deck' }, { size: 1, mime: 'application/x-deck' }],
  ]) {
    const target = importTarget();
    await target.blobSync.set(
      deck.key,
      new Blob(['deck'], { type: 'application/x-deck' })
    );
    const holds = target.doc.getMap('plugin:$blobs');
    holds.set(name, current);
    holds.set(`org.example.other:${deck.key}`, deck.info);
    await ZipTransformer.importDocs(
      target,
      schema(),
      forged,
      undefined,
      () => true
    );
    expect(holdsIn(holds)).toEqual({
      [name]: restored,
      [`org.example.other:${deck.key}`]: deck.info,
    });
    expect((await target.blobSync.get(deck.key))?.type).toBe(
      'application/x-deck'
    );
  }
});

test('an import keeps files that another device is releasing', () => {
  const { doc } = workspace('target');
  const name = `${plugin}:key`;
  const info = { size: 7, mime: 'image/png' };
  doc.getMap('plugin:$blobs').set(name, info);
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  peer.getMap('plugin:$blobs').delete(name);
  restoreWorkspaceData(
    doc,
    { version: 1, plugins: {}, files: { [name]: { size: 1 } } },
    new Map()
  );
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));
  expect(holdsIn(doc.getMap('plugin:$blobs'))).toEqual({ [name]: info });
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
        .map(name => [name, plain(doc.getMap(name))])
    )
  ).toEqual({
    [`plugin:${plugin}`]: [['__proto__', 'kept']],
    'plugin:$blobs': [[`${plugin}:key`, {}]],
  });
});
