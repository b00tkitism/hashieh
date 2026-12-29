import type { Store, Text } from '@blocksuite/affine/store';
import { z } from 'zod';

import {
  kindOf,
  type NewColumn,
  newColumn,
  type NewView,
  newView,
} from './database';
import { type DatabaseTypes, storedColumn } from './database-types';
import { parse, PluginError } from './errors';
import type { Json } from './json';
import { rectangle, tableProps } from './tables';

export type NewBlock = {
  flavour: string;
  text?: string;
  props?: object;
  children?: NewBlock[];
};
/** What the host knows about things that a block can refer to. */
export type References = {
  /** A file that this plugin has stored or read. */
  file(key: string): { size?: number; mime?: string } | undefined;
  hasNote(id: string): boolean;
  /** The type of something on the canvas of the note. */
  element(id: string): string | undefined;
  /** Columns and views of the plugin. */
  types?: DatabaseTypes;
};

/** Marks what becomes a shared text of the store that the block is for. */
const newText = Symbol.for('affine:plugin-host:new-text');
const asText = (value: string) => ({ [newText]: value });

/** A checked block, with the blocks below it. */
export type NewBlockTree = {
  flavour: string;
  id?: string;
  props: Record<string, unknown>;
  children: NewBlockTree[];
};

const caption = z.string().max(10_000);
const length = z.number().finite().min(0).max(100_000);
const styles = ['vertical', 'horizontal', 'list', 'cube'] as const;
// Callouts render child paragraphs and lists. Their own text field is
// reserved by the editor and is not visible in the document.
const emoji = z
  .string()
  .min(1)
  .max(64)
  .refine(
    value =>
      /(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]\ufe0f?\u20e3)/u.test(
        value
      ) &&
      !/[\p{Cc}\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(value) &&
      [
        ...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(
          value
        ),
      ].length === 1
  );
