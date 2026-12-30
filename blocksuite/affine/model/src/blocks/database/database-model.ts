import type { Text } from '@blocksuite/store';
import {
  BlockModel,
  BlockSchemaExtension,
  defineBlockSchema,
} from '@blocksuite/store';

import type {
  ColumnDataType,
  SerializedCells,
  ViewBasicDataType,
} from './types.js';

export type DatabaseBlockProps = {
  views: ViewBasicDataType[];
  /** Tab order is independent of each view's settings. */
  viewOrder?: string[];
  title: Text;
  cells: SerializedCells;
  columns: Array<ColumnDataType>;
  comments?: Record<string, boolean>;
};

/** A move must not replace the shared settings of a view. Concurrent
 * insertions absent from the last saved order stay in their natural order. */
export function orderedDatabaseViews<T>(
  views: T[],
  order: readonly string[] | undefined,
  id: (item: T) => string
): T[] {
  if (!Array.isArray(order) || !order.length) return views;
  const rank = new Map(order.map((key, index) => [key, index]));
  return [...views].sort(
    (a, b) =>
      (rank.get(id(a)) ?? order.length) - (rank.get(id(b)) ?? order.length)
  );
}

export class DatabaseBlockModel extends BlockModel<DatabaseBlockProps> {}

export const DatabaseBlockSchema = defineBlockSchema({
  flavour: 'affine:database',
  props: (internal): DatabaseBlockProps => ({
    views: [],
    viewOrder: undefined,
    title: internal.Text(),
    cells: Object.create(null),
    columns: [],
    comments: undefined,
  }),
  metadata: {
    role: 'hub',
    version: 3,
    parent: ['affine:note'],
    children: ['affine:paragraph', 'affine:list'],
  },
  toModel: () => new DatabaseBlockModel(),
});

export const DatabaseBlockSchemaExtension =
  BlockSchemaExtension(DatabaseBlockSchema);
