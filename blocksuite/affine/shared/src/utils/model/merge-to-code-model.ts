import type { BlockModel } from '@blocksuite/store';
import { deleteReplacedBlocks, Text } from '@blocksuite/store';

/** A block and the blocks below it, except hidden ones of absent plugins. */
const withNested = (model: BlockModel): BlockModel[] => [
  model,
  ...model.children
    .filter(({ isUnknown, isFrame }) => !isUnknown || isFrame)
    .flatMap(withNested),
];

/**
 * A custom block goes together with the line around it, which has its text, and
 * with the lines that its view shows. See `Store.getMirror`.
 */
function withMirror(model: BlockModel): BlockModel[] {
  const { store } = model;
  const block = store.getMirror(model)
    ? model
    : model.children.find(child => store.getMirror(child) === model);
  const mirror = block && store.getMirror(block);
  if (!mirror) return [model];
  const lines = block.schema.model.frames?.includes('children')
    ? mirror.children.filter(child => child !== block).flatMap(withNested)
    : [];
  return [block, mirror, ...lines];
}

export function mergeToCodeModel(models: BlockModel[]) {
  if (models.length === 0) {
    return null;
  }
  const doc = models[0].store;

  const first = doc.getMirror(models[0]) ?? models[0];
  const parent = doc.getParent(first);
  if (!parent) {
    return null;
  }
  const index = parent.children.indexOf(first);
  const replaced = [...new Set(models.flatMap(withMirror))];
  const text = replaced
    .map(model => {
      if (model.text instanceof Text) {
        return model.text.toString();
      }
      return null;
    })
    .filter(Boolean)
    .join('\n');
  const id = doc.addBlock(
    'affine:code',
    { text: new Text(text) },
    parent,
    index
  );
  if (!doc.getModelById(id)) {
    return null;
  }
  // Nested blocks whose text the code does not have stay below it.
  deleteReplacedBlocks(replaced, id, {
    deleteChildren: false,
    keepHiddenChildren: true,
  });
  return id;
}
