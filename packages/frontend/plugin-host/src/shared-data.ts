import { catalogTransition } from './catalog-lock';
import { PluginError } from './errors';
import type { Json } from './json';
import { database, enqueue, listDatabases, open, read } from './local';

// Native clients used to keep the plugin data of every account in one place,
// the scope that now belongs to local workspaces. Nothing recorded whose data
// it was, so only the user can say. Until then it stays where it is.

type Values = Record<string, Json>;

export type SharedData = {
  account: string;
  /** Plugins with settings or device data from before the separation. */
  device: string[];
  /** Workspaces with local collections, by plugin. */
  records: Map<string, string[]>;
};

const remaining = 'extensions:local:shared-device';
const devicePattern = /^extensions:local:plugin:(.+):device$/;
const deviceKey = (account: string, id: string) =>
  `extensions:${account}:plugin:${id}:device`;
const choiceKey = (account: string) => `extensions:${account}:shared-data`;

/**
 * Note which device data predates the separation. The same place still serves
 * local workspaces, so this must run before plugins write there again.
 */
export function rememberSharedDevice() {
  if (localStorage.getItem(remaining) !== null) {
    return;
  }
  const ids: string[] = [];
  for (let index = 0; index < localStorage.length; index++) {
    const id = localStorage.key(index)?.match(devicePattern)?.[1];
    if (id && Object.keys(values(deviceKey('local', id))).length) {
      ids.push(id);
    }
  }
  try {
    localStorage.setItem(remaining, JSON.stringify(ids));
  } catch (error) {
    // Storage is full. Startup matters more; the next one tries again.
    console.warn(error);
  }
}

function parse(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}

function values(key: string): Values {
  const saved = parse(key);
  return isValues(saved) ? saved : {};
}

