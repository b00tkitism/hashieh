import {
  type EffectiveQuota,
  operatorSettings,
  type RecordQuota,
  type RecordQuotaReport,
  type RetentionReview,
  standardOperator,
  standardQuota,
} from '@affine/realtime/record-quota';
import { scopeUsage } from '@affine/realtime/record-scope-policy';
import {
  type Enrollment,
  type RecordIdentity,
  recordType,
  sameDefinition,
} from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import { RecordRights, type WorkspaceAccess } from './permissions';
import { estimateRemoval, historyUsage } from './record-retention';
import { scopeOf } from './record-store';

export function operatorQuota(setting?: string): EffectiveQuota {
  try {
    const input = operatorSettings.parse(
      setting === undefined ? {} : JSON.parse(setting)
    );
    const values = { ...standardOperator, ...input };
    return { ...values, historyMaxDays: values.historyDays };
  } catch {
    // Invalid settings must never open the service with unintended ceilings.
    throw new Error('Invalid AFFINE_RECORD_QUOTAS settings');
  }
}
export const ceiling = operatorQuota(process.env.AFFINE_RECORD_QUOTAS);

export function applyQuota(
  limits?: RecordQuota,
  operator = ceiling
): EffectiveQuota {
  const values = { ...operator };
  if (limits)
    for (const key of Object.keys(standardQuota) as (keyof RecordQuota)[]) {
      const value = limits[key];
      if (value !== undefined)
        values[key] = Math.min(operator[key] ?? Infinity, value);
    }
  // Raising the operator ceiling never opts an administrator into longer
  // storage. Lowering it always applies, including to existing policies.
  values.historyDays = Math.max(
    operator.historyMinDays,
    Math.min(
      operator.historyDays,
      limits?.historyDays ?? standardQuota.historyDays
    )
  );
  return values;
}
export function allowsQuota(limits?: RecordQuota, previous?: RecordQuota) {
  if (!limits) return true;
  return (Object.keys(limits) as (keyof RecordQuota)[]).every(key => {
    const value = limits[key];
    if (value === undefined) return true;
    if (key === 'historyDays' && value < ceiling.historyMinDays)
      return value >= (previous?.historyDays ?? ceiling.historyMinDays);
    // Keep a reduced operator ceiling enforceable while still allowing
    // unrelated edits and incremental cleanup of a formerly valid policy.
    return value <= Math.max(ceiling[key] ?? Infinity, previous?.[key] ?? 0);
  });
}

export function quotaOf(rights: RecordRights) {
  return applyQuota(rights.enrollment.policy.limits);
}

export function withinRecordQuota(
  rights: RecordRights,
  creating: boolean,
  currentBytes: bigint,
  delta: number,
  liveRows: bigint
) {
  const limits = quotaOf(rights);
  if (delta > 0 && currentBytes + BigInt(delta) > BigInt(limits.rowBytes))
    return false;
  return !creating || liveRows < BigInt(limits.rows);
}

// The enrollment lock serializes new receipts. Delete in bounded batches even
// after extended worker downtime. Subtract any remaining expired receipts
// only when a full physical counter could otherwise refuse a valid write.
export async function receiptCapacity(tx: Transaction, rights: RecordRights) {
  const { workspaceId: w, extensionId: e } = rights.identity;
  const { receipts } = quotaOf(rights);
  if (!receipts) return false;
  await tx.$executeRaw`DELETE FROM extension_record_receipts WHERE operation_id IN (
    SELECT operation_id FROM extension_record_receipts
    WHERE workspace_id=${w} AND extension_id=${e}
      AND recorded_at < statement_timestamp() - interval '744 hours'
    ORDER BY recorded_at LIMIT 32 FOR UPDATE SKIP LOCKED)`;
  const [usage] = await tx.$queryRaw<{ allowed: boolean }[]>`
    SELECT CASE WHEN u.retained < ${receipts} THEN true ELSE EXISTS (
      SELECT 1 FROM extension_record_receipts
      WHERE workspace_id=${w} AND extension_id=${e}
        AND recorded_at < statement_timestamp() - interval '744 hours'
      OFFSET greatest(u.retained - ${receipts},0) LIMIT 1
    ) END AS allowed
    FROM extension_record_receipt_usage u WHERE workspace_id=${w} AND extension_id=${e}`;
  return usage?.allowed ?? true;
}

export const utcDay = Prisma.sql`(now() AT TIME ZONE 'UTC')::date`;
const columns = {
  queries: Prisma.sql`queries`,
  scheduled: Prisma.sql`scheduled`,
  attempts: Prisma.sql`attempts`,
};

export async function charge(
  tx: Transaction,
  identity: { workspaceId: string; extensionId: string },
  unit: keyof typeof columns,
  limit: number | null
) {
  if (limit === 0) return false;
  const key = columns[unit];
  const count =
    await tx.$executeRaw`INSERT INTO extension_quota_days(workspace_id,extension_id,day,${key})
    VALUES (${identity.workspaceId},${identity.extensionId},${utcDay},1)
    ON CONFLICT (workspace_id,extension_id,day) DO UPDATE SET ${key}=extension_quota_days.${key}+1
      WHERE extension_quota_days.${key}<${limit ?? 2147483647}`;
  return count === 1;
}

