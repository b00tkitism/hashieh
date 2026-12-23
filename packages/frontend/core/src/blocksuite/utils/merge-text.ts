import type { DeltaInsert } from '@blocksuite/affine/store';

type Attributes = Record<string, unknown>;
type Operation = {
  insert?: string;
  retain?: number;
  delete?: number;
  attributes?: Attributes;
};
type Token = { text: string; key: string; attributes: Attributes[] };

// Above this, comparing takes too much memory. Then only what is equal at the
// start and at the end counts as unchanged.
const LIMIT = 4_000_000;

/** The positions of the longest common subsequence of two lists. */
export function align(a: string[], b: string[]): [number, number][] {
  const pairs: [number, number][] = [];
  let start = 0;
  let [endA, endB] = [a.length, b.length];
  while (start < Math.min(endA, endB) && a[start] === b[start]) {
    pairs.push([start, start]);
    start++;
  }
  const tail: [number, number][] = [];
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    tail.push([--endA, --endB]);
  }
  tail.reverse();
  if ((endA - start) * (endB - start) > LIMIT) return [...pairs, ...tail];
  const lengths = Array.from(
    { length: endA - start + 1 },
    () => new Uint32Array(endB - start + 1)
  );
  for (let i = endA - 1; i >= start; i--) {
    for (let j = endB - 1; j >= start; j--) {
      const [row, next] = [lengths[i - start], lengths[i - start + 1]];
      row[j - start] =
        a[i] === b[j]
          ? next[j - start + 1] + 1
          : Math.max(next[j - start], row[j - start + 1]);
    }
  }
  for (let i = start, j = start; i < endA && j < endB;) {
    if (a[i] === b[j]) {
      pairs.push([i++, j++]);
    } else if (
      lengths[i - start + 1][j - start] >= lengths[i - start][j - start + 1]
    ) {
      i++;
    } else {
      j++;
    }
  }
  return [...pairs, ...tail];
}

/** What a character stands for if it is not text, such as an equation. */
function getInlineObject(attributes: Attributes | undefined) {
  const { reference, latex, footnote, mention } = attributes ?? {};
  // Markdown shows only the address of a linked document.
  const pageId = (reference as { pageId?: string } | undefined)?.pageId;
  const object = pageId ?? latex ?? footnote ?? mention;
  return object ? JSON.stringify(object) : undefined;
}

/** Whether a text has nothing in it that anybody would miss. */
export const isBlankText = (delta: DeltaInsert[]) =>
  delta.every(
    ({ insert, attributes }) => !insert.trim() && !getInlineObject(attributes)
  );

/** Split a text into words, single characters and inline objects. */
function getTokens(delta: DeltaInsert[]): Token[] {
  const tokens: Token[] = [];
  let word: Token | undefined;
  for (const { insert, attributes = {} } of delta) {
    const object = getInlineObject(attributes);
    for (const char of insert) {
      const isWord = !object && /[\p{L}\p{N}_]/u.test(char);
      const token: Token =
        isWord && word ? word : { text: '', key: '', attributes: [] };
      if (token !== word) tokens.push(token);
      token.text += char;
      token.key = object ? `object:${object}` : token.text;
      token.attributes.push(attributes);
      if (char.length > 1) token.attributes.push(attributes);
      word = isWord ? token : undefined;
    }
  }
  return tokens;
}

/**
 * Turn an edit of a text as Markdown shows it into an edit of the text itself.
 * The text can hold more: colors, equations, or characters that Markdown reads
 * as formatting. All of that stays where the edit changed nothing.
 *
 * `before` and `after` are the text converted from Markdown before and after
 * the edit. Returns the operations that change `current`.
 */
