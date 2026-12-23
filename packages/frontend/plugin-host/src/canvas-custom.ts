import type { Store, Text } from '@blocksuite/affine/store';
import * as Y from 'yjs';

import { blockAccess } from './block-access';
import type { CanvasSource } from './canvas-model';
import type { Bounds } from './canvas-schema';
import type {
  BlockSpec,
  Contributions,
  CustomBlock,
  CustomProperties,
} from './contributions';
import { customBlockAPI } from './custom-blocks';
import { PluginError } from './errors';

type Blocks = Y.Map<Y.Map<unknown>>;
type CanvasBlockSpec = BlockSpec & { canvas: NonNullable<BlockSpec['canvas']> };
export const forCanvas = (spec?: BlockSpec): spec is CanvasBlockSpec =>
  !!spec?.canvas;

const onlyChild = (block?: Y.Map<unknown>) => {
  const list = block?.get('sys:children');
  return list instanceof Y.Array && list.length === 1
    ? (list.get(0) as string)
    : undefined;
};

/**
 * A plugin's element on the canvas is a note that has only the plugin's block,
 * in a line with its text. AFFiNE itself and a disabled plugin therefore show a
 * note with that text, and everything that a note can do works: selection,
 * layers, connectors, copies and Undo. If the user adds other lines to it, it is
 * a note again. Returns the plugin's block.
 */
export function blockInNote(blocks: Blocks, note: string) {
  const block = blocks.get(note);
  if (
    block?.get('sys:flavour') !== 'affine:note' ||
    block.get('prop:displayMode') !== 'edgeless'
  ) {
    return undefined;
  }
  const line = onlyChild(block);
  const isLine =
    line && blocks.get(line)?.get('sys:flavour') === 'affine:paragraph';
  const id = isLine ? onlyChild(blocks.get(line)) : undefined;
  const flavour = id && blocks.get(id)?.get('sys:flavour');
  return typeof flavour === 'string'
    ? { id: id as string, flavour }
    : undefined;
}

/** The elements that one plugin registered with `canvas` in registerBlock. */
export function customElements(
  { doc: store }: Pick<CanvasSource, 'doc'>,
  guard: () => void,
  TextClass: () => typeof Text,
  contributions?: Contributions
) {
  const blocks: Blocks = store.spaceDoc.getMap('blocks');
  const active = () => ({ store, Text: TextClass() });
  const access = blockAccess(blocks, () => guard(), active);
  const api = customBlockAPI(access, contributions);

  function find(note: string) {
    // Most plugins have none, and a canvas can hold thousands of notes.
    if (!contributions?.blocks.size) {
      return undefined;
    }
    const found = blockInNote(blocks, note);
    const spec = found && contributions.blocks.get(found.flavour);
    return found && forCanvas(spec) ? { ...found, spec } : undefined;
  }
  return {
    find,
    /** Nothing if this plugin has not made it, or cannot read it. */
    read(note: string) {
      const found = find(note);
      const read = found && api.readCustomBlock(found.id);
      return read?.status === 'ready'
        ? { ...read.block, block: found?.id as string }
        : undefined;
    },
    insert(store: Store, input: CustomBlock, bounds: Bounds, index: string) {
      const spec = contributions?.blocks.get(input.flavour);
      if (!contributions || !forCanvas(spec)) {
        throw new PluginError(
          'invalid',
          `Set canvas in registerBlock to put ${input.flavour} on the canvas`
        );
      }
      const values = contributions.validateBlock(input);
      // This ran code of the plugin, which can close the canvas.
      guard();
      const { root } = store;
      if (!root) {
        throw new PluginError('unavailable', 'The document has no page');
      }
      const NewText = TextClass();
      const note = store.addBlock(
        'affine:note',
        {
          xywh: JSON.stringify(bounds),
          index,
          displayMode: 'edgeless',
          // The view decides how it looks. The user can still give the note a
          // background, and without the plugin there is plain text.
          background: 'transparent',
          edgeless: {
            style: {
              borderRadius: 0,
              borderSize: 0,
              borderStyle: 'none',
              shadowType: '',
            },
            // The height is that of the element, not of what it holds.
            collapse: true,
            collapsedHeight: bounds[3],
          },
        },
        root.id
      );
      const line = store.addBlock(
        'affine:paragraph',
        { text: new NewText(input.text) },
        note
      );
      const text = new NewText(spec.editableText ? '' : input.text);
      store.addBlock(input.flavour, { ...values, text }, line);
      return note;
    },
    update(
      note: string,
      patch: { text?: string; props?: Partial<CustomProperties> }
    ) {
      const found = find(note);
      if (found && (patch.text !== undefined || patch.props)) {
        api.updateCustomBlock(found.id, patch);
        guard();
      }
    },
  };
}
export type CustomElements = ReturnType<typeof customElements>;
