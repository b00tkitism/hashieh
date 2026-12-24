import { compare, gt, lt, valid } from 'semver';
import type * as Y from 'yjs';

import { copy, type Json, stableText } from './json';

export type Settings = Record<string, Json>;

export const isSettings = (value: unknown): value is Settings =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const isObject = (value: unknown): value is Settings =>
  !!value && typeof value === 'object';

const partOf = (value: unknown, name: string) =>
  isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined;

/** The names of all parts that one of these objects or lists has. */
const partsOf = (...values: unknown[]) => [
  ...new Set(values.filter(isObject).flatMap(Object.keys)),
];

/** Whether both are the same JSON. A missing part is the same as undefined. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b || !isObject(a) || !isObject(b)) {
    return a === b;
  }
  const [first, second] = [a, b].map(
    item => Array.isArray(item) && item.length
  );
  return (
    first === second &&
    partsOf(a, b).every(name => same(partOf(a, name), partOf(b, name)))
  );
}

/** Older hosts did not save the version. */
export const savedVersion = (version: unknown) =>
  typeof version === 'string' && valid(version) ? version : '0.0.0';

/** Settings that one version of a plugin saved. */
export type Saved = { version: string; values: Settings };

/** What one version changed at once. */
export type Step = {
  version: string;
  /**
   * All its settings before and after. What a conversion makes of the two shows
   * which settings of a newer version the change is about.
   */
  before: Settings;
  after: Settings;
  names: string[];
};

// The map `plugin-settings` in the root document holds for each plugin:
// - `<id>`: all settings as one object, and `<id>@version`, the version of the
//   plugin that saved it. Older hosts know only these two. An older version of
//   the plugin leaves them alone, because it cannot convert its own settings.
// - `<id>@set:<name>`: the last change of one setting. Yjs keeps one value for
//   each key, so only these survive when two members change different settings
//   while apart. Only a member who changes that setting writes it.
// - `<id>@object`: what the object is made of, see Origin.
// - `<id>@values:<version>`: all settings as that version of the plugin had them
//   at its last change, while a change of that version is left. `base` is not
//   enough: the object of a member who has not seen that version can win, and
//   only the version itself can convert what still older ones have changed.
// Earlier builds saved `<id>@object` as text only, changes without `at`, and in
// `was` only values, or edits with whole values instead of a Difference.
// A plugin ID has no "@", and hosts ignore what they do not know.
type Edit = {
  version: string;
  value?: Json;
  /** The value before, if it is not that of the edit before this one. */
  from?: { value?: Json };
  /** Higher than that of every change that the member knew. */
  at: number;
  /** When it counts, if that is earlier: `at` of the first edit it stands for. */
  since?: number;
  /** The Yjs client, because two members can use the same number. */
  by: number;
};
type Change = Edit & {
  /**
   * The edits of this setting before the last one, the oldest first. A newer
   * version can have several settings for this one. Each of them follows the
   * last edit that was about it, not the last of all.
   */
  was: Edit[];
};
type Origin = {
  /** The object as text. If it differs, an older host has saved since. */
  text: string;
  /** The changes that the object has, by setting. */
  seen: Record<string, string>;
  /**
   * What the object has from older versions, as they saved it. The difference
   * to what such a version changes later is converted, not all of it again.
   */
  base: Record<string, Settings>;
};
type State = {
  saved: Saved;
  base: Origin['base'];
  changes: Map<string, Change>;
  /** The highest number of a change, also of one that no longer counts. */
  last: number;
  /** The changes that the object has, by setting. */
  seen: Origin['seen'];
};

/** What to change in one value to get another: single parts, or all of it. */
type Difference =
  | { value?: Json }
  | { parts: Record<string, Difference>; length?: number }
  /** The text between what both have in common at the start and at the end. */
  | { text: string; start: number; end: number };
type SavedEdit = Omit<Edit, 'value' | 'from'> & {
  value?: Json;
  /** Instead of the value: how it differs from that of the next edit. */
  like?: Difference;
  /** `like` is how it differs from the value of this edit. */
  from?: { value?: Json; like?: Difference };
};

