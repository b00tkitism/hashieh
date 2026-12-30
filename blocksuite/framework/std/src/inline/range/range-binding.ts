import {
  type BaseSelection,
  type BlockModel,
  deleteJoinedBlock,
} from '@blocksuite/store';
import throttle from 'lodash-es/throttle';
import * as Y from 'yjs';

import {
  SurfaceSelection,
  type TextRangePoint,
  TextSelection,
} from '../../selection/index.js';
import { type BlockComponent, EditorHost } from '../../view/index.js';
import { INLINE_ROOT_ATTR } from '../consts.js';
import { isIMEKeyEvent } from '../utils/keyboard.js';
import { isBesideToken } from '../utils/token.js';
import {
  externalEdit,
  isActiveInEditor,
  isRangeSyncExcludedTarget,
} from './active.js';
import { RANGE_SYNC_EXCLUDE_ATTR } from './consts.js';
import { isSelectionReversed } from './native-selection.js';
import type { RangeManager } from './range-manager.js';
type End = {
  yText: Y.Text;
  start: Y.RelativePosition;
  end: Y.RelativePosition;
};

/**
 * Two-way binding between native range and text selection
 *
 * Only an action of the user in the editor moves the focus or the caret. When
 * anything else happens, such as an edit by another client or by an embedder,
 * the focused element keeps the focus, and both ends of the selection stay
 * between the same characters. While the focus is elsewhere, the editor only
 * remembers what is selected. It shows that when the focus returns.
 */
export class RangeBinding {
  private _compositionStartCallback:
    | ((event: CompositionEvent) => Promise<void>)
    | null = null;

  private readonly _computePath = (modelId: string) => {
    const block = this.host.std.store.getBlock(modelId)?.model;
    if (!block) return [];

    const path: string[] = [];
    let parent: BlockModel | null = block;
    while (parent) {
      path.unshift(parent.id);
      parent = this.host.store.getParent(parent);
    }

    return path;
  };

  /** Delete the other blocks of a range after the first took over their text. */
  private readonly _deleteJoinedBlocks = (blocks: BlockComponent[]) => {
    const { store, view } = this.host.std;
    const [start, ...others] = blocks;
    // Deleting the frame around the first line would delete that line too.
    const rest = others.filter(
      ({ model }) => store.getMirror(model) !== start.model
    );
    const end = rest.at(-1);
    // A callout does not accept every block that a line in it can own. Such
    // blocks go to the first line, below its own and in their old order.
    const bringRejectedAt = start.model.yBlock.get('sys:children').length;
    // Delete from lowest to highest
    rest.reverse().forEach(block => {
      const { model } = block;
      // A table renders its rows itself. They have no view that could be
      // selected, so they belong to the table and not to the note.
      const rendersChildren =
        model.role === 'hub' &&
        model.children.some(
          child => !child.isUnknown && !view.getBlock(child.id)
        );
      if (rendersChildren) {
        store.deleteBlock(model);
        return;
      }
      const parent = store.getParent(model);
      if (!parent) return;
      // The lines of another note cannot move to the page, so that note stays.
      // Inside a transaction only the document knows which ones are left.
      if (parent.role === 'root' && model.yBlock.get('sys:children').length) {
        return;
      }
      const options = {
        bringChildrenTo: parent,
        bringRejectedTo: start.model,
        bringRejectedAt,
      };
      if (block === end) {
        deleteJoinedBlock(model, start.model.id, options);
      } else {
        store.deleteBlock(model, options);
      }
    });
  };

  private readonly _onBeforeInput = (event: InputEvent) => {
    const selection = this.selectionManager.find(TextSelection);
    if (!selection) return;

    if (event.isComposing) return;

    const { from, to } = selection;
    if (!to || from.blockId === to.blockId) return;

    const range = this.rangeManager?.value;
    if (!range) return;

    const blocks = this.rangeManager.getSelectedBlockComponentsByRange(range, {
      mode: 'flat',
    });

    const start = blocks.at(0);
    const end = blocks.at(-1);
    if (!start || !end) return;

    const startText = start.model.text;
    const endText = end.model.text;
    if (!startText || !endText) return;

    event.preventDefault();

    this.host.store.transact(() => {
      startText.delete(from.index, from.length);
      startText.insert(event.data ?? '', from.index);
      endText.delete(0, to.length);
      startText.join(endText);

      this._deleteJoinedBlocks(blocks);
    });

    const newSelection = this.selectionManager.create(TextSelection, {
      from: {
        blockId: from.blockId,
        index: from.index + (event.data?.length ?? 0),
        length: 0,
      },
      to: null,
    });
    this.selectionManager.setGroup('note', [newSelection]);
  };

