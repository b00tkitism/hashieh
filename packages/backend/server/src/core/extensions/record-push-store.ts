import { createHash } from 'node:crypto';

import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import type { NativePlatform } from './record-push-transport';

export type PushUser = {
  accountId: string;
  session: string;
  native?: {
    platform: NativePlatform;
    session: string;
    device?: string;
    distributor?: string;
  };
};
export type PushDevice = {
  id: string;
  endpoint_key: string;
  encrypted_endpoint: string;
  application_key: string;
  native_session: string | null;
  native_platform: NativePlatform | null;
  native_distributor: string | null;
  native_verifier: string | null;
};
export function endpointKey(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

// A browser cookie never controls a native registration, even when both
// principals are linked to the same user session. Background claims are
// additionally pinned to the original device row across key rotation.
export function deviceScope(user: PushUser) {
  const native = user.native;
  return native
    ? Prisma.sql`p.native_platform=${native.platform} AND p.native_session=${native.session}
        ${native.device ? Prisma.sql`AND p.id=${native.device}::uuid` : Prisma.empty}`
    : Prisma.sql`p.native_platform IS NULL`;
}

// Cookie accounts may predate auth_sessions. A revoked or expired native
// auth session, when present, always overrides the cookie.
const activeLogin = Prisma.sql`JOIN users u ON u.id=s.user_id AND NOT u.disabled
 WHERE (s.expires_at IS NULL OR s.expires_at>clock_timestamp()) AND NOT EXISTS (
   SELECT 1 FROM auth_sessions a WHERE a.user_session_id=s.id AND
    (a.revoked_at IS NOT NULL OR a.absolute_expires_at<=clock_timestamp() OR a.idle_expires_at<=clock_timestamp()))`;
export async function activeBrowser(tx: Transaction, user: PushUser) {
  if (user.native) {
    const platform = user.native.platform === 'linux' ? 'electron' : 'android';
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM auth_sessions WHERE id=${user.native.session}
        AND user_session_id=${user.session} AND platform=${platform}
        AND revoked_at IS NULL AND absolute_expires_at>clock_timestamp()
        AND idle_expires_at>clock_timestamp() FOR SHARE`;
    if (!rows.length) return false;
  }
  const [active] = await tx.$queryRaw<
    { id: string }[]
  >`SELECT s.id FROM user_sessions s ${activeLogin}
   AND s.id=${user.session} AND s.user_id=${user.accountId} FOR SHARE OF s,u`;
  return !!active;
}

const devices = Prisma.sql`FROM extension_push_devices p
 JOIN user_sessions s ON s.id=p.user_session_id AND s.user_id=p.account_id ${activeLogin}`;

export async function retireDevices(tx: Transaction, accountId?: string) {
  await tx.$executeRaw`DELETE FROM extension_push_devices WHERE id IN(
   SELECT d.id FROM extension_push_devices d WHERE ${accountId ? Prisma.sql`d.account_id=${accountId} AND` : Prisma.empty}
   NOT EXISTS (SELECT 1 ${devices} AND p.id=d.id)
   ORDER BY d.id LIMIT 64 FOR UPDATE OF d SKIP LOCKED)`;
}

export async function pinDevices(
  tx: Transaction,
  id: string,
  accountId: string
) {
  // Freeze the device set when the inbox ticket is issued. A new endpoint
  // cannot receive earlier work, even after a transport retry.
  await tx.$executeRaw`INSERT INTO extension_push_targets(notice_id,device_id)
    SELECT ${id}::uuid,p.id ${devices} AND p.account_id=${accountId}
    ORDER BY p.id LIMIT 4 ON CONFLICT DO NOTHING`;
}

export async function pendingDevices(
  tx: Transaction,
  ticket: string,
  accountId: string
) {
  return tx.$queryRaw<(PushDevice & { acknowledged: boolean })[]>`SELECT p.*,
   (t.accepted_at IS NOT NULL OR t.claimed_at IS NOT NULL) AS acknowledged
   FROM extension_push_targets t JOIN extension_push_devices p ON p.id=t.device_id
   JOIN user_sessions s ON s.id=p.user_session_id AND s.user_id=p.account_id ${activeLogin}
   AND p.account_id=${accountId} AND t.notice_id=${ticket}::uuid
   ORDER BY p.id LIMIT 4 FOR UPDATE OF t,p FOR SHARE OF s,u`;
}

export async function consumeWake(
  tx: Transaction,
  user: PushUser,
  ticket: string,
  digest: string,
  applicationKey: string
) {
  if (!(await activeBrowser(tx, user))) return false;
  const changed =
    await tx.$executeRaw`UPDATE extension_push_targets t SET claimed_at=clock_timestamp()
  FROM extension_push_devices p WHERE p.id=t.device_id AND p.user_session_id=${user.session} AND p.account_id=${user.accountId}
   AND ${deviceScope(user)}
   AND p.application_key=${applicationKey} AND p.endpoint_key=${digest} AND t.notice_id=${ticket}::uuid AND t.claimed_at IS NULL`;
  return changed === 1;
}
