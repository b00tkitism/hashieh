import { createHash } from 'node:crypto';

import {
  pageOffset,
  queryFields,
  type QueryReply,
  type QueryRequest,
  type RecordQuery,
} from '@affine/realtime/record-query';
import {
  type RecordType,
  recordType,
  sameDefinition,
} from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import {
  forbidden,
  limit,
  type RecordRights,
  stale,
  version,
} from './permissions';
import { readRow, scopeOf, type Stored } from './record-store';

const invalid = { status: 'error', code: 'invalid' } as const;
type Stats = {
  total: number;
  present: number;
  sum: number;
  average: number | null;
};

function measures(row: Stats) {
  return {
    present: row.present,
    missing: row.total - row.present,
    sum: row.sum,
    average: row.average,
  };
}

function includesText(key: string, value: string) {
  return Prisma.sql`strpos(lower(fields->>${key}::text),lower(${value}::text))>0`;
}

// JSON containment uses the GIN index. Typed range comparisons use JSONB
// numbers or ISO calendar dates. Search strings are literal, never patterns.
function predicates(q: RecordQuery, schema: RecordType) {
  const parts: Prisma.Sql[] = [];
  for (const f of q.filters ?? []) {
    if (f.op === 'empty') {
      parts.push(Prisma.sql`(fields->${f.field}::text) IS NULL`);
    } else if (f.op === 'eq' || f.op === 'contains') {
      if (
        f.op === 'contains' &&
        schema.fields.find(s => s.key === f.field)?.kind !== 'choices'
      ) {
        parts.push(includesText(f.field, f.value));
      } else {
        const value = f.op === 'contains' ? [f.value] : f.value;
        parts.push(
          Prisma.sql`fields @> ${JSON.stringify({ [f.field]: value })}::jsonb`
        );
      }
    } else {
      const op = {
        lt: Prisma.sql`<`,
        lte: Prisma.sql`<=`,
        gt: Prisma.sql`>`,
        gte: Prisma.sql`>=`,
      }[f.op];
      parts.push(
        Prisma.sql`(fields->${f.field}::text) ${op} ${JSON.stringify(f.value)}::jsonb`
      );
    }
  }
  const search = q.search;
  if (search)
    parts.push(
      Prisma.sql`(${Prisma.join(
        search.fields.map(k => includesText(k, search.text)),
        ' OR '
      )})`
    );
  return parts;
}

function ordering(sort: RecordQuery['sort']) {
  if (!sort) return Prisma.sql`record_id`;
  const dir = sort.dir === 'desc' ? Prisma.sql`DESC` : Prisma.sql`ASC`;
  return Prisma.sql`(fields->${sort.by}::text) ${dir} NULLS LAST,record_id`;
}

function approvedFilters(
  q: RecordQuery,
  rights: RecordRights,
  archive: boolean
) {
  const keys = queryFields(rights.schema, q);
  if (!keys) return invalid;
  const denied = new Set(rights.excluded());
  if (archive) {
    // Full archives cannot silently drop fields, exceptions or rows.
    for (const action of ['view', 'export'] as const) {
      if (
        !rights.can(action) ||
        rights.excluded(action).length ||
        rights.schema.fields.some(
          f =>
            !rights.can(action, undefined, f.key) ||
            rights.excluded(action, f.key).length ||
            (f.targetType &&
              (!rights.related(f.targetType).can(action) ||
                rights.related(f.targetType).excluded(action).length))
        )
      )
        return forbidden;
    }
  }
  for (const key of keys) {
    if (!rights.can('view', undefined, key)) return forbidden;
    for (const id of rights.excluded('view', key)) denied.add(id);
  }
  const checks = predicates(q, rights.schema);
  for (const key of keys) {
    const type = rights.schema.fields.find(f => f.key === key)?.targetType;
    if (!type) continue;
    const target = rights.related(type);
    if (!target.can('view')) return forbidden;
    const hidden = target.excluded();
    if (hidden.length)
      checks.push(
        Prisma.sql`((fields->>${key}::text) IS NULL OR (fields->>${key}::text) NOT IN (${Prisma.join([...hidden])}))`
      );
  }
  if (denied.size)
    checks.push(
      Prisma.sql`record_id NOT IN (${Prisma.join([...denied].map(id => Prisma.sql`${id}::uuid`))})`
    );
  return checks;
}

