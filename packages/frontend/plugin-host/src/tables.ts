import * as Y from 'yjs';

import { PluginError } from './errors';
import { updateText } from './text-diff';
import { writesDirectly } from './transactions';

// AFFiNE stores a table flat: one key for each field of a row or column, and
// one text for each cell, named after both. The order is a fractional index.
export const tableFlavour = 'affine:table';
type Line = { id: string; order: string };
type Block = Y.Map<unknown>;

const digits = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** The index at this place in a new list. */
export function orderAt(index: number) {
  let length = 1;
  let rest = index;
  while (rest >= digits.length ** length) {
    rest -= digits.length ** length;
    length++;
  }
  let value = '';
  for (let i = 0; i < length; i++) {
    value = digits[rest % digits.length] + value;
    rest = Math.floor(rest / digits.length);
  }
  return String.fromCharCode('a'.charCodeAt(0) + length - 1) + value;
}

const compare = (a: Line, b: Line) =>
  a.order < b.order ? -1 : a.order > b.order ? 1 : a.id < b.id ? -1 : 1;

export function linesOf(
  block: Block,
  kind: 'rows' | 'columns',
  limit = Infinity
): Line[] {
  const prefix = `prop:${kind}.`;
  const suffix = '.order';
  const field = kind === 'rows' ? 'rowId' : 'columnId';
  const result: Line[] = [];
  for (const key of block.keys()) {
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
    // Keep in sync with orderedTableLines. A concurrent move and deletion
    // can leave just the order register, which is not a visible line.
    const id = key.slice(prefix.length, -suffix.length);
    const order = block.get(key);
    if (
      !id ||
      block.get(`${prefix}${id}.${field}`) !== id ||
      typeof order !== 'string' ||
      !order
    )
      continue;
    if (result.length >= limit)
      throw new PluginError('limit', 'Too many table rows or columns');
    result.push({ id, order });
  }
  return result.sort(compare);
}

export const cellKey = (rowId: string, columnId: string) =>
  `prop:cells.${rowId}:${columnId}.text`;

/** The text of every cell, row by row. */
export function readTable(block: Block) {
  const columns = linesOf(block, 'columns');
  return linesOf(block, 'rows').map(row =>
    columns.map(column => String(block.get(cellKey(row.id, column.id)) ?? ''))
  );
}

/** Every row as long as the longest one. */
export function rectangle(cells: string[][]) {
  const width = Math.max(1, ...cells.map(row => row.length));
  return cells.map(row => [
    ...row,
    ...Array.from({ length: width - row.length }, () => ''),
  ]);
}

/** The properties of a new table. */
export function tableProps<T>(
  cells: string[][],
  newId: () => string,
  text: (value: string) => T
) {
  const lines = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: newId(),
      order: orderAt(i),
    }));
  const rows = lines(cells.length);
  const columns = lines(cells[0].length);
  return {
    rows: Object.fromEntries(
      rows.map(({ id, order }) => [id, { rowId: id, order }])
    ),
    columns: Object.fromEntries(
      columns.map(({ id, order }) => [id, { columnId: id, order }])
    ),
    cells: Object.fromEntries(
      rows.flatMap((row, y) =>
        columns.map((column, x) => [
          `${row.id}:${column.id}`,
          { text: text(cells[y][x]) },
        ])
      )
    ),
  };
}

/**
 * Give a table these texts by position. Rows and columns are added or removed
 * at the end, and cells that stay the same are not touched.
 */
export function updateTable(
  block: Block,
  cells: string[][],
  newId: () => string
) {
  writesDirectly(block.doc);
  const fit = (kind: 'rows' | 'columns', count: number) => {
    const name = kind === 'rows' ? 'rowId' : 'columnId';
    const lines = linesOf(block, kind);
    for (const { id } of lines.splice(count)) {
      const isOf = (key: string) => {
        const [row, column] = key.slice('prop:cells.'.length, -5).split(':');
        return key.startsWith('prop:cells.')
          ? (kind === 'rows' ? row : column) === id
          : key.startsWith(`prop:${kind}.${id}.`);
      };
      [...block.keys()].filter(isOf).forEach(key => block.delete(key));
    }
    while (lines.length < count) {
      const last = lines.at(-1);
      const line = { id: newId(), order: last ? `${last.order}V` : 'a0' };
      block.set(`prop:${kind}.${line.id}.${name}`, line.id);
      block.set(`prop:${kind}.${line.id}.order`, line.order);
      lines.push(line);
    }
    return lines;
  };
  const rows = fit('rows', cells.length);
  const columns = fit('columns', cells[0].length);
  rows.forEach((row, y) =>
    columns.forEach((column, x) => {
      const key = cellKey(row.id, column.id);
      const text = block.get(key);
      if (text instanceof Y.Text) {
        updateText(text, cells[y][x]);
      } else {
        block.set(key, new Y.Text(cells[y][x]));
      }
    })
  );
}
