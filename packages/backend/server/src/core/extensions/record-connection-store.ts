import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  type ConnectionProfile,
  connectionProfile,
  type ConnectionState,
} from '@affine/realtime/record-connection';
import { recordType, sameDefinition } from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import {
  type DurableScope,
  durableScope,
  scopeFor,
  type Transaction,
} from './authority';
import { forbidden, RecordRights, stale, unavailable } from './permissions';
import { serviceInputs } from './record-authorization-inputs';
import {
  profileHash,
  type ProviderProfile,
  readProfiles,
} from './record-connection-profiles';
import { scopeOf } from './record-store';

export type ConnectionRef = { id: string; revision: string };
type Stored = {
  id: string;
  revision: string;
  state: 'active' | 'suspended' | 'revoked';
  scope_info: unknown;
  profile_hash: string;
  consent: unknown;
  incoming_sequence: bigint;
  last_received_at: Date | null;
  last_sent_at: Date | null;
};
export type Connection = Omit<Stored, 'scope_info' | 'consent'> & {
  scope: DurableScope;
  consent: ConnectionProfile;
};

export function accountable(rights: RecordRights) {
  return !rights.access.guest && rights.can('administer') && rights.can('view');
}

export function withinService(
  rights: RecordRights,
  source: Connection,
  id: string
) {
  const key = source.consent.recordScope;
  return !key || rights.scopeKey(id) === key;
}

export function accepts(
  rights: RecordRights,
  fields: Pick<ConnectionProfile, 'receive' | 'send' | 'sync' | 'recordScope'>
) {
  if (fields.recordScope) {
    const { policy } = rights.enrollment;
    const selected = policy.scopes?.find(s => s.key === fields.recordScope);
    if (!selected || !rights.schema.scope) return false;
    rights = new RecordRights(
      rights.identity,
      rights.access,
      { ...rights.enrollment, policy: { ...policy, scopes: [selected] } },
      rights.schema
    );
  }
  if (
    !accountable(rights) ||
    !rights.can('automate') ||
    !(fields.receive.length || fields.send.length)
  )
    return false;
  if (fields.sync) {
    if (!fields.receive.length || !fields.send.length) return false;
    if (
      fields.sync.receive.includes('update') &&
      (!rights.can('change') ||
        fields.receive.some(key => !rights.can('change', undefined, key)))
    )
      return false;
    if (
      fields.sync.receive.includes('delete') &&
      (!rights.can('delete') ||
        rights.schema.fields.some(
          ({ key }) =>
            !rights.can('delete', undefined, key) ||
            !rights.can('view', undefined, key) ||
            !rights.can('automate', undefined, key)
        ))
    )
      return false;
  }
  const creates = !fields.sync || fields.sync.receive.includes('create');
  if (
    creates &&
    fields.receive.length &&
    rights.schema.fields.some(
      field => field.required && !fields.receive.includes(field.key)
    )
  )
    return false;
  for (const [operation, keys] of [
    [creates ? 'create' : null, fields.receive],
    ['export', fields.send],
  ] as const) {
    if (operation && keys.length && !rights.can(operation)) return false;
    for (const key of keys) {
      const prop = rights.schema.fields.find(field => field.key === key);
      if (
        !prop ||
        prop.kind === 'reference' ||
        prop.kind === 'attachment' ||
        !rights.can('view', undefined, key) ||
        !rights.can('automate', undefined, key) ||
        (operation && !rights.can(operation, undefined, key))
      )
        return false;
    }
  }
  return true;
}

export function matches(rights: RecordRights, profile: ProviderProfile) {
  const { workspaceId, extensionId, accountId } = rights.identity;
  return (
    profile.workspaceId === workspaceId &&
    profile.extensionId === extensionId &&
    profile.ownerId === accountId &&
    profile.type === rights.schema.type
  );
}

function belongsTo(rights: RecordRights) {
  return Prisma.sql`${scopeOf({ ...rights.identity, type: rights.schema.type })}
    AND owner_id=${rights.identity.accountId}`;
}

export async function activeSchema(tx: Transaction, rights: RecordRights) {
  const [type] = await tx.$queryRaw<{ definition: unknown }[]>`
    SELECT definition FROM extension_record_types WHERE ${scopeOf({ ...rights.identity, type: rights.schema.type })} FOR SHARE`;
  const parsed = recordType.safeParse(type?.definition);
  return parsed.success && sameDefinition(parsed.data, rights.schema);
}

