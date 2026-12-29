import { deleteReplacedBlocks } from '@blocksuite/affine/store';

import { unavailable } from './access-session';
import { capture, copyTree } from './block-actions-copy';
import {
  type ActionState,
  type BlockRequest,
  invalid,
  owner,
  type Result,
  type Turn,
  turnFlavour,
} from './block-actions-state';
import { stale } from './confirmed-change';
import type { DataContext } from './doc-handle';
import { inlineMark, inspectInline } from './inline-types';
import { stableText } from './json';
import type { NativePage } from './native-page';

export function change<T>(data: DataContext, page: NativePage, work: () => T) {
  let result!: T;
  page.doc.transact(() => {
    const guard = data.authorizations.get(page.doc);
    if (!guard) throw unavailable();
    guard(page.note.body, true);
    result = work();
  });
  return result;
}

function turn(page: NativePage, state: ActionState, type: Turn) {
  const { api, note } = page;
  const { store, Text } = api.writable();
  const { root, index } = state;
  const { id } = root;
  const flavour = turnFlavour(type);
  if (!state.types.includes(type)) throw invalid();
  if (root.flavour === flavour) {
    store.updateBlock(id, { type });
    if (api.get(id).get('prop:type') !== type) throw stale();
    return id;
  }

  // Native Turn Into looks up the newly created model before replacing the
  // old one. In one undoable plugin transaction new models only exist after
  // commit, so use the same store operations and transfer hooks by ID.
  const text = api.text(id);
  const line = api.get(id);
  const next = store.addBlock(
    flavour,
    {
      type,
      text: new Text(text.clone()),
      textAlign: line.get('prop:textAlign'),
      'meta:createdAt': line.get('prop:meta:createdAt'),
      'meta:createdBy': line.get('prop:meta:createdBy'),
      'meta:updatedAt': line.get('prop:meta:updatedAt'),
      'meta:updatedBy': line.get('prop:meta:updatedBy'),
      children: root.children.map(child => {
        const model = store.getModelById(child);
        if (!model) throw unavailable();
        return model;
      }),
    },
    root.parent,
    index
  );
  if (
    !api.blocks.has(next) ||
    stableText(api.text(next).toDelta()) !== stableText(text.toDelta())
  )
    throw unavailable();
  deleteReplacedBlocks({ id, store }, next, { deleteChildren: false });
  if (
    api.blocks.has(id) ||
    api.children(root.parent)[index] !== next ||
    stableText(api.children(next)) !== stableText(root.children)
  )
    throw stale();

  for (const row of state.tree.rows) {
    const key = row.id === id ? next : row.id;
    if (!api.get(key).has('prop:text') || row.flavour === 'affine:callout')
      continue;
    const value = api.text(key);
    for (const { offset, object } of inspectInline(value)) {
      if (
        object.kind !== 'reference' ||
        object.pageId !== note.id ||
        object.blockId !== id
      )
        continue;
      value.format(offset, 1, inlineMark({ ...object, blockId: next }));
    }
  }
  return next;
}

/** Only an active native editor loads the command implementations. */
export async function nativeStep(input: BlockRequest) {
  const { action } = input;
  const nesting =
    action === 'indent' || action === 'outdent'
      ? await import('@blocksuite/affine/blocks/note')
      : undefined;
  return (page: NativePage, state: ActionState): Result => {
    const { editor, root, previous, path, trailing, index } = state;
    const { api, note } = page;
    const { store } = api.writable();
    if (store !== editor.store) throw stale();
    const { id, parent } = root;
    let blockId = id;
    switch (input.action) {
      case 'turn-into':
        blockId = turn(page, state, input.type);
        break;
      case 'duplicate':
        return copyTree(
          capture(page, store, state.tree),
          note.id,
          page,
          parent,
          index + 1
        ).result;
      case 'fold':
      case 'unfold': {
        const collapsed = action === 'fold';
        store.updateBlock(id, { collapsed });
        if (api.get(id).get('prop:collapsed') !== collapsed)
          throw unavailable();
        break;
      }
      case 'indent':
      case 'outdent': {
        if (!nesting) throw unavailable();
        const indent = action === 'indent';
        const [success] = editor.std.command.exec(
          indent ? nesting.indentBlock : nesting.dedentBlock,
          {
            blockId: id,
            stopCapture: false,
          }
        );
        if (
          !success ||
          owner(page, id).holder !== (indent ? previous : path[1]) ||
          trailing.some(key => !indent && owner(page, key).holder !== id)
        )
          throw stale();
        break;
      }
      default:
        throw invalid();
    }
    api.assertPlaced(blockId);
    return {
      status: 'applied',
      docId: note.id,
      blockId,
      ids: [{ from: id, to: blockId }],
    };
  };
}
