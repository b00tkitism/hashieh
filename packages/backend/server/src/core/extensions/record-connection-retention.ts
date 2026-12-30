import type { PrismaClient } from '@prisma/client';

/** The monotonically increasing position remains on the connection even
 * after the signed event ID is too old to accept and its receipt retires. */
export async function purgeIncomingEvents(db: PrismaClient) {
  await db.$executeRaw`DELETE FROM extension_incoming_events
    WHERE (connection_id,sequence) IN (
      SELECT connection_id,sequence FROM extension_incoming_events
      WHERE received_at<now() - 31 * interval '24 hours'
      ORDER BY received_at LIMIT 512 FOR UPDATE SKIP LOCKED
    )`;
  // A retired profile occupies a slot until its revocation audit expires.
  // Never cascade-delete newer audit rows or outstanding event receipts.
  await db.$executeRaw`DELETE FROM extension_record_connections
    WHERE connection_id IN (
      SELECT c.connection_id FROM extension_connection_audit a
      JOIN extension_record_connections c USING(connection_id,revision)
      WHERE a.action='revoke' AND c.state='revoked'
        AND a.occurred_at<now() - 90 * interval '24 hours'
        AND c.updated_at<now() - 90 * interval '24 hours'
        AND NOT EXISTS (SELECT 1 FROM extension_incoming_events i
          WHERE i.connection_id=c.connection_id)
        AND NOT EXISTS (SELECT 1 FROM extension_connection_audit prior
          WHERE prior.connection_id=c.connection_id AND prior.revision<>c.revision)
      ORDER BY a.occurred_at LIMIT 32 FOR UPDATE OF c SKIP LOCKED
    )`;
  await db.$executeRaw`DELETE FROM extension_connection_audit
    WHERE (connection_id,revision) IN (
      SELECT connection_id,revision FROM extension_connection_audit
      WHERE occurred_at<now() - 90 * interval '24 hours'
        AND NOT EXISTS (SELECT 1 FROM extension_record_connections c
          WHERE c.connection_id=extension_connection_audit.connection_id
            AND c.revision=extension_connection_audit.revision AND c.state='revoked')
      ORDER BY occurred_at LIMIT 256 FOR UPDATE SKIP LOCKED
    )`;
}
