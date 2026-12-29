import { z } from 'zod';

import type { Column } from './database-columns';
import { PluginError } from './errors';

const key = z.string().min(1).max(256);
const statistic = z.enum([
  'count-all',
  'count-values',
  'count-unique-values',
  'count-empty',
  'count-not-empty',
  'percent-empty',
  'percent-not-empty',
  'sum',
  'average',
  'median',
  'min',
  'max',
  'range',
]);
const numeric = new Set(['sum', 'average', 'median', 'min', 'max', 'range']);
const field = z
  .object({
    id: key,
    width: z.number().finite().max(4096).min(1).optional(),
    visible: z.boolean().optional(),
    statistic: statistic.nullable().optional(),
  })
  .strict();
export const layoutChange = z
  .object({
    order: z.array(key).max(513).optional(),
    columns: z.array(field).max(513).optional(),
    cardTitle: key.nullable().optional(),
    cardIcon: z.boolean().optional(),
  })
  .strict();
const stored = z
  .array(
    z
      .object({
        id: key,
        width: z.number().finite().positive().nullish(),
        hide: z.boolean().nullish(),
        statCalcType: z.string().max(256).nullish(),
      })
      .passthrough()
  )
  .max(1024);
const header = z
  .object({
    titleColumn: key.nullish(),
    iconColumn: key.nullish(),
  })
  .passthrough();
type Data = Record<string, unknown>;
type Field = z.infer<typeof stored>[number];
type LayoutField = {
  id: string;
  visible: boolean;
  width?: number;
  statistic?: z.infer<typeof statistic> | null;
};
type Layout = {
  columns: LayoutField[];
  cardTitle?: string | null;
  cardIcon?: boolean;
};

const bad = (message: string) => new PluginError('invalid', message);
const unavailable = () =>
  new PluginError('unavailable', 'Unsupported database layout');
const missing = () => new PluginError('not_found', 'Unknown layout column');
const defaultWidth = (column: Column) => (column.type === 'title' ? 260 : 180);

function inspect(raw: Data, columns: Column[]) {
  const values = stored.safeParse(raw.columns ?? []);
  const table = raw.mode === 'table';
  if (!values.success || (!table && raw.mode !== 'kanban')) return;
  const schema = new Map(columns.map(column => [column.id, column]));
  const fields = new Map<string, Field>();
  for (const column of values.data) {
    if (fields.has(column.id)) return;
    fields.set(column.id, column);
  }
  const visible = new Map<string, LayoutField>();
  for (const id of new Set([...fields.keys(), ...schema.keys()])) {
    const column = schema.get(id);
    if (!column) continue;
    const value = fields.get(id);
    const item: LayoutField = { id, visible: !value?.hide };
    if (table) {
      item.width = value?.width ?? defaultWidth(column);
      const stat = statistic.safeParse(value?.statCalcType);
      if (value?.statCalcType == null) item.statistic = null;
      else if (stat.success) item.statistic = stat.data;
    }
    visible.set(id, item);
  }
  const layout: Layout = { columns: [...visible.values()] };
  if (!table) {
    const card = header.safeParse(raw.header);
    if (!card.success) return;
    const { titleColumn, iconColumn } = card.data;
    // Let an explicit card title repair a previously deleted property.
    layout.cardTitle =
      titleColumn && schema.has(titleColumn) ? titleColumn : null;
    if (iconColumn == null || iconColumn === 'type')
      layout.cardIcon = !!iconColumn;
  }
  return { fields, schema, table, visible, layout };
}

export function readLayout(raw: Data, columns: Column[]) {
  return inspect(raw, columns)?.layout ?? null;
}

/** Prepare detached settings. No plugin-supplied native data is accepted. */
export function saveLayout(
  raw: Data,
  columns: Column[],
  change: z.infer<typeof layoutChange>
) {
  const data = inspect(raw, columns);
  if (!data) throw unavailable();
  const { fields, table, schema, visible, layout } = data;
  const { cardTitle, cardIcon, order } = change;
  const proposed: Data = {};
  if (cardTitle !== undefined || cardIcon !== undefined) {
    if (table) throw unavailable();
    const card = { ...(raw.header as Data) };
    if (cardTitle === null) delete card.titleColumn;
    else if (cardTitle !== undefined) {
      const field = schema.get(cardTitle);
      if (!field) throw missing();
      if (!['title', 'rich-text', 'text'].includes(field.type))
        throw unavailable();
      card.titleColumn = field.id;
    }
    if (cardIcon !== undefined) {
      if (layout.cardIcon === undefined) throw unavailable();
      if (cardIcon) card.iconColumn = 'type';
      else delete card.iconColumn;
    }
    proposed.header = card;
  }
  if (order) {
    if (new Set(order).size !== order.length || order.length !== schema.size)
      throw bad('List each column once in layout order');
    if (order.some(id => !schema.has(id))) throw missing();
  }
  const changed = new Set<string>();
  for (const item of change.columns ?? []) {
    const { id, width, visible: show, statistic: stat } = item;
    const field = schema.get(id);
    const current = visible.get(id);
    if (!field || !current) throw missing();
    if (changed.has(id)) throw bad('Duplicate layout column');
    changed.add(id);
    const next: Field = fields.get(id) ?? { id };
    if (show !== undefined && show !== current.visible) next.hide = !show;
    if (width !== undefined) {
      if (!table) throw unavailable();
      if (width < (field.type === 'checkbox' ? 34 : 100))
        throw bad('Column is narrower than its native minimum');
      next.width = width;
    }
    if (stat !== undefined) {
      if (!table || current.statistic === undefined) throw unavailable();
      if (
        stat &&
        numeric.has(stat) &&
        !['number', 'progress'].includes(field.type)
      )
        throw bad('This statistic requires a numeric column');
      if (stat === null) delete next.statCalcType;
      else next.statCalcType = stat;
    }
    if (show !== undefined) current.visible = show;
    fields.set(id, next);
  }
  if (order || changed.size) {
    if (table && !layout.columns.some(field => field.visible))
      throw bad('Keep at least one visible column');
    const next = (order ?? [...visible.keys()]).map(id => {
      const saved = fields.get(id) ?? { id };
      const current = visible.get(id);
      if (table && saved.width == null) saved.width = current?.width;
      return saved;
    });
    // Preserve entries from unrecognized or concurrently detached properties.
    proposed.columns = [
      ...next,
      ...[...fields.values()].filter(item => !schema.has(item.id)),
    ];
  }
  return proposed;
}
