import {
  type JobChange,
  jobDraft,
  type JobReason,
  type JobReply,
  type JobRun,
  jobRun,
  type Schedule,
  schedule,
} from '@affine/realtime/record-jobs';
import { recordId } from '@affine/realtime/records';
import { Prisma } from '@prisma/client';
import { z } from 'zod';

import { durableScope, type Transaction } from './authority';
import { forbidden, limit, type RecordRights, stale } from './permissions';

export const definition = z
  .object({
    draft: jobDraft,
    destinations: z
      .array(z.object({ id: recordId, revision: recordId }).strict())
      .max(8),
  })
  .strict();
export type Definition = z.infer<typeof definition>;
export type ScheduleRow = {
  id: string;
  revision: string;
  scope: unknown;
  definition: unknown;
  state: Schedule['state'];
  type_id: string;
  created_at: Date;
  next_at: Date | null;
  expires_at: Date;
  owner_id: string;
};
export type JobRow = {
  id: string;
  schedule_id: string;
  due_at: Date;
  state: JobRun['state'];
  expires_at: Date;
  available_at: Date;
  attempt_limit: number;
  attempts: number;
  replays: number;
  reason: JobReason | null;
  operation_id: string | null;
  lease_id: string | null;
};
type Result = JobReply['result'];
type Command = Exclude<JobChange, { kind: 'schedule' }>;
type Audit =
  | JobRun['history'][number]['action']
  | JobChange['kind']
  | 'queued'
  | 'exhausted';
export const missing = { status: 'error', code: 'not_found' } as const;
export const invalid = { status: 'error', code: 'invalid' } as const;
export const conflict = { status: 'error', code: 'conflict' } as const;
export const accessible = (rights: RecordRights) =>
  !rights.access.guest &&
  rights.role === 'admin' &&
  rights.can('administer') &&
  rights.can('automate');

export function publicSchedule(row: ScheduleRow): Schedule {
  return schedule.parse({
    id: row.id,
    revision: row.revision,
    type: row.type_id,
    owner: row.owner_id,
    state: row.state,
    nextAt: row.next_at?.getTime() ?? null,
    createdAt: row.created_at.getTime(),
    expiresAt: row.expires_at.getTime(),
  });
}

function mine(rights: RecordRights) {
  const { workspaceId, extensionId, accountId } = rights.identity;
  return Prisma.sql`workspace_id=${workspaceId} AND extension_id=${extensionId} AND type_id=${rights.schema.type} AND owner_id=${accountId}`;
}

export async function auditJob(
  tx: Transaction,
  row: Pick<ScheduleRow, 'id' | 'owner_id'>,
  action: Audit,
  job?: Pick<JobRow, 'id' | 'attempts'>,
  reason?: JobReason
) {
  await tx.$executeRaw`INSERT INTO extension_job_audit(schedule_id,job_id,account_id,action,attempt,reason)
 VALUES(${row.id}::uuid,${job?.id ?? null}::uuid,${row.owner_id},${action},${job?.attempts ?? null},${reason ?? null})`;
}

export async function listSchedules(
  tx: Transaction,
  rights: RecordRights,
  first: number,
  after?: string
): Promise<Result> {
  const rows = await tx.$queryRaw<
    ScheduleRow[]
  >`SELECT id,revision,type_id,owner_id,state,next_at,created_at,expires_at
 FROM extension_schedules WHERE ${mine(rights)} AND (${after ?? null}::uuid IS NULL OR id>${after ?? null}::uuid)
 ORDER BY id LIMIT ${first + 1}`;
  const items = rows.slice(0, first).map(publicSchedule);
  return {
    status: 'schedules',
    items,
    ...(rows.length > first ? { next: items[first - 1].id } : {}),
  };
}

