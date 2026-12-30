import { randomUUID } from 'node:crypto';

import type {
  ConnectionCheckpoint,
  ConnectionReply,
  RemoteBinding,
} from '@affine/realtime/record-connection';
import type { RecordValues } from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import { forbidden, type RecordRights } from './permissions';
import { type Connection, withinService } from './record-connection-store';
import { uuidSet } from './record-query-plan';
import { deletedRights, rightsForDeleted } from './record-remove';
import { scopeOf } from './record-store';

export type Conflict = {
  sequence: number;
  revision: number;
  action: 'update' | 'delete';
  values: RecordValues;
};
export type Binding = {
  record_id: string;
  external_id: string;
  local_revision: string;
  remote_revision: bigint;
  position: bigint;
  token: string;
  removed: boolean;
  awaiting: boolean;
  pending_create: string | null;
  pending: Conflict | null;
};
export type LiveRecord = { revision: string; fields: RecordValues };
export async function liveRecord(
  tx: Transaction,
  rights: RecordRights,
  id: string
) {
  const [row] = await tx.$queryRaw<
    LiveRecord[]
  >`SELECT revision,fields FROM extension_records
    WHERE ${scopeOf({ ...rights.identity, type: rights.schema.type })} AND record_id=${id}::uuid FOR UPDATE`;
  return row as LiveRecord | undefined;
}

export async function binding(
  tx: Transaction,
  connection: Connection,
  lookup: { record: string } | { externalId: string }
) {
  const key =
    'record' in lookup
      ? Prisma.sql`record_id=${lookup.record}::uuid`
      : Prisma.sql`external_id=${lookup.externalId}`;
  const [pair] = await tx.$queryRaw<
    Binding[]
  >`SELECT * FROM extension_connection_bindings
 WHERE connection_id=${connection.id}::uuid AND enrollment_id=${connection.scope.enrollmentId}::uuid
 AND schema_version=${connection.scope.version} AND ${key} FOR UPDATE`;
  return pair as Binding | undefined;
}

export async function capacity(
  tx: Transaction,
  connection: Connection,
  conflict = false
) {
  if (conflict) {
    const [{ ok }] = await tx.$queryRaw<
      { ok: boolean }[]
    >`SELECT count(*)<128 AS ok FROM extension_connection_bindings
     WHERE connection_id=${connection.id}::uuid AND pending IS NOT NULL`;
    return ok;
  }
  const { workspaceId, extensionId } = connection.scope.identity;
  const [{ ok }] = await tx.$queryRaw<
    { ok: boolean }[]
  >`SELECT count(*)<50000 AS ok FROM extension_connection_bindings
   JOIN extension_record_connections USING(connection_id)
   WHERE workspace_id=${workspaceId} AND extension_id=${extensionId}`;
  return ok;
}

// Commit a minimal identity before the first POST. A subsequent worker
// can retry that exact create or reconcile a deletion without its values.
// Zero is never a committed event position. It denotes no shared revision.
export async function reserveCreate(
  tx: Transaction,
  connection: Connection,
  id: string,
  version: string,
  event: string
) {
  await tx.$executeRaw`INSERT INTO extension_connection_bindings
  (connection_id,record_id,external_id,enrollment_id,schema_version,remote_revision,local_revision,position,token,pending_create)
  VALUES(${connection.id}::uuid,${id}::uuid,${id},${connection.scope.enrollmentId}::uuid,${connection.scope.version},
   0,${version}::uuid,0,${randomUUID()}::uuid,${event}::uuid)`;
}

// Scope, owner and schema are locked with the connection before any reader
// advances a pair. A tombstone and its external identity survive row deletion.
export async function acknowledge(
  tx: Transaction,
  connection: Connection,
  prior: Binding | undefined,
  row: { id: string; version: string; position: bigint },
  link: RemoteBinding,
  awaiting = false
) {
  const token = randomUUID();
  const revision = awaiting
    ? (prior?.remote_revision ?? 0n)
    : BigInt(link.revision);
  const removed = !awaiting && link.action === 'delete';
  const count = prior
    ? await tx.$executeRaw`UPDATE extension_connection_bindings SET
  remote_revision=${revision}, local_revision=${row.version}::uuid, position=${row.position},
  removed=${removed}, awaiting=${awaiting}, pending=NULL, pending_create=NULL, token=${token}::uuid,updated_at=clock_timestamp()
  WHERE connection_id=${connection.id}::uuid AND record_id=${row.id}::uuid AND external_id=${link.externalId}
  AND token=${prior.token}::uuid`
    : await tx.$executeRaw`INSERT INTO extension_connection_bindings
  (connection_id,record_id,external_id,enrollment_id,schema_version,remote_revision,local_revision,position,token,removed,awaiting)
  VALUES(${connection.id}::uuid,${row.id}::uuid,${link.externalId},${connection.scope.enrollmentId}::uuid,${connection.scope.version},
   ${revision},${row.version}::uuid,${row.position},${token}::uuid,${removed},${awaiting})`;
  if (count !== 1) throw new Error('Connection checkpoint changed');
}

