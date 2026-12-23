import type { NoteBlockModel } from '@blocksuite/affine/model';
import {
  deleteReplacedBlocks,
  type Store,
  type Text,
} from '@blocksuite/affine/store';
import * as Y from 'yjs';
import { z } from 'zod';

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
    const content = get(id).get('prop:text');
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
  const parent = (id: string) => {
    guard();
    get(id);
    for (const [key, block] of blocks) {
      const list = block.get('sys:children');
      if (list instanceof Y.Array && list.toArray().includes(id)) {
        return key;
      }
    }
    return undefined;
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
  /** Where a plugin wants a block. `blank` is an empty line to replace. */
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
      const known = notes.find(note => note.isPageBlock?.()) ?? notes[0];
      const target =
        inside ??
        known?.id ??
        [...blocks.keys()].find(
          id => get(id).get('sys:flavour') === 'affine:note'
        );
      if (target === undefined) {
        throw new PluginError('not_found', 'No note in this document');
      }
      return { ...position(target), blank: undefined };
    }
    const anchor = store.getMirrorId(beside) ?? beside;
    const holder = blocks.has(anchor) ? parent(anchor) : undefined;
    if (holder === undefined) {
      throw new PluginError('not_found', 'Source block removed');
    }
    const index = children(holder).indexOf(anchor);
    const isLine = get(anchor).get('sys:flavour') === 'affine:paragraph';
    return {
      parent: holder,
      flavour: String(get(holder).get('sys:flavour')),
      index: before === undefined ? index + 1 : index,
      blank: replaceEmpty && isLine ? anchor : undefined,
    };
  };
  /** Block `newId` takes the place of this line, unless that is not blank. */
  const deleteBlank = (id: string, newId: string) => {
    const { store } = writable();
    if (!text(id).length && !children(id).some(child => blocks.has(child))) {
      deleteReplacedBlocks({ store, id }, newId);
    }
  };
  return {
    blocks,
    guard,
    get,
    text,
    children,
    parent,
    writable,
    container,
    position,
    place,
    deleteBlank,
  };
}

export type BlockAccess = ReturnType<typeof blockAccess>;