export async function runs(
  tx: Transaction,
  rights: RecordRights,
  id: string,
  first: number,
  after?: string
): Promise<Result> {
  const [row] = await tx.$queryRaw<
    ScheduleRow[]
  >`SELECT id,revision,type_id,owner_id,state,next_at,created_at,expires_at
 FROM extension_schedules WHERE ${mine(rights)} AND id=${id}::uuid FOR SHARE`;
  if (!row) return missing;
  const rows = await tx.$queryRaw<
    JobRow[]
  >`SELECT * FROM extension_jobs WHERE schedule_id=${id}::uuid
   AND (${after ?? null}::uuid IS NULL OR id<${after ?? null}::uuid) ORDER BY id DESC LIMIT ${first + 1}`;
  const page = rows.slice(0, first);
  const events = page.length
    ? await tx.$queryRaw<
        {
          job_id: string;
          action: string;
          attempt: number;
          reason: string | null;
          occurred_at: Date;
        }[]
      >`SELECT job_id,action,attempt,reason,occurred_at
 FROM extension_job_audit WHERE job_id=ANY(${page.map(row => row.id)}::uuid[]) AND action<>'queued' ORDER BY seq`
    : [];
  const items = page.map(job =>
    jobRun.parse({
      id: job.id,
      at: job.due_at.getTime(),
      state: job.state,
      attempts: job.attempts,
      limit: job.attempt_limit,
      availableAt:
        job.state === 'waiting' || job.state === 'running'
          ? job.available_at.getTime()
          : null,
      ...(job.reason ? { reason: job.reason } : {}),
      ...(job.operation_id ? { operationId: job.operation_id } : {}),
      history: events
        .filter(e => e.job_id === job.id)
        .map(e => ({
          at: e.occurred_at.getTime(),
          action: e.action,
          attempt: e.attempt,
          ...(e.reason ? { reason: e.reason } : {}),
        })),
    })
  );
  return {
    status: 'runs',
    schedule: publicSchedule(row),
    items,
    ...(rows.length > first ? { next: items[first - 1].id } : {}),
  };
}

