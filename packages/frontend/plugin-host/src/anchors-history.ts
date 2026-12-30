import * as Y from 'yjs';

import { anchorBlocks, type StoredAnchor, storedAnchor } from './anchors-codec';

type Id = StoredAnchor['carrier'];

/** Yjs follows an item's redone link on this client only. Persist equivalent
 * item IDs while that link exists so peers and restarts resolve the same
 * restored range. Preserve the character offset within a merged Yjs item. */
function current(doc: Y.Doc, initial: Id) {
  let at = initial;
  for (let hops = 0; hops < 256; hops++) {
    if (Y.getState(doc.store, at.client) <= at.clock) return initial;
    const item = Y.getItem(doc.store, Y.createID(at.client, at.clock));
    if (!(item instanceof Y.Item) || !item.redone) return at;
    at = {
      client: item.redone.client,
      clock: item.redone.clock + (at.clock - item.id.clock),
    };
  }
  return initial;
}

/** Called only by native Undo/Redo on affected carriers. The nested write
 * runs outside the undo stack. It cannot recreate a removed anchor or
 * replace its parent entry, which the next Undo/Redo may still own. */
export function rebindAnchors(
  doc: Y.Doc,
  name: string,
  blockId: string,
  changed: Y.Transaction['changedParentTypes']
) {
  const map = doc.getMap(name);
  if (!map.size) return;
  const blocks = anchorBlocks(doc);
  const block = blocks.get(blockId);
  if (!block) return;
  if (
    !changed.has(map as never) &&
    !changed.has(block as never) &&
    !(changed.get(blocks as never) ?? []).some(
      event =>
        event instanceof Y.YMapEvent &&
        Object.is(event.target, blocks) &&
        event.keysChanged.has(blockId)
    )
  )
    return;
  const updates: (() => void)[] = [];
  for (const [key, entry] of map) {
    if (!(entry instanceof Y.Map)) continue;
    const before = entry.get('value');
    const parsed = storedAnchor.safeParse(entry);
    if (!parsed.success) continue;
    const repair = (field: string, id: Id) => {
      const next = current(doc, id);
      if (next === id) return;
      const previous = entry.get(field);
      updates.push(() => {
        if (
          map.get(key) === entry &&
          entry.get('value') === before &&
          entry.get(field) === previous
        )
          entry.set(field, next);
      });
    };
    const { carrier, point } = parsed.data;
    repair('carrier', carrier);
    if (point.kind === 'text') {
      repair('start', point.start);
      repair('end', point.end);
    } else if (point.kind === 'region') repair('owner', point.owner);
  }
  if (updates.length)
    doc.transact(
      () => updates.forEach(update => update()),
      'affine-ext:anchors'
    );
}
