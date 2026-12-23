import { compare, lt, valid } from 'semver';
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
export type Layer = {
  version: string;
  values: Settings;
  /**
   * If given, only these were changed or removed, and the other values are what
   * that version had beside them.
   */
  changed?: string[];
};

// The map `plugin-settings` in the root document holds for each plugin:
// - `<id>`: all settings as one object, and `<id>@version`, the version of the
//   plugin that saved it. Older hosts know only these two.
// - `<id>@set:<name>`: one setting that somebody changed. Yjs keeps one value
//   for each key, so only these survive when two members change different
//   settings while apart.
// - `<id>@object`: the object as text. If it does not fit the object, an older
//   host has saved since, with all that it knew. Its object then counts and the
//   single settings are out of date.
// - `<id>@values:<version>`: all settings as that version of the plugin last
//   saved them, while single settings of that version are left. If the object of
//   another version wins, `migrateSettings` still gets complete settings.
// A plugin ID has no "@", and hosts ignore what they do not know.
type Changed = { version: string; value?: Json };

const root = (doc: Y.Doc) => doc.getMap<unknown>('plugin-settings');
const versionKey = (id: string) => `${id}@version`;
const objectKey = (id: string) => `${id}@object`;
const changedKey = (id: string) => `${id}@set:`;
const valuesKey = (id: string) => `${id}@values:`;

/** Every key that belongs to one plugin. */
export const settingsKeys = (doc: Y.Doc, id: string) =>
  [...root(doc).keys()].filter(key => key === id || key.startsWith(`${id}@`));

function readChanged(doc: Y.Doc, id: string) {
  const map = root(doc);
  const changed = new Map<string, Changed>();
  if (map.get(objectKey(id)) !== stableText(map.get(id))) {
    return changed;
  }
  const prefix = changedKey(id);
  for (const [key, value] of map) {
    if (key.startsWith(prefix) && isSettings(value)) {
      changed.set(key.slice(prefix.length), {
        version: savedVersion(value.version),
        value: value.value,
      });
    }
  }
  return changed;
}

function apply(values: Settings, changes: Iterable<[string, Changed]>) {
  for (const [name, { value }] of changes) {
    if (value === undefined) {
      delete values[name];
    } else {
      values[name] = copy(value);
    }
  }
}

/**
 * The saved settings: first the object that all members have, then what each
 * version changed, oldest first. A newer version that saves its settings takes
 * over older changes and deletes them, so those that are left were made at the
 * same time, and the object does not have them. Without `versions`, for a plugin
 * that converts nothing, everything is in the first layer.
 */
export function readShared(doc: Y.Doc, id: string, versions: boolean): Layer[] {
  const map = root(doc);
  const saved = (key: string) => {
    const values = map.get(key);
    return isSettings(values) ? copy(values) : {};
  };
  const base: Layer = {
    version: savedVersion(map.get(versionKey(id))),
    values: saved(id),
  };
  const all = [...readChanged(doc, id)];
  if (!versions || all.every(([, { version }]) => version === base.version)) {
    apply(base.values, all);
    return [base];
  }
  const layers = [...new Set(all.map(([, { version }]) => version))]
    .sort(compare)
    .map((version): Layer => {
      const changes = all.filter(([, change]) => change.version === version);
      const values =
        version === base.version ? base.values : saved(valuesKey(id) + version);
      apply(values, changes);
      return { version, values, changed: changes.map(([name]) => name) };
    });
  return [base, ...layers];
}

/**
 * Save all settings, of which the user or the plugin changed `names`. Pass
 * `converted` if `values` holds what this version made of older settings.
 */
export function writeShared(
  doc: Y.Doc,
  id: string,
  { version, converted }: { version: string; converted: boolean },
  values: Settings,
  names: Iterable<string>
) {
  const map = root(doc);
  doc.transact(() => {
    const prefix = changedKey(id);
    const changed = new Set(names);
    const versions = new Set<string>();
    const current = readChanged(doc, id);
    for (const [name, saved] of current) {
      if (converted && lt(saved.version, version)) {
        current.delete(name);
      } else if (!changed.has(name)) {
        versions.add(saved.version);
      }
    }
    for (const key of settingsKeys(doc, id)) {
      if (
        key.startsWith(prefix)
          ? !current.has(key.slice(prefix.length))
          : key.startsWith(valuesKey(id)) &&
            !versions.has(key.slice(valuesKey(id).length))
      ) {
        map.delete(key);
      }
    }
    // Always these three. If two members save at once, Yjs then keeps the object,
    // the version and the copy of the same one.
    map.set(id, values);
    map.set(versionKey(id), version);
    map.set(objectKey(id), stableText(values));
    map.set(valuesKey(id) + version, values);
    for (const name of changed) {
      map.set(prefix + name, {
        version,
        ...(Object.hasOwn(values, name) && { value: values[name] }),
      });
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
