import type { RecordType } from '@affine/realtime/records';
import { z } from 'zod';

import { DatabaseTypes } from './database-types';
import { parse, PluginError } from './errors';
import { assertSynchronous, type Lifetime } from './lifetime';
import type { Entry, Mount } from './plugin';

const field = z
  .string()
  .regex(/^[A-Za-z]\w*$/)
  .refine(
    key =>
      ![
        'text',
        'constructor',
        'prototype',
        'id',
        'flavour',
        'children',
      ].includes(key)
  );
const scalar = z.union([z.string(), z.boolean(), z.number().finite()]);
const properties = z.record(field, scalar);
type Properties = z.infer<typeof properties>;
const convert = z.custom<(props: Readonly<Properties>) => Properties>(
  fn => typeof fn === 'function'
);
const write = z.custom<(block: CustomBlock) => string>(
  fn => typeof fn === 'function'
);
const mount = z.custom<Mount>(fn => typeof fn === 'function');
const isFunction = (fn: unknown) => typeof fn === 'function';
const side = z.number().finite().min(1).max(100_000);
type RenderStatic = (
  block: CustomBlock,
  size: readonly [number, number]
) => string;
const block = z
  .object({
    flavour: z.string(),
    version: z.number().int().positive().safe(),
    label: z.string().min(1).max(80).optional(),
    children: z.boolean().optional(),
    editableText: z.boolean().optional(),
    defaults: properties,
    storage: z
      .object({ defaults: properties, decode: convert, encode: convert })
      .strict()
      .optional(),
    export: z
      .object({ markdown: write.optional(), html: write.optional() })
      .strict()
      .optional(),
    import: z
      .object({
        fence: z.string().regex(/^[A-Za-z][\w+.-]{0,63}$/),
        parse: z.custom<(source: string) => CustomBlock | undefined>(
          fn => typeof fn === 'function'
        ),
      })
      .strict()
      .optional(),
    canvas: z
      .object({
        minSize: z.tuple([side, side]).optional(),
        resize: z.enum(['free', 'aspect', 'none']).optional(),
        connectable: z.boolean().optional(),
        renderStatic: z.custom<RenderStatic>(isFunction).optional(),
      })
      .strict()
      .optional(),
    mount,
  })
  .strict()
  .refine(spec => !(spec.canvas && spec.children), {
    message: 'A block for the canvas cannot hold lines',
  });
const inline = z.union([
  z
    .object({ name: z.string(), mark: z.string().regex(/^[a-zA-Z][\w-]*$/) })
    .strict(),
  z
    .object({
      name: z.string(),
      fields: z.array(z.string()).default([]),
      prefix: z.string().min(1),
      suffix: z.string().min(1),
      mount,
    })
    .strict(),
]);
export type BlockSpec = z.infer<typeof block>;
export type InlineSpec = z.infer<typeof inline>;
/** What a block shows of the paragraph around it, as in its schema. */
export function framesOf({ children, editableText }: BlockSpec) {
  const frames = [
    ...(editableText ? (['text'] as const) : []),
    ...(children ? (['children'] as const) : []),
  ];
  return frames.length ? frames : undefined;
}

export type CustomProperties = Record<string, string | boolean | number>;
export type CustomBlock<P extends CustomProperties = CustomProperties> = {
  flavour: string;
  props: P;
  text: string;
};
export type Definition<T> = { spec: T; lifetime: Lifetime };

// Keep the original wire fields. Upgrading and rolling back cannot race
// another client's edit by rewriting the document when a view opens.
function checked(defaults: Properties, values: unknown, complete = false) {
  const parsed = parse(properties, values);
  for (const [key, value] of Object.entries(parsed)) {
    if (
      !Object.hasOwn(defaults, key) ||
      typeof value !== typeof defaults[key]
    ) {
      throw new PluginError(
        'invalid',
        `Unknown or invalid custom property: ${key}`
      );
    }
  }
  if (complete && Object.keys(parsed).length !== Object.keys(defaults).length) {
    throw new PluginError('invalid', 'Incomplete custom property conversion');
  }
  return { ...defaults, ...parsed };
}

function equalFields(a: Properties, b: Properties) {
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(
      key => Object.hasOwn(b, key) && Object.is(a[key], b[key])
    )
  );
}

function project(spec: BlockSpec, props: Properties, read: boolean) {
  const { storage } = spec;
  if (!storage) {
    return props;
  }
  const apply = (input: Properties, decode: boolean) => {
    const fn = decode ? storage.decode : storage.encode;
    const result = fn(Object.freeze({ ...input }));
    assertSynchronous(result, 'Custom property conversion');
    return checked(decode ? spec.defaults : storage.defaults, result, true);
  };
  const result = apply(props, read);
  if (!equalFields(apply(result, !read), props)) {
    throw new PluginError('invalid', 'Lossy custom property conversion');
  }
  return result;
}

