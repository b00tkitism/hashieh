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

/** RFC 9562 UUIDv7. A retry key contains its own expiry basis. The server
 * can retire old receipts without ever accepting the same key as new. */
export const retryKey = z
  .string()
  .regex(
    /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
  );
export function createRetryKey(now = Date.now()) {
  const timestamp = now.toString(16).padStart(12, '0');
  return (
    timestamp.slice(0, 8) +
    '-' +
    timestamp.slice(8) +
    '-7' +
    crypto.randomUUID().slice(15)
  );
}
export function liveRetryKey(key: string, now = Date.now()) {
  if (!retryKey.safeParse(key).success) return false;
  const time = Number.parseInt(key.slice(0, 8) + key.slice(9, 13), 16);
  return time <= now + 300000 && time > now - 30 * 86400000;
}

export const operation = recordPatch.extend({
  type: recordKey,
  version: recordScope.shape.version,
});
export const transaction = z
  .object({
    retryKey,
    origin: recordId.optional(),
    operations: z.array(operation).min(1).max(16),
  })
  .strict()
  .refine(({ operations }) => {
    const seen = new Set<string>();
    for (const item of operations) {
      const key = item.type + '/' + item.id;
      if (seen.has(key) || (item.expected && !Object.keys(item.values).length))
        return false;
      seen.add(key);
    }
    return (
      new TextEncoder().encode(JSON.stringify(operations)).length <= 64 * 1024
    );
  });
export type RecordTransaction = z.infer<typeof transaction>;
export const commitTask = z.discriminatedUnion('action', [
  z.object({ action: z.literal('plan'), transaction }).strict(),
  z.object({ action: z.literal('receipt'), retryKey }).strict(),
]);
export const commitRequest = recordScope.extend({ task: commitTask });
export const commitApply = recordScope.extend({
  task: z.object({ action: z.literal('commit'), transaction }).strict(),
  review: recordReview,
});
export type CommitRequest = z.infer<typeof commitRequest>;
export type CommitApply = z.infer<typeof commitApply>;

const reference = z
  .object({ type: recordKey, id: recordId, version: recordId })
  .strict();
const updated = reference.extend({ changed: z.boolean() });
const rejection = z
  .object({
    status: z.literal('rejected'),
    index: z.number().int().min(0).max(15),
    code: recordErrorCode,
    issues: z.array(recordIssue).max(64).optional(),
  })
  .strict();
export const outcome = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('committed'),
      operationId: recordId,
      items: z.array(updated).min(1).max(16),
    })
    .strict(),
  rejection,
]);
export type CommitOutcome = z.infer<typeof outcome>;
export const commitReply = recordScope.extend({
  result: z.discriminatedUnion('status', [
    ...outcome.options,
    z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
    z
      .object({
        status: z.literal('review'),
        review: recordReview,
        validFor: z.number().int().min(0).max(120000),
        // Only the fields being updated may appear in an approval.
        before: z.array(recordValues.nullable()).min(1).max(16),
      })
      .strict(),
  ]),
});
export type CommitReply = z.infer<typeof commitReply>;
