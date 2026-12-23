import * as Y from 'yjs';

import { blockRefs, copyBlockRefs } from './blob-refs';
import { scopeData } from './transactions';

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
  // While no plugin is on, nothing else tells Undo about data from elsewhere.
  scopeData(doc);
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

const joinedSuffix = '$joined';
const removedSuffix = '$removed';

/**
 * The root for records that moved with the text of lines to the existing block
 * they were joined to: ID of the joined line -> records. A device that does not
 * know about a join yet can annotate that block or join another line to it at
 * the same time. Yjs would mix the keys of two cards in one map, and Undo of
 * one join would take back everything in a map that this join created. So each
 * join of a plugin's card is an entry of its own. `$` cannot occur in a plugin
 * ID.
 */
export const joinedRoot = (namespace: string, block: string) =>
  `${namespace}${joinedSuffix}:${block}`;

/** The `ext:<plugin ID>` that a root with records belongs to. */
export function recordNamespace(name: string) {
  const block = recordBlock(name);
  const root =
    block === undefined ? name : name.slice(0, name.length - block.length - 1);
  return root.endsWith(joinedSuffix)
    ? root.slice(0, -joinedSuffix.length)
    : root;
}

// Reading a root that does not exist would create it.
const read = (doc: Y.Doc, name: string) =>
  doc.share.has(name) ? doc.getMap(name) : undefined;

const isMap = (value: unknown): value is Y.Map<unknown> =>
  value instanceof Y.Map;

// Snapshots of older versions hold records in one nested map per block.
const ownMaps = (doc: Y.Doc, namespace: string, block: string) =>
  [read(doc, namespace)?.get(block), read(doc, `${namespace}:${block}`)].filter(
    isMap
  );

type Card = {
  maps: Y.Map<unknown>[];
  /** Only for a joined card, see `lastWrites`. */
  removed?: unknown;
};

/**
 * The last write of each key, also of removed ones, which Yjs remembers. A line
 * only joins a block whose cards have been removed, and the entry
 * `<line>$removed` keeps the last writes of those cards. It tells a leftover of
 * a removed card from a card that lost a key in another way, such as Undo.
 */
const lastWrites = (maps: Y.Map<unknown>[]) =>
  maps.flatMap(({ _map }) => [..._map.values()].map(writeId));
const writeId = ({ lastId: { client, clock } }: Y.Item) => `${client}:${clock}`;

// All cards of a plugin for a block, in the same order on every device. More
// than one has records only after concurrent edits.
function allCards(doc: Y.Doc, namespace: string, block: string): Card[] {
  const root = read(doc, joinedRoot(namespace, block));
  return [
    { maps: ownMaps(doc, namespace, block) },
    ...[...(root ?? [])]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .flatMap(([from, map]) =>
        isMap(map)
          ? [{ maps: [map], removed: root?.get(from + removedSuffix) }]
          : []
      ),
  ];
}

const cardsOf = (doc: Y.Doc, namespace: string, block: string) =>
  allCards(doc, namespace, block).filter(({ maps }) =>
    maps.some(({ size }) => size)
  );

// A device can change a card that another device is removing. Only that change
// survives. The other keys of such a leftover are still removed, and nobody has
// written them since.
function isLeftover({ maps }: Card, { removed }: Card) {
  if (!Array.isArray(removed)) {
    return false;
  }
  const known = new Set<unknown>(removed);
  return maps
    .flatMap(({ _map }) => [..._map.keys()])
    .some(key =>
      maps.every(({ _map }) => {
        const item = _map.get(key);
        return !item || (item.deleted && known.has(writeId(item)));
      })
    );
}

/**
 * The maps that hold a plugin's records for a block. Later maps win. The
 * namespace is `ext:<plugin ID>`. Of several whole cards, the block's own comes
 * before joined ones. A leftover never hides the card that joined after it was
 * removed.
 */
export function recordMaps(doc: Y.Doc, namespace: string, block: string) {
  const cards = cardsOf(doc, namespace, block);
  const visible =
    cards.find(card => !cards.some(other => isLeftover(card, other))) ??
    cards[0];
  return visible?.maps.filter(({ size }) => size) ?? [];
}

/** Whether a block has records of the plugin in another card than `map`. */
export const hasOtherCard = (
  doc: Y.Doc,
  namespace: string,
  block: string,
  map: unknown
) =>
  cardsOf(doc, namespace, block).some(
    ({ maps }) => !maps.some(item => item === map)
  );

/** The map for changes to the records that `recordMaps` returns. */
export function recordsForWriting(
  doc: Y.Doc,
  namespace: string,
  block: string
) {
  const [visible] = recordMaps(doc, namespace, block);
  const own = ownMaps(doc, namespace, block);
  const joined = own.some(map => map === visible) ? undefined : visible;
  // Hidden records must not come back once the others are deleted.
  if (joined) {
    // The maps stay, see `lastWrites`.
    own.forEach(map => map.clear());
  }
  const root = read(doc, joinedRoot(namespace, block));
  for (const [key, map] of root ?? []) {
    if (map !== joined && isMap(map) && map.size) {
      root?.delete(key);
      root?.delete(key + removedSuffix);
    }
  }
  return joined ?? doc.getMap(`${namespace}:${block}`);
}

function joinRecords(
  doc: Y.Doc,
  namespace: string,
  from: string,
  to: string,
  records: Y.Map<unknown>[]
) {
  const joined = new Y.Map();
  for (const [name, value] of records.flatMap(map => [...map])) {
    joined.set(name, value instanceof Y.AbstractType ? value.clone() : value);
  }
  const root = doc.getMap(joinedRoot(namespace, to));
  const removed = allCards(doc, namespace, to).flatMap(({ maps }) =>
    lastWrites(maps)
  );
  root.set(from, joined);
  if (removed.length) {
    root.set(from + removedSuffix, removed);
  } else {
    root.delete(from + removedSuffix);
  }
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
  const namespaces = new Set<string>();
  for (const key of doc.share.keys()) {
    if (key.startsWith('ext:') && (recordBlock(key) ?? from) === from) {
      namespaces.add(recordNamespace(key));
    }
  }
  for (const namespace of namespaces) {
    const maps = recordMaps(doc, namespace, from);
    const nested = read(doc, namespace);
    if (namespace === blockRefs) {
      // Holding files for two merged blocks only keeps more of them.
      copyBlockRefs(doc, from, to);
      continue;
    }
    if (!maps.length || recordMaps(doc, namespace, to).length) {
      continue;
    }
    if (joined) {
      joinRecords(doc, namespace, from, to, maps);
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
  scopeData(doc);
}
