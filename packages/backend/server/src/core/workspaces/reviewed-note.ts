import { z } from 'zod';

export const id = z.string().min(1).max(512);
export const target = z.object({ workspaceId: id, docId: id }).strict();
const time = z.number().int().positive().max(8640000000000000);
export const reviewedNote = target
  .extend({
    accountId: id,
    revision: z
      .object({
        updatedAt: time,
        rootUpdatedAt: time.nullable(),
        lifecycleUpdatedAt: time.nullable(),
        trashedAt: time.nullable(),
      })
      .strict(),
    permissionGeneration: z.string().regex(/^(0|[1-9]\d{0,18})$/),
    reviewedAt: time,
  })
  .strict();

export const sharedTitle = z.string().max(65536).nullable();
