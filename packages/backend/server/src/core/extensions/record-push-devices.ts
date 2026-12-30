import { Injectable } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

import { CryptoHelper } from '../../base';
import type { Transaction } from './authority';
import type { DeliveryRow } from './record-delivery';
import { finish } from './record-delivery-queue';
import {
  activeBrowser,
  deviceScope,
  endpointKey,
  pendingDevices,
  type PushDevice,
  type PushUser,
  retireDevices,
} from './record-push-store';
import {
  acceptsEndpoint,
  type NativePlatform,
  pushProfile,
  type PushResult,
  RecordPushTransport,
  type SubscriptionKeys,
  subscriptionKeys,
} from './record-push-transport';

type Registration = {
  endpoint: string;
  key: string;
  previous?: string;
  native?: { credential: string; distributor: string; keys: SubscriptionKeys };
};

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
      >`SELECT * FROM extension_push_devices p
        WHERE user_session_id=${user.session} AND account_id=${user.accountId}
        AND ${deviceScope(user)}`;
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

  async nativeStatus(user: PushUser, endpoint?: string, credential?: string) {
    if (!user.native) return;
    const profile = await pushProfile();
    const distributor = profile?.native?.[user.native.platform];
    return this.db.$transaction(async tx => {
      if (!(await activeBrowser(tx, user))) return;
      const [current] = await tx.$queryRaw<PushDevice[]>`
        SELECT * FROM extension_push_devices p
        WHERE p.user_session_id=${user.session} AND p.account_id=${user.accountId}
          AND ${deviceScope(user)}`;
      return {
        enabled: !!(
          profile &&
          distributor &&
          current &&
          endpoint &&
          credential &&
          current.native_distributor === distributor &&
          current.native_verifier === endpointKey(credential) &&
          current.application_key === profile.publicKey &&
          current.endpoint_key === endpointKey(endpoint) &&
          acceptsEndpoint(profile, endpoint)
        ),
        publicKey: profile && distributor ? profile.publicKey : null,
        distributor: distributor ?? null,
      };
    });
  }

  // This device credential cannot start or renew a login, create a
  // registration or read a notice. Resolve only the current native device.
  async nativeDevice(
    platform: NativePlatform,
    credential: string,
    previous: string
  ) {
    const [row] = await this.db.$queryRaw<
      (PushDevice & { account_id: string; user_session_id: string })[]
    >`SELECT * FROM extension_push_devices WHERE native_platform=${platform}
       AND native_verifier=${endpointKey(credential)} AND endpoint_key=${endpointKey(previous)}`;
    if (!row?.native_session || !row.native_distributor) return;
    const user: PushUser = {
      accountId: row.account_id,
      session: row.user_session_id,
      native: {
        platform,
        session: row.native_session,
        device: row.id,
        distributor: row.native_distributor,
      },
    };
    return { user, row };
  }

  async rotateNative(
    device: { user: PushUser; row: PushDevice },
    previous: string,
    endpoint: string,
    credential: string
  ) {
    const { user, row } = device;
    if (!row.native_distributor || !user.native?.device) return false;
    const subscription = JSON.parse(
      this.crypto.decrypt(row.encrypted_endpoint)
    );
    if (subscription.endpoint !== previous) return false;
    return this.enable(user, {
      endpoint,
      previous,
      key: row.application_key,
      native: {
        credential,
        distributor: row.native_distributor,
        keys: subscriptionKeys.parse(subscription.keys),
      },
    });
  }

  async enable(
    user: PushUser,
    { endpoint, key, previous, native }: Registration
  ) {
    const profile = await pushProfile();
    if (
      !profile ||
      key !== profile.publicKey ||
      !!native !== !!user.native ||
      (user.native &&
        (!native ||
          endpoint.length > 1000 ||
          profile.native?.[user.native.platform] !== native.distributor ||
          !subscriptionKeys.safeParse(native.keys).success)) ||
      !acceptsEndpoint(profile, endpoint)
    )
      return false;
    const digest = endpointKey(endpoint);
    const verifier = native ? endpointKey(native.credential) : null;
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
          current &&
          (current.native_platform !== (user.native?.platform ?? null) ||
            current.native_session !== (user.native?.session ?? null))
        )
          return false;
        if (
          previous !== undefined &&
          (!current ||
            (user.native &&
              (user.native.device !== current.id ||
                current.native_verifier !== verifier)) ||
            current.application_key !== key ||
            current.endpoint_key !== endpointKey(previous))
        )
          return false;
        if (!current && devices.length >= 4) return false;
        if (
          current?.endpoint_key === digest &&
          current.application_key === key &&
          current.native_verifier === verifier &&
          current.native_distributor === (native?.distributor ?? null)
        )
          return true;
        if (current)
          await tx.$executeRaw`DELETE FROM extension_push_devices WHERE id=${current.id}::uuid`;
        const encrypted = this.crypto.encrypt(
          native ? JSON.stringify({ endpoint, keys: native.keys }) : endpoint
        );
        // Unique endpoint and session constraints prevent another account's
        // registration being taken over. Roll back on any conflicting insert.
        await tx.$executeRaw`INSERT INTO extension_push_devices(
          account_id,user_session_id,endpoint_key,encrypted_endpoint,application_key,
          native_platform,native_session,native_distributor,native_verifier)
       VALUES(${user.accountId},${user.session},${digest},${encrypted},${key},
          ${user.native?.platform ?? null},${user.native?.session ?? null},
          ${native?.distributor ?? null},${verifier})`;
        return true;
      })
      .catch(() => false);
  }

  async disable(user: PushUser, previous?: string) {
    await this.db
      .$executeRaw`DELETE FROM extension_push_devices p WHERE user_session_id=${user.session}
    AND ${deviceScope(user)}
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
        let keys: SubscriptionKeys | undefined;
        try {
          const value = this.crypto.decrypt(d.encrypted_endpoint);
          if (d.native_platform) {
            if (profile.native?.[d.native_platform] !== d.native_distributor)
              return 'invalid';
            const subscription = JSON.parse(value);
            endpoint = subscription.endpoint;
            keys = subscriptionKeys.parse(subscription.keys);
          } else endpoint = value;
        } catch {
          return 'retry';
        }
        if (
          endpointKey(endpoint) !== d.endpoint_key ||
          !acceptsEndpoint(profile, endpoint)
        )
          return 'invalid';
        return keys
          ? this.transport.wake(profile, endpoint, keys)
          : this.transport.wake(profile, endpoint);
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
