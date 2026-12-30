import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import { terminalRecordMail } from './record-mail-receipts';
import { retireDevices } from './record-push-store';

// Retire only provably invalid subscriptions. Changes in policy or native
// grant generation cannot later restore a superseded durable scope. An
// unavailable resolver must not be interpreted as a membership denial.
export async function retireFollows(tx: Transaction, owner?: string) {
  return tx.$executeRaw`WITH expired AS (
    SELECT r.id,r.revision FROM extension_record_routes r
    JOIN extension_authorizations p ON p.workspace_id=r.workspace_id AND p.extension_id=r.extension_id
    JOIN workspace_sync_permission_generations g ON g.workspace_id=r.workspace_id
    WHERE r.kind='follow' ${owner ? Prisma.sql`AND r.owner_id=${owner}` : Prisma.empty}
    AND (p.revision::text<>r.scope_info->>'policyVersion' OR p.enrollment_id::text<>r.scope_info->>'enrollmentId'
      OR r.grant_until<=clock_timestamp() OR g.generation::text<>r.scope_info->>'generation'
      OR (r.record_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM extension_records d
        WHERE d.workspace_id=r.workspace_id AND d.extension_id=r.extension_id AND d.type_id=r.type_id AND d.record_id=r.record_id)))
    ORDER BY r.id LIMIT 32 FOR UPDATE OF r SKIP LOCKED),
  removed AS (DELETE FROM extension_record_routes r USING expired x WHERE r.id=x.id AND r.revision=x.revision RETURNING r.*)
  INSERT INTO extension_route_audit(revision,workspace_id,extension_id,type_id,route_id,owner_id,action)
    SELECT gen_random_uuid(),workspace_id,extension_id,type_id,id,owner_id,'expire' FROM removed`;
}

export async function purgeDeliveries(tx: Transaction) {
  await retireFollows(tx);
  await retireDevices(tx);
  await tx.$executeRaw`WITH changed AS (
  UPDATE extension_record_deliveries SET state='expired',reason='expired',ended_at=clock_timestamp(),lease_id=NULL
    WHERE id IN (SELECT d.id FROM extension_record_deliveries d WHERE d.state IN ('pending','running','queued')
     AND d.created_at<clock_timestamp() - interval '24 hours'
     AND NOT (d.state IN ('queued','running') AND d.channel='email' AND EXISTS (${terminalRecordMail}))
     ORDER BY d.created_at,d.id LIMIT 512 FOR UPDATE OF d SKIP LOCKED)
    RETURNING id,attempts)
   INSERT INTO extension_delivery_attempts(delivery_id,attempt,state,reason)
    SELECT id,attempts,'expired','expired' FROM changed`;
  await tx.$executeRaw`DELETE FROM extension_record_deliveries WHERE id IN (
    SELECT id FROM extension_record_deliveries WHERE created_at<now() - 30 * interval '24 hours'
     ORDER BY created_at LIMIT 512 FOR UPDATE SKIP LOCKED)`;
  await tx.$executeRaw`DELETE FROM extension_route_audit WHERE revision IN (
    SELECT revision FROM extension_route_audit WHERE occurred_at<now() - 90 * interval '24 hours'
     ORDER BY occurred_at LIMIT 256 FOR UPDATE SKIP LOCKED)`;
  await tx.$executeRaw`DELETE FROM extension_delivery_days WHERE (workspace_id,day) IN (
    SELECT workspace_id,day FROM extension_delivery_days WHERE day < (now() AT TIME ZONE 'UTC')::date-2
     ORDER BY day LIMIT 256 FOR UPDATE SKIP LOCKED)`;
}