const root = (doc: Y.Doc) => doc.getMap<unknown>('plugin-settings');
const versionKey = (id: string) => `${id}@version`;
const objectKey = (id: string) => `${id}@object`;
const changedKey = (id: string) => `${id}@set:`;
const valuesKey = (id: string) => `${id}@values:`;

/** Every key that belongs to one plugin. */
export const settingsKeys = (doc: Y.Doc, id: string) =>
  [...root(doc).keys()].filter(key => key === id || key.startsWith(`${id}@`));

/**
 * All that is saved for one plugin. While nothing has changed, these are the
 * same objects, so comparing them tells whether to read the settings again.
 */
export const sharedState = (doc: Y.Doc, id: string): unknown[] => [
  doc,
  ...settingsKeys(doc, id).flatMap(key => [key, root(doc).get(key)]),
];

const nameOf = ({ at, by }: Edit) => `${at}.${by}`;

const placeOf = ({ since, at }: Edit) => since ?? at;

const valueOf = (from: object, name = 'value'): { value?: Json } =>
  Object.hasOwn(from, name) ? { value: (from as Settings)[name] } : {};

const asValue = (value: unknown): { value?: Json } =>
  value === undefined ? {} : { value: value as Json };

/** How many characters two texts have in common at the start and at the end. */
function sameEnds(a: string, b: string) {
  const length = Math.min(a.length, b.length);
  const isSame = (from: (text: string) => number, size: number) =>
    a.slice(from(a), from(a) + size) === b.slice(from(b), from(b) + size);
  let [start, end] = [0, 0];
  // A long text is much faster in blocks.
  for (const size of [1024, 1]) {
    while (start + size <= length && isSame(() => start, size)) {
      start += size;
    }
  }
  for (const size of [1024, 1]) {
    const from = (text: string) => text.length - end - size;
    while (start + end + size <= length && isSame(from, size)) {
      end += size;
    }
  }
  // Yjs cannot save one half of a character that has two.
  return [
    /[\uD800-\uDBFF]/.test(a[start - 1] ?? '') ? start - 1 : start,
    end && /[\uDC00-\uDFFF]/.test(a.at(-end) ?? '') ? end - 1 : end,
  ];
}

function differenceOf(value: unknown, other: unknown): Difference {
  if (same(value, other)) {
    return { parts: {} };
  }
  if (typeof value === 'string' && typeof other === 'string') {
    const [start, end] = sameEnds(value, other);
    return { text: other.slice(start, other.length - end), start, end };
  }
  const isList = Array.isArray(other);
  if (!isObject(value) || !isObject(other) || Array.isArray(value) !== isList) {
    return asValue(other);
  }
  const parts = partsOf(value, other)
    .map(name => [name, partOf(value, name), partOf(other, name)] as const)
    .filter(([, before, after]) => !same(before, after))
    .map(([name, ...both]) => [name, differenceOf(...both)] as const);
  return {
    parts: Object.fromEntries(parts),
    ...(isList && { length: other.length }),
  };
}

/** The other value again. */
function withDifference(value: unknown, difference: Settings): unknown {
  const { parts, length, text, start, end } = difference;
  if (typeof value === 'string' && typeof text === 'string') {
    const last = value.length - Number(end);
    return value.slice(0, Number(start)) + text + value.slice(last);
  }
  if (!isSettings(parts)) {
    return valueOf(difference).value;
  }
  const changed = Object.entries(parts).filter(
    (entry): entry is [string, Settings] => isSettings(entry[1])
  );
  if (!changed.length && (!Array.isArray(value) || value.length === length)) {
    return value;
  }
  const result = new Map(isObject(value) ? Object.entries(value) : []);
  for (const [name, item] of changed) {
    const part = withDifference(partOf(value, name), item);
    if (part === undefined) {
      result.delete(name);
    } else {
      result.set(name, part as Json);
    }
  }
  return typeof length === 'number'
    ? Array.from({ length }, (_, index) => result.get(String(index)) ?? null)
    : Object.fromEntries(result);
}

