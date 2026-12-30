import { z } from 'zod';

import type { Column } from './database-columns';
import { PluginError } from './errors';

const formats = {
  relative: 'date-relative',
  day: 'date-day',
  weekSunday: 'date-week-sun',
  weekMonday: 'date-week-mon',
  month: 'date-month',
  year: 'date-year',
} as const;
type Interval = keyof typeof formats;
const key = z.string().min(1).max(256);
const group = z
  .object({
    type: z.literal('groupBy'),
    columnId: key,
    name: key.optional(),
    hideEmpty: z.boolean().optional(),
    sort: z.object({ desc: z.boolean() }).passthrough().optional(),
  })
  .passthrough();
const properties = z
  .array(
    z
      .object({
        key,
        hide: z.boolean().optional(),
        implicitOrder: z.boolean().optional(),
        manuallyCardSort: z.array(key).optional(),
      })
      .passthrough()
  )
  .max(2048);
const keys = z.array(key).max(2048);
export const groupingChange = z
  .object({
    columnId: key,
    interval: z
      .enum(['relative', 'day', 'weekSunday', 'weekMonday', 'month', 'year'])
      .optional(),
    direction: z.enum(['asc', 'desc']).optional(),
    showEmpty: z.boolean().optional(),
    order: keys.optional(),
    hidden: keys.optional(),
  })
  .strict()
  .nullable();

type Settings = Record<string, unknown>;
type Grouping = {
  columnId: string;
  interval?: Interval;
  direction: 'asc' | 'desc';
  showEmpty: boolean;
  order: string[];
  hidden: string[];
};
const unavailable = () =>
  new PluginError('unavailable', 'Unsupported database grouping');
const bad = (message: string) => new PluginError('invalid', message);
const kinds = new Map([
  ['select', 'select'],
  ['multi-select', 'multi-select'],
  ['checkbox', 'boolean'],
  ['number', 'number'],
  ['rich-text', 'text'],
  ['title', 'text'],
  ['date', 'date-relative'],
]);
const choices = (type: string) => type === 'select' || type === 'multi-select';
function defaults(column: Column) {
  if (choices(column.type))
    // GroupTrait enumerates its own keys. Integer option IDs sort first.
    return Object.keys(
      Object.fromEntries(
        ['Ungroups', ...(column.options?.map(opt => opt.id) ?? [])].map(id => [
          id,
          true,
        ])
      )
    );
  if (column.type === 'checkbox') return ['true', 'false'];
  return [];
}
function known(column: Column, id: string, ids: Set<string>) {
  if (ids.has(id)) return true;
  if (column.type === 'checkbox' || choices(column.type)) return false;
  if (id === 'Ungroups') return true;
  if (column.type === 'number')
    return /^g:-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/.test(id);
  if (column.type === 'date')
    return /^-?\d{1,16}$|^(?:today|tomorrow|yesterday|(?:next|last)(?:7|30))$/.test(
      id
    );
  return /^[a-z0-9]{1,7}$/.test(id);
}
function decode(raw: Settings, columns: Column[]) {
  if (raw.groupBy == null) return raw.mode === 'table' ? null : undefined;
  const parsed = group.safeParse(raw.groupBy);
  const props = properties.safeParse(raw.groupProperties ?? []);
  if (!parsed.success || !props.success) return;
  const value = parsed.data;
  const column = columns.find(c => c.id === value.columnId);
  if (!column || !kinds.has(column.type)) return;
  const name = value.name ?? kinds.get(column.type);
  const interval =
    column.type === 'date'
      ? name === 'date'
        ? 'relative'
        : (Object.keys(formats) as Interval[]).find(
            key => formats[key] === name
          )
      : undefined;
  if (column.type === 'date' ? !interval : name !== kinds.get(column.type))
    return;
  const saved = props.data.map(p => p.key);
  if (new Set(saved).size !== saved.length) return;
  const all = new Set(defaults(column));
  const active = props.data.filter(item => known(column, item.key, all));
  const config: Grouping = {
    columnId: value.columnId,
    ...(interval && { interval }),
    direction: value.sort?.desc ? 'desc' : 'asc',
    showEmpty:
      value.hideEmpty === undefined
        ? raw.mode === 'kanban' && choices(column.type)
        : !value.hideEmpty,
    order: interval
      ? []
      : [
          ...new Set([
            ...active.filter(item => !item.implicitOrder).map(item => item.key),
            ...all,
          ]),
        ],
    hidden: active.filter(item => item.hide).map(item => item.key),
  };
  return { config, group: value, props: props.data };
}

