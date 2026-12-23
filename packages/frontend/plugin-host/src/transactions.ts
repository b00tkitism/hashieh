import * as Y from 'yjs';

import { PluginError } from './errors';

export type TransactOptions = {
  undo?: 'step' | 'merge' | 'none';
  mergeKey?: string;
};
type Write = { id: string; undo: 'step' | 'merge' | 'none'; key?: string };
type Failure = { id: string; changes: Changes; depth: number };
type Chain = {
  count: number;
  /** Of the change whose listeners are running now. */
  depth: number;
  depths: WeakMap<Y.Transaction, number>;
  stopped: boolean;
  failed: Failure[];
};
type Changes = {
  insertions: ReturnType<typeof Y.createDeleteSet>;
  deletions: ReturnType<typeof Y.createDeleteSet>;
};

// The inline editor keeps the caret with the text around it for edits that
// carry this mark, as it does for edits from other devices. For its own edits
// it sets the caret itself. See inline/services/render.ts in BlockSuite.
export const externalEdit = 'blocksuite:external-edit';
// The editor must not choose a frame again for elements that come back. See
// frame-manager.ts in BlockSuite.
const rollback = 'blocksuite:rollback';

// Two listeners that answer each other would otherwise freeze the app. A write
// in a listener is one level deeper than the change it answers.
const maxDepth = 1000;
// Yjs calls itself for each transaction that listeners start. After some 3000
// the stack overflows, in the middle of what the user was doing.
const maxCount = 2000;

const writes = new WeakMap<Y.Transaction, Write>();
// The running write of `transact`, with what to do before it ends.
type Running = { undoable: boolean; finish: ((changed: boolean) => void)[] };
const writing = new WeakMap<Y.Doc, Running>();
const histories = new WeakMap<Y.Doc, Map<Y.UndoManager, History>>();
const chains = new WeakMap<Y.Doc, Chain>();
const reverters = new WeakMap<Y.Doc, Y.UndoManager>();

// Decides how each plugin transaction enters one editor's Undo history. The
// transaction reaches the history only after its callback has returned, and
// later still if it was started in a change listener.
class History {
  count = 0;
  private scopedRoots = 0;
  // Yjs searches the whole undo scope on each addToScope. Re-adding all
  // previous block maps for every new record makes incremental edits cubic.
  private readonly registered = new Set<string>();
  private last?: { item: unknown; id: string; key?: string };
  private before = 0;
  private set = 0;

  constructor(
    private readonly doc: Y.Doc,
    private readonly manager: Y.UndoManager
  ) {}

  private get top() {
    return this.manager.undoStack.at(-1);
  }

  // Snapshot imports and remote updates can introduce new roots after mount.
  // Scope them before the undo manager inspects the next local transaction,
  // including the transaction that first writes (or deletes) their data.
  scope() {
    const { doc, manager, registered } = this;
    if (this.scopedRoots === doc.share.size) {
      return;
    }
    for (const key of doc.share.keys()) {
      if (key.startsWith('ext:') && !registered.has(key)) {
        manager.addToScope(doc.getMap(key));
        registered.add(key);
      }
    }
    this.scopedRoots = doc.share.size;
  }

  begin({ id, undo, key }: Write) {
    const { manager, last } = this;
    this.before = manager.lastChange;
    const join =
      undo === 'merge' &&
      last !== undefined &&
      last.item === this.top &&
      last.id === id &&
      last.key === key;
    // Yjs appends to the last step if that is recent enough.
    this.set = join ? Infinity : 0;
    manager.lastChange = this.set;
    manager.trackedOrigins.add(id);
  }

  end({ id, undo, key }: Write) {
    const { manager } = this;
    manager.trackedOrigins.delete(id);
    if (manager.lastChange === this.set) {
      // Nothing was recorded, so what the user types next stays one step.
      manager.lastChange = this.before;
      return;
    }
    manager.stopCapturing();
    this.last = undo === 'merge' ? { item: this.top, id, key } : undefined;
  }
}

/** Include plugin data that exists now in the Undo history of every editor. */
export function scopeData(doc: Y.Doc) {
  histories.get(doc)?.forEach(history => history.scope());
}

