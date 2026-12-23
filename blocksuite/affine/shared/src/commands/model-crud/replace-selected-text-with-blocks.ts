import {
  DatabaseBlockModel,
  NoteBlockModel,
  NoteDisplayMode,
} from '@blocksuite/affine-model';
import type { Command, TextSelection } from '@blocksuite/std';
import {
  type BlockModel,
  deleteJoinedBlock,
  type Store,
} from '@blocksuite/store';
import { match } from 'ts-pattern';

import { getBlockProps, matchModels } from '../../utils';

/**
 * Determines if blocks can be merged based on their types
 * - Paragraphs can always be merged to
 * - Other blocks can only be merged with blocks of the same type
 * @FIXME: decouple the mergeable block types from the command
 */
const canMergeBlocks = (blockA: BlockModel, blockB: BlockModel): boolean => {
  // Paragraphs can always be merged to
  if (blockB.flavour === 'affine:paragraph') {
    return true;
  }

  // Other blocks can only be merged with blocks of the same type
  return blockA.flavour === blockB.flavour;
};

/**
 * Check if a block is mergeable in general
 * @FIXME: decouple the mergeable block types from the command
 */
const isMergableBlock = (block: BlockModel): boolean => {
  // Blocks that can potentially be merged
  const mergableTypes = ['affine:paragraph', 'affine:list'];

  return mergableTypes.includes(block.flavour);
};

type SnapshotPattern = {
  multiple: boolean;
  canMergeWithStart?: boolean;
  canMergeWithEnd?: boolean;
};

const getBlocksPattern = (
  blocks: BlockModel[],
  startBlockModel: BlockModel,
  endBlockModel?: BlockModel
): SnapshotPattern => {
  const firstBlock = blocks[0];
  const lastBlock = blocks[blocks.length - 1];

  const isFirstMergable = isMergableBlock(firstBlock);
  const isLastMergable = isMergableBlock(lastBlock);

  return {
    multiple: blocks.length > 1,
    canMergeWithStart:
      isFirstMergable && canMergeBlocks(startBlockModel, firstBlock),
    canMergeWithEnd:
      isLastMergable && endBlockModel
        ? canMergeBlocks(endBlockModel, lastBlock)
        : false,
  };
};

const mergeText = (
  targetModel: BlockModel,
  sourceBlock: BlockModel,
  offset: number
) => {
  if (targetModel.text && sourceBlock.text) {
    const sourceText = sourceBlock.text.toString();
    if (sourceText.length > 0) {
      targetModel.text.insert(sourceText, offset);
    }
  }
};

const splitParagraph = (
  doc: any,
  parent: any,
  blockModel: BlockModel,
  index: number,
  splitOffset: number
): BlockModel => {
  // Create a new block of the same type as the original
  const newBlockId = doc.addBlock(blockModel.flavour, {}, parent, index + 1);
  const nextBlock = doc.getBlock(newBlockId);
  if (nextBlock?.model.text && blockModel.text) {
    const textToMove = blockModel.text.toString().slice(splitOffset);
    nextBlock.model.text.insert(textToMove, 0);
    blockModel.text.delete(splitOffset, blockModel.text.length - splitOffset);
  }
  return nextBlock.model;
};

/** A range over several notes exists only in page mode, without the canvas. */
const isInPage = (model: BlockModel) =>
  matchModels(model, [NoteBlockModel]) &&
  model.props.displayMode !== NoteDisplayMode.EdgelessOnly;

/**
 * The blocks from the start to the end of the selection, in document order.
 * Rows belong to their table. The user cannot see hidden blocks of absent
 * plugins, nor the canvas and its notes between two notes of the page. All of
 * them are left out.
 */
const getSelectedBlocks = (
  doc: Store,
  start: BlockModel,
  end: BlockModel
): BlockModel[] | null => {
  const selected: BlockModel[] = [];
  const visit = (model: BlockModel): boolean => {
    if (model.isUnknown) return false;
    if (
      selected.length &&
      doc.getParent(model)?.role === 'root' &&
      !isInPage(model)
    ) {
      return false;
    }
    if (model === start || selected.length) selected.push(model);
    if (model === end) return true;
    if (matchModels(model, [DatabaseBlockModel])) return false;
    return model.children.some(visit);
  };
  return doc.root && visit(doc.root) && selected[0] === start ? selected : null;
};

