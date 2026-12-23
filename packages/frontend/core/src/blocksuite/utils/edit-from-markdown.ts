import { sourceScopedBlobUrl } from '@affine/nbstore/cloud';
import { parseBlock } from '@affine/reader';
import type { EditorHost } from '@blocksuite/affine/std';
import type {
  BlockSnapshot,
  Store,
  TransformerMiddleware,
} from '@blocksuite/affine/store';

import {
  type BlockSource,
  escapeCells,
  hideUnchangedBlocks,
  MediaBlocks,
  type Placeholders,
  replacePlaceholders,
} from './block-markdown';
import { markdownToSnapshot } from './markdown-utils';
import { convertNestedMarkdown, hoistInvalidChildren } from './nested-markdown';
import {
  type BlockContent,
  insertBlocks,
  mergeParts,
  type MovedBlocks,
  removeBlock,
  type ShownBlock,
  toBlockContent,
  updateBlock,
} from './update-block';

type YBlocks = Parameters<typeof parseBlock>[2];
type ParsedBlock = NonNullable<ReturnType<typeof parseBlock>>;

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

/** Converts the Markdown that `parsePageDoc` writes, and edits of it. */
class PageMarkdown {
  private readonly _context: ReturnType<typeof getMarkdownParserContext>;

  private readonly _media: MediaBlocks;

  /** The lines that are known to continue the list item above them. */
  private readonly _continuations = new Set<string>();

  /** The rows of the tables in the edited block. */
  private readonly _rows: string[][] = [];

  constructor(
    private readonly _doc: Store,
    private readonly _host?: EditorHost
  ) {
    this._context = getMarkdownParserContext(_doc);
    this._media = new MediaBlocks(
      _doc.getAllModels(),
      id => this._parse(id)?.content
    );
  }

  private _parse(id: string) {
    const blocks = this._doc.spaceDoc.getMap('blocks') as YBlocks;
    return parseBlock(this._context, blocks.get(id), blocks);
  }

  // The addresses in this Markdown are not complete, so nothing can load them.
  private readonly _knowAddresses: TransformerMiddleware = ({
    adapterConfigs,
    assetsManager,
  }) => {
    adapterConfigs.set(
      'docLinkBaseUrl',
      this._context.buildDocUrl('').replace(/\/$/, '')
    );
    const files = assetsManager.getPathBlobIdMap();
    this._media.fileIds.forEach(id => {
      files.set(id, id);
      files.set(decodeURIComponent(this._context.buildBlobUrl(id)), id);
    });
  };

  /** Convert Markdown in which nested blocks are indented by four spaces. */
  async convert(
    markdown: string,
    sources: BlockSource[] = [],
    continuations: ReadonlySet<string> = this._continuations
  ): Promise<BlockSnapshot[]> {
    const escaped = escapeCells(markdown, this._rows);
    const attempt = async (hide: (blocks: Placeholders) => string) => {
      const blocks: Placeholders = new Map();
      const snapshots = await convertNestedMarkdown(
        hide(blocks),
        async text => {
          const { snapshot } = await markdownToSnapshot(
            text,
            this._doc,
            this._host,
            [this._knowAddresses]
          );
          return snapshot?.content.flatMap(x => x.children) ?? [];
        },
        continuations
      );
      return replacePlaceholders(this._media.complete(snapshots), blocks);
    };
    const snapshots =
      (await attempt(blocks =>
        this._media.hide(hideUnchangedBlocks(escaped, sources, blocks), blocks)
      )) ??
      (await attempt(blocks => this._media.hide(escaped, blocks))) ??
      (await attempt(() => escaped)) ??
      [];
    return hoistInvalidChildren(snapshots, this._doc.schema);
  }

