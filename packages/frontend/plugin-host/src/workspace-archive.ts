import type * as Y from 'yjs';

import { heldInfo, readRefs, readWorkspaceRefs, retainBlob } from './blob-refs';
import { copy, type Json } from './json';
import { identifier } from './manifest';

type Saved = {
  version: 1;
  plugins: Record<string, Record<string, Json>>;
  files: Record<string, Json>;
};

const prefix = 'plugin:';

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** What all plugins keep for the workspace, with the files they hold for it. */
export function saveWorkspaceData(root: Y.Doc) {
  const plugins: Saved['plugins'] = {};
  for (const name of root.share.keys()) {
    const id = name.slice(prefix.length);
    if (name.startsWith(prefix) && identifier.safeParse(id).success) {
      const values = root.getMap<Json>(name);
      if (values.size) {
        plugins[id] = copy(Object.fromEntries(values));
      }
    }
  }
  const refs = readWorkspaceRefs(root);
  if (!refs.length && !Object.keys(plugins).length) {
    return;
  }
  const data: Saved = {
    version: 1,
    plugins,
    files: Object.fromEntries(
      refs.map(({ plugin, key, info }) => [`${plugin}:${key}`, info])
    ),
  };
  return { data, blobs: [...new Set(refs.map(({ key }) => key))] };
}

// Shorter words than AFFiNE's IDs could be ordinary text.
const minId = 10;

/**
 * Replace old IDs wherever they occur in a text. Plugins join IDs with any
 * character, also with "-" and "_", which IDs themselves contain.
 */
function idReplacer(ids: ReadonlyMap<string, string>) {
  // An archive can have many thousands of IDs. Look up each position once.
  const starts = new Map<string, [string, string][]>();
  for (const entry of ids) {
    const start = entry[0].slice(0, minId);
    if (start.length === minId) {
      starts.set(start, [...(starts.get(start) ?? []), entry]);
    }
  }
  for (const entries of starts.values()) {
    entries.sort(([a], [b]) => b.length - a.length);
  }
  return (text: string) => {
    let result = '';
    let done = 0;
    let index = 0;
    while (starts.size && index + minId <= text.length) {
      const match = starts
        .get(text.slice(index, index + minId))
        ?.find(([old]) => text.startsWith(old, index));
      if (match) {
        result += text.slice(done, index) + match[1];
        index += match[0].length;
        done = index;
      } else {
        index++;
      }
    }
    return result + text.slice(done);
  };
}

/**
 * Add saved values that the workspace does not have yet. Current values win:
 * they are newer, and every member would lose them. Returns the files to store.
 */
export function restoreWorkspaceData(
  root: Y.Doc,
  data: unknown,
  ids: ReadonlyMap<string, string>
) {
  if (!isObject(data) || data.version !== 1 || !isObject(data.plugins)) {
    throw new Error('Unknown format of plugin workspace data');
  }
  // Import gives documents and blocks new IDs. Plugins build keys such as
  // "<document>:<block>" from them.
  const renamed = idReplacer(ids);
  const rename = (value: Json): Json => {
    if (typeof value === 'string') {
      return renamed(value);
    }
    if (Array.isArray(value)) {
      return value.map(rename);
    }
    return value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value).map(([key, item]) => [
            renamed(key),
            rename(item),
          ])
        )
      : value;
  };
  const { plugins } = data;
  const refs = readRefs(Object.entries(isObject(data.files) ? data.files : {}))
    .filter(({ plugin }) => identifier.safeParse(plugin).success)
    .map(({ plugin, key, info }) => ({
      plugin,
      key,
      info: { ...info, ...heldInfo(root, undefined, plugin, key) },
    }));
  root.transact(() => {
    for (const [id, values] of Object.entries(plugins)) {
      if (!identifier.safeParse(id).success || !isObject(values)) {
        continue;
      }
      const map = root.getMap<Json>(prefix + id);
      for (const [key, value] of Object.entries(copy(values))) {
        const name = renamed(key);
        if (!map.has(name)) {
          map.set(name, rename(value as Json));
        }
      }
    }
    for (const { plugin, key, info } of refs) {
      // Also if the workspace holds the file: another device can be releasing
      // it at the same time.
      retainBlob(root, undefined, plugin, key, info);
    }
  }, 'affine-ext:import');
  return refs.map(({ key, info }) => ({ id: key, type: info.mime }));
}