/** Let Undo in this editor cover plugin data and the writes of `transact`. */
export function attachHistory(doc: Y.Doc, manager: Y.UndoManager) {
  const active = histories.get(doc) ?? new Map<Y.UndoManager, History>();
  const history = active.get(manager) ?? new History(doc, manager);
  history.count++;
  active.set(manager, history);
  histories.set(doc, active);
  history.scope();
  return () => {
    if (--history.count === 0) {
      active.delete(manager);
    }
  };
}

/** Watch one document for as long as plugins may write to it. */
export function followWrites(doc: Y.Doc) {
  const recorded = (transaction: Y.Transaction) => {
    const write = writes.get(transaction);
    return write && write.undo !== 'none' && transaction.changed.size
      ? write
      : undefined;
  };
  const begin = (transaction: Y.Transaction) => {
    if (!transaction.local) {
      return;
    }
    scopeData(doc);
    const write = recorded(transaction);
    if (write) {
      histories.get(doc)?.forEach(history => history.begin(write));
    }
  };
  const end = (transaction: Y.Transaction) => {
    const write = recorded(transaction);
    if (write) {
      histories.get(doc)?.forEach(history => history.end(write));
    }
  };
  doc.on('beforeObserverCalls', begin);
  doc.on('afterTransactionCleanup', end);
  return () => {
    doc.off('beforeObserverCalls', begin);
    doc.off('afterTransactionCleanup', end);
  };
}

function writeOptions(id: string, options: TransactOptions = {}): Write {
  const { undo = 'step', mergeKey } = options;
  if (
    !['step', 'merge', 'none'].includes(undo) ||
    !['undefined', 'string'].includes(typeof mergeKey)
  ) {
    throw new PluginError('invalid', 'Invalid transaction options');
  }
  return { id, undo, key: mergeKey };
}

// Yjs runs listeners of nested and chained transactions one after another and
// only then returns. This is the state of one such run. It includes the reverts
// of failed writes, because listeners can answer those too.
function chain(doc: Y.Doc) {
  const current = chains.get(doc);
  if (current) {
    return current;
  }
  const run: Chain = {
    count: 0,
    depth: 0,
    depths: new WeakMap(),
    stopped: false,
    failed: [],
  };
  // Also for transactions of the app, which can be part of a loop.
  const started = (transaction: Y.Transaction) => {
    run.count++;
    run.depths.set(transaction, run.depth + 1);
  };
  const observed = (transaction: Y.Transaction) => {
    run.depth = run.depths.get(transaction) ?? 0;
  };
  doc.on('beforeTransaction', started);
  doc.on('beforeObserverCalls', observed);
  doc.once('afterAllTransactions', () => {
    try {
      revert(doc, run);
    } finally {
      doc.off('beforeTransaction', started);
      doc.off('beforeObserverCalls', observed);
      chains.delete(doc);
    }
  });
  chains.set(doc, run);
  return run;
}

/**
 * Run a plugin's writes as one transaction. If the callback throws, the
 * document keeps none of them and no Undo history records them.
 */
export function transact(
  doc: Y.Doc,
  id: string,
  fn: () => void,
  options?: TransactOptions
) {
  const write = writeOptions(id, options);
  // Two handles may share one Y.Doc. A nested write would inherit the
  // outer plugin's origin and disturb its undo boundary.
  if (writing.has(doc)) {
    throw new PluginError('invalid', 'Nested transaction');
  }
  const run = chain(doc);
  run.stopped ||= run.depth >= maxDepth || run.count >= maxCount;
  if (run.stopped) {
    throw new PluginError(
      'limit',
      'Change listeners started too many transactions. Do not answer your own changes, and group writes'
    );
  }
  doc.transact(transaction => {
    // The app can also be in the middle of a transaction of its own.
    const own = transaction.origin === id && !writes.has(transaction);
    if (own) {
      writes.set(transaction, write);
      transaction.meta.set(externalEdit, true);
    }
    const since = position(transaction);
    const running: Running = { undoable: write.undo !== 'none', finish: [] };
    writing.set(doc, running);
    try {
      fn();
      const changed = transaction.changed.size > 0;
      running.finish.forEach(finish => finish(changed));
    } catch (error) {
      const changes = changesSince(transaction, since);
      if (own) {
        writes.delete(transaction);
      }
      if (own && keep(transaction, changes)) {
        const depth = run.depths.get(transaction) ?? 0;
        run.failed.push({ id, changes, depth });
      } else {
        undo(doc, transaction, changes);
      }
      throw error;
    } finally {
      writing.delete(doc);
    }
  }, id);
}

