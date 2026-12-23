import type { FeatureFlagService } from '@affine/core/modules/feature-flag';
import { WorkspaceImpl } from '@affine/core/modules/workspace/impls/workspace';
import { sourceScopedBlobUrl } from '@affine/nbstore/cloud';
import { parseBlock } from '@affine/reader';
import {
  defaultImageProxyMiddleware,
  embedSyncedDocMiddleware,
  MarkdownAdapter,
  pasteMiddleware,
  PlainTextAdapter,
  titleMiddleware,
} from '@blocksuite/affine/shared/adapters';
import {
  BlockStdScope,
  type EditorHost,
  type TextRangePoint,
  TextSelection,
} from '@blocksuite/affine/std';
import type {
  BlockModel,
  BlockSnapshot,
  DraftModel,
  Slice,
  SliceSnapshot,
  Store,
  TransformerMiddleware,
} from '@blocksuite/affine/store';
import { toDraftModel, Transformer } from '@blocksuite/affine/store';
import { Doc as YDoc } from 'yjs';

import { getStoreManager } from '../manager/store';
import { convertNestedMarkdown, hoistInvalidChildren } from './nested-markdown';
import {
  type BlockContent,
  type ShownBlock,
  toBlockContent,
  updateBlock,
} from './update-block';

type YBlocks = Parameters<typeof parseBlock>[2];
type ParsedBlock = NonNullable<ReturnType<typeof parseBlock>>;

interface MarkdownWorkspace {
  collection: WorkspaceImpl;
  std: BlockStdScope;
}

let markdownWorkspace: MarkdownWorkspace | null = null;

const getMarkdownWorkspace = (
  featureFlagService?: FeatureFlagService
): MarkdownWorkspace => {
  if (markdownWorkspace) {
    return markdownWorkspace;
  }

  const collection = new WorkspaceImpl({
    rootDoc: new YDoc({ guid: 'markdownToDoc' }),
    featureFlagService: featureFlagService,
  });
  collection.meta.initialize();

  const mockDoc = collection.createDoc('mock-id');
  const std = new BlockStdScope({
    store: mockDoc.getStore(),
    extensions: getStoreManager().config.init().value.get('store'),
  });

  markdownWorkspace = {
    collection,
    std,
  };

  return markdownWorkspace;
};

const updateSnapshotText = (
  point: TextRangePoint,
  snapshot: BlockSnapshot,
  model: DraftModel
) => {
  const { index, length } = point;
  if (!snapshot.props.text || length === 0) {
    return;
  }
  (snapshot.props.text as Record<string, unknown>).delta =
    model.text?.sliceToDelta(index, length + index);
};

function processSnapshot(
  snapshot: BlockSnapshot,
  text: TextSelection,
  host: EditorHost
) {
  const model = host.store.getModelById(snapshot.id);
  if (!model) {
    return;
  }

  const modelId = model.id;
  if (text.from.blockId === modelId) {
    updateSnapshotText(text.from, snapshot, toDraftModel(model));
  }
  if (text.to && text.to.blockId === modelId) {
    updateSnapshotText(text.to, snapshot, toDraftModel(model));
  }

  // If the snapshot has children, handle them recursively
  snapshot.children.forEach(childSnapshot =>
    processSnapshot(childSnapshot, text, host)
  );
}

/**
 * Processes the text in the given snapshot if there is a text selection.
 * Only the selected portion of the snapshot will be processed.
 */
function processTextInSnapshot(snapshot: SliceSnapshot, host: EditorHost) {
  const { content } = snapshot;
  const text = host.selection.find(TextSelection);
  if (!content.length || !text) return;

  content.forEach(snapshot => processSnapshot(snapshot, text, host));
}

export async function getContentFromSlice(
  host: EditorHost,
  slice: Slice,
  type: 'markdown' | 'plain-text' = 'markdown'
) {
  const transformer = host.std.store.getTransformer([
    titleMiddleware(host.std.store.workspace.meta.docMetas),
    embedSyncedDocMiddleware('content'),
  ]);
  const snapshot = transformer.sliceToSnapshot(slice);
  if (!snapshot) {
    return '';
  }
  processTextInSnapshot(snapshot, host);
  const adapter =
    type === 'markdown'
      ? new MarkdownAdapter(transformer, host.std.store.provider)
      : new PlainTextAdapter(transformer, host.std.store.provider);
  const content = await adapter.fromSliceSnapshot({
    snapshot,
    assets: transformer.assetsManager,
  });
  return content.file;
}

