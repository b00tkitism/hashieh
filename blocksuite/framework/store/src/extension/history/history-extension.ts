import { signal } from '@preact/signals-core';
import { Subject } from 'rxjs';
import * as Y from 'yjs';

import type { Store } from '../../model';
import { StoreExtension } from '../store-extension';

type HistoryEntry = Y.UndoManager['undoStack'][number];

/** The key in `transaction.meta` for what only follows from other changes. */
const derived = Symbol('derived');

type Change = Pick<HistoryEntry, 'insertions' | 'deletions'>;

/**
 * What a derived change becomes a part of: what it follows from, if that is in the
 * history, or the last change in any case. Or it is an empty text for an editor.
 */
type DerivedStep = 'cause' | 'last' | Y.Text;

/** Whether all it writes is who changed a block, and when. */
function isAboutChange({ changed }: Y.Transaction) {
  return [...changed.values()].every(keys =>
    [...keys].every(key => key?.startsWith('prop:meta:'))
  );
}

/** The key in `stackItem.meta` for what is taken back before Undo or Redo. */
export const derivedStep = 'derived-step';

function createEntry(): HistoryEntry {
  return {
    insertions: Y.createDeleteSet(),
    deletions: Y.createDeleteSet(),
    meta: new Map([[derivedStep, true]]),
  };
}

export class HistoryExtension extends StoreExtension {
  static override readonly key = 'history';

  private readonly _history!: Y.UndoManager;

  private readonly _canRedo = signal(false);

  private readonly _canUndo = signal(false);

  readonly onUpdated = new Subject<void>();

  /** The entry of the transaction that ends now. */
  private _captured: HistoryEntry | null = null;

  /**
   * What has followed from the last Undo or Redo. The next one takes it back
   * first, because the steps know only what they have left themselves. A new step
   * of the user takes it along.
   */
  private _followed: HistoryEntry | null = null;

  /** The empty texts of `placeText` since the last Undo or Redo. */
  private _placed: { text: Y.Text; change: Change }[] = [];

  /** Who made the last change. Without a value it is not in the history. */
  private _cause: 'user' | 'history' | null = null;

  /** Whether Undo or Redo changes the note now. */
  get isRestoring() {
    return this._history.undoing || this._history.redoing;
  }

  /**
   * Whether the user made the last change, and neither Undo or Redo nor another
   * person. What an action has brought along must not come again with them.
   */
  get isAfterAction() {
    return this._cause === 'user' && !this.isRestoring;
  }

  constructor(store: Store) {
    super(store);

    const { spaceDoc, yBlocks } = this.store.doc;
    this._history = new Y.UndoManager([yBlocks], {
      trackedOrigins: new Set([spaceDoc.clientID]),
      captureTransaction: transaction => !transaction.meta.has(derived),
    });
    // From the start, because the history already leaves out what is derived.
    this._history.on('stack-cleared', this._onCleared);
    this._history.on('stack-item-added', this._onCaptured);
    this._history.on('stack-item-updated', this._onCaptured);
    spaceDoc.on('afterTransaction', this._afterTransaction);
  }

  /**
   * Run `fn`, which writes what follows from the note itself, such as a measured
   * height. That is no step of the user. It becomes a part of the step that it
   * follows from, or is taken back before the next Undo or Redo if it follows from
   * one of these.
   *
   * @param isOfUser Whether it follows from what the user did, even if another
   * person has made the last change. Otherwise it then is in no step.
   */
  transactDerived(fn: () => void, isOfUser = false) {
    this._writeDerived(fn, isOfUser ? 'last' : 'cause');
  }

  /**
   * Run `write`, which sets `text`, an empty one that an editor needs to open. It
   * is no step, and it stays when Undo takes back what the user types into it.
   */
  placeText(text: Y.Text, write: () => void) {
    this._writeDerived(write, text);
  }

  private _writeDerived(fn: () => void, step: DerivedStep) {
    const { spaceDoc } = this.store.doc;
    // In a running transaction it is a part of that one anyway.
    if (spaceDoc._transaction) {
      fn();
      return;
    }
    this.store.transact(() => {
      spaceDoc._transaction?.meta.set(derived, step);
      fn();
    }, true);
  }

  // This runs after the history has captured the transaction.
  private readonly _afterTransaction = (transaction: Y.Transaction) => {
    const yBlocks: Y.AbstractType<any> = this.store.doc.yBlocks;
    if (!transaction.changedParentTypes.has(yBlocks)) return;
    if (transaction.meta.has(derived)) {
      this._includeDerived(transaction, transaction.meta.get(derived));
      return;
    }
    const entry = this._captured;
    this._captured = null;
    if (!entry) {
      if (!transaction.local || !isAboutChange(transaction)) this._cause = null;
      return;
    }
    this._cause = this.isRestoring ? 'history' : 'user';
    if (this._cause === 'user') {
      const before = this._history.undoStack.at(-2);
      if (before) {
        this._placed.forEach(({ change }) =>
          this._include(before, change, transaction)
        );
      }
      if (this._followed) this._include(entry, this._followed, transaction);
    }
    this._followed = null;
    this._placed = [];
  };

