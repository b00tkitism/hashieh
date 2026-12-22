import type { TextSelection } from '@blocksuite/std';
import type { BlockModel, Store } from '@blocksuite/store';

/** Child indexes from the root down to the block. */
function pathOf(store: Store, id: string) {
  const path: number[] = [];
  let model: BlockModel | null = store.getModelById(id);
  while (model) {
    const parent = store.getParent(model);
    if (parent) path.unshift(parent.children.indexOf(model));
    model = parent;
  }
  return path;
}

function isBefore(a: number[], b: number[]) {
  const index = b.findIndex((value, i) => value !== a[i]);
  return index !== -1 && (a[index] ?? -1) < b[index];
}

/**
 * Whether a text selection runs across a hidden block of an absent plugin. The
 * block has no view, so no DOM range contains it. It counts as selected when a
 * visible block in its place would be: after the first line, before the last.
 */
export function isHiddenBlockInTextSelection(
  store: Store,
  id: string,
  { from, to }: TextSelection
) {
  if (!to || !store.getModelById(id)?.isUnknown) return false;
  const path = pathOf(store, id);
  return (
    isBefore(pathOf(store, from.blockId), path) &&
    isBefore(path, pathOf(store, to.blockId))
  );
}