  private readonly _onCompositionEnd = (event: CompositionEvent) => {
    if (this._compositionStartCallback) {
      event.preventDefault();
      event.stopPropagation();
      this._compositionStartCallback(event).catch(console.error);
      this._compositionStartCallback = null;
    }
  };

  private readonly _onCompositionStart = () => {
    const selection = this.selectionManager.find(TextSelection);
    if (!selection) return;

    const { from, to } = selection;
    if (!to) return;

    this.isComposing = true;

    const range = this.rangeManager?.value;
    if (!range) return;

    const blocks = this.rangeManager.getSelectedBlockComponentsByRange(range, {
      mode: 'flat',
    });

    const start = blocks.at(0);
    const end = blocks.at(-1);
    if (!start || !end) return;

    const startText = start.model.text;
    const endText = end.model.text;
    if (!startText || !endText) return;

    this._compositionStartCallback = async event => {
      this.isComposing = false;

      this.host.renderRoot.replaceChildren();
      // Because we bypassed Lit and disrupted the DOM structure, this will cause an inconsistency in the original state of `ChildPart`.
      // Therefore, we need to remove the original `ChildPart`.
      // https://github.com/lit/lit/blob/a2cd76cfdea4ed717362bb1db32710d70550469d/packages/lit-html/src/lit-html.ts#L2248

      delete (this.host.renderRoot as any)['_$litPart$'];
      this.host.requestUpdate();
      await this.host.updateComplete;

      this.host.store.captureSync();

      this.host.store.transact(() => {
        endText.delete(0, to.length);
        startText.delete(from.index, from.length);
        startText.insert(event.data, from.index);
        startText.join(endText);

        this._deleteJoinedBlocks(blocks);
      });

      await this.host.updateComplete;

      const selection = this.selectionManager.create(TextSelection, {
        from: {
          blockId: from.blockId,
          index: from.index + (event.data?.length ?? 0),
          length: 0,
        },
        to: null,
      });
      this.host.selection.setGroup('note', [selection]);
      this.rangeManager?.syncTextSelectionToRange(selection);
    };
  };

  private _hasNonTextSelection() {
    return this.selectionManager.value.some(selection => {
      if (selection.group === 'note') {
        return !selection.is(TextSelection);
      }
      return selection.is(SurfaceSelection) && !selection.editing;
    });
  }

  /**
   * The browser reports a selection change asynchronously, so a key can arrive
   * before `selectionchange`. Key handlers must see the caret the key acts on.
   */
  private readonly _onKeyDown = (event: KeyboardEvent) => {
    if (this.isComposing || isIMEKeyEvent(event)) return;
    // The model is newer than the native selection until it is written back.
    if (this._pendingModelSyncs > 0) return;
    if (this._hasNonTextSelection()) return;
    if (!isActiveInEditor(this.host)) return;

    const synced = this._syncedNativeSelection;
    if (getNativeSelectionPoints().some((v, i) => v !== synced[i])) {
      this._syncNativeSelection();
    }
  };

  private readonly _onNativeSelectionChanged = async () => {
    if (this.isComposing) return;
    if (!this.host) return; // Unstable when switching views, card <-> embed
    if (!isActiveInEditor(this.host)) {
      this._prevTextSelection = null;
      return;
    }

    await this.host.updateComplete;
    this._syncNativeSelection();
  };

