import { createHash } from 'node:crypto';

import {
  migrationLimit,
  migrationRename,
} from '@affine/realtime/record-migration';
import type { RecordSnapshotRequest } from '@affine/realtime/record-query';
import type { RecordType } from '@affine/realtime/records';
import { Prisma } from '@prisma/client';
import { z } from 'zod';

import type { Transaction } from './authority';
import type { RecordRights } from './permissions';
import { uuidSet } from './record-query-plan';
import { quotaOf } from './record-quota';
import { scopeOf } from './record-store';

const renames = z.array(migrationRename).max(32);
type Ledger = {
  from_version: number;
  to_version: number;
  from_schema: string;
  to_schema: string;
  renames: unknown;
};

// Migrations can rename fields and add independent, optional fields. The
// previous schemas keep the same types and read restrictions. Resolve all
// keys in today's vocabulary without modifying old event documents.
function projections(current: RecordType, ledger: Ledger[]) {
  let version = current.version;
  let hash = createHash('sha256').update(JSON.stringify(current)).digest('hex');
  let mapping = Object.fromEntries(current.fields.map(f => [f.key, f.key]));
  const known = new Map<number, string>();
  const output: Record<number, Record<string, string>> = {};
  for (const step of ledger) {
    if (step.to_version !== version || step.to_schema !== hash) return;
    if (known.has(version) && known.get(version) !== hash) return;
    known.set(version, hash);
    output[version] ??= mapping;
    const parsed = renames.safeParse(step.renames);
    if (!parsed.success) return;
    const earlier = { ...mapping };
    for (const pair of parsed.data) {
      if (!mapping[pair.to]) return;
      delete earlier[pair.to];
      earlier[pair.from] = mapping[pair.to];
    }
    version = step.from_version;
    hash = step.from_schema;
    mapping = earlier;
  }
  if (known.has(version) && known.get(version) !== hash) return;
  output[version] ??= mapping;
  return output;
}

const missing = { status: 'gap', reason: 'missing' } as const;
const schemaGap = { status: 'gap', reason: 'schema' } as const;

