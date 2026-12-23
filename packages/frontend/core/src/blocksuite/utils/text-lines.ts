import type { BlockSnapshot, DeltaInsert } from '@blocksuite/affine/store';

/**
 * The page reader writes text as it is. So a text with line breaks, or one that
 * starts like Markdown, reads as something else: `2024. A great year` as a list,
 * for example. What the block is in the document tells how to read its lines,
 * and an edited version of them.
 */
export type KnownText = {
  /** The Markdown of the block, without indentation. */
  lines: string[];
  type: TextType;
};

const MARKERS = {
  todo: /^[-*+]\s+\[[ xX]\](?:\s|$)/,
  bulleted: /^[-*+](?:\s|$)/,
  numbered: /^\d{1,9}[.)](?:\s|$)/,
  heading: /^#{1,6}(?:\s|$)/,
  quote: /^>\s?/,
};
export type TextType = keyof typeof MARKERS | 'text' | 'code';

const RULE = /^(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,}|=+)$/;
const FENCE = /^(?:`{3,}[^`]*|~{3,}.*)$/;
const CODE_END = /^`{3,}$/;
/** The line below the header of a table. */
const TABLE = /^(?=.*\|)\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?$/;

/** What a line looks like. */
function getLook(line: string): keyof typeof MARKERS | 'other' | '' {
  const text = line.trim();
  if (RULE.test(text) || FENCE.test(text)) return 'other';
  for (const [type, marker] of Object.entries(MARKERS)) {
    if (marker.test(text)) return type as keyof typeof MARKERS;
  }
  return '';
}

/**
 * Whether a line does not ask for another type than before. The page reader
 * writes "*" for a bullet, so any other marker is part of a text.
 */
function hasSameLook(old: string, line: string, isText: boolean) {
  const look = getLook(line);
  return (
    look === getLook(old) &&
    (!isText ||
      look !== 'bulleted' ||
      line.trimStart()[0] === old.trimStart()[0])
  );
}

const MEDIA = /^(?:!?\[[^\]]*\]\(\S*\)|<(?:img|video|iframe)\b.*)$/;

/** Whether a line can take the place of another without being similar to it. */
export const canReplace = (old: string, line: string) =>
  (getLook(old) === 'other') === (getLook(line) === 'other') &&
  MEDIA.test(old.trim()) === MEDIA.test(line.trim());

/** Whether only the block tells how its lines have to be read. */
export const isAmbiguous = (text: string) =>
  text.includes('\n') || /^\s/.test(text) || getLook(text) !== '';

/** Whether a moved copy of the block's lines would read as something else. */
export const isAmbiguousCopy = ({ lines, type }: KnownText) =>
  lines.length > 1 ||
  type === 'quote' ||
  (type === 'text' && isAmbiguous(lines[0]) && /[\p{L}\p{N}]/u.test(lines[0]));

/** The marker and the text of the lines, and the type that they have now. */
export function readLines({ lines: old, type }: KnownText, lines: string[]) {
  const [first, ...rest] = lines;
  if (type === 'code') {
    return { type, marker: first, text: lines.slice(1, -1) };
  }
  // Only another look asks for another type.
  const look = getLook(first);
  const isSame = hasSameLook(old[0], first, type === 'text');
  const next = isSame || look === 'other' ? type : look || 'text';
  const marker =
    next === 'text' ? '' : (first.trimStart().match(MARKERS[next])?.[0] ?? '');
  const start = marker ? first.trimStart().slice(marker.length) : first;
  // Every line of a quote can have a marker.
  const isQuoted =
    next === 'quote' && !old.slice(1).some(line => line.startsWith('>'));
  return {
    type: next,
    marker,
    text: [
      start,
      ...rest.map(line => (isQuoted ? line.replace(MARKERS.quote, '') : line)),
    ],
  };
}

const getIndentation = (line: string) =>
  line.slice(0, line.length - line.trimStart().length);

/** Where the lines of a text are, in Markdown that somebody edited. */
export type Region = {
  start: number;
  /** The first line that is not part of it. */
  end: number;
  padding: string;
  /** Without the padding. */
  lines: string[];
};

/**
 * Finds the lines that are now the text of a block. `matches` has, for the
 * lines of the text that are still there, where they are. `isFree` tells
 * whether nobody knows what a line belongs to.
 */
export function findRegion(
  { lines: old, type }: KnownText,
  oldPadding: string,
  lines: string[],
  matches: Map<number, number>,
  isFree: (at: number) => boolean
): Region | undefined {
  if (!matches.size) return;
  const offsets = [...matches.keys()].sort((a, b) => a - b);
  let start = Math.min(...matches.values());
  let end = Math.max(...matches.values()) + 1;
  const look = getLook(old[0]);

  // The first and last lines can have changed too much to be recognized. Then
  // they are next to the others, with blank lines between them as before.
  const findNear = (
    from: number,
    step: 1 | -1,
    missing: string[],
    isValid: (at: number) => boolean
  ) => {
    const found: number[] = [];
    const canSkip = missing.includes('');
    const count = missing.filter(line => line).length;
    for (let at = from + step; found.length < count; at += step) {
      if (canSkip && lines[at] === '') continue;
      if (!isFree(at) || !isValid(at)) break;
      found.push(at);
    }
    return found;
  };
  start =
    findNear(start, -1, old.slice(0, offsets[0]), () => true).find(
      at => getLook(lines[at]) === look
    ) ?? start;
  const indentation = getIndentation(lines[start]);
  const own = indentation.length - getIndentation(old[0]).length;
  const padding =
    indentation.startsWith(oldPadding) &&
    own >= 0 &&
    own < oldPadding.length + 4
      ? oldPadding
      : indentation.slice(0, Math.max(own - (own % 4), 0));
  const isInside = (line: string) =>
    line.startsWith(padding) &&
    getIndentation(line).length < padding.length + 4;

  if (type === 'code') {
    // The code can contain such lines too.
    const isFence = (line: string) => line.trim().startsWith('```');
    if (offsets.every(offset => isFence(old[offset]))) return;
    let count = old.slice(1).filter(isFence).length;
    for (let at = start + 1; count && at < lines.length; at++) {
      if (isFence(lines[at]) && !--count) end = at + 1;
    }
    const isCode =
      FENCE.test(lines[start].trim()) && CODE_END.test(lines[end - 1].trim());
    if (!isCode || end - start < 2) return;
  } else {
    const now = getLook(lines[start]);
    if (now === 'other' && now !== look) return;
    const looks = new Set(old.slice(1).map(getLook)).add('');
    const known = new Map([...matches].map(([offset, at]) => [at, offset]));
    const hasTable = old.some(line => TABLE.test(line.trim()));
    const startsTable = (at: number) =>
      !hasTable && !getLook(lines[at]) && TABLE.test(lines[at + 1]?.trim());
    // The edit made a table of the text.
    for (
      let i = start;
      lines[i] && !getLook(lines[i]) && (known.has(i) || isFree(i));
      i--
    ) {
      if (startsTable(i)) return;
    }
    // A line of the text that the edit made a block of its own.
    const startsBlock = (at: number) => {
      const offset = known.get(at);
      if (startsTable(at)) return true;
      if (offset === undefined || !getLook(lines[at])) return false;
      // Every line of a quote can have a marker.
      if (now === 'quote' && getLook(lines[at]) === 'quote') return false;
      return !hasSameLook(old[offset], lines[at], true);
    };
    const isText = (at: number) =>
      !startsBlock(at) && looks.has(getLook(lines[at])) && isInside(lines[at]);
    for (let i = start + 1; i < end; i++) {
      if (lines[i] && (known.has(i) ? startsBlock(i) : !isText(i))) end = i;
    }
    const missing = old.slice(offsets[offsets.length - 1] + 1);
    end = (findNear(end - 1, 1, missing, isText).at(-1) ?? end - 1) + 1;

    // What is directly above or below a paragraph is part of it.
    const isParagraph = now === look ? type === 'text' : !now;
    if (isParagraph || (type === 'quote' && now === 'quote')) {
      const isPart = (at: number) =>
        isFree(at) &&
        isInside(lines[at]) &&
        !startsTable(at) &&
        ['', ...(isParagraph ? [] : ['quote'])].includes(getLook(lines[at]));
      while (isPart(end)) end++;
      while (!now && isPart(start - 1)) start--;
    }
    // Markdown has no heading of several lines, so this is what follows it.
    if (now === 'heading' && now !== look) end = start + 1;
    while (!lines[end - 1]) end--;
  }

  const isIndented = old.slice(1).some(line => /^\s/.test(line));
  return {
    start,
    end,
    padding,
    lines: lines.slice(start, end).map((line, i) => {
      const text = line.startsWith(padding)
        ? line.slice(padding.length)
        : line.trimStart();
      return i && !isIndented && type !== 'code' ? text.trimStart() : text;
    }),
  };
}

