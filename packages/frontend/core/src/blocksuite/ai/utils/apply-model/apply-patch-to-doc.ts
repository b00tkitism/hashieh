import type { Store } from '@blocksuite/store';

import { insertFromMarkdown, replaceFromMarkdown } from '../../../utils';
import type { PatchOp } from './markdown-diff';

/**
 * Apply a list of PatchOp to the page doc (children of the first note block)
 * @param doc The page document Store
 * @param patch Array of PatchOp
 * @returns The new ID of each replaced block whose type changed, by its old ID
 */
export async function applyPatchToDoc(
  doc: Store,
  patch: PatchOp[]
): Promise<Map<string, string>> {
  const newIds = new Map<string, string>();
  // Get all note blocks
  const notes = doc.getBlocksByFlavour('affine:note');
  if (notes.length === 0) return newIds;
  // Only handle the first note block
  const note = notes[0].model;

  for (const op of patch) {
    if (op.op === 'delete') {
      // Delete block
      doc.deleteBlock(op.id);
    } else if (op.op === 'replace') {
      if (!note.children.some(child => child.id === op.id)) continue;
      const id = await replaceFromMarkdown(undefined, op.content, doc, op.id);
      if (id && id !== op.id) newIds.set(op.id, id);
    } else if (op.op === 'insert') {
      // Insert new block
      const parentId = note.id;
      const index = op.index;
      await insertFromMarkdown(
        undefined,
        op.block.content,
        doc,
        parentId,
        index,
        op.block.id
      );
    }
  }
  return newIds;
}
