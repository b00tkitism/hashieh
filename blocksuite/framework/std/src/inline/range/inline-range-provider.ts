import type { InlineRange, InlineRangeProvider } from '@blocksuite/std/inline';
import { signal } from '@preact/signals-core';

import { TextSelection } from '../../selection/index.js';
import type { BlockComponent } from '../../view/element/block-component.js';
import type { EditorHost } from '../../view/index.js';
import { isActiveInEditor } from './active.js';

/**
 * The editor that the user was in last. Two editors can show the same document,
 * and they share its selection.
 */
const lastActive = new WeakMap<object, EditorHost>();

export const getInlineRangeProvider: (
  element: BlockComponent
) => InlineRangeProvider | null = element => {
  const editorHost = element.host;
  const selectionManager = editorHost.selection;
  const rangeManager = editorHost.range;

  if (!selectionManager || !rangeManager) {
    return null;
  }

  const calculateInlineRange = (
    range: Range | null,
    textSelection: TextSelection
  ): InlineRange | null => {
    const { from, to } = textSelection;

    if (from.blockId === element.blockId) {
      return {
        index: from.index,
        length: from.length,
      };
    }

    if (to && to.blockId === element.blockId) {
      return {
        index: to.index,
        length: to.length,
      };
    }

    if (!range || !element.model.text) {
      return null;
    }

    if (
      textSelection.isInSameBlock() &&
      textSelection.from.blockId !== element.blockId
    ) {
      return null;
    }

    const elementRange = rangeManager.textSelectionToRange(
      selectionManager.create(TextSelection, {
        from: {
          index: 0,
          blockId: element.blockId,
          length: element.model.text.length,
        },
        to: null,
      })
    );

    if (
      elementRange &&
      elementRange.compareBoundaryPoints(Range.START_TO_START, range) > -1 &&
      elementRange.compareBoundaryPoints(Range.END_TO_END, range) < 1
    ) {
      return {
        index: 0,
        length: element.model.text.length,
      };
    }

    return null;
  };

  const setInlineRange = (
    inlineRange: InlineRange | null,
    leaveCaret = false
  ) => {
    // skip `setInlineRange` from `inlineEditor` when composing happens across blocks,
    // selection will be updated in `range-binding`
    if (rangeManager.binding?.isComposing) return;

    if (!inlineRange) {
      selectionManager.clear(['text']);
    } else {
      const textSelection = selectionManager.create(TextSelection, {
        from: {
          blockId: element.blockId,
          index: inlineRange.index,
          length: inlineRange.length,
        },
        to: null,
      });
      const { binding } = rangeManager;
      if (binding && leaveCaret) {
        binding.leaveCaret(() =>
          selectionManager.setGroup('note', [textSelection])
        );
        inlineRange$.value = inlineRange;
      } else {
        selectionManager.setGroup('note', [textSelection]);
      }
    }
  };
  const inlineRange$: InlineRangeProvider['inlineRange$'] = signal(null);

  element.disposables.add(
    selectionManager.slots.changed.subscribe(selections => {
      const textSelection = selections.find(s => s.type === 'text') as
        | TextSelection
        | undefined;
      if (!isActiveInEditor(editorHost)) {
        // The user can be in a cell now. The line must not take the caret back.
        // But a plugin can select text behind its dialog, and only the line
        // moves that selection when the text in front of it changes.
        const last = lastActive.get(selectionManager);
        const isElsewhere = last?.isConnected && last !== editorHost;
        inlineRange$.value =
          textSelection && !isElsewhere
            ? calculateInlineRange(null, textSelection)
            : null;
        return;
      }
      lastActive.set(selectionManager, editorHost);

      const range = rangeManager.value;
      if (!range || !textSelection) {
        inlineRange$.value = null;
        return;
      }

      const inlineRange = calculateInlineRange(range, textSelection);
      inlineRange$.value = inlineRange;
    })
  );

  return {
    setInlineRange,
    inlineRange$,
  };
};
