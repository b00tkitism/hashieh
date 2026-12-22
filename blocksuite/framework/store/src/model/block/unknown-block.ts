import { BlockModel } from './block-model.js';
import type { BlockSchemaType } from './zod.js';

/**
 * Stands in for a block whose plugin is not installed, not approved or turned
 * off. It keeps the block's raw props, stored version and place in the tree, so
 * editing, copying and exporting around it lose nothing.
 *
 * It is never rendered. Its props belong to the absent plugin: read them only
 * to copy them, and use `Store.getNext`, `Store.getPrev`, `firstChild` and
 * `lastChild`, which skip it, to find a block the user can see.
 */
export class UnknownBlockModel extends BlockModel<Record<string, unknown>> {
  override get isUnknown() {
    return true;
  }

  // The fallback text is already visible in the parent paragraph. Commands
  // that join or delete the text of a neighbour must not consume this copy.
  override get text() {
    return undefined;
  }

  override get version() {
    return this.yBlock.get<number | undefined>('sys:version') ?? 1;
  }
}

/**
 * Only namespaced flavours belong to plugins. A missing `affine:` schema, or a
 * flavour without a namespace, stays an error.
 */
export function isPluginFlavour(flavour: string) {
  return /^(?!affine:)[\w.-]+:[\w-]+$/.test(flavour);
}

export function unknownBlockSchema(flavour: string): BlockSchemaType {
  return {
    version: 1,
    model: {
      flavour,
      // Plugin blocks are content, so a note accepts them. No editor command
      // may put another block inside one.
      role: 'content',
      children: [],
      toModel: () => new UnknownBlockModel(),
    },
  };
}
