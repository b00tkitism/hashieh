import { ClipboardAdapter } from '@blocksuite/affine-shared/adapters';
import type { BlockStdScope } from '@blocksuite/std';
import {
  BlockSnapshotSchema,
  type Store,
  transferHooks,
} from '@blocksuite/store';

export const BLOCKSUITE_SURFACE = 'blocksuite/surface';

/**
 * An image that is too large for a snapshot travels as a file. Its snapshot
 * for the canvas still holds the embedder metadata, so give that metadata to
 * the block made from the file.
 */
export function restoreImageMetadata(
  store: Store,
  id: string,
  surfaceData: string
) {
  const [snapshot] = JSON.parse(surfaceData).snapshot;
  const { data } = BlockSnapshotSchema.safeParse(snapshot);
  if (data?.flavour !== 'affine:image') return;
  store.transact(() => {
    transferHooks.afterRebuild.forEach(fn => fn(store.spaceDoc, id, data));
  });
}

/** Read an image that was copied on a canvas as a file with metadata. */
export function readImageWithMetadata(
  std: BlockStdScope,
  data: DataTransfer | null
) {
  if (data?.files.length !== 1) return null;
  try {
    const items = std.clipboard.readFromClipboard(data);
    // With a snapshot for pages the metadata comes with the block.
    if (!items[BLOCKSUITE_SURFACE] || items[ClipboardAdapter.MIME]) return null;
    const clipboardData = new DataTransfer();
    clipboardData.items.add(data.files[0]);
    return {
      event: new ClipboardEvent('paste', { clipboardData }),
      surfaceData: items[BLOCKSUITE_SURFACE] as string,
    };
  } catch {
    // Nothing on the clipboard was copied from an editor.
    return null;
  }
}
