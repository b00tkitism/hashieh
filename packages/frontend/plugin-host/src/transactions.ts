import { keepPositionsRight, transferHooks } from '@blocksuite/affine/store';
import * as Y from 'yjs';

import { BlockTree } from './block-tree';
import { errorText, PluginError } from './errors';
import { isTextRoot } from './shared-text';
import { dropTransfers, transfersOf } from './transfers';

export type TransactOptions = {
  undo?: 'step' | 'merge' | 'none';
  mergeKey?: string;
};
type Write = { id: string; undo: 'step' | 'merge' | 'none'; key?: string };
type Changed = Y.Transaction['changed'];
type Shared = Parameters<Changed['get']>[0];
type Chain = {
  count: number;
  /** Of the change whose listeners are running now. */
  depth: number;
  depths: WeakMap<Y.Transaction, number>;
  stopped: boolean;
};

// The inline editor keeps the caret with the text around it for edits that
// carry this mark, as it does for edits from other devices. For its own edits
// it sets the caret itself. See inline/services/render.ts in BlockSuite.
export const externalEdit = 'blocksuite:external-edit';

// Two listeners that answer each other would otherwise freeze the app. A write
// in a listener is one level deeper than the change it answers.
const maxDepth = 1000;
// Yjs calls itself for each transaction that listeners start. After some 3000
// the stack overflows, in the middle of what the user was doing.
const maxCount = 2000;

const writes = new WeakMap<Y.Transaction, Write>();
// The running write of `transact`, with what to do before it ends.
type Running = {
  undoable: boolean;
  /** Something wrote into blocks without their models. */
  isDirect: boolean;
  /** Why it cannot succeed, whatever the plugin still does. */
  broken?: PluginError;
  finish: ((changed: boolean) => void)[];
  failed: (() => void)[];
};
const writing = new WeakMap<Y.Doc, Running>();
const histories = new WeakMap<Y.Doc, Map<Y.UndoManager, History>>();
const chains = new WeakMap<Y.Doc, Chain>();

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
      const isText = isTextRoot(key);
      if ((isText || key.startsWith('ext:')) && !registered.has(key)) {
        manager.addToScope(isText ? doc.getText(key) : doc.getMap(key));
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
// only then returns. This is the state of one such run.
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
    doc.off('beforeTransaction', started);
    doc.off('beforeObserverCalls', observed);
    chains.delete(doc);
  });
  chains.set(doc, run);
  return run;
}

/**
 * Run a plugin's writes as one transaction. If the callback throws, the
 * document is as if it had never run, here and on every other device.
 */
export function transact(
  doc: Y.Doc,
  id: string,
  fn: () => void,
  options?: TransactOptions
) {
  const write = writeOptions(id, options);
  // Undo and Redo run their listeners before they return. A step of its own
  // would then lie on top of the step that Redo has to bring back, or clear it.
  // This includes other editors, whose history has the same note.
  for (const { undoing, redoing } of histories.get(doc)?.keys() ?? []) {
    if (undoing || redoing) {
      write.undo = 'none';
    }
  }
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
  keepPositionsRight(doc);
  doc.transact(transaction => {
    // The app can also be in the middle of a transaction of its own.
    const own = transaction.origin === id && !writes.has(transaction);
    if (own) {
      writes.set(transaction, write);
      transaction.meta.set(externalEdit, true);
    }
    const since = remember(transaction);
    const running: Running = {
      undoable: write.undo !== 'none',
      isDirect: false,
      finish: [],
      failed: [],
    };
    writing.set(doc, running);
    try {
      fn();
      if (running.broken) {
        throw running.broken;
      }
      const changed = transaction.changed.size > 0;
      running.finish.forEach(finish => finish(changed));
      if (running.isDirect) {
        // Models can answer with writes of their own.
        writing.delete(doc);
        refreshModels(transaction, new Map(transaction.changed));
      }
    } catch (error) {
      if (own) {
        writes.delete(transaction);
      }
      const touched = rollBack(transaction, since);
      BlockTree.rolledBack(doc);
      running.failed.forEach(failed => failed());
      // Models can answer with writes of their own.
      writing.delete(doc);
      refreshModels(transaction, touched);
      throw error;
    } finally {
      since.stop();
      writing.delete(doc);
    }
  }, id);
}

// Otherwise a method of the store would return as if it had done its work.
transferHooks.writeFailed.add((doc, error) => {
  if (writing.has(doc)) {
    throw error;
  }
});

