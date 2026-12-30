import * as Y from 'yjs';

import { unavailable } from './access-session';
import { PluginError } from './errors';
import { validId } from './reviewed-note';

type Block = Y.Map<unknown>;
type Level = 1 | 2 | 3 | 4 | 5 | 6;
type Ancestor = { id: string; hidden: boolean; previous: Ancestor | null };
export type OutlineRow = {
  id: string;
  level: Level;
  depth: number;
  parentId: string | null;
  collapsed: boolean;
  ancestors: Ancestor | null;
};
export type Heading = Omit<OutlineRow, 'ancestors'> & {
  docId: string;
  version: string;
  text: string;
  truncated: boolean;
  hidden: boolean;
};
export const outlineChanged = () =>
  new PluginError('stale', 'Read the current outline again');
const limit = () =>
  new PluginError('limit', 'This note is too large to outline');
const maxBlocks = 200000;
const maxDepth = 128;
const maxTitle = 1024;
// Match the native plain-text projection without joining a very long
// title just to obtain a short outline label.
function title(value: unknown) {
  if (!(value instanceof Y.Text)) return '';
  let result = '';
  let budget = maxBlocks;
  for (let item = value._start; item; item = item.right) {
    if (--budget < 0) throw limit();
    if (item.deleted || !(item.content instanceof Y.ContentString)) continue;
    result += item.content.str.slice(0, maxTitle + 1 - result.length);
    if (result.length > maxTitle) break;
  }
  return result;
}

/** Follow page order, ignoring detached blocks and whiteboard-only notes.
 * Each sibling list has its own heading stack: a heading ends at the next
 * sibling of equal or higher rank. A physical child cannot end its parent's
 * section. Only identifiers and structure are indexed, never the text. */
export function outlineIndex(
  body: Y.Doc,
  targetId?: string,
  visit?: (block: Block, position: Pick<OutlineRow, 'id' | 'ancestors'>) => void
) {
  let target: Pick<OutlineRow, 'id' | 'ancestors'> | undefined;
  const blocks = body.getMap<Block>('blocks');
  if (blocks.size > maxBlocks) throw limit();
  let remaining = maxBlocks;
  function children(block: Block) {
    const value = block.get('sys:children');
    if (value === undefined) return [];
    if (!(value instanceof Y.Array)) throw unavailable();
    remaining -= value.length;
    if (remaining < 0) throw limit();
    return value.toArray() as string[];
  }
  let page: Block | undefined;
  for (const block of blocks.values()) {
    if (!(block instanceof Y.Map) || block.get('sys:flavour') !== 'affine:page')
      continue;
    if (page) throw unavailable();
    page = block;
  }
  if (!page) throw unavailable();
  const rows: OutlineRow[] = [];
  const positions = new Map<string, number>();
  const seen = new Set<string>();
  type Section = { row: OutlineRow; path: Ancestor };
  function scan(
    ids: string[],
    parent: OutlineRow | null,
    inherited: Ancestor | null,
    level: number
  ) {
    if (level > maxDepth) throw limit();
    const stack: Section[] = [];
    for (const id of ids) {
      if (!validId(id) || seen.has(id)) throw unavailable();
      seen.add(id);
      const block = blocks.get(id);
      // A reference to a concurrently removed block carries no content.
      if (!block) continue;
      if (!(block instanceof Y.Map) || block.get('sys:id') !== id)
        throw unavailable();
      const flavour = block.get('sys:flavour');
      if (
        flavour !== 'affine:paragraph' &&
        flavour !== 'affine:list' &&
        flavour !== 'affine:callout'
      ) {
        const ancestors = stack.at(-1)?.path ?? inherited;
        if (flavour === 'affine:code') visit?.(block, { id, ancestors });
        if (id === targetId) target = { id, ancestors };
        continue;
      }
      const type = block.get('prop:type');
      const rank =
        flavour === 'affine:paragraph' &&
        typeof type === 'string' &&
        /^h[1-6]$/.test(type)
          ? (Number(type[1]) as Level)
          : null;
      if (rank)
        while (stack.length && stack[stack.length - 1].row.level >= rank)
          stack.pop();
      let previous = stack.at(-1)?.path ?? inherited;
      if (flavour === 'affine:paragraph' || flavour === 'affine:list')
        visit?.(block, { id, ancestors: previous });
      if (id === targetId) target = { id, ancestors: previous };
      let enclosing = stack.at(-1)?.row ?? parent;
      const collapsed = block.get('prop:collapsed') === true;
      if (rank) {
        const row: OutlineRow = {
          id,
          level: rank,
          depth: enclosing ? enclosing.depth + 1 : 0,
          parentId: enclosing?.id ?? null,
          collapsed,
          ancestors: previous,
        };
        positions.set(id, rows.length);
        rows.push(row);
        enclosing = row;
        previous = { id, hidden: collapsed || !!previous?.hidden, previous };
        stack.push({ row, path: previous });
      } else if (flavour === 'affine:list') {
        previous = { id, hidden: collapsed || !!previous?.hidden, previous };
      }
      const nested = children(block);
      if (nested.length) scan(nested, enclosing, previous, level + 1);
    }
  }
  for (const key of children(page)) {
    const note = blocks.get(key);
    if (!(note instanceof Y.Map) || note.get('sys:flavour') !== 'affine:note')
      continue;
    const mode = note.get('prop:displayMode');
    if (mode !== undefined && mode !== 'both' && mode !== 'doc') continue;
    scan(children(note), null, null, 0);
  }
  return { rows, positions, target };
}

export function heading(
  body: Y.Doc,
  docId: string,
  version: string,
  row: OutlineRow
): Heading {
  const { ancestors, ...entry } = row;
  const block = body.getMap<Block>('blocks').get(row.id);
  if (!block) throw outlineChanged();
  const value = block.get('prop:text');
  const label = title(value);
  const truncated = label.length > maxTitle;
  let text = truncated ? label.slice(0, maxTitle) : label;
  if (truncated && /[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
  return {
    ...entry,
    docId,
    version,
    hidden: !!ancestors?.hidden,
    text,
    truncated,
  };
}
