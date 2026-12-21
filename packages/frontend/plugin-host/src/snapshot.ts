import type { TransformerMiddleware } from '@blocksuite/affine/store';
import * as Y from 'yjs';

import { copy, type Json } from './json';
import { identifier } from './manifest';
import { recordBlock } from './records';
export { removeBlockData } from './records';

type Extra = { pluginData?: Record<string, Record<string, Json>> };

export function snapshotMiddleware(source?: Y.Doc): TransformerMiddleware {
  return ({ slots, docCRUD }) => {
    let doc = source;
    const before = slots.beforeExport.subscribe(e => {
      if (e.type === 'page') {
        doc = e.page.spaceDoc;
      }
      // Export models are drafts without a store. A duplicated document or
      // template is a slice with no page event and no mounted clipboard.
      if (e.type === 'slice') {
        doc = source ?? docCRUD.get(e.slice.docId)?.spaceDoc;
      }
    });
    const save = slots.afterExport.subscribe(e => {
      if (e.type !== 'block' || !doc) {
        return;
      }
      const extra: NonNullable<Extra['pluginData']> = {};
      for (const key of doc.share.keys()) {
        if (!key.startsWith('ext:')) {
          continue;
        }
        const block = recordBlock(key);
        if (block !== undefined) {
          const namespace = key.slice(0, key.indexOf(':', 4));
          if (
            block === e.model.id &&
            identifier.safeParse(namespace.slice(4)).success
          ) {
            const records = doc.getMap(key);
            if (records.size) {
              extra[namespace + ':records'] = copy(records.toJSON());
            }
          }
          continue;
        }
        if (!identifier.safeParse(key.slice(4)).success) {
          continue;
        }
        const values = doc.getMap(key).get(e.model.id);
        if (values instanceof Y.Map) {
          extra[key] = copy(values.toJSON());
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
      const data = (e.snapshot as Extra).pluginData;
      if (!data) {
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
          const map = e.model.store.spaceDoc.getMap(
            namespace + ':' + e.model.id
          );
          for (const [name, value] of Object.entries(copy(values))) {
            map.set(name, value);
          }
          continue;
        }
        const map = e.model.store.spaceDoc.getMap(key);
        map.set(e.model.id, new Y.Map(Object.entries(copy(values))));
      }
    });
    return () => {
      before.unsubscribe();
      save.unsubscribe();
      restore.unsubscribe();
    };
  };
}