  /** The blocks that the Markdown of block `id` shows, itself first. */
  async getShownBlocks(id: string) {
    const doc = this._doc;
    const sources: BlockSource[] = [];
    const read = async (
      { id: blockId, flavour, content, children, ...rest }: ParsedBlock,
      kept: boolean,
      padding: string
    ): Promise<ShownBlock[]> => {
      const model = doc.getModelById(blockId);
      if (!model) return [];
      const isBlank = !content.trim();
      let snapshots: BlockSnapshot[] = [];
      if (!isBlank) {
        const own = new Set<string>();
        if (flavour === 'affine:list') {
          const [, ...more] = content.split('\n').map(line => line.trim());
          more.forEach(line => own.add(line));
        }
        own.forEach(line => this._continuations.add(line));
        if (flavour === 'affine:table') {
          const { rows = [] } = rest as { rows?: unknown[][] };
          this._rows.push(...rows.map(row => row.map(String)));
        }
        const isTop = blockId === id;
        const markdown = isTop ? content.trim() : content;
        snapshots = (await this.convert(markdown, [], own)).map(
          (snapshot, i) => ({ ...snapshot, id: `${blockId}#${i}` })
        );
        const lines = content
          .split('\n')
          .map(line => (padding + line).trimEnd());
        while (!lines[0]) lines.shift();
        while (!lines.at(-1)) lines.pop();
        if (isTop) lines[0] = lines[0].trimStart();
        if (snapshots.length) sources.push({ lines, padding, snapshots });
      } else if (blockId === id) {
        const props = { text: { delta: [] } };
        snapshots = [
          { type: 'block', id: blockId, flavour, props, children: [] },
        ];
      }

      const nested: ShownBlock[] = [];
      // Only an empty line is as good as not there.
      const inside = kept || (isBlank && flavour !== 'affine:paragraph');
      for (const child of children) {
        const parts = await read(
          child,
          inside,
          content ? padding + '    ' : padding
        );
        // What is nested in an empty line looks nested in the line above it.
        const isInAbove = !!child.content && !child.content.trim();
        const home = (isInAbove && nested.at(-1)?.children) || nested;
        home.push(...parts);
      }
      if (!snapshots.length) return nested;
      return snapshots.map((snapshot, i) => ({
        model,
        snapshot,
        children: i === snapshots.length - 1 ? nested : [],
        kept,
      }));
    };

    const block = this._parse(id);
    const shown = block ? await read(block, false, '') : [];
    // The text of a block that the Markdown does not name, such as a callout,
    // looks like a part of the block before it.
    const model = doc.getModelById(id);
    for (const { id } of model ? doc.getNexts(model) : []) {
      const next = this._parse(id);
      if (next?.content) break;
      if (next) shown.push(...(await read(next, true, '')));
    }
    return { shown, sources };
  }

  async getContents(snapshots: BlockSnapshot[]) {
    // Files are stored by now, and this transformer has none to store.
    const transformer = this._doc.getTransformer();
    const contents: BlockContent[] = [];
    for (const snapshot of snapshots) {
      contents.push(await toBlockContent(transformer, snapshot));
    }
    return contents;
  }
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
  id: string,
  moved?: MovedBlocks
): Promise<string[]> {
  const page = new PageMarkdown(doc, host);
  const { shown, sources } = await page.getShownBlocks(id);
  const snapshots = await page.convert(markdown, sources);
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
  const contents = await page.getContents(first ? [first, ...rest] : []);

  // Someone may have deleted blocks in the meantime.
  const model = doc.getModelById(id);
  if (!model) return [];
  if (!contents.length) {
    model.text?.clear();
    return [id];
  }
  const present = (blocks: ShownBlock[]): ShownBlock[] =>
    blocks
      .filter(({ model }) => doc.hasBlock(model.id))
      .map(block => ({ ...block, children: present(block.children) }));
  return updateBlock(model, present(shown), contents, moved);
}

/**
 * Insert a block that an AI edit adds. Returns the IDs of the blocks that hold
 * its content. If it is only one, it gets ID `id`.
 */
export async function insertBlockFromMarkdown(
  markdown: string,
  doc: Store,
  parentId: string,
  index: number,
  id: string,
  moved?: MovedBlocks
): Promise<string[]> {
  const page = new PageMarkdown(doc);
  const contents = await page.getContents(await page.convert(markdown));
  const parent = doc.getModelById(parentId);
  if (!parent) return [];
  if (contents.length === 1 && !doc.hasBlock(id)) contents[0].props.id = id;
  return insertBlocks(parent, index, contents, moved);
}

/** Delete a block that an AI edit removes. */
export async function deleteFromMarkdown(
  doc: Store,
  id: string,
  moved?: MovedBlocks
) {
  if (!doc.hasBlock(id)) return;
  const { shown } = await new PageMarkdown(doc).getShownBlocks(id);
  const model = doc.getModelById(id);
  if (!model) return;
  const [block] = mergeParts(shown.filter(block => block.model === model));
  removeBlock(model, block, moved);
}