export async function availableSchedule(
  tx: Transaction,
  rights: RecordRights,
  id: string
) {
  const { workspaceId: w, extensionId: e } = rights.identity;
  const [usage] = await tx.$queryRaw<
    { live: bigint; total: bigint; owned: bigint }[]
  >`SELECT
 count(*) FILTER(WHERE state IN ('active','paused')) AS live, count(*) AS total,
 count(*) FILTER(WHERE extension_id=${e} AND state IN ('active','paused')) AS owned
 FROM extension_schedules WHERE workspace_id=${w}`;
  if (usage.live >= 128n || usage.total >= 2048n || usage.owned >= 32n)
    return limit;
  const [prior] = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM extension_schedules WHERE id=${id}::uuid AND ${mine(rights)}`;
  return prior ? conflict : undefined;
}

export async function createSchedule(
  tx: Transaction,
  rights: RecordRights,
  id: string,
  scope: ReturnType<typeof durableScope.parse>,
  data: Definition
): Promise<Result> {
  const { workspaceId, extensionId, accountId } = rights.identity;
  const { startAt, expiresAt } = data.draft;
  const [row] = await tx.$queryRaw<
    ScheduleRow[]
  >`INSERT INTO extension_schedules
   (id,workspace_id,extension_id,type_id,owner_id,scope,definition,revision,state,next_at,expires_at)
   VALUES(${id}::uuid,${workspaceId},${extensionId},${rights.schema.type},${accountId},
    ${JSON.stringify(scope)}::jsonb,${JSON.stringify(data)}::jsonb,gen_random_uuid(),'active',${new Date(startAt)},${new Date(expiresAt)})
   ON CONFLICT DO NOTHING RETURNING *`;
  if (!row) return conflict;
  await auditJob(tx, row, 'schedule');
  return { status: 'saved', schedule: publicSchedule(row) };
}

export async function target(
  tx: Transaction,
  rights: RecordRights,
  change: Command
) {
  const [row] = await tx.$queryRaw<
    ScheduleRow[]
  >`SELECT * FROM extension_schedules
  WHERE id=${change.id}::uuid AND ${mine(rights)} FOR UPDATE`;
  if (!row) return missing;
  if (row.revision !== change.revision) return stale;
  const { kind } = change;
  if (
    (kind === 'pause' && row.state !== 'active') ||
    (kind === 'resume' && row.state !== 'paused') ||
    !['active', 'paused', 'finished'].includes(row.state)
  )
    return conflict;
  let job: JobRow | undefined;
  if ('job' in change) {
    [job] = await tx.$queryRaw<JobRow[]>`SELECT * FROM extension_jobs
     WHERE id=${change.job}::uuid AND schedule_id=${row.id}::uuid FOR UPDATE`;
    if (!job) return missing;
    if (kind === 'retry') {
      if (
        row.state === 'paused' ||
        job.state !== 'failed' ||
        job.replays >= 2 ||
        job.expires_at.getTime() <= Date.now() ||
        (job.reason !== 'unavailable' && job.reason !== 'abandoned')
      )
        return conflict;
    } else if (!['waiting', 'running'].includes(job.state)) return conflict;
  }
  if (
    (kind === 'resume' || kind === 'retry') &&
    row.expires_at.getTime() <= Date.now()
  )
    return stale;
  return { status: 'ok', row, job } as const;
}

export async function stopPending(
  tx: Transaction,
  row: Pick<ScheduleRow, 'id' | 'owner_id'>,
  state: 'cancelled' | 'expired' | 'revoked',
  only?: string
) {
  const stopped = await tx.$queryRaw<
    JobRow[]
  >`UPDATE extension_jobs SET state=${state},ended_at=clock_timestamp(),lease_id=NULL,reason=${state === 'revoked' ? 'permission_denied' : state}
 WHERE schedule_id=${row.id}::uuid AND state IN ('waiting','running') AND (${only ?? null}::uuid IS NULL OR id=${only ?? null}::uuid) RETURNING id,attempts`;
  if (stopped.length) {
    const event =
      state === 'cancelled'
        ? 'cancel'
        : state === 'expired'
          ? 'expire'
          : 'revoke';
    await tx.$executeRaw`INSERT INTO extension_job_audit(schedule_id,job_id,account_id,action,attempt,reason)
  SELECT schedule_id,id,${row.owner_id},${event},attempts,reason FROM extension_jobs WHERE id=ANY(${stopped.map(j => j.id)}::uuid[])`;
  }
}

export async function control(
  tx: Transaction,
  row: ScheduleRow,
  kind: Command['kind'],
  job?: JobRow
): Promise<Result> {
  let state = row.state;
  if (kind === 'retry' && job) {
    await tx.$executeRaw`UPDATE extension_jobs SET state='waiting',available_at=clock_timestamp(),replays=replays+1,attempt_limit=attempt_limit+1,
     reason=NULL,lease_id=NULL,ended_at=NULL WHERE id=${job.id}::uuid`;
    await auditJob(tx, row, 'replay', job);
  } else if (kind === 'cancelRun' && job)
    await stopPending(tx, row, 'cancelled', job.id);
  else if (kind === 'pause' || kind === 'cancel' || kind === 'resume') {
    state =
      kind === 'pause' ? 'paused' : kind === 'cancel' ? 'cancelled' : 'active';
    if (kind !== 'resume') await stopPending(tx, row, 'cancelled');
    await auditJob(tx, row, kind);
  } else return forbidden;
  const [after] = await tx.$queryRaw<
    ScheduleRow[]
  >`UPDATE extension_schedules SET state=${state},changed_at=clock_timestamp(),revision=gen_random_uuid(),
   next_at=CASE WHEN ${state}='cancelled' THEN NULL ELSE next_at END
   WHERE id=${row.id}::uuid RETURNING *`;
  return { status: 'saved', schedule: publicSchedule(after) };
}
