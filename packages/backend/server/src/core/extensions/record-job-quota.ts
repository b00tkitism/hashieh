import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import { ceiling, charge, utcDay } from './record-quota';

const dayLimit = ceiling.workspaceJobsPerDay;
export type JobBudget = {
  workspace_id: string;
  extension_id: string;
  allocation: number;
};

// The schedule and enrollment are read together. Exclude exhausted tenants
// during selection so their oldest pending action cannot starve the queue.
// The transactional counters below are the final decision under contention.
function budget(kind: 'scheduled' | 'attempts') {
  const scheduling = kind === 'scheduled';
  const unit = scheduling ? Prisma.sql`scheduled` : Prisma.sql`attempts`;
  const key = scheduling ? 'jobsPerDay' : 'attemptsPerDay';
  const allocation = Prisma.sql`least(${ceiling[key] ?? 2147483647}::integer,
      coalesce((a.policy->'limits'->>${key}::text)::integer,2147483647))`;
  const available = Prisma.sql`coalesce((SELECT q.${unit}
    FROM extension_quota_days q WHERE q.workspace_id=s.workspace_id
      AND q.extension_id=s.extension_id AND q.day=${utcDay}),0)<${allocation}`;
  if (!scheduling) return { allocation, available };
  return {
    allocation,
    available: Prisma.sql`(${dayLimit}>0 AND ${available}
    AND NOT EXISTS(SELECT 1 FROM extension_job_days d
      WHERE d.workspace_id=s.workspace_id AND d.day=${utcDay} AND d.scheduled>=${dayLimit}))`,
  };
}
export const occurrences = budget('scheduled');
export const attempts = budget('attempts');

export async function chargeSchedule(
  tx: Transaction,
  identity: { workspaceId: string; extensionId: string },
  limit: number
) {
  if (!dayLimit || !limit) return false;
  // The workspace ceiling remains in force across all extensions. Never
  // consume the last shared slot on a failed per-extension reservation.
  await tx.$executeRaw`SAVEPOINT extension_schedule_quota`;
  const charged =
    await tx.$executeRaw`INSERT INTO extension_job_days(workspace_id,day,scheduled)
      VALUES(${identity.workspaceId},${utcDay},1)
      ON CONFLICT(workspace_id,day) DO UPDATE SET scheduled=extension_job_days.scheduled+1
      WHERE extension_job_days.scheduled<${dayLimit}`;
  const accepted =
    charged === 1 && (await charge(tx, identity, 'scheduled', limit));
  if (!accepted)
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT extension_schedule_quota`;
  await tx.$executeRaw`RELEASE SAVEPOINT extension_schedule_quota`;
  return accepted;
}

export async function chargeAttempt(tx: Transaction, row: JobBudget) {
  return charge(
    tx,
    { workspaceId: row.workspace_id, extensionId: row.extension_id },
    'attempts',
    row.allocation
  );
}
