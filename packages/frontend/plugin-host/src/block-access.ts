import type { Store, Text } from '@blocksuite/affine/store';
import * as Y from 'yjs';

import type { CanvasTools } from './canvas-native';
import { PluginError } from './errors';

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

export type ActiveEditor = {
  store: Store;
  Text: typeof Text;
  canvas: CanvasTools;
};

// The lookups and checks shared by native and custom block methods.
export function blockAccess(
  blocks: Y.Map<Y.Map<unknown>>,
  guard: (write?: boolean) => void,
  active: () => ActiveEditor | undefined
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
  const position = (parent: string, before?: string) => {
    const flavour = String(get(parent).get('sys:flavour'));
    if (!['affine:note', 'affine:paragraph', 'affine:list'].includes(flavour)) {
      throw new PluginError('invalid', 'Unsupported parent');
    }
    const list = children(parent);
    if (before !== undefined && !list.includes(before)) {
      throw new PluginError('stale', 'Target is not a child of the parent');
    }
    return before === undefined ? list.length : list.indexOf(before);
  };
  return { blocks, guard, get, text, children, parent, writable, position };
}

export type BlockAccess = ReturnType<typeof blockAccess>;
