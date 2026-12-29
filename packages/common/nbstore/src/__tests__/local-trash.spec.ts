import 'fake-indexeddb/auto';

import { openDB } from 'idb';
import { expect, test } from 'vitest';
import {
  applyUpdate,
  Array as YArray,
  Doc,
  encodeStateAsUpdate,
  Map as YMap,
} from 'yjs';

import { IndexedDBDocStorage } from '../impls/idb';
import { type DocStorageSchema, migrator } from '../impls/idb/schema';
import type { LocalTrashReview } from '../storage';
import { deleteLocalTrash } from '../worker/local-trash';

let count = 0;
async function setup({ duplicate = false, alias = false } = {}) {
  const workspaceId = 'local-trash-' + count++;
  const storage = new IndexedDBDocStorage({
    id: workspaceId,
    type: 'workspace',
    flavour: 'local',
  });
  storage.connection.connect();
  await storage.connection.waitForConnected();
  const root = new Doc({ guid: workspaceId });
  const pages = new YArray();
  const page = () =>
    new YMap<unknown>([
      ['title', 'حذف'],
      ['id', 'note'],
      ['trash', true],
      ['trashDate', 42],
    ]);
  pages.insert(0, [
    page(),
    { id: 'another', title: 'Unrelated' },
    ...(duplicate ? [page()] : []),
  ]);
  root.getMap('meta').set('pages', pages);
  if (alias) root.getMap('spaces').set('note', new Doc({ guid: 'other' }));
  const body = new Doc({ guid: 'note' });
  body.getText('text').insert(0, 'draft');
  const save = (doc: Doc) =>
    storage.pushDocUpdate({ docId: doc.guid, bin: encodeStateAsUpdate(doc) });
  const review: LocalTrashReview = {
    kind: 'delete_local_trash',
    docId: body.guid,
    workspaceId,
    trashedAt: 42,
    title: 'حذف',
    updatedAt: (await save(body)).timestamp.getTime(),
    rootUpdatedAt: (await save(root)).timestamp.getTime(),
  };
  return {
    storage,
    root,
    body,
    save,
    review,
    remove: (change: Partial<LocalTrashReview> = {}) =>
      deleteLocalTrash(storage, body.guid, { ...review, ...change }),
    async list() {
      const read = new Doc();
      const record = await storage.getDoc(workspaceId);
      applyUpdate(read, record!.bin);
      const items = (
        read.getMap('meta').get('pages') as YArray<unknown>
      ).toJSON();
      read.destroy();
      return items;
    },
    close() {
      root.destroy();
      body.destroy();
      storage.connection.disconnect();
    },
  };
}

test('device review unlinks only the matching Trash entry and cannot be replayed', async () => {
  const { remove, list, storage, close } = await setup();
  try {
    await expect(remove({ title: 'elsewhere' })).resolves.toMatchObject({
      stale: true,
    });
    await expect(remove({ trashedAt: 44 })).resolves.toMatchObject({
      stale: true,
    });
    await expect(remove({ workspaceId: 'other' })).rejects.toThrow(
      'Unsupported'
    );
    await expect(remove({ docId: 'other' })).rejects.toThrow('Unsupported');
    expect(await list()).toHaveLength(2);
    const results = await Promise.all([remove(), remove()]);
    expect(results.filter(result => result.stale)).toHaveLength(1);
    expect(results.filter(result => result.deletedDocIds)).toHaveLength(1);
    await expect(remove()).resolves.toMatchObject({ stale: true });
    expect(await storage.getDoc('note')).toBeNull();
    expect(await storage.getDocTimestamp('note')).toBeNull();
    expect(await list()).toEqual([{ id: 'another', title: 'Unrelated' }]);
  } finally {
    close();
  }
});

