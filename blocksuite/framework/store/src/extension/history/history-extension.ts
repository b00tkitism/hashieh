import { signal } from '@preact/signals-core';
import { Subject } from 'rxjs';
import * as Y from 'yjs';

import type { Store } from '../../model';
import { StoreExtension } from '../store-extension';

/**
 * Undo restores a deleted object as a copy, but Yjs links a value that was
 * changed and then deleted with that object to the last value in the original.
 * Other devices have freed the original by then, so they would drop the value.
 * In the copy it is the first one of its key.
 */
function unlinkFromOriginals({ doc, beforeState }: Y.Transaction) {
  const start = beforeState.get(doc.clientID) ?? 0;
  const structs = doc.store.clients.get(doc.clientID) ?? [];
  for (let i = structs.length - 1; i >= 0; i--) {
    const item = structs[i];
    if (item.id.clock < start) {
      return;
    }
    if (
      item instanceof Y.Item &&
      item.parentSub !== null &&
      item.left &&
      item.left.parent !== item.parent
    ) {
      if (item.left.right === item) {
        item.left.right = null;
      }
      item.left = null;
      item.origin = null;
    }
  }
}

export class HistoryExtension extends StoreExtension {
  static override readonly key = 'history';

  private readonly _history!: Y.UndoManager;

  private readonly _canRedo = signal(false);

  private readonly _canUndo = signal(false);

  readonly onUpdated = new Subject<void>();

  constructor(store: Store) {
    super(store);

    this._history = new Y.UndoManager([this.store.doc.yBlocks], {
      trackedOrigins: new Set([this.store.doc.spaceDoc.clientID]),
    });
    this.store.doc.spaceDoc.on('beforeObserverCalls', this._beforeObservers);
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

  // The transaction is complete here, and nobody has seen it yet.
  private readonly _beforeObservers = (transaction: Y.Transaction) => {
    if (transaction.origin === this._history) {
      unlinkFromOriginals(transaction);
    }
  };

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
    this.store.doc.spaceDoc.off('beforeObserverCalls', this._beforeObservers);
    this._history.off('stack-cleared', this._historyObserver);
    this._history.off('stack-item-added', this._historyObserver);
    this._history.off('stack-item-popped', this._historyObserver);
    this._history.off('stack-item-updated', this._historyObserver);
    this.onUpdated.complete();
  }
}
