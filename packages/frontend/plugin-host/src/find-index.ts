import * as Y from 'yjs';

import { PluginError } from './errors';
import { abortable } from './lifetime';
import { outlineIndex, type OutlineRow } from './outline-index';
import { hasInlineObject } from './text-diff';

type Line = Pick<OutlineRow, 'id' | 'ancestors'>;
export type Found = Line & { start: number; length: number };
type Run = { insert: unknown; attributes?: Record<string, unknown> };
const tooLarge = () =>
  new PluginError(
    'limit',
    'Search a smaller page or use a more specific query'
  );
export const changed = () => new PluginError('stale', 'Find the text again');
const maxChars = 4000000;
const maxHits = 50000;

/** Retain native UTF-16 offsets while keeping links to notes, mentions,
 * equations and footnotes atomic. Never match across an inline object. */
export function lineText(body: Y.Doc, id: string) {
  const block = body.getMap<Y.Map<unknown>>('blocks').get(id);
  const text = block?.get('prop:text');
  if (!(text instanceof Y.Text)) throw changed();
  if (text.length > maxChars) throw tooLarge();
  const parts: string[] = [];
  for (const { insert, attributes } of text.toDelta() as Run[]) {
    if (typeof insert !== 'string') return '';
    parts.push(
      hasInlineObject(attributes) ? '\0'.repeat(insert.length) : insert
    );
  }
  return parts.join('');
}

/** The same document order and fold ancestry as the native outline. Store
 * offsets, not copies of note text. Search literals, never plugin regexes. */
export async function findLines(
  body: Y.Doc,
  query: string,
  matchCase: boolean,
  signal: AbortSignal,
  check: () => void
) {
  const lines: Line[] = [];
  let remaining = maxChars;
  outlineIndex(body, undefined, (block, position) => {
    const text = block.get('prop:text');
    if (!(text instanceof Y.Text) || !text.length) return;
    remaining -= text.length;
    if (remaining < 0) throw tooLarge();
    lines.push(position);
  });
  const hits: Found[] = [];
  const pattern = new RegExp(
    query.replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&'),
    matchCase ? 'gu' : 'giu'
  );
  let batch = 0;
  for (const [i, line] of lines.entries()) {
    if ((i > 0 && i % 512 === 0) || batch > 128000) {
      await abortable(
        signal,
        new Promise<void>(resolve => setTimeout(resolve, 0))
      );
      check();
      batch = 0;
    }
    const text = lineText(body, line.id);
    batch += text.length;
    pattern.lastIndex = 0;
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      if (hits.length >= maxHits) throw tooLarge();
      hits.push({ ...line, start: match.index, length: match[0].length });
    }
  }
  return hits;
}

export function exactLine(
  body: Y.Doc,
  range: { blockId: string; start: number; expected: string }
) {
  const { blockId: id, start, expected } = range;
  let line: Line | undefined;
  outlineIndex(body, undefined, (_block, row) => {
    if (row.id === id) line = row;
  });
  if (
    !line ||
    lineText(body, id).slice(start, start + expected.length) !== expected
  )
    throw changed();
  return {
    id,
    start,
    length: expected.length,
    ancestors: line.ancestors,
  } satisfies Found;
}
