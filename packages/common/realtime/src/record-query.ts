import { z } from 'zod';

import {
  dataOfRecord,
  recordErrorCode,
  recordId,
  recordKey,
  recordScope,
  type RecordType,
  validRecordValue,
} from './records';

const word = z
  .string()
  .min(1)
  .max(256)
  .refine(s => !/[\0\ud800-\udfff]/u.test(s));
const scalar = z.union([
  z
    .string()
    .max(4096)
    .refine(s => !/[\0\ud800-\udfff]/u.test(s)),
  z.number().finite().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
  z.boolean(),
]);
const filter = z.discriminatedUnion('op', [
  z.object({ field: recordKey, op: z.literal('empty') }).strict(),
  z
    .object({ field: recordKey, op: z.literal('contains'), value: word })
    .strict(),
  z
    .object({
      field: recordKey,
      op: z.enum(['eq', 'lt', 'lte', 'gt', 'gte']),
      value: scalar,
    })
    .strict(),
]);
const snapshot = z.string().regex(/^[a-f0-9]{64}$/);
const cursor = z.string().regex(/^[a-f0-9]{64}\.[1-9]\d{0,4}$/);
export const pageOptions = z
  .object({
    first: z.number().int().min(1).max(50).optional(),
    after: cursor.optional(),
    snapshot: snapshot.optional(),
  })
  .strict();
export const recordQuery = pageOptions.extend({
  filters: z.array(filter).max(12).optional(),
  search: z
    .object({ fields: z.array(recordKey).min(1).max(6), text: word })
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
  for (const f of query.filters ?? []) {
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
export const queryRequest = recordScope.extend({
  task: z.discriminatedUnion('action', [
    z.object({ action: z.literal('query'), spec: recordQuery }).strict(),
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
const count = z.number().int().nonnegative().safe().max(10000);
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
export const page = z
  .object({
    items: z.array(dataOfRecord).max(50),
    total: count,
    next: cursor.optional(),
    snapshot,
    measures: measures.optional(),
    groups: z.array(group).max(65).optional(),
  })
  .strict();
export type RecordPage = z.infer<typeof page>;
export const queryReply = recordScope.extend({
  result: z.discriminatedUnion('status', [
    z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
    page.extend({ status: z.literal('page') }),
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