/**
 * Delete the selected text and the blocks between both ends. The end keeps its
 * own block, and with it its format, nested blocks and plugin records.
 */
const deleteSelectedText = (
  doc: Store,
  { from, to }: TextSelection
): { start: BlockModel; end?: BlockModel } | null => {
  const start = doc.getModelById(from.blockId);
  const parent = start && doc.getParent(start);
  if (!start?.text || !parent) return null;

  if (!to || to.blockId === from.blockId) {
    start.text.delete(from.index, from.length);
    return { start };
  }

  const end = doc.getModelById(to.blockId);
  const selected = end?.text && getSelectedBlocks(doc, start, end);
  if (!end?.text || !selected) return null;

  start.text.delete(from.index, start.text.length - from.index);
  end.text.delete(to.index, to.length);

  // Delete from lowest to highest. Children that remain were not selected. A
  // block that a callout does not accept goes to the first line.
  const bringRejectedAt = start.children.length;
  selected
    .slice(1, -1)
    .reverse()
    .forEach(model => {
      if (matchModels(model, [DatabaseBlockModel])) {
        doc.deleteBlock(model);
        return;
      }
      const target = doc.getParent(model);
      // A second note stays with the lines that are left in it.
      if (!target || (target.role === 'root' && model.children.length)) return;
      doc.deleteBlock(model, {
        bringChildrenTo: target,
        bringRejectedTo: start,
        bringRejectedAt,
      });
    });

  return { start, end };
};

/**
 * New blocks go after the first line, so the end cannot stay nested in it. The
 * lines below the end were not selected. They follow it to stay below.
 */
const moveEndOutOfStart = (
  doc: Store,
  start: BlockModel,
  end: BlockModel,
  parent: BlockModel
) => {
  if (doc.getParent(end) !== start) return;
  start.children
    .slice(start.children.indexOf(end))
    .filter(({ flavour }) => doc.schema.isValid(flavour, parent.flavour))
    .reverse()
    .forEach(model => doc.moveBlocks([model], parent, start, false));
};

const addBlocks = (
  doc: any,
  blocks: BlockModel[],
  parent: any,
  from: number
) => {
  blocks.forEach((block, index) => {
    const blockProps = {
      ...getBlockProps(block),
      text: block.text?.clone(),
      children: block.children,
    };
    doc.addBlock(block.flavour, blockProps, parent, from + index);
  });
};

/**
 * Replace the selected text with the given blocks
 *
 * @warning This command is currently being optimized, please do not use it.
 * @param ctx
 * @param next
 * @returns
 */
