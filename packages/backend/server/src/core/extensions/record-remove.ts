import { createHash } from 'node:crypto';

import { hierarchyDepth } from '@affine/realtime/record-hierarchy';
import type {
  RemovalApply,
  RemovalReply,
  RemovalRequest,
} from '@affine/realtime/record-remove';
import {
  type RecordData,
  recordType,
  sameDefinition,
} from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import {
  type ExtensionAuthority,
  identityOf,
  type Transaction,
} from './authority';
import { forbidden, limit, RecordRights, stale, version } from './permissions';
import { canCheckRecordEdges, hasRecordEdges } from './record-edge-index';
import { eventCapacity, type Operation, recordChange } from './record-events';
import { readRow, scopeOf, type Stored } from './record-store';

const conflict = { status: 'error', code: 'conflict' } as const;

type Tombstone = {
  id: string;
  key: string | null;
  parent: string | null;
  path: string | null;
  requested: boolean;
};
function pathDigest(path: readonly string[]) {
  return createHash('sha256').update(JSON.stringify(path)).digest('hex');
}

// Isolated read-only rights for a specific removed subject. Never pass this
// copy to a writer, history reader, primary query or ordinary relationship.
// Callers still check the exact actions and fields for each selected ID.
export async function deletedRights(
  tx: Transaction,
  rights: RecordRights,
  ids: readonly string[] | { connectionId: string }
): Promise<Map<string, RecordRights>> {
  const type = rights.schema.type;
  const by =
    'connectionId' in ids
      ? Prisma.sql`SELECT record_id FROM extension_connection_bindings WHERE connection_id=${ids.connectionId}::uuid`
      : Prisma.sql`SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)`;
  const scope = scopeOf({ ...rights.identity, type });
  const rows = await tx.$queryRaw<
    Tombstone[]
  >`WITH RECURSIVE tree(id,parent,depth) AS (
      SELECT record_id,former_parent,0 FROM extension_record_removed
        WHERE ${scope} AND record_id IN (${by})
      UNION
      SELECT r.record_id,r.former_parent,t.depth+1 FROM tree t
        JOIN extension_record_removed r ON r.record_id=t.parent
       WHERE ${scope} AND t.depth < ${hierarchyDepth}
     ), required AS (SELECT id, bool_or(depth=0) AS requested FROM tree GROUP BY id)
     SELECT q.id,former_scope AS key,former_parent AS parent,former_path AS path,q.requested
       FROM required q JOIN extension_record_removed d ON d.record_id=q.id WHERE ${scope}`;
  const result = new Map<string, RecordRights>();
  if (!rights.schema.scope) {
    for (const row of rows)
      if (row.requested && !row.key && !row.path) result.set(row.id, rights);
    return result;
  }
  const directory = rights.access.scopes;
  if (!directory || !rows.length) return result;
  const scopes = directory.withTombstones(type, rows);
  const access = new RecordRights(
    rights.identity,
    { ...rights.access, scopes },
    rights.enrollment,
    rights.schema
  );
  for (const row of rows) {
    // Ancestors supply a path for permission evaluation only. Never return
    // the IDs of a deleted parent that this connection did not request.
    if (!row.requested) continue;
    const current = scopes.resolve(type, row.id);
    if (
      row.path &&
      current &&
      row.key === current.key &&
      row.path === pathDigest(current.path)
    )
      result.set(row.id, access);
  }
  return result;
}

export async function rightsForDeleted(
  tx: Transaction,
  rights: RecordRights,
  id: string
) {
  return (await deletedRights(tx, rights, [id])).get(id);
}

// Requiring the entire incoming relation to be visible keeps the presence
// of a hidden child from being observable via an attempted deletion.
export function canRemove(rights: RecordRights, id: string) {
  const { schema } = rights;
  if (!canCheckRecordEdges(rights)) return false;
  if (!rights.can('view', id) || !rights.can('delete', id)) return false;
  for (const { key } of schema.fields) {
    if (!rights.can('view', id, key) || !rights.can('delete', id, key))
      return false;
  }
  for (const source of rights.enrollment.definitions) {
    const access = rights.related(source.type);
    for (const field of source.fields) {
      if (field.targetType !== schema.type) continue;
      if (
        !access.can('view', undefined, field.key) ||
        access.excluded('view', field.key).length
      )
        return false;
    }
  }
  return true;
}

