import { z } from 'zod';

import { parse, PluginError } from './errors';
import { validId } from './reviewed-note';

const id = z.string().regex(/^[A-Za-z][\w.-]{0,63}$/);
const doc = z.string().refine(validId);
const text = z
  .string()
  .max(128)
  .regex(/^[^\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]*$/u);
const title = text.refine(value => !!value.trim());
const column = z
  .object({
    id,
    title,
    type: z.enum(['text', 'number']),
    sortable: z.boolean().optional(),
  })
  .strict();
const filter = z.object({ id, title }).strict();
const badge = z
  .object({
    id,
    label: title,
    tone: z.enum(['neutral', 'positive', 'warning', 'critical']).optional(),
  })
  .strict();
const action = z.object({ id, title, write: z.boolean().optional() }).strict();

type Target = {
  workspaceId: string;
  docId: string;
  selectedDocIds: readonly string[];
};
type Run = (
  target: Target,
  id: string,
  signal: AbortSignal
) => void | Promise<void>;
export type AllDocsSpec = {
  id: string;
  title: string;
  columns?: readonly z.infer<typeof column>[];
  filters?: readonly z.infer<typeof filter>[];
  badges?: readonly z.infer<typeof badge>[];
  actions?: readonly z.infer<typeof action>[];
  run?: Run;
};
export type AllDocsRow = {
  docId: string;
  values?: Readonly<Record<string, string | number>>;
  filterIds?: readonly string[];
  badgeIds?: readonly string[];
};
const spec = z
  .object({
    id,
    title,
    columns: z.array(column).max(4).optional(),
    filters: z.array(filter).max(8).optional(),
    badges: z.array(badge).max(8).optional(),
    actions: z.array(action).max(4).optional(),
    run: z.custom<Run>(fn => typeof fn === 'function').optional(),
  })
  .strict();
const row = z
  .object({
    docId: doc,
    values: z.record(id, z.union([text, z.number().finite()])).optional(),
    filterIds: z.array(id).max(8).optional(),
    badgeIds: z.array(id).max(2).optional(),
  })
  .strict();
const invalid = () =>
  new PluginError('invalid', 'Unknown or duplicate All Docs field');
const unique = (items: readonly string[]) =>
  new Set(items).size === items.length;
export function providerSpec(raw: unknown) {
  const result = parse(spec, raw);
  const lists = [result.columns, result.badges, result.filters, result.actions];
  if (
    !lists.some(list => list?.length) ||
    lists.some(list => list && !unique(list.map(item => item.id))) ||
    (result.actions?.length && !result.run)
  )
    throw invalid();
  return result;
}

export function changeRows(
  provider: AllDocsSpec,
  previous: ReadonlyMap<string, AllDocsRow>,
  rows: readonly AllDocsRow[],
  removeIds: readonly string[]
) {
  if (!Array.isArray(rows) || !Array.isArray(removeIds)) throw invalid();
  if (rows.length + removeIds.length > 100)
    throw new PluginError('limit', 'Up to 100 notes per update');
  const removed = parse(z.array(doc), removeIds);
  const incoming = parse(z.array(row), rows);
  if (!unique([...removed, ...incoming.map(item => item.docId)]))
    throw invalid();
  const fields = new Map(
    provider.columns?.map(column => [column.id, column.type])
  );
  const filters = new Set(provider.filters?.map(item => item.id));
  const badges = new Set(provider.badges?.map(item => item.id));
  const result = new Map(previous);
  for (const id of removed) result.delete(id);
  for (const item of incoming) {
    const { filterIds = [], badgeIds = [], values = {} } = item;
    if (
      !unique(filterIds) ||
      !unique(badgeIds) ||
      filterIds.some(id => !filters.has(id)) ||
      badgeIds.some(id => !badges.has(id))
    )
      throw invalid();
    for (const [key, value] of Object.entries(values)) {
      if (fields.get(key) !== (typeof value === 'number' ? 'number' : 'text'))
        throw invalid();
    }
    result.set(item.docId, item);
  }
  return result;
}
