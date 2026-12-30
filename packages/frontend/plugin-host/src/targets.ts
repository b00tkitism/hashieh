import type * as Y from 'yjs';

import { isDenied } from './read-permission';
import type { Workspace, WorkspaceBinding } from './workspace';

/**
 * How the user selected it. A cell stands for the table or database around it,
 * and `canvas` for a block on a canvas, but not for a shape.
 */
export type Kind = 'text' | 'block' | 'image' | 'cell' | 'canvas';

/** The block, or the text in it, that a command acts on. */
export type Target = {
  kind: Kind;
  workspace: string;
  doc: string;
  id: string;
  offset: number;
  length: number;
  selected: string;
  flavour: string;
  writable: boolean;
  /** Differs after any change to the text or properties of this block. */
  revision: string;
};

type Blocks = Y.Map<Y.Map<unknown>>;

// Counted instead of hashed: text that was changed and changed back has moved
// the cursors of others, and a long note costs nothing to read. The prefix
// keeps a value that a plugin saved from matching after a reload.
const session = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
let changes = 0;
const documents = new WeakMap<
  Blocks,
  { opened: number; blocks: Map<string, number> }
>();

export function blockRevision(blocks: Blocks, id: string) {
  let known = documents.get(blocks);
  if (!known) {
    known = { opened: ++changes, blocks: new Map() };
    documents.set(blocks, known);
    const revisions = known.blocks;
    // Lives as long as the document, like the entry in the map above.
    blocks.observeDeep(events => {
      for (const { path, keys } of events) {
        if (!path.length) {
          for (const key of keys.keys()) {
            revisions.set(key, ++changes);
          }
        } else if (
          path.length > 1
            ? String(path[1]).startsWith('prop:')
            : [...keys.keys()].some(key => key.startsWith('prop:'))
        ) {
          revisions.set(String(path[0]), ++changes);
        }
      }
    });
  }
  return `${session}:${known.blocks.get(id) ?? known.opened}`;
}

/** What is known without asking the server. DocHandle checks every write. */
export function isWritable(
  binding: WorkspaceBinding,
  workspace: Workspace,
  id: string
) {
  if (workspace.openOptions?.isSharedMode) {
    return false;
  }
  if (binding.access?.known(workspace, id).write === 'denied') {
    // Without the command, nothing else would notice a new grant.
    binding.access.refresh(id);
    return false;
  }
  const document = workspace.docCollection.docs.get(id);
  return (
    binding.activeDocId !== id ||
    !(
      binding.readOnly ||
      (document && binding.editor?.(document.spaceDoc)?.store.readonly)
    )
  );
}

const identity = [
  'workspace',
  'doc',
  'id',
  'kind',
  'offset',
  'length',
  'selected',
  'flavour',
  'revision',
] as const;

/** Whether both are the same places with the same content. */
export const isSameSelection = (a: Target[], b: Target[]) =>
  a.length === b.length &&
  a.every((at, i) => identity.every(key => at[key] === b[i]?.[key]));

/** Whether the target still means what it meant when it was read. */
export function isTargetValid(binding: WorkspaceBinding, at: Target) {
  const { workspace } = binding;
  const document = workspace?.docCollection.docs.get(at.doc);
  if (
    !workspace ||
    workspace.id !== at.workspace ||
    !document?.loaded ||
    !binding.hasDocument(at.doc) ||
    isDenied(binding, workspace, at.doc)
  ) {
    return false;
  }
  const blocks: Blocks = document.spaceDoc.getMap('blocks');
  const block = blocks.get(at.id);
  if (
    !block ||
    block.get('sys:flavour') !== at.flavour ||
    blockRevision(blocks, at.id) !== at.revision ||
    (at.writable && !isWritable(binding, workspace, at.doc))
  ) {
    return false;
  }
  const { offset, length, selected } = at;
  if (offset === -1) {
    return length === 0;
  }
  const text = String(block.get('prop:text') ?? '');
  return (
    offset >= 0 &&
    length >= 0 &&
    offset + length <= text.length &&
    text.slice(offset, offset + length) === selected
  );
}
