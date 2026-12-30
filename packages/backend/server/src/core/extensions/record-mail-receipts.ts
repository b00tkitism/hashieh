import { Prisma, type PrismaClient } from '@prisma/client';

import { recordMailStatus } from '../mail/record-mail-policy';
import type { RecordTickets } from './record-tickets';

/** Correlated to extension_record_deliveries d. Retention uses this same
 * lookup to avoid expiring proven terminal outcomes during catch-up. */
export const terminalRecordMail = Prisma.sql`
  SELECT n.id AS ticket,m.status,m.last_error_code
  FROM extension_record_notices n
  JOIN mail_deliveries m ON m.dedupe_key='record-activity:' || n.id::text
    AND m.notification_id=n.id::text AND m.mail_name='RecordActivity'
    AND m.recipient_user_id=n.recipient_id AND m.actor_user_id=n.actor_id
  WHERE n.event_id=d.event_id AND n.recipient_id=d.target_id AND n.actor_id=d.actor_id
    AND n.route_id=d.route_id AND n.revision=d.revision AND n.record_id=d.record_id
    AND m.workspace_id=d.workspace_id
    AND m.status IN ('sent','failed','skipped','canceled')`;

/** Recover lost worker callbacks from the native ledger. No delivery can
 * originate here. A worker can stop after native enqueue and before marking
 * the extension attempt as queued. The receiver advances either live state
 * and its audit trail atomically, making overlapping sweeps harmless. */
export async function reconcileRecordMail(
  db: PrismaClient,
  tickets: RecordTickets
): Promise<number> {
  const rows = await db.$queryRaw<
    { ticket: string; status: string; last_error_code: string | null }[]
  >`
    SELECT receipt.*
    FROM extension_record_deliveries d
    CROSS JOIN LATERAL (${terminalRecordMail}) receipt
    WHERE d.channel='email' AND d.state IN ('queued','running')
    ORDER BY d.created_at,d.id LIMIT 32`;
  for (const row of rows) {
    const status = recordMailStatus(row.status, row.last_error_code);
    if (status) await tickets.emailResult(row.ticket, status);
  }
  return rows.length;
}