export function mergeText(
  current: DeltaInsert[],
  before: DeltaInsert[],
  after: DeltaInsert[]
): Operation[] {
  const [texts, shown, edited] = [current, before, after].map(getTokens);
  const keys = (tokens: Token[]) => tokens.map(({ key }) => key);
  const kept = new Map(align(keys(shown), keys(edited)));

  const operations: Operation[] = [];
  const remove = ({ text }: Token) => operations.push({ delete: text.length });
  const retain = (length: number, attributes: Attributes = {}) => {
    const last = operations.at(-1);
    if (
      last?.retain &&
      JSON.stringify(last.attributes) === JSON.stringify(attributes)
    ) {
      last.retain += length;
    } else {
      operations.push({ retain: length, attributes });
    }
  };
  let [atText, atShown, atEdited] = [0, 0, 0];
  const insertUpTo = (end: number) => {
    for (; atEdited < end; atEdited++) {
      const { text, attributes } = edited[atEdited];
      let from = 0;
      for (let i = 1; i <= text.length; i++) {
        if (i < text.length && attributes[i] === attributes[from]) continue;
        operations.push({
          insert: text.slice(from, i),
          attributes: { ...attributes[from] },
        });
        from = i;
      }
    }
  };

  for (const [text, position] of [
    ...align(keys(texts), keys(shown)),
    [texts.length, shown.length],
  ]) {
    // What Markdown shows differently, up to the next part that is the same.
    const hidden = texts.slice(atText, text);
    const matches: number[] = [];
    let isChanged = false;
    for (let i = atShown; i < position; i++) {
      const match = kept.get(i);
      if (match === undefined) isChanged = true;
      else matches.push(match);
    }
    const end = matches.length ? matches[matches.length - 1] + 1 : atEdited;
    if (matches.length) isChanged ||= end - atEdited > matches.length;
    if (atShown === position) {
      const isGone = (i: number) => !!shown[i] && !kept.has(i);
      isChanged = isGone(position - 1) || isGone(position);
    }
    for (const token of hidden) {
      // Nobody can ask to delete an object that Markdown did not show.
      if (isChanged && !token.key.startsWith('object:')) remove(token);
      else retain(token.text.length);
    }
    if (isChanged) insertUpTo(end);
    atEdited = end;
    [atText, atShown] = [text + 1, position + 1];
    if (position === shown.length) break;

    const match = kept.get(position);
    if (match === undefined) {
      remove(texts[text]);
      continue;
    }
    insertUpTo(match);
    const [old, next] = [shown[position], edited[match]];
    old.attributes.forEach((attributes, i) => {
      const change: Attributes = {};
      const wanted = next.attributes[i];
      for (const key of Object.keys({ ...attributes, ...wanted })) {
        if (
          key !== 'reference' &&
          JSON.stringify(attributes[key]) !== JSON.stringify(wanted[key])
        ) {
          change[key] = wanted[key] ?? null;
        }
      }
      retain(1, change);
    });
    atEdited = match + 1;
  }
  insertUpTo(edited.length);
  return operations;
}

/** A text, prepared for many comparisons. */
export type TextProfile = { text: string; pairs: Uint32Array };

export function getProfile(content: string): TextProfile {
  const text = content.toLowerCase().replace(/\s+/g, ' ').trim();
  const pairs = new Uint32Array(Math.max(text.length - 1, 0));
  for (let i = 0; i < pairs.length; i++) {
    pairs[i] = text.charCodeAt(i) * 0x10000 + text.charCodeAt(i + 1);
  }
  return { text, pairs: pairs.sort() };
}

/** How alike two texts are, from 0 to 1: the share of equal letter pairs. */
export function compareProfiles(a: TextProfile, b: TextProfile) {
  if (a.text === b.text) return 1;
  const [first, second] = [a.pairs, b.pairs];
  let [i, j, shared] = [0, 0, 0];
  while (i < first.length && j < second.length) {
    if (first[i] === second[j]) {
      shared++;
      i++;
      j++;
    } else if (first[i] < second[j]) {
      i++;
    } else {
      j++;
    }
  }
  return (2 * shared) / Math.max(first.length + second.length, 1);
}

export const getSimilarity = (a: string, b: string) =>
  compareProfiles(getProfile(a), getProfile(b));

// Above this, only items at about the same position are compared.
const COMPARISONS = 500_000;

/**
 * The pairs of two lists that have the highest total score, in the order of
 * both lists. Items with score 0 do not belong together.
 */
export function alignSimilar(
  m: number,
  n: number,
  getScore: (i: number, j: number) => number
): [number, number][] {
  if (!m || !n) return [];
  const width = Math.min(n, Math.max(Math.floor(COMPARISONS / m), 50));
  const starts = Array.from({ length: m }, (_, i) =>
    Math.min(Math.max(Math.round((i * n) / m - width / 2), 0), n - width)
  );
  const scores: Float64Array[] = [];
  const best: Float64Array[] = [];
  const getBest = (i: number, j: number) => {
    const at = i < m ? Math.max(j - starts[i], 0) : width;
    return at < width ? best[i][at] : 0;
  };
  for (let i = m - 1; i >= 0; i--) {
    scores[i] = new Float64Array(width);
    best[i] = new Float64Array(width);
    for (let at = width - 1; at >= 0; at--) {
      const j = starts[i] + at;
      const score = getScore(i, j);
      scores[i][at] = score;
      best[i][at] = Math.max(
        score ? score + getBest(i + 1, j + 1) : 0,
        getBest(i + 1, j),
        at + 1 < width ? best[i][at + 1] : 0
      );
    }
  }
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < m && j < n;) {
    j = Math.max(j, starts[i]);
    const at = j - starts[i];
    const score = at < width ? scores[i][at] : 0;
    if (score && best[i][at] === score + getBest(i + 1, j + 1)) {
      pairs.push([i++, j++]);
    } else if (getBest(i, j) === getBest(i + 1, j)) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}
