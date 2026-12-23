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

/** Settings that one version changed. */
export type Step = {
  version: string;
  /**
   * All its settings, each time with other values that the changed ones had
   * before. What a conversion makes of them shows what depends on the change.
   */
  before: Settings[];
  /** All its settings now. */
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
// Earlier builds saved `<id>@object` as text only, and changes without `at`.
// A plugin ID has no "@", and hosts ignore what they do not know.
type Change = {
  version: string;
  value?: Json;
  /** The last different values that this version had here before. */
  was: { value?: Json }[];
  /** Higher than that of every change that the member knew. */
  at: number;
  /** The Yjs client, because two members can use the same number. */
  by: number;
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
  /** Whether the object has a change. */
  has: (change: [string, Change]) => boolean;
};

/**
 * How many values Change.was keeps. More than one, because a conversion can make
 * the same of several values, and a member may have seen any of them last.
 */
const maxWas = 4;

const root = (doc: Y.Doc) => doc.getMap<unknown>('plugin-settings');
const versionKey = (id: string) => `${id}@version`;
const objectKey = (id: string) => `${id}@object`;
const changedKey = (id: string) => `${id}@set:`;
const valuesKey = (id: string) => `${id}@values:`;

/** Every key that belongs to one plugin. */
export const settingsKeys = (doc: Y.Doc, id: string) =>
  [...root(doc).keys()].filter(key => key === id || key.startsWith(`${id}@`));

const nameOf = ({ at, by }: Change) => `${at}.${by}`;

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
  const has: State['has'] = ([name, change]) =>
    Object.hasOwn(seen, name) && seen[name] === nameOf(change);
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
      const change: [string, Change] = [
        key.slice(prefix.length),
        {
          version: savedVersion(value.version),
          value: value.value,
          was: Array.isArray(value.was) ? value.was.filter(isSettings) : [],
          at: Number(value.at) || 0,
          by: Number(value.by) || 0,
        },
      ];
      last = Math.max(last, change[1].at);
      // Without an origin, a change with a number was made after the object: an
      // earlier build deletes those that it knows when it saves.
      if (isCurrent || ((origin || change[1].at) && !has(change))) {
        changes.set(...change);
      }
    }
  }
  return { saved, base, changes, last, has };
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
  const all = [...state.changes].sort(
    ([, a], [, b]) =>
      a.at - b.at || compare(a.version, b.version) || a.by - b.by
  );
  // The object of a newer version can have changes that the older one lacks. And
  // what the object has counts again after a change that it lacks.
  const first =
    own === undefined ? all.findIndex(change => !state.has(change)) : 0;
  const changes = first < 0 ? [] : all.slice(first);
  const groups: [string, Change][][] = [];
  for (const change of changes) {
    const last = groups.at(-1);
    if (last?.[0][1].version === change[1].version) {
      last.push(change);
    } else {
      groups.push([change]);
    }
  }
  const steps = groups.map((group): Step => {
    const [[, { version: from }]] = group;
    const after = settingsBy(doc, id, state, from);
    const count = Math.max(...group.map(([, { was }]) => was.length));
    const before = Array.from({ length: count }, (_, index) =>
      group.map(([name, { was, value }]): [string, { value?: Json }] => [
        name,
        was.at(-1 - index) ?? was[0] ?? { value },
      ])
    );
    // What the object has, and changes of earlier builds, which have no `was`.
    for (const values of savedBy(doc, id, state, from)) {
      before.push(group.map(([name]) => [name, { value: values[name] }]));
    }
    return {
      version: from,
      before: before.map(items => apply(after, items)),
      after,
      names: group.map(([name]) => name),
    };
  });
  return copy({ saved, steps });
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
    for (const name of new Set([...names, ...secrets])) {
      const last = changes.get(name);
      const value = (from: Settings) =>
        Object.hasOwn(from, name) ? { value: from[name] } : {};
      const was = last?.version === version ? last.was : [];
      const now = value(previous);
      const change: Change = {
        version,
        ...value(values),
        was: secrets.includes(name)
          ? []
          : [...was.filter(item => !same(item, now)), now].slice(-maxWas),
        at: 1 + state.last,
        by: doc.clientID,
      };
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
