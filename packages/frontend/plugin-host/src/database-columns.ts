import { z } from 'zod';

import { parse, PluginError } from './errors';
import type { Json } from './json';

export type Option = { id: string; name: string; color: string };
/** A column as plugins see it. */
export type Column = {
  id: string;
  name: string;
  type: string;
  options?: Option[];
  /** What AFFiNE stores for the column apart from the options. */
  data: Record<string, Json>;
};

/** How the cells of a column type look to plugins, and in the note. */
export type ColumnKind = {
  readonly?: boolean;
  /**
   * The cells are shared texts. Those that people write are merged. One that
   * stands for a value is replaced as a whole, or two edits would be mixed.
   */
  asText?: 'merge' | 'replace';
  /** The value that a plugin gave, in the form that plugins read. */
  check(value: Json, column: Column): Json;
  /** The value of a cell, or that of an empty one. */
  read(stored: unknown, column: Column): Json;
  toText(value: Json, column: Column): string;
  /** Undefined if the text says nothing. Options are given by their names. */
  fromText(text: string): Json | undefined;
};

const colors = [
  'red',
  'magenta',
  'orange',
  'yellow',
  'green',
  'teal',
  'blue',
  'purple',
  'grey',
] as const;
const storedColor = (name: string) => `var(--affine-v2-chip-label-${name})`;
/** Stored colors are CSS. Plugins see the names of those that AFFiNE offers. */
export const colorName = (stored: string) =>
  colors.find(name => storedColor(name) === stored) ??
  /^(?:var\()?--affine-tag-(\w+)\)?$/.exec(stored)?.[1] ??
  stored;

const fullOption = z
  .object({
    id: z.string().min(1).max(256).optional(),
    name: z.string().min(1).max(1000),
    color: z.enum(colors).optional(),
  })
  .strict();
const option = z.union([z.string().min(1).max(1000), fullOption]);
export const newOptions = z.array(option).max(1000);

/** Options as they are stored. Those with an old ID or name keep the rest. */
export function storedOptions(
  input: z.infer<typeof newOptions>,
  newId: () => string,
  old: { id: string; value: string; color: string }[] = []
) {
  const taken = new Set<string>();
  const result = input.map((item, index) => {
    const { id, name, color }: z.infer<typeof fullOption> =
      typeof item === 'string' ? { name: item } : item;
    const previous = old.find(it =>
      id === undefined ? it.value === name : it.id === id
    );
    const chosen = color ?? colors[(old.length + index) % colors.length];
    const next = {
      id: previous?.id ?? id ?? newId(),
      value: name,
      color: (!color && previous?.color) || storedColor(chosen),
    };
    if (taken.has(next.id)) {
      throw new PluginError('invalid', `Two options are the same: ${name}`);
    }
    taken.add(next.id);
    return next;
  });
  return result;
}

const plain = <T extends Json>(
  schema: z.ZodType<T>,
  empty: T,
  toText: (value: T) => string,
  fromText: (text: string) => T | undefined
): ColumnKind => ({
  check: value => parse<T>(schema, value ?? empty),
  read: stored => {
    const result = schema.safeParse(stored);
    return result.success ? result.data : empty;
  },
  toText: value => toText(value as T),
  fromText,
});
const text = plain(
  z.string(),
  '',
  value => value,
  value => value
);
const amount = (value: string) => {
  const number = Number(value.replace(/[^\d.eE+-]/g, ''));
  return /\d/.test(value) && Number.isFinite(number) ? number : undefined;
};
const day = (value: number) => {
  const date = new Date(value);
  const pad = (part: number, length = 2) => String(part).padStart(length, '0');
  // As the app shows it, in the time zone of the user.
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};
const date = plain<number | null>(
  // The range of dates in JavaScript.
  z.number().int().min(-8.64e15).max(8.64e15).nullable(),
  null,
  value => (value === null ? '' : day(value)),
  value => {
    const short = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})\s*$/.exec(value);
    const time = short
      ? +new Date(+short[1], +short[2] - 1, +short[3])
      : Date.parse(value);
    return Number.isNaN(time) ? undefined : time;
  }
);

const nameOf = ({ options = [] }: Column, id: Json) =>
  options.find(option => option.id === id)?.name ?? '';
/** Cells keep the IDs of deleted options, which nobody sees or can write. */
const hasOption = ({ options = [] }: Column, id: unknown): id is string =>
  options.some(option => option.id === id);
function optionId({ name, options = [] }: Column, value: Json) {
  const found =
    options.find(option => option.id === value) ??
    options.find(option => option.name === value);
  if (!found) {
    throw new PluginError(
      'invalid',
      `The column "${name}" has no option ${JSON.stringify(value)}`
    );
  }
  return found.id;
}
const names = (value: string) => [
  ...new Set(
    value
      .split(',')
      .map(name => name.trim())
      .filter(Boolean)
  ),
];

const falsy = new Set(['', 'false', 'no', '0', 'undefined', 'null']);

export const columnKinds: ReadonlyMap<string, ColumnKind> = new Map([
  ['title', text],
  ['rich-text', { ...text, asText: 'merge' }],
  ['text', text],
  ['link', text],
  [
    'image',
    plain<string | null>(
      z.string().nullable(),
      null,
      value => value ?? '',
      value => value || undefined
    ),
  ],
  [
    'number',
    plain<number | null>(
      z.number().finite().nullable(),
      null,
      value => String(value ?? ''),
      amount
    ),
  ],
  [
    'progress',
    plain(z.number().min(0).max(100), 0, String, value =>
      Math.min(100, Math.max(0, amount(value) ?? 0))
    ),
  ],
  [
    'checkbox',
    plain(
      z.boolean(),
      false,
      value => (value ? 'True' : 'False'),
      value => !falsy.has(value.trim().toLowerCase())
    ),
  ],
  ['date', date],
  ['created-time', { ...date, readonly: true }],
  [
    'select',
    {
      check: (value, column) =>
        value === null ? null : optionId(column, value),
      read: (stored, column) => (hasOption(column, stored) ? stored : null),
      toText: (value, column) => nameOf(column, value),
      fromText: value => names(value)[0],
    },
  ],
  [
    'multi-select',
    {
      check: (value, column) => [
        ...new Set(
          parse<string[]>(z.array(z.string()), value ?? []).map(item =>
            optionId(column, item)
          )
        ),
      ],
      read: (stored, column) =>
        Array.isArray(stored)
          ? stored.filter(item => hasOption(column, item))
          : [],
      toText: (value, column) =>
        (value as string[]).map(id => nameOf(column, id)).join(','),
      fromText: value => names(value),
    },
  ],
]);
export const hasOptions = (type: string) =>
  type === 'select' || type === 'multi-select';

export const numberFormats = [
  'number',
  'numberWithCommas',
  'percent',
  'currencyYen',
  'currencyINR',
  'currencyCNY',
  'currencyUSD',
  'currencyEUR',
  'currencyGBP',
] as const;
