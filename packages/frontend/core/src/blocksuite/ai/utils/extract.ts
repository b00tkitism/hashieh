import { withDraftAbort } from '@affine/core/modules/ai-button/services/ai-draft-async';
import { WorkspaceImpl } from '@affine/core/modules/workspace/impls/workspace';
import { getSurfaceBlock } from '@blocksuite/affine/blocks/surface';
import {
  DatabaseBlockModel,
  EmbedLinkedDocModel,
  EmbedSyncedDocModel,
  ImageBlockModel,
  NoteBlockModel,
  NoteDisplayMode,
} from '@blocksuite/affine/model';
import {
  embedSyncedDocMiddleware,
  MarkdownAdapter,
  titleMiddleware,
} from '@blocksuite/affine/shared/adapters';
import { DocModeProvider } from '@blocksuite/affine/shared/services';
import {
  getBlockProps,
  isInsideEdgelessEditor,
  matchModels,
} from '@blocksuite/affine/shared/utils';
import { BlockStdScope, type EditorHost } from '@blocksuite/affine/std';
import {
  GfxControllerIdentifier,
  GfxPrimitiveElementModel,
} from '@blocksuite/affine/std/gfx';
import type { BlockModel, DocSnapshot, Store } from '@blocksuite/affine/store';
import { Slice, toDraftModel } from '@blocksuite/affine/store';
import { getElementProps } from '@blocksuite/affine-block-root';
import { Doc as YDoc } from 'yjs';

import { getStoreManager } from '../../manager/store';
import type { ChatContextValue } from '../components/ai-chat-content';
import { isAttachment } from './attachment';
import { isImage } from './image';
import {
  elementsToCanvas,
  getSelectedAttachments,
  getSelectedImagesAsBlobs,
  getSelectedModels,
  getSelectedTextContent,
} from './selection-utils';

export async function extractSelectedContent(
  host: EditorHost,
  signal?: AbortSignal
): Promise<Partial<ChatContextValue> | null> {
  signal?.throwIfAborted();
  const store = host.store;
  const std = host.std;
  const document = store.spaceDoc;
  const docId = store.id;
  const workspace = store.workspace;
  const workspaceId = workspace.id;
  const mode = std.get(DocModeProvider).getEditorMode() || 'page';
  const controller = new AbortController();
  const operationSignal = signal
    ? AbortSignal.any([signal, controller.signal])
    : controller.signal;
  // Everyone may go on typing. What was selected is copied at the start.
  const invalidate = () =>
    controller.abort(
      new DOMException('The editor of the AI selection is gone', 'AbortError')
    );
  const isCurrent = () =>
    host.isConnected !== false &&
    host.store === store &&
    host.std === std &&
    store.id === docId &&
    store.workspace === workspace &&
    workspace.id === workspaceId &&
    !document.isDestroyed;
  if (!isCurrent()) invalidate();
  operationSignal.throwIfAborted();
  document.on('destroy', invalidate);
  try {
    const result = await withDraftAbort(
      mode === 'edgeless'
        ? extractEdgelessSelected(host, operationSignal)
        : extractPageSelected(host),
      operationSignal
    );
    if (!isCurrent()) invalidate();
    operationSignal.throwIfAborted();
    return result;
  } finally {
    document.off('destroy', invalidate);
    controller.abort();
  }
}

