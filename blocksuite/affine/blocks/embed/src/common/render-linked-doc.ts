import { getSurfaceBlock } from '@blocksuite/affine-block-surface';
import {
  type DocMode,
  ListBlockModel,
  NoteBlockModel,
  NoteDisplayMode,
  ParagraphBlockModel,
} from '@blocksuite/affine-model';
import { REFERENCE_NODE } from '@blocksuite/affine-shared/consts';
import { NotificationProvider } from '@blocksuite/affine-shared/services';
import type { AffineTextAttributes } from '@blocksuite/affine-shared/types';
import { matchModels } from '@blocksuite/affine-shared/utils';
import type { BlockStdScope } from '@blocksuite/std';
import {
  type BlockModel,
  type BlockSnapshot,
  type DeltaInsert,
  type DraftModel,
  Slice,
  type Store,
  Text,
} from '@blocksuite/store';

// Throttle delay for block updates to reduce unnecessary re-renders
// - Prevents rapid-fire updates when multiple blocks are updated in quick succession
// - Ensures UI remains responsive while maintaining performance
// - Small enough to feel instant to users, large enough to batch updates effectively
export const RENDER_CARD_THROTTLE_MS = 60;

function filterTextModel(model: BlockModel) {
  if (matchModels(model, [ParagraphBlockModel, ListBlockModel])) {
    return !!model.text?.toString().length;
  }
  return false;
}

export function getNotesFromDoc(doc: Store) {
  const notes = doc.root?.children.filter(
    child =>
      matchModels(child, [NoteBlockModel]) &&
      child.props.displayMode !== NoteDisplayMode.EdgelessOnly
  );

  if (!notes || !notes.length) {
    return null;
  }

  return notes;
}

export function isEmptyDoc(doc: Store | null, mode: DocMode) {
  if (!doc) {
    return true;
  }

  if (mode === 'page') {
    const notes = getNotesFromDoc(doc);
    if (!notes || !notes.length) {
      return true;
    }
    return notes.every(note => isEmptyNote(note));
  } else {
    const surface = getSurfaceBlock(doc);
    if (surface?.elementModels.length || doc.blockSize > 2) {
      return false;
    }
    return true;
  }
}

export function isEmptyNote(note: BlockModel) {
  return note.children.every(block => {
    return (
      block.flavour === 'affine:paragraph' &&
      (!block.text || block.text.length === 0)
    );
  });
}

/**
 * Gets the document content with a max length.
 */
export function getDocContentWithMaxLength(doc: Store, maxlength = 500) {
  const notes = getNotesFromDoc(doc);
  if (!notes) return;

  const noteChildren = notes.flatMap(note =>
    note.children.filter(model => filterTextModel(model))
  );
  if (!noteChildren.length) return;

  let count = 0;
  let reached = false;
  const texts = [];

  for (const model of noteChildren) {
    let t = model.text?.toString();
    if (t?.length) {
      const c: number = count + Math.max(0, texts.length - 1);

      if (t.length + c > maxlength) {
        t = t.substring(0, maxlength - c);
        reached = true;
      }

      texts.push(t);
      count += t.length;

      if (reached) {
        break;
      }
    }
  }

  return texts.join('\n');
}

export function getTitleFromSelectedModels(selectedModels: DraftModel[]) {
  const firstBlock = selectedModels[0];
  const isParagraph = (
    model: DraftModel
  ): model is DraftModel<ParagraphBlockModel> =>
    model.flavour === 'affine:paragraph';
  if (isParagraph(firstBlock) && firstBlock.props.type.startsWith('h')) {
    return firstBlock.props.text.toString();
  }
  return undefined;
}

export function promptDocTitle(std: BlockStdScope, autofill?: string) {
  const notification = std.getOptional(NotificationProvider);
  if (!notification) return Promise.resolve(undefined);

  return notification.prompt({
    title: 'Create linked doc',
    message: 'Enter a title for the new doc.',
    placeholder: 'Untitled',
    autofill,
    confirmText: 'Confirm',
    cancelText: 'Cancel',
  });
}

