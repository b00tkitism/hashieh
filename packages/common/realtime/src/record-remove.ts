import { z } from 'zod';

import {
  dataOfRecord,
  recordErrorCode,
  recordId,
  recordReview,
  recordScope,
} from './records';

const row = z.object({ id: recordId, expected: recordId }).strict();
export const removalRequest = recordScope.extend({
  task: row.extend({ action: z.literal('remove-plan') }),
});
export const removalApply = recordScope.extend({
  task: row.extend({ action: z.literal('remove') }),
  review: recordReview,
});
export const removalReply = recordScope.extend({
  result: z.discriminatedUnion('status', [
    z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
    z
      .object({
        status: z.literal('review'),
        review: recordReview,
        before: dataOfRecord,
        validFor: z.number().int().min(0).max(120000),
      })
      .strict(),
    z.object({ status: z.literal('removed'), id: recordId }).strict(),
  ]),
});
export type RemovalRequest = z.infer<typeof removalRequest>;
export type RemovalApply = z.infer<typeof removalApply>;
export type RemovalReply = z.infer<typeof removalReply>;
