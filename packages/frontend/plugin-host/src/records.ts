import * as Y from 'yjs';

import { blockRefs } from './blob-refs';

// A named root already has the same identity on every peer. Creating a
// nested Y.Map on two offline peers would discard one peer's first edits.
export function recordBlock(name: string) {
  const index = name.indexOf(':', 4);
  return index < 0 ? undefined : name.slice(index + 1);
}

export function removeBlockData(
  doc: Y.Doc | null,
  id: string,
  keepFiles = false
) {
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
    } else if (block === id && !(keepFiles && key === `${blockRefs}:${id}`)) {
      doc.getMap(key).clear();
    }
  }
}

// Records that moved with the text of a line to the existing block it was
// joined to: block ID -> `ext:<plugin ID>` -> records. A device that does not
// know about the join yet can annotate that block at the same time, and Yjs
// would merge the keys of the two cards if they shared a map. A block's own
// records therefore hide the joined ones. `$` cannot occur in a plugin ID.
export const joinedRoot = 'ext:$joined';

// Reading a root that does not exist would create it.
const read = (doc: Y.Doc, name: string) =>
  doc.share.has(name) ? doc.getMap(name) : undefined;

const isMap = (value: unknown): value is Y.Map<unknown> =>
  value instanceof Y.Map;

function joinedMaps(doc: Y.Doc, block: string) {
  const maps = read(doc, joinedRoot)?.get(block);
  return isMap(maps) ? maps : undefined;
}

// Snapshots of older versions hold records in one nested map per block.
const ownMaps = (doc: Y.Doc, namespace: string, block: string) =>
  [read(doc, namespace)?.get(block), read(doc, `${namespace}:${block}`)].filter(
    (map): map is Y.Map<unknown> => isMap(map) && map.size > 0
  );

/**
 * The maps that hold a plugin's records for a block. Later maps win. The
 * namespace is `ext:<plugin ID>`.
 */
export function recordMaps(doc: Y.Doc, namespace: string, block: string) {
  const own = ownMaps(doc, namespace, block);
  const joined = joinedMaps(doc, block)?.get(namespace);
  return !own.length && isMap(joined) && joined.size ? [joined] : own;
}

/** The plugins that may have records for a block from a joined line. */
export const joinedNamespaces = (doc: Y.Doc, block: string) => [
  ...(joinedMaps(doc, block)?.keys() ?? []),
];

/** The map for changes to the records that `recordMaps` returns. */
export function recordsForWriting(
  doc: Y.Doc,
  namespace: string,
  block: string
) {
  const maps = joinedMaps(doc, block);
  const joined = maps?.get(namespace);
  if (isMap(joined)) {
    if (!ownMaps(doc, namespace, block).length) {
      return joined;
    }
    // The hidden records must not come back once the others are deleted.
    maps?.delete(namespace);
  }
  return doc.getMap(`${namespace}:${block}`);
}

function joinRecords(
  doc: Y.Doc,
  namespace: string,
  block: string,
  records: Y.Map<unknown>[]
) {
  let maps = joinedMaps(doc, block);
  if (!maps) {
    maps = new Y.Map();
    doc.getMap(joinedRoot).set(block, maps);
  }
  const joined = new Y.Map();
  for (const [name, value] of records.flatMap(map => [...map])) {
    joined.set(name, value instanceof Y.AbstractType ? value.clone() : value);
  }
  maps.set(namespace, joined);
}

/**
 * Copy the records of block `from` to block `to`, which is a copy of it or is
 * about to take its place. When several blocks merge into one, each plugin
 * keeps the records of the first block that has any: mixing the keys of two
 * blocks could combine one card's question with another card's answer. Pass
 * `joined` if `to` is not a new block, see `joinedRoot`.
 */
export function replaceBlockData(
  doc: Y.Doc,
  from: string,
  to: string,
  joined = false
) {
  const namespaces = new Set(joinedNamespaces(doc, from));
  for (const key of doc.share.keys()) {
    if (!key.startsWith('ext:') || key === joinedRoot) {
      continue;
    }
    const block = recordBlock(key);
    if (block === undefined) {
      namespaces.add(key);
    } else if (block === from) {
      namespaces.add(key.slice(0, -from.length - 1));
    }
  }
  for (const namespace of namespaces) {
    const maps = recordMaps(doc, namespace, from);
    const nested = read(doc, namespace);
    // Holding files for two merged blocks only keeps more of them.
    const files = namespace === blockRefs;
    if (
      !maps.length ||
      (!files && (nested?.has(to) || recordMaps(doc, namespace, to).length))
    ) {
      continue;
    }
    if (joined && !files) {
      joinRecords(doc, namespace, to, maps);
      continue;
    }
    for (const map of maps) {
      if (map === nested?.get(from)) {
        nested.set(to, map.clone());
        continue;
      }
      for (const [name, value] of map) {
        doc.getMap(`${namespace}:${to}`).set(name, value);
      }
    }
  }
}
