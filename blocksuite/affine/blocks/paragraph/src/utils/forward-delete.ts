import {
  AttachmentBlockModel,
  BookmarkBlockModel,
  CalloutBlockModel,
  CodeBlockModel,
  DatabaseBlockModel,
  DividerBlockModel,
  ImageBlockModel,
  ListBlockModel,
  ParagraphBlockModel,
} from '@blocksuite/affine-model';
import { EMBED_BLOCK_MODEL_LIST } from '@blocksuite/affine-shared/consts';
import {
  getNextContentBlock,
  matchModels,
} from '@blocksuite/affine-shared/utils';
import {
  BlockSelection,
  type BlockStdScope,
  TextSelection,
} from '@blocksuite/std';
import { canKeepChildren, deleteJoinedBlock } from '@blocksuite/store';

export function forwardDelete(std: BlockStdScope) {
  const { store, host } = std;
  const text = std.selection.find(TextSelection);
  if (!text) return;
  const isCollapsed = text.isCollapsed();
  const model = store.getBlock(text.from.blockId)?.model;
  if (
    !model ||
    !matchModels(model, [ParagraphBlockModel]) ||
    matchModels(model.parent, [CalloutBlockModel])
  )
    return;
  const isEnd = isCollapsed && text.from.index === model.props.text.length;
  if (!isEnd) return;
  const parent = store.getParent(model);
  if (!parent) return;

  // The view around this text can show the lines below it. They come first then.
  const isFrame = model.children.some(child => child.isFrame);
  const nextSibling =
    isFrame && model.firstChild() ? null : store.getNext(model);
  const nextBlock = getNextContentBlock(host, model);

  // The text of such a block is a fallback that its view does not show.
  const card = [
    nextSibling && (store.getMirrored(nextSibling) ?? nextSibling),
    nextBlock,
  ].find(block => block?.schema.model.mirror);
  if (card) {
    std.selection.setGroup('note', [
      std.selection.create(BlockSelection, { blockId: card.id }),
    ]);
    return true;
  }

  if (
    matchModels(nextSibling, [
      AttachmentBlockModel,
      BookmarkBlockModel,
      DatabaseBlockModel,
      CodeBlockModel,
      ImageBlockModel,
      DividerBlockModel,
      ...EMBED_BLOCK_MODEL_LIST,
    ] as const)
  ) {
    std.selection.setGroup('note', [
      std.selection.create(BlockSelection, { blockId: nextSibling.id }),
    ]);
    return true;
  }

  if (matchModels(nextSibling, [ParagraphBlockModel, ListBlockModel])) {
    if (!canKeepChildren(nextSibling, model, parent)) return false;
    model.props.text.join(nextSibling.props.text);
    deleteJoinedBlock(nextSibling, model.id, { bringChildrenTo: parent });
    return true;
  }

  if (nextBlock?.text) {
    const nextBlockParent = store.getParent(nextBlock);
    if (
      !nextBlockParent ||
      !canKeepChildren(nextBlock, model, nextBlockParent)
    ) {
      return false;
    }
    model.props.text.join(nextBlock.text);
    deleteJoinedBlock(nextBlock, model.id, {
      bringChildrenTo: nextBlockParent,
    });
    return true;
  }

  if (nextBlock) {
    std.selection.setGroup('note', [
      std.selection.create(BlockSelection, { blockId: nextBlock.id }),
    ]);
  }
  return true;
}
