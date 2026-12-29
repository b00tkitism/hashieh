import { PluginError } from './errors';
import { invoke, Signal } from './lifetime';
import {
  database,
  databaseParts,
  enqueue,
  hold,
  type Inside,
  listDatabases,
  read,
  transact,
} from './local-database';
import {
  claimedKey,
  type JournalId,
  last,
  type Prefix,
  type SavedJournal,
  StoredCollection,
} from './local-format';
import { flushWriters } from './local-writer';
import {
  cancelRecordMove,
  prepareRecordMove,
  recordDatabase,
} from './record-workspaces';

export type Scope = { account: string; workspace: string };
export type Place = { db: string; workspace: string };
type Change = { db: string; prefix: Prefix; keys: string[] };
/** Where the data of a workspace went, and the journals that went along. */
type Move = { to: string; account: string; journals: JournalId[] };
type Message =
  | ({ type: 'changed' } & Change)
  | { type: 'moved'; from: string; move: Move }
  | { type: 'deleted'; workspace: string };

/** Saved changes of every window. Messages name keys and never carry values. */
export const changes = new Signal<Change & { local: boolean }>();

/**
 * For sessions that are still open when their workspace is converted or
 * deleted. Undefined for a workspace that no longer exists.
 */
const relocated = new Map<string, Move | undefined>();
const copied = new Set<string>();

export function locate(account: string, workspace: string): Scope {
  const move = relocated.get(workspace);
  if (move) {
    return { account: ownerAfter(account, move.account), workspace: move.to };
  }
  if (relocated.has(workspace)) {
    throw new PluginError('closed', 'The workspace was deleted');
  }
  return { account, workspace };
}

function relocate(from: string, move: Move) {
  relocated.set(from, move);
  for (const id of move.journals) {
    copied.add(String(id));
  }
}

/** Whether this journal is in the new place of its workspace, or was. */
export const isCopied = (id: JournalId) => copied.has(String(id));

/**
 * A moved workspace leaves this in every database, in the transaction that
 * copies its data. So whoever writes there later knows that it is too late,
 * even in a window that heard of nothing. No workspace has an empty id.
 */
const moveKey = (workspace: string) => ['', workspace];

const readMove = (store: IDBObjectStore, workspace: string) =>
  read<Move | undefined>(store.get(moveKey(workspace)));

// Local workspaces of native clients, and web visitors who are not signed in,
// share a scope. Converting a workspace gives what is there to one account.
const ownerAfter = (account: string, target: string) =>
  account === 'local' ? target : account;

/**
 * Work in one transaction at the place of a workspace. Undefined if its data
 * is no longer there. locate() then knows the new place.
 */
export async function transactAt<T>(
  { db, workspace }: Place,
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => Promise<T>,
  options: Parameters<typeof transact>[3]
) {
  let move: Move | undefined;
  const result = await transact(
    db,
    mode,
    async store => {
      move = await readMove(store, workspace);
      return move ? undefined : { value: await work(store) };
    },
    options
  );
  if (move) {
    relocate(workspace, move);
    await followJournals(db, workspace).catch(error =>
      console.warn('Could not move open plugin data', error)
    );
  }
  return result?.value;
}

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
      relocate(data.from, data.move);
      invoke(flushWriters, 'Could not save open plugin data');
    } else if (!relocated.has(data.workspace)) {
      relocated.set(data.workspace, undefined);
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
 * workspace in any window wait, and then continue in the new one. If this
 * rejects, they stay where they are: keep the old workspace.
 * deleteWorkspaceData() removes the originals.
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
  const saved = await listDatabases();
  // What the account itself wrote is more specific than what it takes over.
  saved.sort(
    (a, b) => Number(a.account === 'local') - Number(b.account === 'local')
  );
  const sources = saved.map(({ account: owner, id }) => database(owner, id));
  const move: Move = { to, account, journals: [] };
  const earlier = new Map<string, Move | undefined>();
  let isMarked = false;
  try {
    await hold([...sources, recordDatabase], async inside => {
      await prepareRecordMove(inside, from, to);
      for (const { account: owner, id } of saved) {
        const source = { db: database(owner, id), workspace: from };
        const target = {
          db: database(ownerAfter(owner, account), id),
          workspace: to,
        };
        // After an earlier conversion whose original could not be deleted,
        // sessions went on in the new workspace.
        const known = await inside(source.db, store => readMove(store, from));
        earlier.set(source.db, known);
        if (known) {
          source.db = database(ownerAfter(owner, known.account), id);
          source.workspace = known.to;
        }
        if (source.workspace !== to) {
          move.journals.push(
            ...(await copyCollections(inside, source, target))
          );
        }
      }
      isMarked = true;
      for (const source of sources) {
        await inside(source, async store => {
          store.put(move, moveKey(from));
        });
      }
    });
  } catch (error) {
    if (isMarked) {
      await cancelRecordMove(from, to).catch(console.warn);
      // Some of the databases can have been saved.
      for (const [source, known] of earlier) {
        await transact(source, 'readwrite', async store => {
          store.delete(moveKey(from));
          if (known) {
            store.put(known, moveKey(from));
          }
        }).catch(console.warn);
      }
    }
    throw error;
  }
  relocate(from, move);
  send({ type: 'moved', from, move });
}

