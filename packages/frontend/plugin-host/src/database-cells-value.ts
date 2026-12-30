import * as Y from 'yjs';
import { z } from 'zod';

import type { Column } from './database-columns';
import { PluginError } from './errors';
import type { Json } from './json';
import { validId } from './reviewed-note';
import { protectedOffsets } from './rich-cell-text';
import { richRuns, richStyle } from './rich-text';

export const unsupported = () =>
  new PluginError('unavailable', 'Unsupported native database cell');
export const tooLarge = () =>
  new PluginError('limit', 'Choose a smaller database cell');
export const invalid = () =>
  new PluginError('invalid', 'Invalid database cell edit');

const reserved = new Set(['constructor', 'prototype', '__proto__']);
const clean = (s: string) => !/[\0\ud800-\udfff]/u.test(s);
const field = z
  .string()
  .min(1)
  .max(256)
  .refine(s => clean(s) && !reserved.has(s));
export const address = z
  .object({
    rowId: z.string().refine(id => validId(id) && !reserved.has(id)),
    columnId: field,
  })
  .strict();
const valueText = z.string().max(65536).refine(clean);
const position = z.number().int().min(0).max(65536);
const current = address.extend({ version: z.string().min(1).max(128) });
const selection = current.extend({ offset: position, length: position });
const date = z.number().int().min(-8.64e15).max(8.64e15);
const fields = z.enum([
  'number',
  'date',
  'progress',
  'checkbox',
  'text',
  'link',
  'select',
  'multi-select',
]);
const values = z.union([
  z.null(),
  z.number().finite(),
  z.boolean(),
  valueText,
  z.array(field).max(1000),
]);
export const change = z.discriminatedUnion('kind', [
  selection.extend({ kind: z.literal('format'), style: richStyle }),
  selection.extend({
    kind: z.literal('replace'),
    text: valueText,
    style: richStyle.optional(),
  }),
  current.extend({ kind: z.literal('set'), type: fields, value: values }),
]);

function safeLink(value: string) {
  if (
    !/^(?:https?:\/\/|mailto:)./i.test(value) ||
    value.length > 4096 ||
    /[\s\\\p{Cc}\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(value)
  )
    return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password && url.href.length <= 4096;
  } catch {
    return false;
  }
}

export function verifyChange(edit: z.infer<typeof change>) {
  const link =
    edit.kind === 'set'
      ? edit.type === 'link'
        ? edit.value
        : undefined
      : edit.style?.link;
  if (link && (typeof link !== 'string' || !safeLink(link))) throw invalid();
}

export function richValue(text: Y.Text | undefined) {
  if (!text) return { value: '', runs: [], protectedOffsets: [] };
  const runs = richRuns(text);
  for (const { style } of runs) {
    if (style.link && !safeLink(style.link)) delete style.link;
  }
  return {
    value: text.toString(),
    runs,
    protectedOffsets: protectedOffsets(text),
  };
}

// Do not normalize malformed or future values to an empty cell. That would
// allow the next write to erase information the reader never saw.
export function nativeValue(type: string, value: Json) {
  switch (type) {
    case 'text':
    case 'link':
      if (
        typeof value !== 'string' ||
        !valueText.safeParse(value).success ||
        (type === 'link' && value && !safeLink(value))
      )
        throw unsupported();
      return { type, value } as const;
    case 'number':
    case 'date':
      if (
        value !== null &&
        (typeof value !== 'number' ||
          !Number.isFinite(value) ||
          (type === 'date' && !date.safeParse(value).success))
      )
        throw unsupported();
      return { type, value } as const;
    case 'progress':
      if (
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        value < 0 ||
        value > 100
      )
        throw unsupported();
      return { type, value } as const;
    case 'checkbox':
      if (typeof value !== 'boolean') throw unsupported();
      return { type, value } as const;
    case 'select':
      if (
        value !== null &&
        (typeof value !== 'string' || !field.safeParse(value).success)
      )
        throw unsupported();
      return { type, value } as const;
    case 'multi-select':
      if (
        !Array.isArray(value) ||
        value.length > 1000 ||
        value.some(id => !field.safeParse(id).success) ||
        new Set(value).size !== value.length
      )
        throw unsupported();
      return { type, value: value as string[] } as const;
    default:
      throw unsupported();
  }
}

export function storedScalar(raw: unknown, of: Column) {
  if (!fields.safeParse(of.type).success) throw unsupported();
  if (raw === undefined || raw === null) return;
  if (of.type === 'multi-select' && raw instanceof Y.Array) {
    if (raw.length > 1000) throw tooLarge();
    raw = raw.toArray();
  }
  if (typeof raw === 'string' && raw.length > 65536) throw tooLarge();
  if (
    !(
      typeof raw === 'string' ||
      typeof raw === 'number' ||
      typeof raw === 'boolean' ||
      Array.isArray(raw)
    )
  )
    throw unsupported();
  return nativeValue(of.type, raw).value;
}

export function rowMetadata(
  row: Y.Map<unknown>,
  rowId: string,
  members: boolean
) {
  const flavour = row.get('sys:flavour');
  const type = row.get('prop:type');
  if (flavour !== 'affine:paragraph' && flavour !== 'affine:list')
    throw unsupported();
  const stamp = (field: string) => {
    const parsed = date.safeParse(row.get(field));
    return parsed.success ? parsed.data : null;
  };
  const author = (field: string) => {
    const id = row.get(field);
    return members && validId(id) ? id : null;
  };
  return {
    rowId,
    flavour,
    type: validId(type) ? type : null,
    checked:
      flavour === 'affine:list' && type === 'todo'
        ? row.get('prop:checked') === true
        : null,
    createdAt: stamp('prop:meta:createdAt'),
    updatedAt: stamp('prop:meta:updatedAt'),
    createdBy: author('prop:meta:createdBy'),
    updatedBy: author('prop:meta:updatedBy'),
  } as const;
}
