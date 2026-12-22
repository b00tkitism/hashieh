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
  // Code has no children, and nobody can select the block of an absent plugin.
  // Keep it below the code instead of deleting it with its old parent.
  models
    .flatMap(model => model.children.filter(child => child.isUnknown))
    .reverse()
    .forEach(child => {
      doc.moveBlocks([child], parent, doc.getModelById(id), false);
    });
  deleteReplacedBlocks(models, id);
  return id;
}
