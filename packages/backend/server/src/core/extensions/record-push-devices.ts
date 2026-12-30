import { Injectable } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

import { CryptoHelper } from '../../base';
import type { Transaction } from './authority';
import type { DeliveryRow } from './record-delivery';
import { finish } from './record-delivery-queue';
import {
  activeBrowser,
  endpointKey,
  pendingDevices,
  type PushDevice,
  type PushUser,
  retireDevices,
} from './record-push-store';
import {
  acceptsEndpoint,
  pushProfile,
  type PushResult,
  RecordPushTransport,
} from './record-push-transport';

type Registration = { endpoint: string; key: string; previous?: string };

@Injectable()
export class RecordPushDevices {
  constructor(
    private readonly db: PrismaClient,
    private readonly crypto: CryptoHelper,
    private readonly transport: RecordPushTransport
  ) {}

  async status(user: PushUser, endpoint?: string) {
    const profile = await pushProfile();
    const status = await this.db.$transaction(async tx => {
      if (!(await activeBrowser(tx, user)))
        return { enabled: false, owned: false, replaceable: false };
      const [current] = await tx.$queryRaw<
        PushDevice[]
      >`SELECT * FROM extension_push_devices
        WHERE user_session_id=${user.session} AND account_id=${user.accountId}`;
      const owned = !!(
        endpoint &&
        current &&
        current.endpoint_key === endpointKey(endpoint)
      );
      const enabled = !!(
        owned &&
        profile &&
        current.application_key === profile.publicKey &&
        acceptsEndpoint(profile, endpoint)
      );
      // An expired endpoint can still be active in the dedicated browser
      // scope. Keep other account/session registrations intact.
      const replaceable =
        !!endpoint &&
        (owned ||
          !(
            await tx.$queryRaw<
              { id: string }[]
            >`SELECT id FROM extension_push_devices WHERE endpoint_key=${endpointKey(endpoint)}`
          ).length);
      return { enabled, owned, replaceable };
    });
    return { ...status, publicKey: profile?.publicKey ?? null };
  }

  async enable(user: PushUser, { endpoint, key, previous }: Registration) {
    const profile = await pushProfile();
    if (
      !profile ||
      key !== profile.publicKey ||
      !acceptsEndpoint(profile, endpoint)
    )
      return false;
    const digest = endpointKey(endpoint);
    return this.db
      .$transaction(async tx => {
        await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${user.accountId},29106))`;
        if (!(await activeBrowser(tx, user))) return false;
        await retireDevices(tx, user.accountId);
        const devices = await tx.$queryRaw<
          (PushDevice & { user_session_id: string })[]
        >`SELECT * FROM extension_push_devices
       WHERE account_id=${user.accountId} ORDER BY id FOR UPDATE`;
        const current = devices.find(d => d.user_session_id === user.session);
        if (
          previous !== undefined &&
          (!current ||
            current.application_key !== key ||
            current.endpoint_key !== endpointKey(previous))
        )
          return false;
        if (!current && devices.length >= 4) return false;
        if (current?.endpoint_key === digest && current.application_key === key)
          return true;
        if (current)
          await tx.$executeRaw`DELETE FROM extension_push_devices WHERE id=${current.id}::uuid`;
        const encrypted = this.crypto.encrypt(endpoint);
        // Unique endpoint and session constraints prevent another account's
        // registration being taken over. Roll back on any conflicting insert.
        await tx.$executeRaw`INSERT INTO extension_push_devices(account_id,user_session_id,endpoint_key,encrypted_endpoint,application_key)
       VALUES(${user.accountId},${user.session},${digest},${encrypted},${key})`;
        return true;
      })
      .catch(() => false);
  }

  async disable(user: PushUser, previous?: string) {
    await this.db
      .$executeRaw`DELETE FROM extension_push_devices WHERE user_session_id=${user.session}
    AND account_id=${user.accountId} AND (${previous === undefined} OR endpoint_key=${endpointKey(previous ?? '')})`;
  }

  async dispatch(tx: Transaction, row: DeliveryRow, until: number) {
    const profile = await pushProfile();
    if (!profile) return finish(tx, row, 'skipped', 'disabled');
    const [ticket] = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM extension_record_notices
     WHERE event_id=${row.event_id}::uuid AND recipient_id=${row.target_id}
     AND revision=${row.revision}::uuid AND read_at IS NULL FOR SHARE`;
    if (!ticket) return finish(tx, row, 'skipped', 'read');
    const devices = await pendingDevices(tx, ticket.id, row.target_id);
    if (!devices.length) return finish(tx, row, 'skipped', 'disabled');
    if (Math.min(until, row.available_at.getTime()) <= Date.now() + 2000)
      return finish(tx, row, 'revoked', 'stale');
    const results = await Promise.all(
      devices.map(async (d): Promise<PushResult> => {
        if (d.acknowledged) return 'accepted';
        if (d.application_key !== profile.publicKey) return 'invalid';
        let endpoint: string;
        try {
          endpoint = this.crypto.decrypt(d.encrypted_endpoint);
        } catch {
          return 'retry';
        }
        if (
          endpointKey(endpoint) !== d.endpoint_key ||
          !acceptsEndpoint(profile, endpoint)
        )
          return 'invalid';
        return this.transport.wake(profile, endpoint);
      })
    );
    for (const [i, result] of results.entries()) {
      const d = devices[i];
      if (result === 'invalid')
        await tx.$executeRaw`DELETE FROM extension_push_devices WHERE id=${d.id}::uuid`;
      if (result === 'accepted' && !d.acknowledged)
        await tx.$executeRaw`UPDATE extension_push_targets SET accepted_at=clock_timestamp()
       WHERE notice_id=${ticket.id}::uuid AND device_id=${d.id}::uuid`;
    }
    if (results.includes('retry'))
      return finish(tx, row, 'pending', 'delivery_failed');
    if (results.includes('accepted')) return finish(tx, row, 'sent');
    return finish(tx, row, 'revoked', 'disabled');
  }
}