/** `next` is the value of the edit after this one. */
function editOf(saved: Settings, next?: Json): Edit {
  const { version, from, at, since, by } = saved;
  const read = (item: Settings, other?: Json) =>
    isSettings(item.like)
      ? asValue(withDifference(other, item.like))
      : valueOf(item);
  const { value } = read(saved, next);
  return {
    version: savedVersion(version),
    ...asValue(value),
    ...(isSettings(from) ? { from: read(from, value) } : {}),
    at: Number(at) || 0,
    ...(Number(since) ? { since: Number(since) } : {}),
    by: Number(by) || 0,
  };
}

function changeOf(saved: Settings): Change {
  const edit = editOf(saved);
  const was = Array.isArray(saved.was) ? saved.was.filter(isSettings) : [];
  const last = was.at(-1);
  // An earlier build did not save when it had these values.
  if (last && !('version' in last)) {
    return { ...edit, from: valueOf(last), was: [] };
  }
  const edits: Edit[] = [];
  for (const item of was.reverse()) {
    edits.unshift(editOf(item, (edits[0] ?? edit).value));
  }
  return { ...edit, was: edits };
}

/** The edits as they are saved, with only what differs from one to the next. */
const packed = (edits: Edit[]): SavedEdit[] =>
  edits.map(({ value, from, ...edit }, index) => ({
    ...edit,
    ...(index < edits.length - 1
      ? { like: differenceOf(edits[index + 1].value, value) }
      : asValue(value)),
    ...(from && { from: { like: differenceOf(value, from.value) } }),
  }));

const editsOf = ({ was, ...last }: Change): Edit[] => [...was, last];

function originOf(value: unknown): Origin | undefined {
  if (!isSettings(value) || !isSettings(value.seen)) {
    return undefined;
  }
  const base = isSettings(value.base) ? Object.entries(value.base) : [];
  return {
    text: String(value.text),
    seen: value.seen as Origin['seen'],
    base: Object.fromEntries(
      base.filter(
        (entry): entry is [string, Settings] =>
          !!valid(entry[0]) && isSettings(entry[1])
      )
    ),
  };
}

function readState(doc: Y.Doc, id: string): State {
  const map = root(doc);
  const values = map.get(id);
  const saved: Saved = {
    version: savedVersion(map.get(versionKey(id))),
    values: isSettings(values) ? copy(values) : {},
  };
  const object = map.get(objectKey(id));
  const origin = originOf(object);
  const { seen = {}, base = {} } = origin ?? {};
  const changes: State['changes'] = new Map();
  let last = Math.max(
    0,
    ...Object.values(seen).map(name => parseInt(name, 10) || 0)
  );
  // An older host knew only the object, so its own replaces what that had.
  const isCurrent = (origin ? origin.text : object) === stableText(values);
  const prefix = changedKey(id);
  for (const [key, value] of map) {
    if (key.startsWith(prefix) && isSettings(value)) {
      const name = key.slice(prefix.length);
      const change = changeOf(value);
      last = Math.max(last, change.at);
      // Without an origin, a change with a number was made after the object: an
      // earlier build deletes those that it knows when it saves.
      const isNew = (origin || change.at) && seen[name] !== nameOf(change);
      if (isCurrent || isNew) {
        changes.set(name, change);
      }
    }
  }
  return { saved, base, changes, last, seen };
}

function apply(
  values: Settings,
  changes: Iterable<[string, Pick<Change, 'value'>]>
) {
  const result = { ...values };
  for (const [name, { value }] of changes) {
    if (value === undefined) {
      delete result[name];
    } else {
      result[name] = value;
    }
  }
  return result;
}

/** What is saved of the settings of a version, the most recent first. */
function savedBy(doc: Y.Doc, id: string, { saved, base }: State, from: string) {
  return from === saved.version
    ? [saved.values]
    : [root(doc).get(valuesKey(id) + from), base[from]].filter(isSettings);
}

/** All settings of a version, with every change that it made. */
function settingsBy(doc: Y.Doc, id: string, state: State, from: string) {
  const [values = {}] = savedBy(doc, id, state, from);
  const own = [...state.changes].filter(([, item]) => item.version === from);
  return apply(values, own);
}

