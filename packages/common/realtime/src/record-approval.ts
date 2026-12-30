import { z } from 'zod';

import { transactionEdge, validTransactionChanges } from './record-commit';
import { contentType } from './record-files';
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

export const approvalLifetime = 7 * 86400_000;
const account = recordIdentity.shape.accountId;
const time = z.number().int().positive().max(8640000000000000);
const reason = z
  .string()
  .min(1)
  .max(512)
  .refine(
    text =>
      text.trim() === text &&
      !/[\p{Cc}\p{Cs}\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(
        text
      )
  );
const reviewers = z
  .array(account)
  .min(1)
  .max(8)
  .refine(ids => new Set(ids).size === ids.length);
export const approvalUpdate = z
  .object({
    id: recordId,
    version: recordId.nullable(),
    values: z
      .custom<Record<string, RecordCell | null>>(boundedValues)
      .refine(v => Object.keys(v).length > 0),
  })
  .strict();
const rule = z
  .object({
    reviewers,
    required: z.number().int().min(1).max(8),
    expiresAt: time,
  })
  .strict();
const relationships = z.array(transactionEdge).min(1).max(8).optional();
export const approvalDraft = rule
  .extend({
    updates: z.array(approvalUpdate).max(8),
    relationships,
  })
  .refine(
    value =>
      value.required <= value.reviewers.length &&
      (value.updates.length > 0 || !!value.relationships) &&
      new Set(value.updates.map(u => u.id)).size === value.updates.length &&
      new TextEncoder().encode(
        JSON.stringify([value.updates, value.relationships])
      ).length <=
        32 * 1024
  );
export type ApprovalDraft = z.infer<typeof approvalDraft>;
// A proposal edits a single declared type. Relationship endpoints can be
// other declared types. Empty updates permit a pure link or unlink without
// manufacturing a write to an unrelated record.
export function approvalChanges(
  type: string,
  version: number,
  draft: ApprovalDraft
) {
  const { updates, relationships } = draft;
  const operations = updates.map(({ id, version: expected, values }) => ({
    type,
    id,
    version,
    values,
    ...(expected === null ? {} : { expected }),
  }));
  const plan = { operations, ...(relationships ? { relationships } : {}) };
  if (
    relationships?.some(
      item => item.type !== type || item.version !== version
    ) ||
    !validTransactionChanges(plan)
  )
    return;
  return plan;
}

const affected = z
  .object({
    type: recordKey,
    id: recordId,
    version: recordId.nullable(),
    source: recordKey.optional(),
    destination: recordKey.optional(),
    inherited: z.literal(true).optional(),
  })
  .strict();
const reviewedFile = z
  .object({
    id: recordId,
    field: recordKey,
    file: recordId,
    kind: z.enum(['before', 'after', 'retained']),
    mime: contentType,
    bytes: z.number().int().positive(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
const endpoint = z
  .object({ kind: z.literal('record'), type: recordKey, id: recordId })
  .strict();
export const guardedLink = z
  .object({ id: recordId, key: recordKey, from: endpoint, to: endpoint })
  .strict();
const retainedReference = z
  .object({ id: recordId, field: recordKey, target: recordId })
  .strict();
export const approvalEffects = z
  .object({
    records: z.array(affected).min(1).max(256),
    files: z.array(reviewedFile).max(64),
    links: z.array(guardedLink).min(1).max(128).optional(),
    references: z.array(retainedReference).min(1).max(256).optional(),
  })
  .strict();
export type ApprovalEffects = z.infer<typeof approvalEffects>;

const reference = z.object({ id: recordId, revision: recordId }).strict();
const decide = reference.extend({
  kind: z.enum(['approve', 'reject', 'withdraw', 'cancel']),
  reason: reason.optional(),
});
export const approvalChange = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('submit'), id: recordId, draft: approvalDraft })
    .strict(),
  reference.extend({ kind: z.literal('revise'), draft: approvalDraft }),
  decide,
]);
export type ApprovalChange = z.infer<typeof approvalChange>;
export const approvalPage = z
  .object({
    first: z.number().int().min(1).max(32),
    after: recordId.optional(),
  })
  .strict();
export const approvalRequest = recordScope.extend({
  task: z.discriminatedUnion('action', [
    z.object({ action: z.literal('approval-get'), id: recordId }).strict(),
    approvalPage.extend({ action: z.literal('approval-pending') }),
    approvalPage.extend({ action: z.literal('approval-updates') }),
    z
      .object({ action: z.literal('approval-plan'), change: approvalChange })
      .strict(),
  ]),
});
export const approvalApply = recordScope.extend({
  task: z
    .object({
      action: z.literal('approval-apply'),
      change: approvalChange,
      revision: recordId,
    })
    .strict(),
  review: recordReview,
});
export type ApprovalRequest = z.infer<typeof approvalRequest>;
export type ApprovalApply = z.infer<typeof approvalApply>;
const event = z.enum([
  'submit',
  'revise',
  'approve',
  'reject',
  'withdraw',
  'cancel',
  'applied',
  'failed',
  'expired',
]);
const vote = z
  .object({
    reviewer: account,
    kind: z.enum(['approve', 'reject', 'withdraw']),
    at: time,
    reason: reason.optional(),
  })
  .strict();
export type ApprovalVote = z.infer<typeof vote>;
const key = reference.extend({ type: recordKey });
const summary = key.extend({
  requester: account,
  ...rule.shape,
  state: z.enum([
    'pending',
    'cancelled',
    'applied',
    'failed',
    'rejected',
    'expired',
    'invalidated',
  ]),
  operationId: recordId.optional(),
});
export type ApprovalSummary = z.infer<typeof summary>;
const details = summary.extend({
  updates: z.array(approvalUpdate.extend({ before: recordValues })).max(8),
  decisions: z.array(vote).max(32),
  relationships,
  effects: approvalEffects.optional(),
});
export type ApprovalDetails = z.infer<typeof details>;
const notice = key.extend({ eventId: recordId, kind: event, at: time });
export type ApprovalNotice = z.infer<typeof notice>;

export const approvalReply = recordScope.extend({
  result: z.discriminatedUnion('status', [
    z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
    z
      .object({
        status: z.literal('pending'),
        items: z.array(summary).max(32),
        next: recordId.optional(),
      })
      .strict(),
    z
      .object({
        status: z.literal('updates'),
        items: z.array(notice).max(32),
        next: recordId.optional(),
      })
      .strict(),
    z.object({ status: z.literal('details'), request: details }).strict(),
    z
      .object({
        status: z.literal('review'),
        request: details,
        review: recordReview,
        validFor: z.number().int().min(0).max(120000),
      })
      .strict(),
    z.object({ status: z.literal('saved'), request: summary }).strict(),
  ]),
});
export type ApprovalReply = z.infer<typeof approvalReply>;
