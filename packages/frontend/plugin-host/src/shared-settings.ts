import { compare, gt, lt, valid } from 'semver';
import type * as Y from 'yjs';

import { copy, type Json, stableText } from './json';

export type Settings = Record<string, Json>;

export const isSettings = (value: unknown): value is Settings =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export const same = (a: unknown, b: unknown) => stableText(a) === stableText(b);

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
// `was` only values.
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

/** How many edits of a setting are kept: fewer if their values are long. */
const isTooMuch = (edits: Edit[]) => {
  const isLongerThan = (length: number) =>
    JSON.stringify(edits).length > length;
  return (
    edits.length > 17 ||
    (edits.length > 9 && isLongerThan(2000)) ||
    (edits.length > 5 && isLongerThan(20_000))
  );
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

function editOf(saved: Settings): Edit {
  const { version, from, at, since, by } = saved;
  return {
    version: savedVersion(version),
    ...valueOf(saved),
    ...(isSettings(from) ? { from: valueOf(from) } : {}),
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
  return last && !('version' in last)
    ? { ...edit, from: valueOf(last), was: [] }
    : { ...edit, was: was.map(editOf) };
}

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

/**
 * Joins edits that are too many, the oldest first. The later one then stands
 * for both, but counts from when the first did: a member who knew only the
 * first and replaced it must not lose that. Whoever changed something in the
 * meantime did not know the later one, so there either may win.
 *
 * Two are not joined if another version changed something between them, or if
 * the later one takes back a part of the first: that still replaces what a
 * newer version had set before, unless an earlier one in the row does. For the
 * same reason the first in a row stays if possible. And the last one that the
 * object has stays, to tell which are new. If none can be joined, the oldest
 * goes.
 */
function shorten(edits: Edit[], all: Edit[][], seen?: string) {
  const result = [...edits];
  // The last change of a setting by a version replaces those before it, so
  // what counts between them does not matter.
  const latest = all.flatMap(item =>
    item.filter(
      ({ version }, index) =>
        !item.slice(index + 1).some(next => next.version === version)
    )
  );
  while (isTooMuch(result)) {
    const follows = result.map((next, index) => {
      const edit = result[index - 1];
      return (
        edit?.version === next.version &&
        !latest.some(
          other =>
            other.version !== next.version &&
            placeOf(other) >= placeOf(edit) &&
            placeOf(other) <= placeOf(next)
        )
      );
    });
    const find = (isLost: (values: unknown[]) => boolean) => {
      const canJoin = follows.map((is, index) => {
        if (!is || nameOf(result[index - 1]) === seen) {
          return false;
        }
        // All values since another version changed something.
        const start = follows.lastIndexOf(false, index);
        const first = result[start].from ?? result[start - 1];
        const all = [first, ...result.slice(start, index + 1)];
        return !isLost(all.map(item => item?.value));
      });
      const third = canJoin.findIndex((is, index) => is && follows[index - 1]);
      return third < 0 ? canJoin.indexOf(true) : third;
    };
    const checks = [
      (all: unknown[]) => takesBack(all.slice(-3)),
      (all: unknown[]) => takesBack(all),
    ];
    if (!result.some(edit => nameOf(edit) === seen)) {
      checks.push(all => takesBack(all, false));
    }
    const found = checks.map(find).find(index => index > 0) ?? -1;
    const at = Math.max(1, found);
    const [edit, { from: before, ...next }] = result.slice(at - 1);
    if (found < 0) {
      // Without the oldest one, the next only needs the value before.
      result.splice(0, 2, { ...next, from: before ?? valueOf(edit) });
    } else {
      const from = edit.from ?? (at > 1 ? undefined : before);
      const since = placeOf(edit);
      result.splice(at - 1, 2, { ...next, ...(from && { from }), since });
    }
  }
  return result;
}

/** The words of a text and what is between them, or the parts of "1x2". */
function partsOf(value: unknown) {
  if (typeof value !== 'string') {
    return value;
  }
  const words = value.match(/[\p{N}\p{L}]+|[^\p{N}\p{L}]+/gu) ?? [];
  return words.length > 1 ? words : (value.match(/\p{N}+|\p{L}+/gu) ?? []);
}

/**
 * Whether the last of these values takes back what the one before it changed in
 * a part, and no earlier one changed that part. The words of two texts may not
 * correspond, and then only `ifUnclear` or a text that returns is a yes.
 */
function takesBack(values: unknown[], ifUnclear = true): boolean {
  const last = values.slice(-3);
  const [from, value, next] = last;
  if (same(from, value) || same(value, next)) {
    return false;
  }
  const parts = values.map(partsOf);
  const [first, second] = parts.slice(-3) as Settings[];
  if (last.every(item => typeof item === 'string')) {
    const lists = parts.filter(Array.isArray);
    if (new Set(lists.map(item => item.length)).size > 1) {
      const isWord = last.every(item => !/[^\p{N}\p{L}]/u.test(item));
      return (!isWord && ifUnclear) || same(from, next);
    }
  }
  const isList = parts.slice(-3).every(Array.isArray);
  const names = Object.keys({ ...first, ...second });
  if (
    (isList || parts.slice(-3).every(isSettings)) &&
    (names.length > 1 || typeof from !== 'string')
  ) {
    return names.some(name =>
      takesBack(
        parts.map(item => (item as Settings | undefined)?.[name]),
        ifUnclear
      )
    );
  }
  return (
    same(from, next) && values.slice(0, -2).every(item => same(item, from))
  );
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
      const change: Change = { ...edit, ...was.pop(), was };
      changes.set(name, change);
      map.set(changedKey(id) + name, change);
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
