import type * as Y from 'yjs';
import { z } from 'zod';

import { range } from './block-access';
import { parse, PluginError } from './errors';
import { hasInlineObject } from './text-diff';
import { marks } from './text-marks';

// The native highlight dropdown uses this same palette in both themes. Only
// the host constructs CSS values. An extension passes a name or clears it.
export const richColor = z.enum([
  'red',
  'orange',
  'yellow',
  'green',
  'teal',
  'blue',
  'purple',
  'grey',
]);
export const richStyle = marks
  .extend({
    color: richColor.nullable().optional(),
    background: richColor.nullable().optional(),
  })
  .strict()
  .refine(style => Object.values(style).some(value => value !== undefined));
export type RichStyle = z.infer<typeof richStyle>;
export type RichRun = { offset: number; length: number; style: RichStyle };

const nativeColor = (key: 'color' | 'background', value: string) =>
  'var(--affine-text-highlight-' +
  (key === 'color' ? 'foreground-' : '') +
  value +
  ')';
// The keyboard toolbar and HTML importer use the current theme variables.
// The desktop dropdown writes the older names. Both are native style marks.
function palette(channel: 'color' | 'background') {
  const values = new Map<string, z.infer<typeof richColor>>();
  const group = channel === 'color' ? 'fg' : 'bg';
  for (const name of richColor.options) {
    values.set(nativeColor(channel, name), name);
    values.set(
      'var(--affine-v2-text-highlight-' + group + '-' + name + ')',
      name
    );
  }
  return values;
}
const palettes = { color: palette('color'), background: palette('background') };

export function richAttributes(style: RichStyle) {
  const values: Record<string, string | boolean | null> = {};
  for (const [key, value] of Object.entries(parse(richStyle, style))) {
    // Omitted properties leave all existing attributes in place.
    if (value === undefined) continue;
    if (
      (key === 'color' || key === 'background') &&
      typeof value === 'string'
    ) {
      values[key] = nativeColor(key, value);
    } else {
      values[key] = value || null;
    }
  }
  return values;
}

function readStyle(attrs?: Record<string, unknown>): RichStyle {
  const style: RichStyle = {};
  if (!attrs || hasInlineObject(attrs)) return style;
  for (const key of [
    'bold',
    'italic',
    'underline',
    'strike',
    'code',
  ] as const) {
    if (attrs[key] === true) style[key] = true;
  }
  if (
    typeof attrs.link === 'string' &&
    marks.shape.link.safeParse(attrs.link).success
  ) {
    style.link = attrs.link;
  }
  for (const key of ['color', 'background'] as const) {
    const value = attrs[key];
    const color =
      typeof value === 'string' ? palettes[key].get(value) : undefined;
    if (color) style[key] = color;
  }
  return style;
}

function inspect(text: Y.Text, selection?: { offset: number; length: number }) {
  if (text.length > 65536)
    throw new PluginError('limit', 'Choose a shorter text');
  const runs: RichRun[] = [];
  let offset = 0;
  for (const { insert, attributes } of text.toDelta()) {
    if (typeof insert !== 'string')
      throw new PluginError('unavailable', 'Unsupported inline embed');
    const length = insert.length;
    if (selection) {
      if (
        offset < selection.offset + selection.length &&
        offset + length > selection.offset &&
        hasInlineObject(attributes)
      )
        throw new PluginError('invalid', 'Select text outside inline objects');
    } else {
      // Only expose supported styles. Extra marks may include comment IDs
      // or plugin data. There is no reason to copy them to apply a style.
      const style = readStyle(attributes);
      const last = runs.at(-1);
      if (last && JSON.stringify(last.style) === JSON.stringify(style))
        last.length += length;
      else {
        if (runs.length >= 4096)
          throw new PluginError('limit', 'Too many formatting changes');
        runs.push({ offset, length, style });
      }
    }
    offset += length;
  }
  return runs;
}

export function richRuns(text: Y.Text): RichRun[] {
  return inspect(text);
}

export function formatRich(
  text: Y.Text,
  offset: number,
  length: number,
  style: RichStyle
) {
  if (!length) throw new PluginError('invalid', 'Select text to format');
  range(text, offset, length);
  inspect(text, { offset, length });
  const attributes = richAttributes(style);
  // format() edits just the requested marks. Retain every other attribute,
  // including ones a newer editor or a different extension introduced.
  text.format(offset, length, attributes);
}
