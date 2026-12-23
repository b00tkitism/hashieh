import {
  type BlockModel,
  deleteReplacedBlocks,
  type Store,
  type Text,
} from '@blocksuite/store';

/**
 * The children that a new block of type `flavour` takes over from a block. A
 * frame is only for the old type of block and goes with it. Deleting the old
 * block with `deleteReplacedBlocks` finds a place for the others.
 */
export function getChildrenFor(model: BlockModel, flavour: string) {
  const { schema } = model.store;
  return model.children.filter(
    child => !child.isFrame && schema.isValid(child.flavour, flavour)
  );
}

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
    children: getChildrenFor(model, flavour),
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
