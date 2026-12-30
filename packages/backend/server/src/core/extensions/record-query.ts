import { createHash } from 'node:crypto';

import {
  expressionScope,
  pageOffset,
  queryFields,
  type QueryReply,
  type QueryRequest,
  type RecordQuery,
} from '@affine/realtime/record-query';
import { legacyQuotaReport } from '@affine/realtime/record-quota';
import { recordType, sameDefinition } from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import {
  forbidden,
  limit,
  type RecordRights,
  stale,
  version,
} from './permissions';
import type { Allocation } from './record-counters';
import {
  groupedPage,
  measures,
  overflows,
  type Stats,
} from './record-query-groups';
import {
  listRows,
  listScopes,
  rememberPosition,
  wholeType,
} from './record-query-index';
import { queryPlan } from './record-query-plan';
import { snapshots } from './record-query-snapshots';
import { charge, quotaOf, quotaReport } from './record-quota';
import { ScopeDirectory } from './record-scopes';
import { readRow, scopeOf, type Stored } from './record-store';

function ordering(sort: RecordQuery['sort']) {
  if (!sort) return Prisma.sql`record_id`;
  const dir = sort.dir === 'desc' ? Prisma.sql`DESC` : Prisma.sql`ASC`;
  return Prisma.sql`(fields->${sort.by}::text) ${dir} NULLS LAST,record_id`;
}

