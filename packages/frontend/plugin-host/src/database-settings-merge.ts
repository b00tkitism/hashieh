import * as Y from 'yjs';

import { stableText } from './json';

type Data = Record<string, unknown>;

/** Patch in place when the array still has the same members and order.
 * This keeps independent edits to widths, card headers and group settings
 * separate even if two devices wrote them while disconnected. */
export function applyViewFields(
  target: Y.Map<unknown>,
  raw: Data,
  proposal: Data,
  share: (value: unknown) => unknown
) {
  function write(
    map: Y.Map<unknown>,
    name: string,
    before: unknown,
    after: unknown,
    identity?: string
  ) {
    if (stableText(before) === stableText(after)) return;
    if (after === undefined) {
      map.delete(name);
      return;
    }
    const previous = map.get(name);
    if (previous instanceof Y.Map && isRecord(before) && isRecord(after)) {
      merge(previous, before, after);
      return;
    }
    if (
      identity &&
      previous instanceof Y.Array &&
      Array.isArray(before) &&
      Array.isArray(after) &&
      before.length === after.length &&
      before.every(
        (v, i) =>
          previous.get(i) instanceof Y.Map && v[identity] === after[i][identity]
      )
    ) {
      for (let i = 0; i < before.length; i++)
        merge(previous.get(i), before[i], after[i]);
      return;
    }
    map.set(name, share(after));
  }
  function merge(map: Y.Map<unknown>, before: Data, after: Data) {
    for (const name of new Set([
      ...Object.keys(before),
      ...Object.keys(after),
    ])) {
      write(map, name, before[name], after[name]);
    }
  }
  const previous = raw.groupBy;
  const incoming = proposal.groupBy;
  const replaceGroups =
    'groupBy' in proposal &&
    (!isRecord(previous) ||
      !isRecord(incoming) ||
      previous.columnId !== incoming.columnId ||
      previous.name !== incoming.name);
  for (const [name, next] of Object.entries(proposal)) {
    // A native grouping strategy and its column must win or lose together.
    // Replace both subtrees on retarget, even when both property lists are empty.
    if (replaceGroups && (name === 'groupBy' || name === 'groupProperties')) {
      if (next === undefined) target.delete(name);
      else target.set(name, share(next));
      continue;
    }
    const identity =
      name === 'columns'
        ? 'id'
        : name === 'groupProperties'
          ? 'key'
          : undefined;
    write(target, name, raw[name], next, identity);
  }
}

function isRecord(item: unknown): item is Data {
  return typeof item === 'object' && item !== null && !Array.isArray(item);
}
