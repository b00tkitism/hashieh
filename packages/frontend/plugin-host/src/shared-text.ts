import type * as Y from 'yjs';

import { PluginError } from './errors';
import { updateText } from './text-diff';

// Text that several people edit has a root of its own, so that the first edits
// of two offline devices merge: `ext-text:<plugin>:<key>:<block>`. The key is
// percent-encoded and holds no colon. Records use other roots, because a root
// is either a map or a text for everyone, and older hosts read every root that
// starts with `ext:` as a map.
const prefix = 'ext-text:';
const maxKey = 256;

export const isTextRoot = (name: string) => name.startsWith(prefix);

export function textRoot(plugin: string, block: string, key: string) {
  if (typeof key !== 'string' || !key || key.length > maxKey) {
    throw new PluginError('invalid', 'Invalid text key');
  }
  let encoded: string;
  try {
    encoded = encodeURIComponent(key);
  } catch (cause) {
    throw new PluginError('invalid', 'Invalid text key', { cause });
  }
  return `${prefix}${plugin}:${encoded}:${block}`;
}

export function parseTextRoot(name: string) {
  const [, plugin, encoded, ...rest] = name.split(':');
  if (!isTextRoot(name) || !plugin || !encoded || !rest.length) {
    return undefined;
  }
  try {
    return { plugin, key: decodeURIComponent(encoded), block: rest.join(':') };
  } catch {
    return undefined;
  }
}

type Found = { name: string; plugin: string; key: string };
type Index = { size: number; blocks: Map<string, Found[]> };
const indexes = new WeakMap<Y.Doc, Index>();

/** The roots with text of one block. A note can have thousands of roots. */
function rootsOf(doc: Y.Doc, block: string) {
  let index = indexes.get(doc);
  // Yjs never removes a root.
  if (index?.size !== doc.share.size) {
    index = { size: doc.share.size, blocks: new Map() };
    for (const name of doc.share.keys()) {
      const root = parseTextRoot(name);
      if (root) {
        const found = index.blocks.get(root.block) ?? [];
        found.push({ name, plugin: root.plugin, key: root.key });
        index.blocks.set(root.block, found);
      }
    }
    indexes.set(doc, index);
  }
  return index.blocks.get(block) ?? [];
}

/** The texts of a block that are not empty. */
export const textsOf = (doc: Y.Doc, block: string, plugin?: string) =>
  rootsOf(doc, block).flatMap(root => {
    const value =
      plugin === undefined || root.plugin === plugin
        ? doc.getText(root.name).toString()
        : '';
    return value ? [{ ...root, value }] : [];
  });

export const textEntries = (doc: Y.Doc, block: string, plugin: string) =>
  Object.fromEntries(
    textsOf(doc, block, plugin).map(({ key, value }) => [key, value])
  );

export function writeText(
  doc: Y.Doc,
  plugin: string,
  block: string,
  key: string,
  value: string
) {
  updateText(doc.getText(textRoot(plugin, block, key)), value);
}

export function copyTexts(
  doc: Y.Doc,
  plugin: string,
  from: string,
  to: string
) {
  for (const { key, value } of textsOf(doc, from, plugin)) {
    writeText(doc, plugin, to, key, value);
  }
}

export function clearText(doc: Y.Doc, name: string) {
  const text = doc.getText(name);
  text.delete(0, text.length);
}

export function removeTexts(doc: Y.Doc, block: string, plugin?: string) {
  rootsOf(doc, block)
    .filter(root => plugin === undefined || root.plugin === plugin)
    .forEach(({ name }) => clearText(doc, name));
}

/** Positions refer to the text before all of these edits. */
export type TextChange = { start: number; removed: number; inserted: string };

export function textChanges({ delta }: Pick<Y.YTextEvent, 'delta'>) {
  const changes: TextChange[] = [];
  let position = 0;
  const change = (removed: number, inserted: string) => {
    const last = changes.at(-1);
    if (last && last.start + last.removed === position) {
      last.removed += removed;
      last.inserted += inserted;
    } else {
      changes.push({ start: position, removed, inserted });
    }
    position += removed;
  };
  for (const { retain, insert, delete: removed } of delta) {
    if (retain) {
      position += retain;
    } else if (removed) {
      change(removed, '');
    } else if (typeof insert === 'string') {
      change(0, insert);
    }
  }
  return changes;
}

export type TextReplacement = {
  start: number;
  expected: string;
  replacement: string;
};

/** Apply edits whose positions refer to the text before all of them. */
export function editText(text: Y.Text, edits: TextReplacement[]) {
  const original = text.toString();
  let boundary = Infinity;
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  for (const { start, expected, replacement } of sorted) {
    if (typeof expected !== 'string' || typeof replacement !== 'string') {
      throw new PluginError('invalid', 'Expected text');
    }
    const end = start + expected.length;
    if (!Number.isInteger(start) || start < 0 || end > original.length) {
      throw new PluginError('invalid', 'Text range out of bounds');
    }
    if (start === boundary || end > boundary) {
      throw new PluginError('invalid', 'Overlapping edits');
    }
    if (original.slice(start, end) !== expected) {
      throw new PluginError('stale', 'Text changed');
    }
    boundary = start;
  }
  for (const { start, expected, replacement } of sorted) {
    text.insert(start, replacement);
    text.delete(start + replacement.length, expected.length);
  }
}
