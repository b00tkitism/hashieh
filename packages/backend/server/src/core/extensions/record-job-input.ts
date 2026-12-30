import {
  type JobCondition,
  type JobDraft,
  jobPredicates,
  type JobTrigger,
} from '@affine/realtime/record-jobs';
import {
  dataOfRecord,
  type RecordData,
  validateRecord,
} from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import type { RecordRights } from './permissions';
import { quotaOf } from './record-quota';
import { evidenceSince } from './record-retention';

export type Selected = Pick<RecordData, 'id' | 'version' | 'values'>;

export function compatibleInputs(rights: RecordRights, draft: JobDraft) {
  const { schema } = rights;
  for (const item of draft.condition ? jobPredicates(draft.condition) : []) {
    const field = schema.fields.find(f => f.key === item.field);
    if (!field || field.kind === 'attachment' || field.kind === 'reference')
      return false;
    if (
      item.value !== null &&
      validateRecord(schema, { [field.key]: item.value }).issues.some(
        issue => issue.code !== 'required'
      )
    )
      return false;
  }
  for (const step of draft.steps) {
    if (!('map' in step)) continue;
    for (const entry of step.map ?? []) {
      const from = schema.fields.find(f => f.key === entry.field);
      const to = schema.fields.find(f => f.key === entry.into);
      if (
        !from ||
        !to ||
        from.kind !== to.kind ||
        from.targetType !== to.targetType ||
        from.kind === 'attachment' ||
        from.options?.some(id => !to.options?.includes(id))
      )
        return false;
    }
  }
  return true;
}

export function matchesCondition(
  node: JobCondition,
  inputs: Map<number | 'event', Selected>
): boolean {
  if ('all' in node) return node.all.every(n => matchesCondition(n, inputs));
  if ('any' in node) return node.any.some(n => matchesCondition(n, inputs));
  if ('not' in node) return !matchesCondition(node.not, inputs);
  const row = inputs.get(node.from);
  if (!row) throw new Error('Missing declared condition input');
  const actual = row.values[node.field] ?? null,
    expected = node.value;
  if (node.test === 'eq' || node.test === 'ne') {
    const same = JSON.stringify(actual) === JSON.stringify(expected);
    return node.test === 'eq' ? same : !same;
  }
  if (typeof actual !== 'number' || typeof expected !== 'number') return false;
  switch (node.test) {
    case 'lt':
      return actual < expected;
    case 'gt':
      return actual > expected;
    case 'lte':
      return actual <= expected;
    case 'gte':
      return actual >= expected;
  }
}

// A notification, reference, or attachment must not grant access to data in
// another scope. Event snapshots expose only the explicitly reviewed fields.
export function mayReadEvent(
  rights: RecordRights,
  trigger: JobTrigger,
  id = trigger.record
) {
  return (['view', 'history', 'automate'] as const).every(
    action =>
      rights.can(action, id) &&
      trigger.fields.every(key => {
        const field = rights.schema.fields.find(f => f.key === key);
        return (
          field &&
          field.kind !== 'reference' &&
          field.kind !== 'attachment' &&
          rights.can(action, id, key)
        );
      })
  );
}

export type EventRow = {
  position: bigint;
  event_id: string;
  record_id: string;
  occurred_at: Date;
  prior: unknown;
  current_value: unknown;
  action: JobTrigger['actions'][number];
};

export function eventNamespace(rights: RecordRights) {
  const { workspaceId, extensionId } = rights.identity;
  return Prisma.sql`workspace_id=${workspaceId} AND extension_id=${extensionId}
   AND type_id=${rights.schema.type} AND schema_version=${rights.schema.version}`;
}

export async function eventHead(tx: Transaction, rights: RecordRights) {
  const [row] = await tx.$queryRaw<
    { position: bigint }[]
  >`SELECT coalesce(max(position),0) AS position
    FROM extension_record_events WHERE ${eventNamespace(rights)}`;
  return row.position;
}

export function eventValues(
  rights: RecordRights,
  trigger: JobTrigger,
  row: EventRow
): Selected | undefined {
  const id = row.record_id;
  if (
    (trigger.record && trigger.record !== id) ||
    !trigger.actions.includes(row.action) ||
    !mayReadEvent(rights, trigger, id)
  )
    return;
  const snapshot = (raw: unknown) => {
    const parsed = dataOfRecord.safeParse(raw);
    if (
      !parsed.success ||
      parsed.data.id !== id ||
      parsed.data.type !== rights.schema.type ||
      parsed.data.schemaVersion !== rights.schema.version
    )
      return;
    const visible = rights.visible(parsed.data, 'history');
    if (visible.status !== 'ok') return;
    const values: RecordData['values'] = {};
    for (const key of trigger.fields) {
      const value = visible.record.values[key];
      if (value !== undefined) values[key] = value;
    }
    return { id, version: parsed.data.version, values };
  };
  if (row.action === 'delete') return snapshot(row.prior);
  const after = snapshot(row.current_value);
  if (!after || row.action === 'create') return after;
  const before = snapshot(row.prior);
  if (before && JSON.stringify(before.values) !== JSON.stringify(after.values))
    return after;
  return;
}

export async function loadEvent(
  tx: Transaction,
  rights: RecordRights,
  trigger: JobTrigger,
  eventId: string
) {
  const [row] = await tx.$queryRaw<
    EventRow[]
  >`SELECT position,event_id,record_id,occurred_at,action,prior,current_value
    FROM extension_record_events WHERE ${eventNamespace(rights)}
      AND event_id=${eventId}::uuid AND triggered=${!!trigger.chainOnly}
      AND occurred_at>=${evidenceSince(rights, quotaOf(rights).historyDays)} FOR SHARE`;
  return row ? eventValues(rights, trigger, row) : undefined;
}
