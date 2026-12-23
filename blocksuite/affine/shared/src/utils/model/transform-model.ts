import {
  type BlockModel,
  deleteReplacedBlocks,
  type Store,
  type Text,
} from '@blocksuite/store';

export function transformModel(
  model: BlockModel,
  flavour: string,
  props?: Parameters<Store['addBlock']>[1]
) {
  const doc = model.store;
  const parent = doc.getParent(model);
  if (!parent) {
    return null;
  }
  const blockProps: {
    type?: string;
    text?: Text;
    children?: BlockModel[];
  } = {
    text: model?.text?.clone(), // should clone before `deleteBlock`
    // The deletion below finds a place for the others. A frame is only for the
    // old type of block and goes with it.
    children: model.children.filter(
      child => !child.isFrame && doc.schema.isValid(child.flavour, flavour)
    ),
    ...props,
  };
  const index = parent.children.indexOf(model);

  // Sometimes the new block can not be added due to some reason, e.g. invalid schema check.
  // So we need to try to add the new block first, and if it fails, we will not delete the old block.
  const id = doc.addBlock(flavour, blockProps, parent, index);
  if (!doc.getModelById(id)) {
    return null;
  }
  deleteReplacedBlocks(model, id, {
    deleteChildren: false,
  });
  return id;
}
