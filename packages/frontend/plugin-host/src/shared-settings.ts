import type * as Y from 'yjs';

import { copy, type Json } from './json';

export type Settings = Record<string, Json>;

export const isSettings = (value: unknown): value is Settings =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** What users changed. Undefined stands for a setting that they removed. */
type Changes = Record<string, Json | undefined>;

/** The changes in each format, the `settingsVersion` of a manifest. */
export type Formats = Map<number, Changes>;

/** JSON has no undefined, so a copy lacks what is removed. */
const present = (values: Changes) => copy(values) as Settings;

/**
 * What counts in one format, the newest first: the changes there, then those in
 * each older format, converted by themselves. A removed setting stays in the
 * list, because it hides the older ones.
 */
export function settingsIn(
  formats: Formats,
  format: number,
  convert: (values: Settings, from: number) => Settings
): Changes[] {
  return [...formats]
    .filter(([from]) => from <= format)
    .sort(([one], [two]) => two - one)
    .map(([from, changes]) => {
      const removed = Object.entries(changes).filter(
        ([, value]) => value === undefined
      );
      const kept = present(changes);
      return {
        ...Object.fromEntries(removed),
        ...(from === format ? kept : convert(kept, from)),
      };
    });
}

/** One object of all, in which the first change of each setting counts. */
export const joined = (newestFirst: Changes[]) =>
  present(
    newestFirst.reduceRight<Changes>(
      (older, changes) => ({ ...older, ...changes }),
      {}
    )
  );

// The map `plugin-settings` in the root document has a key for each setting that
// somebody has changed in a format, `<id>@<format>:<name>`. Yjs merges each key
// on its own, so members who change different settings while apart both keep
// their change, and no format touches another. Separate maps would do the same,
// but nothing tells of a new one without a listener for the whole document.
// Older hosts have one object with all settings under `<id>`, and ignore other
// keys. So does this with those of builds before the first release, such as
// `<id>@set:<name>`. A plugin ID has no "@".
const root = (doc: Y.Doc) => doc.getMap<unknown>('plugin-settings');
const keyOf = (id: string, format: number, name: string) =>
  `${id}@${format}:${name}`;

/** Every key that belongs to one plugin. */
export const settingsKeys = (doc: Y.Doc, id: string) =>
  [...root(doc).keys()].filter(key => key === id || key.startsWith(`${id}@`));

export function readShared(doc: Y.Doc, id: string): Formats {
  const map = root(doc);
  const object = map.get(id);
  const entries = new Map<number, [string, Json | undefined][]>();
  if (isSettings(object) && Object.keys(object).length) {
    entries.set(1, Object.entries(object));
  }
  for (const key of settingsKeys(doc, id)) {
    const [, format, name] =
      /^([1-9]\d*):(.*)$/s.exec(key.slice(id.length + 1)) ?? [];
    if (format) {
      const own = entries.get(Number(format)) ?? [];
      own.push([name, map.get(key) as Json | undefined]);
      entries.set(Number(format), own);
    }
  }
  return new Map(
    Array.from(entries, ([format, own]) => [format, Object.fromEntries(own)])
  );
}

/** Saves what a user changed, and nothing else. */
export function writeShared(
  doc: Y.Doc,
  id: string,
  format: number,
  changes: Record<string, Json | undefined>,
  secrets: string[]
) {
  const map = root(doc);
  doc.transact(() => {
    for (const [name, value] of Object.entries(changes)) {
      map.set(keyOf(id, format, name), value);
    }
    // Saved before the plugin called them secret.
    for (const item of readShared(doc, id).keys()) {
      for (const key of secrets.map(name => keyOf(id, item, name))) {
        if (item <= format && map.has(key)) {
          map.delete(key);
        }
      }
    }
    const object = map.get(id);
    if (
      isSettings(object) &&
      secrets.some(name => Object.hasOwn(object, name))
    ) {
      map.set(id, without(object, secrets));
    }
  });
}

export const without = <T>(values: Record<string, T>, names: string[]) =>
  Object.fromEntries(
    Object.entries(values).filter(([name]) => !names.includes(name))
  );

/** Reports the plugins whose settings changed, here or on another device. */
export function observeShared(doc: Y.Doc, changed: (ids: string[]) => void) {
  const map = root(doc);
  const observer = ({ keysChanged }: Y.YMapEvent<unknown>) =>
    changed([...new Set([...keysChanged].map(key => key.split('@')[0]))]);
  map.observe(observer);
  return () => map.unobserve(observer);
}
