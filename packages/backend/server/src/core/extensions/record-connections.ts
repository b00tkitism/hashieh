import {
  connectionApply,
  connectionRequest,
} from '@affine/realtime/record-connection';
import {
  recordId,
  type RecordValues,
  recordValues,
} from '@affine/realtime/records';
import { Injectable, type OnModuleInit, Optional } from '@nestjs/common';
import { z } from 'zod';

import { RealtimeRegistry } from '../realtime/registry';
import { ExtensionAuthority, type Transaction } from './authority';
import { forbidden, type RecordRights } from './permissions';
import { mapOutgoing } from './record-adapters';
import { deletionAccess } from './record-connection-bindings';
import { handleConnection } from './record-connection-control';
import { ConnectionTransport, deliver } from './record-connection-profiles';
import { prepareSend } from './record-connection-send';
import {
  activeConnection,
  type ConnectionRef,
  publishConnection,
  withinService,
} from './record-connection-store';
import { ExtensionRecords } from './records';

const outgoingShape = z
  .object({
    eventId: recordId,
    action: z.enum(['create', 'update', 'delete', 'scheduled']),
    id: recordId,
    at: z.number().int().positive().safe(),
    values: recordValues,
  })
  .strict();

export type ConnectionEvent = {
  eventId: string;
  action: 'create' | 'update' | 'delete' | 'scheduled';
  id: string;
  at: number;
  values: RecordValues;
};

const deliveryFailed = { status: 'error', code: 'delivery_failed' } as const;

/** Server-only delivery seam. Run each call under ExtensionAuthority's
 * enrollment lock. The caller also checks the H07 subscription or job.
 * No signing material or private URL is ever returned to that caller. */
@Injectable()
export class RecordConnections implements OnModuleInit {
  constructor(
    private readonly authority: ExtensionAuthority,
    private readonly transport: ConnectionTransport,
    @Optional() private readonly registry?: RealtimeRegistry,
    @Optional() private readonly records?: ExtensionRecords
  ) {}

  onModuleInit() {
    this.registry?.registerRequest({
      name: 'workspace.records.connection',
      input: connectionRequest,
      handle: (user, input, ctx) =>
        handleConnection(
          this.authority,
          user.id,
          input,
          ctx?.connectionId,
          this.records
        ),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.connection.apply',
      input: connectionApply,
      handle: (user, input, ctx) =>
        handleConnection(
          this.authority,
          user.id,
          input,
          ctx?.connectionId,
          this.records
        ),
    });
  }

  async currentDestination(tx: Transaction, rights: RecordRights, id: string) {
    if (!recordId.safeParse(id).success) return forbidden;
    const source = await activeConnection(tx, rights, id);
    if (source.status !== 'active') return source;
    const { consent, revision } = source.row;
    if (!consent.origin || !consent.send.length || !source.profile.send)
      return forbidden;
    const { origin, account, service, expiresAt } = consent;
    return {
      status: 'ok' as const,
      sync: consent.sync,
      destination: {
        origin,
        account,
        service,
        expiresAt,
        fields: [...consent.send],
        ...(consent.recordScope ? { recordScope: consent.recordScope } : {}),
        revision,
      },
    };
  }

  async destination(tx: Transaction, rights: RecordRights, ref: ConnectionRef) {
    const result = await this.currentDestination(tx, rights, ref.id);
    if (result.status !== 'ok') return result;
    const { revision, ...destination } = result.destination;
    if (revision !== ref.revision)
      return { status: 'error', code: 'stale' } as const;
    return { status: 'ok' as const, destination };
  }

  async dispatch(
    tx: Transaction,
    rights: RecordRights,
    ref: ConnectionRef,
    payload: ConnectionEvent,
    reserve = false
  ) {
    const start = Date.now();
    if (
      !recordId.safeParse(ref.id).success ||
      !recordId.safeParse(ref.revision).success
    )
      return forbidden;
    const event = outgoingShape.safeParse(payload);
    if (!event.success) return forbidden;
    const { id, values } = event.data;
    const source = await activeConnection(tx, rights, ref.id, ref.revision);
    if (source.status !== 'active') return source;
    const { consent } = source.row;
    if (!consent.origin || !consent.send.length || !source.profile.send)
      return forbidden;
    const keys = Object.keys(values);
    const access =
      event.data.action === 'delete'
        ? await deletionAccess(tx, rights, id)
        : rights;
    if (
      !access ||
      !withinService(access, source.row, id) ||
      (event.data.action === 'delete' && keys.length)
    )
      return forbidden;
    for (const action of ['automate', 'export', 'view'] as const) {
      if (
        !access.can(action, id) ||
        keys.some(
          key => !consent.send.includes(key) || !access.can(action, id, key)
        )
      )
        return forbidden;
    }
    const deadline = Math.min(start + 2000, consent.expiresAt, rights.until);
    if (deadline <= Date.now()) return forbidden;
    const outgoing = await prepareSend(tx, source.row, event.data, reserve);
    if (outgoing.status !== 'ready') return outgoing;
    const response = await deliver(
      this.transport,
      source.profile,
      ref.revision,
      JSON.stringify(
        source.profile.send.adapter
          ? mapOutgoing(outgoing.body, source.profile.send.adapter)
          : outgoing.body
      ),
      deadline
    );
    if (!response || (response === 'conflict' && !outgoing.settle))
      return deliveryFailed;
    await outgoing.settle?.(response === 'conflict');
    if (response === 'conflict') return { status: 'ignored' } as const;
    await tx.$executeRaw`UPDATE extension_record_connections SET last_sent_at=clock_timestamp()
      WHERE connection_id=${ref.id}::uuid AND revision=${ref.revision}::uuid`;
    return { status: 'sent' } as const;
  }

  async suspend(tx: Transaction, rights: RecordRights, ref: ConnectionRef) {
    if (
      !recordId.safeParse(ref.id).success ||
      !recordId.safeParse(ref.revision).success
    )
      return forbidden;
    const source = await activeConnection(tx, rights, ref.id, ref.revision);
    if (source.status !== 'active') return source;
    const { row } = source;
    if (!row.consent.send.length) return forbidden;
    await publishConnection(
      tx,
      rights,
      row,
      row.consent,
      row.profile_hash,
      'suspend'
    );
    return { status: 'suspended' } as const;
  }
}
