import type * as Y from 'yjs';

// A named root already has the same identity on every peer. Creating a
// nested Y.Map on two offline peers would discard one peer's first edits.
export function recordBlock(name: string) {
  const index = name.indexOf(':', 4);
  return index < 0 ? undefined : name.slice(index + 1);
}

export function removeBlockData(doc: Y.Doc | null, id: string) {
  if (!doc) {
    return;
  }
  for (const key of doc.share.keys()) {
    if (!key.startsWith('ext:')) {
      continue;
    }
    const block = recordBlock(key);
    if (block === undefined) {
      doc.getMap(key).delete(id);
    } else if (block === id) {
      doc.getMap(key).clear();
    }
  }
}
