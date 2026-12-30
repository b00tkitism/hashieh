import { z } from 'zod';

import type { EdgeChange } from './record-edges';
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
export type RecordWrite = z.infer<typeof operation>;
const removal = z
  .object({
    type: recordKey,
    version: recordScope.shape.version,
    id: recordId,
    expected: recordId,
    remove: z.literal(true),
  })
  .strict();

// Endpoints never carry native object references. A null revision refers only
// to the result of a create in this same plan, never to an arbitrary row.
const target = z
  .object({ type: recordKey, id: recordId, expected: recordId.nullable() })
  .strict();
const relationship = z
  .object({
    type: recordKey,
    version: recordScope.shape.version,
    key: recordKey,
    from: target,
    to: target,
  })
  .strict();
export const transactionEdge = z.discriminatedUnion('action', [
  relationship.extend({ action: z.literal('link') }),
  relationship.extend({ action: z.literal('unlink'), id: recordId }),
]);
export type TransactionEdge = z.infer<typeof transactionEdge>;
export function edgeChangeOf(item: TransactionEdge): EdgeChange {
  const { key, from, to } = item;
  const value = {
    key,
    from: { kind: 'record' as const, type: from.type, id: from.id },
    to: { kind: 'record' as const, type: to.type, id: to.id },
  };
  return item.action === 'link'
    ? { operation: 'link', value }
    : { operation: 'unlink', value: { ...value, id: item.id } };
}

const transactionShape = z
  .object({
    retryKey,
    origin: recordId.optional(),
    operations: z
      .array(z.union([operation, removal]))
      .min(1)
      .max(16),
    relationships: z.array(transactionEdge).min(1).max(15).optional(),
  })
  .strict();

export function validTransactionChanges({
  operations,
  relationships = [],
}: Pick<z.infer<typeof transactionShape>, 'operations' | 'relationships'>) {
  if (operations.length + relationships.length > 16) return false;
  const seen = new Set<string>();
  for (const item of operations) {
    const key = item.type + '/' + item.id;
    if (
      seen.has(key) ||
      ('values' in item && item.expected && !Object.keys(item.values).length)
    )
      return false;
    seen.add(key);
  }
  const pairs = new Set<string>();
  for (const item of relationships) {
    const pair = JSON.stringify([
      item.type,
      item.key,
      item.from.type,
      item.from.id,
      item.to.type,
      item.to.id,
    ]);
    if (pairs.has(pair)) return false;
    pairs.add(pair);
    for (const end of [item.from, item.to]) {
      const row = operations.find(r => r.type === end.type && r.id === end.id);
      if (!row) {
        if (!end.expected) return false;
        continue;
      }
      if ((row.expected ?? null) !== end.expected) return false;
      if (
        ('remove' in row && item.action === 'link') ||
        (!row.expected && item.action === 'unlink')
      )
        return false;
    }
  }
  return (
    new TextEncoder().encode(JSON.stringify([operations, relationships]))
      .length <=
    64 * 1024
  );
}

export const transaction = transactionShape.refine(validTransactionChanges);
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
const updated = reference.extend({
  changed: z.boolean(),
  removed: z.literal(true).optional(),
});
const changedEdge = z
  .object({ type: recordKey, action: z.enum(['link', 'unlink']), id: recordId })
  .strict();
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
      relationships: z.array(changedEdge).min(1).max(15).optional(),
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
