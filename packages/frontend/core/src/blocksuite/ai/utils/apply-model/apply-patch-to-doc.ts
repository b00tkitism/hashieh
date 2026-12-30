import type { Store } from '@blocksuite/store';

import {
  deleteFromMarkdown,
  insertBlockFromMarkdown,
  MovedBlocks,
  replaceFromMarkdown,
} from '../../../utils';
import type { PatchOp } from './markdown-diff';

/**
 * Apply a list of PatchOp to the page doc (children of the first note block)
 * @param doc The page document Store
 * @param patch Array of PatchOp
 * @param moved Use the same object for all patches of one AI answer, so that a
 * block that one patch deletes and another adds keeps its data
 * @returns The IDs of the blocks that now hold the content of each replaced or
 * inserted block, in order, by the ID in the patch
 */
export async function applyPatchToDoc(
  doc: Store,
  patch: PatchOp[],
  moved = new MovedBlocks()
): Promise<Map<string, string[]>> {
  const newIds = new Map<string, string[]>();
  // Get all note blocks
  const notes = doc.getBlocksByFlavour('affine:note');
  if (notes.length === 0) return newIds;
  // Only handle the first note block
  const note = notes[0].model;

  for (const op of patch) {
    if (op.op === 'delete') {
      await deleteFromMarkdown(doc, op.id, moved);
    } else if (op.op === 'replace') {
      if (!note.children.some(child => child.id === op.id)) continue;
      newIds.set(
        op.id,
        await replaceFromMarkdown(undefined, op.content, doc, op.id, moved)
      );
    } else if (op.op === 'insert') {
      newIds.set(
        op.block.id,
        await insertBlockFromMarkdown(
          op.block.content,
          doc,
          note.id,
          op.index,
          op.block.id,
          moved
        )
      );
    }
  }
  return newIds;
}