async function extractEdgelessSelected(
  host: EditorHost,
  signal: AbortSignal
): Promise<Partial<ChatContextValue> | null> {
  if (!isInsideEdgelessEditor(host)) return null;
  const gfx = host.std.get(GfxControllerIdentifier);
  const selectedElements = [...gfx.selection.selectedElements];
  if (!selectedElements.length) return null;

  let snapshot: DocSnapshot | null = null;
  const attachments: ChatContextValue['attachments'] = [];
  const imageSources: string[] = [];
  const docs: ChatContextValue['docs'] = [];

  const store = host.store;
  const transformer = store.getTransformer();
  const markdownAdapter = new MarkdownAdapter(transformer, host.store.provider);
  const collection = new WorkspaceImpl({
    id: 'AI_EXTRACT',
    rootDoc: new YDoc({ guid: 'AI_EXTRACT' }),
  });
  let needSnapshot = false;
  let needMarkdown = false;
  try {
    collection.meta.initialize();
    const fragmentDoc = collection.createDoc();
    const fragment = fragmentDoc.getStore();
    fragmentDoc.load();

    const rootId = fragment.addBlock('affine:page');
    fragment.addBlock('affine:surface', {}, rootId);
    const noteId = fragment.addBlock('affine:note', {}, rootId);
    const surface = getSurfaceBlock(fragment);
    if (!surface) {
      throw new Error('Failed to get surface block');
    }

    for (const element of selectedElements) {
      if (element instanceof NoteBlockModel) {
        needMarkdown = true;
        for (const child of element.children) {
          const props = getBlockProps(child);
          fragment.addBlock(child.flavour, props, noteId);
        }
      } else if (isAttachment(element)) {
        const { name, sourceId } = element.props;
        if (name && sourceId) {
          attachments.push({ name, sourceId });
        }
      } else if (isImage(element)) {
        const { sourceId } = element.props;
        if (sourceId) {
          imageSources.push(sourceId);
        }
      } else if (element instanceof GfxPrimitiveElementModel) {
        needSnapshot = true;
        const props = getElementProps(element, new Map());
        surface.addElement(props);
      } else if (
        element instanceof EmbedSyncedDocModel ||
        element instanceof EmbedLinkedDocModel
      ) {
        const docId = element.props.pageId;
        docs.push(docId);
      }
    }

    if (needSnapshot) {
      snapshot = transformer.docToSnapshot(fragment) ?? null;
    }
    const [content, images, canvas] = await withDraftAbort(
      Promise.all([
        needMarkdown ? markdownAdapter.fromDoc(fragment) : undefined,
        Promise.all(
          imageSources.map(async sourceId => {
            signal.throwIfAborted();
            const blob = await withDraftAbort(
              store.blobSync.get(sourceId),
              signal
            );
            return blob
              ? new File([blob], sourceId, { type: blob.type })
              : null;
          })
        ),
        elementsToCanvas(host, selectedElements),
      ]),
      signal
    );
    const blob =
      canvas &&
      (await withDraftAbort(
        new Promise<Blob | null>(resolve => canvas.toBlob(resolve)),
        signal
      ));
    return {
      images: [
        ...(blob
          ? [new File([blob], 'selected.png', { type: blob.type })]
          : []),
        ...images.filter((image): image is File => !!image),
      ],
      snapshot: snapshot ? JSON.stringify(snapshot) : null,
      combinedElementsMarkdown: content?.file || null,
      attachments,
      docs,
    };
  } finally {
    collection.dispose();
  }
}

/** The words of the selection, for a question that has to be stored now. */
export function getSelectedWords(host: EditorHost): string {
  const mode = host.std.get(DocModeProvider).getEditorMode() || 'page';
  if (mode === 'edgeless') {
    const { selection } = host.std.get(GfxControllerIdentifier);
    return selection.selectedElements
      .map(element => ('text' in element ? String(element.text ?? '') : ''))
      .filter(Boolean)
      .join('\n');
  }
  return (getSelectedModels(host) ?? [])
    .map(model => model.text?.toString() ?? '')
    .filter(Boolean)
    .join('\n');
}

async function extractPageSelected(
  host: EditorHost
): Promise<Partial<ChatContextValue> | null> {
  const [text, markdown, images, attachments] = await Promise.all([
    getSelectedTextContent(host, 'plain-text'),
    getSelectedTextContent(host, 'markdown'),
    getSelectedImagesAsBlobs(host),
    getSelectedAttachments(host),
  ]);
  const hasText = text.length > 0;
  const hasImages = images.length > 0;

  if (hasText && !hasImages) {
    return {
      quote: text,
      markdown: markdown,
      attachments,
    };
  } else if (!hasText && hasImages && images.length === 1) {
    return {
      attachments,
      images,
    };
  } else {
    return {
      quote: text,
      markdown: markdown.trim(),
      images,
      attachments,
    };
  }
}

export async function extractMarkdownFromDoc(doc: Store): Promise<string> {
  const std = new BlockStdScope({
    store: doc,
    extensions: getStoreManager().config.init().value.get('store'),
  });
  const transformer = await getTransformer(doc);
  const adapter = new MarkdownAdapter(transformer, std.provider);
  const blockModels = getNoteBlockModels(doc);
  const textModels = blockModels.filter(
    model => !matchModels(model, [ImageBlockModel, DatabaseBlockModel])
  );
  const drafts = textModels.map(toDraftModel);
  const slice = Slice.fromModels(doc, drafts);

  const snapshot = transformer.sliceToSnapshot(slice);
  if (!snapshot) {
    throw new Error('Failed to extract markdown, snapshot is undefined');
  }
  const content = await adapter.fromSliceSnapshot({
    snapshot,
    assets: transformer.assetsManager,
  });
  return content.file;
}

function getNoteBlockModels(doc: Store) {
  const notes = doc
    .getBlocksByFlavour('affine:note')
    .filter(
      note =>
        (note.model as NoteBlockModel).props.displayMode !==
        NoteDisplayMode.EdgelessOnly
    )
    .map(note => note.model as NoteBlockModel);
  const blockModels = notes.reduce((acc, note) => {
    acc.push(...note.children);
    return acc;
  }, [] as BlockModel[]);
  return blockModels;
}

async function getTransformer(doc: Store) {
  return doc.getTransformer([
    titleMiddleware(doc.workspace.meta.docMetas),
    embedSyncedDocMiddleware('content'),
  ]);
}