export const replaceSelectedTextWithBlocksCommand: Command<{
  textSelection: TextSelection;
  blocks: BlockModel[];
}> = (ctx, next) => {
  const { textSelection, blocks, std } = ctx;
  const doc = std.host.store;

  if (!blocks.length) return next();

  // Delete selected text and get startOffset
  const result = deleteSelectedText(doc, textSelection);
  if (!result) return next();
  const { start: startBlockModel, end } = result;
  const startOffset = textSelection.from.index;

  const parent = doc.getParent(startBlockModel.id);
  if (!parent) return next();

  const pattern = getBlocksPattern(
    blocks,
    startBlockModel,
    end ?? startBlockModel
  );
  const startIndex = parent.children.findIndex(
    x => x.id === startBlockModel.id
  );
  if (end && (pattern.multiple || !pattern.canMergeWithStart)) {
    moveEndOutOfStart(doc, startBlockModel, end, parent);
  }
  // Only a selection inside one line has to split it.
  const splitRest = () =>
    splitParagraph(doc, parent, startBlockModel, startIndex, startOffset);

  match(pattern)
    .with({ multiple: false, canMergeWithStart: true }, () => {
      /**
       * Case: Single block that can merge with start block
       *
       * ```tsx
       * const doc = (
       *   <doc>
       *     <paragraph>Hel<anchor />lo</paragraph>
       *     <paragraph>Wor<focus />ld</paragraph>
       *   </doc>
       * );
       *
       * const snapshot = [
       *   <paragraph>111</paragraph>,
       * ];
       *
       * const expected = (
       *   <doc>
       *     <paragraph>Hel111ld</paragraph>
       *   </doc>
       * );
       * ```
       */
      mergeText(startBlockModel, blocks[0], startOffset);
      if (end?.text) {
        const container = doc.getParent(end);
        startBlockModel.text?.join(end.text);
        deleteJoinedBlock(end, startBlockModel.id, {
          bringChildrenTo: startBlockModel,
        });
        // The selection ended in the only line of another note or callout.
        if (container?.role === 'hub' && !container.children.length) {
          doc.deleteBlock(container);
        }
      }
    })
    .with(
      {
        multiple: true,
        canMergeWithStart: true,
        canMergeWithEnd: true,
      },
      () => {
        /**
         * Case: Both first and last blocks are mergable with start and end blocks
         *
         * ```tsx
         * const doc = (
         *   <doc>
         *     <paragraph>Hel<anchor />lo</paragraph>
         *     <paragraph>Wor<focus />ld</paragraph>
         *   </doc>
         * );
         *
         * const snapshot = [
         *   <paragraph>111</paragraph>,
         *   <code />
         *   <code />
         *   <paragraph>222</paragraph>,
         * ];
         *
         * const expected = (
         *   <doc>
         *     <paragraph>Hel111</paragraph>
         *     <code />
         *     <code />
         *     <paragraph>222ld</paragraph>
         *   </doc>
         * );
         */
        const nextBlockModel = end ?? splitRest();
        mergeText(startBlockModel, blocks[0], startOffset);
        mergeText(nextBlockModel, blocks[blocks.length - 1], 0);
        const restBlocks = blocks.slice(1, -1);
        if (restBlocks.length > 0) {
          addBlocks(doc, restBlocks, parent, startIndex + 1);
        }
      }
    )
    .with(
      {
        multiple: true,
        canMergeWithStart: true,
        canMergeWithEnd: false,
      },
      () => {
        /**
         * Case: First block is mergable with start block, but last block isn't with end block
         *
         * ```tsx
         * const doc = (
         *   <doc>
         *     <paragraph>Hel<anchor />lo</paragraph>
         *     <paragraph>Wor<focus />ld</paragraph>
         *   </doc>
         * );
         *
         * const snapshot = [
         *   <paragraph>111</paragraph>,
         *   <code />
         *   <code />
         * ];
         *
         * const expected = (
         *   <doc>
         *     <paragraph>Hel111</paragraph>
         *     <code />
         *     <code />
         *     <paragraph>ld</paragraph>
         *   </doc>
         * );
         * ```
         */
        if (!end) splitRest();
        mergeText(startBlockModel, blocks[0], startOffset);
        const restBlocks = blocks.slice(1);
        if (restBlocks.length > 0) {
          addBlocks(doc, restBlocks, parent, startIndex + 1);
        }
      }
    )
    .with(
      {
        multiple: true,
        canMergeWithStart: false,
        canMergeWithEnd: true,
      },
      () => {
        /**
         * Case: First block isn't mergable with start block, but last block is with end block
         *
         * ```tsx
         * const doc = (
         *   <doc>
         *     <paragraph>Hel<anchor />lo</paragraph>
         *     <paragraph>Wor<focus />ld</paragraph>
         *   </doc>
         * );
         *
         * const snapshot = [
         *   <code />
         *   <code />
         *   <paragraph>222</paragraph>
         * ];
         *
         * const expected = (
         *   <doc>
         *     <paragraph>Hel</paragraph>
         *     <code />
         *     <code />
         *     <paragraph>222ld</paragraph>
         *   </doc>
         * );
         * ```
         */
        const nextBlockModel = end ?? splitRest();
        mergeText(nextBlockModel, blocks[blocks.length - 1], 0);
        const restBlocks = blocks.slice(0, -1);
        if (restBlocks.length > 0) {
          addBlocks(doc, restBlocks, parent, startIndex + 1);
        }
      }
    )
    .otherwise(() => {
      /**
       * Default case: No mergable blocks or blocks that can't be merged
       *
       * ```tsx
       * const doc = (
       *   <doc>
       *     <paragraph>Hel<anchor />lo</paragraph>
       *     <paragraph>Wor<focus />ld</paragraph>
       *   </doc>
       * );
       *
       * const snapshot = [
       *   <code />
       *   <code />
       * ];
       *
       * const expected = (
       *   <doc>
       *     <paragraph>Hel</paragraph>
       *     <code />
       *     <code />
       *     <paragraph>ld</paragraph>
       *   </doc>
       * );
       * ```
       */
      if (!end) splitRest();
      addBlocks(doc, blocks, parent, startIndex + 1);
    });
  return next();
};
