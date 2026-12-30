import type * as Y from 'yjs';

import {
  anchorBlocks,
  anchorId,
  anchorRecord,
  anchorValue,
  attachPoint,
  locatePoint,
  maxText,
  storedAnchor,
  textOf,
} from './anchors-codec';
import { anchorNamespace, anchorRoot } from './anchors-transfer';
import { scopeData } from './transactions';

/** The native split deletes the right-hand items, then inserts a copy in a
 * different Y.Text. Capture their positions while those items still exist. */
export function captureAnchorSplit(
  doc: Y.Doc,
  id: string,
  index: number,
  length: number
) {
  const blocks = anchorBlocks(doc);
  const before = blocks.get(id);
  const text = before && textOf(before);
  const right = index + length;
  if (!before || !text || text.length > maxText || right >= text.length) return;
  const moves: ((
    destination: Y.Map<unknown>,
    key: string,
    exact: boolean
  ) => void)[] = [];
  for (const root of doc.share.keys()) {
    if (!root.endsWith(':' + id)) continue;
    const owner = anchorNamespace(root);
    if (!owner || anchorRoot(owner, id) !== root) continue;
    const map = doc.getMap(root);
    for (const [key, value] of map) {
      if (!anchorId.safeParse(key).success) continue;
      const stored = storedAnchor.safeParse(value);
      if (!stored.success || stored.data.point.kind !== 'text') continue;
      const found = locatePoint(doc, before, id, stored.data);
      if (!('target' in found) || found.target.kind !== 'text') continue;
      const { offset, length: span } = found.target;
      if (offset + span <= right) continue;
      const initial = map._map.get(key);
      moves.push((target, to, exact) => {
        if (map._map.get(key) !== initial) return;
        if (!exact || offset < right) {
          // The selection crosses the split. Neither surviving half is
          // the whole annotation and both blocks need to stay readable.
          map.set(
            key,
            anchorRecord(anchorValue(before, null, { kind: 'ambiguous' }))
          );
          return;
        }
        const dest = doc.getMap(anchorRoot(owner, to));
        try {
          if (dest.has(key)) {
            map.set(
              key,
              anchorRecord(anchorValue(before, null, { kind: 'ambiguous' }))
            );
            return;
          }
          const point = attachPoint(target, to, {
            kind: 'text',
            blockId: to,
            offset: offset - right,
            length: span,
          });
          dest.set(key, anchorRecord(anchorValue(target, null, point)));
          map.delete(key);
        } catch {
          map.set(
            key,
            anchorRecord(anchorValue(before, null, { kind: 'ambiguous' }))
          );
        }
      });
    }
  }
  if (!moves.length) return;
  const suffix = text.toString().slice(right);
  return (to: string) => {
    const target = blocks.get(to);
    if (!target || target === before || blocks.get(id) !== before) return;
    const after = textOf(target);
    const exact =
      !!after && after.length === suffix.length && after.toString() === suffix;
    for (const move of moves) move(target, to, exact);
    scopeData(doc);
  };
}
