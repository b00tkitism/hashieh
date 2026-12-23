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

/**
 * Copy the records of block `from` to block `to`, which is a copy of it or is
 * about to take its place. When several blocks merge into one, each plugin
 * keeps the records of the first block that has any: mixing the keys of two
 * blocks could combine one card's question with another card's answer.
 */
export function replaceBlockData(doc: Y.Doc, from: string, to: string) {
  const namespaces = new Set<string>();
  for (const key of doc.share.keys()) {
    if (!key.startsWith('ext:')) {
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
    // Reading a root that does not exist would create it.
    const read = (name: string) =>
      doc.share.has(name) ? doc.getMap(name) : undefined;
    const nested = read(namespace);
    // Holding files for two merged blocks only keeps more of them.
    if (
      namespace !== blockRefs &&
      (read(`${namespace}:${to}`)?.size || nested?.has(to))
    ) {
      continue;
    }
    for (const [name, value] of read(`${namespace}:${from}`) ?? []) {
      doc.getMap(`${namespace}:${to}`).set(name, value);
    }
    const saved = nested?.get(from);
    if (nested && saved instanceof Y.Map) {
      nested.set(to, saved.clone());
    }
  }
}