const newest = (versions: string[], version: string) =>
  versions
    .filter(item => !gt(item, version))
    .sort(compare)
    .at(-1);

/**
 * The saved settings for one version of a plugin: those to begin with, and what
 * changed since, the oldest first.
 */
export function readShared(
  doc: Y.Doc,
  id: string,
  version: string
): { saved: Saved; steps: Step[] } {
  const state = readState(doc, id);
  let { saved } = state;
  // An older version goes on with its own settings, not with converted ones.
  const own = gt(saved.version, version)
    ? newest(Object.keys(state.base), version)
    : undefined;
  if (own !== undefined) {
    saved = { version: own, values: state.base[own] };
  }
  const edits = [...state.changes].flatMap(([name, change]) => {
    const all = editsOf(change);
    const known = all.findIndex(edit => nameOf(edit) === state.seen[name]);
    const found = all.flatMap((edit, index) => {
      const copies = savedBy(doc, id, state, edit.version);
      if (edit !== all.at(-1) && !copies.length) {
        // Nothing is left of the other settings of that version.
        return [];
      }
      // Earlier builds did not save the value before.
      const old = copies.find(item => !same(item[name], edit.value));
      const last = all[index - 1] ?? (old ? undefined : edit);
      const from =
        edit.from ?? (last ? valueOf(last) : valueOf(old ?? {}, name));
      return { ...edit, name, from, isKnown: index <= known };
    });
    const [head] = found;
    const base =
      head.version === state.saved.version
        ? state.saved.values
        : state.base[head.version];
    if (known >= 0 || !base || same(base[name], head.from.value)) {
      return found;
    }
    // The object has an edit that lost against another one made at the same
    // time, or lacks some that are no longer kept. All others count after that.
    const { value } = head.from;
    return [
      { ...head, value, from: valueOf(base, name), at: 0, since: 0 },
      ...found,
    ];
  });
  edits.sort(
    (a, b) =>
      placeOf(a) - placeOf(b) || compare(a.version, b.version) || a.by - b.by
  );
  // The object of a newer version can have edits that the older one lacks. And
  // what the object has counts again after an edit that it lacks.
  const first = own === undefined ? edits.findIndex(edit => !edit.isKnown) : 0;
  const rest = first < 0 ? [] : edits.slice(first);

  // The settings of each version, first as they were before these edits.
  const now = new Map<string, Settings>();
  for (const edit of [...rest].reverse()) {
    const { version: from } = edit;
    const values = now.get(from) ?? settingsBy(doc, id, state, from);
    now.set(from, apply(values, [[edit.name, edit.from]]));
  }
  const steps: Step[] = [];
  let last: Edit | undefined;
  for (const edit of rest) {
    const { version: from, name } = edit;
    const values = now.get(from) ?? {};
    const before = apply(values, [[name, edit.from]]);
    const after = apply(before, [[name, edit]]);
    now.set(from, after);
    const step = steps.at(-1);
    if (step && last?.version === from && nameOf(last) === nameOf(edit)) {
      // Saved at once with the one before.
      step.before = apply(step.before, [[name, edit.from]]);
      step.after = after;
      step.names.push(name);
    } else {
      steps.push({ version: from, before, after, names: [name] });
    }
    last = edit;
  }
  return { saved: copy(saved), steps };
}

/** A value before and after an edit. */
type Pair = [from: unknown, value: unknown];
/** How often each character that is no letter or digit is in a text. */
type Counts = Map<string, Map<string, number>>;

function countsOf(text: string, counts: Counts) {
  let found = counts.get(text);
  if (!found) {
    found = new Map();
    for (const [sign] of text.matchAll(/[^\p{L}\p{N}\p{M}]/gu)) {
      found.set(sign, (found.get(sign) ?? 0) + 1);
    }
    counts.set(text, found);
  }
  return found;
}

