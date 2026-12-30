import { randomUUID } from 'node:crypto';

import type { DeliveryReason } from '@affine/realtime/record-delivery';
import type { PrismaClient } from '@prisma/client';

import type { Transaction } from './authority';
import type { DeliveryRow } from './record-delivery';
import { terminalRecordMail } from './record-mail-receipts';

export type Claim = DeliveryRow & { lease_id: string; scope: unknown };
export type End =
  | 'failed'
  | 'revoked'
  | 'expired'
  | 'skipped'
  | 'queued'
  | 'sent'
  | 'pending';
export const tries = 5;
const leaseTime = 45000;
const day = 86400000;

async function audit(
  tx: Transaction,
  row: DeliveryRow,
  state: DeliveryRow['state'],
  reason?: DeliveryReason
) {
  await tx.$executeRaw`INSERT INTO extension_delivery_attempts(delivery_id,attempt,state,reason)
  VALUES(${row.id}::uuid,${row.attempts},${state},${reason ?? null})`;
}

export async function finish(
  tx: Transaction,
  row: DeliveryRow,
  state: End,
  reason?: DeliveryReason
) {
  const retry = state === 'pending' && row.attempts < tries;
  if (state === 'pending' && !retry) state = 'failed';
  const delay = retry ? Math.min(3600, 15 * 4 ** (row.attempts - 1)) : 0;
  const changed = await tx.$executeRaw`UPDATE extension_record_deliveries
   SET state=${state},reason=${reason ?? null},ended_at=CASE WHEN ${retry} THEN NULL ELSE clock_timestamp() END,
     lease_id=NULL,available_at=clock_timestamp()+${delay}*interval '1 second'
   WHERE id=${row.id}::uuid AND state='running' AND lease_id=${row.lease_id}::uuid`;
  if (changed) await audit(tx, row, state, reason);
  return changed === 1;
}

export async function claimDelivery(
  db: PrismaClient
): Promise<Claim | null | undefined> {
  return db.$transaction(async tx => {
    const [row] = await tx.$queryRaw<
      (DeliveryRow & { scope: unknown; now: Date })[]
    >`SELECT d.*,clock_timestamp() AS now,
    CASE WHEN d.route_id IS NULL THEN s.scope ELSE r.scope_info END AS scope
   FROM extension_record_deliveries d
   LEFT JOIN extension_record_routes r ON r.id=d.route_id AND r.revision=d.revision
   LEFT JOIN extension_record_connections c ON c.connection_id=r.connection_id AND c.revision=r.connection_revision
   LEFT JOIN extension_job_effects x ON x.id=d.effect_id
   LEFT JOIN extension_jobs j ON j.id=x.job_id
   LEFT JOIN extension_schedules s ON s.id=j.schedule_id
   WHERE d.channel IN ('inbox','request','email','push') AND d.state IN ('pending','running') AND d.available_at<=now()
     AND NOT (d.channel='email' AND d.state='running' AND EXISTS (${terminalRecordMail}))
     -- A pending earlier revision must finish before the next write is
     -- leased. Otherwise out-of-order work could spend its retry budget
     -- waiting for a healthy predecessor without ever contacting the service.
     AND (d.channel<>'request' OR c.consent->'sync' IS NULL OR NOT EXISTS (
       SELECT 1 FROM extension_record_events current_event
       JOIN extension_record_events prior ON prior.workspace_id=current_event.workspace_id
          AND prior.extension_id=current_event.extension_id AND prior.type_id=current_event.type_id
          AND prior.record_id=current_event.record_id AND prior.position<current_event.position
       JOIN extension_record_deliveries waiting ON waiting.event_id=prior.event_id
          AND waiting.target_id=d.target_id AND waiting.channel='request'
          AND waiting.state IN ('pending','running')
       WHERE current_event.event_id=d.event_id
     ))
   ORDER BY d.available_at,d.id LIMIT 1 FOR UPDATE OF d SKIP LOCKED`;
    if (!row) return;
    const timedOut = row.now.getTime() - row.created_at.getTime() >= day;
    if (!row.scope || timedOut || row.attempts >= tries) {
      const state = !row.scope ? 'revoked' : timedOut ? 'expired' : 'failed';
      const reason = !row.scope
        ? 'disabled'
        : timedOut
          ? 'expired'
          : 'abandoned';
      await tx.$executeRaw`UPDATE extension_record_deliveries SET state=${state},reason=${reason},lease_id=NULL,ended_at=clock_timestamp()
      WHERE id=${row.id}::uuid`;
      await audit(tx, row, state, reason);
      return null;
    }
    if (row.state === 'running') await audit(tx, row, 'failed', 'abandoned');
    const lease = randomUUID();
    const next = { ...row, attempts: row.attempts + 1, lease_id: lease };
    await tx.$executeRaw`UPDATE extension_record_deliveries SET state='running',attempts=${next.attempts},reason=NULL,
     lease_id=${lease}::uuid,available_at=${new Date(row.now.getTime() + leaseTime)}
     WHERE id=${row.id}::uuid`;
    await audit(tx, next, 'running');
    return next;
  });
}
export async function held(tx: Transaction, claim: Claim) {
  const [row] = await tx.$queryRaw<
    (DeliveryRow & { deleted: boolean })[]
  >`SELECT d.*, d.channel='request' AND EXISTS(
         SELECT 1 FROM extension_record_events e WHERE e.event_id=d.event_id
         AND e.record_id=d.record_id AND e.action='delete'
       ) AS deleted FROM extension_record_deliveries d
   WHERE d.id=${claim.id}::uuid AND d.state='running' AND d.lease_id=${claim.lease_id}::uuid
     AND d.available_at>clock_timestamp() FOR UPDATE OF d`;
  return row;
}
export async function settle(
  db: PrismaClient,
  claim: Claim,
  state: End,
  reason?: DeliveryReason
) {
  return db.$transaction(async tx => {
    const live = await held(tx, claim);
    if (live) return finish(tx, live, state, reason);
    return false;
  });
}