export function readProperties(
  spec: BlockSpec,
  get: (name: string) => unknown
) {
  const defaults = spec.storage?.defaults ?? spec.defaults;
  const values: Record<string, unknown> = {};
  for (const name of Object.keys(defaults)) {
    const value = get(name);
    if (value !== undefined) {
      values[name] = value;
    }
  }
  return project(spec, checked(defaults, values), true);
}

/**
 * The fields for a repair: what is still readable, and defaults for the rest.
 */
export function repairProperties(
  spec: BlockSpec,
  get: (name: string) => unknown
) {
  const defaults = spec.storage?.defaults ?? spec.defaults;
  const readable = (name: string) => {
    const value = get(name);
    return typeof value === typeof defaults[name] &&
      scalar.safeParse(value).success
      ? value
      : undefined;
  };
  try {
    return readProperties(spec, readable);
  } catch {
    // Every field is of the right type, but the plugin cannot convert them.
    return { ...spec.defaults };
  }
}

export function inlineFields(spec: InlineSpec) {
  return [spec.name, ...('fields' in spec ? spec.fields : [])];
}

// Each plugin owns its own write schema, even when two plugins share a store.
export class Contributions {
  readonly recordTypes = new Map<string, RecordType>();
  readonly blocks = new Map<string, BlockSpec>();
  readonly inlines = new Map<string, InlineSpec>();
  readonly database = new DatabaseTypes();

  addBlock(input: unknown, owner: Entry) {
    const spec = parse<BlockSpec>(block, input);
    if (
      !owner.manifest.contributes.blockFlavours.includes(spec.flavour) ||
      this.blocks.has(spec.flavour)
    ) {
      throw new PluginError(
        'invalid',
        `Undeclared or duplicate block flavour: ${spec.flavour}`
      );
    }
    if (
      spec.storage &&
      !equalFields(project(spec, spec.defaults, false), spec.storage.defaults)
    ) {
      throw new PluginError('invalid', 'Incompatible custom property defaults');
    }
    this.blocks.set(spec.flavour, spec);
    return spec;
  }

  addInline(input: unknown, owner: Entry, claimed: Set<string>) {
    const spec = parse<InlineSpec>(inline, input);
    const fields = inlineFields(spec);
    if (
      new Set(fields).size !== fields.length ||
      fields.some(
        key =>
          !owner.manifest.contributes.inlineAttributes.includes(key) ||
          claimed.has(key)
      )
    ) {
      throw new PluginError(
        'invalid',
        `Undeclared or duplicate inline attribute: ${spec.name}`
      );
    }
    for (const key of fields) {
      claimed.add(key);
      owner.lifetime.add(() => claimed.delete(key), 'host:extension');
    }
    this.inlines.set(spec.name, spec);
    return spec;
  }

  validateBlock(input: CustomBlock) {
    const spec = this.blocks.get(input.flavour);
    if (
      !spec ||
      typeof input.text !== 'string' ||
      // The user can empty a text, but a block without one needs a fallback.
      !(spec.editableText || input.text.trim())
    ) {
      throw new PluginError(
        'invalid',
        'Expected a registered block with a text fallback'
      );
    }
    return project(spec, checked(spec.defaults, input.props), false);
  }

  assertUnchanged(current: CustomBlock, expected: CustomBlock) {
    if (
      current.flavour !== expected.flavour ||
      current.text !== expected.text ||
      !equalFields(current.props, expected.props)
    ) {
      throw new PluginError('stale', 'Custom block changed');
    }
  }

  /** The checked changes of setInline, and the token they are about, if any. */
  inlineChanges(input: unknown) {
    const changes = parse(z.record(z.string().min(1).nullable()), input);
    const specs = [...this.inlines.values()].filter(spec =>
      inlineFields(spec).some(key => key in changes)
    );
    const known = new Set(specs.flatMap(inlineFields));
    const tokens = specs.filter(spec => 'prefix' in spec);
    if (
      !specs.length ||
      tokens.length > 1 ||
      Object.keys(changes).some(key => !known.has(key))
    ) {
      throw new PluginError(
        'invalid',
        'Expected inline fields of this plugin, of one token at most'
      );
    }
    return { changes, token: tokens[0] };
  }

  validateInline(text: string, attrs: Record<string, string>) {
    const values = parse(z.record(z.string()), attrs);
    const spec = [...this.inlines.values()].find(item => !!values[item.name]);
    if (
      !spec ||
      typeof text !== 'string' ||
      !text ||
      Object.keys(values).some(key => !inlineFields(spec).includes(key)) ||
      ('prefix' in spec &&
        text !== spec.prefix + values[spec.name] + spec.suffix)
    ) {
      throw new PluginError('invalid', 'Invalid inline text or attributes');
    }
    return values;
  }
}
