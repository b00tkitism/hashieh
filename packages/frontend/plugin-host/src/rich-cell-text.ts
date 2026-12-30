import type * as Y from 'yjs';

import { unavailable } from './access-session';
import { range } from './block-access';
import { PluginError } from './errors';
import { formatRich, richAttributes, type RichStyle } from './rich-text';
import { hasInlineObject } from './text-diff';

const invalid = () =>
  new PluginError('invalid', 'Select ordinary text in one cell');

// Native references, mentions and formulas occupy spaces. Mark those spaces
// as protected, without disclosing any target, notification or preview.
export function protectedOffsets(text: Y.Text) {
  const offsets: number[] = [];
  let index = 0;
  for (const { insert, attributes } of text.toDelta()) {
    if (typeof insert !== 'string') throw unavailable();
    if (hasInlineObject(attributes)) {
      if (!/^ +$/.test(insert)) throw unavailable();
      if (offsets.length + insert.length > 256)
        throw new PluginError('limit', 'Too many inline objects');
      for (let i = 0; i < insert.length; i++) offsets.push(index + i);
    }
    index += insert.length;
  }
  return offsets;
}

export function replaceCellText(
  text: Y.Text,
  edit: { offset: number; length: number; text: string; style?: RichStyle }
) {
  const { offset, length, text: value, style } = edit;
  range(text, offset, length);
  if (!value && (!length || style)) throw invalid();
  if (text.length - length + value.length > 65536)
    throw new PluginError('limit', 'Choose a shorter cell');
  const protectedItems = protectedOffsets(text);
  if (protectedItems.some(i => i >= offset && i < offset + length))
    throw invalid();
  // Joining adjacent equal native marks could collapse two rendered items.
  if (
    !value &&
    protectedItems.includes(offset - 1) &&
    protectedItems.includes(offset + length)
  )
    throw invalid();
  if (text.toString().slice(offset, offset + length) === value) {
    if (style) formatRich(text, offset, length, style);
    return;
  }
  if (value) {
    const attrs = style ? richAttributes(style) : {};
    text.insert(
      offset,
      value,
      Object.fromEntries(Object.entries(attrs).filter(([, v]) => v !== null))
    );
  }
  if (length) text.delete(offset + value.length, length);
}
