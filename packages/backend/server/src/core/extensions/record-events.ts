import { randomUUID } from 'node:crypto';

import { standardQuota } from '@affine/realtime/record-quota';
import type { RecordData } from '@affine/realtime/records';

import type { Transaction } from './authority';
import type { RecordRights } from './permissions';
import { ceiling, quotaOf } from './record-quota';
import { retireEvidence } from './record-retention';
import type { DeferConstraints } from './record-transaction-constraints';

export type Operation = {
  id: string;
  origin?: string;
  defer?: DeferConstraints;
};

export async function recordChange(
  tx: Transaction,
  rights: RecordRights,
  before: RecordData | undefined,
  after: RecordData | undefined,
  operation: Operation = { id: randomUUID() }
) {
  const row = after ?? before;
  if (!row || row.type !== rights.schema.type)
    throw new Error('Missing change target');
  const { workspaceId: w, extensionId: e, accountId: a } = rights.identity;
  const event = randomUUID();
  const action = !before ? 'create' : !after ? 'delete' : 'update';
  const at = new Date();
  // No worker, Redis message or push is published before this commits.
  // Counters from aborted previews are deliberately never sent to readers.
  await tx.$executeRaw`INSERT INTO extension_record_events
    (event_id,workspace_id,extension_id,type_id,record_id,schema_version,operation_id,
    account_id,origin_id,action,occurred_at,prior,current_value)
    VALUES(${event}::uuid,${w},${e},${row.type},${row.id}::uuid,${row.schemaVersion},${operation.id}::uuid,
    ${a},${operation.origin ?? null}::uuid,${action},${at},${before ? JSON.stringify(before) : null}::jsonb,
    ${after ? JSON.stringify(after) : null}::jsonb)`;
  await tx.$executeRaw`INSERT INTO extension_record_audit
    (workspace_id,extension_id,account_id,type_id,record_id,operation_id,event_id,action,policy_version,revision,occurred_at)
    VALUES(${w},${e},${a},${row.type},${row.id}::uuid,${operation.id}::uuid,${event}::uuid,${action},
      ${rights.enrollment.policyVersion}::uuid,${row.version}::uuid,${at})`;
  await tx.$executeRaw`INSERT INTO extension_change_outbox(event_id) VALUES(${event}::uuid)`;
  await tx.$executeRaw`INSERT INTO extension_record_event_days (workspace_id,extension_id,day,writes)
      VALUES(${w},${e},(clock_timestamp() AT TIME ZONE 'UTC')::date,1)
      ON CONFLICT (workspace_id,extension_id,day) DO UPDATE SET writes=extension_record_event_days.writes+1`;
  return event;
}

// The enrollment row serializes all writers for this namespace. Check the
// budget before mutating, then charge only committed changes in recordChange.
export async function eventCapacity(tx: Transaction, rights: RecordRights) {
  const { workspaceId: w, extensionId: e } = rights.identity;
  const [usage] = await tx.$queryRaw<
    { allowed: boolean }[]
  >`SELECT COALESCE(sum(writes),0)<${quotaOf(rights).writes} AS allowed
  FROM extension_record_event_days WHERE workspace_id=${w} AND extension_id=${e}
   AND day >= (statement_timestamp() AT TIME ZONE 'UTC')::date-30`;
  return usage?.allowed === true;
}

// A failed worker cannot extend the read horizon. Drain in small chunks so a
// large backlog does not hold a table lock. Delivery attempts have a shorter
// lifetime than the history they refer to.
export async function expireRecordHistory(tx: Transaction) {
  const events = await retireEvidence(tx, ceiling, standardQuota.historyDays);
  const audit =
    await tx.$executeRaw`DELETE FROM extension_record_audit WHERE event_id IN (
   SELECT event_id FROM extension_record_audit WHERE occurred_at<now() - 90 * interval '24 hours'
   ORDER BY occurred_at LIMIT 512 FOR UPDATE SKIP LOCKED)`;
  const receipts =
    await tx.$executeRaw`DELETE FROM extension_record_receipts WHERE operation_id IN (
   SELECT operation_id FROM extension_record_receipts WHERE recorded_at<now() - 31 * interval '24 hours'
   ORDER BY recorded_at LIMIT 256 FOR UPDATE SKIP LOCKED)`;
  await tx.$executeRaw`DELETE FROM extension_record_event_days WHERE (workspace_id,extension_id,day) IN (
   SELECT workspace_id,extension_id,day FROM extension_record_event_days
   WHERE day < (now() AT TIME ZONE 'UTC')::date-30 ORDER BY day LIMIT 512 FOR UPDATE SKIP LOCKED)`;
  await tx.$executeRaw`DELETE FROM extension_record_files WHERE (workspace_id,extension_id,type_id,file_id) IN (
    SELECT workspace_id,extension_id,type_id,file_id FROM extension_record_files WHERE expires_at<=now()
    ORDER BY expires_at LIMIT 64 FOR UPDATE SKIP LOCKED)`;
  return { events, audit, receipts };
}
