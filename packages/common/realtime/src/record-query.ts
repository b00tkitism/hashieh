import { z } from 'zod';

import {
  dimension,
  expressionScope,
  filter,
  recordExpression,
  searchWord,
} from './record-expression';
import { legacyQuotaReport, quotaMax, recordQuotaReport } from './record-quota';
import {
  dataOfRecord,
  recordErrorCode,
  recordId,
  recordKey,
  recordScope,
  type RecordType,
  validRecordValue,
} from './records';

export {
  expressionScope,
  type RecordDimension,
  type RecordExpression,
  recordExpression,
  type RecordFilter,
  type RecordPath,
  type RecordStep,
} from './record-expression';

const snapshot = z.string().regex(/^[a-f0-9]{64}$/);
const cursor = z.string().regex(/^[a-f0-9]{64}\.[1-9]\d{0,4}$/);
export const pageOptions = z
  .object({
    first: z.number().int().min(1).max(50).optional(),
    after: cursor.optional(),
    snapshot: snapshot.optional(),
  })
  .strict();
export const groupCursor = z.string().regex(/^g[a-f0-9]{64}\.[1-9]\d{0,4}$/);
export const viewPageOptions = pageOptions.extend({
  groupFirst: z.number().int().min(1).max(50).optional(),
  groupAfter: groupCursor.optional(),
});
export const recordQuery = viewPageOptions.extend({
  where: recordExpression.optional(),
  grouping: z.array(dimension).min(1).max(3).optional(),
  filters: z.array(filter).max(12).optional(),
  search: z
    .object({ fields: z.array(recordKey).min(1).max(6), text: searchWord })
    .strict()
    .optional(),
  sort: z
    .object({ by: recordKey, dir: z.enum(['asc', 'desc']) })
    .strict()
    .optional(),
  groupBy: recordKey.optional(),
  measure: recordKey.optional(),
});
export type RecordQuery = z.infer<typeof recordQuery>;

export function queryFields(spec: RecordType, query: RecordQuery) {
  const keys = new Map(spec.fields.map(f => [f.key, f]));
  const used = new Set<string>();
  const allow = (key: string, kinds: string[]) => {
    used.add(key);
    const field = keys.get(key);
    return field && kinds.includes(field.kind);
  };
  if (query.grouping) {
    if (query.groupBy) return;
    for (const dim of query.grouping) {
      if (
        'field' in dim &&
        !allow(
          dim.field,
          dim.bucket
            ? ['date']
            : ['choice', 'boolean', 'reference', 'date', 'number', 'duration']
        )
      )
        return;
    }
  } else if (query.groupFirst !== undefined || query.groupAfter !== undefined)
    return;
  const local = expressionScope(query.where);
  for (const f of [...(query.filters ?? []), ...local.filters]) {
    const field = keys.get(f.field);
    if (!field) return;
    used.add(f.field);
    if (f.op === 'empty') continue;
    if (f.op === 'contains') {
      if (
        field.kind === 'choices'
          ? !field.options?.includes(f.value)
          : !['text', 'url'].includes(field.kind)
      )
        return;
    } else {
      if (f.op !== 'eq' && !['number', 'duration', 'date'].includes(field.kind))
        return;
      if (!validRecordValue(field, f.value)) return;
    }
  }
  const numbers = ['number', 'duration'];
  if (
    query.search &&
    !query.search.fields.every(k => allow(k, ['text', 'url']))
  )
    return;
  if (
    query.sort &&
    !allow(query.sort.by, [
      ...numbers,
      'text',
      'url',
      'date',
      'boolean',
      'choice',
    ])
  )
    return;
  if (query.measure && !allow(query.measure, numbers)) return;
  if (
    query.groupBy &&
    !allow(query.groupBy, ['choice', 'boolean', 'reference'])
  )
    return;
  return [...used];
}
const instant = z.number().int().safe().nonnegative();
export const recordSnapshotRequest = z
  .object({
    at: instant,
    query: recordQuery.optional(),
    series: z.array(instant).min(1).max(12).optional(),
  })
  .strict()
  .refine(
    ({ at, series }) =>
      !series ||
      series.every((value, i) => value <= at && (!i || series[i - 1] < value))
  );
