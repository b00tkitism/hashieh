import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  migratedRow,
  migratedView,
  type MigrationApply,
  migrationLimit,
  migrationPage,
  type MigrationPlan,
  migrationPlan,
  type MigrationReply,
  type MigrationRequest,
  type MigrationResult,
  preservesRelationTargets,
  reversesMigration,
} from '@affine/realtime/record-migration';
import { quotaMax } from '@affine/realtime/record-quota';
import { type RecordType, recordType } from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import {
  type ExtensionAuthority,
  identityOf,
  type Transaction,
} from './authority';
import {
  forbidden,
  limit,
  type RecordRights,
  stale,
  version,
} from './permissions';
import { quotaOf } from './record-quota';
import { readRow, scopeOf, type Stored } from './record-store';

const invalid = { status: 'error', code: 'invalid' } as const;
const conflict = { status: 'error', code: 'conflict' } as const;
const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Job = {
  id: bigint;
  plan_hash: string;
  cursor_id: string | null;
  validated: number;
};
type Entry = {
  direction: 'upgrade' | 'rollback';
  from_version: number;
  to_version: number;
  from_schema: string;
  renames: unknown;
  to_schema: string;
  target_stamp: string;
};
type Request = MigrationRequest | MigrationApply;
type Scope = ReturnType<typeof scopeOf>;

/** The type lock serializes rows and attachment/view operations. The digest
 * includes each row's identity and immutable edit revision in a stable order.
 * No cursor can outlive an edit, even one that writes the old value back. */
async function stamp(tx: Transaction, scope: Scope) {
  const [snapshot] = await tx.$queryRaw<{ total: number; stamp: string }[]>`
    SELECT count(*)::int AS total,
      encode(sha256(convert_to(COALESCE(string_agg(record_id::text || revision::text, '' ORDER BY record_id),''),'UTF8')),'hex') AS stamp
      FROM extension_records WHERE ${scope}`;
  return snapshot;
}

function allowed(rights: RecordRights) {
  if (rights.access.guest || rights.role !== 'admin') return false;
  for (const action of ['administer', 'view', 'change'] as const) {
    if (!rights.can(action) || rights.excluded(action).length) return false;
    for (const { key } of rights.schema.fields)
      if (
        !rights.can(action, undefined, key) ||
        rights.excluded(action, key).length
      )
        return false;
  }
  return true;
}

/** Per-account quotas cannot bound the number of views in a full workspace.
 * Hold the type lock and rewrite one page at a time under the savepoint. */
async function updateViews(
  tx: Transaction,
  scope: Scope,
  plan: MigrationPlan,
  root: RecordType
) {
  const local = root.type === plan.source.type;
  const revision = local ? plan.target.version : root.version;
  let after: string | undefined;
  for (;;) {
    const views: {
      view_id: string;
      schema_version: number;
      definition: unknown;
    }[] = await tx.$queryRaw<
      { view_id: string; schema_version: number; definition: unknown }[]
    >`
    SELECT view_id,schema_version,definition FROM extension_record_views WHERE ${scope}
    ${local ? Prisma.empty : Prisma.sql`AND (definition->'query') ? 'where'`}
    ${after ? Prisma.sql`AND view_id>${after}::uuid` : Prisma.empty} ORDER BY view_id LIMIT 64 FOR UPDATE`;
    if (!views.length) return undefined;
    const changed: { id: string; definition: object }[] = [];
    for (const view of views) {
      if (view.schema_version !== root.version) return version;
      const definition = migratedView(plan, view.definition, root);
      if (!definition) return conflict;
      if (local || !isDeepStrictEqual(view.definition, definition))
        changed.push({ id: view.view_id, definition });
    }

    after = views[views.length - 1].view_id;
    if (!changed.length) continue;
    const edits = Prisma.join(
      changed.map(
        ({ id, definition }) =>
          Prisma.sql`(${id}::uuid,${JSON.stringify(definition)}::jsonb)`
      )
    );
    await tx.$executeRaw`UPDATE extension_record_views AS v
      SET schema_version=${revision},definition=edits.payload,
        revision=gen_random_uuid(),updated_at=now()
      FROM (VALUES ${edits}) AS edits(id,payload)
      WHERE ${scope} AND v.view_id=edits.id`;
  }
}

/** All work before publication is read-only except the private cursor.
 * Never reinterpret old event payloads as events on the new definition. */
