import type { EditorHost } from '@blocksuite/affine/std';
import type { Store } from '@blocksuite/affine/store';
import * as Y from 'yjs';
import { z } from 'zod';

import { type AccessContext, unavailable } from './access-session';
import { BlockTree } from './block-tree';
import { isComposingIn } from './caret';
import { PluginError } from './errors';
import { inlineId, inspectInline, targetsOf } from './inline-types';
import type { NativePage } from './native-page';
import { blockRevision } from './targets';

const paragraphs = [
  'text',
  'quote',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
] as const;
const lists = ['bulleted', 'numbered', 'todo'] as const;
const turns = [...paragraphs, ...lists] as const;
export type Turn = (typeof turns)[number];
export const turnFlavour = (type: Turn) =>
  lists.some(list => list === type) ? 'affine:list' : 'affine:paragraph';

const ref = z
  .object({
    blockId: inlineId,
    version: z.string().min(1).max(128),
  })
  .strict();
export const requestSchema = z.discriminatedUnion('action', [
  ref.extend({ action: z.literal('turn-into'), type: z.enum(turns) }),
  ref.extend({ action: z.literal('move-to-note'), destination: inlineId }),
  ref.extend({
    action: z.enum(['duplicate', 'fold', 'unfold', 'indent', 'outdent']),
  }),
]);
export type BlockRequest = z.infer<typeof requestSchema>;

const line = (f: string) => f === 'affine:paragraph' || f === 'affine:list';
const parent = (f: string) =>
  line(f) || f === 'affine:callout' || f === 'affine:note';
const supported = new Set([
  'affine:paragraph',
  'affine:list',
  'affine:callout',
  'affine:code',
  'affine:divider',
  'affine:latex',
  'affine:image',
  'affine:attachment',
]);

export type Part = {
  id: string;
  parent: string;
  flavour: string;
  children: string[];
  revision: string;
};
export type Tree = ReturnType<typeof treeOf>;
export type ActionState = ReturnType<typeof inspectBlock>;
export type Result = {
  status: 'applied' | 'copied';
  docId: string;
  blockId: string;
  ids: { from: string; to: string }[];
};

export const invalid = () =>
  new PluginError('invalid', 'Unsupported block action or location');
const limit = () =>
  new PluginError('limit', 'Block action exceeds the supported size');

/** Refuse detached blocks, cycles and concurrent moves with two surviving parents. */
export function owner(page: NativePage, id: string) {
  const { api } = page;
  const parents = BlockTree.of(api.blocks).parentsOf(id);
  if (parents.length !== 1) throw invalid();
  const holder = parents[0];
  const siblings = api.children(holder);
  const index = siblings.indexOf(id);
  if (index < 0 || siblings.lastIndexOf(id) !== index) throw invalid();
  return { holder, siblings, index };
}

/** Preflight the complete tree, including collapsed and currently unmounted children. */
export function treeOf(page: NativePage, id: string, store: Store) {
  const { api } = page;
  const rows: Part[] = [];
  const targets = new Set<string>();
  const files = new Set<string>();
  const footnotes = new Set<string>();
  const seen = new Set<string>();
  let size = 0;
  let portable = true;
  function collect(key: string, depth: number, container?: string) {
    if (depth > 32 || rows.length >= 128) throw limit();
    if (seen.has(key)) throw invalid();
    seen.add(key);
    const record = api.get(key);
    const { holder } = owner(page, key);
    const flavour = String(record.get('sys:flavour'));
    const schema = store.schema.get(flavour);
    if (
      !supported.has(flavour) ||
      !schema ||
      record.get('sys:version') !== schema.version ||
      (container && holder !== container) ||
      !store.isEditable(key) ||
      !store.schema.safeValidate(
        flavour,
        String(api.get(holder).get('sys:flavour'))
      )
    )
      throw unavailable();
    const children = api.children(key);
    if (children.length > 128) throw limit();
    rows.push({
      id: key,
      parent: holder,
      flavour,
      children,
      revision: blockRevision(api.blocks, key),
    });
    if (record.get('prop:comments')) portable = false;
    for (const [field, text] of record) {
      if (!field.startsWith('prop:') || !(text instanceof Y.Text)) continue;
      size += text.length;
      if (text.length > 65536 || size > 262144) throw limit();
      // Both active and resolved comments refer to a server-side thread.
      // Moving the marks would strand the thread in its original note.
      for (const { attributes } of text.toDelta()) {
        if (
          attributes &&
          Object.keys(attributes).some(name => name.startsWith('comment-'))
        )
          portable = false;
      }
      for (const { object } of inspectInline(text)) {
        // Copying a mention or an unfamiliar object could have side effects.
        if (object.kind === 'mention' || object.kind === 'unavailable')
          portable = false;
        if (
          object.kind === 'footnote' &&
          object.reference.type === 'attachment'
        )
          footnotes.add(object.reference.blobId);
        for (const target of targetsOf(object)) targets.add(target);
      }
    }
    if (flavour === 'affine:attachment' || flavour === 'affine:image') {
      const file = record.get('prop:sourceId');
      if (typeof file !== 'string' || !file) portable = false;
      else if (flavour === 'affine:attachment') files.add(file);
    }
    if (targets.size > 64) throw limit();
    for (const child of children) collect(child, depth + 1, key);
  }
  collect(id, 0);
  const canMove = portable && [...footnotes].every(file => files.has(file));
  return { rows, targets: [...targets], portable, canMove };
}

