import 'fake-indexeddb/auto';

import { afterEach, expect, test, vi } from 'vitest';

import { BlobFrontend } from '../frontend/blob';
import { IndexedDBBlobStorage, IndexedDBBlobSyncStorage } from '../impls/idb';
import { OverSizeError } from '../storage';
import { DummyBlobStorage } from '../storage/dummy/blob';
import { BlobSyncImpl } from '../sync/blob';

afterEach(() => {
  vi.restoreAllMocks();
});

async function open(id: string) {
  const storage = new IndexedDBBlobStorage({
    id,
    flavour: 'local',
    type: 'workspace',
  });
  storage.connection.connect();
  await storage.connection.waitForConnected();
  return storage;
}

// Every request succeeds, and the browser then fails to commit. This is how
// it reports a disk that fills while it writes the collected changes.
function failCommit(method: 'put' | 'delete', calls: number) {
  const original = IDBObjectStore.prototype[method];
  let count = 0;
  vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof original>
  ) {
    const request = (original as (...args: unknown[]) => IDBRequest).apply(
      this,
      args
    );
    count++;
    if (count === calls) {
      const { transaction } = this;
      request.addEventListener('success', () => {
        // fake-indexeddb's own way to end a transaction with an error.
        queueMicrotask(() =>
          (transaction as unknown as { _abort(name: string): void })._abort(
            'QuotaExceededError'
          )
        );
      });
    }
    return request;
  } as never);
}

const blob = {
  key: 'drawing',
  data: new Uint8Array([1, 2, 3]),
  mime: 'image/png',
};

test('storing a file fails when the disk fills at commit', async () => {
  const storage = await open('set');
  failCommit('put', 2);
  await expect(storage.set(blob)).rejects.toMatchObject({
    name: 'QuotaExceededError',
  });
  vi.restoreAllMocks();
  expect(await storage.get(blob.key)).toBeNull();
  expect(await storage.list()).toEqual([]);

  await storage.set(blob);
  expect((await storage.get(blob.key))?.data).toEqual(blob.data);
});

test('deleting a file fails when the change is not committed', async () => {
  const storage = await open('delete');
  await storage.set(blob);
  failCommit('delete', 2);
  await expect(storage.delete(blob.key, true)).rejects.toThrow();
  vi.restoreAllMocks();
  failCommit('put', 1);
  await expect(storage.delete(blob.key, false)).rejects.toThrow();
  vi.restoreAllMocks();
  expect((await storage.get(blob.key))?.data).toEqual(blob.data);

  await storage.delete(blob.key, false);
  expect(await storage.get(blob.key)).toBeNull();
  failCommit('delete', 1);
  await expect(storage.release()).rejects.toThrow();
});

test('storing resolves before the upload, which can still fail', async () => {
  const options = {
    id: 'upload',
    flavour: 'cloud',
    type: 'workspace',
  } as const;
  const local = await open(options.id);
  const receipts = new IndexedDBBlobSyncStorage(options);
  receipts.connection.connect();
  await receipts.connection.waitForConnected();
  const refused = Promise.withResolvers<void>();
  const remote = Object.assign(new DummyBlobStorage(), {
    isReadonly: false,
    set: vi.fn(() => refused.promise),
  });
  const sync = new BlobSyncImpl({ local, remotes: { remote } }, receipts);
  const frontend = new BlobFrontend(local, sync);

  await frontend.set(blob);
  expect((await local.get(blob.key))?.data).toEqual(blob.data);
  await vi.waitFor(() => expect(remote.set).toHaveBeenCalledOnce());
  const waiting = frontend.upload(blob.key);
  refused.reject(new OverSizeError('1 MB'));
  await expect(waiting).rejects.toThrow('File size exceeds');

  // Without a server there is nothing to wait for, and that is no failure.
  const offline = new BlobSyncImpl({ local, remotes: {} }, receipts);
  expect(await new BlobFrontend(local, offline).upload(blob.key)).toBe(true);
});

test('a forced upload restores a file that the server has deleted', async () => {
  const options = {
    id: 'restore',
    flavour: 'cloud',
    type: 'workspace',
  } as const;
  const local = await open(options.id);
  const receipts = new IndexedDBBlobSyncStorage(options);
  receipts.connection.connect();
  await receipts.connection.waitForConnected();
  const server = new Set<string>();
  const remote = Object.assign(new DummyBlobStorage(), {
    isReadonly: false,
    set: vi.fn(async ({ key }: typeof blob) => void server.add(key)),
  });
  const sync = new BlobSyncImpl({ local, remotes: { remote } }, receipts);
  const frontend = new BlobFrontend(local, sync);
  await frontend.set(blob);
  await vi.waitFor(async () =>
    expect(await receipts.getBlobUploadedAt('remote', blob.key)).toBeTruthy()
  );
  expect(remote.set).toHaveBeenCalledOnce();

  server.clear();
  // Images ask often. This device's receipt is enough for them.
  expect(await frontend.upload(blob.key)).toBe(true);
  expect(remote.set).toHaveBeenCalledOnce();
  expect(await frontend.upload(blob.key, true)).toBe(true);
  expect([...server]).toEqual([blob.key]);
});