async function publish(
  tx: Transaction,
  scope: Scope,
  plan: MigrationPlan,
  job: Job,
  rowBytes: number,
  views: { scope: Scope; root: RecordType }[]
): Promise<MigrationResult> {
  const names = JSON.stringify(Object.fromEntries(plan.names));
  await tx.$executeRaw`SAVEPOINT extension_schema_upgrade`;
  // Destinations of all renames are new keys. Neither the row rewrite nor
  // any of the unique indexes can collide with an existing field.
  await tx.$executeRaw`UPDATE extension_records AS r SET
    fields=COALESCE((SELECT jsonb_object_agg(COALESCE(${names}::jsonb->>f.key,f.key),f.value)
      FROM jsonb_each(r.fields) AS f(key,value)),'{}'::jsonb),
    revision=gen_random_uuid()
    WHERE ${scope}`;
  const [{ size }] = await tx.$queryRaw<{ size: bigint }[]>`
    SELECT COALESCE(sum(octet_length(fields::text)),0) AS size
    FROM extension_records WHERE ${scope}`;
  const [{ previous }] = await tx.$queryRaw<{ previous: bigint }[]>`
    SELECT size_bytes AS previous FROM extension_record_types WHERE ${scope}`;
  if (size > previous && size > BigInt(rowBytes)) {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT extension_schema_upgrade`;
    await tx.$executeRaw`RELEASE SAVEPOINT extension_schema_upgrade`;
    return limit;
  }
  if (plan.names.size) {
    await tx.$executeRaw`UPDATE extension_record_unique SET field_id=${names}::jsonb->>field_id
      WHERE ${scope} AND ${names}::jsonb ? field_id`;
    await tx.$executeRaw`UPDATE extension_record_references SET field_id=${names}::jsonb->>field_id
      WHERE ${scope} AND ${names}::jsonb ? field_id`;
    // Unpublished files belong to the previous enrollment policy and cannot
    // be adopted by a package that declares a different definition.
    await tx.$executeRaw`UPDATE extension_record_files SET field_id=${names}::jsonb->>field_id
      WHERE ${scope} AND expires_at IS NULL AND ${names}::jsonb ? field_id`;
  }
  // A view rooted on another type can filter through the renamed type,
  // including a reverse reference whose field belongs to that type.
  for (const item of views) {
    const failure = await updateViews(tx, item.scope, plan, item.root);
    if (!failure) continue;
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT extension_schema_upgrade`;
    await tx.$executeRaw`RELEASE SAVEPOINT extension_schema_upgrade`;
    return failure;
  }
  // Retain at most one previous set of checkpoints, and only while a
  // rollback can restore it. Associated links follow the owner via FK.
  const retain =
    plan.target.version > plan.source.version
      ? plan.source.version
      : plan.target.version;
  await tx.$executeRaw`DELETE FROM extension_record_checkpoints
    WHERE ${scope} AND schema_version NOT IN (${plan.target.version},${retain})`;
  await tx.$executeRaw`UPDATE extension_record_types SET
    definition=${JSON.stringify(plan.target)}::jsonb,size_bytes=${size} WHERE ${scope}`;
  const result = await stamp(tx, scope);
  await tx.$executeRaw`UPDATE extension_record_migrations
    SET finished_at=clock_timestamp(),target_stamp=${result.stamp}
    WHERE id=${job.id} AND finished_at IS NULL`;
  await tx.$executeRaw`RELEASE SAVEPOINT extension_schema_upgrade`;
  return { status: 'complete', total: result.total, completed: result.total };
}