function openEditor(
  context: AccessContext,
  page: NativePage,
  id: string
): EditorHost {
  const { host } = context;
  const editor = host.input.current();
  const block = editor?.view.getBlock(id);
  if (
    !editor?.isConnected ||
    !block?.isConnected ||
    block.host !== editor ||
    block.viewType !== 'display' ||
    block.closest('editor-host') !== editor ||
    block.closest('affine-page-root')?.closest('editor-host') !== editor ||
    editor.store.spaceDoc !== page.note.body ||
    editor.store.id !== page.note.id ||
    host.binding.activeDocId !== page.note.id ||
    host.binding.editor?.(page.note.body)?.store !== editor.store
  )
    throw unavailable();
  if (isComposingIn(editor))
    throw new PluginError('busy', 'Finish typing before changing blocks');
  return editor;
}

const heading = (type: unknown) =>
  typeof type === 'string' && /^h[1-6]$/.test(type) ? Number(type[1]) : 0;

export function inspectBlock(
  context: AccessContext,
  page: NativePage,
  id: string
) {
  page.note.validate();
  const { api } = page;
  if (!api.isReachable(id))
    throw new PluginError('not_found', 'Block unavailable');
  const editor = openEditor(context, page, id);
  const { store } = editor;
  const flavour = (key: string) => String(api.get(key).get('sys:flavour'));
  const { holder, index, siblings } = owner(page, id);
  const path: string[] = [];
  let at = holder;
  while (flavour(at) !== 'affine:note') {
    if (!parent(flavour(at)) || path.includes(at)) throw invalid();
    if (path.length >= 32) throw limit();
    path.push(at);
    at = owner(page, at).holder;
  }
  path.push(at);
  if (flavour(owner(page, at).holder) !== 'affine:page') throw invalid();

  const tree = treeOf(page, id, store);
  const [root] = tree.rows;
  const record = api.get(id);
  const type = String(record.get('prop:type') ?? '');
  const folded = record.get('prop:collapsed') === true;
  const level = root.flavour === 'affine:paragraph' ? heading(type) : 0;
  const previous = siblings[index - 1],
    next = siblings[index + 1];
  const fits = (what: string, into: string) =>
    store.schema.safeValidate(what, flavour(into));
  const actions: BlockRequest['action'][] = [];
  const types: Turn[] = [];
  const writable =
    !store.readonly && !context.host.binding.readOnly && page.doc.canWrite;
  // A folded heading also hides siblings outside this tree. Unfold it before
  // a structural command so the requested block is the entire selection.
  const hidden = !!level && folded;
  const canFold =
    root.flavour === 'affine:list'
      ? !!root.children.length
      : root.flavour === 'affine:code' ||
        (!!level &&
          !!next &&
          (!heading(api.get(next).get('prop:type')) ||
            heading(api.get(next).get('prop:type')) > level));
  if (
    writable &&
    (canFold || (folded && (level || root.flavour === 'affine:list')))
  )
    actions.push(folded ? 'unfold' : 'fold');
  const trailing: string[] = [];
  if (writable && !hidden) {
    if (line(root.flavour)) {
      for (const candidate of turns) {
        const to = turnFlavour(candidate);
        if (candidate === type || !fits(to, holder)) continue;
        if (
          to !== root.flavour &&
          (!tree.portable ||
            !root.children.every(key =>
              store.schema.safeValidate(flavour(key), to)
            ))
        )
          continue;
        types.push(candidate);
      }
      if (types.length) actions.push('turn-into');
    }
    if (tree.portable) actions.push('duplicate');
    if (tree.canMove) actions.push('move-to-note');
    if (
      previous &&
      line(flavour(previous)) &&
      fits(root.flavour, previous) &&
      store.getPrev(id)?.id === previous
    )
      actions.push('indent');
    if (
      line(flavour(holder)) &&
      path[1] &&
      fits(root.flavour, path[1]) &&
      siblings.length - index <= 128
    ) {
      const after = siblings.slice(index + 1);
      if (
        after.every(
          key =>
            supported.has(flavour(key)) &&
            owner(page, key).holder === holder &&
            fits(flavour(key), id)
        )
      ) {
        trailing.push(...after);
        actions.push('outdent');
      }
    }
  }
  const stamp = JSON.stringify([
    tree.rows,
    path,
    index,
    previous,
    next,
    trailing,
    previous && blockRevision(api.blocks, previous),
    blockRevision(api.blocks, holder),
    type,
    folded,
    actions,
    types,
  ]);
  return {
    editor,
    root,
    tree,
    actions,
    types,
    stamp,
    index,
    previous,
    trailing,
    path,
  };
}
