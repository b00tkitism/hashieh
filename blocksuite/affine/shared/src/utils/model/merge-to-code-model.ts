import type { BlockModel } from '@blocksuite/store';
import { deleteReplacedBlocks, Text } from '@blocksuite/store';

export function mergeToCodeModel(models: BlockModel[]) {
  if (models.length === 0) {
    return null;
  }
  const doc = models[0].store;

  const parent = doc.getParent(models[0]);
  if (!parent) {
    return null;
  }
  const index = parent.children.indexOf(models[0]);
  const text = models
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
  // Hidden blocks of an absent plugin stay below the code.
  deleteReplacedBlocks(models, id);
  return id;
}
