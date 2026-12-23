import { PluginError } from './errors';
import { invoke, Signal } from './lifetime';
import {
  database,
  enqueue,
  listDatabases,
  read,
  type RecordKey,
  transact,
} from './local-database';
import {
  claimedKey,
  last,
  type Prefix,
  StoredCollection,
} from './local-format';
import { flushWriters } from './local-writer';

export type Scope = { account: string; workspace: string };
type Change = { db: string; prefix: Prefix; keys: string[] };
type Message =
  | ({ type: 'changed' } & Change)
  | { type: 'moved'; from: string; to: string; account: string }
  | { type: 'deleted'; workspace: string };

/** Saved changes of every window. Messages name keys and never carry values. */
export const changes = new Signal<Change & { local: boolean }>();

/**
 * Where the data of a workspace went, for sessions that are still open when it
 * is converted or deleted. Undefined for a workspace that no longer exists.
 */
const relocated = new Map<string, (account: string) => Scope | undefined>();
/** Workspaces whose data is being copied. */
const moving = new Map<string, Promise<unknown>>();

export function locate(account: string, workspace: string): Scope {
  const relocate = relocated.get(workspace);
  if (!relocate) {
    return { account, workspace };
  }
  const scope = relocate(account);
  if (!scope) {
    throw new PluginError('closed', 'The workspace was deleted');
  }
  return scope;
}

export const isMoving = (workspace: string) => moving.has(workspace);

/** Settles when a copy of this workspace's data, if any, has finished. */
export const settled = (workspace: string) => moving.get(workspace);

const movedTo = (to: string, target: string) => (account: string) => ({
  account: ownerAfter(account, target),
  workspace: to,
});

// Local workspaces of native clients, and web visitors who are not signed in,
// share a scope. Converting a workspace gives what is there to one account.
const ownerAfter = (account: string, target: string) =>
  account === 'local' ? target : account;

let channel: BroadcastChannel | undefined;

/** Hear from other windows. They also need this to follow a conversion. */
export function connectWindows() {
  if (channel || typeof BroadcastChannel === 'undefined') {
    return;
  }
  channel = new BroadcastChannel('affine-plugin-local');
  channel.onmessage = ({ data }: MessageEvent<Message>) => {
    if (data.type === 'changed') {
      changes.emit({ ...data, local: false });
    } else if (data.type === 'moved') {
      relocated.set(data.from, movedTo(data.to, data.account));
      invoke(flushWriters, 'Could not save open plugin data');
    } else if (!relocated.has(data.workspace)) {
      relocated.set(data.workspace, () => undefined);
    }
  };
  // Only Node has this. A channel must not keep its tests running.
  (channel as { unref?(): void }).unref?.();
}

function send(message: Message) {
  connectWindows();
  channel?.postMessage(message);
}

export function changed(change: Change) {
  if (change.keys.length) {
    changes.emit({ ...change, local: true });
    send({ type: 'changed', ...change });
  }
}

/**
 * Copy the plugin data of a local workspace that becomes a cloud workspace of
 * `account`, for installed and removed plugins alike. Sessions of the old
 * workspace wait, and then continue in the new one. If this rejects, they stay
 * where they are: keep the old workspace. deleteWorkspaceData() removes the
 * originals.
 */
export async function copyWorkspaceData(
  from: string,
  to: string,
  account: string
) {
  if (typeof indexedDB === 'undefined') {
    return;
  }
  await flushWriters();
  // Transactions that started before this line finish before the copy reads.
  // Everything after it waits.
  const { promise, resolve } = Promise.withResolvers<void>();
  moving.set(from, promise);
  try {
    const saved = await listDatabases();
    // What the account itself wrote is more specific than what it takes over.
    saved.sort(
      (a, b) => Number(a.account === 'local') - Number(b.account === 'local')
    );
    for (const { account: owner, id } of saved) {
      const target = database(ownerAfter(owner, account), id);
      await copyCollections(database(owner, id), target, from, to);
    }
    relocated.set(from, movedTo(to, account));
    send({ type: 'moved', from, to, account });
  } finally {
    moving.delete(from);
    resolve();
  }
}

async function copyCollections(
  source: string,
  target: string,
  from: string,
  to: string
) {
  const inside = async <T>(
    db: string,
    prefix: Prefix,
    work: (data: StoredCollection) => Promise<T>,
    mode: IDBTransactionMode = 'readonly'
  ) => {
    const result = await transact(
      db,
      mode,
      store => work(new StoredCollection(store, prefix)),
      { strict: mode === 'readwrite' }
    );
    return result?.value as T;
  };
  const found = await transact(source, 'readonly', store =>
    collections(store, from)
  );
  for (const { name, version } of found?.value ?? []) {
    const own = await inside(target, [to, name], data => data.version());
    if (own === undefined) {
      const entries = await inside(source, [from, name], data =>
        data.entries()
      );
      const add = async (data: StoredCollection) => data.addEntries(entries);
      await inside(target, [to, name], add, 'readwrite');
      continue;
    }
    // The account already has this collection, or an earlier attempt stopped
    // halfway. Never replace a record that is there.
    const items = await inside(source, [from, name], data => data.export());
    const journals = await inside(source, [from, name], data =>
      data.journals()
    );
    const merge = async (data: StoredCollection) => {
      for (const { key, item } of items) {
        const copy: RecordKey = [to, name, key[2]];
        await data.add(
          key[2],
          item,
          own === version ? copy : claimedKey(copy, version)
        );
      }
      for (const { id, ...journal } of journals) {
        data.saveJournal(id, journal);
      }
    };
    await inside(target, [to, name], merge, 'readwrite');
  }
}

/** Delete what plugins stored for a workspace, in every account. */
export async function deleteWorkspaceData(workspace: string) {
  if (typeof indexedDB === 'undefined') {
    return;
  }
  // An open session must not write its last batch after this.
  if (!relocated.has(workspace)) {
    relocated.set(workspace, () => undefined);
  }
  send({ type: 'deleted', workspace });
  for (const { account, id } of await listDatabases()) {
    const name = database(account, id);
    await enqueue(name, () =>
      transact(name, 'readwrite', async store => {
        store.delete(
          IDBKeyRange.bound([workspace], [workspace, last], false, true)
        );
      })
    );
  }
}

/** Names and format versions of the collections in one workspace. */
export async function collections(store: IDBObjectStore, workspace: string) {
  const found: { name: string; version: number }[] = [];
  let after: IDBValidKey = [workspace];
  for (;;) {
    const range = IDBKeyRange.bound(after, [workspace, last], true, true);
    const next = await read(store.getKey(range));
    if (!next) {
      return found;
    }
    const [, name] = next as string[];
    const version = await new StoredCollection(store, [
      workspace,
      name,
    ]).version();
    if (version !== undefined) {
      found.push({ name, version });
    }
    after = [workspace, name, last];
  }
}