/** Converts the lines of a text whose type is known. */
export class TextConverter {
  // In front of every line, so that no line starts like Markdown.
  private readonly _word = `x${Math.random().toString(36).slice(2, 12)}x`;

  private readonly _converted = new Map<string, Promise<BlockSnapshot[]>>();

  constructor(
    private readonly _convert: (markdown: string) => Promise<BlockSnapshot[]>
  ) {}

  private _get(markdown: string) {
    let result = this._converted.get(markdown);
    if (!result) {
      result = this._convert(markdown);
      this._converted.set(markdown, result);
    }
    return result;
  }

  /** The text of lines without a blank one between them. */
  private async _getDelta(lines: string[]): Promise<DeltaInsert[]> {
    const word = this._word + ' ';
    const blocks = await this._get(lines.map(line => word + line).join('\n'));
    const { delta = [] } = (blocks[0]?.props.text ?? {}) as {
      delta?: DeltaInsert[];
    };
    const parts = delta.map(part => ({
      ...part,
      count: part.insert.split(word).length - 1,
      insert: part.insert.replaceAll(word, ''),
    }));
    const isComplete =
      blocks.length === 1 &&
      blocks[0].flavour === 'affine:paragraph' &&
      !blocks[0].children.length &&
      parts.reduce((sum, { count }) => sum + count, 0) === lines.length;
    if (!isComplete) return [{ insert: lines.join('\n') }];
    return parts
      .filter(({ insert }) => insert)
      .map(({ count: _count, ...part }) => part);
  }

  async convert(
    known: KnownText,
    lines: string[]
  ): Promise<BlockSnapshot | undefined> {
    const { type, marker, text } = readLines(known, lines);
    const isCode = type === 'code';
    const [block] = await this._get(
      isCode ? `${marker}\nx\n\`\`\`` : `${marker.trim()} x`.trim()
    );
    if (!block?.props.text) return;
    const content = text.join('\n');
    const delta: DeltaInsert[] = [];
    for (const part of isCode
      ? [content]
      : content.split(/(^\n+|\n+$|\n{2,})/)) {
      if (!part) continue;
      if (isCode || !part.trim()) delta.push({ insert: part });
      else delta.push(...(await this._getDelta(part.split('\n'))));
    }
    return {
      ...block,
      props: {
        ...block.props,
        text: { ...(block.props.text as object), delta },
      },
      children: [],
    };
  }
}
