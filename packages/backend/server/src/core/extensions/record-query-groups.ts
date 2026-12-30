import {
  groupOffset,
  type RecordDimension,
  type RecordGroupPage,
  type RecordQuery,
} from '@affine/realtime/record-query';
import { quotaMax } from '@affine/realtime/record-quota';
import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import { limit, stale } from './permissions';

export type Stats = {
  total: number;
  present: number;
  sum: number;
  average: number | null;
};

export function measures(row: Stats) {
  return {
    present: row.present,
    missing: row.total - row.present,
    sum: row.sum,
    average: row.average,
  };
}

export function overflows(row: Stats) {
  return (
    Math.abs(row.sum) > Number.MAX_SAFE_INTEGER ||
    !Number.isFinite(row.sum) ||
    (row.average !== null && !Number.isFinite(row.average))
  );
}

function dimension(d: RecordDimension) {
  if ('field' in d && !d.bucket) return Prisma.sql`fields->${d.field}::text`;
  const instant =
    'field' in d
      ? Prisma.sql`(fields->>${d.field}::text)::date::timestamp`
      : Prisma.sql`(${d.clock === 'createdAt' ? Prisma.sql`created_at` : Prisma.sql`updated_at`} AT TIME ZONE ${d.zone ?? 'UTC'})`;
  return Prisma.sql`to_char(date_trunc(${d.bucket},${instant}),'YYYY-MM-DD')`;
}

type Group = Stats &
  Pick<RecordGroupPage['items'][number], 'path' | 'parents'> & {
    buckets: number;
    overflow: boolean;
  };
const columns = [Prisma.sql`k1`, Prisma.sql`k2`, Prisma.sql`k3`];
const positions = [Prisma.sql`1`, Prisma.sql`2`, Prisma.sql`3`];

export async function groupedPage(
  tx: Transaction,
  query: RecordQuery,
  dimensions: RecordDimension[],
  snapshot: string,
  rows: Prisma.Sql,
  stats: Prisma.Sql
) {
  const offset = groupOffset(query.groupAfter, snapshot, quotaMax.rows + 1);
  if (offset === undefined) return stale;
  const zones = [
    ...new Set(
      dimensions.flatMap(d =>
        'clock' in d && d.zone && d.zone !== 'UTC' ? [d.zone] : []
      )
    ),
  ];
  if (zones.length) {
    // Bind zone names to the server's actual IANA database. Never fall
    // through to PostgreSQL's permissive fixed-offset grammar.
    const valid = await tx.$queryRaw<
      { name: string }[]
    >`SELECT name FROM pg_timezone_names
      WHERE name IN (${Prisma.join(zones)})`;
    if (valid.length !== zones.length)
      return { status: 'error', code: 'invalid' } as const;
  }
  const keys = columns.slice(0, dimensions.length);
  const fields = dimensions.map(
    (d, i) => Prisma.sql`${dimension(d)} AS ${keys[i]}`
  );
  const parents = keys
    .slice(1)
    .map(
      (_, i) =>
        Prisma.sql`sum(total) OVER (PARTITION BY ${Prisma.join(keys.slice(0, i + 1))})`
    );
  const order = keys.map(key => Prisma.sql`${key} ASC NULLS LAST`);
  const found = await tx.$queryRaw<Group[]>`
    WITH leaves AS (
      SELECT ${Prisma.join(fields)},${stats}
      FROM ${rows}
      GROUP BY ${Prisma.join(positions.slice(0, keys.length))}
    )
    SELECT total,present,sum,average,
      jsonb_build_array(${Prisma.join(keys)}) AS path,
      jsonb_build_array(${parents.length ? Prisma.join(parents) : Prisma.empty}) AS parents,
      count(*) OVER ()::int AS buckets,
      bool_or(abs(sum)>9007199254740991) OVER () AS overflow
    FROM leaves ORDER BY ${Prisma.join(order)}
    LIMIT ${query.groupFirst ?? 25} OFFSET ${offset}`;
  if (offset && !found.length) return stale;
  if (found.some(group => group.overflow || overflows(group))) return limit;
  const total = found[0]?.buckets ?? 0;
  const end = offset + found.length;
  const items = found.map(row => ({
    path: row.path,
    parents: row.parents,
    count: row.total,
    ...(query.measure ? { measures: measures(row) } : {}),
  }));
  return {
    total,
    items,
    ...(end < total ? { next: 'g' + snapshot + '.' + end } : {}),
  };
}
