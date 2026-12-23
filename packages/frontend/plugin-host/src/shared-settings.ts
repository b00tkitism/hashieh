import { compare, lt, valid } from 'semver';
import type * as Y from 'yjs';

import { copy, type Json } from './json';

export type Settings = Record<string, Json>;

export const isSettings = (value: unknown): value is Settings =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/** Older hosts did not save the version. */
export const savedVersion = (version: unknown) =>
  typeof version === 'string' && valid(version) ? version : '0.0.0';

/** Settings that one version of a plugin saved. */
export type Layer = {
  version: string;
  values: Settings;
  /** Settings that it removed. */
  removed: string[];
};

// The map `plugin-settings` in the root document holds for each plugin:
// - `<id>`: all settings as one object, and `<id>@version`, the version of the
//   plugin that saved it. Older hosts know only these two.
// - `<id>@set:<name>`: one setting that somebody changed. Yjs keeps one value
//   for each key, so only these survive when two members change different
//   settings while apart.
// - `<id>@object`: a copy of the object as JSON. If it differs from the object,
//   an older host has saved since, with all that it knew. Its object then counts
//   and the single settings are out of date.
// A plugin ID has no "@", and hosts ignore what they do not know.
type Changed = { version: string; value?: Json };

const root = (doc: Y.Doc) => doc.getMap<unknown>('plugin-settings');
const versionKey = (id: string) => `${id}@version`;
const objectKey = (id: string) => `${id}@object`;
const changedKey = (id: string) => `${id}@set:`;

/** Every key that belongs to one plugin. */
export const settingsKeys = (doc: Y.Doc, id: string) =>
  [...root(doc).keys()].filter(key => key === id || key.startsWith(`${id}@`));

function readChanged(doc: Y.Doc, id: string) {
  const map = root(doc);
  const changed = new Map<string, Changed>();
  if (map.get(objectKey(id)) !== JSON.stringify(map.get(id))) {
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

/**
 * The saved settings by the version that saved them, oldest first. Without
 * `versions`, for a plugin that converts nothing, all of them are one layer.
 */
export function readShared(doc: Y.Doc, id: string, versions: boolean): Layer[] {
  const map = root(doc);
  const object = map.get(id);
  const base: Layer = {
    version: savedVersion(map.get(versionKey(id))),
    values: isSettings(object) ? copy(object) : {},
    removed: [],
  };
  const layers = new Map([[base.version, base]]);
  for (const [name, { version, value }] of readChanged(doc, id)) {
    let layer = versions ? layers.get(version) : base;
    if (!layer) {
      layer = { version, values: {}, removed: [] };
      layers.set(version, layer);
    }
    if (value === undefined) {
      delete layer.values[name];
      layer.removed.push(name);
    } else {
      layer.values[name] = copy(value);
    }
  }
  return [...layers.values()].sort((a, b) => compare(a.version, b.version));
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
    const current = readChanged(doc, id);
    const prefix = changedKey(id);
    for (const key of settingsKeys(doc, id)) {
      if (!key.startsWith(prefix)) {
        continue;
      }
      const saved = current.get(key.slice(prefix.length));
      if (!saved || (converted && lt(saved.version, version))) {
        map.delete(key);
      }
    }
    // Always all three. If two members save at once, Yjs then keeps the object,
    // the version and the copy of the same one.
    map.set(id, values);
    map.set(versionKey(id), version);
    map.set(objectKey(id), JSON.stringify(values));
    for (const name of names) {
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
