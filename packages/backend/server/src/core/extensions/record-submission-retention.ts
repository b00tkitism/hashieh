import type { PrismaClient } from '@prisma/client';

/** Expired endpoints reject writes immediately. Delete configuration and
 * the associated opaque receipts in small batches, including after downtime. */
export async function purgeExpiredSubmissions(db: PrismaClient) {
  return db.$executeRaw`
   DELETE FROM extension_submission_endpoints WHERE endpoint_id IN (
     SELECT endpoint_id FROM extension_submission_endpoints
     WHERE expires_at<=clock_timestamp()
     ORDER BY expires_at,endpoint_id LIMIT 32 FOR UPDATE SKIP LOCKED
   )`;
}