export async function conflict(
  tx: Transaction,
  connection: Connection,
  pair: Binding,
  patch: Conflict
) {
  const changed = await tx.$executeRaw`UPDATE extension_connection_bindings
 SET token=${randomUUID()}::uuid, pending=${JSON.stringify(patch)}::jsonb,awaiting=false,pending_create=NULL,updated_at=clock_timestamp()
 WHERE connection_id=${connection.id}::uuid AND token=${pair.token}::uuid AND record_id=${pair.record_id}::uuid
 AND pending IS NULL`;
  if (changed !== 1) throw new Error('Conflict changed');
}

function mayReadDeleted(access: RecordRights, id: string) {
  return (['view', 'change', 'delete', 'automate'] as const).every(
    action =>
      access.can(action, id) &&
      access.schema.fields.every(({ key }) => access.can(action, id, key))
  );
}

export async function deletionAccess(
  tx: Transaction,
  rights: RecordRights,
  id: string
) {
  const access = await rightsForDeleted(tx, rights, id);
  if (access && mayReadDeleted(access, id)) return access;
  return;
}

// Filter the authorized subset before paging. A deletion marker carries
// no values, and every current role and ancestor restriction still applies.
export async function progress(
  tx: Transaction,
  rights: RecordRights,
  connection: Connection,
  page: { first: number; after?: string }
): Promise<ConnectionReply['result']> {
  if (!connection.consent.sync) return forbidden;
  const ids = rights.activeIds();
  const tombstones = new Set<string>();
  for (const [id, access] of await deletedRights(tx, rights, {
    connectionId: connection.id,
  }))
    if (withinService(access, connection, id) && mayReadDeleted(access, id))
      tombstones.add(id);
  const allowed = (id: string) =>
    withinService(rights, connection, id) &&
    rights.can('view', id) &&
    rights.can('automate', id);
  const hidden = [
    ...new Set([...rights.excluded('view'), ...rights.excluded('automate')]),
  ];
  const liveFilter = ids
    ? Prisma.sql`AND b.record_id IN (${uuidSet(ids.filter(allowed))})`
    : hidden.length
      ? Prisma.sql`AND b.record_id NOT IN (${uuidSet(hidden)})`
      : Prisma.empty;
  const rows = await tx.$queryRaw<
    (Omit<Binding, 'pending'> & {
      incoming?: Conflict['action'];
      current: string | null;
    })[]
  >`
  SELECT b.record_id,b.external_id,b.local_revision,b.remote_revision,b.removed,b.awaiting,b.pending_create,b.position,b.token,
   b.pending->>'action' AS incoming,r.revision AS current FROM extension_connection_bindings b
  LEFT JOIN extension_records r ON r.record_id=b.record_id AND r.workspace_id=${rights.identity.workspaceId}
    AND r.extension_id=${rights.identity.extensionId} AND r.type_id=${rights.schema.type}
  WHERE b.connection_id=${connection.id}::uuid AND b.enrollment_id=${connection.scope.enrollmentId}::uuid
   AND b.schema_version=${rights.schema.version}
   AND ((r.record_id IS NOT NULL ${liveFilter}) OR (r.record_id IS NULL AND b.record_id IN (${uuidSet([...tombstones])})))
    ${page.after ? Prisma.sql`AND b.record_id>${page.after}::uuid` : Prisma.empty}
  ORDER BY b.record_id LIMIT ${page.first + 1}`;
  if (
    rows.some(row =>
      row.current ? !allowed(row.record_id) : !tombstones.has(row.record_id)
    )
  )
    return forbidden;
  const items = rows.slice(0, page.first).map((row): ConnectionCheckpoint => ({
    record: row.record_id,
    externalId: row.external_id,
    token: row.token,
    revision: Number(row.remote_revision),
    state: row.incoming
      ? 'conflict'
      : row.awaiting || row.pending_create
        ? 'awaiting'
        : row.removed
          ? 'removed'
          : row.position > 0n && row.current === row.local_revision
            ? 'current'
            : 'changed',
    ...(row.incoming ? { incoming: row.incoming } : {}),
    ...(!row.current && !row.removed ? { deletedLocally: true as const } : {}),
  }));
  return {
    status: 'progress',
    id: connection.id,
    items,
    ...(rows.length > page.first
      ? { next: items[items.length - 1].record }
      : {}),
  };
}
