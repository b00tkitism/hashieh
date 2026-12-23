import { deleteBlankLine } from '@blocksuite/affine/store';
import type * as Y from 'yjs';
import { z } from 'zod';

import { type BlockAccess, type Placement, range } from './block-access';
import {
  type BlockSpec,
  Contributions,
  type CustomBlock,
  type CustomProperties,
  inlineFields,
  readProperties,
  repairProperties,
} from './contributions';
import { errorText, parse, PluginError } from './errors';
import type { Json } from './json';
import { formatAt, updateText } from './text-diff';

const updateOptions = z
  .object({
    expected: z.custom<CustomBlock>().optional(),
    replaceInvalid: z.boolean().optional(),
  })
  .strict();
type Options = CustomBlock | z.input<typeof updateOptions>;
type Patch = {
  flavour?: string;
  text?: string;
  props?: Partial<CustomProperties>;
};

/** Everything stored for a block apart from its text, whatever its type. */
const storedFields = (block: Y.Map<unknown>): Record<string, Json> =>
  JSON.parse(
    JSON.stringify(
      Object.fromEntries(
        [...block]
          .filter(([key]) => key.startsWith('prop:') && key !== 'prop:text')
          .map(([key, value]) => [key.slice(5), value])
      )
    )
  );

/** The formats of a range, one for each run of the same format. */
function formatsIn(content: Y.Text, start: number, length: number) {
  const formats: Record<string, unknown>[] = [];
  let offset = 0;
  for (const { insert, attributes = {} } of content.toDelta()) {
    const next = offset + insert.length;
    if (offset < start + length && next > start) {
      formats.push(attributes);
    }
    offset = next;
  }
  return formats;
}

