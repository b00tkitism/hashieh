import type {
  BlockModel,
  BlockSnapshot,
  DeltaInsert,
} from '@blocksuite/affine/store';

import { align, getSimilarity, isBlankText } from './merge-text';
import { getEnd, INDENT, LIST_ITEM } from './nested-markdown';

/** The Markdown of one block, without the blocks nested in it. */
export type BlockSource = {
  /** As it is in the Markdown of the whole block, without blank lines around. */
  lines: string[];
  padding: string;
  snapshots: BlockSnapshot[];
};

export type Placeholders = Map<string, BlockSnapshot[]>;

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
function addPlaceholder(blocks: Placeholders, snapshots: BlockSnapshot[]) {
  // It has to be one word that Markdown does not change.
  const name = `x${Math.random().toString(36).slice(2, 12)}x${blocks.size}x`;
  blocks.set(name, snapshots);
  return name;
}

/** Put the blocks back. Returns nothing if a placeholder got lost. */
export function replacePlaceholders(
  snapshots: BlockSnapshot[],
  blocks: Placeholders
): BlockSnapshot[] | undefined {
  let found = 0;
  const replace = (snapshot: BlockSnapshot): BlockSnapshot[] => {
    const children = snapshot.children.flatMap(replace);
    const { delta = [] } = (snapshot.props.text ?? {}) as {
      delta?: { insert: string }[];
    };
    const parts = delta.length === 1 && blocks.get(delta[0].insert.trim());
    if (!parts) return [{ ...snapshot, children }];
    found++;
    return parts.map((part, i) =>
      i === parts.length - 1
        ? { ...part, children: [...part.children, ...children] }
        : part
    );
  };
  const result = snapshots.flatMap(replace);
  return found === blocks.size ? result : undefined;
}

/**
 * Replace every block whose Markdown the edit left alone with a placeholder.
 * Such a block cannot change, whatever its Markdown would be converted to.
 */
export function hideUnchangedBlocks(
  markdown: string,
  sources: BlockSource[],
  blocks: Placeholders
): string {
  const lines = markdown.split(/\r?\n/).map(line => line.trimEnd());
  const old = sources.flatMap(({ lines }, source) =>
    lines.flatMap((line, offset) => (line ? [{ line, source, offset }] : []))
  );
  const edited = lines.flatMap((line, at) => (line ? [{ line, at }] : []));
  const starts = new Map<number, number>();
  align(
    old.map(({ line }) => line),
    edited.map(({ line }) => line)
  ).forEach(([i, j]) => {
    const { source, offset } = old[i];
    const start = edited[j].at - offset;
    if (
      !starts.has(source) &&
      sources[source].lines.every((line, k) => line === lines[start + k])
    ) {
      starts.set(source, start);
    }
  });
  const byStart = new Map([...starts].map(([source, at]) => [at, source]));
  const ends = new Set(
    [...starts].map(([source, at]) => at + sources[source].lines.length)
  );

  // The lines around can belong to the same block in Markdown.
  const isSeparate = (source: number, start: number) => {
    const { lines: own, padding, snapshots } = sources[source];
    const [first] = snapshots;
    const isTable = first.flavour === 'affine:table';
    if (!isTable && (!first.props.text || first.flavour === 'affine:code')) {
      return true;
    }
    const [previous, next] = [lines[start - 1], lines[start + own.length]];
    const isInside = (line: string) =>
      line.startsWith(padding) && INDENT.test(line.slice(padding.length));
    const isList = first.flavour === 'affine:list';
    return (
      (!next ||
        byStart.get(start + own.length) === source + 1 ||
        (!isTable && isInside(next)) ||
        (isList && LIST_ITEM.test(next))) &&
      (!previous ||
        isList ||
        ends.has(start) ||
        LIST_ITEM.test(previous) ||
        isInside(previous) ||
        !previous.startsWith(padding))
    );
  };

  const result: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const source = byStart.get(i);
    if (source !== undefined && isSeparate(source, i)) {
      const { lines: own, padding, snapshots } = sources[source];
      const { flavour, props } = snapshots[0];
      const text = addPlaceholder(blocks, snapshots);
      if (flavour === 'affine:list') {
        const marker = props.type === 'numbered' ? '1. ' : '* ';
        result.push(padding + marker + text);
      } else {
        result.push('', padding + text, '');
      }
      i += own.length - 1;
      continue;
    }
    result.push(lines[i]);
    // Lines in new code are part of that code.
    const end = getEnd(lines[i].trimStart());
    while (end && ++i < lines.length) {
      result.push(lines[i]);
      if (end.test(lines[i].trimStart())) break;
    }
  }
  return result.join('\n');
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
  private readonly _byKey = new Map<string, BlockSnapshot>();

  constructor(
    models: BlockModel[],
    /** The Markdown of a block. */
    getMarkdown: (id: string) => string | undefined
  ) {
    for (const { id, flavour, props } of models) {
      if (!MEDIA.has(flavour)) continue;
      // Whoever wrote the block and the comments on it do not belong to a copy.
      const own = Object.fromEntries(
        Object.entries(props).filter(
          ([key]) => key !== 'comments' && !key.startsWith('meta:')
        )
      );
      const { sourceId, videoId } = own as Record<string, string | undefined>;
      const key =
        flavour === 'affine:embed-youtube'
          ? `youtube:${videoId}`
          : (sourceId ?? getMarkdown(id)?.trim());
      if (!key || this._byKey.has(key)) continue;
      this._byKey.set(key, {
        type: 'block',
        id,
        flavour,
        props: JSON.parse(JSON.stringify(own)),
        children: [],
      });
    }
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
      Object.assign(props, {
        caption: isCaption ? alt : undefined,
        width: getSize(markdown, 'width'),
        height: getSize(markdown, 'height'),
      });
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
        const name = addPlaceholder(blocks, [block]);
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

const getCells = (row: string) =>
  row
    .trim()
    .replace(/^\||(?<!\\)\|$/g, '')
    .split(/(?<!\\)\|/);

/**
 * The page reader does not escape a "|" in the cell of a table. Do it here, with
 * the help of the cells that the table is known to have.
 */
export function escapeCells(markdown: string, known: string[][]): string {
  const rows = known
    .map(row => row.map(cell => cell.trim().replace(/\n+/g, '<br />')))
    .filter(row => row.some(cell => cell.includes('|')));
  if (!rows.length) return markdown;

  const lines = markdown.split('\n');
  const escape = (at: number, width: number) => {
    const parts = getCells(lines[at]);
    if (parts.length <= width) return;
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
            const score = getScore(cell) + rest.score;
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
    const cells = best.cells.map(cell => cell.replace(/(?<!\\)\|/g, '\\|'));
    if (cells.length) lines[at] = `|${cells.join('|')}|`;
  };
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].includes('|') || !DELIMITER.test(lines[i])) continue;
    if (!lines[i - 1].includes('|')) continue;
    const width = getCells(lines[i]).length;
    escape(i - 1, width);
    while (lines[i + 1]?.includes('|')) escape(++i, width);
  }
  return lines.join('\n');
}