  private _includeDerived(transaction: Y.Transaction, step: DerivedStep) {
    if (step === 'cause' && !this._cause) return;
    const { undoStack, redoStack } = this._history;
    if (!undoStack.length && !redoStack.length) return;
    const insertions = Y.createDeleteSet();
    transaction.afterState.forEach((end, client) => {
      const clock = transaction.beforeState.get(client) ?? 0;
      if (end > clock) {
        insertions.clients.set(client, [{ clock, len: end - clock }]);
      }
    });
    const change = { insertions, deletions: transaction.deleteSet };
    if (this._cause !== 'history' && !redoStack.length) {
      this._include(undoStack.at(-1)!, change, transaction);
    } else if (step instanceof Y.Text) {
      this._placed.push({ text: step, change });
      this._keep(change, transaction);
    } else {
      this._include((this._followed ??= createEntry()), change, transaction);
    }
  }

  /** Make a change a part of `entry`. */
  private _include(
    entry: HistoryEntry,
    change: Change,
    transaction: Y.Transaction
  ) {
    entry.insertions = Y.mergeDeleteSets([entry.insertions, change.insertions]);
    entry.deletions = Y.mergeDeleteSets([entry.deletions, change.deletions]);
    this._keep(change, transaction);
  }

  /** Yjs would free what Undo has to restore. */
  private _keep({ deletions }: Change, transaction: Y.Transaction) {
    const yBlocks: Y.AbstractType<any> = this.store.doc.yBlocks;
    Y.iterateDeletedStructs(transaction, deletions, struct => {
      let item = struct instanceof Y.Item ? struct : null;
      if (!item || !Y.isParentOf(yBlocks, item)) return;
      while (item && !item.keep) {
        item.keep = true;
        item = (item.parent as Y.AbstractType<unknown>)._item;
      }
    });
  }

  /** Leave only what the steps know, before one of them is undone or repeated. */
  private _takeBackDerived() {
    const history = this._history;
    const { undoStack, redoStack } = history;
    const changes: Change[] = this._placed
      // Another person has written into it meanwhile.
      .filter(({ text }) => !text._start)
      .map(({ change }) => change);
    if (this._followed) changes.push(this._followed);
    this._followed = null;
    this._placed = [];
    if (!changes.length) return;
    const entry = createEntry();
    entry.insertions = Y.mergeDeleteSets(changes.map(c => c.insertions));
    entry.deletions = Y.mergeDeleteSets(changes.map(c => c.deletions));
    history.undoStack = [entry];
    // Only for Yjs to look up what the steps have removed.
    history.redoStack = [...undoStack, ...redoStack];
    try {
      history.undo();
    } finally {
      history.undoStack = undoStack;
      history.redoStack = redoStack;
      this._cause = 'history';
    }
  }

  // Yjs has no event for an Undo that found nothing left to restore, but the
  // step is gone from the history.
  undo() {
    if (this._history.canUndo()) this._takeBackDerived();
    this._history.undo();
    this._updateCanUndoRedoSignals();
  }

  redo() {
    if (this._history.canRedo()) this._takeBackDerived();
    this._history.redo();
    this._updateCanUndoRedoSignals();
  }

  private readonly _updateCanUndoRedoSignals = () => {
    const canRedo = this._history.canRedo();
    const canUndo = this._history.canUndo();
    if (this._canRedo.peek() !== canRedo) {
      this._canRedo.value = canRedo;
    }
    if (this._canUndo.peek() !== canUndo) {
      this._canUndo.value = canUndo;
    }
  };

  get canRedo() {
    return this._canRedo.peek();
  }

  get canUndo() {
    return this._canUndo.peek();
  }

  get canRedo$() {
    return this._canRedo;
  }

  get canUndo$() {
    return this._canUndo;
  }

  get undoManager() {
    return this._history;
  }

  override loaded() {
    this._updateCanUndoRedoSignals();
    this._history.on('stack-cleared', this._historyObserver);
    this._history.on('stack-item-added', this._historyObserver);
    this._history.on('stack-item-popped', this._historyObserver);
    this._history.on('stack-item-updated', this._historyObserver);
  }

  private readonly _onCaptured = (event: { stackItem: HistoryEntry }) => {
    this._captured = event.stackItem;
  };

  private readonly _onCleared = (event: { undoStackCleared: boolean }) => {
    if (!event.undoStackCleared) return;
    this._followed = null;
    this._placed = [];
  };

  private readonly _historyObserver = () => {
    this._updateCanUndoRedoSignals();
    this.onUpdated.next();
  };

  override disposed() {
    super.disposed();
    this._history.off('stack-cleared', this._historyObserver);
    this._history.off('stack-cleared', this._onCleared);
    this._history.off('stack-item-added', this._historyObserver);
    this._history.off('stack-item-popped', this._historyObserver);
    this._history.off('stack-item-updated', this._historyObserver);
    this._history.off('stack-item-added', this._onCaptured);
    this._history.off('stack-item-updated', this._onCaptured);
    this.store.doc.spaceDoc.off('afterTransaction', this._afterTransaction);
    this.onUpdated.complete();
  }
}
