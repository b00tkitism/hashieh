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

export async function withinRecordQuota(
  tx: Transaction,
  rights: RecordRights,
  creating: boolean,
  currentBytes: bigint,
  delta: number,
  issued: bigint
) {
  const limits = quotaOf(rights);
  if (delta > 0 && currentBytes + BigInt(delta) > BigInt(limits.rowBytes))
    return false;
  // Issuance is monotonic. Only count live rows once enough have been
  // issued to fill the allocation. The caller owns the type write lock.
  if (!creating || issued < BigInt(limits.rows)) return true;
  const scope = scopeOf({ ...rights.identity, type: rights.schema.type });
  const [used] = await tx.$queryRaw<
    { total: bigint }[]
  >`SELECT count(*) AS total FROM extension_records WHERE ${scope}`;
  return used.total < BigInt(limits.rows);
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
    SELECT (SELECT count(*)::int FROM extension_records WHERE ${scope}) AS rows,
      t.size_bytes::int AS "rowBytes", f.files, f.bytes AS "fileBytes",
      (SELECT count(*)::int FROM extension_schedules
         WHERE workspace_id=${w} AND extension_id=${e} AND state IN ('active','paused')) AS schedules,
      coalesce(d.queries,0) AS "queriesToday",coalesce(d.attempts,0) AS "attemptsToday",
      coalesce(d.scheduled,0) AS "jobsToday"
    FROM (SELECT * FROM extension_record_types WHERE ${scope}) t
    CROSS JOIN (SELECT count(*)::int AS files,coalesce(sum(octet_length(content)),0)::int AS bytes
        FROM extension_record_files WHERE ${scope} AND (expires_at IS NULL OR expires_at>now())) f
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
