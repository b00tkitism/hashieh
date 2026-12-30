import { isDeepStrictEqual } from 'node:util';

import type { Enrollment, RecordIdentity } from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import type { DurableScope, Transaction } from './authority';
import { unchangedInputs } from './record-authorization-inputs';
import { uuidSet } from './record-query-plan';
import { ScopeDirectory } from './record-scopes';

type Resource = { kind: 'schedule' | 'connection' | 'delivery'; id: string };
type Stored = { id: string; dependencies: unknown };

// Policy replacement owns the enrollment writer lock. Advance only live
// consents that matched the immediately preceding revision. A grant removed
// and later restored therefore cannot revive any intervening authorization.
// The immutable proposal and recorded inputs retain their original revision.
export async function carryAuthorizations(
  tx: Transaction,
  identity: RecordIdentity,
  previous: Enrollment,
  next: Enrollment,
  generation: bigint
) {
  if (
    !previous.policy.enabled ||
    !next.policy.enabled ||
    previous.enrollmentId !== next.enrollmentId ||
    previous.packageVersion !== next.packageVersion ||
    previous.packageDigest !== next.packageDigest
  )
    return;
  // Preserve explicit, unchanged full re-authorization as a revocation
  // boundary. A real, unrelated edit can instead keep prior approvals valid.
  if (
    isDeepStrictEqual(previous.policy, next.policy) &&
    isDeepStrictEqual(previous.definitions, next.definitions)
  )
    return;
  const { workspaceId: w, extensionId: e } = identity;
  const base = Prisma.sql`workspace_id=${w} AND extension_id=${e}`;
  const prior = previous.policyVersion;
  const revision = next.policyVersion;
  const matches = (scope: Prisma.Sql) => Prisma.sql`${base}
    AND ${scope}->>'enrollmentId'=${previous.enrollmentId}
    AND ${scope}->>'policyVersion'=${prior}
    AND ${scope}->>'generation'=${generation.toString()}
    AND dependencies IS NOT NULL`;
  const directory = previous.definitions.some(d => d.scope)
    ? await ScopeDirectory.load(tx, identity, previous)
    : undefined;
  const stored = new Map<string, boolean>();
  const eligible = (row: Stored) => {
    const digest = JSON.stringify(row.dependencies);
    let unchanged = stored.get(digest);
    if (unchanged === undefined) {
      unchanged = unchangedInputs(previous, next, row.dependencies, directory);
      stored.set(digest, unchanged);
    }
    return unchanged;
  };
  const schedules = matches(Prisma.sql`scope`);
  const services = matches(Prisma.sql`scope_info`);
  const changed = (column: Prisma.Sql) =>
    Prisma.sql`jsonb_set(${column},'{policyVersion}',to_jsonb(${revision}::text),false)`;
  const jobs = await tx.$queryRaw<Stored[]>`
    SELECT id,dependencies FROM extension_schedules WHERE ${schedules}
    AND state IN ('active','paused','finished') AND expires_at>clock_timestamp() ORDER BY id FOR UPDATE`;
  const keepJobs = jobs.filter(eligible).map(r => r.id);
  if (keepJobs.length)
    await tx.$executeRaw`UPDATE extension_schedules SET scope=${changed(Prisma.sql`scope`)}
      WHERE ${schedules} AND id IN (${uuidSet(keepJobs)})`;

  const connections = await tx.$queryRaw<Stored[]>`
    SELECT connection_id AS id,dependencies FROM extension_record_connections
    WHERE ${services} AND state='active' ORDER BY connection_id FOR UPDATE`;
  const keepServices = connections.filter(eligible).map(r => r.id);
  if (keepServices.length)
    await tx.$executeRaw`UPDATE extension_record_connections SET scope_info=${changed(Prisma.sql`scope_info`)}
      WHERE ${services} AND connection_id IN (${uuidSet(keepServices)})`;

  const routes = await tx.$queryRaw<(Stored & { connection: string | null })[]>`
    SELECT id,dependencies,connection_id AS connection FROM extension_record_routes
    WHERE ${services} AND state='active' ORDER BY id FOR UPDATE`;
  const keepRoutes = routes
    .filter(
      r => (!r.connection || keepServices.includes(r.connection)) && eligible(r)
    )
    .map(r => r.id);
  if (keepRoutes.length)
    await tx.$executeRaw`UPDATE extension_record_routes SET scope_info=${changed(Prisma.sql`scope_info`)}
      WHERE ${services} AND id IN (${uuidSet(keepRoutes)})`;

  const approvals = await tx.$queryRaw<Stored[]>`
    SELECT revision AS id,p.dependencies FROM extension_record_approvals a
    JOIN extension_record_proposals p USING(workspace_id,extension_id,type_id,request_id,revision)
    WHERE ${base} AND status='pending' AND expires_at>clock_timestamp() AND p.dependencies IS NOT NULL
      AND enrollment_id=${previous.enrollmentId}::uuid AND policy_version=${prior}::uuid
      AND permission_generation=${generation} ORDER BY revision FOR UPDATE OF a`;
  const pending = approvals.filter(eligible).map(r => r.id);
  if (!pending.length) return;
  const selected = Prisma.sql`${base} AND revision IN (${uuidSet(pending)})`;
  // A file can follow a review only if it is the exact unpublished slot
  // captured by that request. Keep its original expiry and generation.
  await tx.$executeRaw`
    WITH authorized AS (
      SELECT type_id,requester_id, jsonb_array_elements(p.effects->'files') AS item
      FROM extension_record_approvals a
      JOIN extension_record_proposals p USING(workspace_id,extension_id,type_id,request_id,revision)
      WHERE ${selected} AND policy_version=${prior}::uuid
    )
    UPDATE extension_record_files f SET policy_revision=${revision}::uuid
    WHERE ${base} AND policy_revision=${prior}::uuid AND expires_at>clock_timestamp()
      AND permission_generation=${generation} AND enrollment_id=${previous.enrollmentId}::uuid
      AND EXISTS(SELECT 1 FROM authorized x WHERE x.type_id=f.type_id AND x.requester_id=f.actor_id
        AND x.item->>'kind'='after' AND (x.item->>'file')::uuid=f.file_id
        AND (x.item->>'id')::uuid=f.record_id AND x.item->>'field'=f.field_id)`;
  await tx.$executeRaw`UPDATE extension_record_approvals SET policy_version=${revision}::uuid
    WHERE ${selected} AND status='pending' AND policy_version=${prior}::uuid AND permission_generation=${generation}`;
}

