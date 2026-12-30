import {
  type EditorHost,
  SurfaceSelection,
  TextSelection,
} from '@blocksuite/std';
import type { InlineRange } from '@blocksuite/std/inline';
import {
  derivedStep,
  type Store,
  StoreSelectionExtension,
} from '@blocksuite/store';
import type * as Y from 'yjs';

import type { RichText } from './rich-text';

/** Where in a field the user was when a step began. */
interface FieldCaret {
  text: Y.Text;
  range: InlineRange;
  store: Store | undefined;
}

interface HistoryEvent {
  origin: unknown;
  stackItem: { meta: Map<unknown, unknown> };
  changedParentTypes: Map<unknown, unknown>;
}

const caretKey = 'field-caret';

/**
 * Puts the caret into the field that Undo or Redo has changed, as the editor does
 * for its lines. Fields are the texts that are no lines, such as cells and titles.
 */
export class FieldHistory {
  private static readonly _all = new WeakMap<Y.UndoManager, FieldHistory>();

  static of(manager: Y.UndoManager) {
    let history = this._all.get(manager);
    if (!history) {
      history = new FieldHistory();
      manager.on('stack-item-added', history._onAdded);
      manager.on('stack-item-popped', history._onPopped);
      this._all.set(manager, history);
    }
    return history;
  }

  private readonly _fields = new Set<RichText>();

  /** The last Undo or Redo, because the caret can follow a moment later. */
  private _step = {};

  add(field: RichText) {
    this._fields.add(field);
    return () => {
      this._fields.delete(field);
    };
  }

  /** The field with the caret. */
  private get _active() {
    return [...this._fields].find(
      ({ inlineEditor }) => !!inlineEditor?.getInlineRange()
    );
  }

  private readonly _onAdded = (
    { stackItem, origin, changedParentTypes }: HistoryEvent,
    manager: Y.UndoManager
  ) => {
    if (origin !== manager) {
      this._fields.forEach(field => {
        if (changedParentTypes.has(field.text)) field.beginStep();
      });
    }
    const field = this._active;
    const range = field?.inlineEditor?.getInlineRange();
    if (!field || !range) return;
    const caret: FieldCaret = {
      text: field.text,
      range,
      store: field.store,
    };
    stackItem.meta.set(caretKey, caret);
  };

  private readonly _onPopped = (event: HistoryEvent) => {
    if (event.stackItem.meta.has(derivedStep)) return;
    const step = (this._step = {});
    const caret = event.stackItem.meta.get(caretKey) as FieldCaret | undefined;
    const active = this._active;
    const field = this._findPlace(event, caret, active);
    if (field) {
      this._enter(field, caret?.text === field.text ? caret.range : null, step);
      if (field !== active) {
        field.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      return;
    }
    if (caret && ![...this._fields].some(({ text }) => text === caret.text)) {
      leaveCanvasText(caret.store);
    }
    if (active) this._leaveRemoved(active, step);
  };

  /** The field that shows what has changed. */
  private _findPlace(
    { changedParentTypes: changed }: HistoryEvent,
    caret: FieldCaret | undefined,
    active: RichText | undefined
  ) {
    const fields = [...this._fields].filter(
      field => field.isConnected && field.canEnter
    );
    if (active) fields.unshift(active);
    // The same text can be shown twice, such as in a table and in its open row.
    const find = (shows: (field: RichText) => boolean) => {
      const found = fields.filter(shows);
      let near: Element | null = active ?? document.activeElement;
      while (near && found.length > 1) {
        const field = found.find(field => near?.contains(field));
        if (field) return field;
        near = near.parentElement;
      }
      return found[0];
    };
    const before = caret && find(({ text }) => text === caret.text);
    if (before && changed.has(before.text)) return before;
    // The editor goes to its lines itself.
    const store = caret?.store ?? fields.find(field => field.store)?.store;
    const isInLine = store
      ?.get(StoreSelectionExtension)
      .value.some(
        selection =>
          selection.is(TextSelection) &&
          changed.has(store.getModelById(selection.from.blockId)?.text?.yText)
      );
    if (isInLine) return;
    return find(({ text }) => changed.has(text)) ?? before;
  }

  private _enter(field: RichText, range: InlineRange | null, step: object) {
    const put = () => {
      const { inlineEditor } = field;
      if (this._step !== step || !field.isConnected || !inlineEditor) return;
      if (field.readonly) return;
      inlineEditor.setInlineRange(
        range && inlineEditor.isValidInlineRange(range)
          ? range
          : { index: inlineEditor.yTextLength, length: 0 }
      );
    };
    // The field gets to know only later that a cell has been opened or closed.
    if (field.enter?.() || field.readonly) {
      // A cell puts the caret at its end first.
      requestAnimationFrame(put);
      return;
    }
    put();
    // The editor takes the caret away if it was in a line before.
    field
      .closest<EditorHost>('editor-host')
      ?.updateComplete.then(() => {
        const at = document.getSelection()?.anchorNode ?? null;
        if (this._step !== step || field.contains(at)) return;
        put();
        // It has the same range as before.
        field.inlineEditor?.syncInlineRange();
      })
      .catch(console.error);
  }

  /** The page gets the focus if the field with the caret goes away. */
  private _leaveRemoved(field: RichText, step: object) {
    const host = field.closest<EditorHost>('editor-host');
    host?.updateComplete
      .then(() => {
        if (this._step === step && !field.isConnected) focusPage(host);
      })
      .catch(console.error);
  }
}

/**
 * A text on the canvas is a field only while it is edited. After that, its shape
 * is selected instead.
 */
function leaveCanvasText(store: Store | undefined) {
  const selection = store?.get(StoreSelectionExtension);
  if (!selection?.value.every(item => item.is(SurfaceSelection))) return;
  selection.set(
    selection.value.map(item =>
      item.is(SurfaceSelection)
        ? new SurfaceSelection(
            item.blockId,
            item.elements,
            false,
            item.inoperable
          )
        : item
    )
  );
}

/** Give the focus to the page, but not to its first line. */
export function focusPage(host: EditorHost) {
  const { activeElement } = document;
  if (activeElement && activeElement !== document.body) return;
  host.focus({ preventScroll: true });
  document.getSelection()?.removeAllRanges();
}
