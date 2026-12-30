import * as Y from 'yjs';

import { backlinkTarget } from '../../core/src/modules/doc-link/backlink-target';
import { PluginError } from './errors';
import { validId } from './reviewed-note';

export const missingLink = () =>
  new PluginError('stale', 'Read the backlinks again');
const limit = () =>
  new PluginError('limit', 'This source is too large to follow');
const max = 200000;
type Block = Y.Map<unknown>;

function property(value: unknown, key: string): unknown {
  if (value instanceof Y.Map) return value.get(key);
  if (value && typeof value === 'object')
    return (value as Record<string, unknown>)[key];
  return;
}

/** An index row may lag edits. Check actual inline, table, database and card
 * references in one source note before opening it. Never follow a caller's
 * choice of mode, database or whiteboard note. */
export function sourceLocation(body: Y.Doc, target: string, id: string) {
  const blocks = body.getMap<Block>('blocks');
  const block = blocks.get(id);
  if (!(block instanceof Y.Map) || block.get('sys:id') !== id)
    throw missingLink();
  let budget = max;
  function consume(count = 1) {
    if ((budget -= count) < 0) throw limit();
  }
  function references(value: unknown) {
    const text = value instanceof Y.Text ? value : property(value, 'yText');
    if (text instanceof Y.Text) {
      let active = false;
      for (let item = text._start; item; item = item.right) {
        consume();
        if (item.deleted) continue;
        if (item.content instanceof Y.ContentFormat) {
          if (item.content.key === 'reference')
            active = property(item.content.value, 'pageId') === target;
        } else if (active && item.countable) return true;
      }
    } else if (property(value, '$blocksuite:internal:text$')) {
      const delta = property(value, 'delta');
      if (Array.isArray(delta) || delta instanceof Y.Array) {
        for (const entry of delta) {
          consume();
          const attrs = property(entry, 'attributes');
          if (property(property(attrs, 'reference'), 'pageId') === target)
            return true;
        }
      }
    }
    return false;
  }
  const flavour = block.get('sys:flavour');
  function linked(source: Block) {
    if (
      flavour === 'affine:embed-linked-doc' ||
      flavour === 'affine:embed-synced-doc'
    )
      return source.get('prop:pageId') === target;
    if (flavour === 'affine:table') {
      for (const [key, value] of source) {
        consume();
        if (
          key.startsWith('prop:cells.') &&
          key.endsWith('.text') &&
          references(value)
        )
          return true;
      }
      return false;
    }
    if (flavour === 'affine:database') {
      const cells = source.get('prop:cells');
      if (!(cells instanceof Y.Map)) return false;
      const rows = source.get('sys:children');
      if (!(rows instanceof Y.Array)) return false;
      const columns = source.get('prop:columns');
      if (!(columns instanceof Y.Array)) return false;
      const live = new Set<string>();
      for (const column of columns) {
        consume();
        const key = property(column, 'id');
        if (typeof key === 'string') live.add(key);
      }
      for (const rowId of rows) {
        consume();
        const row = cells.get(rowId);
        if (!(row instanceof Y.Map) || !blocks.has(rowId)) continue;
        for (const [key, cell] of row) {
          consume();
          if (live.has(key) && references(property(cell, 'value'))) return true;
        }
      }
      return false;
    }
    return references(source.get('prop:text'));
  }
  if (!linked(block)) throw missingLink();
  // Reject detached subtrees and ambiguous parents after concurrent moves.
  const parents = new Map<string, string | null>();
  for (const [key, value] of blocks) {
    consume();
    if (!(value instanceof Y.Map)) continue;
    const children = value.get('sys:children');
    if (!(children instanceof Y.Array)) continue;
    for (const child of children) {
      consume();
      parents.set(child, parents.has(child) ? null : key);
    }
  }
  const parentBlockId = parents.get(id);
  if (!validId(parentBlockId)) throw missingLink();
  const parentFlavour = blocks.get(parentBlockId)?.get('sys:flavour');
  let current: string = parentBlockId;
  let noteBlockId: string | undefined;
  let displayMode = 'edgeless';
  for (let depth = 0; depth <= 128; depth++) {
    const ancestor = blocks.get(current);
    if (!(ancestor instanceof Y.Map) || ancestor.get('sys:id') !== current)
      throw missingLink();
    const kind = ancestor.get('sys:flavour');
    if (kind === 'affine:page')
      return backlinkTarget({
        blockId: id,
        displayMode,
        noteBlockId,
        parentBlockId,
        parentFlavour:
          typeof parentFlavour === 'string' ? parentFlavour : undefined,
      });
    if (kind === 'affine:edgeless-text') {
      noteBlockId = current;
      displayMode = 'edgeless';
    } else if (kind === 'affine:note' && !noteBlockId) {
      noteBlockId = current;
      displayMode =
        ancestor.get('prop:displayMode') === 'edgeless' ? 'edgeless' : 'page';
    }
    const next = parents.get(current);
    if (!validId(next)) throw missingLink();
    current = next;
  }
  throw limit();
}
