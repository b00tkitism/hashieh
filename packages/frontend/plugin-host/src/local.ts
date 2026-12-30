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
  type Journal,
  type JournalId,
  type Migrate,
  type Prefix,
  type Prepared,
  remaining,
  type SavedJournal,
  StoredCollection,
  type Value,
} from './local-format';
import {
  changed,
  changes as savedChanges,
  collections,
  connectWindows,
  isCopied,
  locate,
  type Place,
  transactAt,
} from './local-scope';
import {
  createWriter,
  isLive,
  type LocalChange,
  type Outcome,
  type Unsaved,
  type UnsavedChanges,
  type Write,
} from './local-writer';
import { requireWorkspaceData } from './read-permission';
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

/** Journals that this page has shown to the user, who has not decided yet. */
const offers = new Set<string>();

const isConflict = (error: unknown) =>
  error instanceof PluginError && error.code === 'conflict';

const newerData = () =>
  new PluginError('conflict', 'Newer data has been saved');

/** Whether only the user can decide what to do with it. */
const isRefused = ({ offered, version }: SavedJournal) =>
  !!offered || version < 0;

const isAt = (a: Place, b: Place) =>
  a.db === b.db && a.workspace === b.workspace;

const keysOf = (batches: { batch: Prepared[] }[]) =>
  new Set(batches.flatMap(({ batch }) => batch.map(({ key }) => key)));

