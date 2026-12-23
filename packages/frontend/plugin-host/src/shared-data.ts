import { catalogTransition } from './catalog-lock';
import { PluginError } from './errors';
import type { Json } from './json';
import {
  claimedKey,
  database,
  enqueue,
  listDatabases,
  open,
  read,
} from './local';
import { StoredCollection } from './local-format';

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

// Local workspaces keep writing to the old place, so the device data that was
// there before the separation is copied to a scope of its own.
const older = 'shared';
const separated = `extensions:${older}:separated`;
const deviceKey = (account: string, id: string) =>
  `extensions:${account}:plugin:${id}:device`;
const choiceKey = (account: string) => `extensions:${account}:shared-data`;

function deviceIds(account: string) {
  const prefix = `extensions:${account}:plugin:`;
  const suffix = ':device';
  return Array.from({ length: localStorage.length }, (_, index) =>
    localStorage.key(index)
  ).flatMap(key =>
    key?.startsWith(prefix) && key.endsWith(suffix)
      ? [key.slice(prefix.length, -suffix.length)]
      : []
  );
}

/**
 * Set aside the device data from before the separation, once. This must run
 * before plugins write again. Removing a plugin deletes its copy as well.
 */
export function rememberSharedDevice() {
  try {
    if (localStorage.getItem(separated) === null) {
      for (const id of deviceIds('local')) {
        localStorage.setItem(deviceKey(older, id), '');
      }
      localStorage.setItem(separated, 'true');
    }
    for (const id of deviceIds(older)) {
      const key = deviceKey(older, id);
      // Still empty: not copied yet, because storage was full.
      if (!localStorage.getItem(key)) {
        localStorage.setItem(
          key,
          JSON.stringify(values(deviceKey('local', id)))
        );
      }
    }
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
  return deviceIds(older).filter(
    id => Object.keys(values(deviceKey(older, id))).length
  );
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
 * replaced. Returns how many values stayed behind because of that. They can
 * still be claimed later. A failed move can be repeated.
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
      if (shared.has(id)) {
        left += moveDevice(id, account);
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

function moveDevice(id: string, account: string) {
  const source = deviceKey(older, id);
  const target = deviceKey(account, id);
  const { settings, ...data } = values(source);
  const { settings: ownSettings, ...ownData } = values(target);
  const rest = conflicts(data, ownData);
  const merged: Values = { ...data, ...ownData };
  let left = Object.keys(rest).length;
  if (isValues(settings)) {
    const own = isValues(ownSettings) ? ownSettings : {};
    const restSettings = conflicts(settings, own);
    const count = Object.keys(restSettings).length;
    merged.settings = { ...settings, ...own };
    if (count) {
      rest.settings = restSettings;
      left += count;
    }
  } else if (ownSettings !== undefined) {
    merged.settings = ownSettings;
  }
  localStorage.setItem(target, JSON.stringify(merged));
  if (!same(values(target), merged)) {
    throw new PluginError('unavailable', 'Plugin data could not be verified');
  }
  // This is the only copy of the values that stay behind.
  if (left) {
    localStorage.setItem(source, JSON.stringify(rest));
  } else {
    localStorage.removeItem(source);
  }
  return left;
}

/** The older values that differ from what the account already has. */
function conflicts(from: Values, own: Values): Values {
  return Object.fromEntries(
    Object.entries(from).filter(
      ([name, value]) => Object.hasOwn(own, name) && !same(value, own[name])
    )
  );
}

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
    const source = await withStore(from, 'readonly', async store => {
      const records = await new StoredCollection(store, collection).export();
      return {
        version: await read<number>(store.get(collection)),
        keys: records.map(({ key }) => key),
        items: records.map(({ item }) => item),
      };
    });
    const moved = await withStore(to, 'readwrite', async store => {
      const version = await read(store.get(collection));
      if (version === undefined) {
        store.put(source.version, collection);
      }
      const direct = version === undefined || version === source.version;
      const copies: { index: number; target: IDBValidKey }[] = [];
      for (const [index, key] of source.keys.entries()) {
        const own = await read(store.get(key));
        if (!direct && own !== undefined) {
          continue;
        }
        // Only the plugin can convert another format. It does so when it next
        // opens the collection.
        const target = direct ? key : claimedKey(key, source.version);
        const saved = direct ? own : await read(store.get(target));
        if (saved === undefined) {
          store.put(source.items[index], target);
          copies.push({ index, target });
        } else if (same(saved, source.items[index])) {
          // An earlier move stopped before it deleted the original.
          copies.push({ index, target });
        }
      }
      return copies;
    });
    left += source.keys.length - moved.length;
    await withStore(to, 'readonly', async store => {
      for (const { index, target } of moved) {
        const copy = await read(store.get(target));
        if (!same(copy, source.items[index])) {
          throw new PluginError(
            'unavailable',
            'Plugin data could not be verified'
          );
        }
      }
    });
    await withStore(from, 'readwrite', async store => {
      const original = new StoredCollection(store, collection);
      for (const { index } of moved) {
        const key = source.keys[index];
        const current = await original.item(key[2]);
        if (current?.revision === source.items[index].revision) {
          original.delete(key[2], current);
        }
      }
      if (!(await original.keys()).length) {
        original.drop();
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
