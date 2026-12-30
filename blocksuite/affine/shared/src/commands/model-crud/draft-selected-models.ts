import { type Command, TextSelection } from '@blocksuite/std';
import {
  type BlockModel,
  type DraftModel,
  draftWithMirror,
  type Store,
  toDraftModel,
} from '@blocksuite/store';

/**
 * Complete the drafts with the blocks that are only a part of a selected one,
 * so that they go along: a block that fits in no block that stays, such as the
 * transcript of an attachment, and what nobody can select by itself, such as
 * lines nested in a row of a database or in the block of an absent plugin.
 * `partial` are lines of which only some text is selected. They keep theirs.
 */
function withParts(
  store: Store,
  drafts: DraftModel[],
  partial: (string | undefined)[]
) {
  const taken = new Set<string>();
  const take = ({ id, children }: DraftModel) => {
    taken.add(id);
    children.forEach(take);
  };
  drafts.forEach(take);

  const canStay = (model: BlockModel) => {
    let parent = store.getParent(model);
    if (parent && partial.includes(parent.id)) return true;
    while (parent && parent.role !== 'root') {
      if (!taken.has(parent.id)) {
        if (store.schema.isValid(model.flavour, parent.flavour)) return true;
      } else if (parent.flavour === 'affine:database' || parent.isUnknown) {
        return false;
      }
      parent = store.getParent(parent);
    }
    return false;
  };
  const parts = new Set<string>();
  const complete = (draft: DraftModel): DraftModel => {
    const children = store.getModelById(draft.id)?.children ?? [];
    return {
      ...draft,
      children: children.flatMap(child => {
        const drafted = draft.children.find(({ id }) => id === child.id);
        if (drafted) return complete(drafted);
        if (taken.has(child.id) || canStay(child)) return [];
        const part = toDraftModel(child);
        const add = ({ id, children }: DraftModel) => {
          parts.add(id);
          children.forEach(add);
        };
        add(part);
        return part;
      }),
    };
  };
  // A part can have selected lines in it, which are drafts of their own.
  return drafts.map(complete).filter(({ id }) => !parts.has(id));
}

export const draftSelectedModelsCommand: Command<
  {
    selectedModels?: BlockModel[];
    /** The lines go as a whole, also those of which only some text is selected. */
    wholeLines?: boolean;
  },
  {
    draftedModels: Promise<DraftModel<BlockModel<object>>[]>;
  }
> = (ctx, next) => {
  const models = ctx.selectedModels;
  if (!models) {
    console.error(
      '`selectedModels` is required, you need to use `getSelectedModels` command before adding this command to the pipeline.'
    );
    return;
  }

  const draftedModelsPromise = new Promise<DraftModel[]>(resolve => {
    const draftedModels = models.map(toDraftModel);

    const modelMap = new Map(draftedModels.map(model => [model.id, model]));

    const traverse = (model: DraftModel) => {
      const isDatabase = model.flavour === 'affine:database';
      const children = isDatabase
        ? model.children
        : model.children.filter(
            // The block of an absent plugin has no view to select, so it
            // belongs to its selected parent.
            child =>
              modelMap.has(child.id) ||
              ctx.std.store.getModelById(child.id)?.isUnknown
          );

      children.forEach(child => {
        modelMap.delete(child.id);
        traverse(child);
      });
      model.children = children;
    };

    draftedModels.forEach(traverse);

    // The command that asked can delete the blocks before it uses the drafts.
    const { store, selection } = ctx.std;
    const text = selection.find(TextSelection);
    // A copy at a caret has the whole line.
    const isWhole = ctx.wholeLines || !text || text.isCollapsed();
    const remainingDraftedModels = withParts(
      store,
      [...modelMap.values()],
      isWhole ? [] : [text.from.blockId, text.to?.blockId]
    ).map(model => draftWithMirror(store, model));

    resolve(remainingDraftedModels);
  });

  return next({ draftedModels: draftedModelsPromise });
};