  private _syncNativeSelection() {
    this._syncedNativeSelection = getNativeSelectionPoints();
    const selection = document.getSelection();
    if (!selection) {
      this.selectionManager.clear(['text']);
      return;
    }
    const range = selection.rangeCount > 0 ? selection.getRangeAt(0) : null;

    if (!range) {
      this._prevTextSelection = null;
      this.selectionManager.clear(['text']);
      return;
    }

    if (!this.host.contains(range.commonAncestorContainer)) {
      return;
    }

    // From legacy render lit portal
    if (range.commonAncestorContainer instanceof EditorHost) {
      return;
    }

    // range is in a non-editable element
    // ex. placeholder
    // Clearing the editor selection can synchronously remove or replace
    // this range, for example when an equation popup loses focus.
    const clearNativeRange = () => {
      if (selection.rangeCount && selection.getRangeAt(0) === range) {
        selection.removeRange(range);
      }
    };
    const isRangeOutNotEditable =
      range.startContainer instanceof HTMLElement &&
      range.startContainer.contentEditable === 'false' &&
      range.endContainer instanceof HTMLElement &&
      range.endContainer.contentEditable === 'false';
    if (isRangeOutNotEditable) {
      this._prevTextSelection = null;
      this.selectionManager.clear(['text']);

      // force clear native selection to break inline editor input
      clearNativeRange();
      return;
    }

    const startElement = getElement(range.startContainer);
    const endElement = getElement(range.endContainer);
    const hasInlineEndpoint =
      !!startElement?.closest('v-text') ||
      !!endElement?.closest('v-text') ||
      isBesideToken(range.startContainer) ||
      isBesideToken(range.endContainer);

    const el = getElement(range.commonAncestorContainer);
    if (!el) return;

    const closestExclude = el.closest(`[${RANGE_SYNC_EXCLUDE_ATTR}="true"]`);
    if (closestExclude && !hasInlineEndpoint) return;

    const closestEditable = el.closest('[contenteditable]');
    if (!closestEditable && !hasInlineEndpoint) return;

    // if neither start nor end is in a v-text, the range is invalid
    if (!hasInlineEndpoint) {
      this._prevTextSelection = null;
      this.selectionManager.clear(['text']);

      clearNativeRange();
      return;
    }

    const inlineEditor = this.rangeManager?.getClosestInlineEditor(
      range.commonAncestorContainer
    );
    if (inlineEditor?.isComposing) {
      this._syncedNativeSelection = [];
      return;
    }

    const isRangeReversed = isSelectionReversed(selection);
    const textSelection = this.rangeManager?.rangeToTextSelection(
      range,
      isRangeReversed
    );
    if (!textSelection) {
      this._prevTextSelection = null;
      this.selectionManager.clear(['text']);
      return;
    }

    const model = this.host.store.getModelById(textSelection.blockId);
    // If the model is not found, the selection maybe in another editor
    if (!model) return;

    this._prevTextSelection = {
      selection: textSelection,
      path: this._computePath(model.id),
    };
    this.rangeManager?.syncRangeToTextSelection(range, isRangeReversed);
  }

  private readonly _onStdSelectionChanged = (selections: BaseSelection[]) => {
    if (this._leavesCaret) {
      // The next selection has to reach the page, even if it is the same.
      this._prevTextSelection = null;
      return;
    }
    // TODO(@mirone): this is a trade-off, we need to use separate awareness store for every store to make sure the selection is isolated.
    const closestHost = document.activeElement?.closest('editor-host');
    if (closestHost && closestHost !== this.host) return;
    const active = this.host.event.active;
    if (!active) return;

    const text =
      selections.find((selection): selection is TextSelection =>
        selection.is(TextSelection)
      ) ?? null;

    if (!text && selections.length > 0) {
      const hasRecoverable = selections.find(selection => {
        const selectionConstructor =
          selection.constructor as typeof BaseSelection;
        return selectionConstructor.recoverable;
      });
      if (!hasRecoverable) {
        // prevent focus to top-level content-editable element
        // if the browser focus to the top-level content-editable element,
        // when switching between tabs,
        // the browser will focus to the top-level content-editable element
        this.host.focus({ preventScroll: true });
        // Browsers then put a caret into the first text, and the editor would
        // select that instead of the block.
        document.getSelection()?.removeAllRanges();
      }
    }

    if (text === this._prevTextSelection) {
      return;
    }
    // A selection that came from the native one needs no write back.
    const isModelNewer = !(
      text && this._prevTextSelection?.selection.equals(text)
    );
    if (isModelNewer) this._pendingModelSyncs++;
    // wait for lit updated
    this.host.updateComplete
      .then(() => {
        const latest = this.selectionManager.find(TextSelection);
        // By now it can have moved or gone with its text.
        if (text && !latest?.equals(text)) return;
        const id = text?.blockId;
        const path = id && this._computePath(id);

        if (active) {
          const eq =
            text && this._prevTextSelection && path
              ? text.equals(this._prevTextSelection.selection) &&
                path.join('') === this._prevTextSelection.path.join('')
              : false;

          if (eq) return;
        }

        this._prevTextSelection =
          text && path
            ? {
                selection: text,
                path,
              }
            : null;
        if (text) {
          this.rangeManager?.syncTextSelectionToRange(text);
        } else if (!document.activeElement?.matches(`[${INLINE_ROOT_ATTR}]`)) {
          // Text with a focus of its own, such as a table cell, is no part of
          // the text selection. The user has gone there, and the caret is new.
          this.rangeManager?.clear();
        }
        this._syncedNativeSelection = getNativeSelectionPoints();
      })
      .catch(console.error)
      .finally(() => {
        if (isModelNewer) this._pendingModelSyncs--;
      });
  };

