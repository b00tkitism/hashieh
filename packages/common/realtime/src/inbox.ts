import { z } from 'zod';

// One allowlist at both boundaries. Reject additional fields so credentials,
// private notification payloads and invitation links never reach an extension.
export const key = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[A-Za-z0-9._~-]+$/)
  .refine(v => v !== '.' && v !== '..');
export const cursor = z
  .object({
    id: key,
    createdAt: z.number().int().positive().max(8640000000000000),
  })
  .strict();
const item = cursor.extend({ read: z.boolean(), senderId: key });
const note = item.extend({
  docId: key,
  title: z.string().max(510),
  mode: z.enum(['page', 'edgeless']),
});
export const entry = z.union([
  item
    .extend({
      kind: z.enum([
        'invitation',
        'invitation-accepted',
        'invitation-blocked',
        'invitation-rejected',
        'invitation-review-request',
        'invitation-review-approved',
        'invitation-review-declined',
      ]),
    })
    .strict(),
  note
    .extend({
      kind: z.literal('mention'),
      blockId: key.optional(),
      elementId: key.optional(),
    })
    .strict(),
  note
    .extend({
      kind: z.enum(['comment', 'comment-mention']),
      threadId: key,
      replyId: key.optional(),
    })
    .strict(),
]);
export const page = z
  .object({ items: z.array(entry).max(50), hasMore: z.boolean() })
  .strict();
export const count = z.number().int().nonnegative().safe();

export const scope = z.object({ accountId: key, workspaceId: key }).strict();
export const target = scope.extend({ id: key });
export const listing = scope.extend({
  after: cursor.optional(),
  limit: z.number().int().min(1).max(50),
  unreadOnly: z.boolean(),
});
export type InboxScope = z.infer<typeof scope>;
export type InboxCursor = z.infer<typeof cursor>;
export type InboxEntry = z.infer<typeof entry>;
