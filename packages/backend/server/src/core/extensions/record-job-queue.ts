import { createRetryKey } from '@affine/realtime/record-commit';
import { type JobReason, jobRetryWindow } from '@affine/realtime/record-jobs';
import { type PrismaClient } from '@prisma/client';

import { durableScope, type Transaction } from './authority';
import {
  attempts,
  chargeAttempt,
  chargeSchedule,
  type JobBudget,
  occurrences,
} from './record-job-quota';
import {
  auditJob,
  definition,
  type JobRow,
  type ScheduleRow,
  stopPending,
} from './record-job-store';
import { dueRun } from './record-job-time';

const claimMs = 45000;
export type Claim = {
  job: string;
  schedule: string;
  lease: string;
  scope: unknown;
};
export class LostClaim extends Error {}

// Lock enrollment before schedule for the short admission step.
// A long delay produces one coalesced run, never an unbounded recurrence scan.
export async function scheduleDue(db: PrismaClient) {
  return db.$transaction(async tx => {
    const [schedule] = await tx.$queryRaw<
      (ScheduleRow & JobBudget)[]
    >`SELECT s.*, ${occurrences.allocation} AS allocation FROM extension_authorizations a
     JOIN extension_schedules s ON s.workspace_id=a.workspace_id AND s.extension_id=a.extension_id
     WHERE (s.state IN ('active','paused') AND s.expires_at<=clock_timestamp()) OR
     (s.state='active' AND s.next_at<=clock_timestamp()
       AND ${occurrences.available}
       AND NOT EXISTS(SELECT 1 FROM extension_jobs j WHERE j.schedule_id=s.id AND j.state IN ('waiting','running')))
     ORDER BY s.next_at,s.id LIMIT 1 FOR SHARE OF a SKIP LOCKED FOR UPDATE OF s SKIP LOCKED`;
    if (!schedule) return false;
    const [{ instant }] = await tx.$queryRaw<
      { instant: Date }[]
    >`SELECT clock_timestamp() AS instant`;
    const now = instant.getTime();
    const checked = definition.safeParse(schedule.definition);
    const scoped = durableScope.safeParse(schedule.scope);
    if (
      !checked.success ||
      !scoped.success ||
      !schedule.next_at ||
      schedule.expires_at.getTime() <= now
    ) {
      const expired = schedule.expires_at.getTime() <= now;
      await stopPending(tx, schedule, expired ? 'expired' : 'revoked');
      await tx.$executeRaw`UPDATE extension_schedules SET state=${expired ? 'expired' : 'revoked'},revision=gen_random_uuid(),
       next_at=NULL,changed_at=clock_timestamp() WHERE id=${schedule.id}::uuid`;
      await auditJob(tx, schedule, expired ? 'expire' : 'revoke');
      return true;
    }
    const { draft } = checked.data;
    const due = dueRun(draft, schedule.next_at.getTime(), now);
    if (!due) return false;
    const charged = await chargeSchedule(
      tx,
      {
        workspaceId: schedule.workspace_id,
        extensionId: schedule.extension_id,
      },
      schedule.allocation
    );
    if (!charged) return false;
    const id = createRetryKey(now);
    const skip = due.skip;
    await tx.$executeRaw`INSERT INTO extension_jobs(id,schedule_id,due_at,available_at,expires_at,attempt_limit,state,reason,ended_at,total)
    VALUES(${id}::uuid,${schedule.id}::uuid,${new Date(due.at)},${instant},${new Date(Math.min(draft.expiresAt, now + jobRetryWindow))},
     ${draft.attempts},${skip ? 'skipped' : 'waiting'},${skip ? 'missed' : null},${skip ? instant : null},${draft.batch?.changes.length ?? 0})`;
    await auditJob(
      tx,
      schedule,
      skip ? 'skip' : 'queued',
      { id, attempts: 0 },
      skip ? 'missed' : undefined
    );
    // A recurring occurrence doesn't invalidate unrelated pause requests.
    await tx.$executeRaw`UPDATE extension_schedules SET next_at=${due.next === null ? null : new Date(due.next)},
      state=${due.next === null && !draft.batch ? 'finished' : 'active'},changed_at=clock_timestamp()
      WHERE id=${schedule.id}::uuid`;
    return true;
  });
}

