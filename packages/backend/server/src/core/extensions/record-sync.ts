import { createHash, randomUUID } from 'node:crypto';

import { createRetryKey } from '@affine/realtime/record-commit';
import type {
  SyncApply,
  SyncBinding,
  SyncReply,
  SyncRequest,
} from '@affine/realtime/record-sync';
import {
  recordType,
  type RecordValues,
  sameDefinition,
  validateRecord,
} from '@affine/realtime/records';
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
  unavailable,
  version,
} from './permissions';
import { type Execute, executeTransaction } from './record-commit';
import { scopeOf } from './record-store';

type Result = SyncReply['result'];
type Request = SyncRequest | SyncApply;
type Row = { origin: string; cursor: string | null; version: string };
type Scope = ReturnType<typeof scopeOf>;
const conflict = { status: 'conflict' } as const;

function canMap(rights: RecordRights, id: string) {
  return rights.can('view', id) && rights.can('automate', id);
}

async function lookup(
  tx: Transaction,
  rights: RecordRights,
  scope: Scope,
  origin: string | undefined,
  query: { id: string } | { externalId: string }
): Promise<Result> {
  if ('id' in query && !canMap(rights, query.id)) return forbidden;
  const empty = { status: 'mapping', mapping: null } as const;
  if (!origin) return empty;
  const [binding] = await tx.$queryRaw<{ id: string; externalId: string }[]>`
    SELECT record_id AS id,external_id AS "externalId"
    FROM extension_record_mappings WHERE ${scope} AND origin_id=${origin}::uuid AND
    ${'id' in query ? Prisma.sql`record_id=${query.id}::uuid` : Prisma.sql`external_id=${query.externalId}`}`;
  if (!binding || !canMap(rights, binding.id)) return empty;
  const [row] = await tx.$queryRaw<{ revision: string }[]>`
    SELECT revision FROM extension_records WHERE ${scope} AND record_id=${binding.id}::uuid`;
  if (!row) return empty;
  return { status: 'mapping', mapping: { ...binding, version: row.revision } };
}

async function quota(
  tx: Transaction,
  input: Request,
  newSource: boolean,
  newPair: boolean
) {
  if (!newSource && !newPair) return true;
  const { workspaceId: w, extensionId: e, accountId: a } = input;
  const scope = Prisma.sql`workspace_id=${w} AND extension_id=${e}`;
  // Prior versions retained for a possible rollback cannot consume the
  // active release's quota. Publication prunes ineligible versions.
  const active = Prisma.sql`JOIN extension_record_types USING (workspace_id,extension_id,type_id)
    WHERE ${scope} AND schema_version=(definition->>'version')::integer`;
  if (newSource) {
    const [remaining] = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT count(*)<4096 AND count(*) FILTER(WHERE owner_id=${a})<128 AS ok
      FROM extension_record_checkpoints ${active}`;
    if (!remaining?.ok) return false;
  }
  if (newPair) {
    const [remaining] = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT count(*)<50000 AS ok FROM extension_record_mappings
      JOIN extension_record_checkpoints USING (workspace_id,extension_id,type_id,origin_id)
      ${active}`;
    if (!remaining?.ok) return false;
  }
  return true;
}

/** Never silently replace the other end of a mapping. Unlink with an exact
 * row revision first. Neither a mismatch nor a denial returns another ID. */
