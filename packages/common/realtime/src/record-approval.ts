import { z } from 'zod';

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
export const approvalDraft = rule
  .extend({
    updates: z.array(approvalUpdate).min(1).max(8),
  })
  .refine(
    value =>
      value.required <= value.reviewers.length &&
      new Set(value.updates.map(u => u.id)).size === value.updates.length &&
      new TextEncoder().encode(JSON.stringify(value.updates)).length <=
        32 * 1024
  );
export type ApprovalDraft = z.infer<typeof approvalDraft>;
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