/** Grows with everything that a transaction does. */
function extentOf({ doc, deleteSet }: Y.Transaction) {
  let extent = Y.getState(doc.store, doc.clientID);
  deleteSet.clients.forEach(({ length }) => (extent += length));
  return extent;
}

/**
 * The methods of a plugin's handle, with its errors for all that the app or Yjs
 * cannot do. If a method was already writing when it failed, a part of its work
 * is in the note. Then the whole write of `transact` fails at its end, even if
 * the plugin catches the error and goes on.
 */
export function wholeWrites<T extends object>(doc: Y.Doc | null, api: T): T {
  const wrap =
    (method: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) => {
      const running = doc && writing.get(doc);
      const transaction = doc?._transaction;
      if (!running || !transaction) {
        return method(...args);
      }
      const before = extentOf(transaction);
      try {
        return method(...args);
      } catch (error) {
        const failure =
          error instanceof PluginError
            ? error
            : new PluginError(
                'unavailable',
                `The app could not do this: ${errorText(error)}`,
                { cause: error }
              );
        if (extentOf(transaction) !== before) {
          running.broken ??= failure;
        }
        throw failure;
      }
    };
  const methods = Object.getOwnPropertyDescriptors(api);
  for (const property of Object.values<PropertyDescriptor>(methods)) {
    if (typeof property.value === 'function') {
      property.value = wrap(property.value);
    }
  }
  return Object.defineProperties({}, methods) as T;
}

/**
 * The write of `transact` that is running on the document, and whether it is to
 * become an Undo step. Functions added to `finish` run before it ends, as part
 * of the same step, and learn whether anything else changed. If the write
 * fails, those in `failed` run instead, once the document is as it was.
 */
export const runningWrite = (doc: Y.Doc) => writing.get(doc);

/**
 * Call this when a write of `transact` changes shared data inside of blocks
 * itself. The models of an open editor take such changes from other devices,
 * but expect local ones to go through them, and are told before it ends.
 */
export function writesDirectly(doc: Y.Doc | null) {
  const running = doc && writing.get(doc);
  if (running) {
    running.isDirect = true;
  }
}

type Before = ReturnType<typeof remember>;

const merge = (target: Changed, changed: Changed) =>
  changed.forEach((keys, type) =>
    target.set(type, new Set([...(target.get(type) ?? []), ...keys]))
  );

/** What `rollBack` needs to know. The app may have written before in it. */
function remember(transaction: Y.Transaction) {
  const { doc, changed, deleteSet } = transaction;
  const before: Changed = new Map();
  merge(before, changed);
  // Yjs forgets what changed in an object when the object is deleted.
  const dropped: Changed = new Map();
  changed.delete = type => {
    const keys = changed.get(type);
    if (keys) {
      merge(dropped, new Map([[type, keys]]));
    }
    return Map.prototype.delete.call(changed, type);
  };
  return {
    clock: Y.getState(doc.store, doc.clientID),
    deleted: new Map(
      [...deleteSet.clients].map(([client, items]) => [client, items.length])
    ),
    changed: before,
    dropped,
    transfers: transfersOf(transaction)?.length ?? 0,
    stop: () => Reflect.deleteProperty(changed, 'delete'),
  };
}