const shapes = {
  'affine:callout': z
    .object({
      icon: z
        .object({ type: z.literal('emoji'), unicode: emoji })
        .strict()
        .optional(),
      backgroundColorName: z
        .enum([
          'default',
          'red',
          'orange',
          'yellow',
          'green',
          'teal',
          'blue',
          'purple',
          'grey',
        ])
        .optional(),
    })
    .strict(),
  'affine:latex': z
    .object({
      latex: z
        .string()
        .min(1)
        .max(10_000)
        .refine(
          value =>
            !!value.trim() &&
            !value.includes('\0') &&
            !/[\ud800-\udfff]/u.test(value)
        ),
    })
    .strict(),
  'affine:paragraph': z
    .object({
      type: z
        .enum(['text', 'quote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
        .optional(),
    })
    .strict(),
  'affine:list': z
    .object({
      type: z.enum(['bulleted', 'numbered', 'todo', 'toggle']).optional(),
      checked: z.boolean().optional(),
    })
    .strict(),
  'affine:code': z.object({ language: z.string().max(80).optional() }).strict(),
  'affine:divider': z.object({}).strict(),
  'affine:image': z
    .object({
      sourceId: z.string().min(1),
      caption: caption.optional(),
      width: length.optional(),
      height: length.optional(),
    })
    .strict(),
  'affine:attachment': z
    .object({
      sourceId: z.string().min(1),
      name: z.string().min(1).max(1000),
      size: z.number().int().min(0).optional(),
      type: z.string().max(256).optional(),
      caption: caption.optional(),
      embed: z.boolean().optional(),
    })
    .strict(),
  'affine:bookmark': z
    .object({
      url: z
        .string()
        .max(4096)
        .url()
        .regex(/^https?:/i),
      title: caption.nullable().optional(),
      description: caption.nullable().optional(),
      caption: caption.nullable().optional(),
      style: z.enum(styles).optional(),
    })
    .strict(),
  'affine:embed-linked-doc': z
    .object({
      pageId: z.string().min(1),
      title: caption.optional(),
      description: caption.optional(),
      caption: caption.nullable().optional(),
      style: z.enum(styles).optional(),
    })
    .strict(),
  'affine:surface-ref': z
    .object({
      reference: z.string().min(1),
      caption: caption.optional(),
    })
    .strict(),
  'affine:table': z
    .object({
      cells: z.array(z.array(z.string()).min(1)).min(1),
    })
    .strict(),
  'affine:database': z
    .object({
      title: z.string().optional(),
      columns: z.array(z.custom<NewColumn>()).optional(),
      rows: z.array(z.record(z.custom<Json>())).optional(),
      views: z.array(z.custom<NewView>()).min(1).optional(),
    })
    .strict(),
};
type Flavour = keyof typeof shapes;
type Values<F extends Flavour> = z.infer<(typeof shapes)[F]>;

const withText = new Set(['affine:paragraph', 'affine:list', 'affine:code']);
const withBlocks = new Set([
  'affine:paragraph',
  'affine:list',
  'affine:callout',
]);
// AFFiNE has these directly in a note only.
const topOnly = new Set(['affine:table', 'affine:database']);
const deepest = 100;

function shapeOf(flavour: string) {
  if (!Object.hasOwn(shapes, flavour)) {
    throw new PluginError('invalid', `Unsupported block type: ${flavour}`);
  }
  return shapes[flavour as Flavour];
}

function newDatabase(
  { title = '', columns = [], rows = [], views }: Values<'affine:database'>,
  newId: () => string,
  types?: DatabaseTypes
): Omit<NewBlockTree, 'flavour'> {
  const stored = columns.map(column => newColumn(column, newId, types));
  if (new Set(stored.map(({ id }) => id)).size < stored.length) {
    throw new PluginError('invalid', 'Two columns have the same ID');
  }
  // Nobody knows the IDs of new columns yet.
  const find = (key: string) => {
    const found =
      stored.find(({ id }) => id === key) ??
      stored.find(({ name }) => name === key);
    if (!found) {
      throw new PluginError('not_found', `Unknown column: ${key}`);
    }
    return found;
  };
  const cells: Record<string, Record<string, unknown>> = {};
  const children = rows.map(({ title: line = '', ...values }) => {
    if (typeof line !== 'string') {
      throw new PluginError('invalid', 'The title of a row is text');
    }
    const id = newId();
    cells[id] = Object.fromEntries(
      Object.entries(values).map(([key, value]) => {
        const { id: columnId, name, type, data } = find(key);
        const kind = kindOf(type, types);
        if (!kind || kind.readonly) {
          throw new PluginError('invalid', `AFFiNE sets the column "${name}"`);
        }
        const options = (
          (data.options ?? []) as { id: string; value: string; color: string }[]
        ).map(({ id, value: name, color }) => ({ id, name, color }));
        const column = { id: columnId, name, type, options, data: {} };
        const next = kind.check(value, column);
        const stored = kind.asText ? asText(kind.toText(next, column)) : next;
        return [columnId, { columnId, value: stored }];
      })
    );
    return {
      flavour: 'affine:paragraph',
      id,
      props: { text: asText(line) },
      children: [],
    };
  });
  const own = views?.map(view =>
    view?.groupBy === undefined
      ? view
      : { ...view, groupBy: find(view.groupBy).id }
  ) ?? [{ type: 'table' as const }];
  return {
    props: {
      title: asText(title),
      columns: stored.map(storedColumn),
      views: own.map(view => newView(view, stored, newId, types)),
      cells,
    },
    children,
  };
}

function assertFile(references: References, key: string) {
  const file = references.file(key);
  if (!file) {
    throw new PluginError(
      'not_found',
      `Unknown file: ${key}. Store it with storage.blobs.put, or read it once with storage.blobs.get`
    );
  }
  return file;
}
function assertNote(references: References, id: string) {
  if (!references.hasNote(id)) {
    throw new PluginError('not_found', `Unknown document ${id}`);
  }
}
function elementType(references: References, id: string) {
  const type = references.element(id);
  if (!type) {
    throw new PluginError('not_found', `Nothing on the canvas is ${id}`);
  }
  return type;
}

/** What AFFiNE stores for the values that a plugin gave for a new block. */
function storedProps(
  flavour: Flavour,
  values: Record<string, unknown>,
  references: References,
  newId: () => string
): Omit<NewBlockTree, 'flavour'> {
  const only = (props: Record<string, unknown>) => ({ props, children: [] });
  switch (flavour) {
    case 'affine:image': {
      const image = values as Values<typeof flavour>;
      const { size = -1 } = assertFile(references, image.sourceId);
      return only({ ...image, size });
    }
    case 'affine:attachment': {
      const file = values as Values<typeof flavour>;
      const { size = 0, mime } = assertFile(references, file.sourceId);
      const type = mime || 'application/octet-stream';
      return only({ size, type, ...file });
    }
    case 'affine:embed-linked-doc':
      assertNote(references, (values as Values<typeof flavour>).pageId);
      return only(values);
    case 'affine:surface-ref': {
      const { reference } = values as Values<typeof flavour>;
      const refFlavour = elementType(references, reference);
      return only({ ...values, refFlavour });
    }
    case 'affine:table': {
      const { cells } = values as Values<typeof flavour>;
      const text = (value: string) => asText(value);
      return only(tableProps(rectangle(cells), newId, text));
    }
    case 'affine:database':
      return newDatabase(
        values as Values<typeof flavour>,
        newId,
        references.types
      );
    default:
      return only(values);
  }
}

/** Check blocks before anything is written. */
export function newBlocks(
  input: unknown,
  references: References,
  newId: () => string,
  depth = 0
): NewBlockTree[] {
  if (!Array.isArray(input)) {
    throw new PluginError('invalid', 'Expected a list of blocks');
  }
  if (depth > deepest) {
    throw new PluginError('limit', `Blocks nest deeper than ${deepest}`);
  }
  return input.map((block: Partial<NewBlock> | undefined) => {
    const { text, props = {}, children = [] } = block ?? {};
    const flavour = String(block?.flavour) as Flavour;
    const values = parse<Record<string, unknown>>(shapeOf(flavour), props);
    if (text !== undefined && typeof text !== 'string') {
      throw new PluginError('invalid', 'Expected text');
    }
    if (
      text !== undefined &&
      !withText.has(flavour) &&
      flavour !== 'affine:callout'
    ) {
      throw new PluginError('invalid', `${flavour} has no text`);
    }
    if (depth && topOnly.has(flavour)) {
      throw new PluginError('invalid', `${flavour} cannot be below a block`);
    }
    const nested = newBlocks(children, references, newId, depth + 1);
    if (flavour === 'affine:callout') {
      if (
        nested.some(
          child => !['affine:paragraph', 'affine:list'].includes(child.flavour)
        )
      ) {
        throw new PluginError(
          'invalid',
          'A callout contains paragraphs or lists'
        );
      }
      if (text !== undefined || !nested.length) {
        nested.unshift({
          flavour: 'affine:paragraph',
          props: { text: asText(text ?? '') },
          children: [],
        });
      }
    }
    if (nested.length && !withBlocks.has(flavour)) {
      throw new PluginError('invalid', `${flavour} has no blocks below it`);
    }
    const stored = storedProps(flavour, values, references, newId);
    return {
      flavour,
      ...stored,
      props: {
        ...stored.props,
        ...(withText.has(flavour) && { text: asText(text ?? '') }),
      },
      children: [...stored.children, ...nested],
    };
  });
}

/** Check what `updateBlock` is to change. */
export function changedProps(
  flavour: string,
  patch: unknown,
  references: References
): Record<string, unknown> {
  const shape = shapeOf(flavour);
  if (flavour === 'affine:database') {
    throw new PluginError('invalid', 'Use DocHandle.database for a database');
  }
  const values = parse<Record<string, unknown>>(shape.partial(), patch);
  if (
    (flavour === 'affine:callout' || flavour === 'affine:latex') &&
    (!Object.keys(values).length || Object.values(values).includes(undefined))
  ) {
    throw new PluginError('invalid', 'Supply the fields to change');
  }
  const { sourceId, pageId, reference } = values as Record<string, string>;
  if (pageId !== undefined) {
    assertNote(references, pageId);
  }
  if (sourceId !== undefined) {
    const { size, mime } = assertFile(references, sourceId);
    return {
      ...(size !== undefined && { size }),
      ...(flavour === 'affine:attachment' && mime && { type: mime }),
      ...values,
    };
  }
  return reference === undefined
    ? values
    : { ...values, refFlavour: elementType(references, reference) };
}

function build(value: unknown, TextClass: typeof Text): unknown {
  const text = (value as { [newText]?: string } | null | undefined)?.[newText];
  if (text !== undefined) {
    return new TextClass(text);
  }
  if (Array.isArray(value)) {
    return value.map(item => build(item, TextClass));
  }
  return value && typeof value === 'object'
    ? Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          build(item, TextClass),
        ])
      )
    : value;
}

/** Write checked blocks, in order. Returns the IDs of the outer ones. */
export function addBlocks(
  store: Store,
  TextClass: typeof Text,
  trees: NewBlockTree[],
  parent: string,
  index?: number
): string[] {
  return trees.map(({ flavour, id: known, props, children }, offset) => {
    const id = store.addBlock(
      flavour,
      {
        ...(build(props, TextClass) as Record<string, unknown>),
        ...(known !== undefined && { id: known }),
      },
      parent,
      index === undefined ? undefined : index + offset
    );
    addBlocks(store, TextClass, children, id);
    return id;
  });
}
