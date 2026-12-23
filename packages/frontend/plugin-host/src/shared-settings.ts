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

/** Settings that one version changed, with all that it had before and after. */
export type Step = {
  version: string;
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
//   before its first change, until the object has them in `base`.
// A plugin ID has no "@", and hosts ignore what they do not know.
type Change = {
  version: string;
  value?: Json;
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
  /** Whether the object has a change. */
  has: (change: [string, Change]) => boolean;
};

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
  const origin = originOf(map.get(objectKey(id)));
  const { seen = {}, base = {} } = origin ?? {};
  const has: State['has'] = ([name, change]) =>
    Object.hasOwn(seen, name) && seen[name] === nameOf(change);
  const changes: State['changes'] = new Map();
  if (origin) {
    // An older host knew only the object, so its own replaces what that had.
    const isCurrent = origin.text === stableText(values);
    const prefix = changedKey(id);
    for (const [key, value] of map) {
      if (key.startsWith(prefix) && isSettings(value)) {
        const change: [string, Change] = [
          key.slice(prefix.length),
          {
            version: savedVersion(value.version),
            value: value.value,
            at: Number(value.at) || 0,
            by: Number(value.by) || 0,
          },
        ];
        if (isCurrent || !has(change)) {
          changes.set(...change);
        }
      }
    }
  }
  return { saved, base, changes, has };
}

function apply(values: Settings, changes: Iterable<[string, Change]>) {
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

/** What a version had before those of its changes that the object lacks. */
function before(doc: Y.Doc, id: string, { saved, base }: State, from: string) {
  if (from === saved.version) {
    return saved.values;
  }
  const values = base[from] ?? root(doc).get(valuesKey(id) + from);
  return isSettings(values) ? values : {};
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
  const changes = [...state.changes]
    // The object of a newer version can have changes that the older one lacks.
    .filter(change => own !== undefined || !state.has(change))
    .sort(
      ([, a], [, b]) =>
        a.at - b.at || compare(a.version, b.version) || a.by - b.by
    );
  const current = new Map<string, Settings>();
  const steps: Step[] = [];
  for (const change of changes) {
    const [name, { version: from }] = change;
    const values = current.get(from) ?? before(doc, id, state, from);
    const after = apply(values, [change]);
    current.set(from, after);
    const last = steps.at(-1);
    if (last?.version === from) {
      last.after = after;
      last.names.push(name);
    } else {
      steps.push({ version: from, before: values, after, names: [name] });
    }
  }
  return copy({ saved, steps });
}

/**
 * Save all settings, of which the user or the plugin changed `names`. `start` is
 * what readShared() begins with, as this version understands it. Nothing keeps a
 * value of `secrets`.
 */
export function writeShared(
  doc: Y.Doc,
  id: string,
  version: string,
  {
    start,
    values,
    names,
    secrets,
  }: {
    start: Settings;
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
    const { saved, changes } = state;
    const old = new Map(changes);
    const at = 1 + Math.max(0, ...[...old.values()].map(change => change.at));
    for (const name of new Set([...names, ...secrets])) {
      const change: Change = {
        version,
        at,
        by: doc.clientID,
        ...(Object.hasOwn(values, name) && { value: values[name] }),
      };
      changes.set(name, change);
      map.set(changedKey(id) + name, change);
    }
    const versions = new Set([...changes.values()].map(item => item.version));

    let { base } = state;
    if (!gt(saved.version, version)) {
      // Kept for what older versions change later, and for them to read.
      const older = new Set([...Object.keys(base), ...versions]);
      if (map.has(id)) {
        older.add(saved.version);
      }
      const known = [...older].filter(item => lt(item, version));
      const last = newest(known, version);
      base = Object.fromEntries(
        known
          .filter(item => versions.has(item) || item === last)
          .map(item => [
            item,
            without(
              apply(
                before(doc, id, state, item),
                [...old].filter(([, change]) => change.version === item)
              )
            ),
          ])
      );
      // This version cannot know what the values of a newer one mean.
      const newer = [...changes].filter(([, item]) =>
        gt(item.version, version)
      );
      const object = apply(
        values,
        newer.map(([name, item]) => [name, { ...item, value: start[name] }])
      );
      const origin: Origin = {
        text: stableText(object),
        seen: Object.fromEntries(
          [...changes]
            .filter(([, item]) => !gt(item.version, version))
            .map(([name, item]) => [name, nameOf(item)])
        ),
        base,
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
        : key.startsWith(all) &&
          (!versions.has(key.slice(all.length)) ||
            Object.hasOwn(base, key.slice(all.length)));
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
    if (
      versions.has(version) &&
      !Object.hasOwn(base, version) &&
      !map.has(all + version)
    ) {
      map.set(all + version, without(start));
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
