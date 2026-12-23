import { NoteBlockModel } from '@blocksuite/affine-model';
import { matchModels } from '@blocksuite/affine-shared/utils';
import type { Command } from '@blocksuite/std';

import { dedentBlock } from './dedent-block';

export const dedentBlockToRoot: Command<{
  blockId?: string;
  stopCapture?: boolean;
}> = (ctx, next) => {
  let { blockId } = ctx;
  const { std, stopCapture = true } = ctx;
  const { store } = std;
  if (!blockId) {
    const sel = std.selection.getGroup('note').at(0);
    blockId = sel?.blockId;
  }
  if (!blockId) return;
  const block = std.store.getBlock(blockId)?.model;
  if (!block) return;
  // A custom block and the line around it are one.
  const model = store.getMirror(block) ?? block;

  let parent = store.getParent(model);
  let changed = false;
  while (parent && !matchModels(parent, [NoteBlockModel])) {
    if (!changed) {
      if (stopCapture) store.captureSync();
      changed = true;
    }
    const [moved] = std.command.exec(dedentBlock, {
      blockId: model.id,
      stopCapture: true,
    });
    // An image, for example, cannot take the lines after it along.
    if (!moved) break;
    parent = store.getParent(model);
  }

  if (!changed) {
    return;
  }

  return next();
};