async function step(
  tx: Transaction,
  rights: RecordRights,
  authority: ExtensionAuthority,
  input: Request,
  connection: string
): Promise<MigrationResult> {
  if (!allowed(rights)) return forbidden;
  const {
    workspaceId: w,
    extensionId: e,
    accountId: a,
    type: t,
    task: { spec },
    authority: lease,
  } = input;
  const scope = scopeOf(input);
  // Lock in a single order, including types no longer declared by this build.
  const stored = await tx.$queryRaw<{ type_id: string; definition: unknown }[]>`
    SELECT type_id,definition FROM extension_record_types
    WHERE workspace_id=${w} AND extension_id=${e} ORDER BY type_id LIMIT 33
    ${'review' in input ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`}`;
  if (stored.length > 32) return limit;
  const source = recordType.safeParse(
    stored.find(entry => entry.type_id === t)?.definition
  );
  if (!source.success || source.data.type !== t) return version;
  const plan = migrationPlan(source.data, rights.schema, spec);
  if (!plan) return version;
  const views: { scope: Scope; root: RecordType }[] = [];
  for (const entry of stored) {
    const type = recordType.safeParse(entry.definition);
    if (
      !type.success ||
      type.data.type !== entry.type_id ||
      !preservesRelationTargets(plan, type.data)
    )
      return version;
    if (
      plan.names.size ||
      spec.direction === 'rollback' ||
      type.data.type === t
    )
      views.push({
        scope: scopeOf({ ...input, type: type.data.type }),
        root: type.data,
      });
  }
  const { total, stamp: sourceStamp } = await stamp(tx, scope);
  if (total > quotaMax.rows) return limit;
  const from = hash(plan.source),
    to = hash(plan.target);
  const history = await tx.$queryRaw<Entry[]>`
    SELECT direction,from_version,to_version,from_schema,to_schema,target_stamp,renames
    FROM extension_record_migrations WHERE ${scope} AND finished_at IS NOT NULL
    ORDER BY id DESC LIMIT ${migrationLimit}`;
  if (history.length >= migrationLimit) return limit;
  for (const entry of history)
    if (
      (entry.from_version === plan.target.version &&
        entry.from_schema !== to) ||
      (entry.to_version === plan.target.version && entry.to_schema !== to)
    )
      return version;
  if (spec.direction === 'rollback') {
    const prior = history[0];
    if (
      !prior ||
      prior.direction !== 'upgrade' ||
      prior.to_schema !== from ||
      prior.from_schema !== to ||
      prior.target_stamp !== sourceStamp ||
      !reversesMigration(plan, prior.renames)
    )
      return conflict;
  }
  const planHash = hash([
    rights.identity,
    lease.enrollmentId,
    lease.policyVersion,
    String(rights.access.generation),
    spec,
    from,
    to,
    sourceStamp,
    total,
  ]);
  const [pending] = await tx.$queryRaw<Job[]>`
    SELECT id,plan_hash,validated,cursor_id FROM extension_record_migrations
    WHERE ${scope} AND finished_at IS NULL FOR UPDATE`;
  let job = pending?.plan_hash === planHash ? pending : undefined;
  const fingerprint = (current?: Job) =>
    hash([
      'migration',
      planHash,
      String(current?.id ?? pending?.id ?? ''),
      current?.validated ?? 0,
      current?.cursor_id,
    ]);
  const ticket = (current?: Job) =>
    authority.reserve(
      connection,
      rights.access.generation,
      fingerprint(current),
      Math.min(rights.until, Date.now() + 120000)
    );
  if (!('review' in input)) {
    const review = ticket(job);
    return review
      ? {
          status: 'preview',
          total,
          completed: job?.validated ?? 0,
          optional: plan.optional,
          review,
        }
      : limit;
  }
  const deadline = authority.consume(
    connection,
    rights.access.generation,
    fingerprint(job),
    input.review
  );
  if (!deadline) return stale;
  if (!job) {
    if (pending)
      await tx.$executeRaw`DELETE FROM extension_record_migrations WHERE id=${pending.id} AND finished_at IS NULL`;
    [job] = await tx.$queryRaw<Job[]>`INSERT INTO extension_record_migrations
      (workspace_id,extension_id,type_id,actor_id,enrollment_id,policy_version,permission_generation,
        package_digest,package_version,direction,from_version,to_version,from_schema,to_schema,renames,
        source_stamp,plan_hash,validated,total)
      VALUES(${w},${e},${t},${a},${lease.enrollmentId}::uuid,${lease.policyVersion}::uuid,
        ${rights.access.generation},${input.packageDigest},${input.packageVersion},${spec.direction},
        ${spec.fromVersion},${input.version},${from},${to},${JSON.stringify(spec.renames)}::jsonb,
        ${sourceStamp},${planHash},0,${total})
      RETURNING id,plan_hash,validated,cursor_id`;
  }
  if (job.validated === total) {
    const result = await publish(
      tx,
      scope,
      plan,
      job,
      quotaOf(rights).rowBytes,
      views
    );
    authority.checkDeadline(deadline);
    return result;
  }
  const rows = await tx.$queryRaw<
    Stored[]
  >`SELECT record_id,revision,sequence,fields,
    created_by,updated_by,created_at,updated_at,octet_length(fields::text) AS bytes
    FROM extension_records WHERE ${scope}
    ${job.cursor_id ? Prisma.sql`AND record_id>${job.cursor_id}::uuid` : Prisma.empty}
    ORDER BY record_id LIMIT ${migrationPage}`;
  if (rows.length !== Math.min(total - job.validated, migrationPage))
    return stale;
  for (const row of rows) {
    const before = readRow(row, plan.source);
    const next = migratedRow(plan, before, randomUUID());
    if (!next) return invalid;
    if (
      Object.keys(next.values).some(
        key => !rights.canSeeValue(key, next.values)
      )
    )
      return forbidden;
  }
  job.cursor_id = rows[rows.length - 1].record_id;
  job.validated += rows.length;
  await tx.$executeRaw`UPDATE extension_record_migrations SET cursor_id=${job.cursor_id}::uuid,
    validated=${job.validated} WHERE id=${job.id} AND finished_at IS NULL`;
  authority.checkDeadline(deadline);
  const review = ticket(job);
  return review
    ? { status: 'validated', completed: job.validated, total, review }
    : limit;
}

export async function handleMigration(
  authority: ExtensionAuthority,
  actor: string,
  input: Request,
  connection?: string
): Promise<MigrationReply> {
  const { type, version, authority: lease } = input;
  const result = connection
    ? await authority.run(actor, input, connection, (tx, rights) =>
        step(tx, rights, authority, input, connection)
      )
    : forbidden;
  return { ...identityOf(input), type, version, authority: lease, result };
}