function isValues(value: unknown): value is Values {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sharedDevice() {
  const ids = parse(remaining);
  return Array.isArray(ids)
    ? ids.filter(
        (id): id is string =>
          typeof id === 'string' &&
          localStorage.getItem(deviceKey('local', id)) !== null
      )
    : [];
}

/** Find data that may belong to this account. `workspaces` are its own. */
export async function findSharedData(
  account: string,
  workspaces: readonly string[]
): Promise<SharedData | undefined> {
  const records = new Map<string, string[]>();
  for (const saved of await listDatabases()) {
    if (saved.account !== 'local') {
      continue;
    }
    const keys = await withStore(
      database('local', saved.id),
      'readonly',
      store => read(store.getAllKeys())
    );
    const found = new Set(keys.map(key => (key as string[])[0]));
    const own = workspaces.filter(id => found.has(id));
    if (own.length) {
      records.set(saved.id, own);
    }
  }
  const device = sharedDevice();
  return device.length || records.size
    ? { account, device, records }
    : undefined;
}

export function keepSharedDataSeparate(account: string) {
  localStorage.setItem(choiceKey(account), 'separate');
}

export function hasKeptSeparate(account: string) {
  return localStorage.getItem(choiceKey(account)) !== null;
}

/**
 * Give the data to the account the user confirmed. Every value is read back
 * before its original is deleted, and values the account already has are never
 * replaced. Returns how many values stayed behind because of that. A failed
 * move can be repeated.
 */
export async function moveSharedData({
  account,
  device,
  records,
}: SharedData): Promise<number> {
  let left = 0;
  // Removing a plugin takes the same lock, so its data cannot reappear.
  await catalogTransition(async () => {
    const shared = new Set(sharedDevice());
    for (const id of device) {
      // Another window may have moved it to another account.
      if (shared.delete(id)) {
        left += copyDevice(id, account);
        localStorage.setItem(remaining, JSON.stringify([...shared]));
      }
    }
    for (const [id, workspaces] of records) {
      const from = database('local', id);
      const to = database(account, id);
      left += await enqueue(from, () =>
        enqueue(to, () => moveRecords(from, to, workspaces))
      );
    }
  });
  return left;
}

// Local workspaces keep using the original, so this one is a copy.
function copyDevice(id: string, account: string) {
  const { settings, ...source } = values(deviceKey('local', id));
  const key = deviceKey(account, id);
  const { settings: ownSettings, ...target } = values(key);
  let left = 0;
  const merge = (from: Values, own: Values) => {
    left += Object.keys(from).filter(
      name => Object.hasOwn(own, name) && !same(from[name], own[name])
    ).length;
    return { ...from, ...own };
  };
  const merged: Values = merge(source, target);
  if (isValues(settings) || isValues(ownSettings)) {
    merged.settings = merge(
      isValues(settings) ? settings : {},
      isValues(ownSettings) ? ownSettings : {}
    );
  }
  localStorage.setItem(key, JSON.stringify(merged));
  if (!same(values(key), merged)) {
    throw new PluginError('unavailable', 'Plugin data could not be verified');
  }
  return left;
}

type Item = { revision: string };

async function moveRecords(from: string, to: string, workspaces: string[]) {
  let left = 0;
  const saved = await withStore(from, 'readonly', store =>
    read(store.getAllKeys())
  );
  // A collection's format version is stored under [workspace, name].
  const collections = saved.filter(
    (key): key is [string, string] =>
      Array.isArray(key) &&
      key.length === 2 &&
      workspaces.includes(key[0] as string)
  );
  for (const collection of collections) {
    const range = IDBKeyRange.bound(
      collection,
      [...collection, []],
      true,
      true
    );
    const source = await withStore(from, 'readonly', async store => ({
      version: await read<number>(store.get(collection)),
      keys: await read(store.getAllKeys(range)),
      items: await read<Item[]>(store.getAll(range)),
    }));
    const moved = await withStore(to, 'readwrite', async store => {
      const version = await read(store.get(collection));
      if (version !== undefined && version !== source.version) {
        return [];
      }
      store.put(source.version, collection);
      const indexes: number[] = [];
      for (const [index, key] of source.keys.entries()) {
        const own = await read(store.get(key));
        if (own === undefined) {
          store.put(source.items[index], key);
          indexes.push(index);
        } else if (same(own, source.items[index])) {
          // An earlier move stopped before it deleted the original.
          indexes.push(index);
        }
      }
      return indexes;
    });
    left += source.keys.length - moved.length;
    await withStore(to, 'readonly', async store => {
      for (const index of moved) {
        const copy = await read(store.get(source.keys[index]));
        if (!same(copy, source.items[index])) {
          throw new PluginError(
            'unavailable',
            'Plugin data could not be verified'
          );
        }
      }
    });
    await withStore(from, 'readwrite', async store => {
      for (const index of moved) {
        const key = source.keys[index];
        const current: Item | undefined = await read(store.get(key));
        if (current?.revision === source.items[index].revision) {
          store.delete(key);
        }
      }
      if (!(await read(store.count(range)))) {
        store.delete(collection);
      }
    });
  }
  return left;
}

async function withStore<T>(
  name: string,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => Promise<T>
) {
  const db = await open(name);
  let tx: IDBTransaction;
  try {
    tx = db.transaction(
      'local',
      mode,
      mode === 'readwrite' ? { durability: 'strict' } : undefined
    );
  } finally {
    db.close();
  }
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
  });
  try {
    const result = await run(tx.objectStore('local'));
    await done;
    return result;
  } catch (error) {
    try {
      tx.abort();
    } catch {
      // It already ended.
    }
    await done.catch(() => undefined);
    throw error;
  }
}

function same(a: unknown, b: unknown): boolean {
  if (a instanceof ArrayBuffer && b instanceof ArrayBuffer) {
    const [left, right] = [new Uint8Array(a), new Uint8Array(b)];
    return (
      left.length === right.length &&
      left.every((byte, index) => byte === right[index])
    );
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
    return Object.is(a, b);
  }
  const keys = Object.keys(a);
  return (
    Array.isArray(a) === Array.isArray(b) &&
    !(a instanceof ArrayBuffer || b instanceof ArrayBuffer) &&
    keys.length === Object.keys(b).length &&
    keys.every(
      key =>
        Object.hasOwn(b, key) && same((a as Values)[key], (b as Values)[key])
    )
  );
}
