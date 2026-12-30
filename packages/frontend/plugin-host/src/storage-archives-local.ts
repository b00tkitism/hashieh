import type { AccessContext } from './access-session';
import { PluginError } from './errors';
import { stableText } from './json';
import { database, enqueue, read } from './local-database';
import { last, remaining, StoredCollection, type Value } from './local-format';
import { changed, locate, transactAt } from './local-scope';
import type { BulkScope } from './record-bulk-scope';
import {
  staleStorage,
  type StorageBuffer,
  storageLimit,
  type StoredLocal,
} from './storage-archives-format';

type Saved = StoredLocal['items'][number]['entries'][number]['value'];

function same(left: Value, right: Value) {
  if (left instanceof ArrayBuffer && right instanceof ArrayBuffer) {
    if (left.byteLength !== right.byteLength) return false;
    const source = new Uint8Array(right);
    return new Uint8Array(left).every((byte, i) => byte === source[i]);
  }
  return (
    !(left instanceof ArrayBuffer || right instanceof ArrayBuffer) &&
    stableText(left) === stableText(right)
  );
}

async function transaction<T>(
  { host, entry }: AccessContext,
  scope: BulkScope,
  write: boolean,
  work: (store: IDBObjectStore, workspace: string) => Promise<T>
) {
  if (typeof indexedDB === 'undefined' || typeof IDBKeyRange === 'undefined')
    throw new PluginError(
      'unavailable',
      'This client has no local collections'
    );
  const account = host.dataAccount;
  const db = database(account, entry.manifest.id);
  const {
    workspace: { id: workspace },
    signal,
  } = scope.session;
  const guard = () => {
    scope.check();
    const current = locate(account, workspace);
    if (current.account !== account || current.workspace !== workspace)
      throw staleStorage();
    return true;
  };
  return enqueue(db, async () => {
    guard();
    let interrupt: (() => void) | undefined;
    try {
      const result = await transactAt(
        { db, workspace },
        write ? 'readwrite' : 'readonly',
        async store => {
          guard();
          const answer = await work(store, workspace);
          guard();
          return answer;
        },
        {
          strict: write,
          ready: guard,
          started(stop) {
            interrupt = stop;
            signal.addEventListener('abort', stop, { once: true });
          },
        }
      );
      guard();
      if (!result) throw staleStorage();
      return { db, workspace, value: result.value };
    } finally {
      if (interrupt) signal.removeEventListener('abort', interrupt);
    }
  });
}

async function settled(data: StoredCollection) {
  if (
    (await data.journals()).some(
      item => item.version > 0 && remaining(item).length
    )
  )
    throw new PluginError(
      'busy',
      'Finish pending local collection saves first'
    );
}

export async function collectLocal(
  access: AccessContext,
  scope: BulkScope,
  output: StorageBuffer
) {
  const part: StoredLocal = { section: 'local', items: [] };
  const save = (data: Value): Saved =>
    data instanceof ArrayBuffer ? { slot: output.add(data) } : { data };
  await transaction(access, scope, false, async (store, workspace) => {
    let after: IDBValidKey = [workspace];
    let entries = 0;
    for (;;) {
      scope.check();
      const range = IDBKeyRange.bound(after, [workspace, last], true, true);
      const item = await read(store.getKey(range));
      if (!item) break;
      const [, name] = item as string[];
      if (part.items.length >= 256) throw storageLimit();
      const data = new StoredCollection(store, [workspace, name]);
      await settled(data);
      const version = await data.version();
      after = [workspace, name, last];
      if (!version) continue;
      const history = (await data.depth()) ?? 0;
      const section: StoredLocal['items'][number] = {
        name,
        version,
        history,
        entries: [],
      };
      const keys = await data.keys(undefined, 4097 - entries);
      entries += keys.length;
      if (entries > 4096) throw storageLimit();
      for (const key of keys) {
        scope.check();
        const value = await data.snapshot(key);
        if (!value) throw staleStorage();
        const saved = save(value.value);
        const prior = (await data.history(key)).map(item => save(item.value));
        const entry = { key, value: saved, prior };
        output.measure(entry);
        section.entries.push(entry);
      }
      part.items.push(section);
    }
    return true;
  });
  return part;
}

/** All collection inserts, including their histories, share a transaction.
 * Restored values receive fresh revisions. Old CAS tokens cannot revive. */
export async function restoreLocal(
  access: AccessContext,
  scope: BulkScope,
  section: StoredLocal,
  parts: ArrayBuffer[],
  write: boolean,
  expected?: string
) {
  const value = (saved: Saved): Value =>
    'slot' in saved ? parts[saved.slot] : saved.data;
  const {
    db,
    workspace,
    value: result,
  } = await transaction(access, scope, write, async (store, workspace) => {
    const changedKeys = new Map<string, string[]>();
    let conflicts = 0,
      unchanged = 0;
    for (const collection of section.items) {
      scope.check();
      const { name, version, history, entries } = collection;
      const data = new StoredCollection(store, [workspace, name]);
      await settled(data);
      const saved = await data.version();
      if (
        saved &&
        (saved !== version || ((await data.depth()) ?? 0) !== history)
      )
        throw new PluginError(
          'version',
          'Resolve local collection versions and history settings first'
        );
      const taken = await data.taken();
      const keys: string[] = [];
      changedKeys.set(name, keys);
      if (write && !saved) {
        data.setVersion(version);
        if (history) data.setDepth(history);
      }
      for (const item of entries) {
        scope.check();
        const key = item.key;
        if (taken.has(key)) {
          const prior = await data.snapshot(key);
          const older = prior && (await data.history(key));
          if (
            prior &&
            older &&
            same(prior.value, value(item.value)) &&
            older.length === item.prior.length &&
            older.every((v, i) => same(v.value, value(item.prior[i])))
          )
            unchanged++;
          else conflicts++;
          continue;
        }
        keys.push(key);
        if (write) {
          for (const saved of [item.value, ...item.prior].reverse()) {
            data.write(key, value(saved), await data.item(key), history);
          }
        }
      }
    }
    const token = JSON.stringify([...changedKeys]);
    if (write && (conflicts || token !== expected)) throw staleStorage();
    return { changedKeys, conflicts, unchanged, token };
  });
  if (write)
    for (const [name, keys] of result.changedKeys)
      changed({ db, prefix: [workspace, name], keys });
  return {
    conflicts: result.conflicts,
    unchanged: result.unchanged,
    token: result.token,
  };
}
