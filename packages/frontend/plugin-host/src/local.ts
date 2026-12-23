import { PluginError } from './errors';
import type { Lifetime } from './lifetime';
import {
  acceptedWrites,
  database,
  enqueue,
  keepOpen,
  transact,
} from './local-database';
import {
  detached,
  type JournalId,
  type Migrate,
  type Prefix,
  type Prepared,
  StoredCollection,
  type Value,
} from './local-format';
import {
  changed,
  changes as savedChanges,
  collections,
  connectWindows,
  isMoving,
  locate,
  settled,
} from './local-scope';
import {
  createWriter,
  type LocalChange,
  type UnsavedChanges,
} from './local-writer';
import type { WorkspaceBinding } from './workspace';

export {
  database,
  dropLocal,
  enqueue,
  listDatabases,
  open,
  read,
  type RecordKey,
} from './local-database';
export { claimedKey } from './local-format';

/** IndexedDB rejects a greater number of records to read. */
const maxCount = 2 ** 32 - 1;

type Options = { version?: number; history?: number; migrate?: Migrate };
type Query = {
  keys?: readonly string[];
  prefix?: string;
  after?: string;
  limit?: number;
};
type LocalEvent = { keys: string[]; local: boolean };

type Owner = {
  lifetime: Lifetime;
  /** False if the user has since approved another release of this plugin. */
  isApproved(): boolean;
  unsaved(changes: UnsavedChanges): { dispose(): void };
};

/** A journal that no longer fits what the collection has. */
type Conflict = { batch: Prepared[]; error: unknown };

type Access<T> = {
  mode: IDBTransactionMode;
  validate: () => void;
  strict?: boolean;
  work: (store: IDBObjectStore, workspace: string) => Promise<T>;
};

function checkName(name: string) {
  if (!name || typeof name !== 'string' || name.length > 512) {
    throw new PluginError('invalid', 'Invalid collection options');
  }
}

function checkKey(key: string) {
  if (typeof key !== 'string' || key.length > 2048) {
    throw new PluginError('invalid', 'Invalid local key');
  }
  return key;
}

