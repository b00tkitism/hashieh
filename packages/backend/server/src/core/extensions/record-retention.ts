import {
  type EffectiveQuota,
  type HistoryUsage,
  standardQuota,
} from '@affine/realtime/record-quota';
import type { RecordIdentity } from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import type { RecordRights } from './permissions';
import { scopeOf } from './record-store';

const day = 86400000;
const bytes = Prisma.sql`coalesce(pg_column_size(prior),0)+coalesce(pg_column_size(current_value),0)`;

/** Moving either edge of a policy must never make expired evidence live
 * again, even if a cleanup worker is offline or holding a recovery pin. */
export async function advanceRetention(
  tx: Transaction,
  identity: RecordIdentity,
  previous: number,
  next: number
) {
  if (previous === next) return;
  await tx.$executeRaw`UPDATE extension_record_types SET retention_floor =
    greatest(retention_floor,statement_timestamp()-${Math.min(previous, next)}*interval '24 hours')
    WHERE workspace_id=${identity.workspaceId} AND extension_id=${identity.extensionId}`;
}

/** Called before serving requests. All server roles use the same bounds.
 * The deployment may have had no worker to physically expire old images.
 * Record the tighter horizon on both contraction and expansion so time
 * spent under a short window can never be recovered by raising a ceiling. */
export async function initializeRetention(
  tx: Transaction,
  operator: EffectiveQuota
) {
  const { historyDays: maximum, historyMinDays: minimum } = operator;
  await tx.$executeRaw`INSERT INTO extension_record_retention_bounds(min_days,max_days)
    VALUES(1,30) ON CONFLICT DO NOTHING`;
  const [prior] = await tx.$queryRaw<{ low: number; high: number }[]>`
    SELECT min_days AS low, max_days AS high
    FROM extension_record_retention_bounds WHERE singleton FOR UPDATE`;
  if (prior.low === minimum && prior.high === maximum) return;
  await tx.$executeRaw`
    WITH allocations AS (
      SELECT workspace_id,extension_id,
        coalesce((policy->'limits'->>'historyDays')::int,${standardQuota.historyDays}) AS requested
      FROM extension_authorizations FOR SHARE
    ), windows AS (
      SELECT workspace_id,extension_id,
        greatest(${prior.low},least(${prior.high},requested)) AS previous,
        greatest(${minimum},least(${maximum},requested)) AS next
      FROM allocations
    )
    UPDATE extension_record_types t
    SET retention_floor=greatest(t.retention_floor,
      statement_timestamp()-least(w.previous,w.next)*interval '24 hours')
    FROM windows w
    WHERE w.workspace_id=t.workspace_id AND w.extension_id=t.extension_id
      AND w.previous<>w.next`;
  await tx.$executeRaw`UPDATE extension_record_retention_bounds
    SET min_days=${minimum}, max_days=${maximum} WHERE singleton`;
}

export function evidenceSince(rights: RecordRights, days: number) {
  const scope = scopeOf({ ...rights.identity, type: rights.schema.type });
  return Prisma.sql`(SELECT greatest(retention_floor,statement_timestamp()-${days}*interval '24 hours')
    FROM extension_record_types WHERE ${scope})`;
}

export async function estimateRemoval(
  tx: Transaction,
  identity: RecordIdentity,
  previous: number,
  next: number
) {
  const [losing] = await tx.$queryRaw<{ events: number; bytes: number }[]>`
    SELECT count(*)::int AS events,coalesce(sum(${bytes}),0)::float8 AS bytes
    FROM extension_record_events e
    JOIN extension_record_types t USING(workspace_id,extension_id,type_id)
    WHERE workspace_id=${identity.workspaceId} AND extension_id=${identity.extensionId}
      AND occurred_at>=greatest(t.retention_floor,statement_timestamp()-${previous}*interval '24 hours')
      AND occurred_at<statement_timestamp()-${next}*interval '24 hours'`;
  return losing;
}

/** Never expose an aggregate for a deleted row whose scope can no longer
 * be established. Snapshot queries still check the entire operation ledger
 * and migration chain for the requested instant. */