  private _pendingModelSyncs = 0;

  /** The native selection that the text selection was last synced with. */
  private _syncedNativeSelection: unknown[] = [];

  private _prevTextSelection: {
    selection: TextSelection;
    path: string[];
  } | null = null;

  /** What is selected, in terms of the characters around it. */
  private _ends: (End | null)[] = [];

  private readonly _textOf = (at: TextRangePoint | null) =>
    (at && this.host.store.getModelById(at.blockId)?.text?.yText) ?? null;

  private readonly _rememberEnds = () => {
    const text = this.selectionManager.find(TextSelection);
    this._ends = [text?.from ?? null, text?.to ?? null].map(at => {
      const yText = this._textOf(at);
      if (!at || !yText) return null;
      const positionOf = (index: number, side: number) =>
        Y.createRelativePositionFromTypeIndex(
          yText,
          Math.min(index, yText.length),
          side
        );
      return {
        yText,
        start: positionOf(at.index, 0),
        // What is added right behind selected text is not selected.
        end: positionOf(at.index + at.length, at.length ? -1 : 0),
      };
    });
  };

  /** Move the selection with its text, if nobody else does. */
  private readonly _followText = (transaction: Y.Transaction) => {
    if (this.isComposing) return;
    if (transaction.local && !transaction.meta.has(externalEdit)) return;
    const text = this.selectionManager.find(TextSelection);
    if (!text) return;

    const [from, to] = [text.from, text.to].map((at, i) => {
      const yText = this._textOf(at);
      if (!at || !yText?.doc) return null;
      const known = this._ends[i];
      if (known?.yText !== yText) return at;
      const { doc } = yText;
      const [start, end] = [known.start, known.end].map(
        position =>
          Y.createAbsolutePositionFromRelativePosition(position, doc)?.index ??
          0
      );
      if (!text.to || !this._textOf(text.to)) {
        return { ...at, index: start, length: Math.max(end - start, 0) };
      }
      // A selection over several lines has the end of one and the start of one.
      return i
        ? { ...at, index: 0, length: end }
        : { ...at, index: start, length: yText.length - start };
    });
    const first = from ?? to;
    const moved =
      first &&
      this.selectionManager.create(TextSelection, {
        from: first,
        to: from && to,
        reverse: text.reverse,
      });
    if (moved?.equals(text)) return;
    this.leaveCaret(() =>
      this.selectionManager.set(
        this.selectionManager.value.flatMap(item =>
          item === text ? (moved ?? []) : item
        )
      )
    );
    // A line that was changed shows it once it is drawn. This one was not.
    if (moved && (!from || (text.to && !to))) {
      this.host.updateComplete
        .then(() => {
          if (isActiveInEditor(this.host)) this.showSelection(moved.blockId);
        })
        .catch(console.error);
    }
  };

