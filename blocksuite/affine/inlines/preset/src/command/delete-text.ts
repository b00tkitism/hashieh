import { DatabaseBlockModel, RootBlockModel } from '@blocksuite/affine-model';
import {
  isHiddenBlockInTextSelection,
  matchModels,
} from '@blocksuite/affine-shared/utils';
import { type Command, TextSelection } from '@blocksuite/std';
import { deleteJoinedBlock, type Text } from '@blocksuite/store';

export const deleteTextCommand: Command<{
  currentTextSelection?: TextSelection;
  textSelection?: TextSelection;
  /**
   * Also delete the hidden blocks of absent plugins that the selection runs
   * across. Only a cut may ask for this, because the clipboard then holds them.
   */
  deleteHiddenBlocks?: boolean;
}> = (ctx, next) => {
  const textSelection = ctx.textSelection ?? ctx.currentTextSelection;
  if (!textSelection) return;

  const range = ctx.std.range.textSelectionToRange(textSelection);
  if (!range) return;
  const selectedElements = ctx.std.range.getSelectedBlockComponentsByRange(
    range,
    {
      mode: 'flat',
    }
  );

  const { from, to } = textSelection;

  const fromElement = selectedElements.find(el => from.blockId === el.blockId);
  if (!fromElement) return;

  let fromText: Text | undefined;
  if (matchModels(fromElement.model, [RootBlockModel])) {
    fromText = fromElement.model.props.title;
  } else {
    fromText = fromElement.model.text;
  }
  if (!fromText) return;
  if (!to) {
    fromText.delete(from.index, from.length);
    ctx.std.selection.setGroup('note', [
      ctx.std.selection.create(TextSelection, {
        from: {
          blockId: from.blockId,
          index: from.index,
          length: 0,
        },
        to: null,
      }),
    ]);
    return next();
  }

  const toElement = selectedElements.find(el => to.blockId === el.blockId);
  if (!toElement) return;

  const toText = toElement.model.text;
  if (!toText) return;

  const { store } = ctx.std;
  const hidden = ctx.deleteHiddenBlocks
    ? selectedElements
        // Only content blocks are copied from a text selection, not a note.
        .filter(el => el.model.role === 'content')
        .flatMap(el => el.model.children)
        .filter(
          ({ id, isFrame }) =>
            !isFrame && isHiddenBlockInTextSelection(store, id, textSelection)
        )
    : [];
  const setCaret = () =>
    ctx.std.selection.setGroup('note', [
      ctx.std.selection.create(TextSelection, {
        from: {
          blockId: from.blockId,
          index: from.index,
          length: 0,
        },
        to: null,
      }),
    ]);

  fromText.delete(from.index, from.length);
  toText.delete(0, to.length);

  fromText.join(toText);

  if (hidden.length) {
    // While lines are selected, every deleted block makes the toolbar visit all
    // of them. Undo restores the selection from before the first change.
    setCaret();
    hidden.forEach(model => store.deleteBlock(model));
  }

  // A callout does not accept every block that a line in it can own. Such
  // blocks go to the first line, below its own and in their old order.
  const bringRejectedTo = fromElement.model;
  const bringRejectedAt = bringRejectedTo.children.length;
  selectedElements
    // Deleting the frame around the first line would delete that line too.
    .filter(
      ({ model }) =>
        model !== fromElement.model &&
        store.getMirror(model) !== fromElement.model
    )
    // Delete from lowest to highest. Children still left in a block were not
    // selected, such as a hidden block of an absent plugin, so keep them.
    .reverse()
    .forEach(el => {
      // Rows have no view of their own. They belong to the selected table.
      if (matchModels(el.model, [DatabaseBlockModel])) {
        store.deleteBlock(el.model);
        return;
      }
      const target =
        el.model.id === toElement.model.id
          ? fromElement.model
          : store.getParent(el.model);
      if (!target) return;
      if (el.model.id === toElement.model.id) {
        deleteJoinedBlock(el.model, target.id, { bringChildrenTo: target });
      } else {
        store.deleteBlock(el.model, {
          bringChildrenTo: target,
          bringRejectedTo,
          bringRejectedAt,
        });
      }
    });

  setCaret();

  next();
};
