import type {
  BlockSnapshot,
  TransformerMiddleware,
} from '@blocksuite/affine/store';
import * as Y from 'yjs';

import {
  anchorNamespace,
  isAnchorKey,
  portableAnchors,
  restoreAnchors,
} from './anchors-transfer';
import { blockRefs, readBlockRefs, readRefs, retainBlob } from './blob-refs';
import { copy, type Json } from './json';
import { identifier } from './manifest';
import {
  clearRecords,
  recordMaps,
  recordNamespace,
  replaceBlockData,
} from './records';
import { parseTextRoot, textsOf, writeText } from './shared-text';
import { scopeData } from './transactions';
import { noteTransfer, type Transfer } from './transfers';
export { recordMaps, removeBlockData, replaceBlockData } from './records';
export { restoreWorkspaceData, saveWorkspaceData } from './workspace-archive';

type Extra = { pluginData?: Record<string, Record<string, Json>> };
// Hosts that do not know this name skip it, as it is no plugin's.
const refsKey = blockRefs + ':records';
// Follows the plugin's ID.
const textsSuffix = ':texts';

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
    const owner = anchorNamespace(key);
    if (
      owner &&
      isAnchorKey(owner, key) &&
      identifier.safeParse(owner.slice(4)).success
    ) {
      restoreAnchors(doc, owner, id, values, undefined, snapshot);
      continue;
    }
    const plugin = key.slice(4, -textsSuffix.length);
    if (
      key === `ext:${plugin}${textsSuffix}` &&
      identifier.safeParse(plugin).success
    ) {
      const texts = values && typeof values === 'object' ? values : {};
      for (const [name, value] of Object.entries(texts)) {
        if (name && typeof value === 'string') {
          writeText(doc, plugin, id, name, value);
        }
      }
      continue;
    }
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
  scopeData(doc);
}

/** Block `to` is about to take the place of block `from`. */
export function convertBlockData(
  doc: Y.Doc,
  from: string,
  to: string,
  joined?: boolean
) {
  replaceBlockData(doc, from, to, joined);
  noteTransfer(doc, { from, to, reason: 'convert' });
}

/** Block `to` is a copy of block `from` in the same document. */
export function duplicateBlockData(doc: Y.Doc, from: string, to: string) {
  replaceBlockData(doc, from, to);
  noteTransfer(doc, { from, to, reason: 'duplicate' });
}

/**
 * The editor itself made block `id` from a snapshot, or put its text in the
 * empty line `id`. What a plugin has for that line then makes room for what it
 * saved with the text, as a whole, because the keys of two cards must not mix.
 */
export function pasteBlockData(
  doc: Y.Doc,
  id: string,
  snapshot: object,
  fromDoc?: string
) {
  const { pluginData = {} } = snapshot as Extra;
  const namespaces = Object.keys(pluginData).map(
    key => key.split(/:(?:records|texts)$/)[0]
  );
  for (const namespace of new Set(namespaces)) {
    // Holding the files of both lines only keeps more of them.
    if (namespace !== blockRefs) {
      clearRecords(doc, namespace, id);
    }
  }
  restoreBlockData(doc, id, snapshot);
  const from = (snapshot as { id?: unknown }).id;
  noteTransfer(doc, {
    ...(typeof from === 'string' ? { from } : {}),
    to: id,
    reason: 'paste',
    ...(fromDoc !== undefined && fromDoc !== doc.guid ? { fromDoc } : {}),
  });
}

/** The clipboard of an editor passes the document it is mounted on. */
export function snapshotMiddleware(source?: Y.Doc): TransformerMiddleware {
  return ({ slots, docCRUD, assetsManager }) => {
    let doc = source;
    // Imports write new IDs into the snapshot, block by block. The whole
    // snapshot is announced before that.
    const origins = new WeakMap<object, Pick<Transfer, 'from' | 'fromDoc'>>();
    const remember = (snapshot: BlockSnapshot, fromDoc?: string) => {
      if (!origins.has(snapshot)) {
        origins.set(snapshot, { from: snapshot.id, fromDoc });
      }
      snapshot.children?.forEach(child => remember(child, fromDoc));
    };
    let reason: Transfer['reason'] = source ? 'paste' : 'duplicate';
    const announced = slots.beforeImport.subscribe(e => {
      if (e.type === 'page') {
        reason = 'import';
        remember(e.snapshot.blocks, e.snapshot.meta.id);
      } else if (e.type === 'slice') {
        e.snapshot.content.forEach(block => remember(block, e.snapshot.pageId));
      } else if (e.type === 'block') {
        remember(e.snapshot);
      }
    });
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
        const text = parseTextRoot(key);
        if (!text && !key.startsWith('ext:')) {
          continue;
        }
        const namespace = text ? `ext:${text.plugin}` : recordNamespace(key);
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
      const selected =
        e.snapshot.flavour === 'affine:surface'
          ? e.snapshot.props.elements
          : undefined;
      const elements =
        selected && typeof selected === 'object' ? selected : undefined;
      for (const key of namespaces) {
        for (const [name, anchors] of portableAnchors(
          doc,
          key,
          e.model.id,
          elements
        ))
          extra[name] = anchors;
        const nested = doc.share.has(key) && doc.getMap(key).get(e.model.id);
        for (const map of recordMaps(doc, key, e.model.id)) {
          extra[map === nested ? key : key + ':records'] = copy(
            Object.fromEntries(map as Y.Map<Json>)
          );
        }
        const texts = textsOf(doc, e.model.id, key.slice(4));
        if (texts.length) {
          extra[key + textsSuffix] = Object.fromEntries(
            texts.map(({ key, value }) => [key, value])
          );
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
      const { from = id, fromDoc } = origins.get(e.snapshot) ?? {};
      store.transact(() => {
        restoreBlockData(store.spaceDoc, id, e.snapshot);
        const elsewhere = fromDoc !== undefined && fromDoc !== store.id;
        if (from !== id || elsewhere) {
          noteTransfer(store.spaceDoc, {
            from,
            to: id,
            reason,
            ...(elsewhere ? { fromDoc } : {}),
          });
        }
      });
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
      announced.unsubscribe();
      before.unsubscribe();
      save.unsubscribe();
      restore.unsubscribe();
    };
  };
}