type Failure = Extract<RemovalReply['result'], { status: 'error' }>;
type VerifiedRemoval = { status: 'checked'; before: RecordData; bytes: number };
async function checkRemoval(
  tx: Transaction,
  rights: RecordRights,
  id: string,
  expected: string
): Promise<Failure | VerifiedRemoval> {
  if (!canRemove(rights, id)) return forbidden;
  if (
    rights.access.background &&
    (!rights.can('automate', id) ||
      rights.schema.fields.some(f => !rights.can('automate', id, f.key)))
  )
    return forbidden;
  const { workspaceId: w, extensionId: e } = rights.identity;
  const type = rights.schema.type;
  const scope = scopeOf({ ...rights.identity, type });
  // An older, omitted type may still contain references. Fail closed even
  // if this particular row has none, until an administrator reconciles it.
  const types = await tx.$queryRaw<
    { definition: unknown }[]
  >`SELECT definition FROM extension_record_types
     WHERE workspace_id=${w} AND extension_id=${e} ORDER BY type_id FOR SHARE`;
  let found = false;
  for (const stored of types) {
    const parsed = recordType.safeParse(stored.definition);
    if (!parsed.success) return version;
    const spec = parsed.data;
    if (
      spec.type !== type &&
      !spec.fields.some(f => f.targetType === type) &&
      !spec.relationships?.some(r => r.fromType === type || r.toType === type)
    )
      continue;
    const registered = rights.enrollment.definitions.find(
      d => d.type === spec.type
    );
    if (!registered || !sameDefinition(spec, registered)) return version;
    if (spec.type === type) found = true;
  }
  if (!found) return version;
  const [row] = await tx.$queryRaw<
    Stored[]
  >`SELECT record_id,revision,sequence,fields,created_by,updated_by,created_at,updated_at,octet_length(fields::text) AS bytes
      FROM extension_records WHERE ${scope} AND record_id=${id}::uuid FOR UPDATE`;
  if (!row) return { status: 'error', code: 'not_found' };
  if (row.revision !== expected) return stale;
  const before = readRow(row, rights.schema);
  if (
    !Object.keys(before.values).every(k => rights.canSeeValue(k, before.values))
  )
    return forbidden;
  const [incoming] = await tx.$queryRaw<
    { record_id: string }[]
  >`SELECT record_id FROM extension_record_references
     WHERE workspace_id=${w} AND extension_id=${e} AND target_type=${type} AND target_id=${id}::uuid LIMIT 1`;
  if (incoming || (await hasRecordEdges(tx, rights, id))) return conflict;
  if (!(await eventCapacity(tx, rights))) return limit;

  return { status: 'checked', before, bytes: row.bytes };
}

type Removed = { status: 'removed'; id: string };
async function erase(
  tx: Transaction,
  rights: RecordRights,
  row: VerifiedRemoval,
  operation?: Operation
): Promise<Failure | Removed> {
  const { workspaceId: w, extensionId: e } = rights.identity;
  const { before } = row;
  const { id, version: expected, type } = before;
  const scope = scopeOf({ ...rights.identity, type });
  const removed =
    await tx.$executeRaw`DELETE FROM extension_records WHERE ${scope} AND record_id=${id}::uuid AND revision=${expected}::uuid`;
  if (removed !== 1) return stale;
  const lineage = rights.access.scopes?.resolve(type, id);
  await tx.$executeRaw`INSERT INTO extension_record_removed(workspace_id,extension_id,type_id,record_id,former_scope,former_parent,former_path)
    VALUES(${w},${e},${type},${id}::uuid,${lineage?.key ?? null},${lineage?.path[1] ?? null}::uuid,${lineage ? pathDigest(lineage.path) : null})`;
  await tx.$executeRaw`DELETE FROM extension_record_files WHERE ${scope} AND record_id=${id}::uuid`;
  await tx.$executeRaw`UPDATE extension_record_types SET size_bytes=size_bytes-${row.bytes} WHERE ${scope}`;
  await recordChange(tx, rights, before, undefined, operation);

  rights.access.scopes?.remove(type, id);
  return { status: 'removed', id };
}

// The caller stages a real delete even for a preview. Its enclosing
// savepoint will roll back rows, history, outbox, attachment and quota writes.
export async function removeInTransaction(
  tx: Transaction,
  rights: RecordRights,
  id: string,
  expected: string,
  operation: Operation
): Promise<Failure | { status: 'removed'; before: RecordData }> {
  const verified = await checkRemoval(tx, rights, id, expected);
  if (verified.status === 'error') return verified;
  const result = await erase(tx, rights, verified, operation);
  return result.status === 'error'
    ? result
    : { status: 'removed', before: verified.before };
}

// Called only inside an existing authorized transaction. The originating
// workflow holds its reviewed intent and supplies the shared operation ID.
export async function removeAuthorized(
  tx: Transaction,
  rights: RecordRights,
  id: string,
  expected: string,
  operation: Operation,
  preview: boolean
): Promise<Failure | Removed> {
  const checked = await checkRemoval(tx, rights, id, expected);
  if (checked.status === 'error') return checked;
  if (preview) return { status: 'removed', id };
  return erase(tx, rights, checked, operation);
}

export async function handleRemoval(
  authority: ExtensionAuthority,
  actor: string,
  input: RemovalRequest | RemovalApply,
  connection?: string
): Promise<RemovalReply> {
  const { type, task, version: requested, authority: lease } = input;
  const { id, expected } = task;
  const result = await authority.run<RemovalReply['result']>(
    actor,
    input,
    connection,
    async (tx, rights) => {
      if (!connection || !canRemove(rights, id)) return forbidden;
      const key = JSON.stringify([
        'remove',
        rights.identity,
        lease.enrollmentId,
        lease.policyVersion,
        type,
        requested,
        id,
        expected,
        rights.access.scopes?.placement(type, id),
      ]);
      const apply = 'review' in input;
      const deadline = apply
        ? authority.consume(
            connection,
            rights.access.generation,
            key,
            input.review
          )
        : Math.min(rights.until, Date.now() + 120000);
      if (!deadline) return stale;
      const checked = await checkRemoval(tx, rights, id, expected);
      if (checked.status === 'error') return checked;
      const { before } = checked;
      authority.checkDeadline(deadline);
      if (!apply) {
        const review = authority.reserve(
          connection,
          rights.access.generation,
          key,
          deadline
        );
        if (!review) return limit;
        const projected = rights.visible(before);
        if (projected.status !== 'ok') return forbidden;
        return {
          status: 'review',
          before: projected.record,
          review,
          validFor: Math.max(0, deadline - Date.now()),
        };
      }
      const result = await erase(tx, rights, checked);
      if (result.status === 'error') return result;
      authority.checkDeadline(deadline);
      return { status: 'removed', id };
    }
  );
  return {
    ...identityOf(input),
    type,
    authority: lease,
    version: requested,
    result,
  };
}
