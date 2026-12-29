import { z } from 'zod';

import { retryKey } from './record-commit';
import {
  boundedValues,
  type RecordCell,
  recordErrorCode,
  recordId,
  recordIdentity,
  recordKey,
  recordReview,
  recordScope,
  recordValues,
} from './records';

export const jobDuration = 366 * 86400000;
export const jobRetryWindow = 7 * 86400000;
const time = z.number().int().min(0).max(8640000000000000);
const offset = z.number().int().min(0).max(7);
const fields = z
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
const mapping = z
  .object({ from: offset, field: recordKey, into: recordKey })
  .strict();
const map = z.array(mapping).min(1).max(16).optional();
const lookup = z
  .object({
    kind: z.literal('lookup'),
    id: recordId,
    fields,
    when: z
      .array(
        z
          .object({
            field: recordKey,
            equals: recordValues.valueSchema.nullable(),
          })
          .strict()
      )
      .min(1)
      .max(8)
      .optional(),
  })
  .strict();
const insert = z
  .object({ kind: z.literal('create'), values: recordValues, map })
  .strict();
const update = z
  .object({
    kind: z.literal('update'),
    id: recordId,
    version: recordId,
    values: z
      .custom<Record<string, RecordCell | null>>(boundedValues)
      .pipe(z.record(recordKey, recordValues.valueSchema.nullable())),
    map,
  })
  .strict();
const notify = z.object({ kind: z.literal('notify'), from: offset }).strict();
const request = z
  .object({
    kind: z.literal('request'),
    from: offset,
    connection: recordId,
    fields,
  })
  .strict();
export const jobStep = z.discriminatedUnion('kind', [
  lookup,
  insert,
  update,
  notify,
  request,
]);
export type JobStep = z.infer<typeof jobStep>;
const actions = z.array(jobStep).min(1).max(8);
export const jobSettings = z
  .object({
    version: z.literal(1),
    startAt: time,
    expiresAt: time,
    timeZone: zone,
    repeat: z
      .union([
        z.literal('daily'),
        z.object({ minutes: z.number().int().min(1).max(525600) }).strict(),
      ])
      .optional(),
    missed: z.enum(['skip', 'latest']),
    attempts: z.number().int().min(1).max(5),
  })
  .strict();

// A single forward pass. References can only point to earlier selected
// values. No recursion, implicit flow between records or executable input.
function ordered(steps: JobStep[], repeating: boolean) {
  const changed = new Set<string>(),
    effects = new Set<string>();
  let phase = 0;
  for (const [index, step] of steps.entries()) {
    if (step.kind === 'lookup') {
      if (phase !== 0 || step.when?.some(c => !step.fields.includes(c.field)))
        return false;
      continue;
    }
    if (step.kind === 'create' || step.kind === 'update') {
      if (phase > 1) return false;
      phase = 1;
      if (step.kind === 'update') {
        if (repeating || changed.has(step.id)) return false;
        changed.add(step.id);
      }
      const used = new Set(Object.keys(step.values));
      for (const link of step.map ?? []) {
        const input = steps[link.from];
        if (
          link.from >= index ||
          input.kind !== 'lookup' ||
          !input.fields.includes(link.field) ||
          used.has(link.into)
        )
          return false;
        used.add(link.into);
      }
      if (!used.size || used.size > 32) return false;
      continue;
    }
    phase = 2;
    const source = steps[step.from];
    if (
      step.from >= index ||
      source.kind === 'notify' ||
      source.kind === 'request'
    )
      return false;
    if (
      step.kind === 'request' &&
      source.kind === 'lookup' &&
      step.fields.some(f => !source.fields.includes(f))
    )
      return false;
    const key =
      step.from + '-' + (step.kind === 'notify' ? 'notify' : step.connection);
    if (effects.has(key)) return false;
    effects.add(key);
  }
  return phase > 0;
}
export const jobDraft = jobSettings
  .extend({ steps: actions })
  .refine(
    plan =>
      plan.expiresAt > plan.startAt &&
      plan.expiresAt - plan.startAt <= jobDuration &&
      ordered(plan.steps, !!plan.repeat)
  )
  .refine(
    plan => new TextEncoder().encode(JSON.stringify(plan)).length <= 32768
  );
