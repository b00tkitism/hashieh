import type {
  BlockModel,
  BlockSnapshot,
  DeltaInsert,
} from '@blocksuite/affine/store';

import { getSimilarity, isBlankText } from './merge-text';
import { getEnd } from './nested-markdown';

export type Placeholders = Map<string, BlockSnapshot>;

/** Blocks without text that Markdown shows by an address or an ID. */
const MEDIA = new Set([
  'affine:image',
  'affine:attachment',
  'affine:bookmark',
  'affine:embed-youtube',
  'affine:embed-linked-doc',
  'affine:embed-synced-doc',
]);

/** Returns what stands in Markdown for blocks that need no conversion. */
export function addPlaceholder(blocks: Placeholders, snapshot: BlockSnapshot) {
  // It has to be one word that Markdown does not change.
  const name = `x${Math.random().toString(36).slice(2, 12)}x${blocks.size}x`;
  blocks.set(name, snapshot);
  return name;
}

/** Put the blocks back. Returns nothing if a placeholder got lost. */
export function replacePlaceholders(
  snapshots: BlockSnapshot[],
  blocks: Placeholders
): BlockSnapshot[] | undefined {
  let found = 0;
  const replace = (snapshot: BlockSnapshot): BlockSnapshot => {
    const children = snapshot.children.map(replace);
    const { delta = [] } = (snapshot.props.text ?? {}) as {
      delta?: { insert: string }[];
    };
    const block =
      delta.length === 1 ? blocks.get(delta[0].insert.trim()) : undefined;
    if (!block) return { ...snapshot, children };
    found++;
    return { ...block, children: [...block.children, ...children] };
  };
  const result = snapshots.map(replace);
  return found === blocks.size ? result : undefined;
}

const getAttribute = (html: string, name: string) =>
  html.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];

const getSize = (html: string, name: string) =>
  Number(getAttribute(html, name)) || undefined;

/** The ID at the end of the address of a file. */
function getFileId(address: string) {
  const id = address.split('?')[0].split('/').at(-1) ?? '';
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

/** Finds the media blocks of a document by what Markdown shows of them. */
export class MediaBlocks {
  private readonly _byId = new Map<string, BlockSnapshot>();

  constructor(
    models: BlockModel[],
    /** The Markdown of a block. */
    getMarkdown: (id: string) => string | undefined,
    /** Also has the blocks that the same AI answer deleted. */
    private readonly _byKey = new Map<string, BlockSnapshot>()
  ) {
    const present = new Set<string>();
    for (const { id, flavour, props } of models) {
      if (!MEDIA.has(flavour)) continue;
      // Whoever wrote the block and the comments on it do not belong to a copy.
      const own = Object.fromEntries(
        Object.entries(props).filter(
          ([key]) =>
            key !== 'comments' && !key.startsWith('meta:') && !key.endsWith('$')
        )
      );
      const { sourceId, videoId } = own as Record<string, string | undefined>;
      const key =
        flavour === 'affine:embed-youtube'
          ? `youtube:${videoId}`
          : (sourceId ?? getMarkdown(id)?.trim());
      const snapshot: BlockSnapshot = {
        type: 'block',
        id,
        flavour,
        props: JSON.parse(JSON.stringify(own)),
        children: [],
      };
      this._byId.set(id, snapshot);
      if (!key || present.has(key)) continue;
      present.add(key);
      this._byKey.set(key, snapshot);
    }
  }

  get(id: string) {
    return this._byId.get(id);
  }

  get fileIds() {
    return [...this._byKey.values()].flatMap(({ props }) =>
      props.sourceId ? [props.sourceId as string] : []
    );
  }

  /** Complete the pictures that a conversion found inside other text. */
  complete(snapshots: BlockSnapshot[]): BlockSnapshot[] {
    const isPicture = (block: BlockSnapshot | undefined) =>
      block?.flavour === 'affine:image' &&
      Object.keys(block.props).join() === 'sourceId';
    return snapshots.flatMap((snapshot, i) => {
      const { flavour, props, children } = snapshot;
      if (isPicture(snapshot)) {
        const known = this._byKey.get(props.sourceId as string);
        return [known ? { ...known, children } : snapshot];
      }
      // The line that held nothing but a picture.
      const { delta } = (props.text ?? {}) as { delta?: DeltaInsert[] };
      if (
        flavour === 'affine:paragraph' &&
        !children.length &&
        delta &&
        isBlankText(delta) &&
        isPicture(snapshots[i + 1])
      ) {
        return [];
      }
      return [{ ...snapshot, children: this.complete(children) }];
    });
  }

  /** The block that a piece of Markdown shows. */
  private _find(markdown: string): BlockSnapshot | undefined {
    const known = this._byKey.get(markdown);
    if (known) return known;
    const [, url] = markdown.match(/^\[.*?\]\(Bookmark,(\S*)\)$/) ?? [];
    if (url) {
      // The rest describes the old address.
      const [title, description, icon, image] = [null, null, null, null];
      const props = { url, title, description, icon, image };
      return {
        type: 'block',
        id: '',
        flavour: 'affine:bookmark',
        props,
        children: [],
      };
    }
    const [, alt = getAttribute(markdown, 'alt'), address] =
      markdown.match(/^!\[(.*?)\]\((\S*?)\)$/) ?? [];
    const source = address ?? getAttribute(markdown, 'src') ?? '';
    const video = source.match(/youtube\.com\/embed\/([\w-]+)/)?.[1];
    const id = getFileId(source);
    const block = this._byKey.get(video ? `youtube:${video}` : id);
    if (!block || video) return block;
    const props = { ...block.props };
    if (alt !== undefined) {
      // A file without a caption is shown with something else in its place.
      const isCaption = !['', 'undefined', 'null', id].includes(alt);
      const shown = {
        caption: isCaption ? alt : undefined,
        width: getSize(markdown, 'width'),
        height: getSize(markdown, 'height'),
      };
      for (const [key, value] of Object.entries(shown)) {
        if ((props[key] || undefined) !== value) props[key] = value;
      }
    }
    return { ...block, props };
  }

  /** Replace every media block that stands alone with a placeholder. */
  hide(markdown: string, blocks: Placeholders): string {
    const lines = markdown.split('\n');
    const result: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let padding = line.slice(0, line.length - line.trimStart().length);
      const tag = line.match(/^\s*<(img|video|iframe)\b/)?.[1];
      let text = line.trim();
      let last = i;
      if (tag) {
        const end = tag === 'img' ? '>' : `</${tag}>`;
        while (!text.includes(end) && lines[last + 1]?.trim()) {
          text += '\n' + lines[++last].trim();
        }
        text = text.slice(0, text.indexOf(end) + end.length);
      } else {
        text = text.match(/^!\[.*?\]\(\S*?\)/)?.[0] ?? text;
      }
      const block = text ? this._find(text) : undefined;
      if (block) {
        // The page reader indents this by itself.
        if (tag === 'iframe') padding = padding.replace(/^ {8}/, '');
        const name = addPlaceholder(blocks, block);
        result.push('', padding + name, '');
        const rest = lines
          .slice(i, last + 1)
          .map(line => line.trim())
          .join('\n')
          .slice(text.length)
          .trim();
        i = last;
        if (rest) lines[i--] = padding + rest;
        continue;
      }
      result.push(line);
      const end = tag ? undefined : getEnd(line.trimStart());
      while (end && ++i < lines.length) {
        result.push(lines[i]);
        if (end.test(lines[i].trimStart())) break;
      }
    }
    return result.join('\n');
  }
}

