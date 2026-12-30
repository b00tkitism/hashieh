import { isDeepStrictEqual } from 'node:util';

import { createRetryKey } from '@affine/realtime/record-commit';
import { jobRetryWindow, type JobTrigger } from '@affine/realtime/record-jobs';
import { type PrismaClient } from '@prisma/client';

import {
  durableScope,
  type ExtensionAuthority,
  scopeFor,
  type Transaction,
} from './authority';
import { type RecordRights, stale } from './permissions';
import { withinLocations } from './record-authorization-inputs';
import {
  eventHead,
  eventNamespace,
  type EventRow,
  eventValues,
  mayReadEvent,
} from './record-job-input';
import { startExecution } from './record-job-lineage';
import { chargeSchedule, occurrences } from './record-job-quota';
import {
  accessible,
  auditJob,
  definition,
  publicSchedule,
  type ScheduleRow,
  stopPending,
  triggerFull,
} from './record-job-store';
import { quotaOf } from './record-quota';
import { evidenceSince } from './record-retention';

export async function replayPosition(
  tx: Transaction,
  rights: RecordRights,
  trigger: JobTrigger,
  after: string | null
) {
  if (!mayReadEvent(rights, trigger)) return;
  if (after === null) return 0n;
  const [event] = await tx.$queryRaw<
    { position: bigint; record_id: string }[]
  >`SELECT position,record_id FROM extension_record_events
    WHERE ${eventNamespace(rights)} AND event_id=${after}::uuid
    AND occurred_at>=${evidenceSince(rights, quotaOf(rights).historyDays)} FOR SHARE`;
  if (
    event &&
    (!trigger.record || trigger.record === event.record_id) &&
    mayReadEvent(rights, trigger, event.record_id)
  )
    return event.position;
  return;
}

export async function replayEvents(
  tx: Transaction,
  rights: RecordRights,
  row: ScheduleRow,
  position: bigint
) {
  if (row.event_cursor === null) return stale;
  const head = await eventHead(tx, rights);
  // Never advance via replay. A request to replay a later interval cannot
  // discard eligible but unprocessed events preceding its anchor.
  if (position > row.event_cursor) return stale;
  const [next] = await tx.$queryRaw<
    ScheduleRow[]
  >`UPDATE extension_schedules SET
   event_cursor=${position},replay_to=${head},scanned_at=NULL,changed_at=clock_timestamp(),revision=gen_random_uuid()
   WHERE id=${row.id}::uuid AND plan_kind='event' RETURNING *`;
  if (!next) return stale;
  await auditJob(tx, row, 'replay');
  return { status: 'saved', schedule: publicSchedule(next) } as const;
}

async function revoke(tx: Transaction, row: ScheduleRow) {
  await tx.$executeRaw`UPDATE extension_schedules SET state='revoked',changed_at=clock_timestamp(),
     revision=gen_random_uuid() WHERE id=${row.id}::uuid`;
  await stopPending(tx, row, 'revoked');
  await auditJob(tx, row, 'revoke');
}

