import { z } from 'zod';

import {
  recordErrorCode,
  recordId,
  recordIssue,
  recordKey,
  recordPatch,
  recordReview,
  recordScope,
  recordValues,
} from './records';

// Stable identifiers and opaque positions, never connection settings.
export const syncExternalId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._~-]{0,191}$/);
export const syncCursor = z
  .string()
  .regex(/^[A-Za-z0-9._~+/=:-]{1,1024}$/)
  .refine(value => !value.includes('://'))
  .nullable();
export const syncLookup = z.union([
  z.object({ externalId: syncExternalId }).strict(),
  z.object({ id: recordId }).strict(),
]);
const link = z.object({ externalId: syncExternalId, id: recordId }).strict();
const mapped = link.extend({ version: recordId });
const values = recordPatch.shape.values;
export const syncBinding = z.discriminatedUnion('action', [
  mapped.extend({ action: z.literal('bind') }),
  mapped.extend({ action: z.literal('unbind') }),
  link.extend({ action: z.literal('create'), values }),
  mapped.extend({ action: z.literal('update'), values }),
]);
export type SyncBinding = z.infer<typeof syncBinding>;
export const syncStep = z
  .object({
    expected: recordId.nullable(),
    cursor: syncCursor,
    binding: syncBinding.optional(),
  })
  .strict()
  .refine(step => {
    const binding = step.binding;
    if (!binding || !('values' in binding)) return true;
    return (
      (binding.action === 'create' || Object.keys(binding.values).length > 0) &&
      new TextEncoder().encode(JSON.stringify(binding.values)).length <=
        64 * 1024 - 256
    );
  });
export type SyncStep = z.infer<typeof syncStep>;
const source = recordScope.extend({ source: recordKey });
export const syncRequest = source.extend({
  task: z.discriminatedUnion('action', [
    z.object({ action: z.literal('checkpoint') }).strict(),
    z.object({ action: z.literal('mapping'), lookup: syncLookup }).strict(),
    z.object({ action: z.literal('sync-plan'), step: syncStep }).strict(),
  ]),
});
export const syncApply = source.extend({
  task: z
    .object({
      action: z.literal('sync-apply'),
      step: syncStep,
      origin: recordId,
    })
    .strict(),
  review: recordReview,
});
export type SyncRequest = z.infer<typeof syncRequest>;
export type SyncApply = z.infer<typeof syncApply>;

const point = z
  .object({ version: recordId, origin: recordId, cursor: syncCursor })
  .strict();
export const syncReply = source.extend({
  result: z.discriminatedUnion('status', [
    z.object({ status: z.literal('point'), point: point.nullable() }).strict(),
    z
      .object({ status: z.literal('mapping'), mapping: mapped.nullable() })
      .strict(),
    z.object({ status: z.literal('conflict') }).strict(),
    z
      .object({
        status: z.literal('invalid'),
        issues: z.array(recordIssue).max(64),
      })
      .strict(),
    z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
    z
      .object({
        status: z.literal('review'),
        review: recordReview,
        validFor: z.number().int().min(0).max(120000),
        origin: recordId,
        prior: syncCursor,
        before: recordValues.nullable(),
      })
      .strict(),
    z
      .object({
        status: z.literal('saved'),
        point,
        mapping: mapped.optional(),
        operationId: recordId.optional(),
      })
      .strict(),
  ]),
});
export type SyncReply = z.infer<typeof syncReply>;