export type RecordSnapshotRequest = z.infer<typeof recordSnapshotRequest>;

export const persistSelection = z
  .object({
    fields: z
      .array(recordKey)
      .min(1)
      .max(32)
      .refine(keys => new Set(keys).size === keys.length),
  })
  .strict();

export const queryRequest = recordScope.extend({
  task: z.discriminatedUnion('action', [
    z.object({ action: z.literal('query'), spec: recordQuery }).strict(),
    z
      .object({
        action: z.literal('quotas'),
        spec: z.object({ capacity: z.literal(true).optional() }).strict(),
      })
      .strict(),
    z
      .object({
        action: z.literal('cache'),
        spec: recordQuery,
        persist: persistSelection.optional(),
      })
      .strict(),
    z
      .object({ action: z.literal('as-of'), spec: recordSnapshotRequest })
      .strict(),
    z
      .object({
        action: z.literal('export'),
        spec: pageOptions,
        types: z
          .array(recordKey)
          .min(1)
          .max(32)
          .refine(keys => new Set(keys).size === keys.length)
          .optional(),
      })
      .strict(),
  ]),
});
export type QueryRequest = z.infer<typeof queryRequest>;
const count = z.number().int().nonnegative().safe().max(quotaMax.rows);
const measures = z
  .object({
    present: count,
    missing: count,
    sum: z.number().finite(),
    average: z.number().finite().nullable(),
  })
  .strict();
const group = z
  .object({
    key: z.union([recordKey, recordId, z.boolean()]).nullable(),
    count,
    measures: measures.optional(),
  })
  .strict();
export const groupPage = z
  .object({
    total: count,
    next: groupCursor.optional(),
    items: z
      .array(
        z
          .object({
            path: z
              .array(
                z
                  .union([z.string().max(48), z.boolean(), z.number().finite()])
                  .nullable()
              )
              .min(1)
              .max(3),
            parents: z.array(count).max(2),
            count,
            measures: measures.optional(),
          })
          .strict()
      )
      .max(50),
  })
  .strict();
export type RecordGroupPage = z.infer<typeof groupPage>;
export function groupOffset(
  after: string | undefined,
  stamp: string,
  total: number
) {
  if (!after) return 0;
  const [key, pos] = after.split('.');
  if (key !== 'g' + stamp || Number(pos) >= total) return;
  return Number(pos);
}
export const page = z
  .object({
    items: z.array(dataOfRecord).max(50),
    total: count,
    next: cursor.optional(),
    snapshot,
    measures: measures.optional(),
    groups: z.array(group).max(65).optional(),
    buckets: groupPage.optional(),
  })
  .strict();
export type RecordPage = z.infer<typeof page>;
const historicalGap = z
  .object({
    status: z.literal('gap'),
    reason: z.enum(['expired', 'missing', 'schema']),
  })
  .strict();
const historicalPage = z
  .object({
    status: z.literal('snapshot'),
    at: instant,
    page,
    series: z
      .array(
        z
          .object({ at: instant, total: count, measures: measures.optional() })
          .strict()
      )
      .max(12),
  })
  .strict();
export type RecordSnapshot =
  | z.infer<typeof historicalPage>
  | z.infer<typeof historicalGap>;
export const queryReply = recordScope.extend({
  result: z.discriminatedUnion('status', [
    z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
    page.extend({ status: z.literal('page') }),
    z
      .object({
        status: z.literal('quotas'),
        report: z.union([recordQuotaReport, legacyQuotaReport]),
      })
      .strict(),
    z
      .object({
        status: z.literal('cached'),
        persistent: z.literal(true).optional(),
        items: z
          .array(
            dataOfRecord.pick({
              type: true,
              id: true,
              values: true,
              version: true,
              schemaVersion: true,
            })
          )
          .max(50),
        validFor: z.number().int().min(1).max(900_000),
      })
      .strict(),
    historicalPage,
    historicalGap,
  ]),
});
export type QueryReply = z.infer<typeof queryReply>;
export function pageOffset(query: RecordQuery, stamp: string, total: number) {
  if (query.snapshot && query.snapshot !== stamp) return;
  if (!query.after) return 0;
  const [key, offset] = query.after.split('.');
  if (key !== stamp || Number(offset) >= total) return;
  return Number(offset);
}
