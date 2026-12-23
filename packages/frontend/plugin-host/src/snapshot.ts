import type { TransformerMiddleware } from '@blocksuite/affine/store';
import * as Y from 'yjs';

import { copy, type Json } from './json';
import { identifier } from './manifest';
import { recordBlock } from './records';
export { removeBlockData, replaceBlockData } from './records';

type Extra = { pluginData?: Record<string, Record<string, Json>> };

/** Write the records a snapshot carries to the block created from it. */
export function restoreBlockData(doc: Y.Doc, id: string, snapshot: object) {
  const data = (snapshot as Extra).pluginData;
  if (!data || typeof data !== 'object') {
    return;
  }
  for (const [key, values] of Object.entries(data)) {
    const namespace = key.replace(/:records$/, '');
    if (
      !key.startsWith('ext:') ||
      !identifier.safeParse(namespace.slice(4)).success ||
      !values ||
      typeof values !== 'object' ||
      Array.isArray(values)
    ) {
      continue;
    }
    if (namespace !== key) {
      const map = doc.getMap(namespace + ':' + id);
      for (const [name, value] of Object.entries(copy(values))) {
        map.set(name, value);
      }
      continue;
    }
    doc.getMap(key).set(id, new Y.Map(Object.entries(copy(values))));
  }
}

export function snapshotMiddleware(source?: Y.Doc): TransformerMiddleware {
  return ({ slots, docCRUD }) => {
    let doc = source;
    // A document can have one root per annotated block. Index the plugin
    // names once per export so each block only looks up its own records.
    const namespaces = new Set<string>();
    let indexed: Y.Doc | undefined;
    let size = 0;
    function index(current: Y.Doc) {
      if (indexed === current && size === current.share.size) {
        return;
      }
      namespaces.clear();
      for (const key of current.share.keys()) {
        if (!key.startsWith('ext:')) {
          continue;
        }
        const block = recordBlock(key);
        const namespace =
          block === undefined
            ? key
            : key.slice(0, key.length - block.length - 1);
        if (
          !namespaces.has(namespace) &&
          identifier.safeParse(namespace.slice(4)).success
        ) {
          namespaces.add(namespace);
        }
      }
      indexed = current;
      size = current.share.size;
    }
    const before = slots.beforeExport.subscribe(e => {
      if (e.type === 'page') {
        doc = e.page.spaceDoc;
      }
      // Export models are drafts without a store. A duplicated document or
      // template is a slice with no page event and no mounted clipboard. A
      // mounted clipboard can also copy a slice of another document.
      if (e.type === 'slice') {
        doc = docCRUD.get(e.slice.docId)?.spaceDoc ?? source;
      }
    });
    const save = slots.afterExport.subscribe(e => {
      if (e.type !== 'block' || !doc) {
        return;
      }
      const extra: NonNullable<Extra['pluginData']> = {};
      index(doc);
      for (const key of namespaces) {
        const name = key + ':' + e.model.id;
        if (doc.share.has(name)) {
          const records = doc.getMap<Json>(name);
          if (records.size) {
            extra[key + ':records'] = copy(Object.fromEntries(records));
          }
        }
        const values = doc.share.has(key) && doc.getMap(key).get(e.model.id);
        if (values instanceof Y.Map) {
          extra[key] = copy(Object.fromEntries(values));
        }
      }
      if (Object.keys(extra).length) {
        (e.snapshot as Extra).pluginData = extra;
      }
    });
    const restore = slots.afterImport.subscribe(e => {
      if (e.type !== 'block') {
        return;
      }
      const { store, id } = e.model;
      store.transact(() => restoreBlockData(store.spaceDoc, id, e.snapshot));
    });
    return () => {
      before.unsubscribe();
      save.unsubscribe();
      restore.unsubscribe();
    };
  };
}
