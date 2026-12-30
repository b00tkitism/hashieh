import {
  type RecipientSelectors,
  recipientSelectors,
} from '@affine/realtime/record-delivery';
import type { RecordData } from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import type { RecordRights } from './permissions';
import { uuidSet } from './record-query-plan';

function textField(rights: RecordRights, field: string, id?: string) {
  return (
    rights.schema.fields.some(f => f.key === field && f.kind === 'text') &&
    rights.can('view', id, field)
  );
}

// Bind only the native subscriber. A text value can match that account
// but cannot identify an arbitrary destination or enroll another member.
export function maySelect(
  rights: RecordRights,
  selectors: RecipientSelectors,
  record?: string
) {
  return selectors.every(s => {
    if (s.kind === 'member') return textField(rights, s.field, record);
    if (s.kind === 'role') return rights.can('view', record, undefined, s.role);
    return s.records.every(id => rights.can('view', id));
  });
}

export function receives(
  raw: unknown,
  rights: RecordRights,
  actor: RecordRights,
  snapshot: RecordData,
  live: RecordData
) {
  if (raw == null) return true;
  const parsed = recipientSelectors.safeParse(raw);
  if (!parsed.success || snapshot.id !== live.id) return false;
  const id = live.id;
  return parsed.data.some(s => {
    if (s.kind === 'role') return rights.can('view', id, undefined, s.role);
    if (s.kind === 'subscription') return s.records.includes(id);
    return (
      textField(rights, s.field, id) &&
      textField(actor, s.field, id) &&
      actor.can('notify', id, s.field) &&
      snapshot.values[s.field] === rights.identity.accountId &&
      live.values[s.field] === rights.identity.accountId
    );
  });
}

// Apply to the live record alias r before LIMIT, counts or deep-link open.
// Dynamic field ownership and exact per-scope roles can change after issue.
export function recipientFilter(rights: RecordRights, raw: unknown) {
  if (raw == null) return Prisma.empty;
  const parsed = recipientSelectors.safeParse(raw);
  if (!parsed.success) return Prisma.sql`AND FALSE`;
  const scoped = rights.activeIds();
  const exceptions = rights.enrollment.policy.restrictions.flatMap(rule =>
    rule.type === rights.schema.type && rule.record ? [rule.record] : []
  );
  function allowed(field?: string, role?: string) {
    const access = (id?: string) => rights.can('view', id, field, role);
    if (scoped)
      return Prisma.sql`r.record_id IN (${uuidSet(scoped.filter(access))})`;
    if (!access()) return Prisma.sql`FALSE`;
    const hidden = exceptions.filter(id => !access(id));
    return hidden.length
      ? Prisma.sql`r.record_id NOT IN (${uuidSet(hidden)})`
      : Prisma.sql`TRUE`;
  }
  const filters = parsed.data.map(s => {
    if (s.kind === 'role') return allowed(undefined, s.role);
    if (s.kind === 'subscription')
      return Prisma.sql`r.record_id IN (${uuidSet(s.records)})`;
    return textField(rights, s.field)
      ? Prisma.sql`(${allowed(s.field)} AND r.fields->>${s.field}::text=${rights.identity.accountId})`
      : Prisma.sql`FALSE`;
  });
  return Prisma.sql`AND (${Prisma.join(filters, ' OR ')})`;
}
