import { reserveIndex } from './canvas-elements';
import { canvasFrames } from './canvas-frames';
import { storeCanvas } from './canvas-model';
import type { Bounds } from './canvas-schema';
import type { DataContext } from './doc-handle';
import { PluginError } from './errors';
import type { CanvasEmbed } from './native-embed-types';
import type { NativePage } from './native-page';

/** Only the document's own native surface is eligible for a reviewed card. */
export function canvasLocation(
  page: NativePage,
  flavour: CanvasEmbed['flavour'],
  blockId?: string
) {
  const { api, doc } = page;
  const { store } = api.writable();
  const surface = store.getModelsByFlavour('affine:surface');
  const parent = surface[0]?.id;
  if (!parent || surface.length !== 1 || !api.isReachable(parent))
    throw new PluginError(
      'unavailable',
      'The canvas of this note is unavailable'
    );
  api.assertPlaced(parent);
  if (!store.schema.safeValidate(flavour, 'affine:surface'))
    throw new PluginError('invalid', 'This card is not allowed on the canvas');
  if (blockId === undefined) return { parent };
  const item = doc.canvas.element(blockId);
  if (
    api.parent(blockId) !== parent ||
    item?.kind !== 'embed' ||
    item.flavour !== flavour
  )
    throw new PluginError('stale', 'The card moved');
  if (item.locked) throw new PluginError('read_only', 'The card is locked');
  return { parent, blockId, item };
}

/** This function is not part of the synchronous canvas API. It runs only in
 * the reviewed commit, preserving the editor's frame and layer rules. */
export function insertCanvasEmbed(
  data: DataContext,
  page: NativePage,
  block: CanvasEmbed,
  props: Record<string, unknown>,
  bounds: Bounds
) {
  const { store } = page.api.writable();
  const { parent } = canvasLocation(page, block.flavour);
  const editor = data.binding.editor?.(page.note.body);
  const source = (editor?.store === store && editor.gfx) || storeCanvas(store);
  if (source.surface?.id !== parent)
    throw new PluginError('stale', 'The canvas changed');
  const layout = canvasFrames(source, () => data.binding.canvasTools);
  const id = store.addBlock(
    block.flavour,
    {
      ...props,
      xywh: JSON.stringify(bounds),
      index: reserveIndex(source),
    },
    parent
  );
  layout.added(id, true);
  return id;
}
