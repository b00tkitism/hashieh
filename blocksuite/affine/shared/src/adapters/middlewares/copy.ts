import type { RootBlockModel } from '@blocksuite/affine-model';
import {
  type BlockStdScope,
  type EditorHost,
  type TextRangePoint,
  TextSelection,
} from '@blocksuite/std';
import {
  type BlockSnapshot,
  type DraftModel,
  isPluginFlavour,
  type TransformerMiddleware,
  type TransformerSlots,
} from '@blocksuite/store';

const isRootDraftModel = (
  model: DraftModel
): model is DraftModel<RootBlockModel> => model.flavour === 'affine:root';

const handlePoint = (
  point: TextRangePoint,
  snapshot: BlockSnapshot,
  model: DraftModel
) => {
  const { index, length } = point;
  if (isRootDraftModel(model)) {
    if (length === 0) return;
    (snapshot.props.title as Record<string, unknown>).delta =
      model.props.title.sliceToDelta(index, length + index);
    return;
  }

  if (!snapshot.props.text || length === 0) {
    return;
  }
  (snapshot.props.text as Record<string, unknown>).delta =
    model.text?.sliceToDelta(index, length + index);
};

const sliceText = (slots: TransformerSlots, std: EditorHost['std']) => {
  const afterExportSubscription = slots.afterExport.subscribe(payload => {
    if (payload.type === 'slice') {
      const text = std.selection.find(TextSelection);
      const { content } = payload.snapshot;
      const [block] = content;
      const { from, to } = text ?? {};
      const line = from && std.store.getBlock(from.blockId)?.model.text;
      // A few words of a line are text. They do not take its metadata along.
      if (
        !to &&
        content.length === 1 &&
        block.id === from?.blockId &&
        line &&
        from.length < line.length
      ) {
        delete block.pluginData;
      }
      // The user selected text inside a plugin block, not the block. A paste
      // must not create a second block that holds a part of the text.
      if (
        text &&
        !text.to &&
        content.length === 1 &&
        block.id === text.from.blockId &&
        block.props.text &&
        isPluginFlavour(block.flavour)
      ) {
        content[0] = {
          type: 'block',
          id: block.id,
          flavour: 'affine:paragraph',
          props: { type: 'text', text: block.props.text },
          children: [],
        };
      }
      return;
    }
    if (payload.type === 'block') {
      const snapshot = payload.snapshot;

      const model = payload.model;
      const text = std.selection.find(TextSelection);
      if (text && text.from.blockId === model.id) {
        handlePoint(text.from, snapshot, model);
        return;
      }
      if (text && text.to && text.to.blockId === model.id) {
        handlePoint(text.to, snapshot, model);
        return;
      }
    }
  });

  return () => {
    afterExportSubscription.unsubscribe();
  };
};

export const copyMiddleware = (std: BlockStdScope): TransformerMiddleware => {
  return ({ slots }) => {
    return sliceText(slots, std);
  };
};
