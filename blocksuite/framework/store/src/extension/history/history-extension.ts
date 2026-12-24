import { batch, signal } from '@preact/signals-core';
import { Subject } from 'rxjs';
import * as Y from 'yjs';

import type { Store } from '../../model';
import { StoreExtension } from '../store-extension';

export class HistoryExtension extends StoreExtension {
  static override readonly key = 'history';

  private readonly _history!: Y.UndoManager;

  private readonly _canRedo = signal(false);

  private readonly _canUndo = signal(false);

  readonly onUpdated = new Subject<void>();

  private _isStepWithin = false;

  /** Whether a field that keeps the focus goes a step back or forward now. */
  get isStepWithin() {
    return this._isStepWithin;
  }

  constructor(store: Store) {
    super(store);

    this._history = new Y.UndoManager([this.store.doc.yBlocks], {
      trackedOrigins: new Set([this.store.doc.spaceDoc.clientID]),
    });
  }

  // Yjs has no event for an Undo that found nothing left to restore, but the
  // step is gone from the history.
  undo() {
    this._history.undo();
    this._updateCanUndoRedoSignals();
  }

  redo() {
    this._history.redo();
    this._updateCanUndoRedoSignals();
  }

  /**
   * Undo or redo the last step from a field that has the focus. A step that
   * changed anything outside of `types`, or that added or removed an object,
   * stays: the user would not see it, or would lose the field itself.
   */
  stepWithin(what: 'undo' | 'redo', types: Y.AbstractType<any>[]) {
    const history = this._history;
    const stack = `${what}Stack` as const;
    this._isStepWithin = true;
    try {
      batch(() => {
        while (this._isWithin(history[stack].at(-1), types)) {
          // Yjs goes on to the next step if one has no effect any more. It must
          // not go past the border.
          const older = history[stack].slice(0, -1);
          history[stack] = history[stack].slice(-1);
          let step;
          try {
            step = history[what]();
          } finally {
            history[stack] = [...older, ...history[stack]];
          }
          if (step) break;
        }
        this._updateCanUndoRedoSignals();
      });
    } finally {
      this._isStepWithin = false;
    }
  }

  private _isWithin(
    step: Y.UndoManager['undoStack'][number] | undefined,
    types: Y.AbstractType<any>[]
  ) {
    if (!step) return false;
    const { spaceDoc, yBlocks } = this.store.doc;
    let inside = 0;
    let outside = 0;
    const count = (item: Y.Item | Y.GC) => {
      // What plugins keep outside of the blocks goes with the step.
      if (!(item instanceof Y.Item) || !Y.isParentOf(yBlocks, item)) return;
      if (
        !(item.content instanceof Y.ContentType) &&
        this._isInside(item, types)
      ) {
        inside++;
      } else {
        outside++;
      }
    };
    spaceDoc.transact(transaction => {
      Y.iterateDeletedStructs(transaction, step.insertions, count);
      Y.iterateDeletedStructs(transaction, step.deletions, count);
    });
    return inside > 0 && outside === 0;
  }

  /** Whether an item is in one of the types, or was before Undo restored it. */
  private _isInside(item: Y.Item, types: Y.AbstractType<any>[]) {
    const { store } = this.store.doc.spaceDoc;
    let parent = item.parent as Y.AbstractType<any> | null;
    while (parent && !types.includes(parent)) {
      let owner = parent._item;
      while (owner?.redone) {
        owner = Y.getItem(store, owner.redone) as Y.Item;
      }
      const copy = (owner?.content as Y.ContentType | undefined)?.type;
      parent =
        copy && copy !== parent
          ? copy
          : ((owner?.parent ?? null) as Y.AbstractType<any> | null);
    }
    return !!parent;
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

  private readonly _historyObserver = () => {
    this._updateCanUndoRedoSignals();
    this.onUpdated.next();
  };

  override disposed() {
    super.disposed();
    this._history.off('stack-cleared', this._historyObserver);
    this._history.off('stack-item-added', this._historyObserver);
    this._history.off('stack-item-popped', this._historyObserver);
    this._history.off('stack-item-updated', this._historyObserver);
    this.onUpdated.complete();
  }
}
