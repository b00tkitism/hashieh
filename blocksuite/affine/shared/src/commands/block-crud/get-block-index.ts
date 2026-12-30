import type { BlockComponent, Command } from '@blocksuite/std';

export const getBlockIndexCommand: Command<
  {
    currentSelectionPath?: string;
    path?: string;
  },
  {
    blockIndex?: number;
    parentBlock?: BlockComponent;
  }
> = (ctx, next) => {
  const path = ctx.path ?? ctx.currentSelectionPath;
  if (!path) {
    console.error(
      '`path` is required, you need to pass it in args or ctx before adding this command to the pipeline.'
    );
    return;
  }

  const { store } = ctx.std;
  const model = store.getModelById(path);
  const anchor = model && store.getAnchor(model);
  const parentModel = anchor && store.getParent(anchor);
  if (!parentModel) return;

  const parentBlock = ctx.std.view.getBlock(parentModel.id);
  if (!parentBlock) return;

  const blockIndex = parentBlock.childBlocks.findIndex(
    x => x.blockId === anchor.id
  );

  next({
    blockIndex,
    parentBlock,
  });
};