/** A row lock covers allocation only. During actual execution the token is
 * checked again in the transaction containing the result and all effects. */
export async function claimJob(db: PrismaClient) {
  return db.$transaction(async tx => {
    const [row] = await tx.$queryRaw<
      (JobRow & JobBudget & { owner_id: string; scope: unknown; now: Date })[]
    >`
      SELECT j.*,s.owner_id,s.scope,s.workspace_id,s.extension_id,clock_timestamp() AS now,
        ${attempts.allocation} AS allocation
      FROM extension_authorizations a
      JOIN extension_schedules s ON s.workspace_id=a.workspace_id AND s.extension_id=a.extension_id
      JOIN extension_jobs j ON j.schedule_id=s.id
      WHERE j.state IN ('waiting','running') AND j.available_at<=clock_timestamp()
        AND s.state IN ('active','finished')
        AND (j.attempts-j.chunk_index>=j.attempt_limit OR j.expires_at<=clock_timestamp()
          OR ${attempts.available})
      ORDER BY j.available_at,j.id LIMIT 1 FOR SHARE OF a SKIP LOCKED FOR UPDATE OF s,j SKIP LOCKED`;
    if (!row) return;
    const owner = { id: row.schedule_id, owner_id: row.owner_id };
    if (
      row.attempts - row.chunk_index < row.attempt_limit &&
      row.now < row.expires_at &&
      !(await chargeAttempt(tx, row))
    )
      return;
    if (row.state === 'running')
      await auditJob(tx, owner, 'abandoned', row, 'abandoned');
    if (
      row.attempts - row.chunk_index >= row.attempt_limit ||
      row.now >= row.expires_at
    ) {
      const expired = row.now >= row.expires_at;
      const reason = expired ? 'expired' : 'abandoned';
      await tx.$executeRaw`UPDATE extension_jobs SET state=${expired ? 'expired' : 'failed'},reason=${reason},lease_id=NULL,ended_at=clock_timestamp()
       WHERE id=${row.id}::uuid`;
      if (row.total)
        await tx.$executeRaw`UPDATE extension_schedules SET state='finished',changed_at=clock_timestamp()
       WHERE id=${row.schedule_id}::uuid`;
      await auditJob(tx, owner, expired ? 'expire' : 'fail', row, reason);
      return null;
    }
    const [claim] = await tx.$queryRaw<
      { token: string; attempts: number }[]
    >`UPDATE extension_jobs SET state='running',
    attempts=attempts+1,lease_id=gen_random_uuid(),available_at=${new Date(row.now.getTime() + claimMs)},reason=NULL
    WHERE id=${row.id}::uuid RETURNING lease_id AS token,attempts`;
    await auditJob(tx, owner, 'claim', {
      id: row.id,
      attempts: claim.attempts,
    });
    return {
      job: row.id,
      schedule: row.schedule_id,
      lease: claim.token,
      scope: row.scope,
    } satisfies Claim;
  });
}

export async function lockedClaim(tx: Transaction, claim: Claim) {
  const [row] = await tx.$queryRaw<
    ScheduleRow[]
  >`SELECT * FROM extension_schedules
   WHERE id=${claim.schedule}::uuid AND state IN ('active','finished') FOR UPDATE`;
  if (!row) return;
  const [job] = await tx.$queryRaw<JobRow[]>`SELECT * FROM extension_jobs
   WHERE id=${claim.job}::uuid AND schedule_id=${claim.schedule}::uuid AND lease_id=${claim.lease}::uuid
   AND state='running' AND available_at>clock_timestamp() FOR UPDATE`;
  if (!job) return;
  return { row, job };
}

