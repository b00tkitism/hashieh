import type { Doc } from 'yjs';

import type { BlockModel, Store } from './model';
import type {
  BlockSnapshot,
  DocSnapshot,
  TransformerMiddleware,
} from './transformer';

// Embedders can carry metadata through block deletion and portable snapshots.
export const transferHooks = {
  beforeDelete: new Set<(doc: Doc | null, id: string) => void>(),
  // `newId` is about to take the place of `oldId`, for example after "Turn
  // into". Several old blocks can merge into one new block, and `newId` can be
  // an existing block that took over the text of `oldId`. Runs before
  // beforeDelete, in the same transaction and Undo step. `joined` is true for
  // such an existing block: other devices may be changing its metadata too.
  beforeReplace: new Set<
    (doc: Doc, oldId: string, newId: string, joined: boolean) => void
  >(),
  // A text split moves the surviving suffix into a new native block.
  // Capture before the original items disappear and finish after creation.
  beforeTextSplit: new Set<
    (
      doc: Doc,
      id: string,
      index: number,
      length: number
    ) => ((to: string) => void) | undefined
  >(),
  // The editor copied block `id` to the new block `copyId` without a snapshot,
  // for example with "Duplicate". Runs in the same Undo step.
  afterCopy: new Set<(doc: Doc, id: string, copyId: string) => void>(),
  // An editor created block `id` from a snapshot by itself, or put the text of
  // the snapshot in the empty line `id`. The snapshot middlewares only see
  // blocks that a Transformer creates. `fromDoc` is the document of the original,
  // if that is known.
  afterRebuild: new Set<
    (doc: Doc, id: string, snapshot: BlockSnapshot, fromDoc?: string) => void
  >(),
  // A store could not finish a write. It only logs that, and what was done
  // already stays. Throw the error to let the caller of the store know.
  writeFailed: new Set<(doc: Doc, error: unknown) => void>(),
  snapshots: new Set<TransformerMiddleware>(),
  // Older importers can display an ordinary document when an archive
  // contains metadata they cannot restore.
  archiveNotices: new Map<
    string,
    (
      docs: readonly DocSnapshot[],
      generateId: () => string
    ) => DocSnapshot | undefined
  >(),
  // Data outside documents that an archive can carry when the user wants it.
  // `ids` maps the document and block IDs in the archive to the imported ones.
  // Both functions name the blobs that belong to the data, and `restore`
  // their MIME types, which file names in an archive cannot always express.
  archiveData: new Map<
    string,
    {
      save(root: Doc): { data: unknown; blobs: string[] } | undefined;
      restore(
        root: Doc,
        data: unknown,
        ids: ReadonlyMap<string, string>
      ): { id: string; type?: string }[];
    }
  >(),
};

/** Carry range metadata across a native split. An empty set adds no transaction. */
export function captureTextSplit(
  store: Store,
  id: string,
  index: number,
  length = 0
) {
  const finishes: ((to: string) => void)[] = [];
  for (const start of transferHooks.beforeTextSplit) {
    const finish = start(store.spaceDoc, id, index, length);
    if (finish) finishes.push(finish);
  }
  return (to: string) => {
    if (finishes.length)
      store.transact(() => finishes.forEach(finish => finish(to)));
  };
}

/** A model, or this much of a block that has none until its transaction ends. */
type Replaced = Pick<BlockModel, 'id' | 'store'>;

/**
 * Delete blocks whose content already lives in block `newId`, and let
 * embedders carry their metadata over first. Use it instead of `deleteBlock`
 * when a block changes type, because the new type needs a new block ID.
 *
 * Nested blocks are deleted too by default, except the hidden blocks of absent
 * plugins: the user cannot see that they would be lost.
 */
export function deleteReplacedBlocks(
  models: Replaced | Replaced[],
  newId: string,
  options: Parameters<Store['deleteBlock']>[1] = {
    deleteChildren: true,
    keepHiddenChildren: true,
  }
) {
  replaceBlocks(models, newId, false, options);
}

function replaceBlocks(
  models: Replaced | Replaced[],
  newId: string,
  joined: boolean,
  options?: Parameters<Store['deleteBlock']>[1]
) {
  const replaced = Array.isArray(models) ? models : [models];
  const store = replaced[0]?.store;
  if (!store) return;
  if (options?.bringChildrenTo) {
    // Or a child that it does not accept would keep the old block, too.
    const bringRejectedTo = store.getModelById(newId) ?? undefined;
    options = { bringRejectedTo, ...options };
  }
  store.transact(() => {
    // Deleting a parent can delete a later block of this list.
    replaced.forEach(({ id }) => {
      transferHooks.beforeReplace.forEach(fn =>
        fn(store.spaceDoc, id, newId, joined)
      );
    });
    replaced.forEach(({ id }) => store.deleteBlock(id, options));
  });
}

/** Whether {@link deleteJoinedBlock} can keep every child of the block. */
export function canKeepChildren(
  model: BlockModel,
  target: BlockModel,
  bringChildrenTo: BlockModel
) {
  const { schema } = model.store;
  return model.children.every(
    ({ flavour }) =>
      schema.isValid(flavour, bringChildrenTo.flavour) ||
      schema.isValid(flavour, target.flavour)
  );
}

/**
 * Delete a block whose text was just joined to block `targetId`. Metadata
 * follows the text. A block that was emptied first has nothing to hand over.
 *
 * A child that `bringChildrenTo` does not accept follows the text too. A
 * callout or a table accepts only lines, but a line can own a plugin's block.
 * The deletion is never refused: the text would then be there twice.
 */
export function deleteJoinedBlock(
  model: BlockModel,
  targetId: string,
  options?: Parameters<Store['deleteBlock']>[1]
) {
  const { store } = model;
  if (options?.bringChildrenTo) {
    const target = store.getModelById(targetId) ?? undefined;
    options = { bringRejectedTo: target, ...options };
  }
  if (model.text?.length) {
    replaceBlocks(model, targetId, true, options);
  } else {
    store.deleteBlock(model, options);
  }
}

/**
 * Delete the blank line on which the user inserted block `newId`. The new block
 * takes its place, so metadata moves over. A line with nested blocks is not
 * blank, even if they are hidden blocks of an absent plugin, so it stays.
 */
export function deleteBlankLine(model: BlockModel, newId: string | undefined) {
  if (!newId || model.text?.length !== 0 || model.children.length) return;
  deleteReplacedBlocks(model, newId);
}

/**
 * Add a copy of a block next to it, and let embedders copy their metadata too.
 * Use it instead of `addBlock` for commands such as "Duplicate". Returns the
 * ID of the copy.
 */
export function addBlockCopy(
  model: BlockModel,
  props: Parameters<Store['addBlock']>[1],
  placement: 'before' | 'after' = 'after'
) {
  const { store } = model;
  const parent = store.getParent(model);
  if (!parent) return;
  const index = parent.children.indexOf(model);
  let copyId: string | undefined;
  store.transact(() => {
    const id = store.addBlock(
      model.flavour,
      props,
      parent,
      placement === 'before' ? index : index + 1
    );
    transferHooks.afterCopy.forEach(fn => fn(store.spaceDoc, model.id, id));
    copyId = id;
  });
  return copyId;
}