const DELIMITER = /^\s*\|?(?:\s*:?-+:?\s*\|)*\s*:?-+:?\s*\|?\s*$/;

/** The parts of a row. A cell with a "|" in it has several. */
const getParts = (row: string) =>
  row
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|');

/** The page reader does not escape these characters. */
const NEEDS_ESCAPE = /\||\\$/;

const escapeCell = (cell: string) =>
  cell.replace(/\\?\|/g, '\\|').replace(/\\$/, '&#92;');

/**
 * Escape what would end the cell of a table too early or too late, with the help
 * of the cells that the table is known to have.
 */
export function escapeCells(markdown: string, known: string[][]): string {
  const rows = known
    .map(row => row.map(cell => cell.trim().replace(/\n+/g, '<br />')))
    .filter(row => row.some(cell => NEEDS_ESCAPE.test(cell)));
  if (!rows.length) return markdown;

  const lines = markdown.split('\n');
  const escape = (at: number, width: number) => {
    const parts = getParts(lines[at]);
    if (parts.length < width) return;
    let best: { score: number; cells: string[] } = { score: -1, cells: [] };
    for (const row of rows) {
      const getScore = (cell: string) =>
        Math.max(...row.map(old => getSimilarity(old, cell)));
      // The best way to join the parts from `from` on to `count` cells.
      const memo = new Map<string, typeof best>();
      const join = (from: number, count: number): typeof best => {
        const key = `${from}:${count}`;
        const done = memo.get(key);
        if (done) return done;
        let result: typeof best = { score: -Infinity, cells: [] };
        if (!count) {
          if (from === parts.length) result = { score: 0, cells: [] };
        } else {
          for (let to = from + 1; to <= parts.length - count + 1; to++) {
            const cell = parts.slice(from, to).join('|');
            const rest = join(to, count - 1);
            // Whoever wrote the edit may have escaped the "|" already.
            const escaped = cell.split('\\|').length - 1;
            const score = getScore(cell) + escaped / 2 + rest.score;
            if (score > result.score) {
              result = { score, cells: [cell, ...rest.cells] };
            }
          }
        }
        memo.set(key, result);
        return result;
      };
      const result = join(0, width);
      if (result.score > best.score) best = result;
    }
    if (best.cells.length) {
      lines[at] = `|${best.cells.map(escapeCell).join('|')}|`;
    }
  };
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].includes('|') || !DELIMITER.test(lines[i])) continue;
    if (!lines[i - 1].includes('|')) continue;
    const width = getParts(lines[i]).length;
    escape(i - 1, width);
    while (lines[i + 1]?.includes('|')) escape(++i, width);
  }
  return lines.join('\n');
}