export async function historyUsage(
  tx: Transaction,
  rights: RecordRights,
  limits: EffectiveQuota
): Promise<HistoryUsage> {
  const scope = scopeOf({ ...rights.identity, type: rights.schema.type });
  // quotaReport has already verified unrestricted history access. Its
  // directory may contain only one representative per scope, so check the
  // actual live rows of this type when excluding deleted scoped records.
  const visible = rights.schema.scope
    ? Prisma.sql`${scope} AND record_id IN (
        SELECT record_id FROM extension_records WHERE ${scope})`
    : scope;
  const [coverage] = await tx.$queryRaw<
    { at: Date; since: Date; floor: Date }[]
  >`
    SELECT statement_timestamp() AS at, history_since AS since, retention_floor AS floor
    FROM extension_record_types WHERE ${scope}`;
  const at = coverage.at.getTime();
  const boundary = Math.max(
    at - limits.historyDays * day,
    coverage.floor.getTime()
  );
  const cutoff = new Date(boundary);
  const [proof] = await tx.$queryRaw<{ missing: Date | null }[]>`
    WITH evidence AS (SELECT event_id, occurred_at FROM extension_record_events WHERE ${visible} AND occurred_at>=${cutoff}),
         audit AS (SELECT event_id, occurred_at FROM extension_record_audit WHERE ${visible} AND occurred_at>=${cutoff})
    SELECT max(greatest(e.occurred_at,a.occurred_at)) AS missing
      FROM evidence e FULL JOIN audit a USING(event_id)
      WHERE e.occurred_at IS DISTINCT FROM a.occurred_at`;
  const earliestAt = Math.max(
    boundary,
    coverage.since.getTime(),
    proof.missing ? proof.missing.getTime() + 1 : 0
  );
  const gaps: HistoryUsage['gaps'] = [{ reason: 'expired', before: boundary }];
  if (earliestAt > boundary)
    gaps.push({ reason: 'missing', before: earliestAt });
  const buckets = await tx.$queryRaw<
    { age: number; events: number; bytes: number }[]
  >`
    SELECT ceil(extract(epoch FROM (${coverage.at}::timestamptz-occurred_at))/86400)::int AS age,
      count(*)::int AS events,coalesce(sum(${bytes}),0)::float8 AS bytes
    FROM extension_record_events
    WHERE ${visible} AND occurred_at>=${cutoff} GROUP BY 1`;
  const older = (days: number) =>
    buckets.reduce(
      (total, b) =>
        b.age > days
          ? { events: total.events + b.events, bytes: total.bytes + b.bytes }
          : total,
      { events: 0, bytes: 0 }
    );
  const shortening = [];
  for (let days = limits.historyMinDays; days < limits.historyDays; days++)
    shortening.push({ days, ...older(days) });
  return { earliestAt, gaps, ...older(-Infinity), shortening };
}

/** A type lock coordinates with snapshot readers. Pins are bounded, and
 * never widen the read or execution window. Advance the watermark and
 * retire one page atomically, even when called on an autocommit client. */
export async function retireEvidence(
  tx: Transaction,
  operator: EffectiveQuota,
  defaults: number
) {
  const days = Prisma.sql`greatest(${operator.historyMinDays},least(${operator.historyDays},
    coalesce((a.policy->'limits'->>'historyDays')::int,${defaults})))`;
  const cutoff = Prisma.sql`greatest(t.retention_floor,statement_timestamp()-${days}*interval '24 hours')`;
  return tx.$executeRaw`WITH retiring AS MATERIALIZED (
    SELECT e.position,e.workspace_id,e.extension_id,e.type_id,${cutoff} AS boundary
    FROM extension_record_events e
    JOIN extension_record_types t USING(workspace_id,extension_id,type_id)
    JOIN extension_authorizations a USING(workspace_id,extension_id)
    WHERE e.occurred_at<${cutoff}
      AND NOT EXISTS (SELECT 1 FROM extension_jobs j
        WHERE j.source_event=e.event_id AND j.state IN ('waiting','running') AND j.expires_at>statement_timestamp())
      AND NOT EXISTS (SELECT 1 FROM extension_schedules s
        WHERE s.workspace_id=e.workspace_id AND s.extension_id=e.extension_id AND s.type_id=e.type_id
          AND s.state='active' AND s.event_cursor<e.position AND e.position<=s.replay_to
          AND s.expires_at>statement_timestamp() AND s.changed_at>statement_timestamp()-interval '168 hours')
    ORDER BY e.occurred_at LIMIT 256 FOR SHARE OF a SKIP LOCKED FOR UPDATE OF t,e SKIP LOCKED
  ), advanced AS (
    UPDATE extension_record_types t SET retention_floor=greatest(t.retention_floor,r.boundary)
    FROM (SELECT DISTINCT workspace_id,extension_id,type_id,boundary FROM retiring) r
    WHERE t.workspace_id=r.workspace_id AND t.extension_id=r.extension_id AND t.type_id=r.type_id
  )
  DELETE FROM extension_record_events e USING retiring r WHERE e.position=r.position`;
}
