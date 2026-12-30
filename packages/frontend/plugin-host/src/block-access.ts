import type { NoteBlockModel } from '@blocksuite/affine/model';
import {
  deleteReplacedBlocks,
  type Store,
  type Text,
} from '@blocksuite/affine/store';
import * as Y from 'yjs';
import { z } from 'zod';

import { BlockTree } from './block-tree';
import type { CanvasSource } from './canvas-model';
import type { CanvasTools } from './canvas-native';
import { parse, PluginError } from './errors';

export function range(text: Y.Text, start: number, length: number) {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(length) ||
    start < 0 ||
    length < 0 ||
    start + length > text.length
  ) {
    throw new PluginError('invalid', 'Invalid text range');
  }
  const value = text.toString();
  for (const index of [start, start + length]) {
    if (
      /[\uD800-\uDBFF]/.test(value[index - 1]) &&
      /[\uDC00-\uDFFF]/.test(value[index])
    ) {
      throw new PluginError('invalid', 'Range splits a Unicode character');
    }
  }
}

/** What changes the blocks of a note, on screen or not. */
export type BlockEditor = { store: Store; Text: typeof Text };
export type ActiveEditor = BlockEditor & {
  canvas: CanvasTools;
  /** The canvas of the editor, which it also has in Page mode. */
  gfx?: CanvasSource;
};

const placement = z
  .object({
    before: z.string().optional(),
    after: z.string().optional(),
    parent: z.string().optional(),
    replaceEmpty: z.boolean().optional(),
  })
  .strict()
  .refine(
    ({ before, after, parent }) =>
      [before, after, parent].filter(id => id !== undefined).length < 2,
    'Give one of before, after and parent'
  );
export type Placement = z.input<typeof placement>;

const parents = new Set([
  'affine:note',
  'affine:paragraph',
  'affine:list',
  'affine:callout',
  // Its lines are the rows.
  'affine:database',
]);

