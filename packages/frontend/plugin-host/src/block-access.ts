import type { Store, Text } from '@blocksuite/affine/store';
import * as Y from 'yjs';

export function range(text: Y.Text, start: number, length: number) {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(length) ||
    start < 0 ||
    length < 0 ||
    start + length > text.length
  ) {
    throw RangeError('Invalid text range');
  }
  const value = text.toString();
  for (const index of [start, start + length]) {
    if (
      /[\uD800-\uDBFF]/.test(value[index - 1]) &&
      /[\uDC00-\uDFFF]/.test(value[index])
    ) {
      throw RangeError('Range splits a Unicode character');
    }
  }
}

export type ActiveEditor = { store: Store; Text: typeof Text };

// The lookups and checks shared by native and custom block methods.
export function blockAccess(
  blocks: Y.Map<Y.Map<unknown>>,
  guard: (write?: boolean) => void,
  active: () => ActiveEditor | undefined
) {
  const get = (id: string) => {
    const block = blocks.get(id);
    if (!block) {
      throw new Error(`Unknown block: ${id}`);
    }
    return block;
  };
  const text = (id: string) => {
    const content = get(id).get('prop:text');
    if (!(content instanceof Y.Text)) {
      throw new Error('Block has no text');
    }
    return content;
  };
  const children = (id: string) => {
    const list = get(id).get('sys:children');
    if (!(list instanceof Y.Array)) {
      throw new Error('Invalid parent');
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
      throw new Error('Open an editable document to change block structure');
    }
    return editor;
  };
  const position = (parent: string, before?: string) => {
    const flavour = String(get(parent).get('sys:flavour'));
    if (!['affine:note', 'affine:paragraph', 'affine:list'].includes(flavour)) {
      throw new Error('Unsupported parent');
    }
    const list = children(parent);
    if (before !== undefined && !list.includes(before)) {
      throw new Error('Target is not a child of the parent');
    }
    return before === undefined ? list.length : list.indexOf(before);
  };
  return { blocks, guard, get, text, children, parent, writable, position };
}

export type BlockAccess = ReturnType<typeof blockAccess>;