export type JobDraft = z.infer<typeof jobDraft>;
export const scheduleRef = z
  .object({ id: recordId, revision: recordId })
  .strict();
const run = scheduleRef.extend({ job: retryKey });
export const jobChange = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('schedule'), id: recordId, draft: jobDraft })
    .strict(),
  scheduleRef.extend({ kind: z.literal('pause') }),
  scheduleRef.extend({ kind: z.literal('resume') }),
  scheduleRef.extend({ kind: z.literal('cancel') }),
  run.extend({ kind: z.literal('cancelRun') }),
  run.extend({ kind: z.literal('retry') }),
]);
export type JobChange = z.infer<typeof jobChange>;
const first = z.number().int().min(1).max(32);
export const jobRequest = recordScope.extend({
  task: z.discriminatedUnion('action', [
    z
      .object({
        action: z.literal('schedules'),
        first,
        after: recordId.optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal('job-runs'),
        id: recordId,
        first,
        after: retryKey.optional(),
      })
      .strict(),
    z.object({ action: z.literal('job-plan'), change: jobChange }).strict(),
  ]),
});
export const jobApply = recordScope.extend({
  review: recordReview,
  task: z
    .object({ action: z.literal('job-apply'), change: jobChange })
    .strict(),
});
export type JobRequest = z.infer<typeof jobRequest>;
export type JobApply = z.infer<typeof jobApply>;
const scheduleState = z.enum([
  'active',
  'paused',
  'finished',
  'expired',
  'cancelled',
  'revoked',
]);
const jobState = z.enum([
  'waiting',
  'running',
  'completed',
  'skipped',
  'failed',
  'expired',
  'cancelled',
  'revoked',
]);
export const jobReason = z.union([
  recordErrorCode,
  z.enum([
    'abandoned',
    'missed',
    'condition',
    'cancelled',
    'expired',
    'disabled',
  ]),
]);
export type JobReason = z.infer<typeof jobReason>;
export const schedule = scheduleRef.extend({
  owner: recordIdentity.shape.accountId,
  type: recordKey,
  state: scheduleState,
  createdAt: time,
  expiresAt: time,
  nextAt: time.nullable(),
});
export type Schedule = z.infer<typeof schedule>;
const attempt = z
  .object({
    at: time,
    action: z.enum([
      'claim',
      'retry',
      'abandoned',
      'complete',
      'skip',
      'fail',
      'cancel',
      'expire',
      'revoke',
      'replay',
    ]),
    attempt: z.number().int().nonnegative(),
    reason: jobReason.optional(),
  })
  .strict();
export const jobRun = z
  .object({
    id: retryKey,
    at: time,
    state: jobState,
    attempts: z.number().int().nonnegative(),
    limit: z.number().int().min(1).max(12),
    availableAt: time.nullable(),
    reason: jobReason.optional(),
    operationId: recordId.optional(),
    history: z.array(attempt).max(48),
  })
  .strict();
export type JobRun = z.infer<typeof jobRun>;
const recipient = z
  .object({
    connection: recordId,
    origin: z.string().min(1).max(512),
    account: z.string().max(512),
    service: z.string().max(256),
  })
  .strict();
export type JobRecipient = z.infer<typeof recipient>;
export const jobReply = recordScope.extend({
  result: z.discriminatedUnion('status', [
    z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
    z
      .object({
        status: z.literal('schedules'),
        items: z.array(schedule).max(32),
        next: recordId.optional(),
      })
      .strict(),
    z
      .object({
        status: z.literal('runs'),
        schedule,
        items: z.array(jobRun).max(32),
        next: retryKey.optional(),
      })
      .strict(),
    z
      .object({
        status: z.literal('review'),
        review: recordReview,
        validFor: z.number().int().min(1).max(120000),
        draft: jobDraft.optional(),
        targets: z.array(recipient).max(8),
      })
      .strict(),
    z.object({ status: z.literal('saved'), schedule }).strict(),
  ]),
});
export type JobReply = z.infer<typeof jobReply>;
