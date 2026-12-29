import { PluginError, storageError } from './errors';

const databases = 'affine-plugin-local:';

/** One database holds everything that a plugin stores for one account. */
export const database = (account: string, id: string) =>
  databases + JSON.stringify([account, id]);

/** The account and plugin of a database with this name. */
export const databaseParts = (name: string): [string, string] =>
  JSON.parse(name.slice(databases.length));

export type RecordKey = [workspace: string, collection: string, key: string];

/** Every account and plugin with local collections on this device. */
export async function listDatabases() {
  // Older WebKit cannot list databases.
  const list = await indexedDB.databases?.();
  return (list ?? []).flatMap(({ name }) => {
    if (!name?.startsWith(databases)) {
      return [];
    }
    const [account, id] = databaseParts(name);
    return [{ account, id }];
  });
}

/** Private, non-collection keys for remembered read-only directories. */
export const folderKeys = (generation: string) =>
  'host:directory:' + generation + ':';

/** Once a grant is withdrawn it cannot be used even if storage is offline.
 * Also release the obsolete handles where database enumeration is supported.
 * Never erase anything selected again under a fresh grant. */
export async function eraseFolders(plugin: string, generation: string) {
  await eraseNamespace(plugin, folderKeys(generation));
}

export const recordDraftKeys = (generation: string) =>
  'host:record-drafts:' + generation + ':';

export async function eraseRecordDrafts(plugin: string, generation: string) {
  await eraseNamespace(plugin, recordDraftKeys(generation));
}

async function eraseNamespace(plugin: string, prefix: string) {
  if (typeof indexedDB === 'undefined') return;
  const keys = IDBKeyRange.bound(
    prefix,
    prefix.slice(0, -1) + ';',
    false,
    true
  );
  const targets = (await listDatabases()).filter(({ id }) => id === plugin);
  await Promise.all(
    targets.map(({ account }) => {
      const name = database(account, plugin);
      return enqueue(name, async () => {
        // An uninstall ahead of this cleanup may have dropped the entire DB.
        if (
          !(await listDatabases()).some(
            item => item.id === plugin && item.account === account
          )
        )
          return;
        await transact(name, 'readwrite', store => read(store.delete(keys)), {
          strict: true,
        });
      });
    })
  );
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
    /**
     * Write without waiting for anything first. False if that failed. If one
     * request fails, the others can stay when the page has ended.
     */
    async writeNow(
      write: (store: IDBObjectStore) => void,
      interrupt: () => void
    ) {
      if (!db) {
        return false;
      }
      // WebKit forgets a transaction that waits for another when the page ends.
      // The interrupted one is repeated if the page goes on.
      interrupt();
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
 * It is also undefined after a call of the function that `started` receives,
 * unless that came too late to stop the transaction.
 * A rejection always means that nothing was written.
 */
export async function transact<T>(
  name: string,
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => Promise<T>,
  {
    strict = false,
    ready = () => true,
    started,
  }: {
    strict?: boolean;
    ready?: () => boolean;
    started?: (interrupt: () => void) => void;
  } = {}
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
  let isInterrupted = false;
  started?.(() => {
    try {
      tx.abort();
      isInterrupted = true;
    } catch {
      // It is already being committed.
    }
  });
  try {
    const value = await work(tx.objectStore('local'));
    await done;
    return { value };
  } catch (error) {
    if (isInterrupted) {
      await done.catch(() => undefined);
      return undefined;
    }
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

type Work<T> = (store: IDBObjectStore) => Promise<T>;
export type Inside = <T>(name: string, work: Work<T>) => Promise<T>;

/** Other windows wait this long at most. */
const holdLimitMs = 30_000;

/**
 * Work in several databases as if they were one. Nobody else can read or write
 * these from the first access until everything is saved, and nothing is saved
 * if `run` rejects. As in transact(), `work` may only await its requests.
 */
export async function hold(
  names: Iterable<string>,
  run: (inside: Inside) => Promise<void>
) {
  type Held = { jobs: Work<unknown>[]; done: Promise<unknown> };
  const held = new Map<string, Held>();
  const deadline = Date.now() + holdLimitMs;
  let hasEnded = false;
  let failure: { error: unknown } | undefined;

  function start(name: string): Held {
    const jobs: Work<unknown>[] = [];
    const work: Work<void> = async store => {
      while (jobs.length || !hasEnded) {
        const job = jobs.shift();
        // A transaction without requests ends by itself.
        await (job ? job(store) : read(store.getKey([''])));
        if (Date.now() > deadline) {
          throw new PluginError('timeout', 'Local storage is busy');
        }
      }
      if (failure) {
        throw failure.error;
      }
    };
    return { jobs, done: transact(name, 'readwrite', work, { strict: true }) };
  }

  const inside: Inside = (name, work) => {
    const { jobs, done } = held.get(name) ?? start(name);
    held.set(name, { jobs, done });
    return new Promise((resolve, reject) => {
      jobs.push(store => work(store).then(resolve, reject));
      done.catch(reject);
    });
  };

  try {
    // Always in the same order, so that two windows cannot wait for each other.
    for (const name of [...new Set(names)].sort()) {
      await inside(name, async store => read(store.getKey([''])));
    }
    await run(inside);
  } catch (error) {
    failure = { error };
  }
  hasEnded = true;
  const ended = await Promise.allSettled([...held.values()].map(h => h.done));
  for (const result of ended) {
    if (result.status === 'rejected') {
      throw failure ? failure.error : result.reason;
    }
  }
  if (failure) {
    throw failure.error;
  }
}