export async function finishJob(
  tx: Transaction,
  row: ScheduleRow,
  job: JobRow,
  reason?: JobReason,
  operation?: string
) {
  const consumed = job.attempts - job.chunk_index;
  const retry = reason === 'unavailable' && consumed < job.attempt_limit;
  const revoked =
    reason === 'permission_denied' ||
    reason === 'version' ||
    reason === 'disabled';
  const state = retry
    ? 'waiting'
    : revoked
      ? 'revoked'
      : reason === 'condition'
        ? 'skipped'
        : reason === 'expired'
          ? 'expired'
          : reason
            ? 'failed'
            : 'completed';
  const wait = retry ? Math.min(600, 15 * 2 ** (consumed - 1)) : 0;
  const changed =
    await tx.$executeRaw`UPDATE extension_jobs SET state=${state},lease_id=NULL,
    available_at=LEAST(expires_at,clock_timestamp()+${wait}*interval '1 second'),
    reason=${reason ?? null},operation_id=${operation ?? null}::uuid,
    ended_at=CASE WHEN ${retry} THEN NULL ELSE clock_timestamp() END
    WHERE id=${job.id}::uuid AND lease_id=${job.lease_id}::uuid AND state='running'
      AND available_at>clock_timestamp() AND (${state === 'expired'} OR expires_at>clock_timestamp())`;
  if (changed !== 1) throw new LostClaim();
  await auditJob(
    tx,
    row,
    retry
      ? 'retry'
      : revoked
        ? 'revoke'
        : state === 'expired'
          ? 'expire'
          : state === 'skipped'
            ? 'skip'
            : reason
              ? 'fail'
              : 'complete',
    job,
    reason
  );
  if (revoked) {
    await tx.$executeRaw`UPDATE extension_schedules SET state='revoked',changed_at=clock_timestamp(),revision=gen_random_uuid(),next_at=NULL WHERE id=${row.id}::uuid`;
    await stopPending(tx, row, 'revoked');
  } else if (job.total && !retry) {
    await tx.$executeRaw`UPDATE extension_schedules SET state='finished',changed_at=clock_timestamp()
     WHERE id=${row.id}::uuid`;
  }
}

export async function retireJobs(tx: Transaction) {
  await tx.$executeRaw`DELETE FROM extension_quota_days
    WHERE (workspace_id,extension_id,day) IN (
      SELECT workspace_id,extension_id,day FROM extension_quota_days
      WHERE day<(now() AT TIME ZONE 'UTC')::date-2 ORDER BY day
      LIMIT 512 FOR UPDATE SKIP LOCKED)`;
  await tx.$executeRaw`DELETE FROM extension_job_days WHERE day < (now() AT TIME ZONE 'UTC')::date-2`;
  await tx.$executeRaw`DELETE FROM extension_job_audit WHERE seq IN (SELECT seq FROM extension_job_audit
   WHERE occurred_at<now() - 90 * interval '24 hours' ORDER BY occurred_at LIMIT 1024 FOR UPDATE SKIP LOCKED)`;
  await tx.$executeRaw`DELETE FROM extension_jobs WHERE id IN (SELECT id FROM extension_jobs
   WHERE ended_at<now() - 90 * interval '24 hours' ORDER BY ended_at LIMIT 256 FOR UPDATE SKIP LOCKED)`;
  await tx.$executeRaw`DELETE FROM extension_schedules WHERE id IN (SELECT s.id FROM extension_schedules s
    WHERE state IN ('finished','cancelled','revoked','expired') AND changed_at<now() - 90 * interval '24 hours'
    AND NOT EXISTS (SELECT 1 FROM extension_jobs j WHERE j.schedule_id=s.id) ORDER BY changed_at LIMIT 128 FOR UPDATE SKIP LOCKED)`;
}
