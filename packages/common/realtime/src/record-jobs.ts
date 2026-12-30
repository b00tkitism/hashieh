import { z } from 'zod';

import { retryKey } from './record-commit';
import {
  chainLimits,
  downstream,
  jobBatch,
  jobCalendar,
  jobClock,
  type JobCondition,
  jobCondition,
  jobDuration,
  jobFields as fields,
  jobInstant as time,
  jobPatch,
  jobPredicates,
  jobSource,
  type JobTrigger,
  jobTrigger,
} from './record-job-plans';
import {
  recordErrorCode,
  recordId,
  recordIdentity,
  recordKey,
  recordReview,
  recordScope,
  recordValues,
} from './records';

export * from './record-job-plans';
const offset = z.number().int().min(0).max(7);
const mapping = z
  .object({ from: jobSource, field: recordKey, into: recordKey })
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
    values: jobPatch,
    map,
  })
  .strict();
const updateEvent = z
  .object({ kind: z.literal('updateEvent'), values: jobPatch, map })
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
  updateEvent,
]);
export type JobStep = z.infer<typeof jobStep>;
const actions = z.array(jobStep).max(8);
export const jobSettings = jobClock.extend({
  version: z.literal(1),
  missed: z.enum(['skip', 'latest']),
  attempts: z.number().int().min(1).max(5),
  trigger: jobTrigger.optional(),
  condition: jobCondition.optional(),
  batch: jobBatch.optional(),
});

// The only inputs are declared event fields and selected fields of prior
// lookups. Writes and effects are ordered, with no executable expressions.
function ordered(
  steps: JobStep[],
  repeating: boolean,
  event?: JobTrigger,
  condition?: JobCondition
) {
  function canRead(from: number | 'event', field: string, before: number) {
    if (from === 'event') return !!event?.fields.includes(field);
    const input = steps[from];
    return (
      from < before && input?.kind === 'lookup' && input.fields.includes(field)
    );
  }
  if (
    condition &&
    jobPredicates(condition).some(c => !canRead(c.from, c.field, steps.length))
  )
    return false;
  const changed = new Set<string>(),
    effects = new Set<string>();
  let phase = 0;
  for (const [index, step] of steps.entries()) {
    if (step.kind === 'lookup') {
      if (phase !== 0 || step.when?.some(c => !step.fields.includes(c.field)))
        return false;
      continue;
    }
    if (
      step.kind === 'create' ||
      step.kind === 'update' ||
      step.kind === 'updateEvent'
    ) {
      if (phase > 1) return false;
      phase = 1;
      if (step.kind === 'update') {
        if (repeating || event || changed.has(step.id)) return false;
        changed.add(step.id);
      }
      if (step.kind === 'updateEvent') {
        if (!event || event.actions.includes('delete') || changed.has('event'))
          return false;
        changed.add('event');
      }
      const used = new Set(Object.keys(step.values));
      for (const link of step.map ?? []) {
        if (!canRead(link.from, link.field, index) || used.has(link.into))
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
      (plan.batch
        ? !plan.repeat &&
          !plan.trigger &&
          !plan.condition &&
          !plan.steps.length &&
          plan.missed === 'latest'
        : !(plan.trigger && (plan.repeat || plan.missed !== 'latest')) &&
          ordered(plan.steps, !!plan.repeat, plan.trigger, plan.condition))
  )
  .refine(
    plan => !plan.trigger?.chainOnly || !plan.trigger.actions.includes('delete')
  )
  .refine(
    plan =>
      !plan.trigger?.downstream ||
      plan.steps.some(
        step => step.kind === 'create' || step.kind === 'updateEvent'
      )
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
  scheduleRef.extend({ kind: z.literal('replay'), after: recordId.nullable() }),
  run.extend({ kind: z.literal('cancelRun') }),
  run.extend({ kind: z.literal('cancelChain') }),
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
        summary: z.literal(true).optional(),
      })
      .strict(),
    z.object({ action: z.literal('job-plan'), change: jobChange }).strict(),
    z
      .object({
        action: z.literal('job-occurrences'),
        calendar: jobCalendar,
        first,
        after: time.optional(),
      })
      .strict(),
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
  kind: z.enum(['event', 'batch']).optional(),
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
      'chunk',
    ]),
    attempt: z.number().int().nonnegative(),
    reason: jobReason.optional(),
  })
  .strict();
export const chainStop = z.enum([
  'loop',
  'depth',
  'fanout',
  'actions',
  'deadline',
  'quota',
  'changed',
  'permission_denied',
  'cancelled',
]);
export type ChainStop = z.infer<typeof chainStop>;
export const chainReview = downstream.extend({
  steps: z
    .array(z.enum(['lookup', 'create', 'updateEvent', 'notify', 'request']))
    .min(1)
    .max(8),
  requires: z.array(z.enum(['notify', 'request', 'share'])).max(3),
});
export type ChainReview = z.infer<typeof chainReview>;
export const jobRun = z
  .object({
    id: retryKey,
    at: time,
    state: jobState,
    attempts: z.number().int().nonnegative(),
    limit: z.number().int().min(1).max(28),
    availableAt: time.nullable(),
    reason: jobReason.optional(),
    operationId: recordId.optional(),
    history: z.array(attempt).max(80),
    chain: z
      .object({
        execution: recordId,
        depth: z.number().int().min(1).max(chainLimits.depth),
        stop: chainStop.optional(),
      })
      .strict()
      .optional(),
    progress: z
      .object({
        completed: z.number().int().min(0).max(128),
        remaining: z.number().int().min(0).max(128),
        total: z.number().int().min(1).max(128),
        chunks: z.number().int().min(0).max(16),
      })
      .strict()
      .refine(
        p => p.completed + p.remaining === p.total && p.chunks <= p.completed
      )
      .optional(),
  })
  .strict();
export type JobRun = z.infer<typeof jobRun>;
const recipient = z
  .object({
    recordScope: recordKey.optional(),
    connection: recordId,
    origin: z.string().min(1).max(512),
    account: z.string().max(512),
    service: z.string().max(256),
  })
  .strict();
export type JobRecipient = z.infer<typeof recipient>;
const count = z.number().int().nonnegative().safe();
export const jobRunSummary = z
  .object({
    waiting: count,
    running: count,
    retrying: count,
    failed: count,
    oldestReadyMs: count,
  })
  .strict()
  .refine(
    report =>
      report.retrying <= report.waiting &&
      (report.waiting > 0 || !report.oldestReadyMs)
  );
export type JobRunSummary = z.infer<typeof jobRunSummary>;

export const jobReply = recordScope.extend({
  result: z.discriminatedUnion('status', [
    z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
    z
      .object({
        status: z.literal('occurrences'),
        items: z.array(time).max(32),
      })
      .strict(),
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
        summary: jobRunSummary.optional(),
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
        downstream: z
          .array(chainReview)
          .min(1)
          .max(chainLimits.fanout)
          .optional(),
      })
      .strict(),
    z.object({ status: z.literal('saved'), schedule }).strict(),
  ]),
});
export type JobReply = z.infer<typeof jobReply>;