async function inspect(
  tx: Transaction,
  rights: RecordRights,
  scope: Scope,
  origin: string,
  binding: SyncBinding
) {
  const { id, externalId, action } = binding;
  if (action !== 'create' && !canMap(rights, id)) return forbidden;
  const [row] = await tx.$queryRaw<
    { revision: string; fields: RecordValues }[]
  >`
    SELECT revision,fields FROM extension_records WHERE ${scope} AND record_id=${id}::uuid`;
  if (row && !canMap(rights, id)) return forbidden;
  if ('values' in binding) {
    // A fresh ID has no placement yet. For a move the old and proposed
    // placements both need authority. Use the complete locked row so a
    // hidden placement field cannot change an unrelated patch.
    const proposed = rights.schema.scope
      ? rights.proposed({
          id,
          values: validateRecord(
            rights.schema,
            binding.values,
            action === 'update' ? row?.fields : undefined
          ).values,
        })
      : rights;
    if (!proposed || !canMap(proposed, id)) return forbidden;
    const checks =
      action === 'create' || proposed === rights
        ? [proposed]
        : [rights, proposed];
    for (const access of checks) {
      for (const [key, value] of Object.entries(binding.values)) {
        if (!access.can('automate', id, key) || !access.can('view', id, key))
          return forbidden;
        const target = access.schema.fields.find(
          field => field.key === key
        )?.targetType;
        if (
          target &&
          typeof value === 'string' &&
          !canMap(access.related(target), value)
        )
          return forbidden;
      }
    }
  }
  const pairs = await tx.$queryRaw<{ id: string; externalId: string }[]>`
    SELECT record_id AS id,external_id AS "externalId" FROM extension_record_mappings
    WHERE ${scope} AND origin_id=${origin}::uuid
      AND (external_id=${externalId} OR record_id=${id}::uuid)`;
  // A fresh association probes uniqueness. Someone who cannot inspect all
  // rows must get the same answer for a free and a hidden external ID.
  if (
    action !== 'unbind' &&
    (rights.excluded('view').length || rights.excluded('automate').length) &&
    !pairs.some(pair => pair.id === id && pair.externalId === externalId)
  )
    return forbidden;
  if (
    pairs.some(
      pair =>
        !canMap(rights, pair.id) ||
        pair.id !== id ||
        pair.externalId !== externalId
    )
  )
    return conflict;
  if (action === 'unbind' && !pairs.length) return conflict;
  if (action === 'create' ? !!row : row?.revision !== binding.version)
    return conflict;
  if (
    row &&
    'values' in binding &&
    Object.keys(binding.values).some(
      key => !rights.canSeeValue(key, row.fields, 'automate')
    )
  )
    return forbidden;
  return { status: 'ready', insert: pairs.length === 0 } as const;
}

