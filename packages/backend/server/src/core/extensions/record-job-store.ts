import {
  chainLimits,
  chainReview,
  type JobChange,
  jobDraft,
  type JobReason,
  type JobReply,
  type JobRun,
  jobRun,
  type JobRunSummary,
  type Schedule,
  schedule,
} from '@affine/realtime/record-jobs';
import { recordId } from '@affine/realtime/records';
import { Prisma } from '@prisma/client';
import { z } from 'zod';

import { durableScope, type Transaction } from './authority';
import { forbidden, limit, type RecordRights, stale } from './permissions';
import { scheduleInputs } from './record-authorization-inputs';
import {
  eventHead,
  eventNamespace,
  loadEvent,
  mayReadEvent,
} from './record-job-input';
import { exposedChain, lineage } from './record-job-lineage';
import { upcoming } from './record-job-time';
import { uuidSet } from './record-query-plan';
import { ceiling, quotaOf } from './record-quota';
import { evidenceSince } from './record-retention';

export const definition = z
  .object({
    draft: jobDraft,
    downstream: z.array(chainReview).min(1).max(chainLimits.fanout).optional(),
    destinations: z
      .array(z.object({ id: recordId, revision: recordId }).strict())
      .max(8),
  })
  .strict()
  .refine(({ draft, downstream }) => {
    const refs = draft.trigger?.downstream;
    return !refs
      ? !downstream
      : !!downstream &&
          refs.length === downstream.length &&
          refs.every(
            (ref, index) =>
              ref.id === downstream[index].id &&
              ref.revision === downstream[index].revision
          );
  });
