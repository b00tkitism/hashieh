import { NoteBlockModel } from '@blocksuite/affine-model';
import {
  type BlockStdScope,
  type Command,
  TextSelection,
} from '@blocksuite/std';
import type { BlockModel } from '@blocksuite/store';

import { matchModels } from '../../utils/model/checker';
import { getSelectedBlocksCommand } from '../block-crud/get-selected-blocks';
import {
  getBlockSelectionsCommand,
  getImageSelectionsCommand,
  getSurfaceSelectionCommand,
  getTextSelectionCommand,
} from '../selection';

/** Whether a selected block is content, or a container selected as a whole. */
function isWholeBlock(std: BlockStdScope, model: BlockModel) {
  const text = std.selection.find(TextSelection);
  if (model.role !== 'hub' || !text) return true;
  // Lines can be pasted into a note, but not a note into a note.
  if (matchModels(model, [NoteBlockModel])) return false;
  let end = std.store.getModelById(text.to?.blockId ?? '');
  while (end && end !== model) {
    end = std.store.getParent(end);
  }
  return !end;
}

/**
 * Retrieves the selected models based on the provided selection types and mode.
 *
 * @param ctx - The command context, which includes the types of selections to be retrieved and the mode of the selection.
 * @param ctx.types - The selection types to be retrieved. Can be an array of 'block', 'text', 'image', or 'surface'.
 * @param ctx.mode - The mode of the selection. Can be 'all', 'flat', or 'highest'.
 * @param ctx.includeContainers - Also retrieve tables, callouts and similar blocks inside the selection. By default only
 * content blocks are retrieved. A copy needs them, because a cut deletes them.
 * @example
 * // Assuming `commandContext` is an instance of the command context
 * getSelectedModelsCommand(commandContext, (result) => {
 *   console.log(result.selectedModels);
 * });
 *
 * // Example selection:
 * // aaa
 * //   b[bb
 * //     ccc
 * // ddd
 * //   ee]e
 *
 * // all mode: [aaa, bbb, ccc, ddd, eee]
 * // flat mode: [bbb, ccc, ddd, eee]
 * // highest mode: [bbb, ddd]
 *
 * // The match function will be evaluated before filtering using mode
 * @param next - The next function to be called.
 * @returns An object containing the selected models as an array of BlockModel instances.
 */
export const getSelectedModelsCommand: Command<
  {
    types?: Array<'image' | 'text' | 'block' | 'surface'>;
    mode?: 'all' | 'flat' | 'highest';
    includeContainers?: boolean;
  },
  {
    selectedModels: BlockModel[];
  }
> = (ctx, next) => {
  const types = ctx.types ?? ['block', 'text', 'image', 'surface'];
  const mode = ctx.mode ?? 'flat';
  const selectedModels: BlockModel[] = [];
  ctx.std.command
    .chain()
    .tryAll(chain => [
      chain.pipe(getTextSelectionCommand),
      chain.pipe(getBlockSelectionsCommand),
      chain.pipe(getImageSelectionsCommand),
      chain.pipe(getSurfaceSelectionCommand),
    ])
    .pipe(getSelectedBlocksCommand, {
      types,
      mode,
      ...(ctx.includeContainers && {
        roles: ['content', 'hub'],
        filter: el => isWholeBlock(ctx.std, el.model),
      }),
    })
    .pipe(ctx => {
      selectedModels.push(...ctx.selectedBlocks.map(el => el.model));
    })
    .run();

  next({ selectedModels });
};