async function run(
  authority: ExtensionAuthority,
  execute: Execute,
  tx: Transaction,
  rights: RecordRights,
  input: Request,
  connection: string
): Promise<Result> {
  const {
    workspaceId: w,
    extensionId: e,
    type,
    accountId: a,
    version: schema,
    source,
    authority: lease,
    task,
  } = input;
  if (!rights.can('automate')) return forbidden;
  const scope = scopeOf(input);
  const [info] = await tx.$queryRaw<{ definition: unknown }[]>`
    SELECT definition FROM extension_record_types WHERE ${scope} FOR SHARE`;
  const spec = recordType.safeParse(info?.definition);
  if (!spec.success || !sameDefinition(spec.data, rights.schema))
    return version;

  const channel = Prisma.sql`${scope} AND enrollment_id=${lease.enrollmentId}::uuid
    AND schema_version=${schema} AND owner_id=${a} AND source_id=${source}`;
  const [prior] = await tx.$queryRaw<Row[]>`
    SELECT origin_id AS origin,revision AS version,last_cursor AS cursor
    FROM extension_record_checkpoints WHERE ${channel}`;
  if (task.action === 'checkpoint')
    return { status: 'point', point: prior ?? null };
  if (task.action === 'mapping')
    return await lookup(tx, rights, scope, prior?.origin, task.lookup);
  const { step } = task;
  const { binding } = step;
  const apply = 'review' in input;
  const origin =
    task.action === 'sync-apply'
      ? task.origin
      : (prior?.origin ?? randomUUID());
  const key =
    'checkpoint:' +
    createHash('sha256')
      .update(
        JSON.stringify([
          'checkpoint',
          rights.identity,
          lease.enrollmentId,
          lease.policyVersion,
          type,
          schema,
          source,
          origin,
          step,
        ])
      )
      .digest('hex');
  const deadline = apply
    ? authority.consume(connection, rights.access.generation, key, input.review)
    : Math.min(rights.until, Date.now() + 120000);
  if (!deadline) return stale;
  if (
    (prior?.version ?? null) !== step.expected ||
    (prior && prior.origin !== origin)
  )
    return conflict;
  const pair = binding && (await inspect(tx, rights, scope, origin, binding));
  if (pair && pair.status !== 'ready') return pair;
  if (!(await quota(tx, input, !prior, !!pair?.insert))) return limit;

  // Serialize all effects under the common enrollment writer lock. No
  // checkpoint or mapping is published if the ordinary record path refuses.
  let before: RecordValues | null = null;
  let revision = binding && 'version' in binding ? binding.version : undefined;
  let operationId: string | undefined;
  if (binding && 'values' in binding) {
    const { id, values } = binding;
    const plan = {
      origin,
      retryKey: createRetryKey(),
      operations: [{ type, version: schema, id, values, expected: revision }],
    };
    const result = await executeTransaction(
      tx,
      rights,
      { ...identityOf(input), type, version: schema, authority: lease },
      plan,
      execute,
      !apply
    );
    if (result.status === 'error') return result;
    if (result.status === 'rejected') {
      if (['conflict', 'stale', 'not_found'].includes(result.code))
        return conflict;
      if (result.code === 'invalid')
        return { status: 'invalid', issues: result.issues ?? [] };
      return { status: 'error', code: result.code };
    }
    if (!apply && result.status === 'preview') before = result.before[0];
    else if (apply && result.status === 'committed') {
      revision = result.items[0].version;
      operationId = result.operationId;
    } else throw new Error('Unexpected record operation');
  }
  authority.checkDeadline(deadline);
  if (!apply) {
    const review = authority.reserve(
      connection,
      rights.access.generation,
      key,
      deadline
    );
    if (!review) return limit;
    return {
      status: 'review',
      origin,
      prior: prior?.cursor ?? null,
      before,
      review,
      validFor: Math.max(0, deadline - Date.now()),
    };
  }

  const next = { version: randomUUID(), cursor: step.cursor, origin };
  if (prior) {
    const changed = await tx.$executeRaw`UPDATE extension_record_checkpoints
      SET revision=${next.version}::uuid,last_cursor=${step.cursor},updated_at=now()
      WHERE ${channel} AND revision=${prior.version}::uuid`;
    if (changed !== 1) throw new Error('Checkpoint changed');
  } else {
    await tx.$executeRaw`INSERT INTO extension_record_checkpoints
      (workspace_id,extension_id,type_id,enrollment_id,schema_version,owner_id,source_id,origin_id,revision,last_cursor)
      VALUES(${w},${e},${type},${lease.enrollmentId}::uuid,${schema},${a},${source},${origin}::uuid,${next.version}::uuid,${step.cursor})`;
  }
  const result: Result = { status: 'saved', point: next };
  if (binding) {
    const { id, externalId } = binding;
    if (binding.action === 'unbind') {
      const changed = await tx.$executeRaw`DELETE FROM extension_record_mappings
        WHERE ${scope} AND origin_id=${origin}::uuid AND record_id=${id}::uuid AND external_id=${externalId}`;
      if (changed !== 1) throw new Error('Mapping changed');
    } else {
      if (!revision) throw new Error('Missing record revision');
      if (pair?.insert)
        await tx.$executeRaw`INSERT INTO extension_record_mappings
        (workspace_id,extension_id,type_id,origin_id,record_id,external_id)
        VALUES(${w},${e},${type},${origin}::uuid,${id}::uuid,${externalId})`;
      result.mapping = { id, externalId, version: revision };
      if (operationId) result.operationId = operationId;
    }
  }
  authority.checkDeadline(deadline);
  return result;
}

export async function handleSync(
  authority: ExtensionAuthority,
  execute: Execute,
  actor: string,
  input: Request,
  connection?: string
): Promise<SyncReply> {
  const { authority: lease, source, type, version } = input;
  const result = connection
    ? await authority.run(actor, input, connection, (tx, rights) =>
        run(authority, execute, tx, rights, input, connection)
      )
    : unavailable;
  return {
    ...identityOf(input),
    type,
    version,
    authority: lease,
    source,
    result,
  };
}
