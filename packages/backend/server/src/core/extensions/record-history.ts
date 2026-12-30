import { createHash } from 'node:crypto';

import type {
  HistoryReply,
  HistoryRequest,
  RecordEvent,
} from '@affine/realtime/record-history';
import {
  dataOfRecord,
  recordId,
  recordType,
  sameDefinition,
} from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import { forbidden, type RecordRights, version } from './permissions';
import { uuidSet } from './record-query-plan';
import { quotaOf } from './record-quota';
import { scopeOf } from './record-store';

const gap = { status: 'gap' } as const;

type Entry = {
  event_id: string;
  record_id: string;
  account_id: string;
  occurred_at: Date;
  prior: unknown;
  current_value: unknown;
  operation_id: string;
  origin_id: string | null;
  action: RecordEvent['action'];
};

function project(row: Entry, rights: RecordRights): RecordEvent {
  const { type, version } = rights.schema;
  const snapshot = (raw: unknown) => {
    if (raw === null) return null;
    const value = dataOfRecord.parse(raw);
    if (
      value.id !== row.record_id ||
      value.type !== type ||
      value.schemaVersion !== version
    )
      throw new Error('Invalid stored record event');
    const result = rights.visible(value, 'history');
    if (result.status !== 'ok') throw new Error('Inaccessible record event');
    return result.record;
  };
  return {
    eventId: row.event_id,
    operationId: row.operation_id,
    type,
    id: row.record_id,
    actor: row.account_id,
    at: row.occurred_at.getTime(),
    action: row.action,
    ...(row.origin_id ? { origin: row.origin_id } : {}),
    before: snapshot(row.prior),
    after: snapshot(row.current_value),
  };
}

// Never encode a global event number in a cursor. The scope check is for
// continuity, not authorization. Every page gets fresh source-side checks.
export async function readHistory(
  tx: Transaction,
  req: HistoryRequest,
  rights: RecordRights
): Promise<HistoryReply['result']> {
  const history = req.task.action === 'history';
  const {
    id,
    tail,
    after,
    first = 8,
  } = req.task.action === 'history' ? req.task.spec : {};
  if (!rights.can('view', id) || (history && !rights.can('history', id)))
    return forbidden;
  const scope = scopeOf(req);
  const [type] = await tx.$queryRaw<
    { definition: unknown; retention_floor: Date }[]
  >`SELECT definition, retention_floor FROM extension_record_types WHERE ${scope} FOR SHARE`;
  if (!type) return { status: 'error', code: 'not_found' };
  const stored = recordType.safeParse(type.definition);
  if (!stored.success || !sameDefinition(stored.data, rights.schema))
    return version;
  const now = Date.now(),
    cutoff = new Date(
      Math.max(
        type.retention_floor.getTime(),
        now - quotaOf(rights).historyDays * 86400000
      )
    );
  const excluded = [
    ...new Set([
      ...rights.excluded(),
      ...(history ? rights.excluded('history') : []),
    ]),
  ];
  // A deleted scoped row no longer has a trusted containment path. Apply
  // this to the head, cursor proof and page alike, before LIMIT.
  const active = rights.activeIds();
  const filter = Prisma.sql`${scope} AND schema_version=${req.version} AND occurred_at>=${cutoff}
   ${id ? Prisma.sql`AND record_id=${id}::uuid` : Prisma.empty}
   ${active ? Prisma.sql`AND record_id IN (${uuidSet(active)})` : Prisma.empty}
   ${excluded.length ? Prisma.sql`AND record_id NOT IN (${uuidSet(excluded)})` : Prisma.empty}`;
  const cursor = (marker: string) => {
    const key = JSON.stringify([
      req.protocol,
      req.workspaceId,
      req.extensionId,
      req.packageDigest,
      req.accountId,
      req.authority.enrollmentId,
      req.authority.policyVersion,
      String(rights.access.generation),
      rights.role,
      rights.until,
      req.type,
      req.version,
      id ?? null,
      marker,
    ]);
    return marker + '.' + createHash('sha256').update(key).digest('hex');
  };
  const validFor = Math.max(0, Math.min(300000, rights.until - now));
  if (!history) {
    // A cheap change detector for a live query. No historical contents,
    // row identifiers, timestamps or event IDs are returned for a view grant.
    const [last] = await tx.$queryRaw<
      { event_id: string }[]
    >`SELECT event_id FROM extension_record_events
     WHERE ${filter} ORDER BY position DESC LIMIT 1`;
    return {
      status: 'head',
      marker: cursor(last?.event_id ?? 'empty').split('.')[1],
      validFor,
    };
  }
  let position = 0n;
  if (after) {
    const marker = after.split('.')[0];
    if (cursor(marker) !== after) return gap;
    if (marker.startsWith('start')) {
      const time = Number(marker.slice(5));
      if (time < cutoff.getTime() || time > now + 300000) return gap;
    } else {
      if (!recordId.safeParse(marker).success) return gap;
      const [start] = await tx.$queryRaw<
        { position: bigint }[]
      >`SELECT position FROM extension_record_events
     WHERE ${filter} AND event_id=${marker}::uuid`;
      if (!start) return gap;
      position = start.position;
    }
  }
  if (tail) {
    const [last] = await tx.$queryRaw<
      { event_id: string }[]
    >`SELECT event_id FROM extension_record_events
     WHERE ${filter} ORDER BY position DESC LIMIT 1`;
    return {
      status: 'page',
      events: [],
      more: false,
      cursor: cursor(last?.event_id ?? 'start' + now),
      validFor,
    };
  }
  const page = await tx.$queryRaw<
    Entry[]
  >`SELECT event_id,operation_id,record_id,account_id,occurred_at,
   prior,current_value,origin_id,action FROM extension_record_events
   WHERE ${filter} AND position>${position} ORDER BY position LIMIT ${first + 1}`;
  const events: RecordEvent[] = [];
  let bytes = 0;
  for (const row of page) {
    if (events.length === first) break;
    const event = project(row, rights);
    bytes += Buffer.byteLength(JSON.stringify(event));
    if (bytes > 256 * 1024 && events.length) break;
    events.push(event);
  }
  const last = events.at(-1);
  return {
    status: 'page',
    events,
    more: page.length > events.length,
    cursor: last ? cursor(last.eventId) : (after ?? cursor('start' + now)),
    validFor,
  };
}