export const markdownToSnapshot = async (
  markdown: string,
  store: Store,
  host?: EditorHost
) => {
  const middlewares = host
    ? [defaultImageProxyMiddleware, pasteMiddleware(host.std)]
    : [defaultImageProxyMiddleware];
  const transformer = store.getTransformer(middlewares);
  const markdownAdapter = new MarkdownAdapter(transformer, store.provider);
  const payload = {
    file: markdown,
    assets: transformer.assetsManager,
    workspaceId: store.workspace.id,
    pageId: store.id,
  };

  const snapshot = await markdownAdapter.toSliceSnapshot(payload);

  return {
    snapshot,
    transformer,
  };
};

/** How `parsePageDoc` has to write a document as Markdown. */
export const getMarkdownParserContext = (doc: Store) => ({
  doc: doc.spaceDoc,
  workspaceId: doc.workspace.id,
  buildBlobUrl: (blobId: string) =>
    sourceScopedBlobUrl(doc.workspace.id, blobId, {
      type: 'currentDoc',
      workspaceId: doc.workspace.id,
      docId: doc.id,
    }),
  buildDocUrl: (docId: string) => `/workspace/${doc.workspace.id}/${docId}`,
});

/** Convert Markdown in which nested blocks are indented by four spaces. */
async function nestedMarkdownToSnapshots(
  markdown: string,
  doc: Store,
  host?: EditorHost,
  continuations?: ReadonlySet<string>
) {
  let transformer: Transformer | undefined;
  const snapshots = await convertNestedMarkdown(
    markdown,
    async text => {
      const result = await markdownToSnapshot(text, doc, host);
      transformer ??= result.transformer;
      return result.snapshot?.content.flatMap(x => x.children) ?? [];
    },
    continuations
  );
  return {
    snapshots: hoistInvalidChildren(snapshots, doc.schema),
    transformer: transformer ?? doc.getTransformer(),
  };
}

/**
 * Insert Markdown as new blocks. With an `id`, it is the content of one block as
 * the AI writes it for an edit, and the block gets that ID.
 */
export async function insertFromMarkdown(
  host: EditorHost | undefined,
  markdown: string,
  doc: Store,
  parent?: string,
  index?: number,
  id?: string
) {
  let snapshots: BlockSnapshot[];
  let transformer: Transformer;
  if (id) {
    ({ snapshots, transformer } = await nestedMarkdownToSnapshots(
      markdown,
      doc,
      host
    ));
  } else {
    const result = await markdownToSnapshot(markdown, doc, host);
    snapshots = result.snapshot?.content.flatMap(x => x.children) ?? [];
    transformer = result.transformer;
  }

  const models: BlockModel[] = [];
  for (let i = 0; i < snapshots.length; i++) {
    const blockSnapshot = snapshots[i];
    if (snapshots.length === 1 && id) {
      blockSnapshot.id = id;
    }
    const model = await transformer.snapshotToBlock(
      blockSnapshot,
      doc,
      parent,
      (index ?? 0) + i
    );
    if (model) {
      models.push(model);
    }
  }

  return models;
}

