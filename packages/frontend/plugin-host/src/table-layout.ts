import type * as Y from 'yjs';
import { z } from 'zod';

import { unavailable } from './access-session';
import { stale } from './confirmed-change';
import { PluginError } from './errors';
import { richColor } from './rich-text';
import { linesOf } from './tables';

type Block = Y.Map<unknown>;
export type Axis = 'rows' | 'columns';
type Color = z.infer<typeof richColor>;

// Row and column identifiers are segments in the flat table format. Neither
// the field delimiter nor the separator between the two IDs belongs in one.
export const lineId = z.string().regex(/^[A-Za-z0-9_~-]{1,512}$/);
const token = (color: Color) =>
  `var(--affine-v2-table-headerBackground-${color})`;
export const fill = richColor.nullable();
export const width = z.number().finite().min(60).max(4096).nullable();

function background(value: unknown): Color | 'unknown' | null {
  if (value == null) return null;
  return richColor.options.find(color => token(color) === value) ?? 'unknown';
}
type Row = {
  id: string;
  version: string;
  background: ReturnType<typeof background>;
};
type Column = Row & { width: number | null };
export type TablePage<A extends Axis> = {
  axis: A;
  items: A extends 'rows' ? Row[] : Column[];
  nextCursor?: string;
};

function line(block: Block, axis: Axis, id: string) {
  const key = `prop:${axis}.${id}.`;
  const name = key + (axis === 'rows' ? 'rowId' : 'columnId');
  const identity = block._map.get(name);
  const order = block.get(key + 'order');
  if (
    !identity ||
    block.get(name) !== id ||
    typeof order !== 'string' ||
    !order
  )
    throw new PluginError('not_found', 'Table row or column unavailable');
  const fillKey = key + 'backgroundColor';
  return { identity, fillKey, key, background: background(block.get(fillKey)) };
}

/** AFFiNE's row fill is visible only in columns without their own fill. */
export function cellFill(block: Block, rowId: string, columnId: string) {
  const row = line(block, 'rows', rowId);
  const column = line(block, 'columns', columnId);
  return column.background ?? row.background;
}

type Ticket = { items: unknown[]; version: string };
function ticket(previous: Ticket | undefined, items: unknown[]) {
  if (
    previous &&
    items.length === previous.items.length &&
    items.every((value, i) => value === previous.items[i])
  )
    return previous;
  return { items, version: crypto.randomUUID() };
}
type Layout = { revision: number | undefined; ids: string[]; order: Ticket };

/** Index only the requested axis, never the cell text. A row reordering
 * invalidates its cursor. Changes to values and widths do not. */
export function tableLayout() {
  const cache = new WeakMap<Block, Partial<Record<Axis, Layout>>>();
  const styles = new WeakMap<Y.Item, Ticket>();

  function layout(block: Block, axis: Axis, revision: number | undefined) {
    const axes = cache.get(block) ?? {};
    const previous = axes[axis];
    if (revision !== undefined && previous?.revision === revision)
      return previous;
    if (block._map.size > 1_000_000)
      throw new PluginError('limit', 'Table too large to list');
    const order: unknown[] = [];
    const ids = linesOf(block, axis, 20000).map(({ id }) => {
      if (!lineId.safeParse(id).success) throw unavailable();
      const { identity, key } = line(block, axis, id);
      order.push(identity, block._map.get(key + 'order'));
      return id;
    });
    const data = { revision, ids, order: ticket(previous?.order, order) };
    axes[axis] = data;
    cache.set(block, axes);
    return data;
  }

  function current(block: Block, axis: Axis, id: string, scope: string) {
    const row = line(block, axis, id);
    // Deletions can tombstone a register in place. Keep its deletion state
    // and identity, so changing a value and restoring it is still an edit.
    const items: unknown[] = [];
    const widthKey = row.key + 'width';
    const keys = [row.fillKey, row.key + 'order'];
    if (axis === 'columns') keys.push(widthKey);
    for (const key of keys) {
      const item = block._map.get(key);
      items.push(item, item?.deleted);
    }
    const state = ticket(styles.get(row.identity), items);
    styles.set(row.identity, state);
    const info = {
      id,
      version: scope + state.version,
      background: row.background,
    };
    if (axis === 'rows') return info;
    const value = block.get(widthKey) ?? null;
    if (
      value !== null &&
      (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
    )
      throw unavailable();
    return { ...info, width: value };
  }

  function page(
    block: Block,
    revision: number | undefined,
    scope: string,
    axis: Axis,
    limit: number,
    cursor?: string
  ) {
    const { ids, order } = layout(block, axis, revision);
    const prefix = scope + order.version + '/';
    const start = cursor ? Number(cursor.slice(prefix.length)) : 0;
    if (
      cursor &&
      (!Number.isSafeInteger(start) ||
        start <= 0 ||
        start >= ids.length ||
        cursor !== prefix + start)
    )
      throw stale();
    const items = ids
      .slice(start, start + limit)
      .map(id => current(block, axis, id, scope));
    const end = start + items.length;
    return {
      axis,
      items,
      ...(end < ids.length && { nextCursor: prefix + end }),
    };
  }

  function update(
    block: Block,
    scope: string,
    axis: Axis,
    id: string,
    version: string,
    newFill: Color | null | undefined,
    newWidth?: number | null
  ) {
    if (newFill === undefined && newWidth === undefined)
      throw new PluginError('invalid', 'Choose a table style');
    if (current(block, axis, id, scope).version !== version) throw stale();
    const { key, fillKey } = line(block, axis, id);
    function apply(key: string, value: string | number | null) {
      if (value === null) block.delete(key);
      else if (value !== block.get(key)) block.set(key, value);
    }
    if (newFill !== undefined)
      apply(fillKey, newFill === null ? null : token(newFill));
    if (newWidth !== undefined) apply(key + 'width', newWidth);
  }

  return { page, update };
}