export async function snapshots(
  tx: Transaction,
  rights: RecordRights,
  request: RecordSnapshotRequest,
  where: Prisma.Sql
) {
  const { workspaceId, extensionId } = rights.identity;
  const type = rights.schema.type;
  const scope = scopeOf({ workspaceId, extensionId, type });
  const oldest = request.series?.[0] ?? request.at;
  const historyMs = quotaOf(rights).historyDays * 86400000;
  const [coverage] = await tx.$queryRaw<{ history_since: Date; now: Date }[]>`
    SELECT greatest(history_since,retention_floor) AS history_since,clock_timestamp() AS now FROM extension_record_types WHERE ${scope}`;
  if (!coverage) return missing;
  if (request.at > coverage.now.getTime())
    return { status: 'error', code: 'invalid' } as const;
  if (oldest < coverage.now.getTime() - historyMs)
    return { status: 'gap', reason: 'expired' } as const;
  if (oldest < coverage.history_since.getTime()) return missing;

  const ledger = await tx.$queryRaw<Ledger[]>`
    SELECT from_version,to_version,from_schema,to_schema,renames FROM extension_record_migrations
    WHERE ${scope} AND finished_at IS NOT NULL ORDER BY id DESC LIMIT ${migrationLimit + 1}`;
  if (ledger.length > migrationLimit) return schemaGap;
  const names = projections(rights.schema, ledger);
  if (!names) return schemaGap;
  const map = JSON.stringify(names);
  const scopeIds = rights.activeIds();
  const denied = [
    ...new Set([...rights.excluded(), ...rights.excluded('history')]),
  ];
  const visible = Prisma.sql`${scope}
    ${scopeIds ? Prisma.sql`AND record_id IN (${uuidSet(scopeIds)})` : Prisma.empty}
    ${denied.length ? Prisma.sql`AND record_id NOT IN (${uuidSet(denied)})` : Prisma.empty}`;
  // Pick the last event time in the operation, including other types.
  // Include audit receipts even if the last event was removed or hidden.
  // This keeps sibling writes in one commit on the same side of each cut.
  const subsequent = (
    at: number
  ) => Prisma.sql`SELECT operation_id FROM extension_record_events
    WHERE workspace_id=${workspaceId} AND extension_id=${extensionId} AND occurred_at>${new Date(at)}
    UNION
    SELECT operation_id FROM extension_record_audit
    WHERE workspace_id=${workspaceId} AND extension_id=${extensionId} AND occurred_at>${new Date(at)}`;
  // The audit index survives journal retention. Check both directions
  // before returning any result, including a page with no matches.
  const gap = await tx.$queryRaw<{ bad: number }[]>`
    WITH affected AS MATERIALIZED (${subsequent(oldest)}),
      proof AS (
        SELECT event_id,record_id,action,occurred_at,operation_id FROM extension_record_audit
        WHERE ${visible} AND (occurred_at>${new Date(oldest)} OR operation_id IN (SELECT operation_id FROM affected))
      ), retained AS (
        SELECT event_id,record_id,action,occurred_at,operation_id,schema_version,prior
        FROM extension_record_events WHERE ${visible} AND operation_id IN (SELECT operation_id FROM affected)
      )
    SELECT 1 AS bad FROM proof FULL JOIN retained USING (event_id)
    WHERE proof.record_id IS DISTINCT FROM retained.record_id
      OR proof.operation_id IS DISTINCT FROM retained.operation_id
      OR proof.occurred_at IS DISTINCT FROM retained.occurred_at
      OR proof.action IS DISTINCT FROM retained.action
      OR NOT (${map}::jsonb ? retained.schema_version::text)
      OR (retained.action='create')<>(retained.prior IS NULL)
      OR (retained.prior IS NOT NULL AND (
           retained.prior->>'schemaVersion' IS DISTINCT FROM retained.schema_version::text
           OR retained.prior->>'id' IS DISTINCT FROM retained.record_id::text
           OR retained.prior->>'type' IS DISTINCT FROM ${type}
           OR jsonb_typeof(retained.prior->'values') IS DISTINCT FROM 'object'
           OR EXISTS (SELECT 1 FROM jsonb_object_keys(retained.prior->'values') AS keys(key)
              WHERE NOT ((${map}::jsonb->(retained.schema_version::text)) ? keys.key))
         ))
    LIMIT 1`;
  if (gap.length) return missing;

  // A record untouched after the cut has its original values in the live
  // table. Otherwise take the pre-image of its first subsequent operation.
  // This includes later deletions, skips later creations, and still works
  // if an ID has been recreated. Do not fetch entire rows in the client.
  function source(at: number) {
    return Prisma.sql`(
      WITH first_event AS MATERIALIZED (
        SELECT DISTINCT ON (record_id) record_id,event_id
        FROM extension_record_events
        WHERE ${visible} AND operation_id IN (${subsequent(at)})
        ORDER BY record_id,position
      )
      SELECT workspace_id,extension_id,type_id,record_id,revision,sequence,fields,
             created_by,updated_by,created_at,updated_at
      FROM extension_records WHERE ${visible}
        AND record_id NOT IN (SELECT record_id FROM first_event)
      UNION ALL
      SELECT workspace_id,extension_id,type_id,e.record_id,(prior->>'version')::uuid,
        (prior->>'sequence')::bigint,
        coalesce((SELECT jsonb_object_agg(
          (${map}::jsonb->(schema_version::text))->>cell.key,cell.value)
          FROM jsonb_each(prior->'values') AS cell(key,value)),'{}'::jsonb),
        prior->>'createdBy',prior->>'updatedBy',
        to_timestamp((prior->>'createdAt')::double precision/1000),
        to_timestamp((prior->>'updatedAt')::double precision/1000)
      FROM extension_record_events e JOIN first_event USING (event_id)
      WHERE prior IS NOT NULL
    ) AS historical_rows WHERE ${where}`;
  }
  return {
    status: 'ready' as const,
    source,
    expiresIn: oldest + historyMs - coverage.now.getTime(),
  };
}
