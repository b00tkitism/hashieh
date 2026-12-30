import type { PrismaClient } from '@prisma/client';

/** Expired endpoints reject writes immediately. Delete configuration and
 * the associated opaque receipts in small batches, including after downtime. */
export async function purgeExpiredSubmissions(db: PrismaClient) {
  await db.$executeRaw`DELETE FROM extension_submission_receipts WHERE (endpoint_id,delivery_id) IN (
    SELECT endpoint_id,delivery_id FROM extension_submission_receipts
    WHERE accepted_at<clock_timestamp()-interval '720 hours'
    ORDER BY accepted_at LIMIT 1024 FOR UPDATE SKIP LOCKED)`;
  await db.$executeRaw`DELETE FROM extension_submission_audit WHERE seq IN (
    SELECT seq FROM extension_submission_audit WHERE occurred_at<clock_timestamp()-interval '2160 hours'
    ORDER BY occurred_at LIMIT 512 FOR UPDATE SKIP LOCKED)`;
  return db.$executeRaw`
   DELETE FROM extension_submission_endpoints WHERE endpoint_id IN (
     SELECT endpoint_id FROM extension_submission_endpoints
     WHERE expires_at<=clock_timestamp()
       AND (config->'persistent' IS DISTINCT FROM 'true'::jsonb
            OR expires_at<=clock_timestamp()-interval '720 hours')
     ORDER BY expires_at,endpoint_id LIMIT 32 FOR UPDATE SKIP LOCKED
   )`;
}