// Registered plugin blocks and inline fields. Native blocks use blocks.ts.
export function customBlockAPI(
  { blocks, guard, text, parent, writable, place }: BlockAccess,
  contributions = new Contributions()
) {
  /**
   * The text of a custom block, which can be that of the line around it. An
   * edit without the plugin can delete that line and keep the block.
   */
  const textOf = (id: string, { editableText }: BlockSpec) => {
    const around = editableText ? parent(id) : undefined;
    const isLine =
      around && blocks.get(around)?.get('sys:flavour') === 'affine:paragraph';
    return text(isLine ? around : id);
  };
  /** A block that this plugin registered, with its stored fields. */
  function own(id: string) {
    guard();
    const block = blocks.get(id);
    const spec = contributions.blocks.get(String(block?.get('sys:flavour')));
    return block && spec && { block, spec };
  }
  // The fields match the defaults, whose type only the plugin knows.
  const read = <P extends CustomProperties>(
    id: string,
    { block, spec }: NonNullable<ReturnType<typeof own>>
  ): CustomBlock<P> => ({
    flavour: spec.flavour,
    text: textOf(id, spec).toString(),
    props: readProperties(spec, key => block.get('prop:' + key)) as P,
  });
  function customBlock<P extends CustomProperties = CustomProperties>(
    id: string
  ): CustomBlock<P> | undefined {
    const found = own(id);
    return found && read<P>(id, found);
  }
  return {
    customBlock,
    insertInline(
      id: string,
      offset: number,
      value: string,
      attributes: Record<string, string>
    ) {
      writable();
      const content = text(id);
      range(content, offset, 0);
      content.insert(
        offset,
        value,
        contributions.validateInline(value, attributes)
      );
    },
    setInline(
      id: string,
      start: number,
      length: number,
      attributes: Record<string, string | null>,
      expected?: string
    ) {
      writable();
      const content = text(id);
      range(content, start, length);
      const { changes, token } = contributions.inlineChanges(attributes);
      const current = content.toString().slice(start, start + length);
      if (expected !== undefined && current !== expected) {
        throw new PluginError('stale', 'The text changed');
      }
      if (!length) {
        throw new PluginError('invalid', 'Expected a range with text');
      }
      if (!token) {
        content.format(start, length, changes);
        return { start, length };
      }
      const styles = formatsIn(content, start, length);
      const old = styles[0][token.name];
      const isToken =
        typeof old === 'string' &&
        current === token.prefix + old + token.suffix &&
        styles.every(style => style[token.name] === old);
      if (!isToken && !changes[token.name]) {
        throw new PluginError('invalid', 'There is no token at this range');
      }
      const value = token.name in changes ? changes[token.name] : old;
      if (!value) {
        // Its other fields mean nothing without it.
        for (const field of inlineFields(token)) {
          changes[field] = null;
        }
      }
      const next = value ? token.prefix + value + token.suffix : current;
      if (next !== current) {
        content.insert(start, next, formatAt(content, start));
        content.delete(start + next.length, length);
      }
      content.format(start, next.length, changes);
      return { start, length: next.length };
    },
    /**
     * The same as customBlock, but it does not throw if the stored fields are
     * not what the plugin expects.
     */
    readCustomBlock<P extends CustomProperties = CustomProperties>(id: string) {
      const found = own(id);
      if (!found) {
        return undefined;
      }
      const { spec, block } = found;
      try {
        return { status: 'ready' as const, block: read<P>(id, found) };
      } catch (error) {
        return {
          status: 'invalid' as const,
          flavour: spec.flavour,
          text: textOf(id, spec).toString(),
          stored: storedFields(block),
          reason: errorText(error),
        };
      }
    },
    insertCustomBlock(input: CustomBlock, at?: string | Placement) {
      const { store, Text } = writable();
      const values = contributions.validateBlock(input);
      const { parent, flavour, index, blank } = place(at);
      // Check both relationships before writing the portable parent, so that a
      // plugin can catch the error and go on.
      store.schema.validate('affine:paragraph', flavour, [input.flavour]);
      const spec = contributions.blocks.get(input.flavour);
      const child = {
        ...values,
        text: new Text(spec?.editableText ? '' : input.text),
      };
      const holder = store.addBlock(
        'affine:paragraph',
        { text: new Text(input.text) },
        parent,
        index
      );
      const id = store.addBlock(input.flavour, child, holder);
      if (blank) {
        deleteBlankLine(blank, id);
      }
      return id;
    },
    updateCustomBlock(id: string, input: Patch, options?: Options) {
      const { store } = writable();
      // An earlier form of this method took the expected block itself.
      const { expected, replaceInvalid } =
        typeof options === 'object' && 'flavour' in options
          ? { expected: options, replaceInvalid: false }
          : parse(updateOptions, options ?? {});
      const found = own(id);
      if (
        !found ||
        (input.flavour ?? found.spec.flavour) !== found.spec.flavour
      ) {
        throw new PluginError('stale', 'Custom block changed');
      }
      const { spec, block } = found;
      const { flavour } = spec;
      const content = textOf(id, spec);
      const changes = Object.fromEntries(
        Object.entries(input.props ?? {}).filter(
          (entry): entry is [string, string | boolean | number] =>
            entry[1] !== undefined
        )
      );
      // What the patch leaves out stays as it is, so it has to be readable.
      const isComplete =
        !spec.storage &&
        Object.keys(spec.defaults).every(key => Object.hasOwn(changes, key));
      let props = {};
      if (expected || replaceInvalid || !isComplete) {
        const stored = (key: string) => block.get('prop:' + key);
        props = replaceInvalid
          ? repairProperties(spec, stored)
          : readProperties(spec, stored);
      }
      if (expected) {
        const current = { flavour, text: content.toString(), props };
        contributions.assertUnchanged(current, expected as CustomBlock);
      }
      const next = input.text ?? content.toString();
      const values = contributions.validateBlock({
        flavour,
        text: next,
        props: { ...props, ...changes },
      });
      // Decoding ran code of the plugin, which can close the note.
      guard(true);
      // Reassigning an unchanged Y.Map field would compete with another
      // editor's offline change. Compare the encoded fields, since two
      // versions of a plugin may use different public names for them.
      // A field the document does not have yet still reads as its default.
      const defaults = spec.storage?.defaults ?? spec.defaults;
      const patch: Record<string, unknown> = {};
      for (const [field, value] of Object.entries(values)) {
        if (!Object.is(block.get('prop:' + field) ?? defaults[field], value)) {
          patch[field] = value;
        }
      }
      // A block has no model until the edit that inserts it has ended.
      const isNew = !store.getBlock(id);
      const mirror = isNew ? parent(id) : store.getMirror(id)?.id;
      if (isNew) {
        for (const [field, value] of Object.entries(patch)) {
          block.set('prop:' + field, value);
        }
      } else if (Object.keys(patch).length) {
        store.updateBlock(id, patch);
      }
      // Another device may be writing in the same text. Keep it, and with it
      // what is typed there now.
      updateText(content, next);
      if (mirror && !spec.editableText) {
        updateText(text(mirror), next);
      }
    },
  };
}
