import { ListBlockModel } from '@blocksuite/affine-model';
import {
  getNextContentBlock,
  matchModels,
} from '@blocksuite/affine-shared/utils';
import { type BlockStdScope, TextSelection } from '@blocksuite/std';
import {
  canKeepChildren,
  deleteJoinedBlock,
  type Text,
} from '@blocksuite/store';

// When deleting at line end of a list block,
// check current block's children and siblings
/**
 * Example:
 - Line1  <-(cursor here)
   - Line2
     - Line3
     - Line4
   - Line5
     - Line6
 - Line7
   - Line8
 - Line9
 */
export function forwardDelete(std: BlockStdScope): true | undefined {
  const text = std.selection.find(TextSelection);
  if (!text) return;
  const isCollapsed = text.isCollapsed();
  const doc = std.store;
  const model = doc.getBlock(text.from.blockId)?.model;
  if (!model || !matchModels(model, [ListBlockModel])) return;
  const isEnd = isCollapsed && text.from.index === model.props.text.length;
  if (!isEnd) return;
  // Has children in list
  const firstChild = model.firstChild();
  if (firstChild) {
    model.props.text.join(firstChild.text as Text);
    const grandChildren = firstChild.children;
    if (grandChildren) {
      doc.moveBlocks(grandChildren, model);
      deleteJoinedBlock(firstChild, model.id);
      return true;
    }

    deleteJoinedBlock(firstChild, model.id);
    return true;
  }

  const parent = doc.getParent(model);
  // Has text sibling
  const nextSibling = doc.getNext(model);
  const nextText = nextSibling?.text;
  if (nextSibling && nextText) {
    if (!parent || !canKeepChildren(nextSibling, model, parent)) return;
    model.props.text.join(nextText);
    deleteJoinedBlock(nextSibling, model.id, { bringChildrenTo: parent });
    return true;
  }

  // Has next text block in other note block
  const nextBlock = getNextContentBlock(std.host, model);
  const nextBlockText = nextBlock?.text;
  if (nextBlock && nextBlockText) {
    const nextBlockParent = doc.getParent(nextBlock);
    if (
      !nextBlockParent ||
      !canKeepChildren(nextBlock, model, nextBlockParent)
    ) {
      return;
    }
    model.props.text.join(nextBlock.text as Text);
    deleteJoinedBlock(nextBlock, model.id, {
      bringChildrenTo: nextBlockParent,
    });
  }
  return true;
}
