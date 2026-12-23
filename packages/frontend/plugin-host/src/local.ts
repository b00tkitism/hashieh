import { PluginError, storageError } from './errors';
import { copy, type Json } from './json';
import { assertSynchronous, invoke } from './lifetime';
import type { WorkspaceBinding } from './workspace';

type Value = Json | ArrayBuffer;
type Snapshot = { revision: string; value: Value };
type Item = Snapshot & { history: Snapshot[] };
type Change = { key: string; expected?: string | null } & (
  | { value: Value }
  | { delete: true }
);
type Options = {
  version?: number;
  history?: number;
  migrate?: (key: string, value: Value, previousVersion: number) => Value;
};

const databases = 'affine-plugin-local:';

export const database = (account: string, id: string) =>
  databases + JSON.stringify([account, id]);

export type RecordKey = [workspace: string, collection: string, key: string];

/**
 * Where a record from before accounts were separated waits if its collection
 * has another format version by now. Arrays sort after every string, so no
 * plugin sees these keys.
 */
export const claimedKey = (
  [workspace, collection, key]: RecordKey,
  version: number
) => [workspace, collection, [version, key]];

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

function detached(value: Value) {
  assertSynchronous(value, 'Migration');
  if (value === undefined) {
    throw new PluginError('invalid', 'A value is required');
  }
  if (value instanceof ArrayBuffer) {
    try {
      return value.slice(0);
    } catch (cause) {
      throw new PluginError('invalid', 'The ArrayBuffer was transferred', {
        cause,
      });
    }
  }
  return typeof value === 'string' ? value : copy(value);
}

