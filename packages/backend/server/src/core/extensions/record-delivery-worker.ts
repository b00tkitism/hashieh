import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaClient } from '@prisma/client';

import {
  durableScope,
  ExtensionAuthority,
  type Transaction,
} from './authority';
import type { RecordRights } from './permissions';
import { RecordChannels } from './record-channels';
import { deletionAccess } from './record-connection-bindings';
import { activeSchema } from './record-connection-store';
import { RecordConnections } from './record-connections';
import type { DeliveryRow } from './record-delivery';
import {
  type Claim,
  claimDelivery,
  finish,
  held,
  settle,
  tries,
} from './record-delivery-queue';
import {
  type DeletionAccess,
  outgoingPayload,
  resolveSource,
  type Source,
  visibleChange,
} from './record-delivery-source';
import { expandDeliveries } from './record-fanout';
import { pinDevices } from './record-push-store';
import { ExtensionRecords } from './records';

type Signal = { status: 'silent' } | { status: 'changed'; account: string };
const silent = { status: 'silent' } as const;

@Injectable()
export class ExtensionDeliveryWorker {
  private readonly logger = new Logger(ExtensionDeliveryWorker.name);
  constructor(
    private readonly db: PrismaClient,
    private readonly authority: ExtensionAuthority,
    private readonly records: ExtensionRecords,
    private readonly connections: RecordConnections,
    private readonly channels: RecordChannels
  ) {}

  private async issue(
    tx: Transaction,
    row: DeliveryRow,
    source: Source,
    rights: RecordRights
  ): Promise<Signal> {
    const route = source.route;
    if (
      !route ||
      !route.channels.includes('inbox') ||
      !visibleChange(source, rights)
    ) {
      await finish(tx, row, 'skipped', 'changed');
      return silent;
    }
    const count = await tx.$executeRaw`INSERT INTO extension_record_notices
     (id,event_id,route_id,revision,recipient_id,actor_id,record_id,issued_at)
     VALUES(${row.id}::uuid,${row.event_id}::uuid,${route.id}::uuid,${route.revision}::uuid,${row.target_id},
      ${row.actor_id},${row.record_id}::uuid,date_trunc('milliseconds',clock_timestamp()))
     ON CONFLICT(event_id,recipient_id) DO NOTHING`;
    if (count) {
      if (route.channels.includes('push'))
        await pinDevices(tx, row.id, row.target_id);
      await tx.$executeRaw`INSERT INTO extension_record_deliveries
       (id,event_id,workspace_id,extension_id,type_id,record_id,actor_id,owner_id,target_id,route_id,revision,effect_id,channel,created_at)
      SELECT gen_random_uuid(),event_id,workspace_id,extension_id,type_id,record_id,actor_id,owner_id,target_id,route_id,revision,effect_id,extra,created_at
       FROM extension_record_deliveries CROSS JOIN unnest(${route.channels}::text[]) AS extra
       WHERE id=${row.id}::uuid AND extra IN ('desktop','mobile','email','push')
      ON CONFLICT(event_id,target_id,channel) DO NOTHING`;
    }
    await finish(tx, row, 'sent');
    this.authority.checkDeadline(source.until);
    return count ? { status: 'changed', account: row.target_id } : silent;
  }
  private async send(
    tx: Transaction,
    row: DeliveryRow,
    source: Source,
    rights: RecordRights,
    actor: RecordRights,
    reserve: boolean
  ) {
    const event = outgoingPayload(row, source, rights, actor);
    if (
      !event ||
      source.until <= Date.now() + 2000 ||
      row.available_at.getTime() <= Date.now() + 2000
    )
      return finish(tx, row, 'revoked', 'permission_denied');
    if (event === 'unchanged') return finish(tx, row, 'skipped', 'changed');
    const { ref, payload } = event;
    const response = await this.connections.dispatch(
      tx,
      rights,
      ref,
      payload,
      reserve
    );
    if (response.status === 'reserved') return response;
    if (response.status === 'sent') return finish(tx, row, 'sent');
    if (response.status === 'ignored')
      return finish(tx, row, 'skipped', 'changed');
    if (response.code === 'delivery_failed') {
      if (row.attempts >= tries)
        await this.connections.suspend(tx, rights, ref);
      return finish(tx, row, 'pending', 'delivery_failed');
    }
    if (response.code === 'unavailable')
      return finish(tx, row, 'pending', 'unavailable');
    return finish(
      tx,
      row,
      'revoked',
      response.code === 'stale' ? 'stale' : 'permission_denied'
    );
  }

