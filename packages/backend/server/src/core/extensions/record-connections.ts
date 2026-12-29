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
import { handleConnection } from './record-connection-control';
import { ConnectionTransport, deliver } from './record-connection-profiles';
import {
  activeConnection,
  type ConnectionRef,
  publishConnection,
} from './record-connection-store';

const outgoing = z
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
    @Optional() private readonly registry?: RealtimeRegistry
  ) {}

  onModuleInit() {
    this.registry?.registerRequest({
      name: 'workspace.records.connection',
      input: connectionRequest,
      handle: (user, input, ctx) =>
        handleConnection(this.authority, user.id, input, ctx?.connectionId),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.connection.apply',
      input: connectionApply,
      handle: (user, input, ctx) =>
        handleConnection(this.authority, user.id, input, ctx?.connectionId),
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
      destination: {
        origin,
        account,
        service,
        expiresAt,
        fields: [...consent.send],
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
    payload: ConnectionEvent
  ) {
    const start = Date.now();
    if (
      !recordId.safeParse(ref.id).success ||
      !recordId.safeParse(ref.revision).success
    )
      return forbidden;
    const event = outgoing.safeParse(payload);
    if (!event.success) return forbidden;
    const { id, values } = event.data;
    const source = await activeConnection(tx, rights, ref.id, ref.revision);
    if (source.status !== 'active') return source;
    const { consent } = source.row;
    if (!consent.origin || !consent.send.length || !source.profile.send)
      return forbidden;
    const keys = Object.keys(values);
    for (const action of ['automate', 'export', 'view'] as const) {
      if (
        !rights.can(action, id) ||
        keys.some(
          key => !consent.send.includes(key) || !rights.can(action, id, key)
        )
      )
        return forbidden;
    }
    const deadline = Math.min(start + 2000, consent.expiresAt, rights.until);
    if (deadline <= Date.now()) return forbidden;
    if (
      !(await deliver(
        this.transport,
        source.profile,
        ref.revision,
        JSON.stringify(event.data),
        deadline
      ))
    )
      return deliveryFailed;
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
