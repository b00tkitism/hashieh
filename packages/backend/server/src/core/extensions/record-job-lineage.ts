import { randomUUID } from 'node:crypto';

import { retryKey } from '@affine/realtime/record-commit';
import {
  chainLimits,
  chainStop,
  jobInstant,
  type JobReason,
  type JobRun,
} from '@affine/realtime/record-jobs';
import { recordId } from '@affine/realtime/records';
import { z } from 'zod';

// This is private, server-issued provenance. Neither a public origin marker
// nor an extension-supplied retry key can create a chain.
export const lineage = z
  .object({
    execution: recordId,
    rootEvent: recordId,
    parentEvent: recordId.optional(),
    parentRun: retryKey.optional(),
    ruleRevision: recordId,
    path: z
      .array(recordId)
      .min(1)
      .max(chainLimits.depth)
      .refine(ids => new Set(ids).size === ids.length),
    actions: z.number().int().min(1).max(8),
    until: jobInstant,
    stop: chainStop.optional(),
  })
  .strict()
  .refine(
    chain =>
      !!chain.parentRun === chain.path.length > 1 &&
      !!chain.parentEvent === chain.path.length > 1
  );
export type Lineage = z.infer<typeof lineage>;
export function startExecution(
  schedule: { id: string; revision: string },
  event: string,
  steps: number,
  due: number
): Lineage {
  return {
    execution: randomUUID(),
    rootEvent: event,
    ruleRevision: schedule.revision,
    path: [schedule.id],
    actions: steps,
    until: Math.max(Date.now(), due) + chainLimits.elapsedMs,
  };
}

export function exposedChain(
  raw: unknown,
  reason: JobReason | null
): JobRun['chain'] {
  if (!raw) return;
  const chain = lineage.parse(raw);
  const stop =
    chain.stop ??
    (reason === 'cancelled' || reason === 'permission_denied'
      ? reason
      : reason === 'expired'
        ? 'deadline'
        : undefined);
  return {
    execution: chain.execution,
    depth: chain.path.length,
    ...(stop ? { stop } : {}),
  };
}