// The lookups and checks shared by native and custom block methods. They read
// the shared data: until a transaction ends, the blocks that it adds have no
// models, and the models of the others keep their old children.
export function blockAccess(
  blocks: Y.Map<Y.Map<unknown>>,
  guard: (write?: boolean) => void,
  active: () => BlockEditor | undefined
) {
  const get = (id: string) => {
    const block = blocks.get(id);
    if (!block) {
      throw new PluginError('not_found', `Unknown block: ${id}`);
    }
    return block;
  };
  const text = (id: string) => {
    const block = get(id);
    if (block.get('sys:flavour') === 'affine:callout') {
      throw new PluginError('invalid', 'Edit the paragraph inside the callout');
    }
    const content = block.get('prop:text');
    if (!(content instanceof Y.Text)) {
      throw new PluginError('invalid', 'Block has no text');
    }
    return content;
  };
  const children = (id: string) => {
    const list = get(id).get('sys:children');
    if (!(list instanceof Y.Array)) {
      throw new PluginError('invalid', 'Invalid parent');
    }
    return list.toArray() as string[];
  };
  const tree = () => BlockTree.of(blocks);
  // Concurrent moves can leave more than one parent. A page parent must
  // not grant direct source edits to a card still on the whiteboard.
  const onSurface = (id: string) =>
    tree()
      .parentsOf(id)
      .some(key => blocks.get(key)?.get('sys:flavour') === 'affine:surface');
  const isBelowPage = (id: string, accept?: (id: string) => boolean) => {
    const page = tree().page ?? active()?.store.root?.id;
    return page !== undefined && tree().isIn(id, page, accept);
  };
  /** Whether the page holds a block, which another device can have deleted. */
  const isReachable = (id: string) => isBelowPage(id);
  /** The same, if the store can also show what it holds. */
  const isPlaced = (id: string) =>
    isBelowPage(id, key => !!active()?.store.isEditable(key));
  /** Nobody sees what is written beside or into a block without a place. */
  const assertPlaced = (id: string) => {
    if (!isPlaced(id)) {
      throw new PluginError('not_found', `Block is not in the note: ${id}`);
    }
  };
  const assertEditable = (id: string) => {
    get(id);
    if (!active()?.store.isEditable(id)) {
      throw new PluginError('unavailable', `Block cannot be read: ${id}`);
    }
  };
  const parent = (id: string) => {
    guard();
    get(id);
    const all = tree().parentsOf(id);
    return all.length > 1 ? (all.find(isReachable) ?? all[0]) : all[0];
  };
  const writable = () => {
    guard(true);
    const editor = active();
    if (!editor || editor.store.readonly) {
      throw new PluginError(
        editor ? 'read_only' : 'unavailable',
        'Open an editable document to change block structure'
      );
    }
    return editor;
  };
  /** The lines in a custom block are in the paragraph around it. */
  const container = (id: string) => {
    const flavour = String(get(id).get('sys:flavour'));
    const { frames, mirror } = active()?.store.schema.get(flavour)?.model ?? {};
    const around = frames?.includes('children') ? parent(id) : undefined;
    return around && get(around).get('sys:flavour') === mirror ? around : id;
  };
  const position = (at: string, before?: string) => {
    const holder = container(at);
    // A custom block stands for the hidden paragraph around it, and nothing
    // goes between the two, even if the plugin names that paragraph as parent.
    const around = before && active()?.store.getMirrorId(before);
    const target = around ?? before;
    const isOutside = around === holder && before !== at;
    const to = (isOutside && parent(holder)) || holder;
    const flavour = String(get(to).get('sys:flavour'));
    if (!parents.has(flavour)) {
      throw new PluginError('invalid', 'Unsupported parent');
    }
    assertPlaced(to);
    const list = children(to);
    if (target === undefined) {
      return { parent: to, flavour, index: list.length };
    }
    const index = list.indexOf(target);
    if (index < 0) {
      throw new PluginError('stale', 'Target is not a child of the parent');
    }
    return { parent: to, flavour, index };
  };
  /**
   * Where a plugin wants a block. `blank` is an empty line to replace. What
   * moves out of a line does not make it blank.
   */
  const place = (at: string | Placement = {}) => {
    const { store } = writable();
    const {
      before,
      after,
      parent: inside,
      replaceEmpty,
    } = parse(placement, typeof at === 'string' ? { after: at } : at);
    const beside = before ?? after;
    if (beside === undefined) {
      const notes = store.getModelsByFlavour('affine:note') as NoteBlockModel[];
      const known = notes.filter(({ id }) => isReachable(id));
      const target =
        inside ??
        (known.find(note => note.isPageBlock?.()) ?? known[0])?.id ??
        [...blocks.keys()].find(
          id => get(id).get('sys:flavour') === 'affine:note' && isReachable(id)
        );
      if (target === undefined) {
        throw new PluginError('not_found', 'No note in this document');
      }
      return { ...position(target), blank: undefined };
    }
    const anchor = store.getMirrorId(beside) ?? beside;
    const holder = isPlaced(anchor) ? parent(anchor) : undefined;
    if (holder === undefined) {
      throw new PluginError('not_found', 'Source block removed');
    }
    if (get(holder).get('sys:flavour') === 'affine:surface')
      throw new PluginError(
        'invalid',
        'Use canvas operations for whiteboard elements'
      );
    const index = children(holder).indexOf(anchor);
    const isBlank =
      get(anchor).get('sys:flavour') === 'affine:paragraph' &&
      !text(anchor).length &&
      !children(anchor).some(child => blocks.has(child));
    return {
      parent: holder,
      flavour: String(get(holder).get('sys:flavour')),
      index: before === undefined ? index + 1 : index,
      blank: replaceEmpty && isBlank ? anchor : undefined,
    };
  };
  /** Block `newId` takes the place of the line that `place` calls blank. */
  const replaceBlank = (id: string, newId: string) =>
    deleteReplacedBlocks({ store: writable().store, id }, newId);
  /** Move a block before another one, or to the end. */
  const move = (id: string, to: string, next?: string) => {
    const { store } = writable();
    // A custom block moves together with the hidden paragraph around it.
    const moved = store.getMirrorId(id) ?? id;
    if (onSurface(moved) || get(to).get('sys:flavour') === 'affine:surface')
      throw new PluginError(
        'invalid',
        'Use canvas operations for whiteboard elements'
      );
    assertEditable(id);
    if (!isReachable(moved)) {
      throw new PluginError('unavailable', 'The block has no place');
    }
    const isThere = next !== undefined && (next === moved || next === id);
    if (!isThere) {
      if ([id, container(id)].some(key => tree().isIn(to, key))) {
        throw new PluginError('invalid', 'Cannot create a cycle');
      }
      const [flavour, at] = [moved, to].map(key =>
        String(get(key).get('sys:flavour'))
      );
      // The store does not say when a block does not fit there.
      if (!store.schema.safeValidate(flavour, at)) {
        throw new PluginError('invalid', `${at} cannot contain ${flavour}`);
      }
      store.moveBlocks([id], to, next);
    }
    // Two devices that move a block at the same time leave it in both places.
    const list = children(to);
    const end = next === undefined ? list.length : list.indexOf(next);
    const index = isThere ? end : end - 1;
    if (list[index] === moved) {
      tree().keepOnly(moved, to, index);
    }
  };
  return {
    blocks,
    guard,
    get,
    text,
    children,
    parent,
    onSurface,
    writable,
    container,
    position,
    place,
    replaceBlank,
    isReachable,
    assertPlaced,
    assertEditable,
    move,
  };
}

export type BlockAccess = ReturnType<typeof blockAccess>;