type Access<T> = {
  mode: IDBTransactionMode;
  validate: () => void;
  strict?: boolean;
  started?: Write['started'];
  work: (store: IDBObjectStore, place: Place) => Promise<T>;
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
      ...('value' in change && {
        value: detached(change.value),
        revision: crypto.randomUUID(),
      }),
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
    const workspace = requireWorkspaceData(binding).id;
    // A handle stays with the account that opened it.
    const scopeAccount = account();
    const session = binding.session;
    const locatePlace = (): Place => {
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
          return locatePlace();
        } catch {
          return undefined;
        }
      },
      async access<T>({ mode, validate, strict, started, work }: Access<T>) {
        for (;;) {
          validate();
          const place = locatePlace();
          const result = await transactAt(
            place,
            mode,
            store => work(store, place),
            {
              strict,
              started,
              ready() {
                validate();
                return isAt(place, locatePlace());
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

    /** Journals that this handle has tried to save. */
    const tried = new Set<string>();

    /** Whether the batch of a page that has ended can be saved now. */
    const isPending = ({ id, version: from, offered }: SavedJournal) =>
      from > 0 &&
      !offered &&
      !isLive(id[1]) &&
      !tried.has(String(id)) &&
      canRead(from);

    const canRead = (from: number) =>
      from === version || (from < version && !!convert);

    const converted = (batch: Prepared[], from: number) =>
      from === version || !convert
        ? batch
        : batch.map(change =>
            change.value === undefined
              ? change
              : { ...change, value: convert(change.key, change.value, from) }
          );

    async function run<T>(
      mode: IDBTransactionMode,
      work: (
        data: StoredCollection,
        touched: Set<string>,
        journals: SavedJournal[],
        place: Place
      ) => Promise<T>,
      // The first access may change the version of the collection. A writer
      // may also create it again, and finishes its batches after teardown. No
      // read result or migration callback is exposed after that.
      {
        first = false,
        accepted = false,
        write,
      }: { first?: boolean; accepted?: boolean; write?: Write } = {}
    ): Promise<T> {
      const validate = accepted ? checkInstallation : guard;
      if (!accepted) {
        await waitForAccepted(scope);
      }
      const access = { validate, started: write?.started };
      for (;;) {
        let touched = new Set<string>();
        let journals: SavedJournal[] = [];
        const { value, ...place } = await scope.access({
          ...access,
          mode,
          strict: accepted,
          work: async (store, place) => {
            touched = new Set();
            const data = new StoredCollection(store, [place.workspace, name]);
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
            }
            journals = mode === 'readonly' ? [] : await data.journals();
            if (journals.some(isPending)) {
              return undefined;
            }
            for (const journal of journals) {
              data.expireJournal(journal);
            }
            const result = await work(data, touched, journals, place);
            validate();
            return { result };
          },
        });
        if (mode === 'readonly') {
          validate();
        } else {
          // The data is on disk. Whatever happened since, this did not fail.
          changed({ ...prefixed(place), keys: [...touched] });
          if (first) {
            journals.filter(({ offered }) => offered).forEach(offer);
          }
        }
        if (value) {
          return value.result;
        }
        // What was stored before comes first, as if its page had not ended.
        // Without it, for example on a full disk, the rest must still work.
        try {
          await replay(access);
        } catch (error) {
          console.warn('Could not save plugin data of a closed page', error);
        }
      }
    }

    const prefixed = ({ db, workspace }: Place) => ({
      db,
      prefix: [workspace, name] as Prefix,
    });

    /**
     * Writes everything, or nothing if a revision is not the expected one.
     * `older` are the journals that stay and must not replace this later.
     */
    async function save(
      data: StoredCollection,
      touched: Set<string>,
      batch: Prepared[],
      older: Iterable<SavedJournal> = [],
      writer?: string
    ) {
      const depth = await data.depth();
      const items = new Map<string, Awaited<ReturnType<typeof data.item>>>();
      for (const { key, expected: revision, base } of batch) {
        const expected = revision === undefined ? base : revision;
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
      const keys = keysOf([{ batch }]);
      for (const journal of older) {
        data.replaceInJournal(journal, keys, writer);
      }
      return batch.map(({ key, value, revision }) => {
        touched.add(key);
        if (value === undefined) {
          data.delete(key, items.get(key));
          return null;
        }
        return data.write(key, value, items.get(key), depth, revision);
      });
    }

    /** Save what pages that ended could only store as a journal. */
    async function replay(access: Pick<Access<void>, 'validate' | 'started'>) {
      let touched = new Set<string>();
      let conflicts: SavedJournal[] = [];
      const seen = new Set<string>();
      try {
        const place = await scope.access({
          ...access,
          mode: 'readwrite',
          strict: true,
          async work(store, { workspace }) {
            touched = new Set();
            conflicts = [];
            const data = new StoredCollection(store, [workspace, name]);
            if ((await data.version()) !== version) {
              return;
            }
            const journals = await data.journals();
            const older: SavedJournal[] = [];
            for (const [index, journal] of journals.entries()) {
              if (!isPending(journal)) {
                older.push(journal);
                continue;
              }
              const { id, version: from } = journal;
              seen.add(String(id));
              // A writer's later batches do not know a revision that this one
              // gets.
              const replaced = keysOf(
                journals.slice(index + 1).filter(later => later.id[1] === id[1])
              );
              let batch = remaining(journal).filter(
                ({ key }) => !replaced.has(key)
              );
              try {
                batch = converted(batch, from);
              } catch (error) {
                // Like claimed records, it waits for a release that can.
                console.warn('Could not migrate older plugin data', error);
                older.push(journal);
                continue;
              }
              try {
                await save(data, touched, batch, older, id[1]);
                data.deleteJournal(id);
              } catch (error) {
                if (!isConflict(error)) {
                  throw error;
                }
                // It stays on the disk until the user has decided.
                data.offerJournal(journal);
                older.push(journal);
                conflicts.push(journal);
              }
            }
          },
        });
        changed({ ...prefixed(place), keys: [...touched] });
        conflicts.forEach(offer);
      } finally {
        for (const id of seen) {
          tried.add(id);
        }
      }
    }

    /** Someone else changed the same keys after this batch was made. */
    function offer(journal: SavedJournal) {
      const { id, version: from } = journal;
      const key = String(id);
      const batch = remaining(journal);
      if (!owner || !batch.length || offers.has(key) || isLive(id[1])) {
        return;
      }
      offers.add(key);
      const done = () => {
        offers.delete(key);
        notice.dispose();
      };
      const notice = owner.unsaved({
        collection: name,
        error: newerData(),
        current: () => batch,
        async retry() {
          await accept(scope, () =>
            run(
              'readwrite',
              async (data, touched, journals) => {
                const saved = journals.find(other => String(other.id) === key);
                // Otherwise it was decided elsewhere.
                if (saved && saved.version > 0) {
                  if (!canRead(from)) {
                    throw wrongVersion(from);
                  }
                  const rest = converted(remaining(saved), from);
                  const older = journals.filter(other => other !== saved);
                  await save(data, touched, rest, older);
                  data.deleteJournal(id);
                }
              },
              { accepted: true }
            )
          );
          done();
        },
        discard() {
          updateJournals(data => data.giveUpJournal(id)).catch(error =>
            console.warn('Could not delete a journal', error)
          );
          done();
        },
      });
    }

    const updateJournals = (work: (data: StoredCollection) => void) =>
      accept(scope, () =>
        scope.access({
          mode: 'readwrite',
          validate: checkInstallation,
          work: async (store, { workspace }) =>
            work(new StoredCollection(store, [workspace, name])),
        })
      );

    const find = (journals: SavedJournal[], id: JournalId) =>
      journals.find(other => String(other.id) === String(id));

    /**
     * What to save of a writer's batch. Undefined if another page has saved its
     * journal. Nobody can add that journal after this transaction.
     */
    function claim(
      data: StoredCollection,
      { id, batch, journal }: Unsaved,
      saved: SavedJournal | undefined,
      place: Place
    ) {
      if (!saved && journal && (isAt(journal, place) || isCopied(id))) {
        return undefined;
      }
      if (saved) {
        data.deleteJournal(id);
      } else {
        data.precedeJournal(id);
      }
      return saved && saved.version > 0 ? remaining(saved) : batch;
    }

    /** Save the batches that failed before, as far as they still count. */
    async function saveEarlier(
      data: StoredCollection,
      touched: Set<string>,
      write: Write,
      journals: SavedJournal[],
      place: Place
    ) {
      const [at, writer] = write.id;
      const outcome: Outcome['earlier'] = new Map();
      const earlier = write.earlier();
      const others = journals.filter(({ id }) => id[1] !== writer);
      for (const { id } of journals) {
        // The rest was saved, or belongs to commits that were rejected.
        const isOld = id[1] === writer && id[0] < at;
        if (isOld && !earlier.some(item => item.id[0] === id[0])) {
          data.deleteJournal(id);
        }
      }
      for (const [index, item] of earlier.entries()) {
        const { id } = item;
        const saved = find(journals, id);
        const conflict =
          item.conflict ?? (saved && isRefused(saved) && newerData());
        if (conflict && !write.isRetry) {
          outcome.set(item, { conflict });
          if (
            item.journal &&
            !saved &&
            !isAt(item.journal, place) &&
            !isCopied(id)
          ) {
            const { batch } = item;
            data.addJournal(id, { version, batch, offered: true });
          }
          continue;
        }
        const claimed = claim(data, item, saved, place);
        const replaced = keysOf([...earlier.slice(index + 1), write]);
        try {
          if (claimed) {
            const batch = claimed.filter(({ key }) => !replaced.has(key));
            await save(data, touched, batch, others, writer);
          }
          outcome.set(item, {});
        } catch (error) {
          if (!claimed || !isConflict(error)) {
            throw error;
          }
          outcome.set(item, { conflict: error });
          data.deleteJournal(id);
          if (item.journal || saved) {
            data.addJournal(id, { version, batch: claimed, offered: true });
          }
        }
      }
      return outcome;
    }

    /** What the collection has now, for changes that name no revision. */
    async function revisions(batch: Prepared[]) {
      const { value } = await scope.access({
        mode: 'readonly',
        validate: checkInstallation,
        async work(store, { workspace }) {
          const data = new StoredCollection(store, [workspace, name]);
          const found = new Map<string, string | null>();
          for (const { key, expected } of batch) {
            if (expected === undefined) {
              found.set(key, (await data.item(key))?.revision ?? null);
            }
          }
          return found;
        },
      });
      return value;
    }

    async function saveBatch(first: boolean, write: Write): Promise<Outcome> {
      const { id, batch } = write;
      const options = { first, accepted: true, write };
      let place: Place | undefined;
      const work = async (
        data: StoredCollection,
        touched: Set<string>,
        journals: SavedJournal[],
        current: Place
      ): Promise<Outcome> => {
        place = current;
        const earlier = await saveEarlier(
          data,
          touched,
          write,
          journals,
          current
        );
        if (!batch.length) {
          return { earlier, revisions: [] };
        }
        const saved = find(journals, id);
        if (saved && saved.version < 0) {
          throw newerData();
        }
        const claimed = claim(data, write, saved, current);
        if (!claimed) {
          const known = batch.map(({ revision }) => revision ?? null);
          return { earlier, revisions: known };
        }
        const waiting = [...earlier].flatMap(([item, { conflict }]) =>
          conflict ? (find(journals, item.id) ?? []) : []
        );
        const others = journals.filter(other => other.id[1] !== id[1]);
        const older = [...others, ...waiting];
        const revisions = await save(data, touched, claimed, older, id[1]);
        return { earlier, revisions };
      };
      try {
        const outcome = await run('readwrite', work, options);
        await leaveOldPlace([write, ...outcome.earlier.keys()], place);
        return outcome;
      } catch (error) {
        if (!isConflict(error)) {
          write.found = await revisions(batch).catch(() => undefined);
        }
        throw error;
      }
    }

    /** The workspace has moved. These batches are in its new place now. */
    async function leaveOldPlace(batches: Unsaved[], place?: Place) {
      for (const item of batches) {
        if (item.journal && place && !isAt(item.journal, place)) {
          await deleteJournal(item).catch(error =>
            console.warn('Could not delete a journal', error)
          );
          item.journal = place;
        }
      }
    }

    async function deleteJournal({ id, journal = scope.find() }: Unsaved) {
      if (journal) {
        checkInstallation();
        await transact(journal.db, 'readwrite', async store =>
          new StoredCollection(store, [journal.workspace, name]).deleteJournal(
            id
          )
        );
      }
    }

    /** Hear about saved changes of this collection from any window. */
    const watch = (fn: (event: LocalEvent) => void) =>
      savedChanges.subscribe(event => {
        const place = scope.find();
        if (
          place?.db === event.db &&
          place.workspace === event.prefix[0] &&
          event.prefix[1] === name
        ) {
          return fn({ keys: [...event.keys], local: event.local });
        }
      });

    return {
      scope,
      open: () => run('readwrite', async () => {}, { first: true }),
      /** Create or convert the collection for a writer. */
      initialize: () =>
        accept(scope, () =>
          run('readwrite', async () => {}, { first: true, accepted: true })
        ),
      /** Save a batch. Later calls do not convert the collection again. */
      accept: (first: boolean, write: Write) =>
        accept(scope, () => saveBatch(first, write)),
      forget: (item: Unsaved) => accept(scope, () => deleteJournal(item)),
      /** Store the batch without reading anything first. */
      async journal(
        connection: ReturnType<typeof keepOpen>,
        id: JournalId,
        journal: Omit<Journal, 'version'>,
        interrupt: () => void
      ): Promise<Place | undefined> {
        const target = scope.find();
        if (target?.db !== connection.name) {
          return undefined;
        }
        checkInstallation();
        const prefix: Prefix = [target.workspace, name];
        const isStored = await connection.writeNow(
          store =>
            new StoredCollection(store, prefix).addJournal(id, {
              ...journal,
              version,
            }),
          interrupt
        );
        return isStored ? target : undefined;
      },
      watch,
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
          return run('readwrite', (data, touched, journals) =>
            save(data, touched, batch, journals)
          );
        },
        onDidChange(fn: (event: LocalEvent) => void) {
          guard();
          const notify = owner?.lifetime.timed('event:storage.local', fn) ?? fn;
          const stop = watch(notify);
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
        work: (store, place) => collections(store, place.workspace),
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
          async work(store, place) {
            const data = new StoredCollection(store, [place.workspace, name]);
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
      const save = async (write: Write) => {
        const outcome = await target.accept(!opened, write);
        opened = true;
        if (current() && connection.name !== current()) {
          // The workspace became a cloud workspace.
          connection.dispose();
          connection = keepOpen(current());
        }
        return outcome;
      };
      if (options?.migrate) {
        // Convert while the plugin runs. The first commit reports a failure.
        target.initialize().then(
          () => (opened = true),
          () => {}
        );
      }
      return createWriter({
        collection: name,
        capture,
        prepare,
        save,
        journal: (...args) => target.journal(connection, ...args),
        forget: target.forget,
        watch: fn => target.watch(({ keys }) => fn(keys)),
        released: () => connection.dispose(),
        check: target.scope.guard,
        signals: [target.scope.session, plugin],
        unsaved: owner?.unsaved.bind(owner),
      });
    },
  };
}
