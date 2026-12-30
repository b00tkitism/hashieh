import { attachmentField } from '@affine/realtime/record-files';
import { validateRecord } from '@affine/realtime/records';

import type { Transaction } from './authority';
import type { RecordRights } from './permissions';
import type { ExtensionRecords } from './records';

// Signal that previously staged writes must roll back, including events,
// effects, receipts and the in-memory scope snapshot. The worker retires the
// still-held claim only after the outer transaction has been discarded.
export class JobAccessLost extends Error {}

export function canRead(
  rights: RecordRights,
  id: string | undefined,
  keys: string[]
) {
  return (
    rights.can('view', id) &&
    rights.can('automate', id) &&
    keys.every(
      key =>
        !attachmentField(rights.schema, key) &&
        rights.can('view', id, key) &&
        rights.can('automate', id, key)
    )
  );
}

// A new UUID has no scope. A move has two. Check the original row and use
// the complete proposed scope for both the write and its approved effects.
export async function writeAccess(
  tx: Transaction,
  rights: RecordRights,
  records: ExtensionRecords,
  id: string,
  create: boolean,
  values: Record<string, unknown>
) {
  const keys = Object.keys(values);
  if (!rights.writable(create ? 'create' : 'change', id, keys)) return;
  if (!create && !canRead(rights, id, keys)) return;
  const { scope, hierarchy } = rights.schema;
  if (!scope) return canRead(rights, id, keys) ? rights : undefined;
  // A projected get can omit placement fields. An unrelated update keeps
  // the placement in the locked directory, including hidden ancestors.
  if (
    !create &&
    !Object.hasOwn(values, scope.field) &&
    !(scope.inherit && hierarchy && Object.hasOwn(values, hierarchy.parent))
  )
    return rights;
  const before = create
    ? undefined
    : await records.readAuthorized(tx, rights, id);
  if (before && before.status !== 'ok') return;
  const proposed = validateRecord(rights.schema, values, before?.record.values);
  const next = rights.proposed({ id, values: proposed.values });
  if (
    next &&
    canRead(next, id, keys) &&
    next.writable(create ? 'create' : 'change', id, keys)
  )
    return next;
  return;
}