function mayInspect(rights: RecordRights, action: 'view' | 'history' = 'view') {
  if (
    rights.access.guest ||
    rights.role !== 'admin' ||
    !rights.can('administer') ||
    !rights.can('automate')
  )
    return false;
  // Schedules and day budgets span all types in this extension.
  return rights.enrollment.definitions.every(type => {
    const r = rights.related(type.type);
    if (type.scope) {
      const { policy } = rights.enrollment;
      // Do not wait for the first hidden row to redact usage. Its arrival
      // must not toggle the presence of the entire usage section.
      if (
        policy.restrictions.some(
          rule => rule.type === type.type && rule.record
        ) ||
        !policy.scopes?.every(scope => {
          const isolated = new RecordRights(
            rights.identity,
            rights.access,
            { ...rights.enrollment, policy: { ...policy, scopes: [scope] } },
            type
          );
          return (
            isolated.can(action) &&
            type.fields.every(f => isolated.can(action, undefined, f.key))
          );
        })
      )
        return false;
    }
    return (
      r.can(action) &&
      !r.excluded(action).length &&
      type.fields.every(
        f =>
          r.can(action, undefined, f.key) && !r.excluded(action, f.key).length
      )
    );
  });
}

async function completeEnrollment(tx: Transaction, rights: RecordRights) {
  const { workspaceId: w, extensionId: e } = rights.identity;
  // Daily and schedule totals span all retained types, including any
  // dropped by a newer build. Never expose an aggregate for a stale set.
  const stored = await tx.$queryRaw<{ type_id: string; definition: unknown }[]>`
    SELECT type_id,definition FROM extension_record_types
    WHERE workspace_id=${w} AND extension_id=${e} LIMIT 33`;
  return !stored.some(row => {
    const current = rights.enrollment.definitions.find(
      t => t.type === row.type_id
    );
    const schema = recordType.safeParse(row.definition);
    return !current || !schema.success || !sameDefinition(current, schema.data);
  });
}

export async function reviewRetention(
  tx: Transaction,
  identity: RecordIdentity,
  native: WorkspaceAccess,
  current: Enrollment,
  previousDays: number,
  days: number
): Promise<RetentionReview> {
  const review = { previousDays, days };
  const schema = current.definitions[0];
  // Newly gained rights or a different release must not expose evidence
  // from the old policy. Scoped deletions lack a current containment path.
  if (
    !schema ||
    current.packageDigest !== identity.packageDigest ||
    current.packageVersion !== identity.packageVersion ||
    current.definitions.some(d => d.scope)
  )
    return review;
  const rights = new RecordRights(identity, native, current, schema);
  if (
    !mayInspect(rights) ||
    !mayInspect(rights, 'history') ||
    !(await completeEnrollment(tx, rights))
  )
    return review;
  const losing = await estimateRemoval(tx, identity, previousDays, days);
  return rights.until > Date.now() ? { ...review, losing } : review;
}

export async function quotaReport(
  tx: Transaction,
  rights: RecordRights
): Promise<RecordQuotaReport> {
  const { workspaceId: w, extensionId: e } = rights.identity;
  const scope = scopeOf({ ...rights.identity, type: rights.schema.type });
  const limits = quotaOf(rights);
  const [clock] = await tx.$queryRaw<{ reset: Date }[]>`
    SELECT (${utcDay}+1)::timestamp AT TIME ZONE 'UTC' AS reset`;
  const resetsAt = clock.reset.getTime();
  if (!mayInspect(rights)) return { limits, resetsAt };
  if (!(await completeEnrollment(tx, rights))) return { limits, resetsAt };
  const [usage] = await tx.$queryRaw<NonNullable<RecordQuotaReport['usage']>[]>`
    SELECT t.live_rows::int AS rows,
      t.size_bytes::double precision AS "rowBytes", f.files, f.bytes AS "fileBytes",
      (SELECT coalesce(sum(writes),0)::int FROM extension_record_event_days
        WHERE workspace_id=${w} AND extension_id=${e}
          AND day >= (statement_timestamp() AT TIME ZONE 'UTC')::date-30) AS writes,
      (coalesce(r.retained,0) - (SELECT count(*) FROM extension_record_receipts
        WHERE workspace_id=${w} AND extension_id=${e} AND recorded_at < statement_timestamp() - interval '744 hours'))::int AS receipts,
      (SELECT count(*)::int FROM extension_schedules
         WHERE workspace_id=${w} AND extension_id=${e} AND state IN ('active','paused')) AS schedules,
      coalesce(d.queries,0) AS "queriesToday",coalesce(d.attempts,0) AS "attemptsToday",
      coalesce(d.scheduled,0) AS "jobsToday"
    FROM (SELECT * FROM extension_record_types WHERE ${scope}) t
    CROSS JOIN (SELECT count(*)::int AS files,coalesce(sum(coalesce(object_size,octet_length(content))),0)::double precision AS bytes
        FROM extension_record_files WHERE ${scope} AND (expires_at IS NULL OR expires_at>now())) f
    LEFT JOIN extension_record_receipt_usage r ON r.workspace_id=t.workspace_id AND r.extension_id=t.extension_id
    LEFT JOIN extension_quota_days d ON d.workspace_id=t.workspace_id AND d.extension_id=t.extension_id AND d.day=${utcDay}`;
  return {
    limits,
    resetsAt,
    usage: { ...usage, ...scopeUsage(rights.enrollment.policy.scopes ?? []) },
    ...(mayInspect(rights, 'history')
      ? { history: await historyUsage(tx, rights, limits) }
      : {}),
  };
}
