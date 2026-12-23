import type { BlockSnapshot } from '@blocksuite/affine/store';

import { addPlaceholder, type Placeholders } from './block-markdown';
import {
  align,
  alignSimilar,
  compareProfiles,
  getProfile,
  getSimilarity,
} from './merge-text';
import { getEnd, INDENT, LIST_ITEM } from './nested-markdown';
import {
  canReplace,
  findRegion,
  type KnownText,
  type TextConverter,
} from './text-lines';

/** The Markdown of one block, without the blocks nested in it. */
export type BlockSource = {
  /** As it is in the Markdown of the whole block, without blank lines around. */
  lines: string[];
  padding: string;
  snapshot: BlockSnapshot;
  /** If the lines would read as something else without it. */
  text?: KnownText;
};

/** Which lines of an edit are which old ones, both in their order. */
function matchLines(old: { line: string }[], edited: { line: string }[]) {
  const [a, b] = [old, edited].map(items =>
    items.map(({ line }) => ({
      line,
      text: line.trim(),
      profile: getProfile(line),
    }))
  );
  const getScore = (i: number, j: number) => {
    const isEqual = a[i].text === b[j].text;
    const score = isEqual ? 1 : compareProfiles(a[i].profile, b[j].profile);
    return score > 0.3 ? score + (a[i].line === b[j].line ? 0.1 : 0) : 0;
  };
  const pairs: [number, number][] = [];
  let [from, to] = [0, 0];
  for (const [i, j] of [
    ...alignSimilar(a.length, b.length, getScore),
    [a.length, b.length],
  ]) {
    // As many other lines in the same place are new versions of the old ones.
    if (i - from === j - to) {
      for (; from < i; from++, to++) {
        if (canReplace(a[from].text, b[to].text)) pairs.push([from, to]);
      }
    }
    if (i < a.length) pairs.push([i, j]);
    [from, to] = [i + 1, j + 1];
  }
  return pairs;
}

/** Whether a text, or almost the same one, starts at a line. */
function findCopy(
  { lines: old }: KnownText,
  lines: string[],
  start: number,
  isFree: (at: number) => boolean
) {
  const matches = new Map<number, number>();
  let equal = 0;
  for (const [offset, line] of old.entries()) {
    const at = start + offset;
    if (!line) {
      if (lines[at] !== '') return;
      continue;
    }
    if (!isFree(at)) return;
    const [a, b] = [line.trim(), lines[at].trim()];
    if (a === b) equal++;
    else if (getSimilarity(a, b) < 0.3) return;
    matches.set(offset, at);
  }
  return equal * 2 >= matches.size ? matches : undefined;
}

const getId = ({ lines }: KnownText) => lines.join('\n');

/** Finds the blocks of a document in Markdown that somebody edited. */
class KnownBlocks {
  private readonly _lines: string[];

  /** The lines that are not blank, and where they are. */
  private readonly _edited: { line: string; at: number }[];

  private readonly _old: { line: string; source: number; offset: number }[];

  /** Where each source is that the edit left alone. */
  private readonly _starts = new Map<number, number>();

  /** The blocks that were found, by their first line. */
  private readonly _blocks = new Map<
    number,
    { end: number; padding: string; snapshot: BlockSnapshot }
  >();

  /** The lines of these blocks. */
  private readonly _taken = new Set<number>();

  /** The sources that were found. */
  private readonly _found = new Set<BlockSource>();

  constructor(
    markdown: string,
    private readonly _sources: BlockSource[],
    private readonly _converter: TextConverter
  ) {
    this._lines = markdown.split(/\r?\n/).map(line => line.trimEnd());
    this._edited = this._lines.flatMap((line, at) =>
      line ? [{ line, at }] : []
    );
    this._old = _sources.flatMap(({ lines }, source) =>
      lines.flatMap((line, offset) => (line ? [{ line, source, offset }] : []))
    );
  }

