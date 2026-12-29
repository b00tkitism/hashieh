import { z } from 'zod';

import { retryKey } from './record-commit';
import {
  recordErrorCode,
  recordId,
  recordKey,
  recordReview,
  recordScope,
} from './records';

export const incomingEventBytes = 32 * 1024;
export const connectionLifetime = 90 * 86400_000;
const epoch = z.number().int().positive().max(8640000000000000);
export const connectionLabel = z
  .string()
  .min(1)
  .max(96)
  .refine(
    label =>
      label.trim() === label &&
      !/[\p{Cc}\p{Cs}\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(
        label
      )
  );
export const connectionFields = z
  .array(recordKey)
  .max(32)
  .refine(keys => new Set(keys).size === keys.length);
const grant = z
  .object({
    receive: connectionFields,
    send: connectionFields,
    expiresAt: epoch,
  })
  .strict();
const origin = z
  .string()
  .max(270)
  .regex(/^https:\/\/[a-z0-9][a-z0-9.-]*[a-z]$/);
export const connectionProfile = grant.extend({
  id: recordId,
  service: connectionLabel,
  account: connectionLabel,
  origin: origin.optional(),
});
export type ConnectionProfile = z.infer<typeof connectionProfile>;
export const connectionState = connectionProfile.extend({
  revision: recordId,
  state: z.enum([
    'active',
    'expired',
    'revoked',
    'suspended',
    'renewal_required',
    'unavailable',
  ]),
  next: z.number().int().positive().safe(),
  lastReceivedAt: epoch.optional(),
  lastSentAt: epoch.optional(),
});
export type ConnectionState = z.infer<typeof connectionState>;
export const connectionStep = z.discriminatedUnion('action', [
  grant.extend({ action: z.literal('link'), id: recordId }),
  grant.extend({
    action: z.literal('renew'),
    id: recordId,
    revision: recordId,
  }),
  z
    .object({ action: z.literal('revoke'), id: recordId, revision: recordId })
    .strict(),
]);
export type ConnectionStep = z.infer<typeof connectionStep>;
const receipt = z
  .object({
    eventId: retryKey,
    sequence: z.number().int().positive().safe(),
    at: epoch,
  })
  .strict();
export const receiptPage = z
  .object({
    id: recordId,
    first: z.number().int().min(1).max(50),
    before: z.number().int().positive().safe().optional(),
  })
  .strict();
export const connectionRequest = recordScope.extend({
  task: z.discriminatedUnion('action', [
    z.object({ action: z.literal('connection-available') }).strict(),
    z.object({ action: z.literal('connection-list') }).strict(),
    receiptPage.extend({ action: z.literal('connection-receipts') }),
    z
      .object({ action: z.literal('connection-plan'), step: connectionStep })
      .strict(),
  ]),
});
export const connectionApply = recordScope.extend({
  task: z
    .object({ action: z.literal('connection-apply'), step: connectionStep })
    .strict(),
  review: recordReview,
});
export const connectionReply = recordScope.extend({
  result: z.discriminatedUnion('status', [
    z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
    z
      .object({
        status: z.literal('available'),
        profiles: z.array(connectionProfile).max(32),
      })
      .strict(),
    z
      .object({
        status: z.literal('list'),
        items: z.array(connectionState).max(32),
      })
      .strict(),
    z
      .object({
        status: z.literal('receipts'),
        id: recordId,
        items: z.array(receipt).max(50),
        next: z.number().int().positive().safe().optional(),
      })
      .strict(),
    z
      .object({
        status: z.literal('review'),
        review: recordReview,
        validFor: z.number().int().min(0).max(120000),
        before: connectionState.nullable(),
        after: connectionProfile,
      })
      .strict(),
    z
      .object({ status: z.literal('saved'), connection: connectionState })
      .strict(),
  ]),
});
export type ConnectionRequest = z.infer<typeof connectionRequest>;
export type ConnectionApply = z.infer<typeof connectionApply>;
export type ConnectionReply = z.infer<typeof connectionReply>;