export async function queryRecords(
  tx: Transaction,
  req: QueryRequest,
  rights: RecordRights
): Promise<QueryReply['result']> {
  const { task } = req;
  const archive = task.action === 'export';
  const historical = task.action === 'as-of' ? task.spec : undefined;
  const query: RecordQuery =
    task.action === 'as-of'
      ? (task.spec.query ?? {})
      : task.action === 'quotas'
        ? {}
        : task.spec;
  const cache =
    task.action === 'cache'
      ? rights.enrollment.policy.offline?.find(
          rule => rule.type === rights.schema.type
        )
      : undefined;
  const selection = task.action === 'cache' ? task.persist : undefined;
  const approvedFields = selection?.fields ?? cache?.fields;
  // An approved subset must not reveal other fields through sorting,
  // projections, relation predicates or aggregate results.
  if (
    task.action === 'cache' &&
    (!cache ||
      (selection &&
        (!cache.persistent ||
          !selection.fields.every(key => cache.fields.includes(key)))) ||
      query.measure ||
      query.grouping ||
      query.groupBy ||
      query.after ||
      query.snapshot ||
      expressionScope(query.where).paths.length ||
      !queryFields(rights.schema, query)?.every(f =>
        approvedFields?.includes(f)
      ) ||
      !cache.fields.every(key => {
        const field = rights.schema.fields.find(f => f.key === key);
        return (
          field &&
          rights.schema.scope?.field !== key &&
          !['reference', 'attachment', 'choices'].includes(field.kind)
        );
      }))
  )
    return forbidden;
  const limits = quotaOf(rights);
  if (
    !archive &&
    ((query.first ?? 0) > limits.pageSize ||
      (query.groupFirst ?? 0) > limits.pageSize)
  )
    return limit;
  const flat =
    task.action === 'query' ? await listScopes(tx, rights, query) : undefined;
  const plan = queryPlan(
    query,
    rights,
    archive ? 'export' : historical ? 'history' : 'query',
    flat
  );
  if (!('where' in plan)) return plan;
  const { where, types } = plan;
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
  if (types.size > 1) {
    // All participating types must describe the approved release. Lock
    // them in the same order used by relationship writers and migrations.
    const all = await tx.$queryRaw<{ type_id: string; definition: unknown }[]>`
      SELECT type_id,definition FROM extension_record_types
      WHERE workspace_id=${req.workspaceId} AND extension_id=${req.extensionId}
        AND type_id IN (${Prisma.join([...types])}) ORDER BY type_id FOR SHARE`;
    if (
      all.length !== types.size ||
      all.some(row => {
        const stored = recordType.safeParse(row.definition);
        return (
          !stored.success ||
          !sameDefinition(stored.data, rights.related(row.type_id).schema)
        );
      })
    )
      return version;
  }
  const [info] = await tx.$queryRaw<
    { definition: unknown; total: number; stamp: string }[]
  >`SELECT definition,live_rows::int AS total,change_stamp AS stamp FROM extension_record_types WHERE ${scope} FOR SHARE`;
  if (!info) return { status: 'error', code: 'not_found' };
  const spec = recordType.safeParse(info.definition);
  if (!spec.success || !sameDefinition(spec.data, rights.schema))
    return version;
  if (task.action === 'quotas') {
    const report = await quotaReport(tx, rights);
    if (task.spec.capacity) return { status: 'quotas', report };
    const prior = legacyQuotaReport.safeParse(report);
    return prior.success ? { status: 'quotas', report: prior.data } : limit;
  }
  if (!(await charge(tx, rights.identity, 'queries', limits.queriesPerDay)))
    return limit;
  const started = performance.now();
  const prior = historical
    ? await snapshots(tx, rights, historical, where)
    : undefined;
  if (prior && prior.status !== 'ready') return prior;
  const source =
    prior && historical
      ? prior.source(historical.at)
      : Prisma.sql`extension_records WHERE ${where}`;
  const metric = query.measure
    ? Prisma.sql`(fields->>${query.measure}::text)::numeric`
    : Prisma.sql`NULL::numeric`;
  const stats = Prisma.sql`count(*)::int AS total, count(${metric})::int AS present,
    coalesce(sum(${metric}),0)::float8 AS sum, avg(${metric})::float8 AS average`;
  const whole = !historical && wholeType(rights, query);
  const [summary] = whole
    ? [
        {
          total: info.total,
          stamp: info.stamp,
          present: 0,
          sum: 0,
          average: null,
        },
      ]
    : await tx.$queryRaw<(Stats & { stamp: string | null })[]>`
    SELECT ${stats},encode(sha256(convert_to(string_agg(revision::text,'' ORDER BY record_id),'UTF8')),'hex') AS stamp
    FROM ${source}`;
  if ((query.grouping || historical) && overflows(summary)) return limit;
  const series = [];
  if (prior && historical?.series) {
    for (const at of historical.series) {
      const sample =
        at === historical.at
          ? summary
          : (
              await tx.$queryRaw<
                Stats[]
              >`SELECT ${stats} FROM ${prior.source(at)}`
            )[0];
      if (overflows(sample)) return limit;
      series.push({
        at,
        total: sample.total,
        ...(query.measure ? { measures: measures(sample) } : {}),
      });
    }
  }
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
        ...(query.where || query.grouping ? [query.where, query.grouping] : []),
        ...(historical ? [historical.at, series] : []),
        summary.stamp,
      ])
    )
    .digest('hex');
  const start = pageOffset(query, snapshot, summary.total);
  if (start === undefined) return stale;
  const buckets = query.grouping
    ? await groupedPage(
        tx,
        {
          ...query,
          groupFirst: query.groupFirst ?? Math.min(25, limits.pageSize),
        },
        query.grouping,
        snapshot,
        source,
        stats
      )
    : undefined;
  if (buckets?.status === 'error') return buckets;
  const groups = query.groupBy
    ? (
        await tx.$queryRaw<(Stats & { value: string | boolean | null })[]>`
     SELECT fields->${query.groupBy}::text AS value,${stats}
     FROM ${source} GROUP BY 1 ORDER BY 1 NULLS LAST LIMIT 66`
      ).map(row => ({
        key: row.value,
        count: row.total,
        ...(query.measure ? { measures: measures(row) } : {}),
      }))
    : undefined;
  if (groups && groups.length > 65) return limit;
  const rows = await tx.$queryRaw<
    (Stored & { counter_assignment?: Allocation | null })[]
  >(
    listRows(
      source,
      scope,
      ordering(query.sort),
      Math.min(query.first ?? 25, limits.pageSize),
      start,
      whole ? query.after : undefined,
      !!flat,
      !!flat && !query.sort && summary.total <= 1024
    )
  );
  if (flat) rights.access.scopes = ScopeDirectory.page(rights.schema, rows);
  const items = [];
  let bytes = 0;
  for (const row of rows) {
    const projected = rights.visible(
      readRow(row, spec.data),
      archive ? 'export' : historical ? 'history' : 'view'
    );
    if (projected.status !== 'ok') return forbidden;
    const {
      id,
      type,
      schemaVersion,
      version: revision,
      values,
    } = projected.record;
    const item = cache
      ? {
          id,
          type,
          schemaVersion,
          version: revision,
          values: Object.fromEntries(
            Object.entries(values).filter(([key]) =>
              approvedFields?.includes(key)
            )
          ),
        }
      : projected.record;
    bytes += Buffer.byteLength(JSON.stringify(item));
    if (items.length && bytes > 512 * 1024) break;
    items.push(item);
  }
  if (cache) {
    const validFor = Math.min(cache.seconds * 1000, rights.until - Date.now());
    if (validFor <= 0) return forbidden;
    return {
      status: 'cached',
      items,
      validFor,
      ...(selection ? { persistent: true as const } : {}),
    };
  }
  const end = start + items.length;
  const page = {
    items,
    total: summary.total,
    snapshot,
    ...(end < summary.total ? { next: snapshot + '.' + end } : {}),
    ...(query.measure ? { measures: measures(summary) } : {}),
    ...(groups ? { groups } : {}),
    ...(buckets ? { buckets } : {}),
  };
  if (whole && page.next && summary.total > 10000 && items.length) {
    rememberPosition(page.next, items[items.length - 1].id);
  }
  if (prior && historical) {
    if (performance.now() - started >= prior.expiresIn)
      return { status: 'gap', reason: 'expired' };
    if (Date.now() >= rights.until) return forbidden;
    return { status: 'snapshot', at: historical.at, page, series };
  }
  return { status: 'page', ...page };
}
