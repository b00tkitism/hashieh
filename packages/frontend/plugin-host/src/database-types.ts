import { z } from 'zod';

import type { ColumnKind } from './database-columns';
import { parse, PluginError } from './errors';
import { copy, type Json } from './json';
import { assertSynchronous } from './lifetime';
import type { Entry, Mount } from './plugin';

// AFFiNE without the plugin shows the text of such a column, and a table for
// such a view, and both keep this key beside it. See extension-types.ts in the
// database block of BlockSuite.
export const extensionKey = 'extension';
export const textType = 'rich-text';
export const tableType = 'table';

const isFunction = (value: unknown) => typeof value === 'function';
const mount = z.custom<Mount>(isFunction);
const named = {
  type: z.string().max(256),
  name: z.string().trim().min(1).max(100),
  icon: z.string().max(20_000).optional(),
};
const columnSpec = z
  .object({
    ...named,
    defaultValue: z.custom<Json>(value => value !== undefined),
    toText: z.custom<(value: Json) => string>(isFunction),
    fromText: z.custom<(text: string) => Json | undefined>(isFunction),
    mountCell: mount,
    mountEditor: mount.optional(),
  })
  .strict();
const viewSpec = z.object({ ...named, mount }).strict();
export type ColumnSpec = z.infer<typeof columnSpec>;
export type ViewSpec = z.infer<typeof viewSpec>;

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/** The columns and views that one plugin adds to databases. */
export class DatabaseTypes {
  readonly columns = new Map<string, ColumnSpec>();
  readonly views = new Map<string, ViewSpec>();

  private assertNew(type: string, { manifest }: Entry) {
    const prefix = `ext:${manifest.id}:`;
    if (
      !type.startsWith(prefix) ||
      !/^[\w.-]+$/.test(type.slice(prefix.length))
    ) {
      throw new PluginError('invalid', `Expected a type such as ${prefix}name`);
    }
    if (this.columns.has(type) || this.views.has(type)) {
      throw new PluginError('invalid', `Duplicate type: ${type}`);
    }
  }

  addColumn(input: unknown, owner: Entry) {
    const parsed = parse<ColumnSpec>(columnSpec, input);
    const spec = { ...parsed, defaultValue: copy(parsed.defaultValue) };
    this.assertNew(spec.type, owner);
    this.columns.set(spec.type, spec);
    return spec;
  }

  addView(input: unknown, owner: Entry) {
    const spec = parse<ViewSpec>(viewSpec, input);
    this.assertNew(spec.type, owner);
    this.views.set(spec.type, spec);
    return spec;
  }
}

/** The value of a stored text, or undefined if it means nothing. */
export function readText({ defaultValue, fromText }: ColumnSpec, text: string) {
  if (!text) {
    return copy(defaultValue);
  }
  try {
    const value = fromText(text);
    assertSynchronous(value, 'fromText');
    return value === undefined ? undefined : copy(value);
  } catch {
    // Anyone can have typed anything there.
    return undefined;
  }
}

/** The text to store. It must give the same value back on every device. */
export function writeText(spec: ColumnSpec, value: Json) {
  if (same(value, spec.defaultValue)) {
    return '';
  }
  const text = spec.toText(copy(value));
  assertSynchronous(text, 'toText');
  if (
    typeof text !== 'string' ||
    !text.trim() ||
    text.length > 100_000 ||
    !same(readText(spec, text), value)
  ) {
    throw new PluginError(
      'invalid',
      `The text of this value does not give it back: ${spec.type}`
    );
  }
  return text;
}

export const columnKindOf = (spec: ColumnSpec): ColumnKind => ({
  asText: 'replace',
  check(value) {
    const next = copy(value ?? spec.defaultValue);
    writeText(spec, next);
    return next;
  },
  read: stored =>
    readText(spec, typeof stored === 'string' ? stored : '') ?? null,
  toText: value => writeText(spec, value),
  fromText: text => readText(spec, text),
});

type Data = Record<string, unknown> | undefined;
/** The type of a column for plugins, whether its plugin is there or not. */
export const shownType = (type: string, data: Data) =>
  type === textType && typeof data?.[extensionKey] === 'string'
    ? data[extensionKey]
    : type;
/** The form in which AFFiNE stores the column. */
export const storedColumn = <C extends { type: string; data: object }>(
  column: C
): C => (extensionKey in column.data ? { ...column, type: textType } : column);