export function notifyDocCreated(std: BlockStdScope) {
  std.getOptional(NotificationProvider)?.notifyWithUndoAction({
    title: 'Linked doc created',
    message: 'You can click undo to recovery block content',
    accent: 'info',
    duration: 10 * 1000,
  });
}

/**
 * Add a link to the new doc before the first block that moves there: a card,
 * or a line with the link in a container that takes only lines, such as a
 * callout. If a container takes neither, the link goes before the container.
 */
function addDocLink(doc: Store, model: BlockModel, pageId: string) {
  const card = 'affine:embed-linked-doc';
  const line = 'affine:paragraph';
  let before: BlockModel | null = doc.getAnchor(model);
  while (before) {
    const parent = doc.getParent(before);
    if (!parent || parent.role === 'root') return;
    if (doc.schema.isValid(card, parent.flavour)) {
      doc.addSiblingBlocks(before, [{ flavour: card, pageId }], 'before');
      return;
    }
    if (doc.schema.isValid(line, parent.flavour)) {
      const link: DeltaInsert<AffineTextAttributes> = {
        insert: REFERENCE_NODE,
        attributes: { reference: { type: 'LinkedPage', pageId } },
      };
      const text = new Text<AffineTextAttributes>([link]);
      doc.addSiblingBlocks(before, [{ flavour: line, text }], 'before');
      return;
    }
    before = parent;
  }
}

export async function convertSelectedBlocksToLinkedDoc(
  std: BlockStdScope,
  doc: Store,
  selectedModels: DraftModel[] | Promise<DraftModel[]>,
  docTitle?: string
) {
  const { schema } = doc;
  // What fits neither in the new note nor in a line of it stays where it is.
  const models = (await selectedModels).filter(
    ({ flavour }) =>
      schema.isUnknown(flavour) ||
      schema.isValid(flavour, 'affine:note') ||
      schema.findLine(flavour, 'affine:note')
  );
  const slice = std.clipboard.sliceToSnapshot(Slice.fromModels(doc, models));
  if (!slice) {
    return;
  }
  const firstBlock = models[0];
  if (!firstBlock) {
    return;
  }
  // if title undefined, use the first heading block content as doc title
  const title = docTitle || getTitleFromSelectedModels(models);
  const linkedDoc = createLinkedDocFromSlice(std, doc, slice.content, title);
  // insert linked doc card
  addDocLink(doc, doc.getBlock(firstBlock.id)!.model, linkedDoc.id);
  // Delete what the new doc has. A line below that was not selected stays, for
  // example one below a card, whose draft comes in the line around it. Nested
  // blocks go first, so that none of them needs a new place, but one that shows
  // a part of its line goes with that line: it would take all lines in it along.
  const isShowingLine = ({ id, flavour }: DraftModel) =>
    !!schema.get(flavour)?.model.frames && !!doc.getMirror(id);
  const deleteDraft = ({ id, children }: DraftModel) => {
    children.filter(child => !isShowingLine(child)).forEach(deleteDraft);
    doc.deleteBlock(id, { deleteChildren: false });
  };
  doc.transact(() => models.forEach(deleteDraft));
  return linkedDoc;
}

export function createLinkedDocFromSlice(
  std: BlockStdScope,
  doc: Store,
  snapshots: BlockSnapshot[],
  docTitle?: string
) {
  const _doc = doc.workspace.createDoc();
  const linkedDoc = _doc.getStore();
  linkedDoc.load(() => {
    const rootId = linkedDoc.addBlock('affine:page', {
      title: new Text(docTitle),
    });
    linkedDoc.addBlock('affine:surface', {}, rootId);
    const noteId = linkedDoc.addBlock('affine:note', {}, rootId);
    // One after the other: a block with others in it takes longer to paste.
    const paste = async () => {
      for (const snapshot of snapshots) {
        await std.clipboard.pasteBlockSnapshot(snapshot, linkedDoc, noteId);
      }
    };
    paste().catch(console.error);
  });
  return linkedDoc;
}
