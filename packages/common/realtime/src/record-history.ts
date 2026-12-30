import { z } from 'zod';

import {
  dataOfRecord,
  recordErrorCode,
  recordId,
  recordIdentity,
  recordKey,
  recordScope,
} from './records';

// Event UUIDs are public. The database position and the number of skipped
// changes must never be exposed to a reader.
export const historyCursor = z
  .string()
  .regex(/^(?:[a-f0-9-]{36}|start[0-9]{1,16})\.[a-f0-9]{64}$/);
export const historyOptions = z
  .object({
    id: recordId.optional(),
    after: historyCursor.optional(),
    first: z.number().int().min(1).max(16).optional(),
    tail: z.boolean().optional(),
  })
  .strict()
  .refine(value => !value.tail || (!value.after && !value.first));
export const historyRequest = recordScope.extend({
  task: z.discriminatedUnion('action', [
    z.object({ action: z.literal('history'), spec: historyOptions }).strict(),
    z.object({ action: z.literal('head') }).strict(),
  ]),
});
export type HistoryRequest = z.infer<typeof historyRequest>;
export const recordEvent = z
  .object({
    eventId: recordId,
    operationId: recordId,
    origin: recordId.optional(),
    actor: recordIdentity.shape.accountId,
    at: z.number().int().nonnegative().safe(),
    type: recordKey,
    id: recordId,
    action: z.enum(['create', 'update', 'delete']),
    before: dataOfRecord.nullable(),
    after: dataOfRecord.nullable(),
  })
  .strict()
  .refine(
    e =>
      !!e.before === (e.action !== 'create') &&
      !!e.after === (e.action !== 'delete') &&
      [e.before, e.after].every(r => !r || (r.id === e.id && r.type === e.type))
  );
export type RecordEvent = z.infer<typeof recordEvent>;
export const historyReply = recordScope.extend({
  result: z.discriminatedUnion('status', [
    z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
    z.object({ status: z.literal('gap') }).strict(),
    z
      .object({
        status: z.literal('head'),
        marker: z.string().regex(/^[a-f0-9]{64}$/),
        validFor: z.number().int().min(0).max(300000),
      })
      .strict(),
    z
      .object({
        status: z.literal('page'),
        cursor: historyCursor,
        more: z.boolean(),
        events: z.array(recordEvent).max(16),
        validFor: z.number().int().min(0).max(300000),
      })
      .strict(),
  ]),
});
export type HistoryReply = z.infer<typeof historyReply>;