  private async deliver(
    tx: Transaction,
    rights: RecordRights,
    claim: Claim,
    reserve: boolean
  ): Promise<Signal | { status: 'reserved' }> {
    const row = await held(tx, claim);
    if (!row) return silent;
    const actor =
      rights.identity.accountId === row.actor_id
        ? rights
        : await this.authority.asAccount(tx, rights, row.actor_id);
    let deleted: DeletionAccess | undefined;
    if (actor && row.deleted) {
      const owner = await deletionAccess(tx, rights, row.record_id);
      const writer =
        actor === rights
          ? owner
          : await deletionAccess(tx, actor, row.record_id);
      if (!owner || !writer) {
        await finish(tx, row, 'revoked', 'permission_denied');
        return silent;
      }
      deleted = { owner, writer };
    }
    const source =
      actor &&
      (await activeSchema(tx, rights)) &&
      (await resolveSource(tx, this.records, row, rights, actor, deleted));
    if (!actor || !source) {
      await finish(tx, row, 'revoked', 'permission_denied');
      return silent;
    }
    source.until = Math.min(source.until, row.created_at.getTime() + 86400000);
    if (source.until <= Date.now()) {
      await finish(tx, row, 'expired', 'expired');
      return silent;
    }
    if (row.channel === 'inbox') return this.issue(tx, row, source, rights);
    if (row.channel === 'request') {
      const outcome = await this.send(tx, row, source, rights, actor, reserve);
      if (typeof outcome === 'object') return outcome;
    }
    if (row.channel === 'push') {
      if (!source.route?.channels.includes('push'))
        await finish(tx, row, 'revoked', 'disabled');
      else await this.channels.devices.dispatch(tx, row, source.until);
    }
    return silent;
  }
  // Native mail has its own queue. Its policy guard reacquires the account
  // and enrollment locks at both enqueue and SMTP handoff. Never hold those
  // locks around an enqueue, or the two fresh checks would block each other.
  private async email(claim: Claim) {
    const [ticket] = await this.db.$queryRaw<
      { id: string }[]
    >`SELECT n.id FROM extension_record_notices n
     JOIN extension_record_deliveries d ON d.event_id=n.event_id AND d.target_id=n.recipient_id
      AND d.revision=n.revision AND d.route_id=n.route_id
     WHERE d.id=${claim.id}::uuid AND d.state='running' AND d.lease_id=${claim.lease_id}::uuid
       AND d.available_at>clock_timestamp() AND n.read_at IS NULL`;
    if (!ticket) return settle(this.db, claim, 'skipped', 'read');
    const result = await this.channels.email(
      claim.target_id,
      ticket.id,
      claim.workspace_id,
      claim.actor_id
    );
    if (result === 'queued') return settle(this.db, claim, 'queued');
    if (result === 'disabled')
      return settle(this.db, claim, 'skipped', 'disabled');
    return settle(this.db, claim, 'pending', 'unavailable');
  }
  async execute(claim: Claim) {
    let signal: Signal = silent;
    try {
      if (claim.channel === 'email') {
        await this.email(claim);
        return;
      }
      const scope = durableScope.safeParse(claim.scope);
      if (!scope.success) {
        await settle(this.db, claim, 'revoked', 'disabled');
        return;
      }
      // A synchronized first create must reserve its identity durably
      // before a provider can accept it. Reacquire the lease, policy and
      // exact source under a fresh transaction before sending any bytes.
      const attempt = (reserve: boolean) =>
        this.authority.background(
          scope.data,
          (tx, rights) => this.deliver(tx, rights, claim, reserve),
          { kind: 'delivery', id: claim.id }
        );
      const first = await attempt(true);
      const result = first.status === 'reserved' ? await attempt(false) : first;
      if (result.status === 'reserved')
        throw new Error('Uncommitted create reservation');
      if (result.status === 'error') {
        if (result.code === 'unavailable')
          await settle(this.db, claim, 'pending', 'unavailable');
        else await settle(this.db, claim, 'revoked', 'permission_denied');
        return;
      }
      signal = result;
    } catch {
      await settle(this.db, claim, 'pending', 'unavailable');
      return;
    }
    if (signal.status === 'changed') {
      try {
        await this.channels.changed(signal.account);
      } catch {
        this.logger.warn('Native inbox refresh unavailable');
      }
    }
  }
  @Cron(CronExpression.EVERY_10_SECONDS, {
    name: 'extensions.delivery.drain',
    waitForCompletion: true,
  })
  async drain() {
    for (const kind of ['effects', 'changes'] as const) {
      for (let batch = 0; batch < 4; batch++) {
        const affected = await expandDeliveries(this.db, kind);
        if (affected < 32) break;
      }
    }
    const until = Date.now() + 8000;
    let processed = 0;
    while (processed < 64 && Date.now() < until) {
      const claim = await claimDelivery(this.db);
      if (claim === undefined) break;
      if (claim) await this.execute(claim);
      processed++;
    }
    return processed;
  }
}
