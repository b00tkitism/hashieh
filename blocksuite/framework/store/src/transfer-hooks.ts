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
  // into". Several old blocks can merge into one new block. Runs before
  // beforeDelete, in the same transaction and Undo step.
  beforeReplace: new Set<(doc: Doc, oldId: string, newId: string) => void>(),
  // An editor created block `id` from a snapshot by itself. The snapshot
  // middlewares only see blocks that a Transformer creates.
  afterRebuild: new Set<
    (doc: Doc, id: string, snapshot: BlockSnapshot) => void
  >(),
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
};

/**
 * Delete blocks whose content already lives in block `newId`, and let
 * embedders carry their metadata over first. Use it instead of `deleteBlock`
 * when a block changes type, because the new type needs a new block ID.
 */
export function deleteReplacedBlocks(
  models: BlockModel | BlockModel[],
  newId: string,
  options?: Parameters<Store['deleteBlock']>[1]
) {
  const replaced = Array.isArray(models) ? models : [models];
  const store = replaced[0]?.store;
  if (!store) return;
  store.transact(() => {
    // Deleting a parent can delete a later block of this list.
    replaced.forEach(({ id }) => {
      transferHooks.beforeReplace.forEach(fn => fn(store.spaceDoc, id, newId));
    });
    replaced.forEach(model => store.deleteBlock(model, options));
  });
}