/** Splits texts such as "a/b" or "1x2" if all have the same number of parts. */
function splitAlike(texts: string[], counts: Counts) {
  const all = texts.map(text => countsOf(text, counts));
  // What separates parts is rarely a space, or a sign that words can have.
  const rank = (sign: string) =>
    /\s/.test(sign) ? 2 : /[-_.,'’]/.test(sign) ? 1 : 0;
  const [first] = [...all[0]]
    .filter(([sign, count]) => all.every(item => item.get(sign) === count))
    .sort(([a, m], [b, n]) => rank(a) - rank(b) || m - n);
  if (first) {
    return first[1] > 100 ? undefined : texts.map(text => text.split(first[0]));
  }
  if (all.some(item => item.size) || texts.some(text => text.length > 1000)) {
    return undefined;
  }
  const words = texts.map(text => text.match(/\p{N}+|[^\p{N}]+/gu) ?? []);
  const [{ length }] = words;
  return length > 1 && words.every(item => item.length === length)
    ? words
    : undefined;
}

/**
 * Whether later edits change each part that this one changes, so that it no
 * longer matters. Any part can be a setting of its own in a newer version. If
 * the parts of two values may not correspond, then `isSure` makes that a no.
 */
function covers(
  later: Pair[],
  edit: Pair,
  isSure: boolean,
  counts: Counts
): boolean {
  if (same(...edit)) {
    return true;
  }
  const changed = later.filter(pair => !same(...pair));
  const isText = (value: unknown) => typeof value === 'string';
  const texts = changed.filter(pair => pair.every(isText));
  const objects = changed.filter(
    ([from, value]) =>
      isObject(from ?? value) &&
      isObject(value ?? from) &&
      Array.isArray(from ?? value) === Array.isArray(value ?? from)
  );
  if (texts.length + objects.length < changed.length) {
    // All of the value was replaced.
    return true;
  }
  if (objects.length) {
    const lists = [edit, ...objects].flat().filter(Array.isArray);
    const isAlike = new Set(lists.map(item => item.length)).size < 2;
    const pick = (pair: Pair, name: string) =>
      pair.map(value => partOf(value, name)) as Pair;
    if (
      (isAlike || !isSure) &&
      partsOf(...edit).every(name => {
        const part = pick(edit, name);
        return (
          same(...part) ||
          covers(
            objects.map(pair => pick(pair, name)),
            part,
            isSure,
            counts
          )
        );
      })
    ) {
      return true;
    }
  }
  return (
    !!texts.length && coversText(texts as string[][], edit, isSure, counts)
  );
}

/** The texts without what all of them have in common at the start and the end. */
function withoutEnds(texts: string[]) {
  const ends = texts.slice(1).map(text => sameEnds(texts[0], text));
  const start = Math.min(...ends.map(item => item[0]));
  const shortest = Math.min(...texts.map(text => text.length));
  const end = Math.min(shortest - start, ...ends.map(item => item[1]));
  return texts.map(text => text.slice(start, text.length - end));
}

function coversText(
  later: string[][],
  edit: Pair,
  isSure: boolean,
  counts: Counts
): boolean {
  const isText = edit.map(value => typeof value === 'string');
  const count = isText.filter(Boolean).length;
  if (!count) {
    return true;
  }
  const all = [...edit, ...later.flat()].filter(
    value => typeof value === 'string'
  );
  // If there was no text before, then the edit is also about these ends.
  const texts = count < 2 ? all : withoutEnds(all);
  const own = texts.slice(0, count);
  const split = splitAlike(texts, counts);
  if (split) {
    // Before the first edit there may be no text.
    const mine = isText.map((is, index) =>
      is ? split[Math.min(index, count - 1)] : undefined
    );
    const others = later.map((_, index) =>
      split.slice(count + 2 * index, count + 2 * index + 2)
    );
    return split[0].every((_, index) =>
      covers(
        others.map(pair => pair.map(item => item[index]) as Pair),
        mine.map(item => item?.[index]) as Pair,
        isSure,
        counts
      )
    );
  }
  if (later.length > 1) {
    return later.some(pair => coversText([pair], edit, isSure, counts));
  }
  if (texts.every(text => !countsOf(text, counts).size)) {
    return true;
  }
  if (isSure) {
    return false;
  }
  // Whether it changes all from the first to the last different character.
  const [start, end] = count < 2 ? [0, 0] : sameEnds(own[0], own[1]);
  const [first, last] = sameEnds(texts[count], texts[count + 1]);
  return first <= start && last <= end;
}

/**
 * How many edits are kept if some are not needed: fewer if they are long. And
 * how many at most, because all are saved with each change.
 */
function limitOf(edits: Edit[]) {
  if (edits.length < 6) {
    return 'none';
  }
  const { length } = JSON.stringify(packed(edits));
  const value = JSON.stringify(edits.at(-1)?.value ?? null);
  if (edits.length > 64 || length > 40_000 + 2 * value.length) {
    return 'hard';
  }
  return edits.length > 17 ||
    (edits.length > 9 && length > 2000) ||
    length > 20_000
    ? 'soft'
    : 'none';
}

/**
 * Leaves out edits that are too many. What counts for a newer version is the
 * last edit of each part, and whether another version changed that part later.
 * So these can go, the oldest first:
 * - An edit of which later ones of the same version change every part.
 * - One of two edits, if no other version changed anything between them. The
 *   later one then stands for both, but counts from when the first did: a
 *   member who knew only the first and replaced it must not lose that. Whoever
 *   changed something in the meantime did not know the later one, so there
 *   either may win. Not if the later one takes back a part of the first, unless
 *   an earlier one in the row changed it. The first in a row stays if possible.
 *
 * The last edit that the object has stays, to tell which are new. Only if there
 * are far too many can one go that may still count.
 */
function shorten(edits: Edit[], all: Edit[][], seen?: string) {
  const result = [...edits];
  const counts: Counts = new Map();
  const pairOf = (index: number): Pair => [
    (result[index].from ?? result[index - 1])?.value,
    result[index].value,
  ];

  const leaveOut = (index: number) => {
    const [edit, next] = result.slice(index);
    result.splice(index, 2, {
      ...next,
      from: next.from ?? asValue(edit.value),
    });
  };

  const leaveOutCovered = (isSure: boolean) => {
    const pairs = result.map((_, index) => pairOf(index));
    for (const [index, edit] of result.entries()) {
      const later = pairs.filter(
        (_, at) => at > index && result[at].version === edit.version
      );
      const pair = pairs[index];
      if (
        nameOf(edit) === seen ||
        !later.length ||
        !covers(later, pair, isSure, counts)
      ) {
        continue;
      }
      // The next edit of the same parts then starts where this one did. A newer
      // version may see no difference between the values in the meantime.
      const next = later.find(item => covers([item], pair, isSure, counts));
      if (next && (index || edit.from)) {
        const [from, value] = next;
        const start = withDifference(from, differenceOf(edit.value, pair[0]));
        const longer: Pair = [start, value];
        if (
          covers([next], longer, true, counts) &&
          covers([longer], next, true, counts)
        ) {
          const at = pairs.indexOf(next);
          result[at] = { ...result[at], from: asValue(start) };
        }
      }
      leaveOut(index);
      return true;
    }
    return false;
  };

  const join = (isSure: boolean) => {
    const follows = result.map((next, index) => {
      const edit = result[index - 1];
      return (
        edit?.version === next.version &&
        !all.some(item =>
          item.some(
            other =>
              other.version !== next.version &&
              placeOf(other) >= placeOf(edit) &&
              placeOf(other) <= placeOf(next)
          )
        )
      );
    });
    const canJoin = follows.map((is, index) => {
      if (!is || nameOf(result[index - 1]) === seen) {
        return false;
      }
      const row = result
        .map((_, at) => pairOf(at))
        .slice(follows.lastIndexOf(false, index), index + 1);
      const [edit, next] = row.splice(-2);
      const others: Pair[] = [[edit[0], next[1]], ...row];
      return [edit, next].every(pair => covers(others, pair, isSure, counts));
    });
    const third = canJoin.findIndex((is, index) => is && follows[index - 1]);
    const at = third < 0 ? canJoin.indexOf(true) : third;
    if (at < 0) {
      return false;
    }
    const [edit, { from: before, ...next }] = result.slice(at - 1);
    const from = edit.from ?? (at > 1 ? undefined : before);
    const since = placeOf(edit);
    result.splice(at - 1, 2, { ...next, ...(from && { from }), since });
    return true;
  };

  for (;;) {
    const limit = limitOf(result);
    if (limit === 'none') {
      return result;
    }
    if (leaveOutCovered(true) || join(true) || join(false)) {
      continue;
    }
    if (limit === 'soft') {
      return result;
    }
    if (!leaveOutCovered(false)) {
      leaveOut(0);
    }
  }
}

/**
 * Save all settings, of which the user or the plugin changed `names`. `start` is
 * what readShared() begins with, as this version understands it, and `previous`
 * all settings before the change. Nothing keeps a value of `secrets`.
 */
export function writeShared(
  doc: Y.Doc,
  id: string,
  version: string,
  {
    start,
    previous,
    values,
    names,
    secrets,
  }: {
    start: Settings;
    previous: Settings;
    values: Settings;
    names: Iterable<string>;
    secrets: string[];
  }
) {
  const map = root(doc);
  const without = (settings: Settings) =>
    Object.fromEntries(
      Object.entries(settings).filter(([name]) => !secrets.includes(name))
    );
  doc.transact(() => {
    const state = readState(doc, id);
    const { saved } = state;
    const changes = new Map(state.changes);
    const known = [...changes.values()].map(editsOf);
    for (const name of new Set([...names, ...secrets])) {
      const last = changes.get(name);
      const from = valueOf(previous, name);
      const isNext = last?.version === version && same(valueOf(last), from);
      const edit: Edit = {
        version,
        ...valueOf(values, name),
        ...(isNext || secrets.includes(name) ? {} : { from }),
        at: 1 + state.last,
        by: doc.clientID,
      };
      const kept = last && !secrets.includes(name) ? editsOf(last) : [];
      const was = shorten([...kept, edit], known, state.seen[name]);
      const saved = packed(was);
      const change: Change = { ...edit, ...was.pop(), was };
      changes.set(name, change);
      map.set(changedKey(id) + name, { ...saved.pop(), was: saved });
    }
    const versions = new Set([...changes.values()].map(item => item.version));
    // This version cannot know what the values of a newer one mean.
    const newer = [...changes].filter(([, item]) => gt(item.version, version));
    const object = without(
      apply(
        values,
        newer.map(([name]) => [name, { value: start[name] }])
      )
    );

    if (!gt(saved.version, version)) {
      // Kept for what older versions change later, and for them to read.
      const older = new Set([...Object.keys(state.base), ...versions]);
      if (map.has(id)) {
        older.add(saved.version);
      }
      const known = [...older].filter(item => lt(item, version));
      const last = newest(known, version);
      const origin: Origin = {
        text: stableText(object),
        seen: Object.fromEntries(
          [...changes]
            .filter(([, item]) => !gt(item.version, version))
            .map(([name, item]) => [name, nameOf(item)])
        ),
        base: Object.fromEntries(
          known
            .filter(item => versions.has(item) || item === last)
            .map(item => [item, without(settingsBy(doc, id, state, item))])
        ),
      };
      // Always these three. If two members save at once, Yjs then keeps all of
      // them from the same one.
      map.set(id, object);
      map.set(versionKey(id), version);
      map.set(objectKey(id), origin);
    }

    const [set, all] = [changedKey(id), valuesKey(id)];
    for (const key of settingsKeys(doc, id)) {
      const isOld = key.startsWith(set)
        ? !changes.has(key.slice(set.length))
        : key.startsWith(all) && !versions.has(key.slice(all.length));
      const kept = map.get(key);
      if (isOld) {
        map.delete(key);
      } else if (
        key.startsWith(all) &&
        isSettings(kept) &&
        secrets.some(name => Object.hasOwn(kept, name))
      ) {
        map.set(key, without(kept));
      }
    }
    if (versions.has(version)) {
      map.set(all + version, object);
    }
  });
}

export function observeShared(doc: Y.Doc, changed: (ids: string[]) => void) {
  const map = root(doc);
  const observer = ({ keysChanged }: Y.YMapEvent<unknown>) =>
    changed([...new Set([...keysChanged].map(key => key.split('@')[0]))]);
  map.observe(observer);
  return () => map.unobserve(observer);
}