function prepare(changes: LocalChange[]): Prepared[] {
  const batch = changes.map(change => {
    const key = checkKey(change.key);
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
  if (new Set(batch.map(item => item.key)).size !== batch.length) {
    throw new PluginError('invalid', 'Duplicate local key');
  }
  return batch;
}

/** The first string after every string that starts with this prefix. */
function following(prefix: string) {
  const start = prefix.replace(/\uffff+$/, '');
  return (
    start &&
    start.slice(0, -1) +
      String.fromCharCode(start.charCodeAt(start.length - 1) + 1)
  );
}

function entryRange(collection: Prefix, prefix: string, after?: string) {
  const end = following(prefix);
  const upper = [...collection, end || []];
  const skip = after !== undefined && after >= prefix;
  const lower = [...collection, skip ? after : prefix];
  // Not a valid range: `after` is behind everything with this prefix.
  return skip && end && after >= end
    ? undefined
    : IDBKeyRange.bound(lower, upper, skip, true);
}

// Use a single database per installation. A transaction spans metadata and
// data.
export function localStorageAPI(
  account: () => string,
  id: string,
  binding: WorkspaceBinding,
  check: (capability: string) => void,
  plugin: AbortSignal,
  checkInstallation: () => void,
  owner?: Owner
) {
  connectWindows();

  /**
   * The newest version this release opened, by workspace and collection. A
   * release that knows a newer format is no rollback, even if a part of it
   * asks for the older one by mistake.
   */
  const newest = new Map<string, number>();

  /** The current workspace's data, for as long as its session is open. */
  function openScope() {
    check('storage');
    const workspace = binding.require().id;
    // A handle stays with the account that opened it.
    const scopeAccount = account();
    const session = binding.session;
    const locateDatabase = () => {
      const scope = locate(scopeAccount, workspace);
      return { db: database(scope.account, id), workspace: scope.workspace };
    };
    return {
      session,
      guard() {
        check('storage');
        session.throwIfAborted();
      },
      /** The place of this workspace's data, unless it was deleted. */
      find() {
        try {
          return locateDatabase();
        } catch {
          return undefined;
        }
      },
      async access<T>({ mode, validate, strict, work }: Access<T>) {
        for (;;) {
          await settled(workspace);
          validate();
          const place = locateDatabase();
          const result = await transact(
            place.db,
            mode,
            store => work(store, place.workspace),
            {
              strict,
              ready() {
                validate();
                // A conversion can begin while the database opens.
                return (
                  !isMoving(workspace) &&
                  locateDatabase().db === place.db &&
                  locateDatabase().workspace === place.workspace
                );
              },
            }
          );
          if (result) {
            return { value: result.value, ...place };
          }
        }
      },
    };
  }

  type OpenScope = ReturnType<typeof openScope>;

  /** Accept a write. It finishes even if the workspace closes meanwhile. */
  function accept<T>({ find }: OpenScope, write: () => Promise<T>) {
    return enqueue(find()?.db ?? '', write);
  }

  async function waitForAccepted({ find, guard }: OpenScope) {
    guard();
    const accepted = acceptedWrites(find()?.db ?? '');
    if (accepted) {
      await accepted;
      guard();
    }
  }

  function collection(name: string, options: Options = {}, rollback = true) {
    const scope = openScope();
    const place = JSON.stringify([binding.require().id, name]);
    const { version = 1, history, migrate } = options;
    checkName(name);
    if (
      !Number.isSafeInteger(version) ||
      version < 1 ||
      (history !== undefined &&
        (!Number.isInteger(history) || history < 0 || history > 20))
    ) {
      throw new PluginError('invalid', 'Invalid collection options');
    }
    const { guard } = scope;
    const convert: Migrate | undefined =
      migrate &&
      ((key: string, value: Value, from: number) => {
        // The workspace can close while IndexedDB is reading this value.
        guard();
        const next = detached(migrate(key, value, from));
        guard();
        return next;
      });

    /** Create the collection or bring it to this version. */
    async function initialize(data: StoredCollection, current?: number) {
      let touched: Set<string> | undefined;
      if (current !== undefined && current !== version) {
        // Another window can still run a release that the user has replaced.
        // It must not convert the data back.
        if (!owner || owner.isApproved()) {
          if (current < version) {
            touched =
              convert && (await data.upgrade(current, version, convert));
          } else if (rollback && (newest.get(place) ?? 0) <= version) {
            touched = await data.downgrade(current, version, convert);
          }
        }
        if (!touched) {
          throw wrongVersion(current);
        }
      }
      if (current !== version) {
        data.setVersion(version);
      }
      if (history !== undefined && history !== (await data.depth())) {
        data.setDepth(history);
      }
      await data.expire(version);
      newest.set(place, Math.max(version, newest.get(place) ?? 0));
      return touched ?? new Set<string>();
    }

    const wrongVersion = (current?: number) =>
      current === undefined
        ? new PluginError('closed', 'The collection was deleted. Open it again')
        : new PluginError(
            'version',
            `Collection ${name} has version ${current}, not ${version}; migration required`
          );

    async function run<T>(
      mode: IDBTransactionMode,
      work: (data: StoredCollection, touched: Set<string>) => Promise<T>,
      // The first access may change the version of the collection. A writer
      // may also create it again, and finishes its batches after teardown. No
      // read result or migration callback is exposed after that.
      {
        first = false,
        accepted = false,
        before,
      }: { first?: boolean; accepted?: boolean; before?: JournalId } = {}
    ): Promise<T> {
      const validate = accepted ? checkInstallation : guard;
      if (!accepted) {
        await waitForAccepted(scope);
      }
      let touched = new Set<string>();
      let conflicts: Conflict[] = [];
      const { value, db, workspace } = await scope.access({
        mode,
        validate,
        strict: accepted,
        work: async (store, id) => {
          const data = new StoredCollection(store, [id, name]);
          const current = await data.version();
          validate();
          if (first || (accepted && current === undefined)) {
            touched = await initialize(data, current);
          } else if (current !== version) {
            throw wrongVersion(current);
          }
          if (first || accepted) {
            for (const key of await data.adopt(version, convert)) {
              touched.add(key);
            }
            conflicts = await replay(data, touched, before);
          }
          const result = await work(data, touched);
          validate();
          return result;
        },
      });
      if (mode === 'readonly') {
        validate();
      } else {
        // The data is on disk. Whatever happened since, this did not fail.
        changed({ db, prefix: [workspace, name], keys: [...touched] });
        conflicts.forEach(report);
      }
      return value;
    }

    /** Writes everything, or nothing if a revision is not the expected one. */
    async function save(
      data: StoredCollection,
      touched: Set<string>,
      batch: Prepared[]
    ) {
      const depth = await data.depth();
      const items = new Map<string, Awaited<ReturnType<typeof data.item>>>();
      for (const { key, expected } of batch) {
        if (depth === undefined && expected === undefined) {
          continue;
        }
        const old = await data.item(key);
        if (expected !== undefined && (old?.revision ?? null) !== expected) {
          throw new PluginError('conflict', `Revision conflict: ${key}`);
        }
        items.set(key, old);
      }
      const deleted = batch.filter(({ value }) => value === undefined);
      await data.deleteClaimed(new Set(deleted.map(({ key }) => key)));
      return batch.map(({ key, value }) => {
        touched.add(key);
        if (value === undefined) {
          data.delete(key, items.get(key));
          return null;
        }
        return data.write(key, value, items.get(key), depth);
      });
    }

    /** Save what pages that closed could only store as a journal. */
    async function replay(
      data: StoredCollection,
      touched: Set<string>,
      before?: JournalId
    ) {
      const conflicts: Conflict[] = [];
      for (const journal of await data.journals(before)) {
        const { id, version: from } = journal;
        let { batch } = journal;
        if (from > version || (from < version && !convert)) {
          continue;
        }
        if (from < version && convert) {
          try {
            batch = batch.map(change =>
              change.value === undefined
                ? change
                : { ...change, value: convert(change.key, change.value, from) }
            );
          } catch (error) {
            // Like claimed records, it waits for a release that can.
            console.warn('Could not migrate older plugin data', error);
            continue;
          }
        }
        data.deleteJournal(id);
        try {
          await save(data, touched, batch);
        } catch (error) {
          if (!(error instanceof PluginError && error.code === 'conflict')) {
            throw error;
          }
          conflicts.push({ batch, error });
        }
      }
      return conflicts;
    }

    /** Another page changed the same keys after this batch was made. */
    function report({ batch, error }: Conflict) {
      let notice: { dispose(): void } | undefined;
      const discard = () => notice?.dispose();
      notice = owner?.unsaved({
        collection: name,
        error,
        current: () => batch,
        async retry() {
          await accept(scope, () =>
            run('readwrite', (data, touched) => save(data, touched, batch), {
              accepted: true,
            })
          );
          discard();
        },
        discard,
      });
    }

    return {
      scope,
      open: () => run('readwrite', async () => {}, { first: true }),
      /** Save a batch. Later calls do not convert the collection again. */
      accept(
        batch: Prepared[],
        first: boolean,
        id?: JournalId,
        wasJournaled = () => false
      ) {
        const work = async (data: StoredCollection, touched: Set<string>) => {
          if (id && wasJournaled()) {
            if (!(await data.hasJournal(id))) {
              // Another page has replayed it.
              const items = batch.map(({ key }) => data.item(key));
              return (await Promise.all(items)).map(
                item => item?.revision ?? null
              );
            }
            data.deleteJournal(id);
          }
          return save(data, touched, batch);
        };
        const options = { first, accepted: true, before: id };
        return accept(scope, () => run('readwrite', work, options));
      },
      forget(id: JournalId) {
        const work = async (data: StoredCollection) => data.deleteJournal(id);
        const options = { accepted: true, before: id };
        return accept(scope, () => run('readwrite', work, options));
      },
      /** Store the batch without reading anything first. */
      async journal(
        connection: ReturnType<typeof keepOpen>,
        batch: Prepared[],
        id: JournalId
      ) {
        const target = scope.find();
        if (target?.db !== connection.name) {
          return false;
        }
        checkInstallation();
        const prefix: Prefix = [target.workspace, name];
        return connection.writeNow(store =>
          new StoredCollection(store, prefix).saveJournal(id, {
            version,
            batch,
          })
        );
      },
      store: {
        keys: () => run('readonly', data => data.keys()),
        get: (key: string) => {
          return run('readonly', data => data.snapshot(checkKey(key)));
        },
        history: (key: string) => {
          return run('readonly', data => data.history(checkKey(key)));
        },
        entries: ({ keys, prefix, after, limit }: Query = {}) =>
          run('readonly', async data => {
            if (
              keys
                ? (prefix ?? after ?? limit) !== undefined
                : limit !== undefined && !(Number.isInteger(limit) && limit > 0)
            ) {
              throw new PluginError('invalid', 'Invalid entry query');
            }
            const range = entryRange(
              data.prefix,
              checkKey(prefix ?? ''),
              after === undefined ? undefined : checkKey(after)
            );
            const found =
              keys?.map(checkKey) ??
              (range
                ? await data.keys(range, limit && Math.min(limit, maxCount))
                : []);
            const entries: { key: string; revision: string; value: Value }[] =
              [];
            for (const key of found) {
              const snapshot = await data.snapshot(key);
              if (snapshot) {
                entries.push({ key, ...snapshot });
              }
            }
            return entries;
          }),
        async commit(changes: LocalChange[]) {
          guard();
          const batch = prepare(changes);
          return run('readwrite', (data, touched) =>
            save(data, touched, batch)
          );
        },
        onDidChange(fn: (event: LocalEvent) => void) {
          guard();
          const notify = owner?.lifetime.timed('event:storage.local', fn) ?? fn;
          const stop = savedChanges.subscribe(event => {
            const place = scope.find();
            if (
              place?.db === event.db &&
              place.workspace === event.prefix[0] &&
              event.prefix[1] === name
            ) {
              return notify({ keys: [...event.keys], local: event.local });
            }
          });
          const cleanup = () => {
            stop();
            scope.session.removeEventListener('abort', end);
          };
          const { dispose } = owner?.lifetime.add(
            cleanup,
            'event:storage.local'
          ) ?? { dispose: cleanup };
          function end() {
            dispose();
          }
          scope.session.addEventListener('abort', end);
          return { dispose };
        },
      },
    };
  }

  return {
    async estimate() {
      check('storage');
      const estimate = await navigator.storage?.estimate?.();
      check('storage');
      return { usage: estimate?.usage, quota: estimate?.quota };
    },
    async persisted() {
      check('storage');
      return (await navigator.storage?.persisted?.()) ?? false;
    },
    async persist() {
      check('storage');
      // Asking again would show a prompt in some browsers.
      return (
        (await navigator.storage?.persisted?.()) ||
        ((await navigator.storage?.persist?.()) ?? false)
      );
    },
    async collections() {
      const scope = openScope();
      await waitForAccepted(scope);
      const { value } = await scope.access({
        mode: 'readonly',
        validate: scope.guard,
        work: collections,
      });
      scope.guard();
      return value;
    },
    async drop(name: string) {
      const scope = openScope();
      checkName(name);
      await accept(scope, async () => {
        const { value, db, workspace } = await scope.access({
          mode: 'readwrite',
          validate: scope.guard,
          strict: true,
          async work(store, id) {
            const data = new StoredCollection(store, [id, name]);
            const keys = await data.keys();
            data.drop();
            return keys;
          },
        });
        changed({ db, prefix: [workspace, name], keys: value });
      });
    },
    async open(name: string, options?: Options) {
      const { open, store, scope } = collection(name, options);
      await open();
      scope.guard();
      return store;
    },
    writer(
      name: string,
      capture: () => LocalChange[] | undefined,
      options?: Options
    ) {
      // Without a version this can be an oversight in a newer release.
      const rollback = options?.version !== undefined;
      const target = collection(name, options, rollback);
      const current = () => target.scope.find()?.db ?? '';
      if (!current()) {
        throw new PluginError('closed', 'The workspace was deleted');
      }
      let connection = keepOpen(current());
      let opened = false;
      const save = async (
        batch: Prepared[],
        id?: JournalId,
        wasJournaled?: () => boolean
      ) => {
        const done = target.accept(batch, !opened, id, wasJournaled);
        const revisions = await done;
        opened = true;
        if (current() && connection.name !== current()) {
          // The workspace became a cloud workspace.
          connection.dispose();
          connection = keepOpen(current());
        }
        return revisions;
      };
      if (options?.migrate) {
        // Convert while the plugin runs. The first commit reports a failure.
        save([]).catch(() => {});
      }
      return createWriter({
        collection: name,
        capture,
        prepare,
        save,
        journal: (batch, id) => target.journal(connection, batch, id),
        forget: target.forget,
        released: () => connection.dispose(),
        accepted: () => acceptedWrites(current()),
        check: target.scope.guard,
        signals: [target.scope.session, plugin],
        unsaved: owner?.unsaved.bind(owner),
      });
    },
  };
}
