import { sourceScopedBlobUrl } from '@affine/nbstore/cloud';
import { parseBlock } from '@affine/reader';
import type { TableBlockModel } from '@blocksuite/affine/model';
import type { EditorHost } from '@blocksuite/affine/std';
import type {
  BlockModel,
  BlockSnapshot,
  Store,
  TransformerMiddleware,
} from '@blocksuite/affine/store';

import {
  escapeCells,
  MediaBlocks,
  type Placeholders,
  replacePlaceholders,
} from './block-markdown';
import { type BlockSource, hideKnownBlocks } from './known-blocks';
import { markdownToSnapshot } from './markdown-utils';
import { convertNestedMarkdown, hoistInvalidChildren } from './nested-markdown';
import {
  isAmbiguous,
  isAmbiguousCopy,
  type KnownText,
  TextConverter,
} from './text-lines';
import {
  type BlockContent,
  getTablePositions,
  insertBlocks,
  MovedBlocks,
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

/** The lines of a block, without blank ones around them. */
function getLines(content: string) {
  const lines = content.split('\n').map(line => line.trimEnd());
  while (lines.length && !lines[0]) lines.shift();
  while (lines.length && !lines.at(-1)) lines.pop();
  return lines;
}

function getKnownText(
  { flavour, props, text }: BlockModel,
  content: string
): KnownText | undefined {
  const lines = getLines(content);
  if (!text || !lines.length) return;
  const { type = '' } = props as { type?: string };
  switch (flavour) {
    case 'affine:code':
      return { lines, type: 'code' };
    case 'affine:list':
      return { lines, type: type as KnownText['type'] };
    case 'affine:paragraph':
      if (type === 'quote') return { lines, type };
      return { lines, type: /^h\d$/.test(type) ? 'heading' : 'text' };
    default:
      return;
  }
}

// Longer than this, and the page would not react to the user.
const BUSY = 50;

/** Let the browser do something else. Not slower if the page is hidden. */
const pause = () =>
  new Promise<void>(resolve => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });

/** Converts the Markdown that `parsePageDoc` writes, and edits of it. */
class PageMarkdown {
  private readonly _context: ReturnType<typeof getMarkdownParserContext>;

  private readonly _media: MediaBlocks;

  private readonly _texts = new TextConverter(markdown =>
    this._convert(markdown)
  );

  private _busySince = performance.now();

  /** The rows of the tables in the edited block. */
  private readonly _rows: string[][] = [];

