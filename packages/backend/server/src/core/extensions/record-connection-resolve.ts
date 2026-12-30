import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type {
  ConnectionApply,
  ConnectionReply,
  ConnectionResolution,
  ResolutionStep,
} from '@affine/realtime/record-connection';
import type { RecordData, RecordValues } from '@affine/realtime/records';

import {
  type ExtensionAuthority,
  scopeFor,
  type Transaction,
} from './authority';
import { forbidden, limit, type RecordRights, stale } from './permissions';
import {
  acknowledge,
  binding,
  deletionAccess,
  liveRecord,
} from './record-connection-bindings';
import {
  mayImport,
  positionOf,
  receiveChange,
} from './record-connection-receive';
import { activeConnection, withinService } from './record-connection-store';
import { tries } from './record-delivery-queue';
import { scopeOf } from './record-store';
import type { ExtensionRecords } from './records';

export async function reconcile(
  tx: Transaction,
  rights: RecordRights,
  authority: ExtensionAuthority,
  connection: string,
  records: ExtensionRecords,
  step: ResolutionStep,
  review?: ConnectionApply['review']
): Promise<ConnectionReply['result']> {
  const { id, record, token, accept, change } = step;
  const source = await activeConnection(tx, rights, id);
  if (source.status !== 'active') return source;
  const service = source.row;
  const policy = service.consent.sync;
  if (!policy?.receive.includes(change)) return forbidden;
  const live = await liveRecord(tx, rights, record);
  const access = live ? rights : await deletionAccess(tx, rights, record);
  if (
    !access ||
    !withinService(access, service, record) ||
    !mayImport(access, record, [])
  )
    return forbidden;
  if (!live !== !!step.deletedLocally) return stale;
  if (!live && accept !== 'local') return forbidden;
  const pair = await binding(tx, service, { record });
  if (!pair?.pending || pair.token !== token || pair.pending.action !== change)
    return stale;
  const pending = pair.pending;
  if (
    !Object.keys(pending.values).every(key =>
      service.consent.receive.includes(key)
    )
  )
    return forbidden;
  const fields: RecordValues = live?.fields ?? {};
  const keys = Object.keys(change === 'delete' ? fields : pending.values);
  if (
    !mayImport(access, record, keys) ||
    keys.some(key => !access.canSeeValue(key, fields))
  )
    return forbidden;
  const before: RecordValues = {};
  for (const key of keys)
    if (Object.hasOwn(fields, key)) before[key] = fields[key];
  const decision: ConnectionResolution = {
    ...step,
    externalId: pair.external_id,
    service: service.consent.service,
    account: service.consent.account,
    revision: pending.revision,
    before,
    after: change === 'delete' ? null : pending.values,
  };
  const key =
    'connection-decision:' +
    createHash('sha256')
      .update(
        JSON.stringify([
          scopeFor(rights),
          service.revision,
          live?.revision,
          decision,
        ])
      )
      .digest('hex');
  const deadline = review
    ? authority.consume(connection, rights.access.generation, key, review)
    : Math.min(rights.until, service.consent.expiresAt, Date.now() + 120000);
  if (!deadline) return stale;
  let version = pair.local_revision,
    position = pair.position;
  if (accept === 'remote') {
    if (change === 'update') {
      // An accepted partial patch cannot advance over other unsent fields.
      // Compare against the exact shared revision, not the current snapshot.
      // Expired history requires a complete service change.
      const missing = service.consent.send.filter(
        field => !Object.hasOwn(pending.values, field)
      );
      if (missing.length) {
        if (!mayImport(access, record, missing)) return forbidden;
        const [earliest] = await tx.$queryRaw<
          { prior: RecordData | null }[]
        >`SELECT prior FROM extension_record_events
          WHERE ${scopeOf({ ...rights.identity, type: rights.schema.type })} AND record_id=${record}::uuid
          AND position>${pair.position} ORDER BY position LIMIT 1`;
        const base = earliest?.prior;
        if (
          !base ||
          base.version !== pair.local_revision ||
          missing.some(
            field => !isDeepStrictEqual(base.values[field], fields[field])
          )
        )
          return { status: 'error', code: 'conflict' };
      }
    }
    const applied = await receiveChange(
      tx,
      records,
      rights,
      service,
      { record, action: change, values: pending.values },
      live,
      !!review
    );
    if (applied.status === 'invalid')
      return { status: 'error', code: 'invalid' };
    if (applied.status === 'error') return applied;
    if (review) {
      if (applied.status !== 'written')
        throw new Error('Missing reviewed change');
      version = applied.version;
      position = await positionOf(tx, rights, record);
      // A receipt can already have reached its retention horizon. The
      // committed position also suppresses its echo in that case.
      await tx.$executeRaw`UPDATE extension_incoming_events SET operation_id=${applied.operationId}::uuid
       WHERE connection_id=${id}::uuid AND sequence=${pending.sequence} AND conflicted`;
    }
  }
  authority.checkDeadline(deadline);
  if (!review) {
    const validFor = deadline - Date.now();
    if (validFor <= 0) return stale;
    const ticket = authority.reserve(
      connection,
      rights.access.generation,
      key,
      deadline
    );
    if (!ticket) return limit;
    return { status: 'resolve', decision, validFor, review: ticket };
  }
  if (accept === 'local' && change === 'update') {
    // Keep the original route, approval and retry budget. A new reviewed
    // service revision changes the conditional request, so mint its stable
    // idempotency key once here. An in-flight lease remains intact.
    await tx.$executeRaw`UPDATE extension_record_deliveries d SET
      reconciled_request=gen_random_uuid(),
      state=CASE WHEN d.state='running' THEN d.state ELSE 'pending' END,
      ended_at=NULL,reason=NULL,
      available_at=CASE WHEN d.state='running' THEN d.available_at ELSE clock_timestamp() END
      FROM extension_record_events e,extension_record_routes r
      WHERE d.event_id=e.event_id AND d.channel='request' AND d.target_id=${id}
       AND d.route_id=r.id AND d.revision=r.revision AND r.connection_revision=${service.revision}::uuid
       AND r.connection_id=${id}::uuid AND r.state='active' AND d.record_id=${record}::uuid
       AND d.workspace_id=${rights.identity.workspaceId} AND d.extension_id=${rights.identity.extensionId} AND d.type_id=${rights.schema.type}
       AND (((e.action='update' OR (e.action='create' AND ${pair.position === 0n}))
         AND ${policy.send.includes('update')} AND 'update'=ANY(r.actions)
         AND e.current_value->>'version'=${live?.revision ?? null}::text)
        OR (e.action='delete' AND ${!live && policy.send.includes('delete')} AND 'delete'=ANY(r.actions)))
       AND d.created_at>clock_timestamp()-interval '24 hours'
       AND (d.state='running' OR (d.attempts<${tries} AND
          (d.state='pending' OR (d.state='skipped' AND d.reason='changed'))))`;
  }
  await acknowledge(
    tx,
    service,
    pair,
    { id: record, version, position },
    { externalId: pair.external_id, revision: pending.revision, action: change }
  );
  authority.checkDeadline(deadline);
  return { status: 'reconciled', step };
}