export function readGrouping(
  raw: Settings,
  columns: Column[]
): Grouping | null | undefined {
  const view = decode(raw, columns);
  return view && view.config;
}

/** Order and per-group properties use the same native array. Reordering
 * existing groups keeps their manual row positions and unrecognized fields. */
export function saveGrouping(
  raw: Settings,
  columns: Column[],
  change: z.infer<typeof groupingChange>
): Settings {
  const current = decode(raw, columns);
  if (current === undefined) {
    // A deleted or converted column can leave a well-formed but unusable
    // descriptor behind. Allow an explicit replacement, never a partial guess.
    const orphan = group.safeParse(raw.groupBy);
    if (
      !orphan.success ||
      columns.some(
        c =>
          c.id === orphan.data.columnId &&
          kinds.get(c.type) === orphan.data.name
      )
    )
      throw unavailable();
  }
  if (!change) {
    if (raw.mode !== 'table') throw unavailable();
    return current !== null ? { groupBy: undefined, groupProperties: [] } : {};
  }
  const column = columns.find(c => c.id === change.columnId);
  if (!column) throw new PluginError('not_found', 'Unknown grouping column');
  const kind = kinds.get(column.type);
  if (
    !kind ||
    (raw.mode === 'kanban' &&
      !choices(column.type) &&
      column.type !== 'checkbox')
  )
    throw unavailable();
  if (change.interval && column.type !== 'date')
    throw bad('Date interval requires a date column');
  const prior = current?.config;
  const sameColumn = column.id === prior?.columnId;
  const interval =
    column.type === 'date'
      ? (change.interval ?? ((sameColumn && prior?.interval) || 'relative'))
      : undefined;
  const keep = sameColumn && prior?.interval === interval;
  const next = {
    ...(keep && current?.group),
    type: 'groupBy',
    columnId: column.id,
    name: interval ? formats[interval] : kind,
    hideEmpty: !(
      change.showEmpty ??
      (keep ? prior.showEmpty : raw.mode === 'kanban' && choices(column.type))
    ),
    sort: {
      ...(keep && current?.group.sort),
      desc: (change.direction ?? (keep ? prior.direction : 'asc')) === 'desc',
    },
  };
  const proposal: Settings = { groupBy: next };
  if (keep && !change.order && !change.hidden) return proposal;
  const entries = keep && current ? current.props : [];
  const previous = new Map(entries.map(item => [item.key, item]));
  const allowed = new Set(defaults(column));
  for (const list of [change.order, change.hidden]) {
    if (!list) continue;
    if (new Set(list).size !== list.length) throw bad('Duplicate group key');
    for (const id of list) {
      if (!known(column, id, allowed))
        throw new PluginError('not_found', 'Unknown group key');
    }
  }
  if (interval && change.order?.length) throw unavailable();
  const hidden = change.hidden && new Set(change.hidden);
  const explicit = new Set(change.order);
  const order = new Set([
    ...(change.order ?? []),
    ...previous.keys(),
    ...(hidden ?? []),
  ]);
  if (order.size > 2048)
    throw new PluginError('limit', 'Too many group settings');
  proposal.groupProperties = [...order].map(key => {
    const item = previous.get(key) ?? { key, manuallyCardSort: [] };
    if (explicit.has(key)) delete item.implicitOrder;
    else if (!previous.has(key)) item.implicitOrder = true;
    if (hidden && known(column, key, allowed)) item.hide = hidden.has(key);
    return item;
  });
  return proposal;
}