  constructor(
    private readonly _doc: Store,
    private readonly _moved = new MovedBlocks(),
    private readonly _host?: EditorHost
  ) {
    this._context = getMarkdownParserContext(_doc);
    this._media = new MediaBlocks(
      _doc.getAllModels(),
      id => this._parse(id)?.content,
      _moved.media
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

  /** Convert Markdown without nested blocks. */
  private async _convert(markdown: string): Promise<BlockSnapshot[]> {
    if (performance.now() - this._busySince > BUSY) {
      await pause();
      this._busySince = performance.now();
    }
    const { snapshot } = await markdownToSnapshot(
      markdown,
      this._doc,
      this._host,
      [this._knowAddresses]
    );
    return snapshot?.content.flatMap(({ children }) => children) ?? [];
  }

  /** The texts that an edit can move here from another block. */
  private _getOtherTexts() {
    const { texts } = this._moved;
    this._doc.getAllModels().forEach(model => {
      if (!isAmbiguous(model.text?.toString() ?? '')) return;
      const text = getKnownText(model, this._parse(model.id)?.content ?? '');
      if (text && isAmbiguousCopy(text)) texts.set(model.id, text);
    });
    return [...texts.values()];
  }

  /** Convert Markdown in which nested blocks are indented by four spaces. */
  async convert(
    markdown: string,
    sources: BlockSource[] = [],
    others = this._getOtherTexts()
  ): Promise<BlockSnapshot[]> {
    const escaped = escapeCells(markdown, this._rows);
    const attempt = async (
      hide: (blocks: Placeholders) => string | Promise<string>
    ) => {
      const blocks: Placeholders = new Map();
      const snapshots = await convertNestedMarkdown(
        await hide(blocks),
        markdown => this._convert(markdown)
      );
      return replacePlaceholders(this._media.complete(snapshots), blocks);
    };
    const snapshots =
      (await attempt(async blocks =>
        this._media.hide(
          await hideKnownBlocks(escaped, sources, others, blocks, this._texts),
          blocks
        )
      )) ??
      (await attempt(blocks => this._media.hide(escaped, blocks))) ??
      (await attempt(() => escaped)) ??
      [];
    return hoistInvalidChildren(snapshots, this._doc.schema);
  }

  /** What the Markdown of a block shows, without nested blocks. */
  private async _getSource(
    model: BlockModel,
    content: string,
    padding: string
  ): Promise<BlockSource | undefined> {
    const lines = getLines(content).map(line => line && padding + line);
    const media = this._media.get(model.id);
    if (media) return { lines, padding, snapshot: media };

    const { flavour } = model;
    const { type } = model.props as { type?: string };
    const text = getKnownText(model, content);
    let snapshot: BlockSnapshot | undefined;
    if (!text || !isAmbiguous(model.text?.toString() ?? '')) {
      const converted = await this.convert(content.trimEnd(), [], []);
      [snapshot] = converted;
      const isExact =
        converted.length === 1 &&
        !snapshot.children.length &&
        snapshot.flavour === flavour &&
        snapshot.props.type === type;
      if (!text || isExact) return snapshot && { lines, padding, snapshot };
    }
    snapshot = (await this._texts.convert(text, text.lines)) ?? snapshot;
    return snapshot && { lines, padding, snapshot, text };
  }

  /** The blocks that the Markdown of block `id` shows, itself first. */
  async getShownBlocks(id: string) {
    const doc = this._doc;
    const sources: BlockSource[] = [];
    // Somebody can change a table before the edit is applied.
    const tables = new Map<string, ShownBlock['table']>();
    const readTables = ({ id, flavour, children }: ParsedBlock) => {
      const model = doc.getModelById(id);
      if (flavour === 'affine:table' && model) {
        tables.set(id, getTablePositions(model as TableBlockModel));
      }
      children.forEach(readTables);
    };
    const read = async (
      { id: blockId, flavour, content, children, ...rest }: ParsedBlock,
      kept: boolean,
      padding: string
    ): Promise<ShownBlock[]> => {
      const model = doc.getModelById(blockId);
      if (!model) return [];
      const isBlank = !content.trim();
      const isTop = blockId === id;
      let snapshot: BlockSnapshot | undefined;
      if (!isBlank) {
        if (flavour === 'affine:table') {
          const { rows = [] } = rest as { rows?: unknown[][] };
          this._rows.push(...rows.map(row => row.map(String)));
        }
        const markdown = isTop ? content.trim() : content;
        const source = await this._getSource(model, markdown, padding);
        if (source) {
          snapshot = source.snapshot = {
            ...source.snapshot,
            id: `${blockId}#`,
          };
          sources.push(source);
        }
      } else if (isTop) {
        const props = { text: { delta: [] } };
        snapshot = { type: 'block', id: blockId, flavour, props, children: [] };
      }

      const nested: ShownBlock[] = [];
      // Only an empty line is as good as not there.
      const inside = kept || (isBlank && flavour !== 'affine:paragraph');
      for (const child of children) {
        const blocks = await read(
          child,
          inside,
          content ? padding + '    ' : padding
        );
        // What is nested in an empty line looks nested in the line above it.
        const isInAbove = !!child.content && !child.content.trim();
        const home = (isInAbove && nested.at(-1)?.children) || nested;
        home.push(...blocks);
      }
      if (!snapshot) return nested;
      const table = tables.get(blockId);
      return [{ model, snapshot, children: nested, kept, table }];
    };

    const block = this._parse(id);
    if (block) readTables(block);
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
  const page = new PageMarkdown(doc, moved, host);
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
  const page = new PageMarkdown(doc, moved);
  const previous = doc.getModelById(parentId)?.children[index - 1];
  const contents = await page.getContents(await page.convert(markdown));
  const parent = doc.getModelById(parentId);
  if (!parent) return [];
  if (contents.length === 1 && !doc.hasBlock(id)) contents[0].props.id = id;
  // Someone may have added or deleted blocks above in the meantime.
  const above = previous ? parent.children.indexOf(previous) : -1;
  return insertBlocks(parent, above < 0 ? index : above + 1, contents, moved);
}

/** Delete a block that an AI edit removes. */
export async function deleteFromMarkdown(
  doc: Store,
  id: string,
  moved?: MovedBlocks
) {
  if (!doc.hasBlock(id)) return;
  const { shown } = await new PageMarkdown(doc, moved).getShownBlocks(id);
  const model = doc.getModelById(id);
  if (!model) return;
  const block = shown.find(block => block.model === model);
  removeBlock(model, block, moved);
}
