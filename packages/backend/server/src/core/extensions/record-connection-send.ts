import type { RemoteBinding } from '@affine/realtime/record-connection';

import type { Transaction } from './authority';
import { forbidden, limit } from './permissions';
import {
  acknowledge,
  binding,
  capacity,
  reserveCreate,
} from './record-connection-bindings';
import type { Connection } from './record-connection-store';
import type { ConnectionEvent } from './record-connections';

const ignored = { status: 'ignored' } as const;
type Envelope = {
  position: bigint;
  revision: string;
  predecessor: boolean;
  reconciled_request: string | null;
  allows_update: boolean;
};
export async function prepareSend(
  tx: Transaction,
  source: Connection,
  event: ConnectionEvent,
  reserve: boolean
) {
  const policy = source.consent.sync;
  if (!policy)
    return { status: 'ready', body: event, settle: undefined } as const;
  const { action, id } = event;
  if (action === 'scheduled' || !policy.send.includes(action)) return forbidden;
  const { workspaceId, extensionId } = source.scope.identity;
  const [current] = await tx.$queryRaw<
    Envelope[]
  >`SELECT e.position, COALESCE(e.current_value,e.prior)->>'version' AS revision,
  delivery.reconciled_request,'update'=ANY(r.actions) AS allows_update,
  EXISTS(SELECT 1 FROM extension_record_deliveries d JOIN extension_record_events prior ON prior.event_id=d.event_id
    WHERE d.record_id=e.record_id AND d.channel='request' AND d.target_id=${source.id} AND d.state IN ('pending','running')
      AND prior.position<e.position AND d.created_at>clock_timestamp()-interval '24 hours') AS predecessor
  FROM extension_record_events e
  JOIN extension_record_deliveries delivery ON delivery.event_id=e.event_id AND delivery.target_id=${source.id}
    AND delivery.channel='request' AND delivery.state='running'
  JOIN extension_record_routes r ON r.id=delivery.route_id AND r.revision=delivery.revision AND r.state='active'
    AND r.connection_revision=${source.revision}::uuid AND r.connection_id=${source.id}::uuid
  WHERE e.event_id=${event.eventId}::uuid AND e.record_id=${id}::uuid
   AND e.workspace_id=${workspaceId} AND e.extension_id=${extensionId} AND e.type_id=${source.scope.type}
   AND e.schema_version=${source.scope.version} AND e.action=${action}`;
  if (!current?.revision) return forbidden;
  const pair = await binding(tx, source, { record: id });
  if (
    pair &&
    (pair.pending ||
      pair.removed ||
      pair.awaiting ||
      current.position <= pair.position)
  )
    return ignored;
  // A crash after provider acceptance may have left an earlier conditional
  // write incomplete. Do not reuse its remote revision for a later event.
  if (current.predecessor)
    return { status: 'error', code: 'unavailable' } as const;
  if (!pair) {
    if (
      !reserve ||
      action !== 'create' ||
      current.reconciled_request ||
      (await binding(tx, source, { externalId: id }))
    )
      return ignored;
    if (!(await capacity(tx, source))) return limit;
    await reserveCreate(tx, source, id, current.revision, event.eventId);
    return { status: 'reserved' } as const;
  }
  let operation = action;
  if (pair.pending_create) {
    // A previous create may already have succeeded. Never substitute a
    // different create, or send an edit until its outcome is known.
    if (
      action !== 'delete' &&
      (action !== 'create' || pair.pending_create !== event.eventId)
    )
      return ignored;
  } else if (action === 'create') {
    // A signed collision established that the service already owns this ID.
    // The local version can be retried only as a reviewed update.
    if (
      pair.position !== 0n ||
      pair.local_revision !== current.revision ||
      !current.reconciled_request ||
      !current.allows_update ||
      !policy.send.includes('update')
    )
      return ignored;
    operation = 'update';
  }
  const conditional = action === 'delete' && pair.pending_create;
  const revision = conditional ? 2 : Number(pair.remote_revision) + 1;
  if (!Number.isSafeInteger(revision)) return limit;
  const link: RemoteBinding = {
    externalId: pair.external_id,
    revision,
    action: operation,
  };
  const body = {
    ...event,
    eventId: current.reconciled_request ?? event.eventId,
    action: operation,
    binding: conditional ? { ...link, priorCreateEventId: conditional } : link,
  };
  return {
    status: 'ready',
    body,
    settle: async (conflict: boolean) => {
      const version = conflict ? pair.local_revision : current.revision;
      const position = conflict ? pair.position : current.position;
      await acknowledge(
        tx,
        source,
        pair,
        { id, version, position },
        link,
        conflict
      );
    },
  } as const;
}