export async function connections(
  tx: Transaction,
  rights: RecordRights,
  id?: string
) {
  const stored = await tx.$queryRaw<Stored[]>`
    SELECT connection_id AS id,revision,state,scope_info,profile_hash,consent,
      incoming_sequence,last_received_at,last_sent_at FROM extension_record_connections
    WHERE ${belongsTo(rights)}
    ${id ? Prisma.sql`AND connection_id=${id}::uuid` : Prisma.empty}
    ORDER BY connection_id LIMIT 33 ${id ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
  return stored.map(({ scope_info, consent, ...item }) => ({
    ...item,
    scope: durableScope.parse(scope_info),
    consent: connectionProfile.parse(consent),
  }));
}

export function publicState(
  row: Connection,
  state: ConnectionState['state']
): ConnectionState {
  return {
    ...row.consent,
    revision: row.revision,
    state,
    next: Number(row.incoming_sequence) + 1,
    ...(row.last_received_at
      ? { lastReceivedAt: row.last_received_at.getTime() }
      : {}),
    ...(row.last_sent_at ? { lastSentAt: row.last_sent_at.getTime() } : {}),
  };
}

export function health(
  rights: RecordRights,
  row: Connection,
  profile: ProviderProfile | undefined,
  current: boolean
): ConnectionState['state'] {
  if (row.state !== 'active') return row.state;
  if (!profile || !matches(rights, profile)) return 'unavailable';
  if (Math.min(profile.expiresAt, row.consent.expiresAt) <= Date.now())
    return 'expired';
  if (
    !current ||
    row.id !== row.consent.id ||
    row.profile_hash !== profileHash(profile) ||
    !isDeepStrictEqual(row.scope, scopeFor(rights)) ||
    !accepts(rights, row.consent)
  )
    return 'renewal_required';
  return 'active';
}

export async function activeConnection(
  tx: Transaction,
  rights: RecordRights,
  id: string,
  revision?: string
) {
  if (!accountable(rights)) return forbidden;
  const [row] = await connections(tx, rights, id);
  if (!row) return forbidden;
  if (revision !== undefined && revision !== row.revision) return stale;
  const profiles = await readProfiles();
  if (!profiles) return unavailable;
  const profile = profiles.find(item => item.id === id);
  if (
    !profile ||
    health(rights, row, profile, await activeSchema(tx, rights)) !== 'active'
  )
    return forbidden;
  return { status: 'active', row, profile } as const;
}

export async function publishConnection(
  tx: Transaction,
  rights: RecordRights,
  previous: Connection | undefined,
  consent: ConnectionProfile,
  hash: string,
  action: 'link' | 'renew' | 'revoke' | 'suspend'
) {
  const { workspaceId: w, extensionId: e, accountId: a } = rights.identity;
  const { type } = rights.schema;
  const revision = randomUUID();
  const state =
    action === 'revoke'
      ? 'revoked'
      : action === 'suspend'
        ? 'suspended'
        : 'active';
  const data = JSON.stringify(consent),
    scope = JSON.stringify(scopeFor(rights)),
    dependencies = JSON.stringify(serviceInputs(rights, consent.recordScope));
  if (!previous) {
    await tx.$executeRaw`INSERT INTO extension_record_connections(connection_id,workspace_id,
      extension_id,type_id,owner_id,revision,state,scope_info,dependencies,profile_hash,consent)
      VALUES(${consent.id}::uuid,${w},${e},${type},${a},${revision}::uuid,${state},${scope}::jsonb,${dependencies}::jsonb,${hash},${data}::jsonb)`;
  } else {
    const affected =
      await tx.$executeRaw`UPDATE extension_record_connections SET
      revision=${revision}::uuid,state=${state},scope_info=${scope}::jsonb,dependencies=${dependencies}::jsonb,profile_hash=${hash},
      consent=${data}::jsonb,updated_at=clock_timestamp()
      WHERE ${belongsTo(rights)} AND connection_id=${previous.id}::uuid AND revision=${previous.revision}::uuid`;
    if (affected !== 1) throw new Error('Connection changed');
  }
  await tx.$executeRaw`INSERT INTO extension_connection_audit(connection_id,revision,
    actor_id,action,consent,policy_version)
    VALUES(${consent.id}::uuid,${revision}::uuid,${a},${action},${data}::jsonb,${rights.enrollment.policyVersion}::uuid)`;
  return { revision, state } as const;
}
