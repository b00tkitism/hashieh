import { z } from 'zod';

import {
  recordErrorCode,
  recordId,
  recordIdentity,
  recordKey,
  recordReview,
  recordScope,
} from './records';

export const channel = z.enum(['inbox', 'desktop', 'mobile', 'email', 'push']);
const unique = (items: string[]) => new Set(items).size === items.length;
const channels = z
  .array(channel)
  .min(1)
  .max(5)
  .refine(a => unique(a) && a.includes('inbox'));
const watched = z
  .array(z.enum(['create', 'update', 'scheduled']))
  .min(1)
  .max(3)
  .refine(unique);
const outgoing = z
  .array(z.enum(['create', 'update', 'delete']))
  .min(1)
  .max(3)
  .refine(unique);
const submitted = z
  .object({ id: recordId, revision: recordId.optional() })
  .strict();
export const recipientSelectors = z
  .array(
    z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('member'), field: recordKey }).strict(),
      z.object({ kind: z.literal('role'), role: recordKey }).strict(),
      z
        .object({
          kind: z.literal('subscription'),
          records: z.array(recordId).min(1).max(32).refine(unique),
        })
        .strict(),
    ])
  )
  .min(1)
  .max(8)
  .refine(items =>
    unique(
      items.map(item =>
        item.kind === 'member'
          ? 'field.' + item.field
          : item.kind === 'role'
            ? 'role.' + item.role
            : 'subscriptions'
      )
    )
  );
export type RecipientSelectors = z.infer<typeof recipientSelectors>;
const follow = submitted.extend({
  action: z.literal('follow'),
  channels,
  actions: watched,
  record: recordId.optional(),
  selectors: recipientSelectors.optional(),
});
const send = submitted.extend({
  action: z.literal('send'),
  connection: recordId,
  fields: z.array(recordKey).min(1).max(16).refine(unique),
  actions: outgoing,
});
export const routeKind = z.enum(['follow', 'send']);
const control = z
  .object({ id: recordId, kind: routeKind, revision: recordId })
  .strict();
export const routeChange = z.discriminatedUnion('action', [
  follow,
  send,
  control.extend({ action: z.literal('mute') }),
  control.extend({ action: z.literal('remove') }),
]);
export type RouteChange = z.infer<typeof routeChange>;
const first = z.number().int().min(1).max(32);
export const deliveryRequest = recordScope.extend({
  task: z.discriminatedUnion('action', [
    z.object({ action: z.literal('routes'), kind: routeKind }).strict(),
    z
      .object({
        action: z.literal('delivery-log'),
        kind: routeKind,
        first,
        after: recordId.optional(),
      })
      .strict(),
    z
      .object({ action: z.literal('delivery-plan'), change: routeChange })
      .strict(),
  ]),
});
export const deliveryApply = recordScope.extend({
  review: recordReview,
  task: z
    .object({ action: z.literal('delivery-apply'), change: routeChange })
    .strict(),
});
export type DeliveryRequest = z.infer<typeof deliveryRequest>;
export type DeliveryApply = z.infer<typeof deliveryApply>;
const time = z.number().int().positive().max(8640000000000000);
const route = control.extend({
  type: recordKey,
  state: z.enum(['active', 'muted', 'inactive']),
  updatedAt: time,
  owner: recordIdentity.shape.accountId,
  settings: z
    .discriminatedUnion('action', [
      follow.omit({ id: true, revision: true }),
      send.omit({ id: true, revision: true }),
    ])
    .optional(),
});
export type Route = z.infer<typeof route>;
const destination = z
  .object({
    recordScope: recordKey.optional(),
    origin: z.string().min(1).max(512),
    account: z.string().max(512),
    service: z.string().max(256),
    expiresAt: time,
  })
  .strict();
export type RouteDestination = z.infer<typeof destination>;
const state = z.enum([
  'pending',
  'running',
  'sent',
  'queued',
  'failed',
  'revoked',
  'skipped',
  'expired',
]);
const reason = z.enum([
  'permission_denied',
  'stale',
  'disabled',
  'unavailable',
  'delivery_failed',
  'expired',
  'abandoned',
  'limit',
  'cancelled',
  'changed',
  'read',
]);
const attempt = z
  .object({
    state,
    attempt: z.number().int().min(0).max(8),
    reason: reason.optional(),
    at: time,
  })
  .strict();
const receipt = z
  .object({
    id: recordId,
    event: recordId,
    channel: z.union([channel, z.literal('request')]),
    connection: recordId.optional(),
    state,
    attempts: z.number().int().min(0).max(8),
    createdAt: time,
    nextAt: time.optional(),
    reason: reason.optional(),
    history: z.array(attempt).max(24),
  })
  .strict();
export type DeliveryReceipt = z.infer<typeof receipt>;
export type DeliveryReason = z.infer<typeof reason>;
export const deliveryReply = recordScope.extend({
  result: z.discriminatedUnion('status', [
    z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
    z
      .object({ status: z.literal('routes'), items: z.array(route).max(32) })
      .strict(),
    z
      .object({
        status: z.literal('log'),
        items: z.array(receipt).max(32),
        next: recordId.optional(),
      })
      .strict(),
    z
      .object({
        status: z.literal('review'),
        review: recordReview,
        validFor: z.number().int().min(1).max(120000),
        destination: destination.optional(),
        before: route.optional(),
      })
      .strict(),
    z.object({ status: z.literal('saved'), route }).strict(),
    z.object({ status: z.literal('removed'), id: recordId }).strict(),
  ]),
});
export type DeliveryReply = z.infer<typeof deliveryReply>;
