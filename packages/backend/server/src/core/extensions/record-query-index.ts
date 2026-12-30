import {
  expressionScope,
  queryFields,
  type RecordQuery,
} from '@affine/realtime/record-query';
import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import type { RecordRights } from './permissions';
import { ScopeDirectory } from './record-scopes';

// Direct lists can select flat membership before counting or paging. Never
// build a partial directory for an inherited path, a reference or an exception.
export async function listScopes(
  tx: Transaction,
  rights: RecordRights,
  query: RecordQuery
) {
  const { access, enrollment, schema } = rights;
  if (access.scopes || !enrollment.definitions.some(d => d.scope)) return;
  if (
    !schema.fields.some(f => f.targetType) &&
    !expressionScope(query.where).paths.length
  ) {
    if (!schema.scope) return;
    const fields = queryFields(schema, query);
    const keys = fields && rights.readableScopes(fields);
    if (keys) {
      if (!keys.length) return Prisma.sql`false`;
      const field = schema.scope.field;
      // Use the existing JSON containment index for selective scopes. Keep
      // planning cost bounded even for an administrator in hundreds of them.
      return keys.length <= 8
        ? Prisma.join(
            keys.map(
              key =>
                Prisma.sql`fields @> ${JSON.stringify({ [field]: key })}::jsonb`
            ),
            ' OR '
          )
        : Prisma.sql`fields->>${field}::text IN (${Prisma.join(keys)})`;
    }
  }
  access.scopes = await ScopeDirectory.load(tx, rights.identity, enrollment);
  return;
}

// A complete, unfiltered type has an exact count and revision already held
// under the read lock. A hidden or nonmatching edit must never invalidate a
// reader's cursor, so all other queries keep their result-specific digest.
export function wholeType(rights: RecordRights, query: RecordQuery) {
  return (
    !rights.schema.scope &&
    !query.where &&
    !query.filters?.length &&
    !query.search &&
    !query.sort &&
    !query.measure &&
    !query.groupBy &&
    !query.grouping &&
    !rights.excluded().length
  );
}

// An offset stays portable across API processes. Remember only recent UUID
// boundaries for unchanged whole-type pages. Misses use the exact same
// selection with OFFSET. No rows, rights or grants are cached.
const positions = new Map<string, string>();
export function rememberPosition(cursor: string, lastId: string) {
  if (positions.size >= 2048) {
    const first = positions.keys().next();
    if (!first.done) positions.delete(first.value);
  }
  positions.set(cursor, lastId);
}

export function listRows(
  source: Prisma.Sql,
  scope: Prisma.Sql,
  ordering: Prisma.Sql,
  size: number,
  offset: number,
  cursor: string | undefined,
  flat: boolean,
  sparse: boolean
) {
  const columns = Prisma.sql`record_id,revision,sequence,fields,created_by,updated_by,created_at,updated_at
    ${flat ? Prisma.sql`,counter_assignment` : Prisma.empty}`;
  if (sparse) {
    // When only a handful of rows matched, ORDER BY with LIMIT can cause
    // PostgreSQL to walk the entire primary index before finding one of them.
    return Prisma.sql`WITH visible AS MATERIALIZED (SELECT record_id FROM ${source}),
      selected AS (SELECT record_id FROM visible ORDER BY record_id LIMIT ${size} OFFSET ${offset})
      SELECT ${columns} FROM selected JOIN extension_records USING (record_id)
      WHERE ${scope} ORDER BY record_id`;
  }
  const last = cursor && positions.get(cursor);
  const seek = last ? Prisma.sql`AND record_id>${last}::uuid` : Prisma.empty;
  return Prisma.sql`SELECT ${columns} FROM ${source} ${seek}
    ORDER BY ${ordering} LIMIT ${size} OFFSET ${last ? 0 : offset}`;
}
