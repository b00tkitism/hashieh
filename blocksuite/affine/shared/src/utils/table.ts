type Entry = { order: string; rowId?: string; columnId?: string };
const compare = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1);

/**
 * A table stores its fields independently. A concurrent delete and resize,
 * fill or move can leave a width, color or order without a row or column.
 * Skip incomplete lines without mutating synchronized state. Resolve equal
 * fractional orders by ID so every device and every adapter agrees.
 */
export function orderedTableLines<T extends Entry>(
  data: Record<string, T>,
  field: 'rowId' | 'columnId'
): T[] {
  return Object.entries(data)
    .filter(
      ([id, line]) =>
        id &&
        line?.[field] === id &&
        typeof line.order === 'string' &&
        line.order.length
    )
    .sort(([x, a], [y, b]) => compare(a.order, b.order) || compare(x, y))
    .map(([, line]) => line);
}
