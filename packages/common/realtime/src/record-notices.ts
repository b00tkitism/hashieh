import { z } from 'zod';

import {
  boundedValues,
  extensionName,
  recordId,
  recordIdentity,
  recordKey,
  recordValues,
} from './records';

const scope = z.object({ accountId: recordIdentity.shape.accountId }).strict();
const item = scope.extend({ id: recordId });
const cursor = z.string().min(1).max(1024);
const entry = z
  .object({
    id: recordId,
    at: z.number().int().positive().max(8640000000000000),
    read: z.boolean(),
  })
  .strict();
const detail = z
  .object({
    workspaceId: recordIdentity.shape.workspaceId,
    extensionId: extensionName,
    type: recordKey,
    id: recordId,
    values: recordValues.refine(boundedValues).optional(),
  })
  .strict();
export const noticeInput = z.discriminatedUnion('action', [
  scope.extend({
    action: z.literal('list'),
    first: z.number().int().min(1).max(32).optional(),
    after: cursor.optional(),
  }),
  item.extend({ action: z.literal('open') }),
  item.extend({ action: z.literal('mark'), read: z.boolean() }),
  scope.extend({
    action: z.literal('alert'),
    channel: z.enum(['desktop', 'mobile']),
  }),
]);
export const noticeReply = z.discriminatedUnion('action', [
  scope.extend({
    action: z.literal('list'),
    expiresInMs: z.number().int().min(0).max(120000),
    items: z.array(entry).max(32),
    next: cursor.optional(),
    unread: z.number().int().nonnegative().safe(),
  }),
  item.extend({
    action: z.literal('open'),
    record: detail.nullable(),
    expiresInMs: z.number().int().min(0).max(60000),
  }),
  item.extend({ action: z.literal('mark'), changed: z.boolean() }),
  scope.extend({ action: z.literal('alert'), show: z.boolean() }),
]);
export type NoticeInput = z.infer<typeof noticeInput>;
export type NoticeReply = z.infer<typeof noticeReply>;
export type RecordNoticeEntry = z.infer<typeof entry>;
export type RecordNoticeDetails = z.infer<typeof detail>;
