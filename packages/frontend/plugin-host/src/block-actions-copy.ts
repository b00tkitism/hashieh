import type { BlockSnapshot, Store } from '@blocksuite/affine/store';
import * as Y from 'yjs';

import { unavailable } from './access-session';
import { invalid, type Result, type Tree, treeOf } from './block-actions-state';
import { stale } from './confirmed-change';
import { PluginError } from './errors';
import { copy, stableText } from './json';
import type { NativePage } from './native-page';
import { validId } from './reviewed-note';
import {
  duplicateBlockData,
  pasteBlockData,
  snapshotMiddleware,
} from './snapshot';

type Reference = {
  pageId: string;
  params?: { blockIds?: string[] };
};
type Delta = { insert: string; attributes?: { reference?: Reference } };
type Property = { value: unknown } | { text: Delta[] };
type Content = {
  id: string;
  parent: string;
  flavour: string;
  props: Record<string, Property>;
  pluginData?: unknown;
};

function properties(page: NativePage, id: string) {
  const values: [string, Property][] = [];
  for (const [key, value] of page.api.get(id)) {
    if (!key.startsWith('prop:')) continue;
    const field = key.slice(5);
    if (!field || ['id', 'children', 'flavour', '__proto__'].includes(field))
      throw invalid();
    values.push([
      field,
      value instanceof Y.Text
        ? { text: copy(value.toDelta()) }
        : { value: copy(value) },
    ]);
  }
  return Object.fromEntries(values);
}

/** Snapshot plugin records and file references through the same middleware as
 * native copy. Keep native Y.Text runs separately, including unfamiliar marks. */
export function capture(page: NativePage, store: Store, tree: Tree): Content[] {
  const model = store.getModelById(tree.rows[0].id);
  if (!model || !tree.portable) throw unavailable();
  const job = store.getTransformer([snapshotMiddleware(page.note.body)]);
  const records = new Map<string, unknown>();
  const collect = (snapshot: BlockSnapshot) => {
    records.set(snapshot.id, (snapshot as { pluginData?: unknown }).pluginData);
    snapshot.children?.forEach(collect);
  };
  try {
    const snapshot = job.blockToSnapshot(model);
    if (!snapshot) throw unavailable();
    collect(snapshot);
  } finally {
    job[Symbol.dispose]();
  }
  if (records.size !== tree.rows.length) throw stale();
  let size = 0;
  return tree.rows.map(({ id, parent, flavour }) => {
    if (!records.has(id)) throw stale();
    const row: Content = {
      id,
      parent,
      flavour,
      props: properties(page, id),
      pluginData: records.get(id),
    };
    size += JSON.stringify(row).length;
    if (size > 1_000_000)
      throw new PluginError('limit', 'Block data too large to copy');
    return row;
  });
}

// Preserve external links. Internal links between copied blocks point to the
// new IDs, in the destination note, without changing links in the original.
function materialize(
  props: Content['props'],
  oldDoc: string,
  newDoc: string,
  ids: Map<string, string>
) {
  const native: [string, unknown][] = [];
  for (const [key, prop] of Object.entries(props)) {
    if ('text' in prop) {
      for (const delta of prop.text) {
        const ref = delta.attributes?.reference;
        const links = ref?.params?.blockIds;
        if (!ref || ref.pageId !== oldDoc || links?.length !== 1) continue;
        const target = ids.get(links[0]);
        if (target) {
          ref.pageId = newDoc;
          links[0] = target;
        }
      }
      const text = new Y.Text();
      text.applyDelta(prop.text);
      native.push([key, text]);
    } else native.push([key, prop.value]);
  }
  return Object.fromEntries(native);
}

export function copyTree(
  content: Content[],
  from: string,
  page: NativePage,
  parent: string,
  index: number
) {
  const { api, note } = page;
  const { store } = api.writable();
  const ids = new Map<string, string>();
  const picked = new Set<string>();
  for (const part of content) {
    const id = store.workspace.idGenerator();
    if (!validId(id) || api.blocks.has(id) || picked.has(id))
      throw unavailable();
    picked.add(id);
    ids.set(part.id, id);
  }
  const expected = copy(content);
  for (const [offset, part] of expected.entries()) {
    const source = part.id;
    const id = ids.get(source);
    const into = offset ? ids.get(part.parent) : parent;
    if (!id || !into) throw invalid();
    const props = materialize(part.props, from, note.id, ids);
    const inserted = store.addBlock(
      part.flavour,
      { ...props, id },
      into,
      offset ? undefined : index
    );
    if (inserted !== id || !api.blocks.has(id) || api.parent(id) !== into)
      throw stale();
    if (stableText(properties(page, id)) !== stableText(part.props))
      throw unavailable();
    if (from === note.id) duplicateBlockData(note.body, source, id);
    else
      pasteBlockData(
        note.body,
        id,
        {
          id: source,
          props:
            part.props.text && 'text' in part.props.text
              ? { text: { delta: part.props.text.text } }
              : {},
          pluginData: part.pluginData,
        },
        from
      );
    part.id = id;
    part.parent = into;
  }
  const blockId = expected[0].id;
  if (api.children(parent)[index] !== blockId) throw stale();
  const result: Result = {
    status: 'applied',
    docId: note.id,
    blockId,
    ids: [...ids].map(([from, to]) => ({ from, to })),
  };
  return {
    result,
    verify() {
      const current = treeOf(page, blockId, store);
      if (stableText(capture(page, store, current)) !== stableText(expected))
        throw stale();
    },
  };
}