test.each(['list', 'body'])(
  'a concurrent %s write during the final commit is preserved',
  async target => {
    const { remove, storage, save, root, body, list, close } = await setup();
    try {
      const commit = storage.deleteLocalTrash.bind(storage);
      storage.deleteLocalTrash = async (review, delta) => {
        const doc = target === 'list' ? root : body;
        doc.getMap('edit').set('key', 'another client');
        await save(doc);
        return commit(review, delta);
      };
      await expect(remove()).resolves.toMatchObject({ stale: true });
      expect(await list()).toHaveLength(2);
      expect(await storage.getDoc('note')).not.toBeNull();
      const saved = await storage.getDoc(
        target === 'list' ? root.guid : body.guid
      );
      const updated = new Doc();
      applyUpdate(updated, saved!.bin);
      expect(updated.getMap('edit').get('key')).toBe('another client');
      updated.destroy();
    } finally {
      close();
    }
  }
);

test.each(['alias', 'duplicate'])(
  'a legacy %s is never guessed',
  async mode => {
    const { remove, list, storage, close } = await setup({ [mode]: true });
    try {
      await expect(remove()).resolves.toMatchObject({ stale: true });
      expect((await list()).length).toBeGreaterThan(1);
      expect(await storage.getDoc('note')).not.toBeNull();
    } finally {
      close();
    }
  }
);

test('upgrading a v3 store preserves existing note contents and adds an empty deletion log', async () => {
  const name = 'local:workspace:old-notes';
  const db = await openDB<DocStorageSchema>(name, 3, {
    upgrade: migrator.migrate,
  });
  expect(db.objectStoreNames.contains('localDeletions')).toBe(false);
  const old = new Doc();
  old.getText('text').insert(0, 'متن قدیمی');
  const timestamp = new Date(500);
  await db.put('snapshots', {
    docId: 'keep',
    createdAt: timestamp,
    updatedAt: timestamp,
    bin: encodeStateAsUpdate(old),
  });
  await db.put('clocks', { docId: 'keep', timestamp });
  old.destroy();
  db.close();

  // An interrupted upgrade rolls its schema changes back with the data.
  await expect(
    openDB<DocStorageSchema>(name, migrator.version, {
      upgrade(database, from, to, transaction, event) {
        migrator.migrate(database, from, to, transaction, event);
        void transaction.done.catch(() => {});
        transaction.abort();
        // Close the failed connection explicitly for fake-indexeddb.
        database.close();
      },
    })
  ).rejects.toMatchObject({ name: 'AbortError' });
  const prior = await openDB<DocStorageSchema>(name, 3);
  expect(prior.objectStoreNames.contains('localDeletions')).toBe(false);
  expect(
    (await prior.get('snapshots', 'keep'))?.bin.byteLength
  ).toBeGreaterThan(0);
  prior.close();

  const storage = new IndexedDBDocStorage({
    id: 'old-notes',
    type: 'workspace',
    flavour: 'local',
  });
  storage.connection.connect();
  await storage.connection.waitForConnected();
  try {
    const read = new Doc();
    applyUpdate(read, (await storage.getDoc('keep'))!.bin);
    expect(read.getText('text').toString()).toBe('متن قدیمی');
    expect(await storage.db.count('localDeletions')).toBe(0);
    read.getText('text').insert(0, 'تازه ');
    await storage.pushDocUpdate({
      docId: 'keep',
      bin: encodeStateAsUpdate(read),
    });
    expect(
      (await storage.getDocTimestamp('keep'))!.timestamp.getTime()
    ).toBeGreaterThan(500);
    read.destroy();
  } finally {
    storage.connection.disconnect();
  }

  // A v3 app must not replace a newer data store with an empty workspace.
  await expect(openDB(name, 3)).rejects.toMatchObject({ name: 'VersionError' });
  const current = new IndexedDBDocStorage({
    id: 'old-notes',
    type: 'workspace',
    flavour: 'local',
  });
  current.connection.connect();
  await current.connection.waitForConnected();
  const reopened = new Doc();
  try {
    applyUpdate(reopened, (await current.getDoc('keep'))!.bin);
    expect(reopened.getText('text').toString()).toBe('تازه متن قدیمی');
  } finally {
    reopened.destroy();
    current.connection.disconnect();
  }
});
