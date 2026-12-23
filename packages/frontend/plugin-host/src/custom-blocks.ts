import { type BlockAccess, range } from './block-access';
import {
  Contributions,
  type CustomBlock,
  readProperties,
} from './contributions';
import { PluginError } from './errors';
import { updateText } from './text-diff';

// Registered plugin blocks and inline fields. Native blocks use blocks.ts.
export function customBlockAPI(
  { blocks, guard, get, text, writable }: BlockAccess,
  contributions = new Contributions()
) {
  function customBlock(id: string): CustomBlock | undefined {
    guard();
    const block = blocks.get(id);
    const flavour = block?.get('sys:flavour');
    if (!block || typeof flavour !== 'string') {
      return;
    }
    const spec = contributions.blocks.get(flavour);
    if (spec) {
      return {
        flavour,
        text: text(id).toString(),
        props: readProperties(spec, key => block.get('prop:' + key)),
      };
    }
    return undefined;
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
    insertCustomBlock(input: CustomBlock, after?: string) {
      const { store, Text } = writable();
      const values = contributions.validateBlock(input);
      const container =
        after === undefined
          ? store.getModelsByFlavour('affine:note')[0]
          : store.getParent(after);
      if (!container) {
        throw new PluginError(
          'not_found',
          after === undefined
            ? 'No note in this document'
            : 'Source block removed'
        );
      }
      const index =
        after === undefined
          ? undefined
          : container.children.findIndex(c => c.id === after) + 1;
      if (index === 0) {
        throw new PluginError('not_found', 'Source block removed');
      }
      // Check both relationships before writing the portable parent, so that a
      // plugin can catch the error and go on.
      store.schema.validate('affine:paragraph', container.flavour, [
        input.flavour,
      ]);
      const child = { ...values, text: new Text(input.text) };
      const parent = store.addBlock(
        'affine:paragraph',
        { text: new Text(input.text) },
        container.id,
        index
      );
      return store.addBlock(input.flavour, child, parent);
    },
    updateCustomBlock(id: string, input: CustomBlock, expected?: CustomBlock) {
      const { store } = writable();
      const values = contributions.validateBlock(input);
      const model = store.getBlock(id)?.model;
      if (!model || model.flavour !== input.flavour) {
        throw new PluginError('stale', 'Custom block changed');
      }
      if (expected || contributions.blocks.get(input.flavour)?.storage) {
        const current = customBlock(id);
        if (!current) {
          throw new PluginError('stale', 'Custom block changed');
        }
        if (expected) {
          contributions.assertUnchanged(current, expected);
        }
        guard(true);
      }
      // Reassigning an unchanged Y.Map field would compete with another
      // editor's offline change. Compare the encoded fields, since two
      // versions of a plugin may use different public names for them.
      // A field the document does not have yet still reads as its default.
      const block = get(id);
      const spec = contributions.blocks.get(input.flavour);
      const defaults = spec?.storage?.defaults ?? spec?.defaults;
      const patch: Record<string, unknown> = {};
      for (const [field, value] of Object.entries(values)) {
        if (
          !Object.is(block.get('prop:' + field) ?? defaults?.[field], value)
        ) {
          patch[field] = value;
        }
      }
      const content = text(id);
      const parent =
        content.toString() === input.text ? undefined : store.getParent(id);
      const mirror =
        parent?.flavour === 'affine:paragraph' &&
        parent.children.length === 1 &&
        parent.text &&
        parent.text.toString() === content.toString();
      if (Object.keys(patch).length) {
        store.updateBlock(id, patch);
      }
      // Another device may be writing in the same text. Keep it, and with it
      // what is typed there now.
      updateText(content, input.text);
      if (mirror) {
        updateText(text(parent.id), input.text);
      }
    },
  };
}
