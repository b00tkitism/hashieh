import type { TransformerMiddleware } from '@blocksuite/affine/store';
import * as Y from 'yjs';

import { blockRefs, readBlockRefs, readRefs, retainBlob } from './blob-refs';
import { copy, type Json } from './json';
import { identifier } from './manifest';
import { joinedNamespaces, recordBlock, recordMaps } from './records';
export { recordMaps, removeBlockData, replaceBlockData } from './records';
export { restoreWorkspaceData, saveWorkspaceData } from './workspace-archive';

type Extra = { pluginData?: Record<string, Record<string, Json>> };
// Hosts that do not know this name skip it, as it is no plugin's.
const refsKey = blockRefs + ':records';

function snapshotRefs(snapshot: object) {
  const refs = (snapshot as Extra).pluginData?.[refsKey];
  return refs && typeof refs === 'object' && !Array.isArray(refs)
    ? readRefs(Object.entries(refs)).filter(
        ({ plugin }) => identifier.safeParse(plugin).success
      )
    : [];
}

/** Write the records a snapshot carries to the block created from it. */
export function restoreBlockData(doc: Y.Doc, id: string, snapshot: object) {
  const data = (snapshot as Extra).pluginData;
  if (!data || typeof data !== 'object') {
    return;
  }
  for (const { plugin, key, info } of snapshotRefs(snapshot)) {
    retainBlob(doc, id, plugin, key, info);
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
  return ({ slots, docCRUD, assetsManager }) => {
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
      for (const key of joinedNamespaces(doc, e.model.id)) {
        // A block's own records, saved above, hide those of a joined line.
        if (
          !extra[key + ':records'] &&
          !Object.keys(extra[key] ?? {}).length &&
          identifier.safeParse(key.slice(4)).success
        ) {
          const records = recordMaps(doc, key, e.model.id).flatMap(map => [
            ...(map as Y.Map<Json>),
          ]);
          if (records.length) {
            extra[key + ':records'] = copy(Object.fromEntries(records));
          }
        }
      }
      const refs = readBlockRefs(doc, e.model.id);
      if (refs.length) {
        extra[refsKey] = Object.fromEntries(
          refs.map(({ plugin, key, info }) => [`${plugin}:${key}`, info])
        );
        // An archive stores the files that this map lists.
        for (const { key } of refs) {
          assetsManager.getPathBlobIdMap().set(`plugin:${key}`, key);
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
      const assets = assetsManager.getAssets();
      for (const { key, info } of snapshotRefs(e.snapshot)) {
        const file = assets.get(key);
        if (!file) {
          continue;
        }
        // File names in an archive cannot express every type.
        if (info.mime && file.type !== info.mime) {
          assets.set(key, new Blob([file], { type: info.mime }));
        }
        assetsManager.getPathBlobIdMap().set(`plugin:${key}`, key);
      }
    });
    return () => {
      before.unsubscribe();
      save.unsubscribe();
      restore.unsubscribe();
    };
  };
}