/** The blocks that the Markdown of block `id` shows, itself first. */
async function getShownBlocks(
  host: EditorHost | undefined,
  doc: Store,
  id: string
) {
  const context = getMarkdownParserContext(doc);
  const yBlocks = doc.spaceDoc.getMap('blocks') as YBlocks;
  const parse = (blockId: string) =>
    parseBlock(context, yBlocks.get(blockId), yBlocks);
  const continuations = new Set<string>();
  const top = id;

  const read = async (
    { id, flavour, content, children }: ParsedBlock,
    kept: boolean
  ): Promise<ShownBlock[]> => {
    const model = doc.getModelById(id);
    if (!model) return [];
    const nested: ShownBlock[] = [];
    // Only an empty line is as good as not there.
    const inside = kept || (!content.trim() && flavour !== 'affine:paragraph');
    for (const child of children) {
      nested.push(...(await read(child, inside)));
    }
    if (!content.trim() && id !== top) return nested;

    let snapshots: BlockSnapshot[];
    if (!content.trim()) {
      const props = { text: { delta: [] } };
      snapshots = [{ type: 'block', id, flavour, props, children: [] }];
    } else if (flavour === 'affine:image' || flavour === 'affine:attachment') {
      // Converting the Markdown would load the file.
      const { sourceId } = model.props as { sourceId?: string };
      const type = 'affine:image';
      snapshots = [
        { type: 'block', id, flavour: type, props: { sourceId }, children: [] },
      ];
    } else {
      const own = new Set<string>();
      if (flavour === 'affine:list') {
        const [, ...more] = content.split('\n').map(line => line.trim());
        more.forEach(line => own.add(line));
      }
      own.forEach(line => continuations.add(line));
      ({ snapshots } = await nestedMarkdownToSnapshots(
        id === top ? content.trim() : content,
        doc,
        host,
        own
      ));
    }
    if (!snapshots.length) return nested;
    return snapshots.map((snapshot, i) => ({
      model,
      snapshot,
      children: i === snapshots.length - 1 ? nested : [],
      kept,
    }));
  };

  const block = parse(id);
  const shown = block ? await read(block, false) : [];
  // The text of a block that the Markdown does not name, such as a callout,
  // looks like a part of the block before it.
  const model = doc.getModelById(id);
  for (const { id } of model ? doc.getNexts(model) : []) {
    const next = parse(id);
    if (next?.content) break;
    if (next) shown.push(...(await read(next, true)));
  }
  return { shown, continuations };
}

/**
 * Replace block `id` with an edited version of its Markdown. Returns the IDs of
 * the blocks that now hold it, in order. The block itself has a new ID if its
 * type changed.
 */
export async function replaceFromMarkdown(
  host: EditorHost | undefined,
  markdown: string,
  doc: Store,
  id: string
): Promise<string[]> {
  const { shown, continuations } = await getShownBlocks(host, doc, id);
  const { snapshots, transformer } = await nestedMarkdownToSnapshots(
    markdown,
    doc,
    host,
    continuations
  );
  const [block] = shown;
  const [first, ...rest] = snapshots;
  if (
    first?.flavour === 'affine:paragraph' &&
    block?.model.id === id &&
    block.children.length &&
    snapshots.every(({ children }) => !children.length)
  ) {
    // Standard Markdown cannot indent the paragraphs nested in a paragraph.
    const end = rest.findIndex(
      ({ flavour }) => !doc.schema.isValid(flavour, first.flavour)
    );
    first.children.push(...rest.splice(0, end < 0 ? rest.length : end));
  }
  const contents: BlockContent[] = [];
  for (const snapshot of first ? [first, ...rest] : []) {
    contents.push(await toBlockContent(transformer, snapshot));
  }

  // Someone may have deleted blocks in the meantime.
  const model = doc.getModelById(id);
  if (!model) return [];
  if (!contents.length) {
    model.text?.clear();
    return [id];
  }
  const isPresent = ({ model }: ShownBlock) => doc.hasBlock(model.id);
  const present = (blocks: ShownBlock[]): ShownBlock[] =>
    blocks
      .filter(isPresent)
      .map(block => ({ ...block, children: present(block.children) }));
  return updateBlock(model, present(shown), contents);
}

export async function markDownToDoc(
  answer: string,
  middlewares?: TransformerMiddleware[],
  affineFeatureFlagService?: FeatureFlagService
) {
  const { collection, std } = getMarkdownWorkspace(affineFeatureFlagService);

  const transformer = new Transformer({
    schema: std.store.schema,
    blobCRUD: collection.blobSync,
    docCRUD: {
      create: (id: string) => collection.createDoc(id).getStore({ id }),
      get: (id: string) => collection.getDoc(id)?.getStore({ id }) ?? null,
      delete: (id: string) => collection.removeDoc(id),
    },
    middlewares,
  });
  const mdAdapter = new MarkdownAdapter(transformer, std.store.provider);
  const doc = await mdAdapter.toDoc({
    file: answer,
    assets: transformer.assetsManager,
  });
  if (!doc) {
    console.error('Failed to convert markdown to doc');
  }
  return doc as Store;
}