  private readonly _isFree = (at: number) =>
    !!this._lines[at] && !this._taken.has(at);

  private _add(
    start: number,
    end: number,
    padding: string,
    snapshot: BlockSnapshot
  ) {
    this._blocks.set(start, { end, padding, snapshot });
    for (let at = start; at < end; at++) this._taken.add(at);
  }

  /** The blocks whose Markdown the edit left alone. They cannot change. */
  findUnchanged() {
    const [lines, starts] = [this._lines, this._starts];
    align(
      this._old.map(({ line }) => line),
      this._edited.map(({ line }) => line)
    ).forEach(([i, j]) => {
      const { source, offset } = this._old[i];
      const start = this._edited[j].at - offset;
      if (
        !starts.has(source) &&
        this._sources[source].lines.every(
          (line, k) => line === lines[start + k]
        )
      ) {
        starts.set(source, start);
      }
    });
    const byStart = new Map([...starts].map(([source, at]) => [at, source]));
    const ends = new Set(
      [...starts].map(([i, at]) => at + this._sources[i].lines.length)
    );

    // The lines around can belong to the same block in Markdown.
    const isSeparate = (source: number, start: number) => {
      const { lines: own, padding, snapshot } = this._sources[source];
      const isTable = snapshot.flavour === 'affine:table';
      if (
        !isTable &&
        (!snapshot.props.text || snapshot.flavour === 'affine:code')
      ) {
        return true;
      }
      const [previous, next] = [lines[start - 1], lines[start + own.length]];
      const isInside = (line: string) =>
        line.startsWith(padding) && INDENT.test(line.slice(padding.length));
      const isList = snapshot.flavour === 'affine:list';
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
    for (const [i, start] of starts) {
      if (!isSeparate(i, start)) continue;
      const source = this._sources[i];
      this._found.add(source);
      const { lines: own, padding, snapshot } = source;
      this._add(start, start + own.length, padding, snapshot);
    }
  }

  /** Texts that moved. They look the same, except for the indentation. */
  async findMoved(others: KnownText[]) {
    const present = new Set(
      [...this._starts.keys()].flatMap(i => {
        const { text } = this._sources[i];
        return text ? getId(text) : [];
      })
    );
    const byLine = new Map<string, KnownText[]>();
    for (const text of [
      ...others,
      ...this._sources.flatMap(({ text }) => text ?? []),
    ]) {
      if (present.has(getId(text))) continue;
      const line = text.lines[0].trimStart();
      byLine.set(line, [...(byLine.get(line) ?? []), text]);
    }
    const moved = new Set<string>();
    for (const { line, at } of byLine.size ? this._edited : []) {
      for (const text of byLine.get(line.trimStart()) ?? []) {
        const { lines: own } = text;
        const padding = line.slice(0, line.length - own[0].length);
        const isThere = own.every(
          (line, i) =>
            !this._taken.has(at + i) &&
            this._lines[at + i] === (line && padding + line)
        );
        if (padding.trim() || !isThere) continue;
        const snapshot = await this._converter.convert(text, own);
        if (!snapshot) continue;
        this._add(at, at + own.length, padding, snapshot);
        moved.add(getId(text));
        break;
      }
    }
    for (const source of this._sources) {
      if (source.text && moved.has(getId(source.text))) this._found.add(source);
    }
  }

  /** Texts that changed, and whose lines would read as something else. */
  async findChanged() {
    const isHere = (i: number) => this._blocks.has(this._starts.get(i) ?? -1);
    // They are between the blocks that did not change.
    for (let from = 0; from < this._sources.length; from++) {
      if (isHere(from)) continue;
      let to = from;
      while (to < this._sources.length && !isHere(to)) to++;
      const above = this._blocks.get(this._starts.get(from - 1) ?? -1);
      await this._findBetween(
        from,
        to,
        above?.end ?? 0,
        this._starts.get(to) ?? this._lines.length
      );
      from = to;
    }
    // Or they moved too, and did not change much.
    for (const source of this._sources) {
      const { text } = source;
      if (!text || text.lines.length < 2 || this._found.has(source)) continue;
      for (const { at } of this._edited) {
        const matches = findCopy(text, this._lines, at, this._isFree);
        if (!matches) continue;
        await this._findText(source, matches, this._isFree);
        break;
      }
    }
  }

  /** Look for some sources in some of the lines. */
  private async _findBetween(
    from: number,
    to: number,
    top: number,
    bottom: number
  ) {
    const sources = this._sources.slice(from, to);
    if (!sources.some(source => source.text && !this._found.has(source)))
      return;
    const isBetween = (at: number) =>
      at >= top && at < bottom && this._isFree(at);
    const before = this._old.filter(
      ({ source }) => source >= from && source < to
    );
    const after = this._edited.filter(({ at }) => isBetween(at));
    const matches = sources.map(() => new Map<number, number>());
    const matched = new Set<number>();
    matchLines(before, after).forEach(([i, j]) => {
      const { source, offset } = before[i];
      matches[source - from].set(offset, after[j].at);
      matched.add(after[j].at);
    });
    for (const [i, source] of sources.entries()) {
      if (!source.text || this._found.has(source)) continue;
      const isFree = (at: number) => isBetween(at) && !matched.has(at);
      if (!(await this._findText(source, matches[i], isFree))) {
        matches[i].forEach(at => matched.delete(at));
      }
    }
  }

  private async _findText(
    source: BlockSource,
    matches: Map<number, number>,
    isFree: (at: number) => boolean
  ) {
    const { text, padding, snapshot } = source;
    if (!text) return false;
    const region = findRegion(text, padding, this._lines, matches, isFree);
    if (!region) return false;
    const isSame =
      region.padding === padding && region.lines.join('\n') === getId(text);
    const next = isSame
      ? snapshot
      : await this._converter.convert(text, region.lines);
    if (!next) return false;
    this._found.add(source);
    this._add(region.start, region.end, region.padding, next);
    return true;
  }

  /** The Markdown with placeholders for the blocks that were found. */
  hide(blocks: Placeholders): string {
    const lines = this._lines;
    const result: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      const block = this._blocks.get(i);
      if (block) {
        const { padding, snapshot, end } = block;
        const text = addPlaceholder(blocks, snapshot);
        if (snapshot.flavour === 'affine:list') {
          const marker = snapshot.props.type === 'numbered' ? '1. ' : '* ';
          result.push(padding + marker + text);
        } else {
          result.push('', padding + text, '');
        }
        i = end - 1;
        continue;
      }
      result.push(lines[i]);
      // Lines in new code are part of that code.
      const end = getEnd(lines[i].trimStart());
      const fence = lines[i].match(/^\s*(?:`{3,}|~{3,})/)?.[0];
      while (end && ++i < lines.length) {
        if (fence && this._blocks.get(i)?.snapshot.flavour === 'affine:code') {
          // Nobody closed the code above.
          result.push(fence);
          i--;
          break;
        }
        result.push(lines[i]);
        if (end.test(lines[i].trimStart())) break;
      }
    }
    return result.join('\n');
  }
}

/**
 * Replace every block that Markdown would not give back as it is with a
 * placeholder: those whose Markdown the edit left alone, and changed ones whose
 * lines would read as something else.
 *
 * `others` are the texts of other blocks that the edit may have moved here.
 */
export async function hideKnownBlocks(
  markdown: string,
  sources: BlockSource[],
  others: KnownText[],
  blocks: Placeholders,
  converter: TextConverter
): Promise<string> {
  const known = new KnownBlocks(markdown, sources, converter);
  known.findUnchanged();
  await known.findMoved(others);
  await known.findChanged();
  return known.hide(blocks);
}
