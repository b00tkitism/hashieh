import { type Command, TextSelection } from '@blocksuite/std';
import {
  type BlockModel,
  type DraftModel,
  Slice,
  type Store,
} from '@blocksuite/store';

import { isHiddenBlockInTextSelection } from '../../utils/model/hidden-block';

// Copying a word must not take along a hidden block that the word's line owns.
function dropUnselectedHiddenBlocks(
  store: Store,
  model: DraftModel,
  selection: TextSelection
) {
  model.children = model.children.filter(
    child =>
      !store.getModelById(child.id)?.isUnknown ||
      isHiddenBlockInTextSelection(store, child.id, selection)
  );
  model.children.forEach(child =>
    dropUnselectedHiddenBlocks(store, child, selection)
  );
}

export const copySelectedModelsCommand: Command<{
  draftedModels?: Promise<DraftModel<BlockModel<object>>[]>;
  onCopy?: () => void;
}> = (ctx, next) => {
  const models = ctx.draftedModels;
  if (!models) {
    console.error(
      '`draftedModels` is required, you need to use `draftSelectedModels` command before adding this command to the pipeline.'
    );
    return;
  }

  const selection = ctx.std.selection.find(TextSelection);
  models
    .then(models => {
      if (selection) {
        models.forEach(model =>
          dropUnselectedHiddenBlocks(ctx.std.store, model, selection)
        );
      }
      const slice = Slice.fromModels(ctx.std.store, models);

      return ctx.std.clipboard.copy(slice);
    })
    .then(() => ctx.onCopy?.())
    .catch(console.error);
  return next();
};