// A worker can claim an object just before policy replacement. Reopen only
// the same durable resource while holding the current enrollment lock. All
// other identity facts, the claim lease and the resource revision remain
// independently checked by the worker before any effect.
export async function carriedClaim(
  tx: Transaction,
  scope: DurableScope,
  current: string,
  resource?: Resource
) {
  if (!resource) return false;
  const { id, kind } = resource;
  const [row] = await tx.$queryRaw<{ bound: unknown }[]>(
    kind === 'schedule'
      ? Prisma.sql`SELECT scope AS bound FROM extension_schedules WHERE id=${id}::uuid`
      : kind === 'connection'
        ? Prisma.sql`SELECT scope_info AS bound FROM extension_record_connections WHERE connection_id=${id}::uuid`
        : Prisma.sql`SELECT CASE WHEN d.route_id IS NULL THEN s.scope ELSE r.scope_info END AS bound
      FROM extension_record_deliveries d
      LEFT JOIN extension_record_routes r ON r.id=d.route_id
      LEFT JOIN extension_job_effects x ON x.id=d.effect_id
      LEFT JOIN extension_jobs j ON j.id=x.job_id
      LEFT JOIN extension_schedules s ON s.id=j.schedule_id
      WHERE d.id=${id}::uuid`
  );
  return (
    !!row && isDeepStrictEqual(row.bound, { ...scope, policyVersion: current })
  );
}