/** Returns the ids of the journals that were there. */
async function copyCollections(inside: Inside, source: Place, target: Place) {
  const ids: JournalId[] = [];
  const found = await inside(source.db, store =>
    collections(store, source.workspace)
  );
  for (const { name, version } of found) {
    const at = <T>(
      { db, workspace }: Place,
      work: (data: StoredCollection) => Promise<T>
    ) =>
      inside(db, store => work(new StoredCollection(store, [workspace, name])));
    const journals = await at(source, data => data.journals());
    ids.push(...journals.map(({ id }) => id));
    const own = await at(target, data => data.version());
    if (own === undefined) {
      const entries = await at(source, data => data.entries());
      await at(target, async data => data.addEntries(entries));
      continue;
    }
    // The account already has this collection. Never replace a record that is
    // there.
    const items = await at(source, data => data.export());
    await at(target, async data => {
      const taken = await data.taken();
      await data.add(items, key =>
        own === version ? key : claimedKey(key, version)
      );
      for (const journal of journals) {
        await data.copyJournal(journal, taken);
      }
    });
  }
  return ids;
}

/**
 * A page that ends can still store journals where its workspace was before.
 * Take them along, and then `remove` the originals of everything.
 */
async function followJournals(db: string, from: string, remove = false) {
  const find = async (store: IDBObjectStore) => {
    const move = await readMove(store, from);
    const known = new Set(move?.journals.map(String));
    const late: { name: string; journals: SavedJournal[] }[] = [];
    for (const { name } of move ? await collections(store, from) : []) {
      const data = new StoredCollection(store, [from, name]);
      const journals = await data.journals();
      late.push({
        name,
        journals: journals.filter(
          ({ id, version }) => version > 0 && !known.has(String(id))
        ),
      });
    }
    return { move, late };
  };
  const before = await transact(db, 'readonly', find);
  if (!remove && !before?.value.late.some(({ journals }) => journals.length)) {
    return;
  }
  const move = before?.value.move;
  const [owner, id] = databaseParts(db);
  const target = move && database(ownerAfter(owner, move.account), id);
  await hold(target ? [db, target] : [db], async inside => {
    const { late } = await inside(db, find);
    if (move && target) {
      await inside(target, async store => {
        for (const { name, journals } of late) {
          const data = new StoredCollection(store, [move.to, name]);
          for (const journal of journals) {
            await data.copyJournal(journal);
          }
        }
      });
    }
    await inside(db, async store => {
      if (remove) {
        store.delete(IDBKeyRange.bound([from], [from, last], false, true));
        return;
      }
      for (const { name, journals } of late) {
        const data = new StoredCollection(store, [from, name]);
        journals.forEach(({ id }) => data.deleteJournal(id));
      }
    });
  });
}

/** Delete what plugins stored for a workspace, in every account. */
export async function deleteWorkspaceData(workspace: string) {
  if (typeof indexedDB === 'undefined') {
    return;
  }
  // An open session must not write its last batch after this.
  if (!relocated.has(workspace)) {
    relocated.set(workspace, undefined);
  }
  send({ type: 'deleted', workspace });
  for (const { account, id } of await listDatabases()) {
    const name = database(account, id);
    await enqueue(name, () => followJournals(name, workspace, true));
  }
}

/**
 * Names and format versions of the collections in one workspace. One can have
 * only journals, if the page closed before its first batch was saved.
 */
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
    const data = new StoredCollection(store, [workspace, name]);
    const version =
      (await data.version()) ??
      Math.max(0, ...(await data.journals()).map(({ version }) => version));
    if (version) {
      found.push({ name, version });
    }
    after = [workspace, name, last];
  }
}