  /** Show the selection again if the block has an end of it. */
  showSelection(blockId: string) {
    const text = this.selectionManager.find(TextSelection);
    if (!text || ![text.from.blockId, text.to?.blockId].includes(blockId)) {
      return;
    }
    const range = this.rangeManager.textSelectionToRange(text);
    if (!range) return;
    this.rangeManager.set(range, text.reverse);
    this._prevTextSelection = {
      selection: text,
      path: this._computePath(text.blockId),
    };
  }

  /** Whether the page has the selection of the editor, or a newer one. */
  get isShown() {
    const text = this.selectionManager.find(TextSelection);
    const shown = this._prevTextSelection?.selection;
    return text && shown ? text.equals(shown) : !text && !shown;
  }

  /** Set while the focus is not in a text of this editor. */
  private _away: { hadText: boolean } | null = null;

  private _isInText(target: EventTarget | null): target is Element {
    return (
      target === this.host ||
      (target instanceof Element &&
        this.host.contains(target) &&
        target.matches('[contenteditable="true"]'))
    );
  }

  private readonly _onFocusOut = ({ target, relatedTarget }: FocusEvent) => {
    if (this._isInText(target) && !this._isInText(relatedTarget)) {
      this._away = { hadText: !!this.selectionManager.find(TextSelection) };
    }
  };

  private readonly _onFocusIn = ({ target }: FocusEvent) => {
    const away = this._away;
    if (!away || !this._isInText(target)) return;
    this._away = null;
    const text = this.selectionManager.find(TextSelection);
    if (
      !text ||
      // A pointer puts the caret where it is.
      this.host.matches(':active') ||
      // The editor goes to a cell, unless an embedder has selected the text
      // while the user of a cell was away.
      (away.hadText && isRangeSyncExcludedTarget(target))
    ) {
      return;
    }
    // The lines have not heard of changes.
    this.leaveCaret(() =>
      this.selectionManager.set([...this.selectionManager.value])
    );
    this.showSelection(text.blockId);
  };

  isComposing = false;

  private _leavesCaret = false;

  /** Change the selection, but not the caret of a user who types in a field. */
  leaveCaret(change: () => void) {
    this._leavesCaret = true;
    try {
      change();
    } finally {
      this._leavesCaret = false;
    }
  }

  get host() {
    return this.manager.std.host;
  }

  get rangeManager() {
    return this.host.range;
  }

  get selectionManager() {
    return this.host.selection;
  }

  constructor(public manager: RangeManager) {
    this.host.disposables.add(
      this.selectionManager.slots.changed.subscribe(this._onStdSelectionChanged)
    );

    this.host.disposables.add(
      this.selectionManager.slots.changed.subscribe(this._rememberEnds)
    );
    const { spaceDoc } = this.host.store;
    // The editor may have changed the text since then.
    spaceDoc.on('beforeTransaction', this._rememberEnds);
    spaceDoc.on('afterTransaction', this._followText);
    this.host.disposables.add(() => {
      spaceDoc.off('beforeTransaction', this._rememberEnds);
      spaceDoc.off('afterTransaction', this._followText);
    });
    this.host.disposables.addFromEvent(document, 'focusout', this._onFocusOut);
    this.host.disposables.addFromEvent(document, 'focusin', this._onFocusIn);

    this.host.disposables.addFromEvent(
      document,
      'selectionchange',
      throttle(() => {
        this._onNativeSelectionChanged().catch(console.error);
      }, 10)
    );

    this.host.disposables.addFromEvent(this.host, 'keydown', this._onKeyDown, {
      capture: true,
    });

    this.host.disposables.add(
      this.host.event.add('beforeInput', ctx => {
        const event = ctx.get('defaultState').event as InputEvent;
        this._onBeforeInput(event);
      })
    );

    this.host.disposables.addFromEvent(
      this.host,
      'compositionstart',
      this._onCompositionStart
    );
    this.host.disposables.addFromEvent(
      this.host,
      'compositionend',
      this._onCompositionEnd,
      {
        capture: true,
      }
    );
  }
}

function getNativeSelectionPoints(): unknown[] {
  const selection = document.getSelection();
  return [
    selection?.anchorNode,
    selection?.anchorOffset,
    selection?.focusNode,
    selection?.focusOffset,
  ];
}

function getElement(node: Node): Element | null {
  if (node instanceof Element) {
    return node;
  }
  return node.parentElement;
}
