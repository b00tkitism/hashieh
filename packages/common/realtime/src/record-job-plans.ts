import { z } from 'zod';

import {
  boundedValues,
  type RecordCell,
  recordId,
  recordKey,
  recordValues,
} from './records';

export const jobDuration = 366 * 86400000;
export const jobRetryWindow = 7 * 86400000;
export const jobInstant = z
  .number()
  .int()
  .min(0)
  .max(8640000000000000 - 10 * 86400000);
export const jobFields = z
  .array(recordKey)
  .min(1)
  .max(16)
  .refine(a => a.length === new Set(a).size);
const zone = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z][A-Za-z0-9_+./-]*$/)
  .refine(value => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  });

const weekday = z.number().int().min(1).max(7);
const months = z.number().int().min(1).max(12);
const recurrence = z.union([
  z.literal('daily'),
  z.object({ minutes: z.number().int().min(1).max(525600) }).strict(),
  z.object({ days: z.number().int().min(1).max(366) }).strict(),
  z
    .object({
      weekdays: z
        .array(weekday)
        .min(1)
        .max(7)
        .refine(a => a.length === new Set(a).size),
    })
    .strict(),
  z
    .object({
      months,
      day: z
        .number()
        .int()
        .min(-31)
        .max(31)
        .refine(n => n !== 0),
    })
    .strict(),
  z
    .object({
      months,
      weekday,
      ordinal: z
        .number()
        .int()
        .min(-5)
        .max(5)
        .refine(n => n !== 0),
    })
    .strict(),
]);
export const jobClock = z
  .object({
    startAt: jobInstant,
    expiresAt: jobInstant,
    timeZone: zone,
    repeat: recurrence.optional(),
  })
  .strict();
export const jobCalendar = jobClock.refine(
  plan =>
    plan.expiresAt > plan.startAt &&
    plan.expiresAt - plan.startAt <= jobDuration
);
export type JobCalendar = z.infer<typeof jobCalendar>;

export const jobSource = z.union([
  z.literal('event'),
  z.number().int().min(0).max(7),
]);
const predicate = z
  .object({
    from: jobSource,
    field: recordKey,
    test: z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte']),
    value: recordValues.valueSchema.nullable(),
  })
  .strict();
export type JobPredicate = z.infer<typeof predicate>;
export type JobCondition =
  | JobPredicate
  | { all: JobCondition[] }
  | { any: JobCondition[] }
  | { not: JobCondition };

// Bound traversal before validating nested operands. A self-reference in a
// renderer request must fail just as predictably as oversized network JSON.
function validCondition(raw: unknown) {
  let count = 0;
  const check = (node: unknown, depth: number): boolean => {
    if (
      ++count > 32 ||
      depth > 5 ||
      !node ||
      typeof node !== 'object' ||
      Array.isArray(node)
    )
      return false;
    const entries = Object.entries(node);
    if (entries.length === 1) {
      const [key, value] = entries[0];
      if (key === 'not') return check(value, depth + 1);
      return (
        (key === 'all' || key === 'any') &&
        Array.isArray(value) &&
        value.length > 0 &&
        value.length <= 8 &&
        Array.from(value).every(item => check(item, depth + 1))
      );
    }
    const result = predicate.safeParse(node);
    if (!result.success) return false;
    const { test, value } = result.data;
    return test === 'eq' || test === 'ne' || typeof value === 'number';
  };
  return check(raw, 1);
}
export const jobCondition = z.custom<JobCondition>(validCondition);
export function jobPredicates(node: JobCondition): JobPredicate[] {
  if ('field' in node) return [node];
  if ('not' in node) return jobPredicates(node.not);
  return ('all' in node ? node.all : node.any).flatMap(jobPredicates);
}

export const chainLimits = {
  depth: 4,
  fanout: 4,
  actions: 16,
  elapsedMs: 15 * 60000,
} as const;
export const downstream = z
  .object({ id: recordId, revision: recordId })
  .strict();
export const jobTrigger = z
  .object({
    actions: z
      .array(z.enum(['create', 'update', 'delete']))
      .min(1)
      .max(3)
      .refine(a => a.length === new Set(a).size),
    fields: jobFields,
    record: recordId.optional(),
    delayMinutes: z.number().int().min(0).max(10080).optional(),
    chainOnly: z.literal(true).optional(),
    downstream: z
      .array(downstream)
      .min(1)
      .max(chainLimits.fanout)
      .refine(rows => new Set(rows.map(r => r.id)).size === rows.length)
      .optional(),
  })
  .strict();
export type JobTrigger = z.infer<typeof jobTrigger>;

export const jobPatch = z
  .custom<Record<string, RecordCell | null>>(boundedValues)
  .pipe(z.record(recordKey, recordValues.valueSchema.nullable()));

export const jobBatchCreate = z
  .object({ action: z.literal('create'), id: recordId, values: recordValues })
  .strict();
export const jobBatchUpdate = z
  .object({
    action: z.literal('update'),
    id: recordId,
    version: recordId,
    values: jobPatch,
  })
  .strict();
export const jobBatchSize = z.number().int().min(1).max(16);
export const jobBatch = z
  .object({
    size: jobBatchSize,
    changes: z
      .array(z.discriminatedUnion('action', [jobBatchCreate, jobBatchUpdate]))
      .min(1)
      .max(128),
  })
  .strict()
  .refine(
    ({ size, changes }) =>
      changes.length <= size * 16 &&
      new Set(changes.map(item => item.id)).size === changes.length &&
      changes.every(
        item =>
          Object.keys(item.values).length > 0 &&
          Object.keys(item.values).length <= 32
      )
  );
export type JobBatch = z.infer<typeof jobBatch>;