export type Definition = z.infer<typeof definition>;
export type ScheduleRow = {
  id: string;
  revision: string;
  scope: unknown;
  dependencies?: unknown;
  definition: unknown;
  state: Schedule['state'];
  type_id: string;
  created_at: Date;
  next_at: Date | null;
  expires_at: Date;
  owner_id: string;
  plan_kind: 'event' | 'batch' | null;
  event_cursor: bigint | null;
  replay_to: bigint | null;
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
  source_event: string | null;
  chain: unknown;
  total: number;
  completed: number;
  chunk_index: number;
  chunk_key: string | null;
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
    ...(row.plan_kind ? { kind: row.plan_kind } : {}),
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
  >`SELECT id,revision,type_id,owner_id,state,next_at,created_at,expires_at,plan_kind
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
  after?: string,
  summary?: true
): Promise<Result> {
  const [row] = await tx.$queryRaw<
    ScheduleRow[]
  >`SELECT id,revision,type_id,owner_id,state,next_at,created_at,expires_at,plan_kind,definition
 FROM extension_schedules WHERE ${mine(rights)} AND id=${id}::uuid FOR SHARE`;
  if (!row) return missing;
  let filter = Prisma.empty;
  if (row.plan_kind === 'event') {
    // Even a redacted timestamp reveals when a change happened. Reuse
    // history's current access and retention bounds before paging.
    const parsed = definition.safeParse(row.definition);
    const trigger = parsed.success && parsed.data.draft.trigger;
    if (!trigger || !mayReadEvent(rights, trigger)) return forbidden;
    const active = rights.activeIds();
    const seen = new Set<string>();
    if (!active)
      for (const action of ['view', 'history', 'automate'] as const)
        for (const field of [undefined, ...trigger.fields])
          for (const denied of rights.excluded(action, field)) seen.add(denied);
    const allowed = active?.filter(id => mayReadEvent(rights, trigger, id));
    filter = Prisma.sql`AND EXISTS(SELECT 1 FROM extension_record_events
      WHERE ${eventNamespace(rights)} AND event_id=source_event
        AND occurred_at>=${evidenceSince(rights, quotaOf(rights).historyDays)}
        ${allowed ? Prisma.sql`AND record_id IN (${uuidSet(allowed)})` : Prisma.empty}
        ${seen.size ? Prisma.sql`AND record_id NOT IN (${uuidSet([...seen])})` : Prisma.empty})`;
  }
  // Use the identical owner, event permissions and retention horizon for
  // both reads. Never count unrelated jobs, even to report an empty queue.
  const visible = Prisma.sql`schedule_id=${id}::uuid ${filter}`;
  const report = summary
    ? (
        await tx.$queryRaw<JobRunSummary[]>`
    SELECT
      count(*) FILTER (WHERE state='waiting')::int AS waiting,
      count(*) FILTER (WHERE state='running')::int AS running,
      count(*) FILTER (WHERE state='waiting' AND reason='unavailable')::int AS retrying,
      count(*) FILTER (WHERE state='failed')::int AS failed,
      GREATEST(0, floor(extract(epoch FROM now() -
        min(available_at) FILTER (WHERE state='waiting' AND expires_at>now())) * 1000))::double precision AS "oldestReadyMs"
    FROM extension_jobs WHERE ${visible} AND state IN ('waiting','running','failed')
  `
      )[0]
    : undefined;
  const rows = await tx.$queryRaw<
    JobRow[]
  >`SELECT * FROM extension_jobs WHERE ${visible}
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
 FROM (SELECT *,row_number() OVER (PARTITION BY job_id ORDER BY seq DESC) AS position
 FROM extension_job_audit WHERE job_id=ANY(${page.map(row => row.id)}::uuid[]) AND action<>'queued') recent
 WHERE position <= 80 ORDER BY seq`
    : [];
  const items = page.map(job =>
    jobRun.parse({
      id: job.id,
      at: job.due_at.getTime(),
      state: job.state,
      attempts: job.attempts,
      limit:
        job.attempt_limit +
        job.chunk_index -
        (job.total && job.state === 'completed' ? 1 : 0),
      ...(job.total
        ? {
            progress: {
              completed: job.completed,
              remaining: job.total - job.completed,
              total: job.total,
              chunks: job.chunk_index,
            },
          }
        : {}),
      availableAt:
        job.state === 'waiting' || job.state === 'running'
          ? job.available_at.getTime()
          : null,
      ...(job.reason ? { reason: job.reason } : {}),
      ...(job.chain ? { chain: exposedChain(job.chain, job.reason) } : {}),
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
    ...(report ? { summary: report } : {}),
    items,
    ...(rows.length > first ? { next: items[first - 1].id } : {}),
  };
}

async function hasCapacity(
  tx: Transaction,
  rights: RecordRights,
  newRow: boolean
) {
  const { workspaceId: w, extensionId: e } = rights.identity;
  const [usage] = await tx.$queryRaw<
    { live: bigint; total: bigint; owned: bigint }[]
  >`SELECT
 count(*) FILTER(WHERE state IN ('active','paused')) AS live, count(*) AS total,
 count(*) FILTER(WHERE extension_id=${e} AND state IN ('active','paused')) AS owned
 FROM extension_schedules WHERE workspace_id=${w}`;
  return (
    usage.live < BigInt(ceiling.workspaceSchedules) &&
    (!newRow || usage.total < 2048n) &&
    usage.owned < BigInt(quotaOf(rights).schedules)
  );
}

export async function availableSchedule(
  tx: Transaction,
  rights: RecordRights,
  id: string
) {
  if (!(await hasCapacity(tx, rights, true))) return limit;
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
  const { expiresAt, trigger, batch } = data.draft;
  const next = trigger ? undefined : upcoming(data.draft, 1)[0];
  if (!trigger && next === undefined) return invalid;
  const cursor = trigger ? await eventHead(tx, rights) : null;
  const mode = trigger ? 'event' : batch ? 'batch' : null;
  const [row] = await tx.$queryRaw<
    ScheduleRow[]
  >`INSERT INTO extension_schedules
   (id,workspace_id,extension_id,type_id,owner_id,scope,dependencies,definition,revision,state,next_at,expires_at,plan_kind,event_cursor)
   VALUES(${id}::uuid,${workspaceId},${extensionId},${rights.schema.type},${accountId},
    ${JSON.stringify(scope)}::jsonb,${JSON.stringify(scheduleInputs(rights, data.draft))}::jsonb,${JSON.stringify(data)}::jsonb,gen_random_uuid(),'active',${next === undefined ? null : new Date(next)},${new Date(expiresAt)},${mode},${cursor})
   ON CONFLICT DO NOTHING RETURNING *`;
  if (!row) return conflict;
  await auditJob(tx, row, 'schedule');
  return { status: 'saved', schedule: publicSchedule(row) };
}

// Call after locking the schedule. Both scanning and a reviewed retry can
// move work onto the same queue without changing the source event cursor.
export async function triggerFull(tx: Transaction, id: string) {
  const [full] = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM extension_jobs
    WHERE schedule_id=${id}::uuid AND state IN ('waiting','running') LIMIT 1 OFFSET 31`;
  return !!full;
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
    (kind === 'replay' &&
      (row.state !== 'active' || row.plan_kind !== 'event')) ||
    !['active', 'paused', 'finished'].includes(row.state)
  )
    return conflict;
  let job: JobRow | undefined;
  // Review only a fixed pending suffix when resuming. Pausing and
  // cancelling apply to whatever remains after the next chunk commits.
  if (row.plan_kind === 'batch' && kind === 'resume') {
    [job] = await tx.$queryRaw<
      JobRow[]
    >`SELECT * FROM extension_jobs WHERE schedule_id=${row.id}::uuid FOR UPDATE`;
  }
  if ('job' in change) {
    [job] = await tx.$queryRaw<JobRow[]>`SELECT * FROM extension_jobs
     WHERE id=${change.job}::uuid AND schedule_id=${row.id}::uuid FOR UPDATE`;
    if (!job) return missing;
    if (kind === 'cancelChain') {
      const data = definition.safeParse(row.definition);
      const trigger = data.success && data.data.draft.trigger;
      if (
        !trigger ||
        !job.source_event ||
        !lineage.safeParse(job.chain).success ||
        !(await loadEvent(tx, rights, trigger, job.source_event))
      )
        return forbidden;
    } else if (kind === 'retry') {
      if (
        (job.chain != null && lineage.parse(job.chain).stop === 'cancelled') ||
        row.state === 'paused' ||
        job.state !== 'failed' ||
        job.replays >= 2 ||
        job.expires_at.getTime() <= Date.now() ||
        (job.reason !== 'unavailable' && job.reason !== 'abandoned')
      )
        return conflict;
      if (row.plan_kind === 'event' && (await triggerFull(tx, row.id)))
        return limit;
      // Retrying a finished batch puts it back into the live allocation.
      if (
        row.plan_kind === 'batch' &&
        row.state === 'finished' &&
        !(await hasCapacity(tx, rights, false))
      )
        return limit;
    } else if (!['waiting', 'running'].includes(job.state)) return conflict;
  }
  if (
    (kind === 'resume' || kind === 'retry' || kind === 'replay') &&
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
  if (kind === 'cancelChain' && job) {
    const chain = lineage.parse(job.chain);
    // The enrollment lock fences all workers, including claimed siblings.
    // Mark terminal runs too so a manual retry cannot restart the chain.
    const all = await tx.$queryRaw<
      { id: string; schedule_id: string; state: string }[]
    >`
      UPDATE extension_jobs j SET chain=jsonb_set(j.chain,'{stop}','"cancelled"'::jsonb)
      FROM extension_schedules s, extension_schedules source
      WHERE source.id=${row.id}::uuid AND s.id=j.schedule_id
        AND s.workspace_id=source.workspace_id AND s.extension_id=source.extension_id
        AND s.type_id=source.type_id AND s.owner_id=source.owner_id
        AND j.chain IS NOT NULL AND j.chain->>'execution'=${chain.execution}
      RETURNING j.id,j.schedule_id,j.state`;
    for (const run of all)
      if (run.state === 'waiting' || run.state === 'running')
        await stopPending(
          tx,
          { id: run.schedule_id, owner_id: row.owner_id },
          'cancelled',
          run.id
        );
    await auditJob(tx, row, 'cancel');
    return { status: 'saved', schedule: publicSchedule(row) };
  }
  if (kind === 'retry' && job) {
    await tx.$executeRaw`UPDATE extension_jobs SET state='waiting',available_at=clock_timestamp(),replays=replays+1,attempt_limit=attempt_limit+1,
     reason=NULL,lease_id=NULL,ended_at=NULL WHERE id=${job.id}::uuid`;
    if (row.plan_kind === 'batch') state = 'active';
    await auditJob(tx, row, 'replay', job);
  } else if (kind === 'cancelRun' && job) {
    await stopPending(tx, row, 'cancelled', job.id);
    if (row.plan_kind === 'batch') state = 'cancelled';
  } else if (kind === 'pause' || kind === 'cancel' || kind === 'resume') {
    state =
      kind === 'pause' ? 'paused' : kind === 'cancel' ? 'cancelled' : 'active';
    if (kind === 'pause' && row.plan_kind) {
      // A paused trigger or batch keeps its cursor and completed chunks.
      // Releasing this claim prevents a late worker from committing.
      await tx.$executeRaw`UPDATE extension_jobs SET state='waiting',lease_id=NULL,
       attempts=greatest(0,attempts-1),available_at=clock_timestamp()
       WHERE schedule_id=${row.id}::uuid AND state='running'`;
    } else if (kind !== 'resume') await stopPending(tx, row, 'cancelled');
    await auditJob(tx, row, kind);
  } else return forbidden;
  const [after] = await tx.$queryRaw<
    ScheduleRow[]
  >`UPDATE extension_schedules SET state=${state},changed_at=clock_timestamp(),revision=gen_random_uuid(),
   next_at=CASE WHEN ${state}='cancelled' THEN NULL ELSE next_at END
   WHERE id=${row.id}::uuid RETURNING *`;
  return { status: 'saved', schedule: publicSchedule(after) };
}
