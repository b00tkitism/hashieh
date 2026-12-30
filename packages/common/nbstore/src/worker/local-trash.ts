import { applyUpdate, Array as YArray, Doc, Map as YMap } from 'yjs';

import type {
  DocLifecycleResult,
  DocStorage,
  LocalTrashReview,
} from '../storage';

const stale = (): DocLifecycleResult => ({
  timestamp: new Date(0),
  stale: true,
});

/**
 * Read the stored list, not the editor's possibly lagging copy. Generate the
 * removal on a detached document. Neither a stale review nor an interrupted
 * write is allowed to leave the list and the underlying note out of step.
 */
export async function deleteLocalTrash(
  storage: DocStorage,
  docId: string,
  review: LocalTrashReview
): Promise<DocLifecycleResult> {
  const { spaceId } = storage;
  if (
    !storage.deleteLocalTrash ||
    storage.isReadonly ||
    spaceId !== review.workspaceId ||
    !docId ||
    docId === spaceId ||
    docId !== review.docId ||
    storage.localReservedDocIds?.includes(docId)
  ) {
    throw new Error('Unsupported device Trash review');
  }
  const record = await storage.getDoc(spaceId);
  if (!record || record.timestamp.getTime() !== review.rootUpdatedAt)
    return stale();
  if (record.bin.byteLength > 16 * 1024 * 1024)
    throw new Error('Workspace list too large');
  const root = new Doc({ guid: spaceId });
  try {
    applyUpdate(root, record.bin);
    if (root.store.pendingStructs || root.store.pendingDs) return stale();
    for (const [key, value] of root.getMap('spaces')) {
      if (value instanceof Doc && (key === docId) !== (value.guid === docId))
        return stale();
    }
    const pages = root.getMap('meta').get('pages');
    if (!(pages instanceof YArray)) return stale();
    let index = -1;
    let offset = 0;
    for (const page of pages) {
      const field = (key: string) =>
        page instanceof YMap ? page.get(key) : page?.[key];
      if (field('id') === docId) {
        if (
          index !== -1 ||
          field('trash') !== true ||
          field('trashDate') !== review.trashedAt ||
          (field('title') ?? '') !== review.title
        )
          return stale();
        index = offset;
      }
      offset++;
    }
    if (index < 0) return stale();
    let update: Uint8Array | undefined;
    root.once('update', delta => {
      update = delta;
    });
    pages.delete(index, 1);
    if (!update) return stale();
    const timestamp = await storage.deleteLocalTrash(review, update);
    return timestamp ? { timestamp, deletedDocIds: [docId] } : stale();
  } finally {
    root.destroy();
  }
}