/**
 * The write of `transact` that is running on the document, and whether it is to
 * become an Undo step. Functions added to `finish` run before it ends, as part
 * of the same step, and learn whether anything else changed. They do not run if
 * the write fails.
 */
export const runningWrite = (doc: Y.Doc) => writing.get(doc);

function position({ doc, deleteSet }: Y.Transaction) {
  return {
    clock: Y.getState(doc.store, doc.clientID),
    deleted: new Map(
      [...deleteSet.clients].map(([client, items]) => [client, items.length])
    ),
  };
}

function changesSince(
  { doc, deleteSet }: Y.Transaction,
  since: ReturnType<typeof position>
): Changes {
  const insertions = Y.createDeleteSet();
  const deletions = Y.createDeleteSet();
  const { clock } = since;
  const len = Y.getState(doc.store, doc.clientID) - clock;
  if (len) {
    insertions.clients.set(doc.clientID, [{ clock, len }]);
  }
  for (const [client, items] of deleteSet.clients) {
    // Yjs merges the entries of a set in place. These belong to both.
    const added = items
      .slice(since.deleted.get(client) ?? 0)
      .map(({ clock, len }) => ({ clock, len }));
    if (added.length) {
      deletions.clients.set(client, added);
    }
  }
  // Yjs looks positions up in a sorted set.
  return { insertions, deletions: Y.mergeDeleteSets([deletions]) };
}

// Yjs frees deleted content at the end of a transaction, and with it the link
// that the user's own Undo history follows to the restored copy. Returns
// whether whole shared objects, such as blocks, came or went.
function keep(transaction: Y.Transaction, changes: Changes) {
  let objects = false;
  Y.iterateDeletedStructs(transaction, changes.insertions, struct => {
    objects ||=
      struct instanceof Y.Item && struct.content instanceof Y.ContentType;
  });
  Y.iterateDeletedStructs(transaction, changes.deletions, struct => {
    if (
      struct instanceof Y.Item &&
      !Y.isDeleted(changes.insertions, struct.id)
    ) {
      struct.keep = true;
      objects ||= struct.content instanceof Y.ContentType;
    }
  });
  return objects;
}

function undo(doc: Y.Doc, transaction: Y.Transaction, changes: Changes) {
  keep(transaction, changes);
  const roots = new Set<Y.AbstractType<unknown>>();
  for (const set of [changes.insertions, changes.deletions]) {
    Y.iterateDeletedStructs(transaction, set, struct => {
      if (!(struct instanceof Y.Item)) {
        return;
      }
      let type = struct.parent as Y.AbstractType<unknown>;
      while (type._item) {
        type = type._item.parent as Y.AbstractType<unknown>;
      }
      roots.add(type);
    });
  }
  let manager = reverters.get(doc);
  if (!manager) {
    manager = new Y.UndoManager([], { doc, captureTransaction: () => false });
    reverters.set(doc, manager);
  }
  manager.scope = [...roots];
  manager.undoStack.push({ ...changes, meta: new Map() });
  manager.undo();
}

// The editor learns about blocks and canvas elements from added and removed
// keys. One that came and went, or went and came back, within a transaction
// would leave it with a dead model. So these are restored in a transaction of
// their own, once every listener and device has seen the first one.
function revert(doc: Y.Doc, run: Chain) {
  const errors: unknown[] = [];
  // The last one first. A listener that fails here adds another one.
  for (let next = run.failed.pop(); next; next = run.failed.pop()) {
    const { id, changes, depth } = next;
    try {
      doc.transact(transaction => {
        // The plugin wrote only once, and listeners answer that write.
        run.count--;
        run.depths.set(transaction, depth + 1);
        transaction.meta.set(externalEdit, true);
        transaction.meta.set(rollback, true);
        undo(doc, transaction, changes);
      }, id);
    } catch (error) {
      // A broken listener must not keep the other failed writes in the note.
      errors.push(error);
    }
  }
  if (errors.length) {
    throw errors[0];
  }
}