export async function queryRecords(
  tx: Transaction,
  req: QueryRequest,
  rights: RecordRights
): Promise<QueryReply['result']> {
  const { task } = req;
  const archive = task.action === 'export';
  const query: RecordQuery = task.spec;
  const parts = approvedFilters(query, rights, archive);
  if (!Array.isArray(parts)) return parts;
  const scope = scopeOf(req);
  if (task.action === 'export') {
    // A build can drop a type while its records remain in storage.
    // Never call a partial export complete, or reveal the omitted names.
    const registered = rights.enrollment.definitions.map(spec => spec.type);
    if (
      task.types &&
      (task.types.length !== registered.length ||
        task.types.some(type => !registered.includes(type)))
    )
      return version;
    const missing = await tx.$queryRaw<
      { omitted: number }[]
    >`SELECT 1 AS omitted
      FROM extension_record_types
      WHERE workspace_id=${req.workspaceId} AND extension_id=${req.extensionId}
      AND type_id NOT IN (${Prisma.join(registered)}) LIMIT 1`;
    if (missing.length) return version;
  }
  // Writers and migrations lock the type first. This read lock prevents
  // counting one revision while returning rows from another.
  const [info] = await tx.$queryRaw<
    { definition: unknown }[]
  >`SELECT definition FROM extension_record_types WHERE ${scope} FOR SHARE`;
  if (!info) return { status: 'error', code: 'not_found' };
  const spec = recordType.safeParse(info.definition);
  if (!spec.success || !sameDefinition(spec.data, rights.schema))
    return version;
  const where = Prisma.join([scope, ...parts], ' AND ');
  const metric = query.measure
    ? Prisma.sql`(fields->>${query.measure}::text)::numeric`
    : Prisma.sql`NULL::numeric`;
  const stats = Prisma.sql`count(*)::int AS total, count(${metric})::int AS present,
    coalesce(sum(${metric}),0)::float8 AS sum, avg(${metric})::float8 AS average`;
  const [summary] = await tx.$queryRaw<(Stats & { stamp: string | null })[]>`
    SELECT ${stats},encode(sha256(convert_to(string_agg(revision::text,'' ORDER BY record_id),'UTF8')),'hex') AS stamp
    FROM extension_records WHERE ${where}`;
  // Only matched, readable rows contribute to this position. A write to a
  // hidden row cannot change a reader's next page or reveal activity.
  const snapshot = createHash('sha256')
    .update(
      JSON.stringify([
        rights.identity,
        rights.enrollment.policyVersion,
        String(rights.access.generation),
        rights.role,
        rights.until,
        req.type,
        req.version,
        task.action,
        query.filters,
        query.search,
        query.sort,
        query.groupBy,
        query.measure,
        summary.stamp,
      ])
    )
    .digest('hex');
  const start = pageOffset(query, snapshot, summary.total);
  if (start === undefined) return stale;
  const groups = query.groupBy
    ? (
        await tx.$queryRaw<(Stats & { value: string | boolean | null })[]>`
     SELECT fields->${query.groupBy}::text AS value,${stats}
     FROM extension_records WHERE ${where} GROUP BY 1 ORDER BY 1 NULLS LAST LIMIT 66`
      ).map(row => ({
        key: row.value,
        count: row.total,
        ...(query.measure ? { measures: measures(row) } : {}),
      }))
    : undefined;
  if (groups && groups.length > 65) return limit;
  const rows = await tx.$queryRaw<
    Stored[]
  >`SELECT record_id,revision,sequence,fields,created_by,updated_by,created_at,updated_at
    FROM extension_records WHERE ${where} ORDER BY ${ordering(query.sort)}
    LIMIT ${query.first ?? 25} OFFSET ${start}`;
  const items = [];
  let bytes = 0;
  for (const row of rows) {
    const projected = rights.visible(
      readRow(row, spec.data),
      archive ? 'export' : 'view'
    );
    if (projected.status !== 'ok') return forbidden;
    bytes += Buffer.byteLength(JSON.stringify(projected.record));
    if (items.length && bytes > 512 * 1024) break;
    items.push(projected.record);
  }
  const end = start + items.length;
  return {
    status: 'page',
    items,
    total: summary.total,
    snapshot,
    ...(end < summary.total ? { next: snapshot + '.' + end } : {}),
    ...(query.measure ? { measures: measures(summary) } : {}),
    ...(groups ? { groups } : {}),
  };
}
