import { PluginError, storageError } from './errors';

const databases = 'affine-plugin-local:';

/** One database holds everything that a plugin stores for one account. */
export const database = (account: string, id: string) =>
  databases + JSON.stringify([account, id]);

export type RecordKey = [workspace: string, collection: string, key: string];

/** Every account and plugin with local collections on this device. */
export async function listDatabases() {
  // Older WebKit cannot list databases.
  const list = await indexedDB.databases?.();
  return (list ?? []).flatMap(({ name }) => {
    if (!name?.startsWith(databases)) {
      return [];
    }
    const [account, id]: string[] = JSON.parse(name.slice(databases.length));
    return [{ account, id }];
  });
}

// A database's first open can still be upgrading when another open succeeds.
// Serialize accepted writes across handles. A reopen or uninstall waits for
// the last accepted snapshot; failures do not poison later attempts.
const pending = new Map<string, Promise<void>>();

/** Settles when the writes that were accepted for this database are done. */
export const acceptedWrites = (name: string) => pending.get(name);

export const allAcceptedWrites = () => Promise.all(pending.values());

export function enqueue<T>(name: string, write: () => Promise<T>) {
  const previous = pending.get(name);
  const result = previous ? previous.then(write) : write();
  const clear = () => {
    if (pending.get(name) === done) {
      pending.delete(name);
    }
  };
  const done = result.then(clear, clear);
  pending.set(name, done);
  return result;
}

/**
 * Delete a removed plugin's collections. A device-wide installation takes the
 * data of every account with it, so pass `everyone`.
 */
export async function dropLocal(
  account: string,
  id: string,
  revoke: () => Promise<void>,
  everyone = false
) {
  const name = database(account, id);
  await enqueue(name, async () => {
    // Let this window's accepted snapshots finish before revoking the old
    // installation. Other windows must see revocation before deletion starts.
    await revoke();
    await deleteDatabase(name);
  });
  if (everyone && typeof indexedDB !== 'undefined') {
    for (const other of await listDatabases()) {
      if (other.id === id) {
        const saved = database(other.account, id);
        await enqueue(saved, () => deleteDatabase(saved));
      }
    }
  }
}

async function deleteDatabase(name: string) {
  if (typeof indexedDB === 'undefined') {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve();
  });
}

export function open(name: string) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('local');
    request.onerror = () => reject(storageError(request.error));
    request.onsuccess = () => resolve(request.result);
  });
}

export function read<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

/**
 * An open connection for the last moments of a page, which are too short to
 * open one. It closes when someone deletes the database, as an uninstall does.
 */
export function keepOpen(name: string) {
  let db: IDBDatabase | undefined;
  let disposed = false;
  const close = () => {
    db?.close();
    db = undefined;
  };
  open(name).then(
    opened => {
      db = opened;
      db.onversionchange = close;
      db.onclose = close;
      if (disposed) {
        close();
      }
    },
    error => console.warn('Could not prepare local plugin storage', error)
  );
  return {
    name,
    /** Write without waiting for anything first. False if that failed. */
    async writeNow(write: (store: IDBObjectStore) => void) {
      if (!db) {
        return false;
      }
      const tx = db.transaction('local', 'readwrite', { durability: 'strict' });
      write(tx.objectStore('local'));
      const done = new Promise<boolean>(resolve => {
        tx.oncomplete = () => resolve(true);
        tx.onabort = () => resolve(false);
      });
      tx.commit?.();
      return done;
    },
    dispose() {
      disposed = true;
      close();
    },
  };
}

/**
 * Run one transaction. `work` may only await its requests. If `ready` returns
 * false once the database is open, nothing runs and the result is undefined.
 * A rejection always means that nothing was written.
 */
export async function transact<T>(
  name: string,
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => Promise<T>,
  {
    strict = false,
    ready = () => true,
  }: { strict?: boolean; ready?: () => boolean } = {}
): Promise<{ value: T } | undefined> {
  const db = await open(name);
  let tx: IDBTransaction;
  // Connections close as soon as the transaction starts, so another tab can
  // uninstall without waiting for a long-lived plugin handle.
  try {
    if (!ready()) {
      return undefined;
    }
    tx = db.transaction(
      'local',
      mode,
      strict ? { durability: 'strict' } : undefined
    );
  } finally {
    db.close();
  }
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () =>
      reject(
        // An AbortError here is the browser closing the database. To a
        // plugin that name means cancelled work.
        tx.error && tx.error.name !== 'AbortError'
          ? tx.error
          : new PluginError('unavailable', 'Local transaction aborted', {
              cause: tx.error ?? undefined,
            })
      );
  });
  try {
    const value = await work(tx.objectStore('local'));
    await done;
    return { value };
  } catch (error) {
    let failure = error;
    try {
      tx.abort();
    } catch {
      // The transaction already finished. If a failed write ended it,
      // later requests reported only the abort. Report the cause.
      await done.catch(cause => {
        failure = cause;
      });
    }
    await done.catch(() => undefined);
    throw storageError(failure);
  }
}