// Use a single database per installation. A transaction spans metadata and
// data. Connections close immediately after starting a transaction so another
// tab can uninstall without waiting for a long-lived plugin handle.
export function localStorageAPI(
  account: () => string,
  id: string,
  binding: WorkspaceBinding,
  check: (capability: string) => void,
  plugin: AbortSignal,
  checkInstallation: () => void
) {
  function collection(name: string, options: Options = {}) {
    check('storage');
    const { version = 1, history = 0, migrate } = options;
    if (
      !name ||
      typeof name !== 'string' ||
      name.length > 512 ||
      !Number.isSafeInteger(version) ||
      version < 1 ||
      !Number.isInteger(history) ||
      history < 0 ||
      history > 20
    ) {
      throw new PluginError('invalid', 'Invalid collection options');
    }
    const prefix = [binding.require().id, name];
    // A handle stays with the account that opened it.
    const dbName = database(account(), id);
    const session = binding.session;
    const guard = () => {
      check('storage');
      session.throwIfAborted();
    };
    const keyOf = (key: string) => {
      if (typeof key !== 'string' || key.length > 2048) {
        throw new PluginError('invalid', 'Invalid local key');
      }
      return [...prefix, key];
    };
    const range = IDBKeyRange.bound(prefix, [...prefix, []], true, true);
    /** Bring in the records that claimedKey() set aside, newest format first. */
    async function adopt(store: IDBObjectStore, validate: () => void) {
      const claimed = await read(
        store.getAllKeys(
          IDBKeyRange.bound([...prefix, []], [...prefix, [[]]], true, true)
        )
      );
      for (const saved of claimed.reverse()) {
        const [from, key] = (saved as [string, string, [number, string]])[2];
        const target = [...prefix, key];
        if (
          from > version ||
          (from < version && !migrate) ||
          (await read(store.getKey(target))) !== undefined
        ) {
          continue;
        }
        let item: Item = await read(store.get(saved));
        validate();
        if (from < version && migrate) {
          try {
            item = {
              value: detached(migrate(key, item.value, from)),
              revision: crypto.randomUUID(),
              history: [],
            };
          } catch (error) {
            // The account's own records must stay usable. A later version of
            // the plugin may be able to convert this one.
            console.warn('Could not migrate older plugin data', error);
            continue;
          }
          validate();
        }
        store.put(item, target);
        store.delete(saved);
      }
    }
    async function run<T>(
      mode: IDBTransactionMode,
      fn: (store: IDBObjectStore) => Promise<T>,
      initialize = false,
      accepted = false
    ): Promise<T> {
      // A write-only journal accepts a detached batch synchronously. Finish
      // that batch in its original database even if the workspace closes.
      // No read result or migration callback is exposed after teardown.
      const validate = accepted ? checkInstallation : guard;
      validate();
      if (!accepted && pending.has(dbName)) {
        await pending.get(dbName);
        validate();
      }
      const db = await open(dbName);
      let tx: IDBTransaction;
      try {
        validate();
        tx = db.transaction(
          'local',
          mode,
          accepted ? { durability: 'strict' } : undefined
        );
      } finally {
        db.close();
      }
      // Only IDB requests may be awaited inside this transaction.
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
        const store = tx.objectStore('local');
        const current: number | undefined = await read(store.get(prefix));
        validate();
        if (current !== version) {
          if (
            !initialize ||
            (current !== undefined && (current > version || !migrate))
          ) {
            throw new PluginError(
              'version',
              'Collection version changed; migration required'
            );
          }
          if (current !== undefined && migrate) {
            for (const key of await read(store.getAllKeys(range))) {
              const item: Item = await read(store.get(key));
              // The workspace can close while IndexedDB is reading this key.
              guard();
              const value = detached(
                migrate((key as string[])[2], item.value, current)
              );
              guard();
              store.put(
                { value, revision: crypto.randomUUID(), history: [] },
                key
              );
            }
          }
          store.put(version, prefix);
        }
        if (initialize) {
          await adopt(store, validate);
        }
        const result = await fn(store);
        validate();
        await done;
        validate();
        return result;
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
    async function commit(changes: Change[], accepted = false) {
      if (!accepted) {
        guard();
      }
      const batch = changes.map(change => {
        const key = keyOf(change.key);
        if (
          'value' in change === 'delete' in change ||
          ('delete' in change && change.delete !== true)
        ) {
          throw new PluginError('invalid', 'Specify a value or delete');
        }
        return {
          key,
          expected: change.expected,
          value: 'value' in change ? detached(change.value) : undefined,
        };
      });
      if (new Set(batch.map(item => item.key[2])).size !== batch.length) {
        throw new PluginError('invalid', 'Duplicate local key');
      }
      const write = () =>
        run(
          'readwrite',
          async store => {
            const results: (string | null)[] = [];
            for (const { key, expected, value } of batch) {
              const old: Item | undefined =
                history || expected !== undefined
                  ? await read(store.get(key))
                  : undefined;
              if (
                expected !== undefined &&
                (old?.revision ?? null) !== expected
              ) {
                throw new PluginError(
                  'conflict',
                  `Revision conflict: ${key[2]}`
                );
              }
              if (value === undefined) {
                store.delete(key);
                results.push(null);
              } else {
                const previous =
                  old && history
                    ? [
                        { revision: old.revision, value: old.value },
                        ...old.history,
                      ].slice(0, history)
                    : [];
                const revision = crypto.randomUUID();
                store.put({ revision, value, history: previous }, key);
                results.push(revision);
              }
            }
            return results;
          },
          accepted,
          accepted
        );
      return accepted ? enqueue(dbName, write) : write();
    }
    return {
      initialize: () => run('readwrite', async () => {}, true),
      journal: (changes: Change[]) => commit(changes, true),
      store: {
        keys: () =>
          run('readonly', async store => {
            const keys = await read(store.getAllKeys(range));
            return keys.map(key => (key as string[])[2]);
          }),
        get: (key: string) =>
          run('readonly', async store => {
            const item: Item | undefined = await read(store.get(keyOf(key)));
            return item && { revision: item.revision, value: item.value };
          }),
        history: (key: string) =>
          run('readonly', async store => {
            const item: Item | undefined = await read(store.get(keyOf(key)));
            return item?.history ?? [];
          }),
        commit: (changes: Change[]) => commit(changes),
      },
    };
  }
  return {
    async estimate() {
      check('storage');
      const { usage, quota } = await navigator.storage.estimate();
      check('storage');
      return { usage, quota };
    },
    async open(name: string, options?: Options) {
      const { initialize, store } = collection(name, options);
      await initialize();
      return store;
    },
    writer(name: string, onClose: () => Change[] | undefined) {
      const { journal } = collection(name);
      const session = binding.session;
      let closed = false;
      const close = () => {
        if (closed) {
          return;
        }
        closed = true;
        session.removeEventListener('abort', close);
        plugin.removeEventListener('abort', close);
        invoke(() => {
          const batch = onClose();
          assertSynchronous(batch, 'Final snapshot');
          if (batch?.length) {
            return journal(batch);
          }
          return undefined;
        }, 'Could not save final local snapshot');
      };
      session.addEventListener('abort', close);
      plugin.addEventListener('abort', close);
      return {
        async commit(changes: Change[]) {
          if (closed) {
            throw new PluginError('closed', 'Local writer closed');
          }
          check('storage');
          session.throwIfAborted();
          await journal(changes);
        },
        dispose: close,
      };
    },
  };
}