// An opposite edit, such as Undo in Yjs makes, is not the same as no edit. It
// sends copies of all it restores to every device, competes with what others
// write at the same time, and takes text out of reach of the user's own Undo
// steps. But a transaction that is still running was not seen by any listener,
// history or device, and Yjs has not freed or merged anything. So everything
// since `before` is taken out of the document itself: deletions are only marks,
// and what was inserted last is unlinked first. For Yjs, nothing has happened.
// Notes hold no subdocuments, so there are none to restore.
//
// Returns what the callback had changed.
function rollBack(transaction: Y.Transaction, before: Before) {
  const { doc, changed, deleteSet, _mergeStructs: splits } = transaction;
  const { store, clientID } = doc;
  const touched = before.dropped;
  merge(touched, changed);
  changed.clear();
  merge(changed, before.changed);
  dropTransfers(transaction, before.transfers);

  const resize = (item: Y.Item, count: number) => {
    const parent = item.parent as Shared;
    if (item.countable && item.parentSub === null) {
      parent._length += count * item.length;
    }
    // Cached positions in a list.
    if (parent._searchMarker) {
      parent._searchMarker.length = 0;
    }
    return parent;
  };
  const restored: Y.Item[] = [];
  const deletions = Y.createDeleteSet();
  for (const [client, items] of deleteSet.clients) {
    const kept = before.deleted.get(client) ?? 0;
    deletions.clients.set(client, items.splice(kept));
    if (!kept) {
      deleteSet.clients.delete(client);
    }
  }
  Y.iterateDeletedStructs(transaction, deletions, item => {
    if (item instanceof Y.Item) {
      item.deleted = false;
      resize(item, 1);
      restored.push(item);
    }
  });

  const structs = store.clients.get(clientID) ?? [];
  for (
    let item = structs.at(-1);
    item && item.id.clock >= before.clock;
    item = structs.at(-1)
  ) {
    structs.pop();
    if (!(item instanceof Y.Item)) {
      continue;
    }
    const { left, right, parentSub, content } = item;
    const parent = resize(item, -1);
    // Yjs does not report a write to an object that was deleted before.
    merge(touched, new Map([[parent, new Set([parentSub])]]));
    if (right) {
      right.left = left;
    }
    if (left) {
      left.right = right;
    } else if (parentSub === null) {
      parent._start = right;
    }
    // The last value of a key is the current one.
    if (parentSub !== null && !right) {
      if (left) {
        parent._map.set(parentSub, left);
      } else {
        parent._map.delete(parentSub);
      }
    }
    item.deleted = true;
    if (content instanceof Y.ContentType) {
      // Whoever kept the object must not write to a place that is gone.
      content.type.doc = null;
    }
  }
  if (!structs.length) {
    store.clients.delete(clientID);
  }
  // Yjs joins the parts of split content again, and looks these up for that.
  const parts = splits.filter(
    ({ id }) => id.client !== clientID || id.clock < before.clock
  );
  splits.length = 0;
  parts.forEach(part => splits.push(part));
  // Nor does it notice when a key is taken off a deleted object, although the
  // model of the object has lost it. So these are read again completely.
  for (const { parent, content } of restored) {
    if (content instanceof Y.ContentType && !isNative(content.type)) {
      const { type } = content;
      const keys = type instanceof Y.Map ? [...type.keys()] : [];
      const inBlock = !!(parent as Shared)._item;
      // The other fields of a block itself are not part of its model.
      const read = keys.filter(key => inBlock || key.startsWith('prop:'));
      merge(touched, new Map([[type, new Set(read)]]));
    }
  }
  return touched;
}

// Canvas elements lie in a box that BlockSuite marks as native. Their models
// keep no copy, but read the shared data, so they cannot differ from it.
function isNative(type: Shared) {
  for (
    let current: Shared | undefined = type;
    current;
    current = current._item?.parent as Shared | undefined
  ) {
    if (
      current instanceof Y.Map &&
      current.get('type') === '$blocksuite:internal:native$'
    ) {
      return true;
    }
  }
  return false;
}

// The models of blocks and canvas elements take over what is written through
// them at once. Yjs has nothing to report to them after a rollback, so they are
// told to read these values again. `force` is BlockSuite's mark for that. They
// take over and announce only what differs from what they have. In `outdated`
// they leave what is slow and needs doing once, after all of these values.
function refreshModels(transaction: Y.Transaction, touched: Changed) {
  const outdated = new Set<() => void>();
  const source: Y.Transaction = Object.create(transaction, {
    origin: { value: { force: true, outdated } },
  });
  const attempt = (refresh: () => void) => {
    try {
      refresh();
    } catch (error) {
      console.error('Failed to refresh a model:', error);
    }
  };
  for (const [type, keys] of touched) {
    const item = type._item;
    // Listeners of plugins can hang on roots. Models are inside of blocks, and
    // the list of children is not copied before Yjs reports it.
    if (!item || item.deleted || item.parentSub === 'sys:children') {
      continue;
    }
    let event: Y.YEvent<Y.Map<unknown> | Y.Array<unknown>>;
    const again = new Map<string, { action: 'update' | 'delete' }>();
    let delta: object[] = [];
    if (type instanceof Y.Map) {
      const names = [...keys].filter(key => key !== null);
      names.forEach(key =>
        again.set(key, { action: type.has(key) ? 'update' : 'delete' })
      );
      event = new Y.YMapEvent(type, source, new Set(names));
    } else if (type instanceof Y.Array) {
      event = new Y.YArrayEvent(type, source);
      // However long the copy has become.
      delta = [{ delete: Infinity }, { insert: type.toArray() }];
    } else {
      continue;
    }
    Object.assign(event, {
      _keys: again,
      _delta: delta,
      _changes: { added: new Set(), deleted: new Set(), delta, keys: again },
    });
    for (const observer of type._eH.l) {
      attempt(() => observer(event as never, source));
    }
  }
  outdated.forEach(attempt);
}