// Hold the same enrollment lock that serializes changes to this type. The
// cursor and admitted job move in one transaction. Scanning the retained
// history is independent of notification delivery and its outbox cleanup.
async function scan(
  tx: Transaction,
  rights: RecordRights,
  id: string,
  revision: string
) {
  const [row] = await tx.$queryRaw<
    ScheduleRow[]
  >`SELECT * FROM extension_schedules
   WHERE id=${id}::uuid AND revision=${revision}::uuid AND state='active' AND plan_kind='event'
   AND expires_at>clock_timestamp() FOR UPDATE SKIP LOCKED`;
  if (!row) return false;
  const parsed = definition.safeParse(row.definition);
  const scope = durableScope.safeParse(row.scope);
  const trigger = parsed.success && parsed.data.draft.trigger;
  if (
    !parsed.success ||
    !trigger ||
    trigger.chainOnly ||
    !scope.success ||
    row.event_cursor === null ||
    !isDeepStrictEqual(scope.data, scopeFor(rights)) ||
    !withinLocations(rights.access.scopes, row.dependencies) ||
    row.owner_id !== rights.identity.accountId ||
    row.type_id !== rights.schema.type ||
    !accessible(rights) ||
    !mayReadEvent(rights, trigger)
  ) {
    await revoke(tx, row);
    return true;
  }
  // A second scanner may have filled the last slot while we waited on
  // enrollment. The schedule lock serializes admission for this trigger.
  if (await triggerFull(tx, row.id)) return false;
  const { attempts, startAt } = parsed.data.draft;
  const events = await tx.$queryRaw<
    (EventRow & { triggered: boolean; admitted: boolean; retained: boolean })[]
  >`
    SELECT e.position,e.event_id,e.record_id,e.occurred_at,e.action,e.prior,e.current_value,e.triggered,
      e.occurred_at>=${evidenceSince(rights, quotaOf(rights).historyDays)} AS retained,
      EXISTS(SELECT 1 FROM extension_jobs j WHERE j.schedule_id=${id}::uuid AND j.source_event=e.event_id) AS admitted
    FROM extension_record_events e WHERE ${eventNamespace(rights)} AND position>${row.event_cursor}
    ORDER BY position LIMIT 32 FOR SHARE OF e`;
  let cursor = row.event_cursor;
  for (const event of events) {
    const time = event.occurred_at.getTime();
    const due = Math.max(startAt, time + (trigger.delayMinutes ?? 0) * 60000);
    if (
      !event.admitted &&
      !event.triggered &&
      (event.position <= (row.replay_to ?? 0n) || time >= startAt) &&
      event.retained &&
      due < row.expires_at.getTime() &&
      eventValues(rights, trigger, event)
    ) {
      const charged = await chargeSchedule(
        tx,
        rights.identity,
        quotaOf(rights).jobsPerDay
      );
      if (!charged) break;
      const job = createRetryKey();
      const scheduled = new Date(due);
      const chain = trigger.downstream
        ? startExecution(
            row,
            event.event_id,
            parsed.data.draft.steps.length,
            due
          )
        : undefined;
      const expiry = new Date(
        Math.min(
          row.expires_at.getTime(),
          chain?.until ?? Infinity,
          Math.max(Date.now(), due) + jobRetryWindow
        )
      );
      await tx.$executeRaw`INSERT INTO extension_jobs
        (id,schedule_id,source_event,due_at,available_at,expires_at,attempt_limit,state,chain)
        VALUES(${job}::uuid,${id}::uuid,${event.event_id}::uuid,${scheduled},greatest(clock_timestamp(),${scheduled}),${expiry},${attempts},'waiting',${chain ? JSON.stringify(chain) : null}::jsonb)`;
      await auditJob(tx, row, 'queued', { id: job, attempts: 0 });
      cursor = event.position;
      break;
    }
    cursor = event.position;
  }
  await tx.$executeRaw`UPDATE extension_schedules SET event_cursor=${cursor},scanned_at=clock_timestamp()
      WHERE id=${id}::uuid`;
  return cursor !== row.event_cursor;
}

export async function scheduleTriggered(
  db: PrismaClient,
  authority: ExtensionAuthority
) {
  // Choose only an owner snapshot here. Acquire enrollment before schedule
  // locks, as in ordinary writes and controls. A second worker may race us.
  const [selected] = await db.$queryRaw<
    Pick<ScheduleRow, 'id' | 'revision' | 'scope'>[]
  >`
   SELECT s.id,s.revision,s.scope FROM extension_authorizations a
   JOIN extension_schedules s ON s.workspace_id=a.workspace_id AND s.extension_id=a.extension_id
   WHERE s.state='active' AND s.plan_kind='event' AND s.expires_at>clock_timestamp()
    AND (s.definition #>> '{draft,trigger,chainOnly}') IS DISTINCT FROM 'true'
    AND ${occurrences.available}
    AND NOT EXISTS(SELECT 1 FROM extension_jobs j WHERE j.schedule_id=s.id AND j.state IN ('waiting','running') OFFSET 31)
    AND EXISTS(SELECT 1 FROM extension_record_events e WHERE e.workspace_id=s.workspace_id
      AND e.extension_id=s.extension_id AND e.type_id=s.type_id AND e.position>s.event_cursor
      AND e.schema_version=(s.scope->>'version')::integer)
    ORDER BY s.scanned_at NULLS FIRST,s.id LIMIT 1`;
  if (!selected) return false;
  const scope = durableScope.safeParse(selected.scope);
  const result = scope.success
    ? await authority.background(
        scope.data,
        async (tx, rights) => ({
          status: 'scan' as const,
          changed: await scan(tx, rights, selected.id, selected.revision),
        }),
        { kind: 'schedule', id: selected.id }
      )
    : stale;
  if (result.status === 'scan') return result.changed;
  return db.$transaction(async tx => {
    const [row] = await tx.$queryRaw<
      ScheduleRow[]
    >`SELECT * FROM extension_schedules WHERE id=${selected.id}::uuid
      AND revision=${selected.revision}::uuid AND state='active' FOR UPDATE`;
    if (!row) return false;
    if (result.code === 'unavailable') {
      await tx.$executeRaw`UPDATE extension_schedules SET scanned_at=clock_timestamp() WHERE id=${selected.id}::uuid`;
      return false;
    }
    await revoke(tx, row);
    return true;
  });
}
