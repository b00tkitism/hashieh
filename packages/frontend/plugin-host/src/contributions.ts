import { z } from 'zod';

import type { Lifetime } from './lifetime';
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
const mount = z.custom<Mount>(fn => typeof fn === 'function');
const block = z
  .object({
    flavour: z.string(),
    version: z.number().int().positive().safe(),
    defaults: z.record(field, scalar),
    mount,
  })
  .strict();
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
export type CustomBlock = {
  flavour: string;
  props: Record<string, string | boolean | number>;
  text: string;
};
export type Definition<T> = { spec: T; lifetime: Lifetime };

export function inlineFields(spec: InlineSpec) {
  return [spec.name, ...('fields' in spec ? spec.fields : [])];
}

// Each plugin owns its own write schema, even when two plugins share a store.
export class Contributions {
  readonly blocks = new Map<string, BlockSpec>();
  readonly inlines = new Map<string, InlineSpec>();

  addBlock(input: unknown, owner: Entry) {
    const spec = block.parse(input);
    if (
      !owner.manifest.contributes.blockFlavours.includes(spec.flavour) ||
      this.blocks.has(spec.flavour)
    ) {
      throw new Error(`Undeclared or duplicate block flavour: ${spec.flavour}`);
    }
    this.blocks.set(spec.flavour, spec);
    return spec;
  }

  addInline(input: unknown, owner: Entry, claimed: Set<string>) {
    const spec = inline.parse(input);
    const fields = inlineFields(spec);
    if (
      new Set(fields).size !== fields.length ||
      fields.some(
        key =>
          !owner.manifest.contributes.inlineAttributes.includes(key) ||
          claimed.has(key)
      )
    ) {
      throw new Error(`Undeclared or duplicate inline attribute: ${spec.name}`);
    }
    for (const key of fields) {
      claimed.add(key);
      owner.lifetime.add(() => claimed.delete(key));
    }
    this.inlines.set(spec.name, spec);
    return spec;
  }

  validateBlock(input: CustomBlock) {
    const spec = this.blocks.get(input.flavour);
    if (!spec || typeof input.text !== 'string' || !input.text.trim()) {
      throw new Error('Expected a registered block with a text fallback');
    }
    const values = z.record(field, scalar).parse(input.props);
    for (const [key, value] of Object.entries(values)) {
      if (
        !Object.hasOwn(spec.defaults, key) ||
        typeof value !== typeof spec.defaults[key]
      ) {
        throw new Error(`Unknown or invalid custom property: ${key}`);
      }
    }
    return { ...spec.defaults, ...values };
  }

  validateInline(text: string, attrs: Record<string, string>) {
    const values = z.record(z.string()).parse(attrs);
    const spec = [...this.inlines.values()].find(item => !!values[item.name]);
    if (
      !spec ||
      typeof text !== 'string' ||
      !text ||
      Object.keys(values).some(key => !inlineFields(spec).includes(key)) ||
      ('prefix' in spec &&
        text !== spec.prefix + values[spec.name] + spec.suffix)
    ) {
      throw new Error('Invalid inline text or attributes');
    }
    return values;
  }
}
